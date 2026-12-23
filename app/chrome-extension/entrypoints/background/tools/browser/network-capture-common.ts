/**
 * Shared types and helpers for network capture backends (webRequest / debugger):
 * - capture-time filters (url / resource type / method)
 * - query helpers (status filters, incremental listing, body search)
 * - archive of finished captures (so auto-stopped captures are not lost)
 * - HAR 1.2 export, curl generation, file saving via chrome.downloads
 */

import { toDownloadableUrl } from '@/utils/browser-env';

export type CaptureBackend = 'webRequest' | 'debugger';

export interface WsFrame {
  direction: 'sent' | 'received';
  /** epoch ms */
  time: number;
  /** 1 = text, 2 = binary (data is base64), 8 = close, 9/10 = ping/pong */
  opcode: number;
  data: string;
  size: number;
  truncated?: boolean;
}

export interface SseMessage {
  time: number;
  eventName?: string;
  eventId?: string;
  data: string;
  truncated?: boolean;
}

export interface CapturedRecord {
  /** Unique key within a capture (CDP/webRequest requestId, suffixed for redirect hops / child targets) */
  requestId: string;
  /** Monotonic sequence number within a capture (use with sinceSeq for incremental polling) */
  seq: number;
  tabId: number;
  url: string;
  method: string;
  /** Resource type (CDP names e.g. Document/XHR/Fetch/Script/WebSocket/EventSource or webRequest names) */
  type: string;
  /** Legacy field: debugger backend = lifecycle state string, webRequest backend = HTTP status code */
  status?: string | number;
  state?: 'pending' | 'complete' | 'error';
  statusCode?: number;
  statusText?: string;
  mimeType?: string;
  protocol?: string;
  remoteAddress?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  requestBodyEncoding?: 'base64';
  requestBodyTruncated?: boolean;
  responseBody?: string;
  base64Encoded?: boolean;
  responseBodyTruncated?: boolean;
  /** Decoded size of the full response body in bytes (when known) */
  responseBodySize?: number;
  responseBodyError?: string;
  /** epoch ms */
  requestTime: number;
  responseTime?: number;
  endTime?: number;
  encodedDataLength?: number;
  responseSize?: number;
  errorText?: string;
  canceled?: boolean;
  fromCache?: boolean;
  fromServiceWorker?: boolean;
  redirectURL?: string;
  redirectedFrom?: string;
  initiator?: { type?: string; url?: string; lineNumber?: number };
  frameId?: string | number;
  /** CDP child session (OOPIF / worker) the request came from */
  targetType?: string;
  timing?: any;
  wsFrames?: WsFrame[];
  wsFramesDropped?: number;
  sseMessages?: SseMessage[];
  sseMessagesDropped?: number;
  [key: string]: any;
}

export interface CaptureFilterSpec {
  urlFilter?: string;
  resourceTypes?: string[];
  methods?: string[];
}

