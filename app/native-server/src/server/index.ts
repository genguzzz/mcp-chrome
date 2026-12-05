/**
 * HTTP Server - Core server implementation.
 *
 * Responsibilities:
 * - Fastify instance management
 * - Plugin registration (CORS, etc.)
 * - Route delegation to specialized modules
 * - MCP transport handling
 * - Server lifecycle management
 */
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import {
  NATIVE_SERVER_PORT,
  TIMEOUTS,
  SERVER_CONFIG,
  HTTP_STATUS,
  ERROR_MESSAGES,
} from '../constant';
import { NativeMessagingHost } from '../native-messaging-host';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from '../mcp/mcp-server';
import { AgentStreamManager } from '../agent/stream-manager';
import { AgentChatService } from '../agent/chat-service';
import { CodexEngine } from '../agent/engines/codex';
import { ClaudeEngine } from '../agent/engines/claude';
import { closeDb } from '../agent/db';
import { registerAgentRoutes } from './routes';
import { isHostAllowed, isOriginAllowed } from './request-guard';
import { NativeMessageType } from 'chrome-mcp-shared';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const BRIDGE_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(path.join(__dirname, '../../package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
})();

// ============================================================
// Types
// ============================================================

interface ExtensionRequestPayload {
  data?: unknown;
}

interface SessionActivity {
  lastSeen: number;
  /** Open HTTP requests/streams on this session (incl. the GET SSE stream). */
  inFlight: number;
}

/**
 * Hand the raw response to code that writes it directly (MCP SDK transports).
 * Headers already set on the Fastify reply (CORS) are copied first, since a
 * hijacked reply never flushes them.
 */
function hijackReply(reply: FastifyReply): void {
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined && !reply.raw.hasHeader(name)) {
      reply.raw.setHeader(name, value as string | number | string[]);
    }
  }
  reply.hijack();
}

/** Write a JSON error on a hijacked reply, or just end it if headers already went out. */
function endRawWithError(reply: FastifyReply, status: number, body: unknown): void {
  const res = reply.raw;
  if (!res.headersSent) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  } else if (!res.writableEnded) {
    res.end();
  }
}

// ============================================================
// Server Class
// ============================================================

export class Server {
  private fastify: FastifyInstance;
  public isRunning = false;
  private nativeHost: NativeMessagingHost | null = null;
  private transportsMap: Map<string, StreamableHTTPServerTransport | SSEServerTransport> =
    new Map();
  private sessionActivity: Map<string, SessionActivity> = new Map();
  private sessionSweepTimer: NodeJS.Timeout | null = null;
  private agentStreamManager: AgentStreamManager;
  private agentChatService: AgentChatService;

  constructor() {
    // forceCloseConnections: long-lived SSE streams would otherwise keep
    // fastify.close() pending forever, so stop() never resolves and the
    // bridge never releases the port.
    this.fastify = Fastify({ logger: SERVER_CONFIG.LOGGER_ENABLED, forceCloseConnections: true });
    this.agentStreamManager = new AgentStreamManager();
    this.agentChatService = new AgentChatService({
      engines: [new CodexEngine(), new ClaudeEngine()],
      streamManager: this.agentStreamManager,
    });
    this.setupPlugins();
    this.setupRoutes();
  }

  /**
   * Associate NativeMessagingHost instance.
   */
  public setNativeHost(nativeHost: NativeMessagingHost): void {
    this.nativeHost = nativeHost;
  }

  private async setupPlugins(): Promise<void> {
    // CORS only controls whether a browser may *read* the response; it does not
    // stop the request. Reject foreign origins outright, and foreign Host headers
    // (DNS rebinding makes the attacker page same-origin, so CORS never applies).
    this.fastify.addHook('onRequest', async (request, reply) => {
      const origin = request.headers.origin;
      if (
        !isHostAllowed(request.headers.host, SERVER_CONFIG.ALLOWED_HOSTNAMES) ||
        (origin && !isOriginAllowed(origin, SERVER_CONFIG.CORS_ORIGIN))
      ) {
        return reply.code(HTTP_STATUS.FORBIDDEN).send({ error: ERROR_MESSAGES.FORBIDDEN_ORIGIN });
      }
    });

    await this.fastify.register(cors, {
      origin: (origin, cb) => {
        // Allow requests with no origin (e.g., curl, server-to-server)
        if (!origin) {
          return cb(null, true);
        }
        cb(null, isOriginAllowed(origin, SERVER_CONFIG.CORS_ORIGIN));
      },
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      credentials: true,
    });
  }

