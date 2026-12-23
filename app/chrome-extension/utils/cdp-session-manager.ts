import { IS_FIREFOX } from './browser-env';
import { firefoxCdp } from './firefox-cdp';

type OwnerTag = string;

interface TabSessionState {
  refCount: number;
  owners: Set<OwnerTag>;
  attachedByUs: boolean;
}

const DEBUGGER_PROTOCOL_VERSION = '1.3';

class CDPSessionManager {
  private sessions = new Map<number, TabSessionState>();

  private getState(tabId: number): TabSessionState | undefined {
    return this.sessions.get(tabId);
  }

  private setState(tabId: number, state: TabSessionState) {
    this.sessions.set(tabId, state);
  }

  async attach(tabId: number, owner: OwnerTag = 'unknown'): Promise<void> {
    const state = this.getState(tabId);
    if (state && state.attachedByUs) {
      state.refCount += 1;
      state.owners.add(owner);
      return;
    }

    if (IS_FIREFOX) {
      await firefoxCdp.attach(tabId);
      this.setState(tabId, { refCount: 1, owners: new Set([owner]), attachedByUs: true });
      return;
    }

    // Check existing attachments
    const targets = await chrome.debugger.getTargets();
    const existing = targets.find((t) => t.tabId === tabId && t.attached);
    if (existing) {
      if (existing.extensionId === chrome.runtime.id) {
        // Already attached by us (e.g., previous tool). Adopt and refcount.
        this.setState(tabId, {
          refCount: state ? state.refCount + 1 : 1,
          owners: new Set([...(state?.owners || []), owner]),
          attachedByUs: true,
        });
        return;
      }
      // Another client (DevTools / another extension) is attached. Chrome supports multiple
      // debugger clients per target, so try to attach anyway instead of failing up-front
      // (previously this blocked dialog handling / network capture whenever DevTools was open).
    }

    // Attach freshly
    try {
      await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/already attached/i.test(msg)) {
        // Race: we attached through another path (e.g. a previous session that wasn't tracked)
        const again = await chrome.debugger.getTargets();
        if (
          again.some((t) => t.tabId === tabId && t.attached && t.extensionId === chrome.runtime.id)
        ) {
          this.setState(tabId, { refCount: 1, owners: new Set([owner]), attachedByUs: true });
          return;
        }
      }
      throw new Error(
        `Failed to attach debugger to tab ${tabId}${existing ? ' (another debugger client such as DevTools or another extension is attached)' : ''}: ${msg}`,
      );
    }
    this.setState(tabId, { refCount: 1, owners: new Set([owner]), attachedByUs: true });
  }

  async detach(tabId: number, owner: OwnerTag = 'unknown'): Promise<void> {
    const state = this.getState(tabId);
    if (!state) return; // Nothing to do

    // Update ownership/refcount
    if (state.owners.has(owner)) state.owners.delete(owner);
    state.refCount = Math.max(0, state.refCount - 1);

    if (state.refCount > 0) {
      // Still in use by other owners
      return;
    }

    // We are the last owner
    try {
      if (state.attachedByUs) {
        if (IS_FIREFOX) await firefoxCdp.detach(tabId);
        else await chrome.debugger.detach({ tabId });
      }
    } catch (e) {
      // Best-effort detach; ignore
    } finally {
      this.sessions.delete(tabId);
    }
  }

  /**
   * Convenience wrapper: ensures attach before fn, and balanced detach after.
   */
  async withSession<T>(tabId: number, owner: OwnerTag, fn: () => Promise<T>): Promise<T> {
    await this.attach(tabId, owner);
    try {
      return await fn();
    } finally {
      await this.detach(tabId, owner);
    }
  }

  /**
   * Send a CDP command. Requires that this manager has attached to the tab.
   * If not attached by us, will attempt a one-shot attach around the call.
   */
  async sendCommand<T = any>(tabId: number, method: string, params?: object): Promise<T> {
    const send = async (): Promise<T> =>
      IS_FIREFOX
        ? ((await firefoxCdp.sendCommand(tabId, method, params)) as T)
        : ((await chrome.debugger.sendCommand({ tabId }, method, params)) as T);
    const state = this.getState(tabId);
    if (state && state.attachedByUs) {
      return await send();
    }
    // Fallback: temporary session
    return await this.withSession<T>(tabId, `send:${method}`, send);
  }
}

/** 调试事件源：Chrome 为 chrome.debugger，Firefox 为模拟层（只有 console / 异常 / 标签页关闭事件） */
export const cdpEvents = {
  get onEvent(): typeof chrome.debugger.onEvent {
    return IS_FIREFOX ? (firefoxCdp.onEvent as any) : chrome.debugger.onEvent;
  },
  get onDetach(): typeof chrome.debugger.onDetach {
    return IS_FIREFOX ? (firefoxCdp.onDetach as any) : chrome.debugger.onDetach;
  },
};

export const cdpSessionManager = new CDPSessionManager();
