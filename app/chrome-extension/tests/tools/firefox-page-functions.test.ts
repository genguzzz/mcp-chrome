import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pageEvaluate, pageKeyEvent } from '@/utils/firefox-page-functions';

const SHIFT = 8;

function focusInput(value: string, start: number, end = start): HTMLInputElement {
  document.body.innerHTML = '<input id="i">';
  const input = document.querySelector<HTMLInputElement>('#i')!;
  input.value = value;
  input.focus();
  input.setSelectionRange(start, end);
  return input;
}
const press = (key: string, modifiers = 0) =>
  pageKeyEvent({ type: 'rawKeyDown', key, code: key, modifiers });
const range = (i: HTMLInputElement) => [i.selectionStart, i.selectionEnd];

// vitest 的全局 window 不是 jsdom 认可的 Window 实例，构造事件时去掉 view
const OriginalKeyboardEvent = window.KeyboardEvent;
beforeAll(() => {
  window.KeyboardEvent = class extends OriginalKeyboardEvent {
    constructor(type: string, init: KeyboardEventInit = {}) {
      super(type, { ...init, view: null });
    }
  };
});
afterAll(() => {
  window.KeyboardEvent = OriginalKeyboardEvent;
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('pageKeyEvent caret movement', () => {
  it('extends the selection to the left and shrinks it back', () => {
    const input = focusInput('hello', 3);
    press('ArrowLeft', SHIFT);
    press('ArrowLeft', SHIFT);
    expect(range(input)).toEqual([1, 3]);
    press('ArrowRight', SHIFT);
    expect(range(input)).toEqual([2, 3]);
  });

  it('collapses an existing selection without moving further', () => {
    const input = focusInput('hello', 1, 4);
    press('ArrowRight');
    expect(range(input)).toEqual([4, 4]);
  });

  it('clamps at the edges and handles Home/End', () => {
    const input = focusInput('hello', 0);
    press('ArrowLeft');
    expect(range(input)).toEqual([0, 0]);
    press('End', SHIFT);
    expect(range(input)).toEqual([0, 5]);
  });

  it('does nothing when the page prevents keydown', () => {
    const input = focusInput('hello', 2);
    input.addEventListener('keydown', (e) => e.preventDefault());
    press('ArrowRight');
    expect(range(input)).toEqual([2, 2]);
  });
});

describe('pageKeyEvent insertText', () => {
  it('fails when nothing editable is focused', () => {
    document.body.innerHTML = '<p>text</p>';
    expect(pageKeyEvent({ type: 'insertText', text: 'x' }).ok).toBe(false);
  });
});

describe('pageEvaluate', () => {
  it('returns values and reports errors in CDP shape', async () => {
    expect(await pageEvaluate('(async () => ({ a: 1 }))()')).toEqual({
      result: { type: 'object', value: { a: 1 } },
    });
    const failed = await pageEvaluate('(async () => { throw new TypeError("boom") })()');
    expect(failed.exceptionDetails.exception.className).toBe('TypeError');
  });
});
