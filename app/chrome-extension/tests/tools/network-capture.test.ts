import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildHar,
  compileCaptureFilter,
  compileRecordQuery,
  toCurl,
  type CapturedRecord,
} from '@/entrypoints/background/tools/browser/network-capture-common';
import { networkDebuggerStartTool } from '@/entrypoints/background/tools/browser/network-capture-debugger';
import { networkCaptureTool } from '@/entrypoints/background/tools/browser/network-capture';
import { normalizeTabIds } from '@/entrypoints/background/tools/browser/common';

function parse(result: any) {
  return JSON.parse(result.content[0].text);
}

describe('network capture helpers', () => {
  it('capture filter supports substring, regex, type aliases and methods', () => {
    const f = compileCaptureFilter({
      urlFilter: '/api',
      resourceTypes: ['fetch'],
      methods: ['post'],
    })!;
    expect(f.test('https://x.com/api/login', 'POST', 'XHR')).toBe(true);
    expect(f.test('https://x.com/api/login', 'GET', 'XHR')).toBe(false);
    expect(f.test('https://x.com/static/a', 'POST', 'Fetch')).toBe(false);
    const re = compileCaptureFilter({ urlFilter: '/\\/v\\d+\\/user/i' })!;
    expect(re.test('https://x.com/V2/user/1', 'GET', 'Fetch')).toBe(true);
    expect(re.test('https://x.com/user', 'GET', 'Fetch')).toBe(false);
    expect(compileCaptureFilter({})).toBeNull();
  });

  it('record query handles status classes, sinceSeq and body search', () => {
    const recs: CapturedRecord[] = [
      {
        requestId: '1',
        seq: 1,
        tabId: 1,
        url: 'https://a/x',
        method: 'GET',
        type: 'XHR',
        requestTime: 1,
        statusCode: 200,
        state: 'complete',
        responseBody: '{"token":"abc"}',
      },
      {
        requestId: '2',
        seq: 2,
        tabId: 1,
        url: 'https://a/y',
        method: 'POST',
        type: 'Fetch',
        requestTime: 2,
        statusCode: 404,
        state: 'complete',
      },
      {
        requestId: '3',
        seq: 3,
        tabId: 1,
        url: 'https://a/z',
        method: 'GET',
        type: 'Fetch',
        requestTime: 3,
        state: 'error',
        errorText: 'net::ERR',
      },
    ];
    const ids = (q: any) => recs.filter(compileRecordQuery(q)).map((r) => r.requestId);
    expect(ids({ statusFilter: '4xx' })).toEqual(['2']);
    expect(ids({ statusFilter: '>=400,error' })).toEqual(['2', '3']);
    expect(ids({ sinceSeq: 1 })).toEqual(['2', '3']);
    expect(ids({ search: 'abc' })).toEqual(['1']);
    expect(ids({ methods: 'post' })).toEqual(['2']);
  });

  it('generates curl and HAR', () => {
    const rec: CapturedRecord = {
      requestId: '9',
      seq: 1,
      tabId: 1,
      url: 'https://a.com/api?q=1',
      method: 'POST',
      type: 'Fetch',
      requestTime: Date.UTC(2026, 0, 1),
      endTime: Date.UTC(2026, 0, 1) + 50,
      requestHeaders: {
        'Content-Type': 'application/json',
        Cookie: "sid=1; x='y'",
        'Content-Length': '9',
      },
      requestBody: '{"a":"b"}',
      statusCode: 200,
      mimeType: 'application/json',
      responseHeaders: { 'set-cookie': 'a=1; Path=/\nb=2' },
      responseBody: '{"ok":true}',
    };
    const curl = toCurl(rec);
    expect(curl).toContain("curl 'https://a.com/api?q=1'");
    expect(curl).toContain(`-H 'Cookie: sid=1; x='\\''y'\\'''`);
    expect(curl).not.toContain('Content-Length');
    expect(curl).toContain(`--data-raw '{"a":"b"}'`);
    const har = buildHar([rec], { tabs: [{ tabId: 1, url: 'https://a.com' }] });
    const e = har.log.entries[0] as any;
    expect(e.request.postData.text).toBe('{"a":"b"}');
    expect(e.request.queryString).toEqual([{ name: 'q', value: '1' }]);
    expect(e.request.cookies).toEqual([
      { name: 'sid', value: '1' },
      { name: 'x', value: "'y'" },
    ]);
    expect(e.response.cookies).toEqual([
      { name: 'a', value: '1' },
      { name: 'b', value: '2' },
    ]);
    expect(e.response.content.text).toBe('{"ok":true}');
    expect(e.time).toBe(50);
  });

  it('normalizes tab ids passed as strings', () => {
    expect(normalizeTabIds(['12', 13])).toEqual([12, 13]);
    expect(normalizeTabIds('12,13')).toEqual([12, 13]);
    expect(normalizeTabIds('[12, "13"]')).toEqual([12, 13]);
    expect(normalizeTabIds(7)).toEqual([7]);
    expect(normalizeTabIds(undefined)).toBeUndefined();
  });
});

