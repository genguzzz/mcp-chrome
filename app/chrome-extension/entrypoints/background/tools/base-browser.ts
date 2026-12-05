import { ToolExecutor } from '@/common/tool-handler';
import type { ToolResult } from '@/common/tool-handler';
import { TIMEOUTS, ERROR_MESSAGES } from '@/common/constants';

const PING_TIMEOUT_MS = 300;

/**
 * Ping action answered by each inject script. Pinging per *script* (instead of per tool)
 * matters when a tool injects several helpers: e.g. chrome_read_page uses both
 * accessibility-tree-helper.js and interactive-elements-helper.js; with a per-tool ping
 * the first helper answered for both and the second was never injected (upstream #406).
 */
const SCRIPT_PING_ACTIONS: Record<string, string> = {
  'inject-scripts/accessibility-tree-helper.js': 'chrome_read_page_ping',
  'inject-scripts/interactive-elements-helper.js': 'chrome_get_interactive_elements_ping',
  'inject-scripts/click-helper.js': 'chrome_click_element_ping',
  'inject-scripts/fill-helper.js': 'chrome_fill_or_select_ping',
  'inject-scripts/network-helper.js': 'chrome_network_request_ping',
  'inject-scripts/keyboard-helper.js': 'chrome_keyboard_ping',
  'inject-scripts/screenshot-helper.js': 'chrome_screenshot_ping',
  'inject-scripts/web-fetcher-helper.js': 'chrome_web_fetcher_ping',
  'inject-scripts/element-picker.js': 'chrome_request_element_selection_ping',
  'inject-scripts/wait-helper.js': 'wait_helper_ping',
  'inject-scripts/dom-observer.js': 'dom_observer_ping',
  'inject-scripts/element-marker.js': 'element_marker_ping',
};

/**
 * Base class for browser tool executors
 */
export abstract class BaseBrowserToolExecutor implements ToolExecutor {
  abstract name: string;
  abstract execute(args: any): Promise<ToolResult>;

  /**
   * Inject content script into tab
   */
  protected async injectContentScript(
    tabId: number,
    files: string[],
    injectImmediately = false,
    world: 'MAIN' | 'ISOLATED' = 'ISOLATED',
    allFrames: boolean = false,
    frameIds?: number[],
  ): Promise<void> {
    console.log(`Injecting ${files.join(', ')} into tab ${tabId}`);

    // Check which scripts are already injected (per-script ping when known)
    const pingFrameId = frameIds?.[0];
    const ping = async (action: string): Promise<boolean> => {
      try {
        const response: any = await Promise.race([
          typeof pingFrameId === 'number'
            ? chrome.tabs.sendMessage(tabId, { action }, { frameId: pingFrameId })
            : chrome.tabs.sendMessage(tabId, { action }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error(`${action} to tab ${tabId} timed out`)),
              PING_TIMEOUT_MS,
            ),
          ),
        ]);
        return !!response && response.status === 'pong';
      } catch (error) {
        console.debug(
          `ping ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
    };

    const allKnown = files.every((f) => !!SCRIPT_PING_ACTIONS[f]);
    if (allKnown) {
      const alive = await Promise.all(files.map((f) => ping(SCRIPT_PING_ACTIONS[f])));
      files = files.filter((_, i) => !alive[i]);
      if (files.length === 0) {
        console.log(`All helper scripts already active in tab ${tabId}.`);
        return;
      }
    } else if (await ping(`${this.name}_ping`)) {
      console.log(
        `pong received for action '${this.name}' in tab ${tabId}. Assuming script is active.`,
      );
      return;
    }

    try {
      const target: { tabId: number; allFrames?: boolean; frameIds?: number[] } = { tabId };
      if (frameIds && frameIds.length > 0) {
        target.frameIds = frameIds;
      } else if (allFrames) {
        target.allFrames = true;
      }
      await chrome.scripting.executeScript({
        target,
        files,
        injectImmediately,
        world,
      } as any);
      console.log(`'${files.join(', ')}' injection successful for tab ${tabId}`);
    } catch (injectionError) {
      const errorMessage =
        injectionError instanceof Error ? injectionError.message : String(injectionError);
      console.error(
        `Content script '${files.join(', ')}' injection failed for tab ${tabId}: ${errorMessage}`,
      );
      throw new Error(
        `${ERROR_MESSAGES.TOOL_EXECUTION_FAILED}: Failed to inject content script in tab ${tabId}: ${errorMessage}`,
      );
    }
  }

  /**
   * Send message to tab
   */
  protected async sendMessageToTab(tabId: number, message: any, frameId?: number): Promise<any> {
    try {
      const response =
        typeof frameId === 'number'
          ? await chrome.tabs.sendMessage(tabId, message, { frameId })
          : await chrome.tabs.sendMessage(tabId, message);

      if (response && response.error) {
        throw new Error(String(response.error));
      }

      return response;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(
        `Error sending message to tab ${tabId} for action ${message?.action || 'unknown'}: ${errorMessage}`,
      );

      if (error instanceof Error) {
        throw error;
      }
      throw new Error(errorMessage);
    }
  }

  /**
   * Try to get an existing tab by id. Returns null when not found.
   */
  protected async tryGetTab(tabId?: number): Promise<chrome.tabs.Tab | null> {
    if (typeof tabId !== 'number') return null;
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      return null;
    }
  }

  /**
   * Get the active tab in the current window. Throws when not found.
   */
  protected async getActiveTabOrThrow(): Promise<chrome.tabs.Tab> {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!active || !active.id) throw new Error('Active tab not found');
    return active;
  }

  /**
   * Optionally focus window and/or activate tab. Defaults preserve current behavior
   * when caller sets activate/focus flags explicitly.
   */
  protected async ensureFocus(
    tab: chrome.tabs.Tab,
    options: { activate?: boolean; focusWindow?: boolean } = {},
  ): Promise<void> {
    const activate = options.activate === true;
    const focusWindow = options.focusWindow === true;
    if (focusWindow && typeof tab.windowId === 'number') {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    if (activate && typeof tab.id === 'number') {
      await chrome.tabs.update(tab.id, { active: true });
    }
  }

  /**
   * Get the active tab. When windowId provided, search within that window; otherwise currentWindow.
   */
  protected async getActiveTabInWindow(windowId?: number): Promise<chrome.tabs.Tab | null> {
    if (typeof windowId === 'number') {
      const tabs = await chrome.tabs.query({ active: true, windowId });
      return tabs && tabs[0] ? tabs[0] : null;
    }
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  }

  /**
   * Same as getActiveTabInWindow, but throws if not found.
   */
  protected async getActiveTabOrThrowInWindow(windowId?: number): Promise<chrome.tabs.Tab> {
    const tab = await this.getActiveTabInWindow(windowId);
    if (!tab || !tab.id) throw new Error('Active tab not found');
    return tab;
  }
}
