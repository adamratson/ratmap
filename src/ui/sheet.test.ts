// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BottomSheet } from './sheet';
import { FLICK_PROJECTION_MS, snapDetent } from './sheet';

// Offsets are "how far down from fully open", so peek is the largest and full is zero.
const OFFSETS = { peek: 700, content: 400, full: 0 } as const;

describe('snapDetent', () => {
  it('settles on the nearest detent when the finger is not moving', () => {
    expect(snapDetent(690, 0, OFFSETS)).toBe('peek');
    expect(snapDetent(420, 0, OFFSETS)).toBe('content');
    expect(snapDetent(40, 0, OFFSETS)).toBe('full');
  });

  it('honours a flick that has barely moved', () => {
    // 40px down from fully open is nearest to `full`, but a fast downward flick is
    // unmistakably a request to get the map back.
    const fastDown = (OFFSETS.content - 40) / FLICK_PROJECTION_MS + 0.1;
    expect(snapDetent(40, fastDown, OFFSETS)).not.toBe('full');
  });

  it('opens on an upward flick from rest', () => {
    const fastUp = -((OFFSETS.peek - OFFSETS.content) / FLICK_PROJECTION_MS + 0.1);
    expect(snapDetent(OFFSETS.peek, fastUp, OFFSETS)).not.toBe('peek');
  });

  it('does not overshoot past the ends', () => {
    expect(snapDetent(OFFSETS.peek, 10, OFFSETS)).toBe('peek');
    expect(snapDetent(0, -10, OFFSETS)).toBe('full');
  });

  it('ignores a slow drift, which is a hesitant drag rather than a flick', () => {
    expect(snapDetent(410, 0.02, OFFSETS)).toBe('content');
    expect(snapDetent(410, -0.02, OFFSETS)).toBe('content');
  });

  it('picks the midpoint detent when the sheet is dragged there and let go', () => {
    const midway = (OFFSETS.peek + OFFSETS.content) / 2;
    expect(snapDetent(midway - 1, 0, OFFSETS)).toBe('content');
    expect(snapDetent(midway + 1, 0, OFFSETS)).toBe('peek');
  });
});

/**
 * jsdom does no real layout — every element reports offsetHeight 0. This fakes it by
 * selector, which is what lets these tests simulate "the peek row was empty when the
 * sheet first measured, then grew once real content was added" — the exact sequence
 * that exposed the bug below.
 */
function stubOffsetHeights(heights: Record<string, number>): () => void {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      for (const [selector, height] of Object.entries(heights)) {
        if (this.matches(selector)) return height;
      }
      return 0;
    },
  });
  return () => {
    if (original) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', original);
  };
}

/** jsdom ships no ResizeObserver. Real re-measurement on content growth is covered by
 *  the `window.dispatchEvent(new Event('resize'))` path these tests already exercise —
 *  the sheet's resize listener runs the identical `applyDetent(this.current, false)`
 *  a ResizeObserver tick would. */
class ResizeObserverStub {
  /** Every observer the sheet made, with what it watches — so a test can fire one. */
  static made: ResizeObserverStub[] = [];
  readonly targets: Element[] = [];
  readonly callback: () => void;
  constructor(callback: () => void) {
    this.callback = callback;
    ResizeObserverStub.made.push(this);
  }
  observe(target: Element): void {
    this.targets.push(target);
  }
  unobserve(): void {}
  disconnect(): void {}
  /** Fire the observer watching `target`, as a real one would when it changed size. */
  static fire(target: Element): void {
    for (const observer of ResizeObserverStub.made) {
      if (observer.targets.includes(target)) observer.callback();
    }
  }
}

