/**
 * 注入到页面里执行的函数（Firefox 版 CDP 模拟用）。
 * 每个函数都会被序列化后注入，因此必须自包含：不能引用模块作用域里的任何东西。
 */

export interface FrameForward {
  frameId: number;
  x: number;
  y: number;
}
export interface PageActionResult {
  ok: boolean;
  error?: string;
  /** 目标在跨域 iframe 里：需要到该 frame 里用新坐标重试 */
  forward?: FrameForward;
}

export interface MouseParams {
  type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
  x: number;
  y: number;
  button?: 'none' | 'left' | 'middle' | 'right';
  buttons?: number;
  clickCount?: number;
  modifiers?: number;
  deltaX?: number;
  deltaY?: number;
}

/** 模拟 Input.dispatchMouseEvent（事件 isTrusted=false，但链接/按钮/勾选等默认行为会执行） */
export function pageMouseEvent(p: MouseParams): PageActionResult {
  let win: any = window;
  let x = p.x;
  let y = p.y;
  let el: any = document.elementFromPoint(x, y);
  while (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
    const rect = el.getBoundingClientRect();
    const ix = x - rect.left - el.clientLeft;
    const iy = y - rect.top - el.clientTop;
    const doc = el.contentDocument;
    if (!doc) {
      const frameId = (globalThis as any).browser.runtime.getFrameId(el);
      if (frameId > 0) return { ok: false, forward: { frameId, x: ix, y: iy } };
      return { ok: false, error: 'Target is inside an inaccessible iframe' };
    }
    const inner = doc.elementFromPoint(ix, iy);
    if (!inner) break;
    win = el.contentWindow;
    x = ix;
    y = iy;
    el = inner;
  }
  while (el) {
    const root = el.openOrClosedShadowRoot;
    const inner = root && root.elementFromPoint(x, y);
    if (!inner || inner === el || inner.getRootNode() !== root) break;
    el = inner;
  }
  if (!el) return { ok: false, error: `No element at (${p.x}, ${p.y})` };

  const state: any = ((globalThis as any).__mcpMouseState =
    (globalThis as any).__mcpMouseState || {});
  const mods = p.modifiers || 0;
  const buttonIndex = p.button === 'right' ? 2 : p.button === 'middle' ? 1 : 0;
  const buttonMask =
    p.button === 'right' ? 2 : p.button === 'middle' ? 4 : p.button === 'left' ? 1 : 0;
  const base: any = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    clientX: x,
    clientY: y,
    screenX: x + win.screenX,
    screenY: y + win.screenY,
    altKey: !!(mods & 1),
    ctrlKey: !!(mods & 2),
    metaKey: !!(mods & 4),
    shiftKey: !!(mods & 8),
    button: buttonIndex,
    buttons:
      p.type === 'mouseReleased' ? 0 : p.buttons || (p.type === 'mousePressed' ? buttonMask : 0),
  };
  const fire = (target: any, type: string, extra?: any): boolean => {
    const init = Object.assign({}, base, extra || {});
    if (type.indexOf('pointer') === 0) {
      init.pointerId = 1;
      init.pointerType = 'mouse';
      init.isPrimary = true;
      return target.dispatchEvent(new win.PointerEvent(type, init));
    }
    return target.dispatchEvent(new win.MouseEvent(type, init));
  };
  const fireDrag = (target: any, type: string): boolean =>
    target.dispatchEvent(
      new win.DragEvent(type, Object.assign({}, base, { dataTransfer: state.data })),
    );

  if (p.type === 'mouseMoved') {
    if (state.over !== el) {
      const prev = state.over;
      if (prev && prev.isConnected) {
        fire(prev, 'pointerout', { relatedTarget: el });
        fire(prev, 'mouseout', { relatedTarget: el });
        for (let n = prev; n && !n.contains(el); n = n.parentElement) {
          fire(n, 'pointerleave', { bubbles: false, relatedTarget: el });
          fire(n, 'mouseleave', { bubbles: false, relatedTarget: el });
        }
      }
      fire(el, 'pointerover', { relatedTarget: prev || null });
      fire(el, 'mouseover', { relatedTarget: prev || null });
      const entered: any[] = [];
      for (let n = el; n && !(prev && n.contains(prev)); n = n.parentElement) entered.unshift(n);
      for (const n of entered) {
        fire(n, 'pointerenter', { bubbles: false, relatedTarget: prev || null });
        fire(n, 'mouseenter', { bubbles: false, relatedTarget: prev || null });
      }
      state.over = el;
    }
    fire(el, 'pointermove');
    fire(el, 'mousemove');
    if (state.down && base.buttons & 1) {
      if (!state.drag) {
        const source = state.down.closest && state.down.closest('[draggable="true"], img, a[href]');
        if (source && source.draggable) {
          state.data = new win.DataTransfer();
          if (fireDrag(source, 'dragstart')) state.drag = source;
        }
      }
      if (state.drag) {
        fireDrag(state.drag, 'drag');
        if (state.dropTarget !== el) {
          if (state.dropTarget && state.dropTarget.isConnected)
            fireDrag(state.dropTarget, 'dragleave');
          fireDrag(el, 'dragenter');
          state.dropTarget = el;
        }
        // dragover 被 preventDefault 才表示接受放下
        state.accept = !fireDrag(el, 'dragover');
      }
    }
    return { ok: true };
  }

  if (p.type === 'mouseWheel') {
    const dx = p.deltaX || 0;
    const dy = p.deltaY || 0;
    const init = Object.assign({}, base, { deltaX: dx, deltaY: dy, deltaMode: 0 });
    if (!el.dispatchEvent(new win.WheelEvent('wheel', init))) return { ok: true };
    const canScroll = (n: any): boolean => {
      const s = win.getComputedStyle(n);
      const okY =
        dy !== 0 &&
        /(auto|scroll|overlay)/.test(s.overflowY) &&
        (dy > 0 ? n.scrollTop + n.clientHeight < n.scrollHeight - 1 : n.scrollTop > 0);
      const okX =
        dx !== 0 &&
        /(auto|scroll|overlay)/.test(s.overflowX) &&
        (dx > 0 ? n.scrollLeft + n.clientWidth < n.scrollWidth - 1 : n.scrollLeft > 0);
      return okX || okY;
    };
    let node: any = el;
    while (node && !canScroll(node)) node = node.parentElement || (node.getRootNode() as any).host;
    (node || win).scrollBy({ left: dx, top: dy, behavior: 'instant' });
    return { ok: true };
  }

  if (p.type === 'mousePressed') {
    state.down = el;
    state.drag = null;
    state.dropTarget = null;
    fire(el, 'pointerdown');
    if (fire(el, 'mousedown', { detail: p.clickCount || 1 })) {
      let f: any = el;
      const selector =
        'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable="true"]';
      while (f && !(f.matches && f.matches(selector)))
        f = f.parentElement || (f.getRootNode() as any).host;
      const label = el.closest && el.closest('label');
      if (f) f.focus({ preventScroll: true });
      else if (label && label.control) label.control.focus({ preventScroll: true });
      else if (el.ownerDocument.activeElement) el.ownerDocument.activeElement.blur();
    }
    if (buttonIndex === 2) fire(el, 'contextmenu');
    return { ok: true };
  }

  // mouseReleased
  const down = state.down;
  state.down = null;
  if (state.drag) {
    const source = state.drag;
    state.drag = null;
    if (state.accept) fireDrag(el, 'drop');
    else fireDrag(el, 'dragleave');
    fireDrag(source, 'dragend');
    return { ok: true };
  }
  fire(el, 'pointerup');
  fire(el, 'mouseup', { detail: p.clickCount || 1 });
  // click 派发到按下与抬起元素的最近公共祖先
  let target: any = down && down.isConnected ? down : null;
  while (target && target !== el && !target.contains(el)) target = target.parentElement;
  if (target && target.isConnected) {
    if (buttonIndex === 0) {
      fire(target, 'click', { detail: p.clickCount || 1 });
      if (p.clickCount === 2) fire(target, 'dblclick', { detail: 2 });
    } else {
      fire(target, 'auxclick', { detail: p.clickCount || 1 });
    }
  }
  return { ok: true };
}

