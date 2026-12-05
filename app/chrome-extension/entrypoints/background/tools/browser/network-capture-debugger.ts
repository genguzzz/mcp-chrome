import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { NETWORK_FILTERS } from '@/common/constants';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToTextIfUtf8,
  captureHistory,
  CaptureArchive,
  CapturedRecord,
  CaptureFilterSpec,
  CompiledCaptureFilter,
  compileCaptureFilter,
  mergeHeaders,
  newCaptureId,
  nextSeq,
  publicRecord,
  toLegacyRequests,
} from './network-capture-common';

/**
 * Network capture via the Chrome Debugger (CDP Network domain).
 *
 * Captures: full request/response headers (incl. Cookie / Set-Cookie via *ExtraInfo events),
 * request bodies (incl. large bodies via Network.getRequestPostData), response bodies
 * (text or base64), redirects (each hop is its own record), timing, WebSocket frames,
 * Server-Sent Events, and requests from OOPIF iframes / workers (Target auto-attach).
 *
 * Results survive stop: auto-stopped / detached / closed-tab captures are archived in
 * `captureHistory` and can still be retrieved.
 */

export interface NetworkDebuggerStartToolParams extends CaptureFilterSpec {
  url?: string; // URL to navigate to or focus. If not provided, uses active tab.
  tabId?: number;
  maxCaptureTime?: number;
  inactivityTimeout?: number; // Inactivity timeout (milliseconds)
  includeStatic?: boolean; // if include static resources
  /** Capture response bodies (default true for this backend) */
  captureBodies?: boolean;
  /** Max stored bytes per body / per WS frame (default 1MB) */
  maxBodySize?: number;
  /** Max stored requests; oldest are evicted beyond this (default 1000) */
  maxRequests?: number;
  /** Keep requests to known ad/analytics domains (default false) */
  includeTracking?: boolean;
  /** Reload the tab after capture starts (captures the full page load) */
  reload?: boolean;
  /** Internal: share a capture id across tabs */
  captureId?: string;
}

interface CaptureOptions {
  captureId: string;
  maxCaptureTime: number;
  inactivityTimeout: number;
  includeStatic: boolean;
  captureBodies: boolean;
  maxBodySize: number;
  maxRequests: number;
  includeTracking: boolean;
  filterSpec: CaptureFilterSpec;
}

interface DebuggerCaptureInfo {
  captureId: string;
  tabId: number;
  startTime: number;
  tabUrl?: string;
  tabTitle?: string;
  options: CaptureOptions;
  filter: CompiledCaptureFilter | null;
  // Legacy field names kept for compatibility (maxCaptureTime etc. read by tab-extension logic)
  maxCaptureTime: number;
  inactivityTimeout: number;
  includeStatic: boolean;
  records: Map<string, CapturedRecord>;
  seq: number;
  limitReached: boolean;
  evictedCount: number;
  totalSeen: number;
  pendingReqExtra: Map<string, Record<string, string>>;
  pendingRespExtra: Map<string, { headers?: Record<string, string>; statusCode?: number }>;
  redirectCounts: Map<string, number>;
  childSessions: Map<string, { type: string; url: string }>;
  pendingOps: Set<Promise<unknown>>;
  totalBodyBytes: number;
  /** monotonic (CDP timestamp seconds) -> epoch ms offset, from requestWillBeSent wallTime */
  monoToWallMs?: number;
}

const DEFAULT_MAX_BODY_SIZE = 1 * 1024 * 1024; // 1MB per body
const MAX_BODY_SIZE_CAP = 50 * 1024 * 1024;
const MAX_TOTAL_BODY_BYTES = 200 * 1024 * 1024; // per capture
const DEFAULT_MAX_CAPTURE_TIME_MS = 3 * 60 * 1000; // 3 minutes
const DEFAULT_INACTIVITY_TIMEOUT_MS = 60 * 1000; // 1 minute
const DEFAULT_MAX_REQUESTS = 1000;
const MAX_REQUESTS_CAP = 10000;
const MAX_WS_FRAMES_PER_SOCKET = 2000;
const MAX_SSE_MESSAGES_PER_STREAM = 2000;
const MAX_FRAME_SIZE = 256 * 1024;
const OWNER = 'network-capture';

const NO_BODY_TYPES = new Set(['image', 'media', 'font', 'websocket', 'eventsource', 'preflight']);

type Debuggee = chrome.debugger.Debuggee & { sessionId?: string };