describe('debugger network capture (simulated CDP events)', () => {
  const tabId = 42;
  const ev = (method: string, params: any, sessionId?: string) =>
    (networkDebuggerStartTool as any).handleDebuggerEvent({ tabId, sessionId }, method, params);

  beforeEach(async () => {
    (chrome.tabs.get as any).mockResolvedValue({
      id: tabId,
      url: 'https://site.test/',
      title: 'T',
      windowId: 1,
    });
    (chrome.tabs.query as any).mockResolvedValue([{ id: tabId }]);
    (chrome.debugger as any).getTargets = vi.fn().mockResolvedValue([]);
    (chrome.debugger.attach as any).mockResolvedValue(undefined);
    (chrome.debugger.detach as any).mockResolvedValue(undefined);
    (chrome.debugger.sendCommand as any).mockImplementation(
      async (_t: any, method: string, p: any) => {
        if (method === 'Network.getResponseBody') {
          if (p.requestId === 'bin') return { body: 'AAEC/w==', base64Encoded: true };
          return { body: '{"token":"secret-123"}', base64Encoded: false };
        }
        if (method === 'Network.getRequestPostData') return { postData: 'big=payload' };
        return {};
      },
    );
    // make sure nothing is left running from a previous test
    for (const id of networkDebuggerStartTool.activeTabIds())
      await networkDebuggerStartTool.stopCapture(id);
  });

  it('captures headers incl. cookies, bodies, redirects, websockets; list/get/stop/export', async () => {
    const start = parse(
      await networkCaptureTool.execute({ action: 'start', needResponseBody: true, tabId } as any),
    );
    expect(start.success).toBe(true);
    expect(start.backend).toBe('debugger');
    const captureId = start.captureId;

    // POST with inline body + cookie extra info + set-cookie
    ev('Network.requestWillBeSentExtraInfo', { requestId: 'r1', headers: { Cookie: 'sid=abc' } });
    ev('Network.requestWillBeSent', {
      requestId: 'r1',
      type: 'Fetch',
      timestamp: 100,
      wallTime: 1_700_000_000,
      request: {
        url: 'https://site.test/api/login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        postData: '{"u":"me"}',
      },
    });
    ev('Network.responseReceived', {
      requestId: 'r1',
      type: 'Fetch',
      timestamp: 100.2,
      response: {
        status: 200,
        statusText: 'OK',
        mimeType: 'application/json',
        headers: { 'content-type': 'application/json' },
      },
    });
    ev('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { 'set-cookie': 'sid=new' },
    });
    ev('Network.loadingFinished', { requestId: 'r1', timestamp: 100.3, encodedDataLength: 77 });

    // large post body that must be fetched lazily
    ev('Network.requestWillBeSent', {
      requestId: 'r2',
      type: 'XHR',
      timestamp: 101,
      wallTime: 1_700_000_001,
      request: {
        url: 'https://site.test/api/upload',
        method: 'PUT',
        headers: {},
        hasPostData: true,
      },
    });
    ev('Network.responseReceived', {
      requestId: 'r2',
      type: 'XHR',
      timestamp: 101.1,
      response: { status: 500, mimeType: 'text/plain', headers: {} },
    });
    ev('Network.loadingFinished', { requestId: 'r2', timestamp: 101.2, encodedDataLength: 5 });

    // redirect chain 302 -> 200
    ev('Network.requestWillBeSent', {
      requestId: 'r3',
      type: 'Document',
      timestamp: 102,
      wallTime: 1_700_000_002,
      request: { url: 'https://site.test/old', method: 'GET', headers: {} },
    });
    ev('Network.requestWillBeSent', {
      requestId: 'r3',
      type: 'Document',
      timestamp: 102.1,
      wallTime: 1_700_000_002.1,
      request: { url: 'https://site.test/new', method: 'GET', headers: {} },
      redirectResponse: {
        status: 302,
        statusText: 'Found',
        headers: { location: '/new' },
        mimeType: 'text/html',
      },
    });
    ev('Network.responseReceived', {
      requestId: 'r3',
      type: 'Document',
      timestamp: 102.2,
      response: { status: 200, mimeType: 'text/html', headers: {} },
    });
    ev('Network.loadingFinished', { requestId: 'r3', timestamp: 102.3, encodedDataLength: 10 });

    // binary response
    ev('Network.requestWillBeSent', {
      requestId: 'bin',
      type: 'Fetch',
      timestamp: 103,
      wallTime: 1_700_000_003,
      request: { url: 'https://site.test/api/proto', method: 'GET', headers: {} },
    });
    ev('Network.responseReceived', {
      requestId: 'bin',
      type: 'Fetch',
      timestamp: 103.1,
      response: { status: 200, mimeType: 'application/x-protobuf', headers: {} },
    });
    ev('Network.loadingFinished', { requestId: 'bin', timestamp: 103.2, encodedDataLength: 4 });

    // static resource filtered out by default
    ev('Network.requestWillBeSent', {
      requestId: 'img',
      type: 'Image',
      timestamp: 104,
      wallTime: 1_700_000_004,
      request: { url: 'https://site.test/a.png', method: 'GET', headers: {} },
    });

    // websocket
    ev('Network.webSocketCreated', { requestId: 'ws1', url: 'wss://site.test/socket' });
    ev('Network.webSocketHandshakeResponseReceived', {
      requestId: 'ws1',
      timestamp: 105,
      response: { status: 101, statusText: 'Switching', headers: {} },
    });
    ev('Network.webSocketFrameSent', {
      requestId: 'ws1',
      timestamp: 105.1,
      response: { opcode: 1, mask: true, payloadData: 'hello' },
    });
    ev('Network.webSocketFrameReceived', {
      requestId: 'ws1',
      timestamp: 105.2,
      response: { opcode: 1, mask: false, payloadData: 'world' },
    });

    // OOPIF child session request
    ev(
      'Network.requestWillBeSent',
      {
        requestId: 'c1',
        type: 'XHR',
        timestamp: 106,
        wallTime: 1_700_000_006,
        request: { url: 'https://frame.test/api/x', method: 'GET', headers: {} },
      },
      'CHILDSESSION1234',
    );

    await new Promise((r) => setTimeout(r, 0));

    // list while capturing
    const list = parse(await networkCaptureTool.execute({ action: 'list' } as any));
    expect(list.active).toBe(true);
    const urls = list.requests.map((r: any) => r.url);
    expect(urls).toContain('https://site.test/api/login');
    expect(urls).not.toContain('https://site.test/a.png');
    expect(list.requests.find((r: any) => r.requestId === 'r3#r1').statusCode).toBe(302);
    expect(list.requests.find((r: any) => r.requestId === 'r3').statusCode).toBe(200);
    expect(list.requests.some((r: any) => r.requestId === 'CHILDSES:c1')).toBe(true);

    // incremental
    const inc = parse(
      await networkCaptureTool.execute({ action: 'list', sinceSeq: list.lastSeq } as any),
    );
    expect(inc.returned).toBe(0);

    // query filters
    const errs = parse(
      await networkCaptureTool.execute({ action: 'list', statusFilter: '5xx' } as any),
    );
    expect(errs.requests.map((r: any) => r.requestId)).toEqual(['r2']);
    const search = parse(
      await networkCaptureTool.execute({ action: 'list', search: 'secret-123' } as any),
    );
    expect(search.requests.map((r: any) => r.requestId)).toContain('r1');

    // stop with summary
    const stop = parse(await networkCaptureTool.execute({ action: 'stop', summary: true } as any));
    expect(stop.captureId).toBe(captureId);
    expect(stop.stoppedBy).toBe('user_request');

    // get after stop
    const got = parse(
      await networkCaptureTool.execute({
        action: 'get',
        requestIds: ['r1', 'r2', 'bin', 'ws1'],
      } as any),
    );
    const [r1, r2, bin, ws] = got.requests;
    expect(r1.requestHeaders.Cookie).toBe('sid=abc');
    expect(r1.responseHeaders['set-cookie']).toBe('sid=new');
    expect(r1.requestBody).toBe('{"u":"me"}');
    expect(r1.responseBody).toBe('{"token":"secret-123"}');
    expect(r1.curl).toContain("-H 'Cookie: sid=abc'");
    expect(r1.durationMs ?? r1.endTime - r1.requestTime).toBeGreaterThan(0);
    expect(r2.requestBody).toBe('big=payload');
    expect(bin.base64Encoded).toBe(true);
    expect(bin.responseBody).toBe('AAEC/w==');
    expect(ws.wsFrames.map((f: any) => [f.direction, f.data])).toEqual([
      ['sent', 'hello'],
      ['received', 'world'],
    ]);

    // HAR inline export from the archived capture
    const har = parse(
      await networkCaptureTool.execute({ action: 'export', inline: true, captureId } as any),
    );
    expect(har.entries).toBeGreaterThanOrEqual(6);
    const wsEntry = har.har.log.entries.find((e: any) => e._resourceType === 'websocket');
    expect(wsEntry._webSocketMessages).toHaveLength(2);

    // stopping again -> already delivered
    const again = await networkCaptureTool.execute({ action: 'stop' } as any);
    expect(again.isError).toBe(true);
  });

  it('keeps results of an auto-stopped capture', async () => {
    parse(
      await networkCaptureTool.execute({ action: 'start', needResponseBody: true, tabId } as any),
    );
    ev('Network.requestWillBeSent', {
      requestId: 'a1',
      type: 'XHR',
      timestamp: 1,
      wallTime: 1_700_000_000,
      request: { url: 'https://site.test/api/a', method: 'GET', headers: {} },
    });
    await networkDebuggerStartTool.stopCapture(tabId, 'inactivity_timeout');
    const stop = parse(await networkCaptureTool.execute({ action: 'stop' } as any));
    expect(stop.success).toBe(true);
    expect(stop.stoppedBy).toBe('inactivity_timeout');
    expect(stop.requestCount).toBe(1);
  });
});