export interface KeyParams {
  type: 'rawKeyDown' | 'keyDown' | 'keyUp' | 'insertText';
  key?: string;
  code?: string;
  text?: string;
  modifiers?: number;
}

/** 模拟 Input.dispatchKeyEvent / Input.insertText，并补上浏览器对常用按键的默认行为 */
export function pageKeyEvent(p: KeyParams): PageActionResult {
  let win: any = window;
  let doc: any = document;
  let el: any = doc.activeElement || doc.body;
  for (;;) {
    if (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
      if (!el.contentDocument) {
        const frameId = (globalThis as any).browser.runtime.getFrameId(el);
        if (frameId > 0) return { ok: false, forward: { frameId, x: 0, y: 0 } };
        return { ok: false, error: 'Focused element is inside an inaccessible iframe' };
      }
      win = el.contentWindow;
      doc = el.contentDocument;
      el = doc.activeElement || doc.body;
      continue;
    }
    const root = el && el.openOrClosedShadowRoot;
    if (root && root.activeElement) {
      el = root.activeElement;
      continue;
    }
    break;
  }
  if (!el) return { ok: false, error: 'No focused element' };

  const isTextInput =
    el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' &&
      !/^(button|submit|reset|checkbox|radio|file|image|color|range|hidden)$/i.test(el.type));
  const editable = isTextInput || el.isContentEditable || doc.designMode === 'on';
  const insert = (text: string): boolean => {
    if (!editable || el.readOnly || el.disabled) return false;
    if (doc.execCommand('insertText', false, text)) return true;
    if (!isTextInput) return false;
    // execCommand 不可用时的兜底（例如 number/date 类型的输入框）
    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement : win.HTMLInputElement;
    const desc: any = Object.getOwnPropertyDescriptor(proto.prototype, 'value');
    desc.set.call(el, el.value + text);
    el.dispatchEvent(
      new win.InputEvent('input', {
        bubbles: true,
        composed: true,
        data: text,
        inputType: 'insertText',
      }),
    );
    return true;
  };

  if (p.type === 'insertText') {
    const text = p.text || '';
    if (text === ' ' && !editable && typeof el.click === 'function' && el !== doc.body) {
      el.click();
      return { ok: true };
    }
    return insert(text)
      ? { ok: true }
      : {
          ok: false,
          error: 'The focused element does not accept text input; click an input first',
        };
  }

  const mods = p.modifiers || 0;
  const key = p.key || '';
  const KEY_CODES: Record<string, number> = {
    Backspace: 8,
    Tab: 9,
    Enter: 13,
    Escape: 27,
    ' ': 32,
    PageUp: 33,
    PageDown: 34,
    End: 35,
    Home: 36,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Delete: 46,
  };
  const fKey = /^F(\d+)$/.exec(key);
  const keyCode =
    KEY_CODES[key] ||
    (fKey ? 111 + Number(fKey[1]) : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const shift = !!(mods & 8);
  const command = !!(mods & 6);
  const init: any = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    key: key.length === 1 ? (shift ? key.toUpperCase() : key.toLowerCase()) : key,
    code: p.code || '',
    keyCode,
    which: keyCode,
    altKey: !!(mods & 1),
    ctrlKey: !!(mods & 2),
    metaKey: !!(mods & 4),
    shiftKey: shift,
  };
  if (p.type === 'keyUp') {
    el.dispatchEvent(new win.KeyboardEvent('keyup', init));
    return { ok: true };
  }
  if (!el.dispatchEvent(new win.KeyboardEvent('keydown', init))) return { ok: true };

  if (command) {
    const k = key.toLowerCase();
    if (k === 'a') {
      if (isTextInput) el.select();
      else doc.execCommand('selectAll');
    } else if (k === 'z') doc.execCommand(shift ? 'redo' : 'undo');
    else if (k === 'c') doc.execCommand('copy');
    else if (k === 'x') doc.execCommand('cut');
    return { ok: true };
  }
  if (init.altKey) return { ok: true };

  if (key === 'Enter') {
    if (!el.dispatchEvent(new win.KeyboardEvent('keypress', init))) return { ok: true };
    if (el.tagName === 'TEXTAREA') insert('\n');
    else if (isTextInput) {
      el.dispatchEvent(new win.Event('change', { bubbles: true }));
      const form = el.form;
      if (form) {
        const button = Array.from(form.elements as ArrayLike<any>).find(
          (n: any) => n.type === 'submit' || n.type === 'image',
        ) as any;
        // 与浏览器隐式提交一致：有默认按钮就点它
        if (button) {
          if (!button.disabled) button.click();
        } else form.requestSubmit();
      }
    } else if (editable) doc.execCommand(shift ? 'insertLineBreak' : 'insertParagraph');
    else if (el !== doc.body) el.click();
  } else if (key === 'Backspace') {
    if (editable) doc.execCommand('delete');
  } else if (key === 'Delete') {
    if (editable) doc.execCommand('forwardDelete');
  } else if (key === 'Tab') {
    const all = Array.from(
      doc.querySelectorAll(
        'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable="true"]',
      ) as ArrayLike<any>,
    ).filter((n: any) => !n.disabled && n.tabIndex >= 0 && n.getClientRects().length > 0) as any[];
    if (all.length) {
      const i = all.indexOf(el);
      const next = shift ? (i <= 0 ? all.length - 1 : i - 1) : (i + 1) % all.length;
      all[next].focus();
      if (all[next].select) all[next].select();
    }
  } else if (/^(Arrow|Home|End|Page)/.test(key)) {
    const back = key === 'ArrowLeft' || key === 'ArrowUp' || key === 'Home' || key === 'PageUp';
    const vertical = key !== 'ArrowLeft' && key !== 'ArrowRight';
    if (isTextInput && typeof el.selectionStart === 'number') {
      const len = el.value.length;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const backward = el.selectionDirection === 'backward';
      const anchor = backward ? end : start;
      const caret = shift ? (backward ? start : end) : back ? start : end;
      let pos = caret;
      // 已有选区时不带 Shift 的左右键只收起选区，不再移动
      if (!vertical) pos = !shift && start !== end ? caret : caret + (back ? -1 : 1);
      else if (el.tagName === 'INPUT' || /^(Home|End)$/.test(key)) pos = back ? 0 : len;
      pos = Math.max(0, Math.min(len, pos));
      if (shift) {
        el.setSelectionRange(
          Math.min(anchor, pos),
          Math.max(anchor, pos),
          pos < anchor ? 'backward' : 'forward',
        );
      } else el.setSelectionRange(pos, pos);
    } else if (editable) {
      const unit = /^(Home|End)$/.test(key) ? 'lineboundary' : vertical ? 'line' : 'character';
      win.getSelection().modify(shift ? 'extend' : 'move', back ? 'backward' : 'forward', unit);
    } else if (el.tagName === 'SELECT' && vertical) {
      const i = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + (back ? -1 : 1)));
      if (i !== el.selectedIndex) {
        el.selectedIndex = i;
        el.dispatchEvent(new win.Event('input', { bubbles: true }));
        el.dispatchEvent(new win.Event('change', { bubbles: true }));
      }
    } else {
      const page = win.innerHeight * 0.9;
      const h = doc.documentElement.scrollHeight;
      const top = /^Arrow/.test(key) ? 40 : /^Page/.test(key) ? page : h;
      win.scrollBy({
        left: vertical ? 0 : back ? -40 : 40,
        top: vertical ? (back ? -top : top) : 0,
        behavior: 'instant',
      });
    }
  }
  return { ok: true };
}