export interface CompiledCaptureFilter {
  spec: CaptureFilterSpec;
  test(url: string, method: string | undefined, type: string | undefined): boolean;
  hasTypeFilter: boolean;
  /** true when resourceTypes explicitly asks for this (static) type */
  explicitlyWantsType(type: string | undefined): boolean;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/** Parse "/regex/flags" or plain substring into a matcher (case-insensitive substring by default) */
export function compileUrlMatcher(pattern?: string): ((url: string) => boolean) | null {
  if (!pattern || typeof pattern !== 'string') return null;
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  const m = /^\/(.+)\/([gimsuy]*)$/.exec(trimmed);
  if (m) {
    try {
      const re = new RegExp(m[1], m[2].replace('g', ''));
      return (url) => re.test(url);
    } catch {
      // fall back to substring
    }
  }
  const needle = trimmed.toLowerCase();
  return (url) =>
    String(url || '')
      .toLowerCase()
      .includes(needle);
}

const TYPE_ALIASES: Record<string, string[]> = {
  xhr: ['xhr', 'xmlhttprequest', 'fetch'],
  fetch: ['fetch', 'xmlhttprequest', 'xhr'],
  xmlhttprequest: ['xhr', 'xmlhttprequest', 'fetch'],
  document: ['document', 'main_frame', 'sub_frame'],
  main_frame: ['main_frame', 'document'],
  sub_frame: ['sub_frame', 'document'],
  websocket: ['websocket'],
  eventsource: ['eventsource'],
  sse: ['eventsource'],
  script: ['script'],
  stylesheet: ['stylesheet'],
  css: ['stylesheet'],
  image: ['image', 'imageset'],
  font: ['font'],
  media: ['media'],
  ping: ['ping', 'beacon'],
  beacon: ['ping', 'beacon'],
  preflight: ['preflight'],
  other: ['other'],
};

export function normalizeTypeList(types?: unknown): string[] {
  if (!types) return [];
  const list = Array.isArray(types) ? types : String(types).split(/[\s,]+/);
  const out = new Set<string>();
  for (const t of list) {
    const k = String(t || '')
      .trim()
      .toLowerCase();
    if (!k) continue;
    for (const alias of TYPE_ALIASES[k] || [k]) out.add(alias);
  }
  return Array.from(out);
}

export function normalizeMethodList(methods?: unknown): string[] {
  if (!methods) return [];
  const list = Array.isArray(methods) ? methods : String(methods).split(/[\s,]+/);
  return list
    .map((m) =>
      String(m || '')
        .trim()
        .toUpperCase(),
    )
    .filter(Boolean);
}

export function typeMatches(type: string | undefined, wanted: string[]): boolean {
  if (wanted.length === 0) return true;
  const t = String(type || 'other').toLowerCase();
  return wanted.includes(t);
}

export function compileCaptureFilter(spec: CaptureFilterSpec): CompiledCaptureFilter | null {
  const urlMatcher = compileUrlMatcher(spec.urlFilter);
  const types = normalizeTypeList(spec.resourceTypes);
  const methods = normalizeMethodList(spec.methods);
  if (!urlMatcher && types.length === 0 && methods.length === 0) return null;
  return {
    spec,
    hasTypeFilter: types.length > 0,
    explicitlyWantsType: (type) => types.length > 0 && typeMatches(type, types),
    test(url, method, type) {
      if (urlMatcher && !urlMatcher(url)) return false;
      if (methods.length && !methods.includes(String(method || 'GET').toUpperCase())) return false;
      if (types.length && !typeMatches(type, types)) return false;
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

export interface RecordQuery {
  urlFilter?: string;
  methods?: string[] | string;
  resourceTypes?: string[] | string;
  /** "200", "2xx", "4xx,5xx", ">=400", "error", "pending" */
  statusFilter?: string | number;
  /** substring (or /regex/) searched in URL, request/response headers and bodies, WS/SSE payloads */
  search?: string;
  sinceSeq?: number;
  tabId?: number;
}

function compileStatusFilter(filter?: string | number): ((r: CapturedRecord) => boolean) | null {
  if (filter === undefined || filter === null || filter === '') return null;
  const parts = String(filter)
    .split(/[\s,|]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const preds = parts.map((p): ((r: CapturedRecord) => boolean) => {
    if (p === 'error' || p === 'failed') return (r) => recordState(r) === 'error';
    if (p === 'pending') return (r) => recordState(r) === 'pending';
    if (p === 'complete' || p === 'ok') return (r) => recordState(r) === 'complete';
    const xx = /^([1-5])xx$/.exec(p);
    if (xx) {
      const d = Number(xx[1]);
      return (r) => Math.floor((r.statusCode || 0) / 100) === d;
    }
    const cmp = /^(>=|<=|>|<|!=|=)?(\d{3})$/.exec(p);
    if (cmp) {
      const n = Number(cmp[2]);
      switch (cmp[1]) {
        case '>=':
          return (r) => (r.statusCode || 0) >= n;
        case '<=':
          return (r) => !!r.statusCode && r.statusCode <= n;
        case '>':
          return (r) => (r.statusCode || 0) > n;
        case '<':
          return (r) => !!r.statusCode && r.statusCode < n;
        case '!=':
          return (r) => r.statusCode !== n;
        default:
          return (r) => r.statusCode === n;
      }
    }
    return () => false;
  });
  return (r) => preds.some((pr) => pr(r));
}

export function recordState(r: CapturedRecord): 'pending' | 'complete' | 'error' {
  if (r.state) return r.state;
  if (r.errorText && !r.statusCode) return 'error';
  if (typeof r.status === 'string') {
    if (r.status === 'error') return 'error';
    if (r.status === 'complete') return 'complete';
    return 'pending';
  }
  return r.statusCode ? 'complete' : 'pending';
}

export function compileRecordQuery(q: RecordQuery): (r: CapturedRecord) => boolean {
  const urlMatcher = compileUrlMatcher(q.urlFilter);
  const types = normalizeTypeList(q.resourceTypes);
  const methods = normalizeMethodList(q.methods);
  const statusPred = compileStatusFilter(q.statusFilter);
  const searchMatcher = compileUrlMatcher(q.search);
  const sinceSeq = typeof q.sinceSeq === 'number' ? q.sinceSeq : undefined;
  return (r) => {
    if (sinceSeq !== undefined && r.seq <= sinceSeq) return false;
    if (typeof q.tabId === 'number' && r.tabId !== q.tabId) return false;
    if (urlMatcher && !urlMatcher(r.url)) return false;
    if (methods.length && !methods.includes(String(r.method || '').toUpperCase())) return false;
    if (types.length && !typeMatches(r.type, types)) return false;
    if (statusPred && !statusPred(r)) return false;
    if (searchMatcher && !searchMatcher(searchableText(r))) return false;
    return true;
  };
}

function searchableText(r: CapturedRecord): string {
  const parts: string[] = [r.url];
  if (r.requestHeaders) parts.push(JSON.stringify(r.requestHeaders));
  if (r.responseHeaders) parts.push(JSON.stringify(r.responseHeaders));
  if (r.requestBody) parts.push(r.requestBody);
  if (r.responseBody) {
    parts.push(r.base64Encoded ? tryDecodeBase64Text(r.responseBody) || '' : r.responseBody);
  }
  if (r.wsFrames) for (const f of r.wsFrames) parts.push(f.data);
  if (r.sseMessages) for (const m of r.sseMessages) parts.push(m.data);
  return parts.join('\n');
}

export function durationOf(r: CapturedRecord): number | undefined {
  const end = r.endTime || r.responseTime;
  if (!end || !r.requestTime) return undefined;
  return Math.max(0, Math.round(end - r.requestTime));
}

export function toSummary(r: CapturedRecord, urlMax = 500) {
  const url = r.url && r.url.length > urlMax ? `${r.url.slice(0, urlMax)}…` : r.url;
  const s: Record<string, unknown> = {
    seq: r.seq,
    requestId: r.requestId,
    tabId: r.tabId,
    method: r.method,
    url,
    type: r.type,
    state: recordState(r),
  };
  if (r.statusCode !== undefined) s.statusCode = r.statusCode;
  if (r.mimeType) s.mimeType = r.mimeType;
  const d = durationOf(r);
  if (d !== undefined) s.durationMs = d;
  const size = r.encodedDataLength ?? r.responseSize;
  if (size !== undefined) s.transferSize = size;
  if (r.requestBody) s.requestBodyLength = r.requestBody.length;
  if (r.responseBody !== undefined) {
    s.responseBodyLength = r.responseBodySize ?? r.responseBody.length;
    if (r.responseBodyTruncated) s.responseBodyTruncated = true;
  }
  if (r.redirectURL) s.redirectURL = r.redirectURL;
  if (r.errorText) s.errorText = r.errorText;
  if (r.fromCache) s.fromCache = true;
  if (r.fromServiceWorker) s.fromServiceWorker = true;
  if (r.targetType) s.targetType = r.targetType;
  if (r.wsFrames) s.wsFrameCount = r.wsFrames.length + (r.wsFramesDropped || 0);
  if (r.sseMessages) s.sseMessageCount = r.sseMessages.length + (r.sseMessagesDropped || 0);
  return s;
}

/** Strip private (underscore-prefixed) fields */
export function publicRecord<T extends Record<string, any>>(r: T): T {
  const out: Record<string, any> = {};
  for (const k of Object.keys(r)) {
    if (!k.startsWith('_')) out[k] = r[k];
  }
  return out as T;
}

/** Return a copy whose bodies/frames are truncated to maxChars (for MCP output size control) */
export function limitRecordBodies(r: CapturedRecord, maxChars: number): CapturedRecord {
  if (!(maxChars >= 0)) return r;
  const out: CapturedRecord = { ...r };
  if (out.responseBody && out.responseBody.length > maxChars) {
    out.responseBody = out.base64Encoded
      ? out.responseBody.slice(0, Math.floor(maxChars / 4) * 4)
      : out.responseBody.slice(0, maxChars);
    out.responseBodyTruncated = true;
    out.responseBodySize = out.responseBodySize ?? r.responseBody!.length;
  }
  if (out.requestBody && out.requestBody.length > maxChars) {
    out.requestBody = out.requestBody.slice(0, maxChars);
    out.requestBodyTruncated = true;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Header helpers
// ---------------------------------------------------------------------------

export function headersArrayToRecord(
  headers?: Array<{ name: string; value?: string }> | null,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const h of headers) {
    if (!h || !h.name) continue;
    // Multiple headers with same name (e.g. set-cookie) are joined with "\n" (CDP convention)
    out[h.name] = out[h.name] !== undefined ? `${out[h.name]}\n${h.value || ''}` : h.value || '';
  }
  return out;
}

export function getHeader(headers: Record<string, string> | undefined, name: string) {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

/** Merge headers, replacing case-insensitively equal names (extra-info headers win) */
export function mergeHeaders(
  base: Record<string, string> | undefined,
  extra: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!extra) return base;
  const out: Record<string, string> = { ...(base || {}) };
  for (const k of Object.keys(extra)) {
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === k.toLowerCase() && existing !== k) delete out[existing];
    }
    out[k] = extra[k];
  }
  return out;
}

/** Legacy output helper: header (name,value) pairs present in every request */
export function analyzeCommonHeaders(
  requests: CapturedRecord[],
  key: 'requestHeaders' | 'responseHeaders',
): Record<string, string> {
  const withHeaders = requests.filter((r) => r[key] && Object.keys(r[key]!).length > 0);
  if (withHeaders.length === 0) return {};
  const first = withHeaders[0][key]!;
  const common: Record<string, string> = {};
  for (const name of Object.keys(first)) {
    const value = first[name];
    if (withHeaders.every((r) => getHeader(r[key], name) === value)) common[name] = value;
  }
  return common;
}

export function filterOutCommonHeaders(
  headers: Record<string, string> | undefined,
  common: Record<string, string>,
): Record<string, string> {
  if (!headers) return {};
  const lowerCommon: Record<string, string> = {};
  for (const k of Object.keys(common)) lowerCommon[k.toLowerCase()] = common[k];
  const out: Record<string, string> = {};
  for (const k of Object.keys(headers)) {
    const lk = k.toLowerCase();
    if (!(lk in lowerCommon) || lowerCommon[lk] !== headers[k]) out[k] = headers[k];
  }
  return out;
}

/** Legacy output format: common headers extracted, per-request specific headers */
export function toLegacyRequests(records: CapturedRecord[]) {
  const commonRequestHeaders = analyzeCommonHeaders(records, 'requestHeaders');
  const commonResponseHeaders = analyzeCommonHeaders(records, 'responseHeaders');
  const requests = records.map((r) => {
    const out: Record<string, any> = publicRecord({ ...r });
    out.specificRequestHeaders = filterOutCommonHeaders(r.requestHeaders, commonRequestHeaders);
    out.specificResponseHeaders = filterOutCommonHeaders(r.responseHeaders, commonResponseHeaders);
    delete out.requestHeaders;
    delete out.responseHeaders;
    return out;
  });
  return { commonRequestHeaders, commonResponseHeaders, requests };
}

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(bin);
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Decode bytes as UTF-8 text if they look textual, otherwise return null */
export function bytesToTextIfUtf8(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Reject strings with many control chars (likely binary, e.g. protobuf)
    let ctrl = 0;
    const n = Math.min(text.length, 4096);
    for (let i = 0; i < n; i++) {
      const c = text.charCodeAt(i);
      if (c < 9 || (c > 13 && c < 32)) ctrl++;
    }
    return ctrl > n * 0.05 ? null : text;
  } catch {
    return null;
  }
}

export function tryDecodeBase64Text(b64: string): string | null {
  try {
    return bytesToTextIfUtf8(base64ToBytes(b64));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Archive of finished captures
// ---------------------------------------------------------------------------

export interface CaptureTabInfo {
  tabId: number;
  url?: string;
  title?: string;
}

export interface CaptureArchive {
  captureId: string;
  backend: CaptureBackend;
  startTime: number;
  endTime: number;
  stoppedBy: string;
  tabs: CaptureTabInfo[];
  records: CapturedRecord[];
  limitReached: boolean;
  evictedCount: number;
  settings: Record<string, unknown>;
  /** true once a stop call has returned this archive to a client */
  delivered: boolean;
}

const MAX_ARCHIVES = 5;

class CaptureHistory {
  private archives: CaptureArchive[] = [];

  /** Add (or merge into an existing archive with the same captureId, for multi-tab captures) */
  addTab(entry: Omit<CaptureArchive, 'delivered'>): CaptureArchive {
    const existing = this.archives.find((a) => a.captureId === entry.captureId);
    if (existing) {
      existing.tabs.push(...entry.tabs);
      existing.records.push(...entry.records);
      existing.records.sort((a, b) => a.seq - b.seq || a.requestTime - b.requestTime);
      existing.endTime = Math.max(existing.endTime, entry.endTime);
      existing.startTime = Math.min(existing.startTime, entry.startTime);
      existing.limitReached = existing.limitReached || entry.limitReached;
      existing.evictedCount += entry.evictedCount;
      return existing;
    }
    const archive: CaptureArchive = { ...entry, delivered: false };
    this.archives.push(archive);
    while (this.archives.length > MAX_ARCHIVES) this.archives.shift();
    return archive;
  }

  get(captureId?: string): CaptureArchive | undefined {
    if (captureId) return this.archives.find((a) => a.captureId === captureId);
    return this.archives[this.archives.length - 1];
  }

  list(): CaptureArchive[] {
    return [...this.archives];
  }

  clear(captureId?: string): number {
    const before = this.archives.length;
    this.archives = captureId ? this.archives.filter((a) => a.captureId !== captureId) : [];
    return before - this.archives.length;
  }
}

export const captureHistory = new CaptureHistory();

let globalSeq = 0;
/** Global monotonic sequence (shared by all tabs/backends so sinceSeq polling works across tabs) */
export function nextSeq(): number {
  return ++globalSeq;
}

export function newCaptureId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `cap_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

// ---------------------------------------------------------------------------
// curl
// ---------------------------------------------------------------------------

function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

const CURL_SKIP_HEADERS = new Set(['content-length', 'host', 'connection', 'accept-encoding']);

export function toCurl(r: CapturedRecord): string {
  const parts: string[] = ['curl', shellQuote(r.url)];
  const method = String(r.method || 'GET').toUpperCase();
  const hasBody = !!r.requestBody;
  if (!(method === 'GET' && !hasBody) && !(method === 'POST' && hasBody)) {
    parts.push('-X', method);
  }
  for (const [k, v] of Object.entries(r.requestHeaders || {})) {
    if (k.startsWith(':')) continue; // HTTP/2 pseudo headers
    if (CURL_SKIP_HEADERS.has(k.toLowerCase())) continue;
    for (const line of String(v).split('\n')) parts.push('-H', shellQuote(`${k}: ${line}`));
  }
  if (hasBody) {
    if (r.requestBodyEncoding === 'base64') {
      parts.push('--data-binary', `@<(echo ${shellQuote(r.requestBody!)} | base64 -d)`);
    } else {
      parts.push('--data-raw', shellQuote(r.requestBody!));
    }
  }
  parts.push('--compressed');
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// HAR 1.2
// ---------------------------------------------------------------------------

function harHeaders(h?: Record<string, string>) {
  const out: Array<{ name: string; value: string }> = [];
  for (const [name, value] of Object.entries(h || {})) {
    for (const line of String(value).split('\n')) out.push({ name, value: line });
  }
  return out;
}

function harQuery(url: string) {
  try {
    const u = new URL(url);
    return Array.from(u.searchParams.entries()).map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function harCookies(header?: string, isSetCookie = false) {
  if (!header) return [];
  if (isSetCookie) {
    return header
      .split('\n')
      .map((line) => {
        const [pair] = line.split(';');
        const idx = pair.indexOf('=');
        return idx > 0
          ? { name: pair.slice(0, idx).trim(), value: pair.slice(idx + 1).trim() }
          : null;
      })
      .filter(Boolean);
  }
  return header
    .split(';')
    .map((p) => {
      const idx = p.indexOf('=');
      return idx > 0 ? { name: p.slice(0, idx).trim(), value: p.slice(idx + 1).trim() } : null;
    })
    .filter(Boolean);
}

function harTimings(r: CapturedRecord, total: number) {
  const t = r.timing;
  const timings = {
    blocked: -1,
    dns: -1,
    connect: -1,
    ssl: -1,
    send: 0,
    wait: Math.max(0, total),
    receive: 0,
  };
  if (t && typeof t === 'object' && typeof t.sendStart === 'number') {
    const span = (a: number, b: number) => (a >= 0 && b >= 0 ? Math.max(0, b - a) : -1);
    timings.dns = span(t.dnsStart, t.dnsEnd);
    timings.connect = span(t.connectStart, t.connectEnd);
    timings.ssl = span(t.sslStart, t.sslEnd);
    timings.send = Math.max(0, t.sendEnd - t.sendStart);
    timings.wait = Math.max(0, (t.receiveHeadersEnd ?? t.sendEnd) - t.sendEnd);
    const firstStart = [t.dnsStart, t.connectStart, t.sendStart].find((v) => v >= 0) ?? 0;
    timings.blocked = Math.max(0, firstStart);
    timings.receive = Math.max(0, total - (t.receiveHeadersEnd ?? 0));
  }
  return timings;
}

export function toHarEntry(r: CapturedRecord) {
  const total = durationOf(r) ?? 0;
  const reqMime = getHeader(r.requestHeaders, 'content-type') || '';
  const entry: Record<string, any> = {
    startedDateTime: new Date(r.requestTime || Date.now()).toISOString(),
    time: total,
    request: {
      method: r.method,
      url: r.url,
      httpVersion: r.protocol || 'HTTP/1.1',
      cookies: harCookies(getHeader(r.requestHeaders, 'cookie')),
      headers: harHeaders(r.requestHeaders),
      queryString: harQuery(r.url),
      headersSize: -1,
      bodySize: r.requestBody ? r.requestBody.length : 0,
    },
    response: {
      status: r.statusCode || 0,
      statusText: r.statusText || '',
      httpVersion: r.protocol || 'HTTP/1.1',
      cookies: harCookies(getHeader(r.responseHeaders, 'set-cookie'), true),
      headers: harHeaders(r.responseHeaders),
      content: {
        size: r.responseBodySize ?? (r.responseBody ? r.responseBody.length : 0),
        mimeType: r.mimeType || getHeader(r.responseHeaders, 'content-type') || 'x-unknown',
      } as Record<string, any>,
      redirectURL: r.redirectURL || getHeader(r.responseHeaders, 'location') || '',
      headersSize: -1,
      bodySize: r.encodedDataLength ?? r.responseSize ?? -1,
    },
    cache: {},
    timings: harTimings(r, total),
    _resourceType: String(r.type || 'other').toLowerCase(),
    _requestId: r.requestId,
    _tabId: r.tabId,
  };
  if (r.requestBody) {
    entry.request.postData = {
      mimeType: reqMime,
      text: r.requestBody,
      ...(r.requestBodyEncoding === 'base64' ? { encoding: 'base64' } : {}),
    };
  }
  if (r.responseBody !== undefined) {
    entry.response.content.text = r.responseBody;
    if (r.base64Encoded) entry.response.content.encoding = 'base64';
    if (r.responseBodyTruncated) entry.response.content.comment = 'truncated';
  }
  if (r.remoteAddress) entry.serverIPAddress = String(r.remoteAddress).replace(/:\d+$/, '');
  if (r.errorText) entry._error = r.errorText;
  if (r.wsFrames) {
    entry._webSocketMessages = r.wsFrames.map((f) => ({
      type: f.direction === 'sent' ? 'send' : 'receive',
      time: f.time / 1000,
      opcode: f.opcode,
      data: f.data,
    }));
  }
  if (r.sseMessages) {
    entry._eventSourceMessages = r.sseMessages.map((m) => ({
      time: m.time / 1000,
      eventName: m.eventName,
      eventId: m.eventId,
      data: m.data,
    }));
  }
  return entry;
}

export function buildHar(
  records: CapturedRecord[],
  meta: { tabs?: CaptureTabInfo[]; captureId?: string; version?: string },
) {
  const pages = (meta.tabs || []).map((t, i) => ({
    startedDateTime: new Date(records[0]?.requestTime || Date.now()).toISOString(),
    id: `page_${t.tabId ?? i}`,
    title: t.title || t.url || '',
    pageTimings: {},
  }));
  return {
    log: {
      version: '1.2',
      creator: { name: 'mcp-chrome', version: meta.version || '1.0' },
      pages,
      entries: records.map((r) => ({ pageref: `page_${r.tabId}`, ...toHarEntry(r) })),
      comment: meta.captureId ? `captureId=${meta.captureId}` : undefined,
    },
  };
}

// ---------------------------------------------------------------------------
// Saving files
// ---------------------------------------------------------------------------

/**
 * Save text into the browser's Downloads directory (chrome.downloads can't write outside it).
 * `filename` may contain sub-directories relative to Downloads.
 */
export async function saveTextToDownloads(
  text: string,
  filename: string,
  mimeType = 'application/json',
): Promise<{ downloadId: number; filename: string; fullPath?: string; bytes: number }> {
  let safe = String(filename || '')
    .replace(/\\/g, '/')
    .replace(/^([A-Za-z]:)?\/+/, '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    // eslint-disable-next-line no-control-regex
    .map((seg) => seg.replace(/[<>:"|?*\u0000-\u001f]/g, '_'))
    .join('/');
  if (!safe) safe = `network_capture_${new Date().toISOString().replace(/[:.]/g, '-')}.har`;

  // Preferred: let the native host write the file. Arc (and some other Chromium builds)
  // cancel extension-initiated data: URL downloads with USER_CANCELED.
  try {
    const { sendNativeFileOperation } = await import('../../native-host');
    const res = await sendNativeFileOperation({
      action: 'writeTextFile',
      fileName: safe,
      content: text,
    });
    if (res.success && res.filePath) {
      return { downloadId: -1, filename: safe, fullPath: res.filePath, bytes: text.length };
    }
    console.warn('[network-capture] native write failed, falling back to downloads:', res.error);
  } catch (e) {
    console.warn('[network-capture] native write unavailable, falling back to downloads:', e);
  }

  const b64 = utf8ToBase64(text);
  const downloadId = await chrome.downloads.download({
    url: toDownloadableUrl(`data:${mimeType};base64,${b64}`),
    filename: safe,
    saveAs: false,
    conflictAction: 'uniquify',
  });
  let fullPath: string | undefined;
  for (let i = 0; i < 50; i++) {
    try {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item?.filename) fullPath = item.filename;
      if (item && (item.state === 'complete' || item.state === 'interrupted')) {
        if (item.state === 'interrupted') {
          throw new Error(`Download interrupted: ${item.error || 'unknown error'}`);
        }
        break;
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Download interrupted')) throw e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { downloadId, filename: safe, fullPath, bytes: text.length };
}