function clampNumber(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  if (typeof n !== 'number' || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/**
 * Network capture start tool - uses Chrome Debugger API to start capturing network requests
 */
class NetworkDebuggerStartTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NETWORK_DEBUGGER_START;
  public captureData: Map<number, DebuggerCaptureInfo> = new Map(); // tabId -> capture data
  private captureTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private inactivityTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private lastActivityTime: Map<number, number> = new Map();
  public static MAX_REQUESTS_PER_CAPTURE = DEFAULT_MAX_REQUESTS;
  public static instance: NetworkDebuggerStartTool | null = null;

  constructor() {
    super();
    if (NetworkDebuggerStartTool.instance) {
      return NetworkDebuggerStartTool.instance;
    }
    NetworkDebuggerStartTool.instance = this;

    chrome.debugger.onEvent.addListener(this.handleDebuggerEvent.bind(this));
    chrome.debugger.onDetach.addListener(this.handleDebuggerDetach.bind(this));
    chrome.tabs.onRemoved.addListener(this.handleTabRemoved.bind(this));
    chrome.tabs.onCreated.addListener(this.handleTabCreated.bind(this));
  }

  // -------------------------------------------------------------------------
  // Public API used by the unified tool
  // -------------------------------------------------------------------------

  public isActive(): boolean {
    return this.captureData.size > 0;
  }

  public activeTabIds(): number[] {
    return Array.from(this.captureData.keys());
  }

  public getActiveInfo(tabId: number): DebuggerCaptureInfo | undefined {
    return this.captureData.get(tabId);
  }

  /** Live records of all active captures (not copied; do not mutate) */
  public getLiveRecords(): CapturedRecord[] {
    const out: CapturedRecord[] = [];
    for (const info of this.captureData.values()) out.push(...info.records.values());
    return out;
  }

  /** Drop records collected so far (capture keeps running) */
  public clearLive(): number {
    let n = 0;
    for (const info of this.captureData.values()) {
      n += info.records.size;
      info.records.clear();
    }
    return n;
  }

  /** Fetch a response body on demand while the capture is still attached */
  public async fetchBodyNow(requestId: string): Promise<CapturedRecord | undefined> {
    for (const info of this.captureData.values()) {
      const rec = info.records.get(requestId);
      if (rec) {
        if (rec.responseBody === undefined) await this.captureResponseBody(info, rec, true);
        return rec;
      }
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Tab lifecycle
  // -------------------------------------------------------------------------

  private handleTabRemoved(tabId: number) {
    if (this.captureData.has(tabId)) {
      console.log(`NetworkDebugger: Tab ${tabId} was closed, archiving capture.`);
      void this.stopCapture(tabId, 'tab_closed');
    }
  }

  /**
   * If a new tab is opened from a tab that is currently capturing, automatically capture it too
   */
  private async handleTabCreated(tab: chrome.tabs.Tab) {
    try {
      if (this.captureData.size === 0) return;
      const openerTabId = tab.openerTabId;
      if (!openerTabId) return;
      const openerInfo = this.captureData.get(openerTabId);
      if (!openerInfo) return;
      const newTabId = tab.id;
      if (!newTabId) return;

      await new Promise((resolve) => setTimeout(resolve, 300));
      await this.startCaptureForTab(newTabId, { ...openerInfo.options });
      console.log(`NetworkDebugger: Extended capture ${openerInfo.captureId} to tab ${newTabId}`);
    } catch (error) {
      console.error(`NetworkDebugger: Error extending capture to new tab:`, error);
    }
  }

  // -------------------------------------------------------------------------
  // Start
  // -------------------------------------------------------------------------

  private async send<T = any>(
    tabId: number,
    sessionId: string | undefined,
    method: string,
    params?: object,
  ): Promise<T> {
    if (sessionId) {
      return (await chrome.debugger.sendCommand(
        { tabId, sessionId } as Debuggee,
        method,
        params,
      )) as T;
    }
    return cdpSessionManager.sendCommand<T>(tabId, method, params);
  }

  private networkEnableParams(options: CaptureOptions) {
    return {
      maxTotalBufferSize: 200 * 1024 * 1024,
      maxResourceBufferSize: Math.max(options.maxBodySize, 10 * 1024 * 1024),
      maxPostDataSize: options.maxBodySize,
    };
  }

  private async startCaptureForTab(tabId: number, options: CaptureOptions): Promise<void> {
    if (this.captureData.has(tabId)) {
      console.log(`NetworkDebugger: Already capturing on tab ${tabId}. Stopping previous session.`);
      await this.stopCapture(tabId, 'restarted');
    }

    const tab = await chrome.tabs.get(tabId);
    await cdpSessionManager.attach(tabId, OWNER);

    const info: DebuggerCaptureInfo = {
      captureId: options.captureId,
      tabId,
      startTime: Date.now(),
      tabUrl: tab.url,
      tabTitle: tab.title,
      options,
      filter: compileCaptureFilter(options.filterSpec),
      maxCaptureTime: options.maxCaptureTime,
      inactivityTimeout: options.inactivityTimeout,
      includeStatic: options.includeStatic,
      records: new Map(),
      seq: 0,
      limitReached: false,
      evictedCount: 0,
      totalSeen: 0,
      pendingReqExtra: new Map(),
      pendingRespExtra: new Map(),
      redirectCounts: new Map(),
      childSessions: new Map(),
      pendingOps: new Set(),
      totalBodyBytes: 0,
    };
    // Register before enabling so no early events are missed
    this.captureData.set(tabId, info);

    try {
      await this.send(tabId, undefined, 'Network.enable', this.networkEnableParams(options));
    } catch (error) {
      this.captureData.delete(tabId);
      await cdpSessionManager.detach(tabId, OWNER).catch(() => {});
      throw error;
    }

    // Best effort: also capture OOPIF iframes / workers (requires Chrome 125+ for sessionId routing)
    try {
      await this.send(tabId, undefined, 'Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
    } catch (e) {
      console.debug('NetworkDebugger: Target.setAutoAttach not available:', e);
    }

    this.updateLastActivityTime(tabId);

    if (options.maxCaptureTime > 0) {
      this.captureTimers.set(
        tabId,
        setTimeout(() => {
          void this.stopCapture(tabId, 'max_capture_time');
        }, options.maxCaptureTime),
      );
    }
    console.log(
      `NetworkDebugger: Started capture ${options.captureId} on tab ${tabId} (${tab.url}). maxRequests=${options.maxRequests}`,
    );
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private handleDebuggerEvent(source: Debuggee, method: string, params?: any) {
    if (!source.tabId) return;
    const info = this.captureData.get(source.tabId);
    if (!info) return;
    const sessionId = source.sessionId;

    if (method.startsWith('Network.') || method.startsWith('Target.')) {
      this.updateLastActivityTime(source.tabId);
    }

    try {
      switch (method) {
        case 'Network.requestWillBeSent':
          this.onRequestWillBeSent(info, sessionId, params);
          break;
        case 'Network.requestWillBeSentExtraInfo':
          this.onRequestExtraInfo(info, sessionId, params);
          break;
        case 'Network.responseReceived':
          this.onResponseReceived(info, sessionId, params);
          break;
        case 'Network.responseReceivedExtraInfo':
          this.onResponseExtraInfo(info, sessionId, params);
          break;
        case 'Network.loadingFinished':
          this.onLoadingFinished(info, sessionId, params);
          break;
        case 'Network.loadingFailed':
          this.onLoadingFailed(info, sessionId, params);
          break;
        case 'Network.eventSourceMessageReceived':
          this.onEventSourceMessage(info, sessionId, params);
          break;
        case 'Network.webSocketCreated':
          this.onWebSocketCreated(info, sessionId, params);
          break;
        case 'Network.webSocketWillSendHandshakeRequest':
          this.onWebSocketHandshakeRequest(info, sessionId, params);
          break;
        case 'Network.webSocketHandshakeResponseReceived':
          this.onWebSocketHandshakeResponse(info, sessionId, params);
          break;
        case 'Network.webSocketFrameSent':
          this.onWebSocketFrame(info, sessionId, params, 'sent');
          break;
        case 'Network.webSocketFrameReceived':
          this.onWebSocketFrame(info, sessionId, params, 'received');
          break;
        case 'Network.webSocketFrameError':
        case 'Network.webSocketClosed':
          this.onWebSocketClosed(info, sessionId, params, method);
          break;
        case 'Target.attachedToTarget':
          void this.onAttachedToTarget(info, params);
          break;
        case 'Target.detachedFromTarget':
          if (params?.sessionId) info.childSessions.delete(params.sessionId);
          break;
      }
    } catch (e) {
      console.warn(`NetworkDebugger: error handling ${method}:`, e);
    }
  }

  private async onAttachedToTarget(info: DebuggerCaptureInfo, params: any) {
    const childSession: string | undefined = params?.sessionId;
    const targetInfo = params?.targetInfo || {};
    if (!childSession) return;
    info.childSessions.set(childSession, { type: targetInfo.type, url: targetInfo.url });
    const tabId = info.tabId;
    try {
      await this.send(
        tabId,
        childSession,
        'Network.enable',
        this.networkEnableParams(info.options),
      );
      await this.send(tabId, childSession, 'Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      }).catch(() => {});
    } catch (e) {
      console.debug(`NetworkDebugger: cannot enable Network on child ${targetInfo.type}:`, e);
    } finally {
      if (params?.waitingForDebugger) {
        await this.send(tabId, childSession, 'Runtime.runIfWaitingForDebugger').catch(() => {});
      }
    }
  }

  private key(sessionId: string | undefined, requestId: string): string {
    return sessionId ? `${sessionId.slice(0, 8)}:${requestId}` : requestId;
  }

  private toWallMs(info: DebuggerCaptureInfo, monoSeconds?: number): number {
    if (typeof monoSeconds !== 'number') return Date.now();
    if (info.monoToWallMs === undefined) return Date.now();
    return Math.round(monoSeconds * 1000 + info.monoToWallMs);
  }

  private isTrackingUrl(url: string): boolean {
    const normalizedUrl = String(url || '').toLowerCase();
    return NETWORK_FILTERS.EXCLUDED_DOMAINS.some((pattern) => normalizedUrl.includes(pattern));
  }

  private isStaticByExtension(url: string): boolean {
    try {
      const path = new URL(url).pathname.toLowerCase();
      return NETWORK_FILTERS.STATIC_RESOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
    } catch {
      return false;
    }
  }

  private isStaticMime(mimeType?: string): boolean {
    if (!mimeType) return false;
    if (NETWORK_FILTERS.API_MIME_TYPES.some((m) => mimeType.startsWith(m))) return false;
    return NETWORK_FILTERS.STATIC_MIME_TYPES_TO_FILTER.some((m) => mimeType.startsWith(m));
  }

  /** Should a request be dropped at request time */
  private shouldSkipRequest(info: DebuggerCaptureInfo, url: string, method: string, type: string) {
    if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('chrome-extension:'))
      return true;
    if (!info.options.includeTracking && this.isTrackingUrl(url)) return true;
    if (info.filter && !info.filter.test(url, method, type)) return true;
    const explicitlyWanted = info.filter?.explicitlyWantsType(type) ?? false;
    if (!info.options.includeStatic && !explicitlyWanted) {
      const t = String(type || '').toLowerCase();
      if (['image', 'font', 'stylesheet', 'media', 'script'].includes(t)) return true;
      if (t !== 'xhr' && t !== 'fetch' && this.isStaticByExtension(url)) return true;
    }
    return false;
  }

  private insertRecord(info: DebuggerCaptureInfo, key: string, rec: CapturedRecord) {
    info.totalSeen++;
    while (info.records.size >= info.options.maxRequests) {
      const oldest = info.records.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      info.records.delete(oldest);
      info.evictedCount++;
      info.limitReached = true;
    }
    info.records.set(key, rec);
  }

  private decodePostDataEntries(entries: Array<{ bytes?: string }> | undefined) {
    if (!entries || entries.length === 0) return undefined;
    const chunks = entries.map((e) => (e?.bytes ? base64ToBytes(e.bytes) : new Uint8Array()));
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const all = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      all.set(c, off);
      off += c.length;
    }
    const text = bytesToTextIfUtf8(all);
    return text !== null
      ? { body: text, base64: false }
      : { body: bytesToBase64(all), base64: true };
  }

  private applyRequestBody(info: DebuggerCaptureInfo, rec: CapturedRecord, request: any) {
    delete rec.requestBody;
    delete rec.requestBodyEncoding;
    delete rec._needPostData;
    if (typeof request.postData === 'string') {
      rec.requestBody = request.postData;
    } else if (Array.isArray(request.postDataEntries) && request.postDataEntries.length > 0) {
      const decoded = this.decodePostDataEntries(request.postDataEntries);
      if (decoded) {
        rec.requestBody = decoded.body;
        if (decoded.base64) rec.requestBodyEncoding = 'base64';
      }
    } else if (request.hasPostData) {
      rec._needPostData = true;
    }
    if (rec.requestBody && rec.requestBody.length > info.options.maxBodySize) {
      rec.requestBody = rec.requestBody.slice(0, info.options.maxBodySize);
      rec.requestBodyTruncated = true;
    }
  }

  private onRequestWillBeSent(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const { requestId, request, timestamp, wallTime, type, frameId, initiator, redirectResponse } =
      p;
    if (!request) return;
    if (typeof wallTime === 'number' && typeof timestamp === 'number') {
      info.monoToWallMs = wallTime * 1000 - timestamp * 1000;
    }
    const key = this.key(sessionId, requestId);
    const existing = info.records.get(key);

    // Redirect: finalize the previous hop under a suffixed key, then record the new hop
    let redirectedFrom: string | undefined;
    if (redirectResponse && existing) {
      const n = (info.redirectCounts.get(key) || 0) + 1;
      info.redirectCounts.set(key, n);
      const hopKey = `${key}#r${n}`;
      existing.requestId = hopKey;
      existing.statusCode = redirectResponse.status;
      existing.statusText = redirectResponse.statusText;
      existing.responseHeaders = mergeHeaders(existing.responseHeaders, redirectResponse.headers);
      existing.mimeType = redirectResponse.mimeType;
      existing.protocol = redirectResponse.protocol || existing.protocol;
      existing.remoteAddress = redirectResponse.remoteIPAddress
        ? `${redirectResponse.remoteIPAddress}:${redirectResponse.remotePort ?? ''}`
        : existing.remoteAddress;
      existing.timing = redirectResponse.timing || existing.timing;
      existing.redirectURL = request.url;
      existing.state = 'complete';
      existing.status = 'complete';
      existing.responseTime = this.toWallMs(info, timestamp);
      existing.endTime = existing.responseTime;
      info.records.delete(key);
      info.records.set(hopKey, existing);
      redirectedFrom = hopKey;
    } else if (existing) {
      // Same requestId without redirectResponse: just refresh request info
      existing.url = request.url;
      existing.method = request.method;
      existing.requestHeaders = mergeHeaders(existing.requestHeaders, request.headers);
      this.applyRequestBody(info, existing, request);
      return;
    }

    const resourceType = type || 'Other';
    if (this.shouldSkipRequest(info, request.url, request.method, resourceType)) return;

    const rec: CapturedRecord = {
      requestId: key,
      seq: nextSeq(),
      tabId: info.tabId,
      url: request.url,
      method: request.method,
      type: resourceType,
      status: 'pending',
      state: 'pending',
      requestHeaders: { ...(request.headers || {}) },
      requestTime:
        typeof wallTime === 'number' ? Math.round(wallTime * 1000) : this.toWallMs(info, timestamp),
      frameId,
    };
    if (typeof timestamp === 'number') rec._t0 = timestamp;
    if (sessionId) {
      rec._sessionId = sessionId;
      rec.targetType = info.childSessions.get(sessionId)?.type;
    }
    if (initiator) {
      rec.initiator = {
        type: initiator.type,
        url: initiator.url || initiator.stack?.callFrames?.[0]?.url,
        lineNumber: initiator.lineNumber ?? initiator.stack?.callFrames?.[0]?.lineNumber,
      };
    }
    if (redirectedFrom) rec.redirectedFrom = redirectedFrom;
    this.applyRequestBody(info, rec, request);

    const extra = info.pendingReqExtra.get(key);
    if (extra) {
      rec.requestHeaders = mergeHeaders(rec.requestHeaders, extra);
      info.pendingReqExtra.delete(key);
    }
    this.insertRecord(info, key, rec);
  }

  private onRequestExtraInfo(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const key = this.key(sessionId, p.requestId);
    const rec = info.records.get(key);
    if (rec) {
      rec.requestHeaders = mergeHeaders(rec.requestHeaders, p.headers);
    } else if (p.headers) {
      info.pendingReqExtra.set(key, p.headers);
      if (info.pendingReqExtra.size > 500) {
        const first = info.pendingReqExtra.keys().next().value as string;
        info.pendingReqExtra.delete(first);
      }
    }
  }

  private onResponseExtraInfo(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const key = this.key(sessionId, p.requestId);
    const rec = info.records.get(key);
    if (rec && rec.state !== 'pending') {
      // responseReceived already processed
      rec.responseHeaders = mergeHeaders(rec.responseHeaders, p.headers);
    } else if (rec) {
      rec._respExtra = { headers: p.headers, statusCode: p.statusCode };
      rec.responseHeaders = mergeHeaders(rec.responseHeaders, p.headers);
    } else {
      info.pendingRespExtra.set(key, { headers: p.headers, statusCode: p.statusCode });
      if (info.pendingRespExtra.size > 500) {
        const first = info.pendingRespExtra.keys().next().value as string;
        info.pendingRespExtra.delete(first);
      }
    }
  }

  private onResponseReceived(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const key = this.key(sessionId, p.requestId);
    const rec = info.records.get(key);
    if (!rec) return;
    const { response, timestamp, type } = p;
    if (!response) return;

    const explicitlyWanted = info.filter?.explicitlyWantsType(type || rec.type) ?? false;
    if (!info.options.includeStatic && !explicitlyWanted && this.isStaticMime(response.mimeType)) {
      info.records.delete(key);
      return;
    }

    rec.statusCode = response.status;
    rec.statusText = response.statusText;
    rec.mimeType = response.mimeType;
    rec.protocol = response.protocol;
    if (response.remoteIPAddress) {
      rec.remoteAddress = `${response.remoteIPAddress}:${response.remotePort ?? ''}`;
    }
    rec.timing = response.timing;
    rec.fromCache = !!(response.fromDiskCache || response.fromPrefetchCache);
    rec.fromServiceWorker = !!response.fromServiceWorker;
    rec.responseHeaders = mergeHeaders(response.headers, rec.responseHeaders);
    const pendingExtra = info.pendingRespExtra.get(key);
    if (pendingExtra) {
      rec.responseHeaders = mergeHeaders(rec.responseHeaders, pendingExtra.headers);
      info.pendingRespExtra.delete(key);
    }
    rec.responseTime = this.toWallMs(info, timestamp);
    if (type) rec.type = type;
    // Legacy semantics kept: status stays 'pending' until loadingFinished for the state
    rec.status = response.status === 0 ? 'pending' : 'complete';
  }

  private onLoadingFinished(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const key = this.key(sessionId, p.requestId);
    const rec = info.records.get(key);
    if (!rec) return;
    rec.encodedDataLength = p.encodedDataLength;
    rec.endTime = this.toWallMs(info, p.timestamp);
    rec.state = 'complete';
    if (rec.status === 'pending') rec.status = 'complete';

    if (rec._needPostData) {
      this.track(
        info,
        this.send(info.tabId, rec._sessionId, 'Network.getRequestPostData', {
          requestId: p.requestId,
        })
          .then((res: any) => {
            delete rec._needPostData;
            if (res?.postData) {
              rec.requestBody =
                res.postData.length > info.options.maxBodySize
                  ? res.postData.slice(0, info.options.maxBodySize)
                  : res.postData;
              if (res.postData.length > info.options.maxBodySize) rec.requestBodyTruncated = true;
            }
          })
          .catch(() => {}),
      );
    }

    if (info.options.captureBodies && this.shouldCaptureBody(info, rec)) {
      this.track(info, this.captureResponseBody(info, rec, false));
    }
  }

  private track(info: DebuggerCaptureInfo, p: Promise<unknown>) {
    info.pendingOps.add(p);
    void p.finally(() => info.pendingOps.delete(p));
  }

  private shouldCaptureBody(info: DebuggerCaptureInfo, rec: CapturedRecord): boolean {
    const t = String(rec.type || '').toLowerCase();
    if (NO_BODY_TYPES.has(t) && !info.filter?.explicitlyWantsType(rec.type)) return false;
    if (rec.statusCode && rec.statusCode >= 300 && rec.statusCode < 400) return false;
    if (rec.statusCode === 204 || rec.method === 'OPTIONS') return false;
    return true;
  }

  private async captureResponseBody(
    info: DebuggerCaptureInfo,
    rec: CapturedRecord,
    force: boolean,
  ): Promise<void> {
    if (!force && info.totalBodyBytes >= MAX_TOTAL_BODY_BYTES) {
      rec.responseBodyError = 'skipped: capture body budget (200MB) exhausted';
      return;
    }
    const rawId = rec.requestId.includes(':')
      ? rec.requestId.slice(rec.requestId.indexOf(':') + 1)
      : rec.requestId;
    if (rawId.includes('#r')) return; // redirect hop, no body
    try {
      const res = await this.send<{ body: string; base64Encoded: boolean }>(
        info.tabId,
        rec._sessionId,
        'Network.getResponseBody',
        { requestId: rawId },
      );
      if (!res || typeof res.body !== 'string') return;
      const max = info.options.maxBodySize;
      const fullSize = res.base64Encoded ? Math.floor((res.body.length * 3) / 4) : res.body.length;
      rec.responseBodySize = fullSize;
      rec.base64Encoded = res.base64Encoded;
      if (res.base64Encoded) {
        const maxChars = Math.floor(Math.ceil((max * 4) / 3) / 4) * 4;
        rec.responseBody = res.body.length > maxChars ? res.body.slice(0, maxChars) : res.body;
        rec.responseBodyTruncated = res.body.length > maxChars;
        // Present binary-looking but actually textual bodies as text when complete
        if (!rec.responseBodyTruncated && rec.responseBody.length < 2 * 1024 * 1024) {
          const mime = String(rec.mimeType || '');
          if (/json|text|xml|javascript/.test(mime)) {
            const text = bytesToTextIfUtf8(base64ToBytes(rec.responseBody));
            if (text !== null) {
              rec.responseBody = text;
              rec.base64Encoded = false;
            }
          }
        }
      } else {
        rec.responseBody = res.body.length > max ? res.body.slice(0, max) : res.body;
        rec.responseBodyTruncated = res.body.length > max;
      }
      if (!rec.responseBodyTruncated) delete rec.responseBodyTruncated;
      delete rec.responseBodyError;
      info.totalBodyBytes += rec.responseBody.length;
    } catch (error) {
      rec.responseBodyError = error instanceof Error ? error.message : String(error);
    }
  }

  private onLoadingFailed(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const key = this.key(sessionId, p.requestId);
    const rec = info.records.get(key);
    if (!rec) return;
    rec.status = 'error';
    rec.state = 'error';
    rec.errorText = p.errorText;
    rec.canceled = p.canceled;
    if (p.blockedReason) rec.blockedReason = p.blockedReason;
    if (p.corsErrorStatus) rec.corsError = p.corsErrorStatus;
    rec.endTime = this.toWallMs(info, p.timestamp);
    if (p.type) rec.type = p.type;
  }

  private onEventSourceMessage(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const rec = info.records.get(this.key(sessionId, p.requestId));
    if (!rec) return;
    if (!rec.sseMessages) rec.sseMessages = [];
    let data = String(p.data ?? '');
    const truncated = data.length > MAX_FRAME_SIZE;
    if (truncated) data = data.slice(0, MAX_FRAME_SIZE);
    rec.sseMessages.push({
      time: this.toWallMs(info, p.timestamp),
      eventName: p.eventName || undefined,
      eventId: p.eventId || undefined,
      data,
      ...(truncated ? { truncated } : {}),
    });
    if (rec.sseMessages.length > MAX_SSE_MESSAGES_PER_STREAM) {
      rec.sseMessages.shift();
      rec.sseMessagesDropped = (rec.sseMessagesDropped || 0) + 1;
    }
  }

  private onWebSocketCreated(info: DebuggerCaptureInfo, sessionId: string | undefined, p: any) {
    const key = this.key(sessionId, p.requestId);
    if (info.records.has(key)) return;
    if (this.shouldSkipRequest(info, p.url, 'GET', 'WebSocket')) return;
    const rec: CapturedRecord = {
      requestId: key,
      seq: nextSeq(),
      tabId: info.tabId,
      url: p.url,
      method: 'GET',
      type: 'WebSocket',
      status: 'pending',
      state: 'pending',
      requestTime: Date.now(),
      wsFrames: [],
    };
    if (sessionId) rec._sessionId = sessionId;
    if (p.initiator) rec.initiator = { type: p.initiator.type, url: p.initiator.url };
    this.insertRecord(info, key, rec);
  }

  private onWebSocketHandshakeRequest(
    info: DebuggerCaptureInfo,
    sessionId: string | undefined,
    p: any,
  ) {
    const rec = info.records.get(this.key(sessionId, p.requestId));
    if (!rec) return;
    rec.requestHeaders = mergeHeaders(rec.requestHeaders, p.request?.headers);
    if (typeof p.wallTime === 'number') rec.requestTime = Math.round(p.wallTime * 1000);
  }

  private onWebSocketHandshakeResponse(
    info: DebuggerCaptureInfo,
    sessionId: string | undefined,
    p: any,
  ) {
    const rec = info.records.get(this.key(sessionId, p.requestId));
    if (!rec || !p.response) return;
    rec.statusCode = p.response.status;
    rec.statusText = p.response.statusText;
    rec.responseHeaders = mergeHeaders(rec.responseHeaders, p.response.headers);
    if (p.response.requestHeaders) {
      rec.requestHeaders = mergeHeaders(rec.requestHeaders, p.response.requestHeaders);
    }
    rec.responseTime = this.toWallMs(info, p.timestamp);
    rec.status = 'complete';
  }

  private onWebSocketFrame(
    info: DebuggerCaptureInfo,
    sessionId: string | undefined,
    p: any,
    direction: 'sent' | 'received',
  ) {
    const rec = info.records.get(this.key(sessionId, p.requestId));
    if (!rec) return;
    if (!rec.wsFrames) rec.wsFrames = [];
    const payload = String(p.response?.payloadData ?? '');
    const opcode = Number(p.response?.opcode ?? 1);
    const limit = Math.min(info.options.maxBodySize, MAX_FRAME_SIZE);
    const truncated = payload.length > limit;
    rec.wsFrames.push({
      direction,
      time: this.toWallMs(info, p.timestamp),
      opcode,
      data: truncated ? payload.slice(0, limit) : payload,
      size: opcode === 2 ? Math.floor((payload.length * 3) / 4) : payload.length,
      ...(truncated ? { truncated } : {}),
    });
    if (rec.wsFrames.length > MAX_WS_FRAMES_PER_SOCKET) {
      rec.wsFrames.shift();
      rec.wsFramesDropped = (rec.wsFramesDropped || 0) + 1;
    }
  }

  private onWebSocketClosed(
    info: DebuggerCaptureInfo,
    sessionId: string | undefined,
    p: any,
    method: string,
  ) {
    const rec = info.records.get(this.key(sessionId, p.requestId));
    if (!rec) return;
    if (method === 'Network.webSocketFrameError') {
      rec.errorText = p.errorMessage;
      return;
    }
    rec.state = 'complete';
    rec.status = 'complete';
    rec.endTime = this.toWallMs(info, p.timestamp);
  }

  private handleDebuggerDetach(source: chrome.debugger.Debuggee, reason: string) {
    if (source.tabId && this.captureData.has(source.tabId)) {
      console.log(`NetworkDebugger: Debugger detached from tab ${source.tabId}: ${reason}`);
      void this.stopCapture(source.tabId, `debugger_detached:${reason}`, true);
    }
  }

  // -------------------------------------------------------------------------
  // Timers
  // -------------------------------------------------------------------------

  private updateLastActivityTime(tabId: number) {
    this.lastActivityTime.set(tabId, Date.now());
    const info = this.captureData.get(tabId);
    if (info && info.inactivityTimeout > 0) {
      const existing = this.inactivityTimers.get(tabId);
      if (existing) clearTimeout(existing);
      this.inactivityTimers.set(
        tabId,
        setTimeout(() => this.checkInactivity(tabId), info.inactivityTimeout),
      );
    }
  }

  private checkInactivity(tabId: number) {
    const info = this.captureData.get(tabId);
    if (!info) return;
    const lastActivity = this.lastActivityTime.get(tabId) || info.startTime;
    const inactiveTime = Date.now() - lastActivity;
    if (inactiveTime >= info.inactivityTimeout) {
      void this.stopCapture(tabId, 'inactivity_timeout');
    } else {
      this.inactivityTimers.set(
        tabId,
        setTimeout(
          () => this.checkInactivity(tabId),
          Math.max(0, info.inactivityTimeout - inactiveTime),
        ),
      );
    }
  }

  private clearTimers(tabId: number) {
    const t1 = this.captureTimers.get(tabId);
    if (t1) clearTimeout(t1);
    this.captureTimers.delete(tabId);
    const t2 = this.inactivityTimers.get(tabId);
    if (t2) clearTimeout(t2);
    this.inactivityTimers.delete(tabId);
    this.lastActivityTime.delete(tabId);
  }

  // -------------------------------------------------------------------------
  // Stop
  // -------------------------------------------------------------------------

  /**
   * Stop capture for a tab and archive its records. Returns the archive (shared by all tabs of the
   * same capture id) plus this tab's records.
   */
  async stopCapture(
    tabId: number,
    reason: string = 'user_request',
    alreadyDetached = false,
  ): Promise<{
    success: boolean;
    message?: string;
    archive?: CaptureArchive;
    records?: CapturedRecord[];
    data?: any;
  }> {
    const info = this.captureData.get(tabId);
    if (!info) {
      return { success: false, message: 'No capture in progress for this tab.' };
    }
    this.clearTimers(tabId);

    // Let in-flight getResponseBody / getRequestPostData calls finish (bounded wait)
    if (!alreadyDetached && info.pendingOps.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(info.pendingOps)),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    }
    // Remove from active map only after bodies are in, so late events still land
    this.captureData.delete(tabId);

    if (!alreadyDetached) {
      try {
        await this.send(tabId, undefined, 'Target.setAutoAttach', {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        }).catch(() => {});
        await cdpSessionManager.sendCommand(tabId, 'Network.disable').catch(() => {});
      } finally {
        await cdpSessionManager.detach(tabId, OWNER).catch(() => {});
      }
    } else {
      // Debugger already gone; drop our refcount bookkeeping
      await cdpSessionManager.detach(tabId, OWNER).catch(() => {});
    }

    const records = Array.from(info.records.values())
      .map((r) => publicRecord(r))
      .sort((a, b) => a.seq - b.seq);
    const endTime = Date.now();
    const archive = captureHistory.addTab({
      captureId: info.captureId,
      backend: 'debugger',
      startTime: info.startTime,
      endTime,
      stoppedBy: reason,
      tabs: [{ tabId, url: info.tabUrl, title: info.tabTitle }],
      records,
      limitReached: info.limitReached,
      evictedCount: info.evictedCount,
      settings: { ...info.options },
    });

    const legacy = toLegacyRequests(records);
    console.log(
      `NetworkDebugger: Capture ${info.captureId} stopped on tab ${tabId} (${reason}). ${records.length} requests.`,
    );
    return {
      success: true,
      message: `Capture stopped. ${records.length} requests.`,
      archive,
      records,
      data: {
        captureId: info.captureId,
        captureStartTime: info.startTime,
        captureEndTime: endTime,
        totalDurationMs: endTime - info.startTime,
        commonRequestHeaders: legacy.commonRequestHeaders,
        commonResponseHeaders: legacy.commonResponseHeaders,
        requests: legacy.requests,
        requestCount: records.length,
        totalRequestsReceived: info.totalSeen,
        requestLimitReached: info.limitReached,
        evictedCount: info.evictedCount,
        stoppedBy: reason,
        tabUrl: info.tabUrl,
        tabTitle: info.tabTitle,
        settingsUsed: { ...info.options, filterSpec: info.options.filterSpec },
      },
    };
  }

  // -------------------------------------------------------------------------
  // Execute (start)
  // -------------------------------------------------------------------------

  public buildOptions(args: NetworkDebuggerStartToolParams): CaptureOptions {
    return {
      captureId: args.captureId || newCaptureId(),
      maxCaptureTime: clampNumber(args.maxCaptureTime, DEFAULT_MAX_CAPTURE_TIME_MS, 0, 24 * 3600e3),
      inactivityTimeout: clampNumber(
        args.inactivityTimeout,
        DEFAULT_INACTIVITY_TIMEOUT_MS,
        0,
        24 * 3600e3,
      ),
      includeStatic: args.includeStatic === true,
      captureBodies: args.captureBodies !== false,
      maxBodySize: clampNumber(args.maxBodySize, DEFAULT_MAX_BODY_SIZE, 1024, MAX_BODY_SIZE_CAP),
      maxRequests: clampNumber(args.maxRequests, DEFAULT_MAX_REQUESTS, 1, MAX_REQUESTS_CAP),
      includeTracking: args.includeTracking === true,
      filterSpec: {
        urlFilter: args.urlFilter,
        resourceTypes: args.resourceTypes,
        methods: args.methods,
      },
    };
  }

  async execute(args: NetworkDebuggerStartToolParams = {}): Promise<ToolResult> {
    const options = this.buildOptions(args || {});
    let tab: chrome.tabs.Tab | undefined;

    try {
      if (typeof args.tabId === 'number') {
        tab = await chrome.tabs.get(args.tabId);
      } else if (args.url) {
        const targetUrl = args.url;
        let existingTabs: chrome.tabs.Tab[] = [];
        try {
          existingTabs = await chrome.tabs.query({
            url: targetUrl.startsWith('http') ? targetUrl : `*://*/*${targetUrl}*`,
          });
        } catch {
          existingTabs = [];
        }
        if (existingTabs.length > 0 && existingTabs[0]?.id) {
          tab = existingTabs[0];
          await chrome.windows.update(tab.windowId, { focused: true });
          await chrome.tabs.update(tab.id!, { active: true });
        } else {
          // Open blank first, attach, then navigate: captures the very first request too
          tab = await chrome.tabs.create({ url: 'about:blank', active: true });
          (args as any)._navigateTo = targetUrl;
        }
      } else {
        const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
        tab = activeTabs[0];
        if (!tab?.id) return createErrorResponse('No active tab found and no URL provided.');
      }

      if (!tab?.id) return createErrorResponse('Failed to identify or create a target tab.');
      const tabId = tab.id;

      try {
        await this.startCaptureForTab(tabId, options);
      } catch (error: any) {
        return createErrorResponse(
          `Failed to start capture for tab ${tabId}: ${error?.message || String(error)}`,
        );
      }

      const navigateTo = (args as any)._navigateTo as string | undefined;
      if (navigateTo) {
        const live = this.captureData.get(tabId);
        if (live) live.tabUrl = navigateTo;
        await chrome.tabs.update(tabId, { url: navigateTo });
      } else if (args.reload) {
        await chrome.tabs.reload(tabId, { bypassCache: true });
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: `Network capture started on tab ${tabId}. Waiting for stop command or timeout.`,
              captureId: options.captureId,
              tabId,
              url: navigateTo || tab.url,
              maxCaptureTime: options.maxCaptureTime,
              inactivityTimeout: options.inactivityTimeout,
              includeStatic: options.includeStatic,
              captureBodies: options.captureBodies,
              maxBodySize: options.maxBodySize,
              maxRequests: options.maxRequests,
              filter: options.filterSpec,
              reloaded: !!args.reload && !navigateTo,
            }),
          },
        ],
        isError: false,
      };
    } catch (error: any) {
      console.error('NetworkDebugger: Critical error during execute:', error);
      if (tab?.id && this.captureData.has(tab.id)) {
        await this.stopCapture(tab.id, 'start_failed').catch(() => {});
      }
      return createErrorResponse(`Error in NetworkDebuggerStartTool: ${error?.message || error}`);
    }
  }
}