/**
 * 模拟 Runtime.evaluate（returnByValue + awaitPromise）。
 * 页面 CSP 禁止 eval 时返回 cspBlocked，由调用方改到隔离环境执行。
 */
export function pageEvaluate(expression: string): any {
  const describe = (v: any): any => {
    if (v === undefined) return { type: 'undefined' };
    if (v === null) return { type: 'object', subtype: 'null', value: null };
    const t = typeof v;
    if (t === 'bigint') return { type: t, unserializableValue: `${v}n` };
    if (t === 'number' && (!Number.isFinite(v) || Object.is(v, -0)))
      return { type: t, unserializableValue: Object.is(v, -0) ? '-0' : String(v) };
    if (t === 'function' || t === 'symbol') return { type: t, description: String(v) };
    if (t !== 'object') return { type: t, value: v };
    const json = JSON.stringify(v);
    return { type: t, value: json === undefined ? null : JSON.parse(json) };
  };
  const fail = (e: any): any => {
    const isError = e && typeof e === 'object' && 'message' in e;
    const name = isError ? String(e.name || 'Error') : '';
    const head = isError ? `${name}: ${e.message}` : String(e);
    return {
      exceptionDetails: {
        text: 'Uncaught',
        lineNumber: isError ? e.lineNumber : undefined,
        columnNumber: isError ? e.columnNumber : undefined,
        exception: {
          className: name,
          description: isError && e.stack ? `${head}\n${e.stack}` : head,
        },
      },
    };
  };
  const indirectEval = eval;
  try {
    indirectEval('1');
  } catch (e) {
    return { cspBlocked: true };
  }
  try {
    return Promise.resolve(indirectEval(expression))
      .then((v) => ({ result: describe(v) }))
      .catch(fail);
  } catch (e) {
    return fail(e);
  }
}

