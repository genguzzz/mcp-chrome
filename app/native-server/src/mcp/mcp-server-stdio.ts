#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  CallToolRequestSchema,
  CallToolResult,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListPromptsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { TOOL_SCHEMAS } from 'chrome-mcp-shared';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import * as fs from 'fs';
import * as path from 'path';

let stdioMcpServer: Server | null = null;
let mcpClient: Client | null = null;
let mcpClientTransport: StreamableHTTPClientTransport | null = null;
let connectingClient: Promise<Client> | null = null;

// Read configuration from stdio-config.json
const loadConfig = () => {
  try {
    const configPath = path.join(__dirname, 'stdio-config.json');
    const configData = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(configData);
  } catch (error) {
    console.error('Failed to load stdio-config.json:', error);
    throw new Error('Configuration file stdio-config.json not found or invalid');
  }
};

export const getStdioMcpServer = () => {
  if (stdioMcpServer) {
    return stdioMcpServer;
  }
  stdioMcpServer = new Server(
    {
      name: 'StdioChromeMcpServer',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  setupTools(stdioMcpServer);
  return stdioMcpServer;
};

const dropMcpClient = () => {
  const stale = mcpClient;
  mcpClient = null;
  mcpClientTransport = null;
  stale?.close().catch(() => {});
};

/**
 * Return a live client to the HTTP bridge, reconnecting if the cached one is dead.
 *
 * Previously a failed ping (bridge restarted with Chrome, session evicted, ...)
 * was caught by the outer catch, so that call failed and only the *next* call
 * reconnected (upstream #312). Now a failed ping rebuilds the client in the same
 * call, and concurrent callers share one reconnect.
 */
export const ensureMcpClient = async (): Promise<Client> => {
  if (mcpClient) {
    try {
      await mcpClient.ping();
      return mcpClient;
    } catch {
      dropMcpClient();
    }
  }

  if (!connectingClient) {
    connectingClient = (async () => {
      const config = loadConfig();
      const client = new Client(
        { name: 'Mcp Chrome Proxy', version: '1.0.0' },
        { capabilities: {} },
      );
      const transport = new StreamableHTTPClientTransport(new URL(config.url), {});
      try {
        await client.connect(transport);
      } catch (error) {
        client.close().catch(() => {});
        console.error('Failed to connect to MCP server:', error);
        throw error;
      }
      mcpClient = client;
      mcpClientTransport = transport;
      return client;
    })().finally(() => {
      connectingClient = null;
    });
  }
  return connectingClient;
};

export const setupTools = (server: Server) => {
  // List tools handler
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_SCHEMAS }));

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    handleToolCall(request.params.name, request.params.arguments || {}),
  );

  // List resources handler - REQUIRED BY MCP PROTOCOL
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));

  // List prompts handler - REQUIRED BY MCP PROTOCOL
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));
};

const handleToolCall = async (name: string, args: any): Promise<CallToolResult> => {
  try {
    const client = await ensureMcpClient();
    // Use a sane default of 2 minutes; the previous value mistakenly used 2*6*1000 (12s)
    const DEFAULT_CALL_TIMEOUT_MS = 2 * 60 * 1000;
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: DEFAULT_CALL_TIMEOUT_MS,
    });
    return result as CallToolResult;
  } catch (error: any) {
    return {
      content: [
        {
          type: 'text',
          text: `Error calling tool: ${error.message}`,
        },
      ],
      isError: true,
    };
  }
};

/**
 * Release the bridge session and exit once the parent MCP client goes away.
 * The SDK stdio transport doesn't watch for stdin EOF, so without this the
 * process lingered forever (upstream #304 / #300) and its HTTP session was
 * never DELETEd on the bridge (upstream #302).
 */
let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(0), 3000).unref();
  try {
    await mcpClientTransport?.terminateSession();
  } catch {
    // best effort; the bridge also evicts idle sessions
  }
  await mcpClient?.close().catch(() => {});
  process.exit(0);
};

async function main() {
  const transport = new StdioServerTransport();
  await getStdioMcpServer().connect(transport);
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
}

main().catch((error) => {
  console.error('Fatal error Chrome MCP Server main():', error);
  process.exit(1);
});
