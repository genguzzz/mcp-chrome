/**
 * Firefox / Zen 没有 chrome.debugger。这里用 WebExtension API 实现本项目实际用到的那部分 CDP 命令，
 * 让 cdpSessionManager 的调用方（computer / javascript / screenshot / console / gif…）无需区分浏览器。
 * 做不到的命令会明确报错，不会静默成功。
 */
import {
  FrameForward,
  KeyParams,
  MouseParams,
  pageEvaluate,
  PageActionResult,
  pageInstallConsoleHook,
  pageInstallConsoleRelay,
  pageKeyEvent,
  pageMouseEvent,
  pageRemoveConsoleHook,
  pageSetInputFiles,
  UploadFile,
} from './firefox-page-functions';

const CONSOLE_MESSAGE_TYPE = 'firefox_cdp_console_event';
const MAX_FRAME_DEPTH = 8;

type World = 'MAIN' | 'ISOLATED';
type EventListener = (source: { tabId?: number }, method: string, params?: any) => void;
type DetachListener = (source: { tabId?: number }, reason: string) => void;

class ListenerSet<T extends (...args: any[]) => void> {
  private listeners = new Set<T>();
  addListener(fn: T): void {
    this.listeners.add(fn);
  }
  removeListener(fn: T): void {
    this.listeners.delete(fn);
  }
  emit(...args: Parameters<T>): void {
    this.listeners.forEach((fn) => fn(...args));
  }
}

async function runInPage<A extends any[], R>(
  tabId: number,
  func: (...args: A) => R,
  args: A,
  world: World = 'ISOLATED',
  frameId = 0,
): Promise<Awaited<R>> {
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: func as any,
    args,
    world,
    injectImmediately: true,
  } as any);
  const first = results?.[0] as any;
  if (first?.error) throw new Error(first.error.message || String(first.error));
  return first?.result;
}

class FirefoxCdp {
  readonly onEvent = new ListenerSet<EventListener>();
  readonly onDetach = new ListenerSet<DetachListener>();
  private attached = new Set<number>();
  /** 开启了 console 采集的标签页 -> 本次使用的随机事件名 */
  private consoleTabs = new Map<number, string>();
  private ready = false;

  private init(): void {
    if (this.ready) return;
    this.ready = true;
    chrome.runtime.onMessage.addListener((message: any, sender: any) => {
      if (message?.type !== CONSOLE_MESSAGE_TYPE) return;
      const tabId = sender?.tab?.id;
      if (typeof tabId !== 'number' || !this.consoleTabs.has(tabId)) return;
      try {
        const { method, params } = JSON.parse(message.payload);
        if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown')
          this.onEvent.emit({ tabId }, method, params);
      } catch {
        // 页面可以伪造事件内容，解析失败直接丢弃
      }
    });
    // 导航后页面环境被重建，需要重新挂钩
    chrome.webNavigation.onCommitted.addListener((d) => {
      if (d.frameId === 0 && this.consoleTabs.has(d.tabId))
        void this.installConsole(d.tabId).catch(() => {});
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      this.consoleTabs.delete(tabId);
      if (this.attached.delete(tabId)) this.onDetach.emit({ tabId }, 'target_closed');
    });
  }

  async attach(tabId: number): Promise<void> {
    this.init();
    await chrome.tabs.get(tabId); // 标签页不存在时在这里就报错
    this.attached.add(tabId);
  }

  async detach(tabId: number): Promise<void> {
    this.attached.delete(tabId);
    await this.removeConsole(tabId);
  }

  async sendCommand(tabId: number, method: string, params: any = {}): Promise<any> {
    switch (method) {
      case 'Input.dispatchMouseEvent':
        return this.pageAction(tabId, (frameId, at) =>
          runInPage(
            tabId,
            pageMouseEvent,
            [{ ...params, ...(at ? { x: at.x, y: at.y } : {}) } as MouseParams],
            'ISOLATED',
            frameId,
          ),
        );
      case 'Input.dispatchKeyEvent':
      case 'Input.insertText': {
        const key: KeyParams =
          method === 'Input.insertText' ? { type: 'insertText', ...params } : params;
        return this.pageAction(tabId, (frameId) =>
          runInPage(tabId, pageKeyEvent, [key], 'ISOLATED', frameId),
        );
      }
      case 'Runtime.evaluate':
        return this.evaluate(tabId, String(params.expression));
      case 'Page.getLayoutMetrics':
        return this.layoutMetrics(tabId);
      case 'Page.captureScreenshot':
        return this.screenshot(tabId, params);
      case 'Runtime.enable':
        this.consoleTabs.set(tabId, `mcp-${crypto.randomUUID()}`);
        await this.installConsole(tabId);
        return {};
      case 'Runtime.disable':
        await this.removeConsole(tabId);
        return {};
      case 'Log.enable':
      case 'Log.disable':
      case 'Page.enable':
      case 'Page.disable':
        return {};
      default:
        throw new Error(
          `${method} is not available in Firefox/Zen (it needs the Chrome DevTools Protocol)`,
        );
    }
  }

