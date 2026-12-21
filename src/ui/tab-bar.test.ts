// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabBar } from './tab-bar';

let sidePanel = false;
const listeners: Array<() => void> = [];

beforeEach(() => {
  sidePanel = false;
  listeners.length = 0;
  vi.stubGlobal('matchMedia', (query: string) => ({
    // Either side-panel layout: docked on a desktop, or a phone on its side.
    get matches() {
      return sidePanel && query.includes('min-width: 60rem');
    },
    addEventListener: (_: string, cb: () => void) => listeners.push(cb),
  }));
  document.body.innerHTML = `
    <div id="sheet"><div class="sheet-peek"><div class="peek-row"><div id="chips"></div></div></div></div>
    <nav id="tabbar" hidden></nav>`;
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.classList.remove('chips-pinned');
  document.documentElement.style.removeProperty('--tabbar-height');
});

function setUp(onChange = vi.fn()) {
  const row = document.querySelector<HTMLElement>('.peek-row')!;
  const sheetHome = document.querySelector<HTMLElement>('.sheet-peek')!;
  const bar = document.querySelector<HTMLElement>('#tabbar')!;
  Object.defineProperty(bar, 'offsetHeight', { get: () => (bar.hidden ? 0 : 62) });
  return { row, sheetHome, bar, onChange, tabBar: new TabBar({ row, sheetHome, bar, onChange }) };
}

describe('the destinations bar', () => {
  it('pins the row to the foot of the screen under a bottom sheet', () => {
    const { row, bar, onChange, tabBar } = setUp();

    expect(row.parentElement).toBe(bar);
    expect(bar.hidden).toBe(false);
    expect(document.documentElement.classList.contains('chips-pinned')).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--tabbar-height')).toBe('62px');
    expect(tabBar.current()).toEqual({ pinned: true, height: 62 });
    expect(onChange).toHaveBeenCalledWith({ pinned: true, height: 62 });
  });

  it('leaves it in the panel where the sheet is a side panel', () => {
    sidePanel = true;
    const { row, sheetHome, bar, tabBar } = setUp();

    expect(row.parentElement).toBe(sheetHome);
    expect(bar.hidden).toBe(true);
    expect(document.documentElement.classList.contains('chips-pinned')).toBe(false);
    expect(tabBar.current()).toEqual({ pinned: false, height: 0 });
  });

  it('moves the row, not a copy of it, when the layout changes', () => {
    const { row, sheetHome, bar, onChange } = setUp();

    sidePanel = true;
    for (const cb of listeners) cb();
    expect(row.parentElement).toBe(sheetHome);
    expect(document.querySelectorAll('#chips')).toHaveLength(1);
    expect(onChange).toHaveBeenLastCalledWith({ pinned: false, height: 0 });

    sidePanel = false;
    for (const cb of listeners) cb();
    expect(row.parentElement).toBe(bar);
  });
});