describe('webRequest network capture (simulated events)', () => {
  it('decodes raw JSON bodies, keeps cookies, records redirects; legacy stop format', async () => {
    const { networkCaptureStartTool } =
      await import('@/entrypoints/background/tools/browser/network-capture-web-request');
    const tabId = 77;
    const wr: any = chrome.webRequest;
    for (const k of ['onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect']) {
      wr[k] = wr[k] || { addListener: vi.fn(), removeListener: vi.fn() };
    }
    (chrome.tabs.get as any).mockResolvedValue({ id: tabId, url: 'https://w.test/', title: 'W' });
    (chrome.tabs.query as any).mockResolvedValue([{ id: tabId }]);

    const start = parse(
      await networkCaptureTool.execute({ action: 'start', tabId, urlFilter: 'w.test' } as any),
    );
    expect(start.backend).toBe('webRequest');
    const L = (networkCaptureStartTool as any).listeners;
    const body = new TextEncoder().encode('{"q":"中文"}').buffer;
    L.onBeforeRequest({
      tabId,
      requestId: '1',
      url: 'https://w.test/api',
      method: 'POST',
      type: 'xmlhttprequest',
      timeStamp: 1000,
      frameId: 0,
      requestBody: { raw: [{ bytes: body }] },
    });
    L.onSendHeaders({ tabId, requestId: '1', requestHeaders: [{ name: 'Cookie', value: 'k=v' }] });
    L.onHeadersReceived({
      tabId,
      requestId: '1',
      statusCode: 200,
      statusLine: 'HTTP/1.1 200',
      timeStamp: 1010,
      responseHeaders: [
        { name: 'Content-Type', value: 'application/json; charset=utf-8' },
        { name: 'Set-Cookie', value: 'a=1' },
        { name: 'Set-Cookie', value: 'b=2' },
      ],
    });
    L.onCompleted({
      tabId,
      requestId: '1',
      timeStamp: 1020,
      statusCode: 200,
      fromCache: false,
      ip: '1.2.3.4',
    });
    // redirect
    L.onBeforeRequest({
      tabId,
      requestId: '2',
      url: 'https://w.test/old',
      method: 'GET',
      type: 'main_frame',
      timeStamp: 1100,
      frameId: 0,
    });
    L.onBeforeRedirect({
      tabId,
      requestId: '2',
      statusCode: 301,
      statusLine: '301',
      redirectUrl: 'https://w.test/new',
      timeStamp: 1110,
      responseHeaders: [],
    });
    L.onBeforeRequest({
      tabId,
      requestId: '2',
      url: 'https://w.test/new',
      method: 'GET',
      type: 'main_frame',
      timeStamp: 1111,
      frameId: 0,
    });
    // filtered by urlFilter
    L.onBeforeRequest({
      tabId,
      requestId: '3',
      url: 'https://other.test/x',
      method: 'GET',
      type: 'xmlhttprequest',
      timeStamp: 1200,
      frameId: 0,
    });

    const list = parse(await networkCaptureTool.execute({ action: 'list' } as any));
    expect(list.requests.map((r: any) => r.requestId)).toEqual(['1', '2#r1', '2']);
    const got = parse(await networkCaptureTool.execute({ action: 'get', requestId: '1' } as any));
    expect(got.requests[0].requestBody).toBe('{"q":"中文"}');
    expect(got.requests[0].requestHeaders.Cookie).toBe('k=v');
    expect(got.requests[0].responseHeaders['Set-Cookie']).toBe('a=1\nb=2');
    const stop = parse(await networkCaptureTool.execute({ action: 'stop' } as any));
    expect(stop.requestCount).toBe(3);
    expect(Array.isArray(stop.requests)).toBe(true);
    expect(stop.commonRequestHeaders).toBeDefined();
    expect(stop.requests.find((r: any) => r.requestId === '2').redirectedFrom).toBe('2#r1');
  });
});