  /** 执行输入动作；目标落在跨域 iframe 时逐层转到对应 frame */
  private async pageAction(
    tabId: number,
    run: (frameId: number, at?: FrameForward) => Promise<PageActionResult>,
  ): Promise<object> {
    let at: FrameForward | undefined;
    for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
      const r = await run(at?.frameId ?? 0, at);
      if (r?.ok) return {};
      if (!r?.forward) throw new Error(r?.error || 'Input simulation returned no result');
      at = r.forward;
    }
    throw new Error('iframes are nested too deeply');
  }

  private async evaluate(tabId: number, expression: string): Promise<any> {
    const main: any = await runInPage(tabId, pageEvaluate, [expression], 'MAIN');
    if (!main?.cspBlocked) return main;
    const isolated: any = await runInPage(tabId, pageEvaluate, [expression], 'ISOLATED');
    if (isolated?.cspBlocked) throw new Error('The page CSP blocks script evaluation');
    return { ...isolated, isolatedWorld: true };
  }

  private async layoutMetrics(tabId: number): Promise<any> {
    const m = await runInPage(
      tabId,
      () => ({
        clientWidth: document.documentElement.clientWidth || window.innerWidth,
        clientHeight: window.innerHeight,
        pageX: Math.round(window.scrollX),
        pageY: Math.round(window.scrollY),
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
      }),
      [],
    );
    const viewport = {
      clientWidth: m.clientWidth,
      clientHeight: m.clientHeight,
      pageX: m.pageX,
      pageY: m.pageY,
    };
    return {
      layoutViewport: viewport,
      visualViewport: viewport,
      contentSize: { x: 0, y: 0, width: m.width, height: m.height },
    };
  }

  private async screenshot(tabId: number, params: any): Promise<{ data: string }> {
    const format = params.format === 'jpeg' ? 'jpeg' : 'png';
    const options: any = { format };
    if (format === 'jpeg' && params.quality !== undefined) options.quality = params.quality;
    const clip = params.clip;
    if (clip) {
      const { layoutViewport: v } = await this.layoutMetrics(tabId);
      // 调用方用 (0,0,视口宽,视口高) 表示“整个可视区域”；rect 是文档坐标，这种情况不能传，否则会截到页首
      const wholeViewport =
        clip.x === 0 &&
        clip.y === 0 &&
        clip.width >= v.clientWidth &&
        clip.height >= v.clientHeight;
      if (!wholeViewport)
        options.rect = { x: clip.x, y: clip.y, width: clip.width, height: clip.height };
    }
    const dataUrl: string = await (chrome.tabs as any).captureTab(tabId, options);
    return { data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
  }

  private async installConsole(tabId: number): Promise<void> {
    const eventName = this.consoleTabs.get(tabId);
    if (!eventName) return;
    await runInPage(tabId, pageInstallConsoleRelay, [eventName, CONSOLE_MESSAGE_TYPE]);
    await runInPage(tabId, pageInstallConsoleHook, [eventName], 'MAIN');
  }

  private async removeConsole(tabId: number): Promise<void> {
    if (!this.consoleTabs.delete(tabId)) return;
    await runInPage(tabId, pageRemoveConsoleHook, [], 'MAIN').catch(() => {});
  }
}

export const firefoxCdp = new FirefoxCdp();

export async function setInputFilesInFirefox(
  tabId: number,
  selector: string,
  files: UploadFile[],
): Promise<void> {
  const r = await runInPage(tabId, pageSetInputFiles, [selector, files]);
  if (!r?.ok) throw new Error(r?.error || 'Failed to set files');
}
