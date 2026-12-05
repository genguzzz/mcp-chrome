import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import { findCapturedRequest } from './network-capture';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToTextIfUtf8,
  CapturedRecord,
  toCurl,
} from './network-capture-common';

const DEFAULT_NETWORK_REQUEST_TIMEOUT = 30000; // For sending a single request via content script
const DEFAULT_MAX_RESPONSE_BODY = 2 * 1024 * 1024;

type RequestMode = 'page' | 'background' | 'auto';

interface NetworkRequestToolParams {
  url?: string;
  method?: string; // Defaults to GET
  headers?: Record<string, string>; // User-provided headers
  body?: any; // User-provided body
  timeout?: number; // Timeout for the network request itself
  // Optional multipart/form-data descriptor. When provided, overrides body and lets the helper build FormData.
  formData?: any;
  /** Tab whose page context is used (default: active tab) */
  tabId?: number;
  /**
   * page: fetch() inside the page (same origin/cookies/CORS as the site's own JS)
   * background: fetch() from the extension service worker (no CORS restrictions, browser cookies attached)
   * auto (default): page, and retry in background when the page fetch fails (CORS / CSP / no tab)
   */
  mode?: RequestMode;
  /** Replay a request captured by chrome_network_capture (url/method/headers/body are defaults) */
  replayRequestId?: string;
  captureId?: string;
  /** Return the generated curl command instead of sending */
  dryRun?: boolean;
  /** Max response body bytes returned in background mode (default 2MB) */
  maxResponseBodySize?: number;
}

// Headers fetch() refuses to set (browser controls them) or that must not be copied on replay
const FORBIDDEN_HEADER_RE =
  /^(accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie|cookie2|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|user-agent|priority)$/i;

function sanitizeHeaders(headers: Record<string, string> | undefined) {
  const kept: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.startsWith(':') || FORBIDDEN_HEADER_RE.test(k) || /^(sec-|proxy-)/i.test(k)) {
      dropped.push(k);
      continue;
    }
    kept[k] = String(v);
  }
  return { kept, dropped };
}

/**
 * NetworkRequestTool - Sends network requests with the browser's cookies / page context.
 */
class NetworkRequestTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NETWORK_REQUEST;

  async execute(args: NetworkRequestToolParams): Promise<ToolResult> {
    args = args || {};
    let replayed: CapturedRecord | undefined;
    if (args.replayRequestId !== undefined && args.replayRequestId !== '') {
      replayed = findCapturedRequest(String(args.replayRequestId), args.captureId);
      if (!replayed) {
        return createErrorResponse(
          `Captured request "${args.replayRequestId}" not found. Use chrome_network_capture action="list" to find request ids.`,
        );
      }
    }

    const url = args.url || replayed?.url;
    const method = String(args.method || replayed?.method || 'GET').toUpperCase();
    let body = args.body;
    let bodyIsBase64 = false;
    if (body === undefined && replayed?.requestBody !== undefined && !args.formData) {
      if (replayed.requestBodyTruncated) {
        return createErrorResponse(
          'The captured request body was truncated; pass "body" explicitly (or capture with a larger maxBodySize).',
        );
      }
      body = replayed.requestBody;
      bodyIsBase64 = replayed.requestBodyEncoding === 'base64';
    }
    if (body !== undefined && body !== null && typeof body === 'object') {
      body = JSON.stringify(body);
    }
    const mergedHeaders = { ...(replayed?.requestHeaders || {}), ...(args.headers || {}) };
    const { kept: headers, dropped } = sanitizeHeaders(mergedHeaders);
    const timeout = Number(args.timeout) || DEFAULT_NETWORK_REQUEST_TIMEOUT;
    const mode = (args.mode || 'auto') as RequestMode;
    const maxBody = Number(args.maxResponseBodySize) || DEFAULT_MAX_RESPONSE_BODY;

    if (!url) {
      return createErrorResponse('URL parameter is required (or replayRequestId).');
    }
    if (!['page', 'background', 'auto'].includes(mode)) {
      return createErrorResponse('mode must be one of: page, background, auto');
    }

    if (args.dryRun === true || String(args.dryRun) === 'true') {
      const rec: CapturedRecord = {
        requestId: 'dry-run',
        seq: 0,
        tabId: -1,
        url,
        method,
        type: 'Fetch',
        requestTime: Date.now(),
        requestHeaders: mergedHeaders,
        requestBody: typeof body === 'string' ? body : undefined,
        requestBodyEncoding: bodyIsBase64 ? 'base64' : undefined,
      };
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              curl: toCurl(rec),
              ...(replayed ? { replayedFrom: replayed.requestId } : {}),
            }),
          },
        ],
        isError: false,
      };
    }

    const meta: Record<string, unknown> = {};
    if (replayed) meta.replayedFrom = replayed.requestId;
    if (dropped.length) {
      meta.droppedHeaders = dropped;
      meta.note =
        'Browser-controlled headers (Cookie, Origin, Referer, User-Agent, sec-*, ...) cannot be set by fetch(); the browser supplies its own (cookies come from the browser cookie jar).';
    }

    let pageError: string | undefined;
    // Binary bodies can't be passed to the page helper; go straight to background for those
    const tryPage = (mode === 'page' || mode === 'auto') && !(bodyIsBase64 && mode === 'auto');
    if (tryPage) {
      try {
        const result = await this.sendFromPage(args, {
          url,
          method,
          headers,
          body: bodyIsBase64 ? undefined : body,
          timeout,
        });
        if (result?.success || mode === 'page') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ ...result, mode: 'page', ...meta }),
              },
            ],
            isError: !result?.success,
          };
        }
        pageError = result?.error || 'page fetch failed';
      } catch (error) {
        pageError = error instanceof Error ? error.message : String(error);
        if (mode === 'page') {
          return createErrorResponse(`Error sending network request: ${pageError}`);
        }
      }
    }

    if (args.formData) {
      return createErrorResponse(
        `Page request failed (${pageError}); formData uploads are only supported in page mode.`,
      );
    }

    // Background (extension service worker) fetch: not subject to the page's CORS/CSP; host
    // permissions let the browser attach the site's cookies.
    try {
      const result = await this.sendFromBackground({
        url,
        method,
        headers,
        body,
        bodyIsBase64,
        timeout,
        maxBody,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...result,
              mode: 'background',
              ...(pageError ? { pageModeError: pageError } : {}),
              ...meta,
            }),
          },
        ],
        isError: !result.success,
      };
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.name === 'AbortError'
            ? `timed out after ${timeout}ms`
            : error.message
          : String(error);
      return createErrorResponse(
        `Error sending network request: ${msg}${pageError ? ` (page mode error: ${pageError})` : ''}`,
      );
    }
  }

  private async sendFromPage(
    args: NetworkRequestToolParams,
    req: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body: any;
      timeout: number;
    },
  ): Promise<any> {
    let tabId: number | undefined = typeof args.tabId === 'number' ? args.tabId : undefined;
    if (tabId === undefined) {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tabs[0]?.id;
    }
    if (!tabId) throw new Error('No active tab found or tab has no ID.');

    await this.injectContentScript(tabId, ['inject-scripts/network-helper.js']);
    return await this.sendMessageToTab(tabId, {
      action: TOOL_MESSAGE_TYPES.NETWORK_SEND_REQUEST,
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      formData: args.formData || null,
      timeout: req.timeout,
    });
  }

  private async sendFromBackground(req: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: any;
    bodyIsBase64: boolean;
    timeout: number;
    maxBody: number;
  }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeout);
    try {
      const init: RequestInit = {
        method: req.method,
        headers: req.headers,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'follow',
        signal: controller.signal,
      };
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
        init.body = req.bodyIsBase64 ? (base64ToBytes(String(req.body)) as any) : req.body;
      }
      const started = Date.now();
      const resp = await fetch(req.url, init);
      const headers: Record<string, string> = {};
      resp.headers.forEach((v, k) => (headers[k] = v));
      const buf = new Uint8Array(await resp.arrayBuffer());
      const contentType = resp.headers.get('content-type') || '';
      const truncated = buf.length > req.maxBody;
      const bytes = truncated ? buf.subarray(0, req.maxBody) : buf;
      const text = bytesToTextIfUtf8(bytes);
      let body: unknown;
      let bodyEncoding: string | undefined;
      if (text !== null) {
        body = text;
        if (contentType.includes('json') && !truncated) {
          try {
            body = JSON.parse(text);
          } catch {
            // keep text
          }
        }
      } else {
        body = bytesToBase64(bytes);
        bodyEncoding = 'base64';
      }
      return {
        success: true,
        response: {
          status: resp.status,
          statusText: resp.statusText,
          url: resp.url,
          redirected: resp.redirected,
          headers,
          body,
          ...(bodyEncoding ? { bodyEncoding } : {}),
          bodySize: buf.length,
          ...(truncated ? { bodyTruncated: true } : {}),
          durationMs: Date.now() - started,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export const networkRequestTool = new NetworkRequestTool();