/**
 * Legacy stop tool - stops all debugger captures and returns results for the primary tab
 * (kept for record-replay and older clients; prefer chrome_network_capture).
 */
class NetworkDebuggerStopTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NETWORK_DEBUGGER_STOP;
  public static instance: NetworkDebuggerStopTool | null = null;

  constructor() {
    super();
    if (NetworkDebuggerStopTool.instance) {
      return NetworkDebuggerStopTool.instance;
    }
    NetworkDebuggerStopTool.instance = this;
  }

  async execute(): Promise<ToolResult> {
    const startTool = NetworkDebuggerStartTool.instance;
    if (!startTool) {
      return createErrorResponse('NetworkDebuggerStartTool instance not available.');
    }

    const ongoing = startTool.activeTabIds();
    if (ongoing.length === 0) {
      // Capture may have auto-stopped (timeout / tab closed): return its archived results
      const archive = captureHistory.get();
      if (archive && archive.backend === 'debugger' && !archive.delivered) {
        archive.delivered = true;
        const legacy = toLegacyRequests(archive.records);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Capture had already stopped (${archive.stoppedBy}). ${archive.records.length} requests captured.`,
                captureId: archive.captureId,
                tabId: archive.tabs[0]?.tabId,
                tabUrl: archive.tabs[0]?.url || 'N/A',
                tabTitle: archive.tabs[0]?.title || 'Unknown Tab',
                requestCount: archive.records.length,
                ...legacy,
                captureStartTime: archive.startTime,
                captureEndTime: archive.endTime,
                totalDurationMs: archive.endTime - archive.startTime,
                stoppedBy: archive.stoppedBy,
                requestLimitReached: archive.limitReached,
                remainingCaptures: [],
              }),
            },
          ],
          isError: false,
        };
      }
      return createErrorResponse('No active network captures found in any tab.');
    }

    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTabId = activeTabs[0]?.id;
    const primaryTabId =
      activeTabId && ongoing.includes(activeTabId) ? activeTabId : (ongoing[0] as number);

    const stopResult = await startTool.stopCapture(primaryTabId, 'user_request');
    for (const tabId of ongoing.filter((id) => id !== primaryTabId)) {
      await startTool.stopCapture(tabId, 'user_request').catch(() => {});
    }
    if (!stopResult?.success) {
      return createErrorResponse(stopResult?.message || 'Failed to stop network capture.');
    }
    if (stopResult.archive) stopResult.archive.delivered = true;
    const d = stopResult.data || {};

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            message: `Capture for tab ${primaryTabId} (${d.tabUrl || 'N/A'}) stopped. ${d.requestCount || 0} requests captured.`,
            captureId: d.captureId,
            tabId: primaryTabId,
            tabUrl: d.tabUrl || 'N/A',
            tabTitle: d.tabTitle || 'Unknown Tab',
            requestCount: d.requestCount || 0,
            commonRequestHeaders: d.commonRequestHeaders || {},
            commonResponseHeaders: d.commonResponseHeaders || {},
            requests: d.requests || [],
            captureStartTime: d.captureStartTime,
            captureEndTime: d.captureEndTime,
            totalDurationMs: d.totalDurationMs,
            settingsUsed: d.settingsUsed || {},
            remainingCaptures: startTool.activeTabIds(),
            totalRequestsReceived: d.totalRequestsReceived || d.requestCount || 0,
            requestLimitReached: d.requestLimitReached || false,
            stoppedBy: d.stoppedBy,
          }),
        },
      ],
      isError: false,
    };
  }
}

export type { DebuggerCaptureInfo };
export { NetworkDebuggerStartTool };
export const networkDebuggerStartTool = new NetworkDebuggerStartTool();
export const networkDebuggerStopTool = new NetworkDebuggerStopTool();
