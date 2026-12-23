import { IS_FIREFOX } from '@/utils/browser-env';
import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { networkCaptureStartTool } from './network-capture-web-request';
import { networkDebuggerStartTool } from './network-capture-debugger';
import {
  buildHar,
  captureHistory,
  CaptureArchive,
  CaptureBackend,
  CapturedRecord,
  compileRecordQuery,
  limitRecordBodies,
  publicRecord,
  RecordQuery,
  saveTextToDownloads,
  toCurl,
  toLegacyRequests,
  toSummary,
} from './network-capture-common';

type Action = 'start' | 'stop' | 'list' | 'get' | 'export' | 'clear' | 'status';
const ACTIONS: Action[] = ['start', 'stop', 'list', 'get', 'export', 'clear', 'status'];

interface NetworkCaptureToolParams {
  action: Action;
  // start
  needResponseBody?: boolean;
  url?: string;
  tabId?: number;
  reload?: boolean;
  maxCaptureTime?: number;
  inactivityTimeout?: number;
  includeStatic?: boolean;
  includeTracking?: boolean;
  maxRequests?: number;
  maxBodySize?: number;
  // start (capture filter) / list / export (query filter)
  urlFilter?: string;
  resourceTypes?: string[] | string;
  methods?: string[] | string;
  // list / export
  statusFilter?: string | number;
  search?: string;
  sinceSeq?: number;
  offset?: number;
  limit?: number;
  // get
  requestId?: string;
  requestIds?: string[] | string;
  includeBodies?: boolean;
  maxBodyChars?: number;
  // stop
  summary?: boolean;
  // export
  filename?: string;
  inline?: boolean;
  // list/get/export/clear/stop: which capture (default: active capture, else most recent)
  captureId?: string;
}

function textResult(obj: unknown, isError = false): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }], isError };
}

function toNumber(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function toBool(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  return String(v).toLowerCase() === 'true';
}

function activeBackend(): CaptureBackend | null {
  if (networkDebuggerStartTool.isActive()) return 'debugger';
  if (networkCaptureStartTool.isActive()) return 'webRequest';
  return null;
}

function activeCaptureIds(): string[] {
  const ids = new Set<string>();
  for (const tabId of networkDebuggerStartTool.activeTabIds()) {
    const id = networkDebuggerStartTool.getActiveInfo(tabId)?.captureId;
    if (id) ids.add(id);
  }
  for (const tabId of networkCaptureStartTool.activeTabIds()) {
    const id = networkCaptureStartTool.getActiveInfo(tabId)?.captureId;
    if (id) ids.add(id);
  }
  return Array.from(ids);
}

interface RecordSource {
  live: boolean;
  captureId?: string;
  backend?: CaptureBackend;
  records: CapturedRecord[];
  archive?: CaptureArchive;
}

/**
 * Records to query: live records of the active capture (plus already archived tabs of the same
 * capture, e.g. a closed popup tab), else an archived capture.
 */
function resolveSource(captureId?: string): RecordSource | null {
  const backend = activeBackend();
  const activeIds = activeCaptureIds();
  if (backend && (!captureId || activeIds.includes(captureId))) {
    const live =
      backend === 'debugger'
        ? networkDebuggerStartTool.getLiveRecords()
        : networkCaptureStartTool.getLiveRecords();
    const id = captureId || activeIds[0];
    const archived = id ? captureHistory.get(id)?.records || [] : [];
    const records = [...archived, ...live.map((r) => publicRecord(r))].sort(
      (a, b) => a.seq - b.seq,
    );
    return { live: true, captureId: id, backend, records };
  }
  const archive = captureHistory.get(captureId);
  if (!archive) return null;
  return {
    live: false,
    captureId: archive.captureId,
    backend: archive.backend,
    records: archive.records,
    archive,
  };
}

function queryFrom(args: NetworkCaptureToolParams): RecordQuery {
  return {
    urlFilter: args.urlFilter,
    methods: args.methods,
    resourceTypes: args.resourceTypes,
    statusFilter: args.statusFilter,
    search: args.search,
    sinceSeq: toNumber(args.sinceSeq),
    tabId: toNumber(args.tabId),
  };
}

function parseIdList(v: unknown): string[] {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v.map(String);
  const s = String(v).trim();
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // fall through
    }
  }
  return s.split(/[\s,]+/).filter(Boolean);
}

