/**
 * 构建目标判断与跨浏览器小工具。
 * Firefox / Zen 构建里 `chrome.*` 会在编译期替换为 `browser.*`（见 wxt.config.ts），因此 Promise 语义一致。
 */
export const IS_FIREFOX: boolean = import.meta.env.FIREFOX === true;

/** 截取标签页可视区域（PNG data URL）。Firefox 可直接截后台标签页，Chrome 只能截窗口当前标签页。 */
export async function captureTabPng(tabId: number, windowId?: number): Promise<string> {
  if (IS_FIREFOX) {
    return await (chrome.tabs as any).captureTab(tabId, { format: 'png' });
  }
  return windowId === undefined
    ? await chrome.tabs.captureVisibleTab({ format: 'png' })
    : await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
}

const BLOB_URL_TTL_MS = 5 * 60 * 1000;

/** Firefox 禁止扩展下载 data: URL，转成 blob: URL；Chrome 的 service worker 没有 createObjectURL，保持原样。 */
export function toDownloadableUrl(dataUrl: string): string {
  if (!IS_FIREFOX || !dataUrl.startsWith('data:')) return dataUrl;
  const comma = dataUrl.indexOf(',');
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const binary = /;base64$/i.test(meta) ? atob(payload) : decodeURIComponent(payload);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: meta.split(';')[0] }));
  setTimeout(() => URL.revokeObjectURL(url), BLOB_URL_TTL_MS);
  return url;
}