describe('BottomSheet', () => {
  let container: HTMLElement;
  let heights: Record<string, number>;
  let restoreOffsetHeight: () => void;
  let restoreInnerHeight: () => void;

  beforeEach(() => {
    ResizeObserverStub.made = [];
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    container = document.createElement('div');
    container.id = 'sheet';
    document.body.append(container);

    // The peek row starts empty (0px): BottomSheet's own constructor calls its first
    // applyDetent before main.ts has populated `.sheet-peek` with any content.
    heights = { '#sheet': 700, '.sheet-grip': 20, '.sheet-peek': 0, '.sheet-body': 0 };
    restoreOffsetHeight = stubOffsetHeights(heights);

    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    restoreInnerHeight = () => {
      if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
    };
  });

  afterEach(() => {
    container.remove();
    restoreOffsetHeight();
    restoreInnerHeight();
  });

  function transform(): string {
    return container.style.transform;
  }

  it('follows its own box growing, though nothing fires a resize event', () => {
    // An installed iOS web app starts with the page 62pt short and grows to full height a
    // moment later, with no resize event (measured on an iPhone 17 Pro simulator). The
    // sheet kept the short height's offset and sat 62pt too high: dead space under the
    // peek row until something else made it re-measure.
    heights['#sheet'] = 638;
    heights['.sheet-peek'] = 100;
    const sheet = new BottomSheet({ element: container });
    sheet.open('peek');
    expect(transform()).toBe('translateY(518px)');

    heights['#sheet'] = 700;
    ResizeObserverStub.fire(container);

    expect(transform()).toBe('translateY(580px)');
    expect(sheet.visibleHeight()).toBe(120);
  });

  it('eases to a new height when a view’s content arrives after it opened', () => {
    heights['.sheet-peek'] = 100;
    const sheet = new BottomSheet({ element: container });
    sheet.open('content');
    container.classList.remove('sheet-animating');

    heights['.sheet-body'] = 300;
    ResizeObserverStub.fire(sheet.body);

    expect(container.classList.contains('sheet-animating')).toBe(true);
    // 120 of chrome plus 300 of content, from the bottom of a 700px sheet.
    expect(transform()).toBe('translateY(280px)');
  });

  describe('a drag that starts in a list', () => {
    /**
     * A finger in the sheet's body, as a browser reports it: each move as a pointermove
     * then a touchmove. Returns whether the browser was told not to scroll.
     */
    function finger(target: Element) {
      container.setPointerCapture = () => {};
      container.releasePointerCapture = () => {};
      let y = 0;
      // A tenth of a second a move: slow enough that no release reads as a flick.
      let time = 0;
      const pointer = (type: string, clientY: number) => {
        const event = new MouseEvent(type, { bubbles: true, clientY }) as MouseEvent & { pointerId: number };
        Object.defineProperty(event, 'pointerId', { value: 1 });
        Object.defineProperty(event, 'pointerType', { value: 'touch' });
        Object.defineProperty(event, 'timeStamp', { value: (time += 100) });
        target.dispatchEvent(event);
      };
      const touch = (type: string, clientY: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientY }] });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      };
      return {
        down(at: number) {
          y = at;
          pointer('pointerdown', y);
          touch('touchstart', y);
        },
        move(by: number) {
          y += by;
          pointer('pointermove', y);
          return touch('touchmove', y);
        },
        up() {
          pointer('pointerup', y);
          touch('touchend', y);
        },
      };
    }

    function openOnAList() {
      heights['.sheet-peek'] = 100;
      heights['.sheet-body'] = 300;
      const sheet = new BottomSheet({ element: container });
      sheet.open('content');
      // A list of rows a finger lands on: labels, like the Layers switches.
      sheet.body.innerHTML = '<label class="row">Contours <input type="checkbox"></label>';
      return { sheet, row: sheet.body.querySelector('.row')! };
    }

    it('moves the sheet when pulled down with the list at its top, even from a row', () => {
      const { row } = openOnAList();
      const before = transform();
      const f = finger(row);
      f.down(500);

      expect(f.move(30)).toBe(true); // the browser is kept from scrolling
      f.move(30);

      expect(transform()).not.toBe(before);
      expect(transform()).toBe(`translateY(${280 + 60}px)`);
    });

    it('leaves the list to scroll when pushed up, and does not move the sheet', () => {
      const { row } = openOnAList();
      const before = transform();
      const f = finger(row);
      f.down(500);

      expect(f.move(-30)).toBe(false);
      f.move(-30);
      f.up();

      expect(transform()).toBe(before);
    });

    it('leaves a list scrolled part-way to scroll back, when pulled down', () => {
      const { row } = openOnAList();
      container.querySelector('.sheet-scroll')!.scrollTop = 120;
      const before = transform();
      const f = finger(row);
      f.down(500);

      expect(f.move(30)).toBe(false);
      f.move(30);

      expect(transform()).toBe(before);
    });

    it('puts the sheet back where it was after a pull too short to close it', () => {
      const { row } = openOnAList();
      const before = transform();
      const f = finger(row);
      f.down(500);
      f.move(20);
      f.move(20);
      expect(transform()).not.toBe(before);

      // Slowly, so there is no flick to carry it on.
      f.up();

      expect(transform()).toBe(before);
    });

    it('changes nothing on a tap, which would cost it its click on iOS', () => {
      heights['.sheet-peek'] = 100;
      heights['.sheet-body'] = 300;
      const onLayout = vi.fn();
      const sheet = new BottomSheet({ element: container, onLayout });
      sheet.open('content');
      sheet.body.innerHTML = '<button>New route</button>';
      const before = transform();
      onLayout.mockClear();

      const f = finger(sheet.body.querySelector('button')!);
      f.down(500);
      f.up();

      // A layout report rebuilds the chip row, between touchend and click.
      expect(onLayout).not.toHaveBeenCalled();
      expect(transform()).toBe(before);
    });

    it('leaves a tap that rolls a few pixels to the button it landed on', () => {
      const { sheet } = openOnAList();
      sheet.body.innerHTML = '<button>New route</button>';
      const before = transform();
      const f = finger(sheet.body.querySelector('button')!);
      f.down(500);

      // iOS sends no click for a touch that had a move cancelled.
      expect(f.move(1)).toBe(false);
      expect(f.move(4)).toBe(false);
      expect(f.move(4)).toBe(false);
      f.up();
      expect(transform()).toBe(before);
    });

    it('still takes a slow pull down from a button, once it is clearly a drag', () => {
      const { sheet } = openOnAList();
      sheet.body.innerHTML = '<button>New route</button>';
      const before = transform();
      const f = finger(sheet.body.querySelector('button')!);
      f.down(500);
      for (let moved = 0; moved < 8; moved += 2) expect(f.move(2)).toBe(false);
      expect(f.move(2)).toBe(true);
      f.move(20);

      expect(transform()).not.toBe(before);
    });

    it('still catches up after a tap during which the content changed', () => {
      const { sheet, row } = openOnAList();
      const f = finger(row);
      f.down(500);
      heights['.sheet-body'] = 310;
      ResizeObserverStub.fire(sheet.body);
      expect(transform()).toBe('translateY(280px)');
      f.up();

      expect(transform()).toBe('translateY(270px)');
    });

    it('never starts from a text field', () => {
      const { sheet } = openOnAList();
      sheet.body.innerHTML = '<input type="text" class="field">';
      const before = transform();
      const f = finger(sheet.body.querySelector('.field')!);
      f.down(500);
      f.move(30);
      f.move(30);

      expect(transform()).toBe(before);
    });
  });

  it('leaves a drag to what claims it, such as the elevation chart', () => {
    const sheet = new BottomSheet({ element: container });
    sheet.open('content');
    const chart = document.createElement('div');
    chart.dataset.claimsDrag = '';
    sheet.body.append(chart);
    container.setPointerCapture = () => {};
    const before = transform();
    const pointer = (type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY }) as MouseEvent & { pointerId: number };
      Object.defineProperty(event, 'pointerId', { value: 1 });
      Object.defineProperty(event, 'pointerType', { value: 'touch' });
      chart.dispatchEvent(event);
    };
    pointer('pointerdown', 500);
    pointer('pointermove', 300);

    expect(transform()).toBe(before);
  });

  it('does not move under a finger dragging it when its content changes', () => {
    heights['.sheet-peek'] = 100;
    const sheet = new BottomSheet({ element: container });
    sheet.open('content');
    const grip = container.querySelector('.sheet-grip')!;
    container.setPointerCapture = () => {};
    const pointer = (type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY }) as MouseEvent & { pointerId: number };
      Object.defineProperty(event, 'pointerId', { value: 1 });
      Object.defineProperty(event, 'pointerType', { value: 'touch' });
      grip.dispatchEvent(event);
    };
    pointer('pointerdown', 500);
    pointer('pointermove', 450);
    const dragged = transform();

    heights['.sheet-body'] = 300;
    ResizeObserverStub.fire(sheet.body);

    expect(transform()).toBe(dragged);
  });

  it('does not let a same-target recompute interrupt an in-flight open', () => {
    // Reproduces the actual boot sequence: constructed against an empty peek row (wrong,
    // small offset applied instantly) — content then arrives and grows the peek row —
    // open('peek') recomputes correctly and starts a real, animated transition to the
    // new offset — and then something unrelated (a ResizeObserver tick, here simulated
    // as a window resize) fires mid-flight, landing on that *same* now-correct offset.
    //
    // Before the fix, that last call unconditionally toggled the `sheet-animating`
    // class off, which — mid-CSS-transition — freezes the box at whatever partially
    // interpolated position it happened to be at that instant, not at either endpoint.
    // That is the actual mechanism behind "the sheet is stuck showing dead space below
    // the peek row": intermittent, and dependent on exactly when the interrupting call
    // lands, which is why it never reproduced on a fast dev machine.
    const sheet = new BottomSheet({ element: container });
    void sheet;

    heights['.sheet-peek'] = 100; // content has now been added
    sheet.open('peek'); // the real, animated correction
    expect(container.classList.contains('sheet-animating')).toBe(true);
    const animatedTransform = transform();

    // The interrupting call: same detent, same measured content, so the same target
    // offset — dispatched through the sheet's own resize listener, exactly the path a
    // same-target ResizeObserver tick takes.
    window.dispatchEvent(new Event('resize'));

    expect(container.classList.contains('sheet-animating')).toBe(true);
    expect(transform()).toBe(animatedTransform);
  });

  it('still applies a genuinely different offset while animating', () => {
    // The guard must not swallow real changes — only ones that recompute to the exact
    // offset already declared.
    const sheet = new BottomSheet({ element: container });
    heights['.sheet-peek'] = 100;
    sheet.open('peek');
    const beforeGrow = transform();

    heights['.sheet-peek'] = 160; // the peek row grew again — a genuinely new target
    window.dispatchEvent(new Event('resize'));

    expect(transform()).not.toBe(beforeGrow);
  });

  it('can scroll every view to its end, whatever part of the sheet is below the screen', () => {
    // The sheet is full height and moved down by the detent's offset, so that many pixels
    // of the scroller are off-screen. The spacer after the body makes up the difference:
    // without it, a view shorter than the whole sheet never scrolled, and its last rows
    // stayed below the screen edge — the Layers list at the middle detent on a phone.
    const sheet = new BottomSheet({ element: container });
    heights['.sheet-peek'] = 100;
    heights['.sheet-body'] = 500;
    const spacer = container.querySelector<HTMLElement>('.sheet-spacer')!;

    for (const detent of ['content', 'full'] as const) {
      sheet.open(detent);
      expect(spacer.style.height).toBe(transform().match(/translateY\((.+)\)/)![1]);
      expect(parseFloat(spacer.style.height)).toBeGreaterThan(0);
    }
  });

  it('still reports layout changes through onLayout when the transform is unchanged', () => {
    // Toasts and the map attribution read the sheet's geometry on every onLayout call,
    // not only when the detent changes — the guard skips the DOM write, not the callback.
    const onLayout = vi.fn();
    const sheet = new BottomSheet({ element: container, onLayout });
    heights['.sheet-peek'] = 100;
    sheet.open('peek');
    onLayout.mockClear();

    window.dispatchEvent(new Event('resize'));

    expect(onLayout).toHaveBeenCalledWith('peek');
  });

  it('leaves a sliver of map visible at the fullest detent, computed from offsetHeight', () => {
    // The sheet used to be a 92vh box, so translateY(0) at "full" only ever covered 92%
    // of the screen by construction. Its own height is now the containing block's real
    // height (inset:0, not vh — see the CSS comment on #sheet), so the same 8% sliver
    // has to be an explicit offset instead.
    // Content longer than the screen, so the fullest detent is the cap.
    heights['.sheet-body'] = 2000;
    const sheet = new BottomSheet({ element: container });
    sheet.open('full');

    expect(sheet.visibleHeight()).toBeCloseTo(700 * 0.92, 0);
  });

  it('opens no further than its content: past it a drag only covered more map', () => {
    heights['.sheet-peek'] = 80;
    heights['.sheet-body'] = 200;
    const sheet = new BottomSheet({ element: container });

    sheet.open('content');
    const content = sheet.visibleHeight();
    sheet.open('full');
    expect(sheet.visibleHeight()).toBe(content);
    // Grip, peek row and the view itself, and nothing more.
    expect(sheet.visibleHeight()).toBeLessThanOrEqual(20 + 80 + 200);
  });

  it('does not depend on window.innerHeight at all', () => {
    // The bug this whole file exists to catch: on a real device, `vh` and
    // `position: fixed; inset: 0` measured *different* viewport references — a ~59pt
    // gap on an iPhone with a Dynamic Island. window.innerHeight is exactly the kind of
    // number that could disagree with this element's own offsetHeight the same way, so
    // nothing here may read it.
    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      get(): number {
        throw new Error('offsets() must not read window.innerHeight');
      },
    });

    try {
      const sheet = new BottomSheet({ element: container });
      heights['.sheet-peek'] = 100;
      sheet.open('peek');
      sheet.open('content');
      sheet.open('full');
      expect(sheet.visibleHeight()).toBeGreaterThan(0);
    } finally {
      if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
    }
  });
});