  private setupRoutes(): void {
    // Health check
    this.setupHealthRoutes();

    // Extension communication
    this.setupExtensionRoutes();

    // Agent routes (delegated to separate module)
    registerAgentRoutes(this.fastify, {
      streamManager: this.agentStreamManager,
      chatService: this.agentChatService,
    });

    // MCP routes
    this.setupMcpRoutes();
  }

  // ============================================================
  // Health Routes
  // ============================================================

  private setupHealthRoutes(): void {
    // Probe the extension so a bridge whose extension side is gone/wedged reports
    // 503 instead of a misleading pong (upstream #365 / #351).
    this.fastify.get('/ping', async (_request: FastifyRequest, reply: FastifyReply) => {
      if (!this.nativeHost) {
        return reply.status(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
          status: 'error',
          message: ERROR_MESSAGES.NATIVE_HOST_NOT_AVAILABLE,
          extensionConnected: false,
        });
      }
      try {
        const res = await this.nativeHost.sendRequestToExtensionAndWait(
          { ping: true },
          NativeMessageType.PROCESS_DATA,
          TIMEOUTS.PING_EXTENSION_TIMEOUT,
        );
        return reply.status(HTTP_STATUS.OK).send({
          status: 'ok',
          message: 'pong',
          extensionConnected: true,
          bridgeVersion: BRIDGE_VERSION,
          extensionVersion: res?.extensionVersion,
        });
      } catch {
        return reply.status(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
          status: 'error',
          message: 'Chrome extension not responding',
          extensionConnected: false,
          bridgeVersion: BRIDGE_VERSION,
        });
      }
    });

    // Ask the extension to reload itself (used by scripts/install-local.sh after copying a
    // new unpacked build). Protected by the same loopback/Origin guard as every route.
    this.fastify.post('/admin/reload-extension', async (_request, reply) => {
      if (!this.nativeHost) {
        return reply
          .status(HTTP_STATUS.SERVICE_UNAVAILABLE)
          .send({ status: 'error', message: ERROR_MESSAGES.NATIVE_HOST_NOT_AVAILABLE });
      }
      try {
        const res = await this.nativeHost.sendRequestToExtensionAndWait(
          { action: 'reload_extension' },
          NativeMessageType.PROCESS_DATA,
          TIMEOUTS.PING_EXTENSION_TIMEOUT * 2,
        );
        return reply.status(HTTP_STATUS.OK).send({
          status: 'ok',
          message: 'extension reload requested',
          previousExtensionVersion: res?.extensionVersion,
        });
      } catch (error) {
        return reply.status(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
          status: 'error',
          message: `Chrome extension not responding: ${(error as Error).message}`,
        });
      }
    });
  }

  // ============================================================
  // Extension Routes
  // ============================================================

  private setupExtensionRoutes(): void {
    this.fastify.get(
      '/ask-extension',
      async (request: FastifyRequest<{ Body: ExtensionRequestPayload }>, reply: FastifyReply) => {
        if (!this.nativeHost) {
          return reply
            .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
            .send({ error: ERROR_MESSAGES.NATIVE_HOST_NOT_AVAILABLE });
        }
        if (!this.isRunning) {
          return reply
            .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
            .send({ error: ERROR_MESSAGES.SERVER_NOT_RUNNING });
        }

        try {
          const extensionResponse = await this.nativeHost.sendRequestToExtensionAndWait(
            request.query,
            'process_data',
            TIMEOUTS.EXTENSION_REQUEST_TIMEOUT,
          );
          return reply.status(HTTP_STATUS.OK).send({ status: 'success', data: extensionResponse });
        } catch (error: unknown) {
          const err = error as Error;
          if (err.message.includes('timed out')) {
            return reply
              .status(HTTP_STATUS.GATEWAY_TIMEOUT)
              .send({ status: 'error', message: ERROR_MESSAGES.REQUEST_TIMEOUT });
          } else {
            return reply.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).send({
              status: 'error',
              message: `Failed to get response from extension: ${err.message}`,
            });
          }
        }
      },
    );
  }

  // ============================================================
  // MCP Routes
  // ============================================================

  /**
   * Track one HTTP request against a session so idle eviction never closes a
   * session with an open request or SSE stream.
   */
  private trackSessionRequest(sessionId: string, reply: FastifyReply): void {
    const activity = this.sessionActivity.get(sessionId);
    if (!activity) return;
    activity.inFlight++;
    activity.lastSeen = Date.now();
    reply.raw.once('close', () => {
      activity.inFlight--;
      activity.lastSeen = Date.now();
    });
  }

  private registerSession(
    sessionId: string,
    transport: StreamableHTTPServerTransport | SSEServerTransport,
  ): void {
    this.transportsMap.set(sessionId, transport);
    this.sessionActivity.set(sessionId, { lastSeen: Date.now(), inFlight: 0 });
  }

  private dropSession(sessionId: string | undefined): void {
    if (!sessionId) return;
    this.transportsMap.delete(sessionId);
    this.sessionActivity.delete(sessionId);
  }

  /** Close Streamable HTTP sessions that have been idle (no open requests) too long. */
  private sweepIdleSessions(): void {
    const now = Date.now();
    for (const [sessionId, activity] of this.sessionActivity) {
      const transport = this.transportsMap.get(sessionId);
      if (!(transport instanceof StreamableHTTPServerTransport)) continue;
      if (activity.inFlight > 0) continue;
      if (now - activity.lastSeen < TIMEOUTS.MCP_SESSION_IDLE_TIMEOUT) continue;
      this.dropSession(sessionId);
      transport.close().catch(() => {});
    }
  }

  private async closeAllSessions(): Promise<void> {
    const transports = [...this.transportsMap.values()];
    this.transportsMap.clear();
    this.sessionActivity.clear();
    await Promise.allSettled(transports.map((t) => t.close()));
  }

  /** Reply for a request carrying an unknown session id (spec: 404 -> client re-initializes). */
  private sendSessionNotFound(reply: FastifyReply): void {
    reply.code(HTTP_STATUS.NOT_FOUND).send({
      jsonrpc: '2.0',
      error: { code: -32001, message: ERROR_MESSAGES.SESSION_NOT_FOUND },
      id: null,
    });
  }

  private setupMcpRoutes(): void {
    // Note on transport.onclose handlers below: they must NOT call server.close().
    // Server.close() calls transport.close(), which calls onclose again -> unbounded
    // recursion ("Maximum call stack size exceeded" on every DELETE). Protocol
    // already resets the Server's state when its transport closes.

    // SSE endpoint (legacy HTTP+SSE transport)
    this.fastify.get('/sse', async (_, reply) => {
      // The SDK transport writes the SSE headers itself in start(); writing them
      // here first made start() throw ERR_HTTP_HEADERS_SENT.
      hijackReply(reply);
      try {
        const transport = new SSEServerTransport('/messages', reply.raw);
        const sessionId = transport.sessionId;
        this.registerSession(sessionId, transport);
        this.trackSessionRequest(sessionId, reply);

        transport.onclose = () => {
          this.dropSession(sessionId);
        };
        reply.raw.on('close', () => {
          this.dropSession(sessionId);
          transport.close().catch(() => {});
        });

        await createMcpServer().connect(transport);
      } catch (error) {
        endRawWithError(reply, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
          error: ERROR_MESSAGES.INTERNAL_SERVER_ERROR,
        });
      }
    });

    // SSE messages endpoint
    this.fastify.post('/messages', async (req, reply) => {
      const { sessionId } = req.query as { sessionId?: string };
      const transport = this.transportsMap.get(sessionId || '');
      if (!sessionId || !(transport instanceof SSEServerTransport)) {
        reply.code(HTTP_STATUS.BAD_REQUEST).send('No transport found for sessionId');
        return;
      }

      hijackReply(reply);
      try {
        await transport.handlePostMessage(req.raw, reply.raw, req.body);
      } catch (error) {
        endRawWithError(reply, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
          error: ERROR_MESSAGES.INTERNAL_SERVER_ERROR,
        });
      }
    });

    // MCP POST endpoint
    this.fastify.post('/mcp', async (request, reply) => {
      const sessionId = request.headers['mcp-session-id'] as string | undefined;
      let transport = sessionId ? this.transportsMap.get(sessionId) : undefined;

      if (sessionId && !(transport instanceof StreamableHTTPServerTransport)) {
        this.sendSessionNotFound(reply);
        return;
      } else if (transport instanceof StreamableHTTPServerTransport) {
        this.trackSessionRequest(sessionId as string, reply);
      } else if (!sessionId && isInitializeRequest(request.body)) {
        const newSessionId = randomUUID();
        const newTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => newSessionId,
          onsessioninitialized: (initializedSessionId) => {
            if (initializedSessionId === newSessionId) {
              this.registerSession(initializedSessionId, newTransport);
            }
          },
        });
        newTransport.onclose = () => {
          this.dropSession(newTransport.sessionId);
        };
        await createMcpServer().connect(newTransport);
        transport = newTransport;
      } else {
        reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: ERROR_MESSAGES.INVALID_MCP_REQUEST });
        return;
      }

      // The transport owns the raw response from here on (upstream #377).
      hijackReply(reply);
      try {
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } catch (error) {
        endRawWithError(reply, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
          error: ERROR_MESSAGES.MCP_REQUEST_PROCESSING_ERROR,
        });
      }
    });

    // MCP GET endpoint (SSE stream)
    this.fastify.get('/mcp', async (request, reply) => {
      const sessionId = request.headers['mcp-session-id'] as string | undefined;
      if (!sessionId) {
        reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: ERROR_MESSAGES.INVALID_SSE_SESSION });
        return;
      }
      const transport = this.transportsMap.get(sessionId);
      if (!(transport instanceof StreamableHTTPServerTransport)) {
        this.sendSessionNotFound(reply);
        return;
      }

      this.trackSessionRequest(sessionId, reply);
      // Hand the socket to the transport before anything is written to it.
      hijackReply(reply);
      try {
        await transport.handleRequest(request.raw, reply.raw);
      } catch (error) {
        endRawWithError(reply, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
          error: ERROR_MESSAGES.MCP_REQUEST_PROCESSING_ERROR,
        });
      }
    });

    // MCP DELETE endpoint
    this.fastify.delete('/mcp', async (request, reply) => {
      const sessionId = request.headers['mcp-session-id'] as string | undefined;
      if (!sessionId) {
        reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: ERROR_MESSAGES.INVALID_SESSION_ID });
        return;
      }
      const transport = this.transportsMap.get(sessionId);
      if (!(transport instanceof StreamableHTTPServerTransport)) {
        this.sendSessionNotFound(reply);
        return;
      }

      hijackReply(reply);
      try {
        await transport.handleRequest(request.raw, reply.raw);
      } catch (error) {
        endRawWithError(reply, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
          error: ERROR_MESSAGES.MCP_SESSION_DELETION_ERROR,
        });
      }
    });
  }

  // ============================================================
  // Server Lifecycle
  // ============================================================

  public async start(port = NATIVE_SERVER_PORT, nativeHost: NativeMessagingHost): Promise<void> {
    if (!this.nativeHost) {
      this.nativeHost = nativeHost;
    } else if (this.nativeHost !== nativeHost) {
      this.nativeHost = nativeHost;
    }

    if (this.isRunning) {
      return;
    }

    try {
      await this.fastify.listen({ port, host: SERVER_CONFIG.HOST });

      // Set port environment variables after successful listen for Chrome MCP URL resolution
      process.env.CHROME_MCP_PORT = String(port);
      process.env.MCP_HTTP_PORT = String(port);

      this.isRunning = true;
      if (!this.sessionSweepTimer) {
        this.sessionSweepTimer = setInterval(
          () => this.sweepIdleSessions(),
          TIMEOUTS.MCP_SESSION_SWEEP_INTERVAL,
        );
        this.sessionSweepTimer.unref();
      }
    } catch (err) {
      this.isRunning = false;
      throw err;
    }
  }

  public async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    if (this.sessionSweepTimer) {
      clearInterval(this.sessionSweepTimer);
      this.sessionSweepTimer = null;
    }

    try {
      await this.closeAllSessions();
      await this.fastify.close();
      closeDb();
      this.isRunning = false;
    } catch (err) {
      this.isRunning = false;
      closeDb();
      throw err;
    }
  }

  public getInstance(): FastifyInstance {
    return this.fastify;
  }
}

const serverInstance = new Server();
export default serverInstance;