/** 在页面主环境包装 console，并把消息以字符串事件转出 */
export function pageInstallConsoleHook(eventName: string): void {
  const w = window as any;
  const key = Symbol.for('mcp.console.hook');
  if (w[key]) w[key]();
  const LEVELS = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table', 'assert'];
  const MAX_ARG_CHARS = 10000;
  const originals: Record<string, any> = {};
  const wrappers: Record<string, any> = {};
  const toArg = (v: any): any => {
    const t = typeof v;
    if (v === undefined) return { type: 'undefined', description: 'undefined' };
    if (v === null || t === 'string' || t === 'number' || t === 'boolean')
      return { type: t, value: t === 'string' ? v.slice(0, MAX_ARG_CHARS) : v };
    let description = '';
    try {
      if (v instanceof Error) description = `${v.name}: ${v.message}\n${v.stack || ''}`;
      else if (v instanceof Node) description = String((v as any).outerHTML || v.nodeName);
      else if (t === 'object') {
        const seen = new WeakSet();
        description = JSON.stringify(v, (_k, x) => {
          if (typeof x === 'bigint') return `${x}n`;
          if (x && typeof x === 'object') {
            if (seen.has(x)) return '[Circular]';
            seen.add(x);
          }
          return x;
        });
      } else description = String(v);
    } catch (e) {
      description = Object.prototype.toString.call(v);
    }
    // 用字符串值传递，避免跨环境的对象引用
    return { type: 'string', value: String(description).slice(0, MAX_ARG_CHARS) };
  };
  const emit = (payload: any): void => {
    document.dispatchEvent(new CustomEvent(eventName, { detail: JSON.stringify(payload) }));
  };
  for (const level of LEVELS) {
    const original = (console as any)[level];
    if (typeof original !== 'function') continue;
    originals[level] = original;
    wrappers[level] = function (this: any, ...args: any[]) {
      if (level !== 'assert' || !args[0]) {
        try {
          const frame = /@(.*):(\d+):(\d+)$/.exec((new Error().stack || '').split('\n')[1] || '');
          emit({
            method: 'Runtime.consoleAPICalled',
            params: {
              type: level === 'warn' ? 'warning' : level,
              args: (level === 'assert' ? args.slice(1) : args).map(toArg),
              timestamp: Date.now(),
              stackTrace: frame
                ? {
                    callFrames: [
                      {
                        url: frame[1],
                        lineNumber: Number(frame[2]) - 1,
                        columnNumber: Number(frame[3]) - 1,
                      },
                    ],
                  }
                : undefined,
            },
          });
        } catch (e) {
          // 采集失败不能影响页面
        }
      }
      return original.apply(this, args);
    };
    (console as any)[level] = wrappers[level];
  }
  const exception = (error: any, text: string, extra: any): void => {
    const description =
      error && error.message !== undefined
        ? `${error.name}: ${error.message}\n${error.stack || ''}`
        : text;
    emit({
      method: 'Runtime.exceptionThrown',
      params: {
        timestamp: Date.now(),
        exceptionDetails: Object.assign({ text: description, exception: { description } }, extra),
      },
    });
  };
  const onError = (e: ErrorEvent): void =>
    exception(e.error, e.message, {
      url: e.filename,
      lineNumber: e.lineno - 1,
      columnNumber: e.colno - 1,
    });
  const onRejection = (e: PromiseRejectionEvent): void =>
    exception(e.reason, `Uncaught (in promise) ${String(e.reason)}`, { url: location.href });
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  w[key] = () => {
    for (const level of Object.keys(originals)) {
      if ((console as any)[level] === wrappers[level]) (console as any)[level] = originals[level];
    }
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
    delete w[key];
  };
}

