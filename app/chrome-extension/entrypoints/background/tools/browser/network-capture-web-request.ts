import { IS_FIREFOX } from '@/utils/browser-env';
import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { NETWORK_FILTERS } from '@/common/constants';
import {
  bytesToBase64,
  bytesToTextIfUtf8,
  captureHistory,
  CaptureArchive,
  CapturedRecord,
  CaptureFilterSpec,
  CompiledCaptureFilter,
  compileCaptureFilter,
  headersArrayToRecord,
  newCaptureId,
  nextSeq,
  publicRecord,
  toLegacyRequests,
} from './network-capture-common';

/**
 * Lightweight network capture using chrome.webRequest (no debugger, no response bodies).
 * Captures request/response headers (incl. Cookie / Set-Cookie via `extraHeaders`),
 * request bodies (form data / raw bytes), redirects, status, IP, cache info.
 */

export interface NetworkCaptureStartToolParams extends CaptureFilterSpec {
  url?: string; // URL to navigate to or focus. If not provided, uses active tab.
  tabId?: number;
  maxCaptureTime?: number; // Maximum capture time (milliseconds)
  inactivityTimeout?: number; // Inactivity timeout (milliseconds)
  includeStatic?: boolean; // Whether to include static resources
  maxRequests?: number;
  maxBodySize?: number;
  includeTracking?: boolean;
  reload?: boolean;
  captureId?: string;
  /** 仅 Firefox：用 webRequest.filterResponseData 记录响应体 */
  captureResponseBody?: boolean;
}

interface CaptureOptions {
  captureResponseBody: boolean;
  captureId: string;
  maxCaptureTime: number;
  inactivityTimeout: number;
  includeStatic: boolean;
  maxRequests: number;
  maxBodySize: number;
  includeTracking: boolean;
  filterSpec: CaptureFilterSpec;
}

interface CaptureInfo {
  captureId: string;
  tabId: number;
  tabUrl: string;
  tabTitle: string;
  startTime: number;
  endTime?: number;
  options: CaptureOptions;
  filter: CompiledCaptureFilter | null;
  /** Live records keyed by requestId (redirect hops get "#rN" suffixes) */
  requests: Map<string, CapturedRecord>;
  redirectCounts: Map<string, number>;
  /** requestId -> key of the previous redirect hop (next onBeforeRequest is the new hop) */
  pendingRedirects: Map<string, string>;
  maxCaptureTime: number;
  inactivityTimeout: number;
  includeStatic: boolean;
  seq: number;
  totalSeen: number;
  evictedCount: number;
  limitReached?: boolean;
}

const DEFAULT_MAX_REQUESTS = 1000;
const MAX_REQUESTS_CAP = 10000;
const DEFAULT_MAX_BODY_SIZE = 1 * 1024 * 1024;

// webRequest type -> CDP-style names (so filters / summaries are consistent across backends)
const WEBREQUEST_TYPE_MAP: Record<string, string> = {
  main_frame: 'Document',
  sub_frame: 'Document',
  xmlhttprequest: 'XHR',
  script: 'Script',
  stylesheet: 'Stylesheet',
  image: 'Image',
  font: 'Font',
  media: 'Media',
  websocket: 'WebSocket',
  ping: 'Ping',
  csp_report: 'CSPViolationReport',
  object: 'Other',
  other: 'Other',
};

const STATIC_WEBREQUEST_TYPES = new Set([
  'image',
  'font',
  'stylesheet',
  'media',
  'script',
  'object',
]);