/** Look up a captured request across live and archived captures */
export function findCapturedRequest(
  requestId: string,
  captureId?: string,
): CapturedRecord | undefined {
  const source = resolveSource(captureId);
  const hit = source?.records.find((r) => r.requestId === requestId);
  if (hit) return hit;
  for (const a of captureHistory.list().reverse()) {
    if (captureId && a.captureId !== captureId) continue;
    const r = a.records.find((x) => x.requestId === requestId);
    if (r) return r;
  }
  return undefined;
}

/**
 * Unified Network Capture Tool
 *
 * - start: begin capture (webRequest backend by default; needResponseBody=true -> debugger backend
 *   with response bodies, raw headers incl. cookies, WebSocket frames, SSE, OOPIF/worker requests)
 * - list:  compact, filterable, paginated listing; works while capturing (incremental via sinceSeq)
 *          and after stop (finished captures are kept)
 * - get:   full details for request(s): headers, bodies, timing, redirects, WS frames, curl command
 * - stop:  stop capturing and return results (legacy format; summary=true for compact output)
 * - export: HAR 1.2 file (saved under the Downloads folder) or inline HAR
 * - clear / status
 */
class NetworkCaptureTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NETWORK_CAPTURE;

  async execute(args: NetworkCaptureToolParams): Promise<ToolResult> {
    const action = args?.action;
    if (!ACTIONS.includes(action)) {
      return createErrorResponse(
        `Parameter [action] is required and must be one of: ${ACTIONS.join(', ')}`,
      );
    }
    try {
      switch (action) {
        case 'start':
          return await this.handleStart(args);
        case 'stop':
          return await this.handleStop(args);
        case 'list':
          return this.handleList(args);
        case 'get':
          return await this.handleGet(args);
        case 'export':
          return await this.handleExport(args);
        case 'clear':
          return this.handleClear(args);
        case 'status':
          return this.handleStatus();
      }
    } catch (error) {
      return createErrorResponse(
        `chrome_network_capture ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return createErrorResponse('Unknown action');
  }

  private async handleStart(args: NetworkCaptureToolParams): Promise<ToolResult> {
    const active = activeBackend();
    if (active) {
      return createErrorResponse(
        `Network capture is already active in ${active} mode (captureId=${activeCaptureIds().join(',')}). Stop it before starting a new capture, or use action="list" to read it.`,
      );
    }
    const wantBody = toBool(args.needResponseBody) === true;
    const startArgs = {
      url: args.url,
      tabId: toNumber(args.tabId),
      reload: toBool(args.reload) === true,
      maxCaptureTime: toNumber(args.maxCaptureTime),
      inactivityTimeout: toNumber(args.inactivityTimeout),
      includeStatic: toBool(args.includeStatic) === true,
      includeTracking: toBool(args.includeTracking) === true,
      maxRequests: toNumber(args.maxRequests),
      maxBodySize: toNumber(args.maxBodySize),
      urlFilter: args.urlFilter,
      resourceTypes: args.resourceTypes as any,
      methods: args.methods as any,
    };
    // Firefox 没有 debugger 后端，但 webRequest 能直接拿到响应体
    const useDebugger = wantBody && !IS_FIREFOX;
    const result = useDebugger
      ? await networkDebuggerStartTool.execute(startArgs)
      : await networkCaptureStartTool.execute({ ...startArgs, captureResponseBody: wantBody });
    return decorateJsonResult(result, {
      backend: useDebugger ? 'debugger' : 'webRequest',
      needResponseBody: wantBody,
      hint: 'Use action="list" (with sinceSeq for incremental polling) to inspect while capturing, action="get" for details/curl, action="stop" to finish, action="export" for HAR.',
    });
  }

  private async handleStop(args: NetworkCaptureToolParams): Promise<ToolResult> {
    const debuggerTabs = networkDebuggerStartTool.activeTabIds();
    const webTabs = networkCaptureStartTool.activeTabIds();

    let archive: CaptureArchive | undefined;
    let primaryTabId: number | undefined;
    let alreadyStopped = false;

    if (debuggerTabs.length === 0 && webTabs.length === 0) {
      // Auto-stopped (inactivity / max time / tab closed) captures are archived, not lost
      archive = captureHistory.get(args.captureId);
      if (!archive || (archive.delivered && !args.captureId)) {
        return createErrorResponse(
          archive
            ? `No active network capture. The last capture (${archive.captureId}, stopped by ${archive.stoppedBy}) was already returned; use action="list"/"get"/"export" with captureId to query it again.`
            : 'No active network captures found in any tab.',
        );
      }
      alreadyStopped = true;
    } else {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const all = [...debuggerTabs, ...webTabs];
      primaryTabId = activeTab?.id && all.includes(activeTab.id) ? activeTab.id : all[0];
      // Stop everything (primary first); every tab's data is archived and merged per captureId
      const order = [primaryTabId!, ...all.filter((id) => id !== primaryTabId)];
      for (const tabId of order) {
        const r = debuggerTabs.includes(tabId)
          ? await networkDebuggerStartTool.stopCapture(tabId, 'user_request')
          : await networkCaptureStartTool.stopCapture(tabId, 'user_request');
        if (r?.archive && (!archive || tabId === primaryTabId)) archive = r.archive;
      }
    }

    if (!archive) return createErrorResponse('Failed to stop network capture.');
    archive.delivered = true;

    // Default cap keeps the stop payload manageable; full bodies remain available via get/export
    const maxBodyChars = toNumber(args.maxBodyChars) ?? 20_000;
    const records = archive.records.map((r) => limitRecordBodies(r, maxBodyChars));
    const primaryTab = archive.tabs.find((t) => t.tabId === primaryTabId) || archive.tabs[0];
    const base = {
      success: true,
      message: alreadyStopped
        ? `Capture had already stopped (${archive.stoppedBy}). ${records.length} requests captured.`
        : `Capture complete. ${records.length} requests captured.`,
      captureId: archive.captureId,
      backend: archive.backend,
      needResponseBody:
        archive.backend === 'debugger' || (archive.settings as any)?.captureResponseBody === true,
      stoppedBy: archive.stoppedBy,
      tabId: primaryTab?.tabId,
      tabUrl: primaryTab?.url || 'N/A',
      tabTitle: primaryTab?.title || 'Unknown Tab',
      tabs: archive.tabs,
      requestCount: records.length,
      requestLimitReached: archive.limitReached,
      evictedCount: archive.evictedCount,
      captureStartTime: archive.startTime,
      captureEndTime: archive.endTime,
      totalDurationMs: archive.endTime - archive.startTime,
      settingsUsed: archive.settings,
      remainingCaptures: [
        ...networkDebuggerStartTool.activeTabIds(),
        ...networkCaptureStartTool.activeTabIds(),
      ],
      hint: `Results are kept: use action="list"/"get"/"export" with captureId="${archive.captureId}" to query them again.`,
    };

    if (toBool(args.summary) === true) {
      return textResult({ ...base, requests: records.map((r) => toSummary(r)) });
    }
    const legacy = toLegacyRequests(records);
    return textResult({ ...base, ...legacy });
  }

  private handleList(args: NetworkCaptureToolParams): ToolResult {
    const source = resolveSource(args.captureId);
    if (!source) return createErrorResponse('No active or archived network capture found.');
    const matched = source.records.filter(compileRecordQuery(queryFrom(args)));
    const offset = Math.max(0, toNumber(args.offset) ?? 0);
    const limit = Math.min(1000, Math.max(1, toNumber(args.limit) ?? 100));
    const page = matched.slice(offset, offset + limit);
    const lastSeq = source.records.reduce(
      (m, r) => Math.max(m, r.seq),
      toNumber(args.sinceSeq) ?? 0,
    );
    return textResult({
      success: true,
      captureId: source.captureId,
      backend: source.backend,
      active: source.live,
      stoppedBy: source.archive?.stoppedBy,
      totalCaptured: source.records.length,
      matched: matched.length,
      offset,
      returned: page.length,
      hasMore: offset + page.length < matched.length,
      lastSeq,
      requests: page.map((r) => toSummary(r)),
    });
  }

  private async handleGet(args: NetworkCaptureToolParams): Promise<ToolResult> {
    const ids = [...parseIdList(args.requestIds), ...parseIdList(args.requestId)];
    if (ids.length === 0) {
      return createErrorResponse(
        'Parameter [requestId] (or requestIds) is required for action="get". Use action="list" to find ids.',
      );
    }
    const includeBodies = toBool(args.includeBodies) !== false;
    const maxBodyChars = toNumber(args.maxBodyChars) ?? 100_000;
    const results: unknown[] = [];
    const missing: string[] = [];
    for (const id of ids.slice(0, 50)) {
      let rec = findCapturedRequest(id, args.captureId);
      if (!rec) {
        missing.push(id);
        continue;
      }
      // Body not captured yet (capture still running): fetch on demand while attached
      if (includeBodies && rec.responseBody === undefined && networkDebuggerStartTool.isActive()) {
        const live = await networkDebuggerStartTool.fetchBodyNow(id).catch(() => undefined);
        if (live) rec = publicRecord(live);
      }
      let out: CapturedRecord = { ...rec };
      if (!includeBodies) {
        delete out.responseBody;
        delete out.requestBody;
        if (out.wsFrames) out.wsFrames = out.wsFrames.slice(-20);
        if (out.sseMessages) out.sseMessages = out.sseMessages.slice(-20);
      } else {
        out = limitRecordBodies(out, maxBodyChars);
      }
      results.push({ ...out, curl: toCurl(rec) });
    }
    return textResult(
      {
        success: missing.length < ids.length,
        requests: results,
        ...(missing.length ? { notFound: missing } : {}),
        ...(ids.length > 50 ? { note: 'Only the first 50 requestIds were returned.' } : {}),
      },
      results.length === 0,
    );
  }

  private async handleExport(args: NetworkCaptureToolParams): Promise<ToolResult> {
    const source = resolveSource(args.captureId);
    if (!source) return createErrorResponse('No active or archived network capture found.');
    const records = source.records.filter(compileRecordQuery(queryFrom(args)));
    const tabs =
      source.archive?.tabs ||
      Array.from(new Set(records.map((r) => r.tabId))).map((tabId) => ({ tabId }));
    let version: string | undefined;
    try {
      version = chrome.runtime.getManifest().version;
    } catch {
      version = undefined;
    }
    const har = buildHar(records, { tabs, captureId: source.captureId, version });
    if (toBool(args.inline) === true) {
      return textResult({
        success: true,
        captureId: source.captureId,
        entries: records.length,
        har,
      });
    }
    const json = JSON.stringify(har);
    const filename =
      args.filename ||
      `network_capture_${source.captureId || 'capture'}_${new Date().toISOString().replace(/[:.]/g, '-')}.har`;
    const saved = await saveTextToDownloads(json, filename, 'application/json');
    return textResult({
      success: true,
      captureId: source.captureId,
      active: source.live,
      entries: records.length,
      ...saved,
      note:
        saved.downloadId === -1
          ? 'Written by the native host to ~/Downloads (fullPath is absolute).'
          : 'Saved via chrome.downloads (path is relative to the browser Downloads directory).',
    });
  }

  private handleClear(args: NetworkCaptureToolParams): ToolResult {
    const removedArchives = captureHistory.clear(args.captureId);
    let clearedLive = 0;
    if (!args.captureId || activeCaptureIds().includes(args.captureId)) {
      clearedLive = networkDebuggerStartTool.clearLive() + networkCaptureStartTool.clearLive();
    }
    return textResult({ success: true, removedArchives, clearedLiveRequests: clearedLive });
  }

  private handleStatus(): ToolResult {
    const active: unknown[] = [];
    for (const tabId of networkDebuggerStartTool.activeTabIds()) {
      const i = networkDebuggerStartTool.getActiveInfo(tabId)!;
      active.push({
        backend: 'debugger',
        captureId: i.captureId,
        tabId,
        tabUrl: i.tabUrl,
        startTime: i.startTime,
        requestCount: i.records.size,
        evictedCount: i.evictedCount,
        childTargets: Array.from(i.childSessions.values()),
        settings: i.options,
      });
    }
    for (const tabId of networkCaptureStartTool.activeTabIds()) {
      const i = networkCaptureStartTool.getActiveInfo(tabId)!;
      active.push({
        backend: 'webRequest',
        captureId: i.captureId,
        tabId,
        tabUrl: i.tabUrl,
        startTime: i.startTime,
        requestCount: i.requests.size,
        evictedCount: i.evictedCount,
        settings: i.options,
      });
    }
    const archives = captureHistory.list().map((a) => ({
      captureId: a.captureId,
      backend: a.backend,
      stoppedBy: a.stoppedBy,
      startTime: a.startTime,
      endTime: a.endTime,
      tabs: a.tabs,
      requestCount: a.records.length,
      delivered: a.delivered,
    }));
    return textResult({ success: true, active, archives });
  }
}

/**
 * Decorate JSON result with additional fields
 */
function decorateJsonResult(result: ToolResult, extra: Record<string, unknown>): ToolResult {
  const first = result.content?.[0];
  const text = first && first.type === 'text' ? first.text : undefined;
  if (typeof text !== 'string' || result.isError) return result;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        ...result,
        content: [{ type: 'text', text: JSON.stringify({ ...parsed, ...extra }) }],
      };
    }
  } catch {
    // keep as-is
  }
  return result;
}

export const networkCaptureTool = new NetworkCaptureTool();
