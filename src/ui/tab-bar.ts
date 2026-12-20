// The destinations row (Routes, Maps, Places, Layers, More), pinned to the bottom of the
// screen wherever the sheet is a bottom sheet.
//
// It used to be the second row of the sheet's peek, so it rode up with the sheet: at the
// bottom edge at rest, mid-screen with a view open, near the top at the fullest detent —
// out of a thumb's reach, one-handed, at exactly the moment a walker wants to switch from
// one view to another. Pinned, it is in the same place at every detent.
//
// Only for the bottom sheet. Docked on a desktop the sheet is a full-height side panel,
// and in a phone's landscape it is a side panel too; there the row stays in the panel's
// header, where it was, with nothing below it to be out of reach.

/** Whether the row is pinned now, and how tall the bar is, px. */
export interface TabBarState {
  pinned: boolean;
  height: number;
}

export interface TabBarOptions {
  /** The row itself: moved between the two homes, never copied. */
  row: HTMLElement;
  /** Where it sits when not pinned: the sheet's peek. */
  sheetHome: HTMLElement;
  /** The bar at the foot of the screen. */
  bar: HTMLElement;
  /** Called once set up, and after every change of placement or the bar's height. */
  onChange?(state: TabBarState): void;
}

/** The side-panel layouts, as style.css and pointer.ts prefersDockedSheet define them. */
const DOCKED = '(pointer: fine) and (hover: hover) and (min-width: 60rem)';
const LANDSCAPE_PANEL = '(max-height: 26rem) and (orientation: landscape)';

export class TabBar {
  private readonly options: TabBarOptions;
  private state: TabBarState = { pinned: false, height: 0 };

  constructor(options: TabBarOptions) {
    this.options = options;
    const queries = [DOCKED, LANDSCAPE_PANEL].map((query) => globalThis.matchMedia?.(query));
    for (const query of queries) query?.addEventListener?.('change', () => this.place());
    // Its height follows the row (the mode chip comes and goes) and the safe area. Taken
    // up on the next frame, not inside the observer: the new height resizes the sheet,
    // which has an observer of its own, and a resize made from inside one observer's
    // callback that another must hear of in the same frame is the browser's "ResizeObserver
    // loop completed with undelivered notifications" — reported as an error on screen.
    if (typeof ResizeObserver !== 'undefined') {
      let queued = false;
      new ResizeObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          this.measure();
        });
      }).observe(options.bar);
    }
    this.place();
  }

  current(): TabBarState {
    return this.state;
  }

  private place(): void {
    const sidePanel = [DOCKED, LANDSCAPE_PANEL].some((query) => globalThis.matchMedia?.(query).matches);
    const pinned = !sidePanel;
    const { row, sheetHome, bar } = this.options;
    document.documentElement.classList.toggle('chips-pinned', pinned);
    bar.hidden = !pinned;
    if (pinned) bar.append(row);
    else sheetHome.append(row);
    this.measure();
  }

  private measure(): void {
    const { bar } = this.options;
    const pinned = !bar.hidden;
    const height = pinned ? bar.offsetHeight : 0;
    if (pinned === this.state.pinned && height === this.state.height) return;
    this.state = { pinned, height };
    // The sheet stands on the bar (style.css .chips-pinned #sheet).
    document.documentElement.style.setProperty('--tabbar-height', `${height}px`);
    this.options.onChange?.(this.state);
  }
}