function clampNumber(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  if (typeof n !== 'number' || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/**
 * Network Capture Start Tool (webRequest)
 */
class NetworkCaptureStartTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NETWORK_CAPTURE_START;
  public static instance: NetworkCaptureStartTool | null = null;
  public captureData: Map<number, CaptureInfo> = new Map(); // tabId -> capture data
  private captureTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private inactivityTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private lastActivityTime: Map<number, number> = new Map();
  public static MAX_REQUESTS_PER_CAPTURE = DEFAULT_MAX_REQUESTS;
  private listeners: Partial<Record<string, (details: any) => void>> = {};

  constructor() {
    super();
    if (NetworkCaptureStartTool.instance) {
      return NetworkCaptureStartTool.instance;
    }
    NetworkCaptureStartTool.instance = this;
    chrome.tabs.onRemoved.addListener(this.handleTabRemoved.bind(this));
    chrome.tabs.onCreated.addListener(this.handleTabCreated.bind(this));
  }

  // ---------------------------------------------------------------------------
  // Public API for the unified tool
  // ---------------------------------------------------------------------------

  public isActive(): boolean {
    return this.captureData.size > 0;
  }

  public activeTabIds(): number[] {
    return Array.from(this.captureData.keys());
  }

  public getActiveInfo(tabId: number): CaptureInfo | undefined {
    return this.captureData.get(tabId);
  }

  public getLiveRecords(): CapturedRecord[] {
    const out: CapturedRecord[] = [];
    for (const info of this.captureData.values()) out.push(...info.requests.values());
    return out;
  }

  /** Drop records collected so far (capture keeps running) */
  public clearLive(): number {
    let n = 0;
    for (const info of this.captureData.values()) {
      n += info.requests.size;
      info.requests.clear();
    }
    return n;
  }

  // ---------------------------------------------------------------------------
  // Tab lifecycle
  // ---------------------------------------------------------------------------

  private handleTabRemoved(tabId: number) {
    if (this.captureData.has(tabId)) {
      void this.stopCapture(tabId, 'tab_closed');
    }
  }

  private async handleTabCreated(tab: chrome.tabs.Tab) {
    try {
      if (this.captureData.size === 0) return;
      const openerTabId = tab.openerTabId;
      if (!openerTabId || !tab.id) return;
      const openerInfo = this.captureData.get(openerTabId);
      if (!openerInfo) return;
      // No delay needed: webRequest only needs the tabId to be registered
      await this.startCaptureForTab(tab.id, { ...openerInfo.options });
    } catch (error) {
      console.error(`NetworkCaptureV2: Error extending capture to new tab:`, error);
    }
  }

  // ---------------------------------------------------------------------------
  // Filtering
  // ---------------------------------------------------------------------------

  private shouldSkip(info: CaptureInfo, url: string, method: string, rawType: string): boolean {
    if (url.startsWith('data:') || url.startsWith('blob:') || /^(chrome|moz)-extension:/.test(url))
      return true;
    const lower = String(url || '').toLowerCase();
    if (
      !info.options.includeTracking &&
      NETWORK_FILTERS.EXCLUDED_DOMAINS.some((p) => lower.includes(p))
    )
      return true;
    const type = WEBREQUEST_TYPE_MAP[rawType] || rawType;
    if (
      info.filter &&
      !info.filter.test(url, method, type) &&
      !info.filter.test(url, method, rawType)
    )
      return true;
    const explicitlyWanted =
      (info.filter?.explicitlyWantsType(type) || info.filter?.explicitlyWantsType(rawType)) ??
      false;
    if (!info.options.includeStatic && !explicitlyWanted) {
      if (STATIC_WEBREQUEST_TYPES.has(rawType)) return true;
      if (rawType !== 'xmlhttprequest') {
        try {
          const path = new URL(url).pathname.toLowerCase();
          if (NETWORK_FILTERS.STATIC_RESOURCE_EXTENSIONS.some((ext) => path.endsWith(ext)))
            return true;
        } catch {
          // ignore
        }
      }
    }
    return false;
  }

  private isStaticMime(mimeType: string): boolean {
    if (NETWORK_FILTERS.API_MIME_TYPES.some((m) => mimeType.startsWith(m))) return false;
    return NETWORK_FILTERS.STATIC_MIME_TYPES_TO_FILTER.some((m) => mimeType.startsWith(m));
  }

  // ---------------------------------------------------------------------------
  // Timers
  // ---------------------------------------------------------------------------

  private updateLastActivityTime(tabId: number): void {
    const info = this.captureData.get(tabId);
    if (!info) return;
    this.lastActivityTime.set(tabId, Date.now());
    const existing = this.inactivityTimers.get(tabId);
    if (existing) clearTimeout(existing);
    if (info.inactivityTimeout > 0) {
      this.inactivityTimers.set(
        tabId,
        setTimeout(() => this.checkInactivity(tabId), info.inactivityTimeout),
      );
    }
  }

  private checkInactivity(tabId: number): void {
    const info = this.captureData.get(tabId);
    if (!info) return;
    const lastActivity = this.lastActivityTime.get(tabId) || info.startTime;
    const inactiveTime = Date.now() - lastActivity;
    if (inactiveTime >= info.inactivityTimeout) {
      void this.stopCapture(tabId, 'inactivity_timeout');
    } else {
      this.inactivityTimers.set(
        tabId,
        setTimeout(() => this.checkInactivity(tabId), info.inactivityTimeout - inactiveTime),
      );
    }
  }

  private clearTimers(tabId: number): void {
    const t1 = this.captureTimers.get(tabId);
    if (t1) clearTimeout(t1);
    this.captureTimers.delete(tabId);
    const t2 = this.inactivityTimers.get(tabId);
    if (t2) clearTimeout(t2);
    this.inactivityTimers.delete(tabId);
    this.lastActivityTime.delete(tabId);
  }

  // ---------------------------------------------------------------------------
  // Listeners
  // ---------------------------------------------------------------------------

  private insert(info: CaptureInfo, rec: CapturedRecord) {
    info.totalSeen++;
    while (info.requests.size >= info.options.maxRequests) {
      const oldest = info.requests.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      info.requests.delete(oldest);
      info.evictedCount++;
      info.limitReached = true;
    }
    info.requests.set(rec.requestId, rec);
  }

  private setupListeners(): void {
    if (this.listeners.onBeforeRequest) return;

    this.listeners.onBeforeRequest = (details: chrome.webRequest.WebRequestBodyDetails) => {
      const info = this.captureData.get(details.tabId);
      if (!info) return;
      if (info.requests.has(details.requestId)) return;
      const redirectedFrom = info.pendingRedirects.get(details.requestId);
      if (redirectedFrom) info.pendingRedirects.delete(details.requestId);
      if (this.shouldSkip(info, details.url, details.method, details.type)) return;

      const rec: CapturedRecord = {
        requestId: details.requestId,
        seq: nextSeq(),
        tabId: details.tabId,
        url: details.url,
        method: details.method,
        type: WEBREQUEST_TYPE_MAP[details.type] || details.type,
        state: 'pending',
        requestTime: details.timeStamp,
        frameId: details.frameId,
      };
      const initiator = details.initiator || (details as any).originUrl; // Firefox 用 originUrl
      if (initiator) rec.initiator = { url: initiator };
      if (redirectedFrom) rec.redirectedFrom = redirectedFrom;
      if (details.requestBody) {
        const body = this.processRequestBody(details.requestBody, info.options.maxBodySize);
        if (body) Object.assign(rec, body);
      }
      this.insert(info, rec);
      if (info.options.captureResponseBody && details.type !== ('websocket' as any)) {
        this.recordResponseBody(info, details.requestId);
      }
      this.updateLastActivityTime(details.tabId);
    };

    this.listeners.onSendHeaders = (details: chrome.webRequest.WebRequestHeadersDetails) => {
      const rec = this.captureData.get(details.tabId)?.requests.get(details.requestId);
      if (!rec) return;
      rec.requestHeaders = headersArrayToRecord(details.requestHeaders);
    };

    this.listeners.onHeadersReceived = (details: chrome.webRequest.WebResponseHeadersDetails) => {
      const info = this.captureData.get(details.tabId);
      const rec = info?.requests.get(details.requestId);
      if (!info || !rec) return;

      rec.status = details.statusCode; // legacy: HTTP status number
      rec.statusCode = details.statusCode;
      rec.statusText = details.statusLine;
      rec.responseTime = details.timeStamp;
      rec.responseHeaders = headersArrayToRecord(details.responseHeaders);
      const contentType = details.responseHeaders?.find(
        (h) => h.name.toLowerCase() === 'content-type',
      )?.value;
      rec.mimeType = contentType ? contentType.split(';')[0].trim() : undefined;

      const explicitlyWanted = info.filter?.explicitlyWantsType(rec.type) ?? false;
      if (rec.mimeType && !info.options.includeStatic && !explicitlyWanted) {
        if (this.isStaticMime(rec.mimeType)) {
          info.requests.delete(details.requestId);
          return;
        }
      }
      this.updateLastActivityTime(details.tabId);
    };

    this.listeners.onBeforeRedirect = (
      details: chrome.webRequest.WebRedirectionResponseDetails,
    ) => {
      const info = this.captureData.get(details.tabId);
      const rec = info?.requests.get(details.requestId);
      if (!info || !rec) return;
      const n = (info.redirectCounts.get(details.requestId) || 0) + 1;
      info.redirectCounts.set(details.requestId, n);
      const hopKey = `${details.requestId}#r${n}`;
      rec.requestId = hopKey;
      rec.status = details.statusCode;
      rec.statusCode = details.statusCode;
      rec.statusText = details.statusLine;
      rec.redirectURL = details.redirectUrl;
      rec.responseHeaders = headersArrayToRecord(details.responseHeaders) || rec.responseHeaders;
      rec.remoteAddress = details.ip;
      rec.fromCache = details.fromCache;
      rec.state = 'complete';
      rec.endTime = details.timeStamp;
      info.requests.delete(details.requestId);
      info.requests.set(hopKey, rec);
      info.pendingRedirects.set(details.requestId, hopKey);
    };

    this.listeners.onCompleted = (details: chrome.webRequest.WebResponseCacheDetails) => {
      const rec = this.captureData.get(details.tabId)?.requests.get(details.requestId);
      if (!rec) return;
      rec.state = 'complete';
      rec.endTime = details.timeStamp;
      rec.statusCode = rec.statusCode ?? details.statusCode;
      rec.fromCache = details.fromCache;
      rec.remoteAddress = details.ip;
      if ('responseSize' in details) {
        rec.responseSize = details.fromCache ? 0 : (details as any).responseSize;
      }
      this.updateLastActivityTime(details.tabId);
    };

    this.listeners.onErrorOccurred = (details: chrome.webRequest.WebResponseErrorDetails) => {
      const rec = this.captureData.get(details.tabId)?.requests.get(details.requestId);
      if (!rec) return;
      rec.state = 'error';
      rec.errorText = details.error;
      rec.endTime = details.timeStamp;
      this.updateLastActivityTime(details.tabId);
    };

    const filter = { urls: ['<all_urls>'] };
    chrome.webRequest.onBeforeRequest.addListener(this.listeners.onBeforeRequest, filter, [
      'requestBody',
      // Firefox 的 filterResponseData 只能在 blocking 监听器里创建
      ...(IS_FIREFOX ? ['blocking'] : []),
    ] as any);
    // 'extraHeaders' is required to see Cookie / Set-Cookie / Referer etc.
    const addWithExtra = (event: any, listener: any, base: string) => {
      try {
        event.addListener(listener, filter, [base, 'extraHeaders']);
      } catch {
        event.addListener(listener, filter, [base]);
      }
    };
    addWithExtra(chrome.webRequest.onSendHeaders, this.listeners.onSendHeaders, 'requestHeaders');
    addWithExtra(
      chrome.webRequest.onHeadersReceived,
      this.listeners.onHeadersReceived,
      'responseHeaders',
    );
    addWithExtra(
      chrome.webRequest.onBeforeRedirect,
      this.listeners.onBeforeRedirect,
      'responseHeaders',
    );
    chrome.webRequest.onCompleted.addListener(this.listeners.onCompleted, filter);
    chrome.webRequest.onErrorOccurred.addListener(this.listeners.onErrorOccurred, filter);
  }

  /** 旁路记录响应体：数据原样写回页面，只留一份不超过 maxBodySize 的副本 */
  private recordResponseBody(info: CaptureInfo, requestId: string): void {
    const limit = info.options.maxBodySize;
    const filter = (chrome.webRequest as any).filterResponseData(requestId);
    const chunks: Uint8Array[] = [];
    let kept = 0;
    let total = 0;
    filter.ondata = (event: { data: ArrayBuffer }) => {
      filter.write(event.data);
      total += event.data.byteLength;
      if (kept >= limit) return;
      const part = new Uint8Array(event.data).slice(0, limit - kept);
      chunks.push(part);
      kept += part.byteLength;
    };
    filter.onstop = () => {
      filter.close();
      const rec = info.requests.get(requestId);
      if (!rec) return;
      const bytes = new Uint8Array(kept);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.byteLength;
      }
      rec.responseBodySize = total;
      if (total > kept) rec.responseBodyTruncated = true;
      const text = this.decodeBody(bytes, rec, total > kept);
      if (text === null) {
        rec.responseBody = bytesToBase64(bytes);
        rec.base64Encoded = true;
      } else {
        rec.responseBody = text;
      }
      this.updateLastActivityTime(info.tabId);
    };
    // 重定向、缓存失效等情况会走到这里，新的一跳会重新创建 filter
    filter.onerror = () => {};
  }

  private decodeBody(bytes: Uint8Array, rec: CapturedRecord, truncated: boolean): string | null {
    const contentType =
      Object.entries(rec.responseHeaders || {}).find(
        ([k]) => k.toLowerCase() === 'content-type',
      )?.[1] || '';
    const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
    const textual = /^(text\/|application\/(.*\+)?(json|xml|javascript))/i.test(contentType);
    if (charset || (truncated && textual)) {
      try {
        return new TextDecoder(charset || 'utf-8').decode(bytes);
      } catch {
        // 未知字符集：按下面的规则处理
      }
    }
    return bytesToTextIfUtf8(bytes);
  }

  private removeListeners(): void {
    if (this.captureData.size > 0) return;
    const l = this.listeners;
    if (l.onBeforeRequest) chrome.webRequest.onBeforeRequest.removeListener(l.onBeforeRequest);
    if (l.onSendHeaders) chrome.webRequest.onSendHeaders.removeListener(l.onSendHeaders);
    if (l.onHeadersReceived)
      chrome.webRequest.onHeadersReceived.removeListener(l.onHeadersReceived);
    if (l.onBeforeRedirect) chrome.webRequest.onBeforeRedirect.removeListener(l.onBeforeRedirect);
    if (l.onCompleted) chrome.webRequest.onCompleted.removeListener(l.onCompleted);
    if (l.onErrorOccurred) chrome.webRequest.onErrorOccurred.removeListener(l.onErrorOccurred);
    this.listeners = {};
  }

  /**
   * Request body: form data as JSON; raw bytes decoded as UTF-8 text when possible, else base64.
   * (Previously raw bodies, i.e. every JSON POST, were reported as "[Binary data]".)
   */
  private processRequestBody(
    requestBody: chrome.webRequest.WebRequestBody,
    maxBodySize: number,
  ): Partial<CapturedRecord> | undefined {
    if (requestBody.formData) {
      return { requestBody: JSON.stringify(requestBody.formData) };
    }
    if (requestBody.raw && requestBody.raw.length > 0) {
      const chunks: Uint8Array[] = [];
      const files: string[] = [];
      for (const part of requestBody.raw) {
        if (part.bytes) chunks.push(new Uint8Array(part.bytes));
        else if ((part as any).file) files.push(String((part as any).file));
      }
      if (chunks.length === 0) {
        return files.length ? { requestBody: `[file upload: ${files.join(', ')}]` } : undefined;
      }
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        all.set(c, off);
        off += c.length;
      }
      const truncated = all.length > maxBodySize;
      const bytes = truncated ? all.subarray(0, maxBodySize) : all;
      const text = bytesToTextIfUtf8(bytes);
      const out: Partial<CapturedRecord> =
        text !== null
          ? { requestBody: text }
          : { requestBody: bytesToBase64(bytes), requestBodyEncoding: 'base64' };
      if (truncated) out.requestBodyTruncated = true;
      return out;
    }
    if (requestBody.error) return { requestBody: `[unavailable: ${requestBody.error}]` };
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Start / stop
  // ---------------------------------------------------------------------------

  private async startCaptureForTab(tabId: number, options: CaptureOptions): Promise<void> {
    if (this.captureData.has(tabId)) {
      await this.stopCapture(tabId, 'restarted');
    }
    const tab = await chrome.tabs.get(tabId);
    this.captureData.set(tabId, {
      captureId: options.captureId,
      tabId,
      tabUrl: tab.url || '',
      tabTitle: tab.title || '',
      startTime: Date.now(),
      options,
      filter: compileCaptureFilter(options.filterSpec),
      requests: new Map(),
      redirectCounts: new Map(),
      pendingRedirects: new Map(),
      maxCaptureTime: options.maxCaptureTime,
      inactivityTimeout: options.inactivityTimeout,
      includeStatic: options.includeStatic,
      seq: 0,
      totalSeen: 0,
      evictedCount: 0,
      limitReached: false,
    });
    this.setupListeners();
    this.updateLastActivityTime(tabId);
    if (options.maxCaptureTime > 0) {
      this.captureTimers.set(
        tabId,
        setTimeout(() => void this.stopCapture(tabId, 'max_capture_time'), options.maxCaptureTime),
      );
    }
  }

  /**
   * Stop capture for a tab, archive records (so they survive auto-stop) and return legacy data.
   */
  public async stopCapture(
    tabId: number,
    reason: string = 'user_request',
  ): Promise<{
    success: boolean;
    message?: string;
    data?: any;
    archive?: CaptureArchive;
    records?: CapturedRecord[];
  }> {
    const info = this.captureData.get(tabId);
    if (!info) {
      return { success: false, message: `No capture in progress for tab ${tabId}` };
    }
    this.clearTimers(tabId);
    this.captureData.delete(tabId);
    this.removeListeners();

    const endTime = Date.now();
    const records = Array.from(info.requests.values())
      .map((r) => publicRecord(r))
      .sort((a, b) => a.seq - b.seq);
    const archive = captureHistory.addTab({
      captureId: info.captureId,
      backend: 'webRequest',
      startTime: info.startTime,
      endTime,
      stoppedBy: reason,
      tabs: [{ tabId, url: info.tabUrl, title: info.tabTitle }],
      records,
      limitReached: !!info.limitReached,
      evictedCount: info.evictedCount,
      settings: { ...info.options },
    });
    const legacy = toLegacyRequests(records);
    return {
      success: true,
      archive,
      records,
      data: {
        captureId: info.captureId,
        captureStartTime: info.startTime,
        captureEndTime: endTime,
        totalDurationMs: endTime - info.startTime,
        settingsUsed: {
          maxCaptureTime: info.options.maxCaptureTime,
          inactivityTimeout: info.options.inactivityTimeout,
          includeStatic: info.options.includeStatic,
          maxRequests: info.options.maxRequests,
          filter: info.options.filterSpec,
        },
        commonRequestHeaders: legacy.commonRequestHeaders,
        commonResponseHeaders: legacy.commonResponseHeaders,
        requests: legacy.requests,
        requestCount: records.length,
        totalRequestsReceived: info.totalSeen,
        requestLimitReached: !!info.limitReached,
        evictedCount: info.evictedCount,
        stoppedBy: reason,
        tabUrl: info.tabUrl,
        tabTitle: info.tabTitle,
      },
    };
  }

  public buildOptions(args: NetworkCaptureStartToolParams): CaptureOptions {
    return {
      captureId: args.captureId || newCaptureId(),
      maxCaptureTime: clampNumber(args.maxCaptureTime, 3 * 60 * 1000, 0, 24 * 3600e3),
      inactivityTimeout: clampNumber(args.inactivityTimeout, 60 * 1000, 0, 24 * 3600e3),
      includeStatic: args.includeStatic === true,
      maxRequests: clampNumber(args.maxRequests, DEFAULT_MAX_REQUESTS, 1, MAX_REQUESTS_CAP),
      maxBodySize: clampNumber(args.maxBodySize, DEFAULT_MAX_BODY_SIZE, 1024, 50 * 1024 * 1024),
      includeTracking: args.includeTracking === true,
      captureResponseBody: IS_FIREFOX && args.captureResponseBody === true,
      filterSpec: {
        urlFilter: args.urlFilter,
        resourceTypes: args.resourceTypes,
        methods: args.methods,
      },
    };
  }

  async execute(args: NetworkCaptureStartToolParams = {}): Promise<ToolResult> {
    const options = this.buildOptions(args || {});
    try {
      let tab: chrome.tabs.Tab | undefined;
      let navigateTo: string | undefined;
      if (typeof args.tabId === 'number') {
        tab = await chrome.tabs.get(args.tabId);
      } else if (args.url) {
        let matching: chrome.tabs.Tab[] = [];
        try {
          matching = await chrome.tabs.query({ url: args.url });
        } catch {
          matching = [];
        }
        if (matching.length > 0) {
          tab = matching[0];
        } else {
          // Register capture before navigating so the initial document request is captured
          tab = await chrome.tabs.create({ url: 'about:blank', active: true });
          navigateTo = args.url;
        }
      } else {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        tab = tabs[0];
        if (!tab) return createErrorResponse('No active tab found');
      }
      if (!tab?.id) return createErrorResponse('Failed to identify or create a tab');

      try {
        await this.startCaptureForTab(tab.id, options);
      } catch (error: any) {
        return createErrorResponse(
          `Failed to start capture for tab ${tab.id}: ${error?.message || String(error)}`,
        );
      }
      if (navigateTo) {
        const live = this.captureData.get(tab.id);
        if (live) live.tabUrl = navigateTo;
        await chrome.tabs.update(tab.id, { url: navigateTo });
      } else if (args.reload) {
        await chrome.tabs.reload(tab.id, { bypassCache: true });
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: 'Network capture V2 started successfully, waiting for stop command.',
              captureId: options.captureId,
              tabId: tab.id,
              url: navigateTo || tab.url,
              maxCaptureTime: options.maxCaptureTime,
              inactivityTimeout: options.inactivityTimeout,
              includeStatic: options.includeStatic,
              maxRequests: options.maxRequests,
              filter: options.filterSpec,
              reloaded: !!args.reload && !navigateTo,
            }),
          },
        ],
        isError: false,
      };
    } catch (error: any) {
      console.error('NetworkCaptureStartTool: Critical error:', error);
      return createErrorResponse(`Error in NetworkCaptureStartTool: ${error?.message || error}`);
    }
  }
}