export function pageRemoveConsoleHook(): void {
  const hook = (window as any)[Symbol.for('mcp.console.hook')];
  if (hook) hook();
}

/** 隔离环境里的转发器：页面事件 -> 后台 */
export function pageInstallConsoleRelay(eventName: string, messageType: string): void {
  const g = globalThis as any;
  if (g.__mcpConsoleRelay)
    document.removeEventListener(g.__mcpConsoleRelay.name, g.__mcpConsoleRelay.fn);
  const fn = (e: any): void => {
    if (typeof e.detail !== 'string') return;
    g.browser.runtime.sendMessage({ type: messageType, payload: e.detail }).catch(() => {});
  };
  g.__mcpConsoleRelay = { name: eventName, fn };
  document.addEventListener(eventName, fn);
}

export interface UploadFile {
  name: string;
  mimeType: string;
  base64: string;
}

/** 给 <input type=file> 设置文件（Firefox 扩展不能按本地路径设置，只能传内容） */
export function pageSetInputFiles(selector: string, files: UploadFile[]): PageActionResult {
  const input = document.querySelector(selector) as HTMLInputElement | null;
  if (!input) return { ok: false, error: `Element with selector "${selector}" not found` };
  if (input.tagName !== 'INPUT' || input.type !== 'file')
    return {
      ok: false,
      error: `Element with selector "${selector}" is not a file input (type="file")`,
    };
  const data = new DataTransfer();
  for (const f of files) {
    const bytes = Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0));
    data.items.add(new File([bytes], f.name, { type: f.mimeType }));
  }
  input.files = data.files;
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}