function legacyArchiveResponse(archive: CaptureArchive): ToolResult {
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

/**
 * Legacy stop tool (webRequest) - kept for record-replay / older clients.
 */
class NetworkCaptureStopTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NETWORK_CAPTURE_STOP;
  public static instance: NetworkCaptureStopTool | null = null;

  constructor() {
    super();
    if (NetworkCaptureStopTool.instance) {
      return NetworkCaptureStopTool.instance;
    }
    NetworkCaptureStopTool.instance = this;
  }

  async execute(): Promise<ToolResult> {
    const startTool = NetworkCaptureStartTool.instance;
    if (!startTool) return createErrorResponse('Network capture V2 start tool instance not found');

    const ongoing = startTool.activeTabIds();
    if (ongoing.length === 0) {
      // Capture may have auto-stopped (timeout / tab closed): return the archived results
      const archive = captureHistory.get();
      if (archive && archive.backend === 'webRequest' && !archive.delivered) {
        return legacyArchiveResponse(archive);
      }
      return createErrorResponse('No active network captures found in any tab.');
    }

    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTabId = activeTabs[0]?.id;
    const primaryTabId =
      activeTabId && ongoing.includes(activeTabId) ? activeTabId : (ongoing[0] as number);

    const stopResult = await startTool.stopCapture(primaryTabId);
    for (const tabId of ongoing.filter((id) => id !== primaryTabId)) {
      await startTool.stopCapture(tabId).catch(() => {});
    }
    if (!stopResult.success) {
      return createErrorResponse(stopResult.message || 'Failed to stop network capture');
    }
    if (stopResult.archive) stopResult.archive.delivered = true;
    const d = stopResult.data || {};
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            message: `Capture complete. ${d.requestCount || 0} requests captured.`,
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
            totalRequestsReceived: d.totalRequestsReceived || 0,
            requestLimitReached: d.requestLimitReached || false,
            stoppedBy: d.stoppedBy,
            remainingCaptures: startTool.activeTabIds(),
          }),
        },
      ],
      isError: false,
    };
  }
}

export { NetworkCaptureStartTool, legacyArchiveResponse };
export const networkCaptureStartTool = new NetworkCaptureStartTool();
export const networkCaptureStopTool = new NetworkCaptureStopTool();
