// The app's one non-map surface.
//
// There used to be five, each absolutely positioned into a screen corner and sized to its
// content: the search field, a status stack, a four-button HUD, the route-planning panel
// and a detail sheet. None of them knew about the others, none could be moved or
// collapsed, and together they cost 34% of a 375x812 screen while planning a route — with
// an empty route and no elevation profile drawn. The planning panel covered the HUD
// outright, so Locate was unreachable at exactly the moment someone wants to route from
// where they are standing.
//
// One sheet instead, dragged rather than toggled. Its resting state ("peek") carries the
// controls you reach for first, which also moves them from the top of the screen into
// thumb reach. Dragging down always gives the map back — the gesture people already try.
//
// Detents solve a problem — limited *vertical* space — that a wide, mouse-driven desktop
// window doesn't have (plans/desktop-ux-review.md). Above `prefersDockedSheet()`'s
// breakpoint the same element docks as a left-hand panel instead: full height, fixed
// width (style.css), always open, no drag. That's a rendering change only — `current`
// still tracks peek/content/full so SheetViews' "is a view open" checks keep working.

import { prefersDockedSheet } from './pointer';

export type Detent = 'peek' | 'content' | 'full';

/** Ordered shallowest-first, i.e. by how much of the screen the sheet takes. */
export const DETENTS: readonly Detent[] = ['peek', 'content', 'full'] as const;

/**
 * How much of the screen's height the sheet may take at its fullest detent — leaves a
 * sliver of map visible even at "full", rather than covering the screen edge to edge.
 *
 * Applied as an offset in `offsets()`, against `this.element.offsetHeight` — not baked
 * into the element's own CSS height. The element's height used to be `92vh` for exactly
 * this reason, but `vh` and `#app`'s `position: fixed; inset: 0` measured different
 * viewport references on a real device with a Dynamic Island (see the comment on #sheet
 * in style.css), so #sheet ended up taller than its own containing block. `inset: 0`
 * removes the ambiguity — offsetHeight then just *is* the containing block's real
 * height, whatever that happens to be on a given device.
 */
const FULL_FRACTION = 0.92;

/**
 * Bounds on the middle detent, as fractions of the viewport.
 *
 * It is sized to its content rather than fixed at half the screen. A fixed half was worse
 * than the panels it replaced for the common case — a summit's name, height and
 * coordinates need about a fifth of a phone screen, and taking half of it to show them is
 * the same mistake the old layout made, just in a nicer wrapper. The cap stops a long
 * list from opening as a near-fullscreen wall.
 *
 * The floor is only there so a near-empty view still opens far enough above the peek row
 * to read as opened. It was 24%, which held a one-line view — "No saved places yet" — a
 * hand's width above its content, as blank sheet.
 */
const CONTENT_MIN_FRACTION = 0.15;
const CONTENT_MAX_FRACTION = 0.62;

/**
 * The cap in landscape, where the sheet is a side panel (see the media query in
 * style.css) and so costs the map width rather than height. It can take more of the
 * screen's height there precisely because it is no longer taking all of its width.
 */
const CONTENT_MAX_FRACTION_LANDSCAPE = 0.88;

function contentMaxFraction(): number {
  return globalThis.matchMedia?.('(max-height: 26rem) and (orientation: landscape)').matches
    ? CONTENT_MAX_FRACTION_LANDSCAPE
    : CONTENT_MAX_FRACTION;
}

/**
 * How far ahead of itself a flick is projected before snapping.
 *
 * Snapping to the nearest detent alone ignores intent: a fast flick that has only
 * travelled 40px is unmistakably a request to close, and stopping it where the finger
 * happened to lift feels like the sheet fought back.
 */
export const FLICK_PROJECTION_MS = 120;

/** Movement under this is a tap that wandered, not a drag. */
const DRAG_SLOP_PX = 4;

/**
 * The same, for a press that began on something tappable — a button, a list row, a
 * switch. More room, because a drag that passes it takes the press away from the control
 * (the sheet claims the pointer), and a tap a finger rolled a few pixels must still land.
 * Near what iOS allows a touch before it turns a tap in a list into a scroll.
 */
const CONTROL_DRAG_SLOP_PX = 10;

/** Pressed things that are tapped, and so may still start a drag once it is clear. */
const TAPPABLE = 'button, a, label, summary, [role="button"]';

/** How far a press that began on `target` may move and still be a tap. */
function slopFrom(target: EventTarget | null): number {
  return target instanceof Element && target.closest(TAPPABLE) ? CONTROL_DRAG_SLOP_PX : DRAG_SLOP_PX;
}

/** Things a finger works inside — typing, choosing — where a drag must never take over. */
const FIELDS = 'input:not([type="checkbox"]):not([type="radio"]), select, textarea, [contenteditable]';

/**
 * Which detent a drag should settle on.
 *
 * Pure, and separated out because it is the only part of dragging with a right answer
 * worth pinning down — the rest is bookkeeping over pointer events.
 *
 * @param offsetPx how far the sheet is currently translated down from fully open.
 * @param velocityPxPerMs signed; positive is downward, i.e. towards closing.
 */
export function snapDetent(
  offsetPx: number,
  velocityPxPerMs: number,
  offsets: Record<Detent, number>,
): Detent {
  const projected = offsetPx + velocityPxPerMs * FLICK_PROJECTION_MS;

  let best: Detent = 'peek';
  let bestDistance = Infinity;
  for (const detent of DETENTS) {
    const distance = Math.abs(offsets[detent] - projected);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = detent;
    }
  }
  return best;
}

export interface BottomSheetOptions {
  element: HTMLElement;
  /**
   * Fired after every settle *and* every re-measure, not only when the detent changes.
   *
   * Things outside the sheet have to move with it — the map attribution, which is legally
   * required and must never end up underneath it, and toasts. Those need the new geometry
   * on a viewport resize too, where the detent has not changed but its height has.
   */
  onLayout?(detent: Detent): void;
}

export class BottomSheet {
  /** Always visible. Holds the controls that must never be more than a glance away. */
  readonly peek: HTMLElement;
  /** Whatever the sheet is currently showing. Callers render into this. */
  readonly body: HTMLElement;

  /**
   * The scrolling box around {@link body}.
   *
   * Separate, because the middle detent is sized from how tall the content actually is —
   * and a `flex: 1` element reports its own stretched box, not its content, so measuring
   * the scroller would peg every view to the cap.
   */
  private readonly scroller: HTMLElement;

  /**
   * Empty space after {@link body}, as tall as the part of the sheet below the screen.
   *
   * The sheet is always full height and is moved down by its detent's offset, so the
   * bottom `offset` pixels of the scroller are off-screen. Without this, a view no taller
   * than the whole sheet never scrolls, yet its last rows sit below the screen edge —
   * the Layers list at the middle detent on a phone. With it, the scroll range is exactly
   * the hidden part. A spacer rather than the scroller shrinking to fit: a drag up then
   * uncovers the rest of the view, not a blank strip, and a snap down doesn't clip the
   * list before the sheet has moved.
   */
  private readonly spacer: HTMLElement;

  private readonly element: HTMLElement;
  private readonly onLayout?: (detent: Detent) => void;
  private current: Detent = 'peek';
  /**
   * The offset last actually written to the transform, or null before the first call.
   *
   * Distinct from `current`: two calls to `applyDetent('peek', …)` in a row can compute
   * the *same* offset — a ResizeObserver firing for an unrelated mutation while the sheet
   * hasn't otherwise moved — and that case has to be a no-op. See the guard in
   * `applyDetent` for why.
   */
  private appliedOffset: number | null = null;

  /**
   * A finger in the scrolling body, until it has moved enough to say whose it is: `sheet`
   * when it moves down with the body already at its top, `scroll` otherwise. Null outside
   * the body, where the sheet's own `touch-action: none` leaves every drag to the sheet.
   */
  private touch: { startY: number; slop: number; owner: 'undecided' | 'sheet' | 'scroll' } | null = null;

  private dragging = false;
  /** Something the sheet is measured from changed under a finger; see `remeasure`. */
  private remeasureDue = false;
  private pointerId: number | null = null;
  private startY = 0;
  private startOffset = 0;
  private lastY = 0;
  private lastTime = 0;
  private velocity = 0;
  private passedSlop = false;
  /** This drag's slop: {@link DRAG_SLOP_PX}, or more from a control. */
  private slop = DRAG_SLOP_PX;

  constructor(options: BottomSheetOptions) {
    this.element = options.element;
    this.onLayout = options.onLayout;

    this.element.classList.add('sheet');
    this.element.innerHTML = `
      <div class="sheet-grip" aria-hidden="true"></div>
      <div class="sheet-peek"></div>
      <div class="sheet-scroll">
        <div class="sheet-body" id="sheet-body" role="region" tabindex="-1"></div>
        <div class="sheet-spacer" aria-hidden="true"></div>
      </div>
    `;
    this.peek = this.element.querySelector<HTMLElement>('.sheet-peek')!;
    this.scroller = this.element.querySelector<HTMLElement>('.sheet-scroll')!;
    this.body = this.element.querySelector<HTMLElement>('.sheet-body')!;
    this.spacer = this.element.querySelector<HTMLElement>('.sheet-spacer')!;

    // Both rows are content-driven. The peek row changes when the planner adds a chip;
    // the body changes on every render, and the middle detent is sized from it — so a
    // route that grows an elevation profile has to be able to grow the sheet with it.
    // Eased, not jumped: a view whose content arrives after it opens (the routes list,
    // the regions catalogue) used to open at one height and snap to another a moment
    // later.
    const contentChanged = new ResizeObserver(() => this.remeasure(true));
    contentChanged.observe(this.peek);
    contentChanged.observe(this.body);

    // And the sheet's own box, which is the screen's height. Every offset is measured
    // against it, and the window's `resize` event does not cover every way it changes: an
    // installed iOS web app starts with the page 62pt short (the top safe area) and grows
    // to full height a moment later with no resize event at all, measured on an iPhone 17
    // Pro simulator. The sheet kept the short height's offsets and sat 62pt too high —
    // a band of empty sheet under the peek row until something else made it re-measure.
    const boxChanged = new ResizeObserver(() => this.remeasure(false));
    boxChanged.observe(this.element);
    window.addEventListener('resize', () => this.remeasure(false));

    this.element.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    this.element.addEventListener('pointermove', (event) => this.onPointerMove(event));
    this.element.addEventListener('pointerup', (event) => this.onPointerUp(event));
    this.element.addEventListener('pointercancel', (event) => this.onPointerUp(event));
    // Not passive: the move that decides a drag in a list is the sheet's has to be able to
    // stop the browser scrolling it (see onTouchMove).
    this.element.addEventListener('touchstart', (event) => this.onTouchStart(event), { passive: true });
    this.element.addEventListener('touchmove', (event) => this.onTouchMove(event), { passive: false });

    this.applyDetent('peek', false, false);
  }

  detent(): Detent {
    return this.current;
  }

  /**
   * Put the sheet back where its detent says, after something it is measured from changed.
   * Not mid-drag: the finger has the sheet, and moving it from under the finger because a
   * view finished loading is the sheet fighting back.
   */
  private remeasure(animate: boolean): void {
    if (this.dragging) {
      this.remeasureDue = true;
      return;
    }
    this.applyDetent(this.current, animate);
  }

  /**
   * How much of the screen the sheet currently covers, in px.
   *
   * Derived from the detent rather than measured off the element: during the snap
   * animation the element's rect reports where it is *now*, and callers positioning
   * things above the sheet need where it is *going*, so they can transition with it
   * rather than a beat behind.
   */
  visibleHeight(): number {
    // A docked panel takes the left edge, full height — nothing sits at the *bottom* of
    // the screen any more, so the things this exists to lift clear of the sheet (the
    // rail, toasts, the attribution) should read it as fully collapsed rather than
    // measuring an offset from a bottom-sheet geometry the panel no longer uses.
    if (prefersDockedSheet()) return 0;
    return Math.max(0, this.element.offsetHeight - this.offsets()[this.current]);
  }

  /** Move to a detent, animated. Safe to call with the current one. */
  open(detent: Detent): void {
    this.applyDetent(detent, true);
  }

  /** Scroll the sheet's contents back to the top — a new view starts at its beginning. */
  scrollToTop(): void {
    this.scroller.scrollTop = 0;
  }

  /** Back to resting. There is no "closed": the peek row is the app's main controls. */
  collapse(): void {
    this.open('peek');
  }

  /** Offset, in px from fully open, for each detent at the current viewport size. */
  private offsets(): Record<Detent, number> {
    // The one number everything else is measured against. Deliberately not
    // `window.innerHeight`: on the same real device that exposed the `vh` bug above,
    // there is no guarantee that number agrees with this element's own containing block
    // either — offsetHeight is what the box *actually is*, on this device, right now.
    const height = this.element.offsetHeight;
    const chrome = this.peek.offsetHeight + this.gripHeight();
    const peek = Math.max(0, height - chrome);

    const wanted = chrome + this.body.offsetHeight;
    const content = Math.max(
      0,
      height -
        Math.min(
          Math.max(wanted, height * CONTENT_MIN_FRACTION),
          height * contentMaxFraction(),
        ),
    );

    const contentOffset = Math.min(content, peek);
    return {
      peek,
      // Never below the resting position: a view whose content is shorter than the peek
      // row would otherwise open by moving the sheet *down*.
      content: contentOffset,
      // No further up than the content reaches: past it a drag only laid empty sheet over
      // the map (2026-12-01). A view too long for the middle detent still opens to 92%.
      full: Math.min(contentOffset, Math.max((1 - FULL_FRACTION) * height, height - wanted)),
    };
  }

  private gripHeight(): number {
    return this.element.querySelector<HTMLElement>('.sheet-grip')?.offsetHeight ?? 0;
  }

  /**
   * @param notify false only during construction — the callback typically closes over the
   *   sheet itself, which does not exist yet at that point.
   */
  private applyDetent(detent: Detent, animate: boolean, notify = true): void {
    this.current = detent;
    // Docked mode has no detents to speak of (see the module comment and
    // plans/desktop-ux-review.md §3) — the panel is always fully open, full height,
    // ordinarily scrollable. `current` still tracks the logical peek/content/full value
    // for callers that use it as an "is a view open" signal (sheet-views.ts), and the at-*
    // classes below still follow it, so a docked "peek" still hides the empty body — only
    // the *transform* collapses to "always shown".
    //
    // The class first: the peek row clears the home indicator only at peek (style.css,
    // #sheet.at-peek .sheet-peek), so its height — which offsets() measures — depends on
    // it. Measured before the switch, a sheet closing to peek stopped 34 pt short.
    for (const candidate of DETENTS) {
      this.element.classList.toggle(`at-${candidate}`, candidate === detent);
    }
    const offset = prefersDockedSheet() ? 0 : this.offsets()[detent];

    // A recompute that lands on the offset already declared must not touch the
    // transform or the animation class, even when the values are identical. Toggling
    // `sheet-animating` off *while a transition toward that same offset is still in
    // flight* freezes the sheet wherever it happens to be that frame rather than letting
    // it finish — CSS commits the current interpolated value as the resting one the
    // moment `transition` stops applying. That is exactly what an unrelated
    // ResizeObserver firing (for a sibling content mutation, landing on the same detent)
    // did here: it turned "sheet.open('peek') animating in on load" into "sheet stuck
    // part-way open," visible as dead space below the peek row — timing-dependent, so it
    // reproduced on a real device and not on a fast dev machine.
    if (this.appliedOffset === null || Math.round(offset) !== Math.round(this.appliedOffset)) {
      this.appliedOffset = offset;
      this.element.classList.toggle('sheet-animating', animate);
      this.element.style.transform = `translateY(${offset}px)`;
      this.spacer.style.height = `${offset}px`;
    }

    // Only scrollable once there is somewhere to scroll: at peek, a scrollable body
    // swallows the drag that is trying to open the sheet.
    this.scroller.style.overflowY = detent === 'peek' ? 'hidden' : 'auto';

    if (notify) this.onLayout?.(detent);
  }

  /**
   * Whether a press here should drag the sheet.
   *
   * Not on a field — a search box that pans the sheet instead of taking focus is worse
   * than no drag at all. Buttons and list rows, though, yes, once the finger has plainly
   * moved ({@link CONTROL_DRAG_SLOP_PX}): a view is mostly rows, and refusing every drag
   * that began on one left a long list nowhere to pull the sheet down from. Not inside a
   * body that is scrolled, either: there, the scroll is what the finger is asking for.
   */
  private canDragFrom(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (target.closest(FIELDS)) return false;
    // Something that reads a finger's drag itself, such as the profile chart.
    if (target.closest('[data-claims-drag]')) return false;
    if (this.scroller.contains(target) && this.scroller.scrollTop > 0) return false;
    return true;
  }

  private onTouchStart(event: TouchEvent): void {
    this.touch =
      event.touches.length === 1 && event.target instanceof Node && this.scroller.contains(event.target)
        ? { startY: event.touches[0].clientY, slop: slopFrom(event.target), owner: 'undecided' }
        : null;
  }

  /**
   * A drag down on a list that is already at its top moves the sheet, as it would anywhere
   * else on it. The browser owns a drag inside the scrolling body: it scrolls it, and the
   * moment it starts — to scroll, or to find there is nothing above to scroll to — it
   * cancels the pointer, and the sheet's drag with it. So the list's top was a dead end:
   * pulling down there did nothing at all, and the only way to close a long view was the
   * grip or the peek row.
   *
   * Decided once, when the finger has moved past the slop, and not before: iOS drops the
   * click of a touch that had any move cancelled, so claiming the first pixel lost every
   * tap that rolled down a little (2026-12-24). Down from the top, the move is kept from the browser
   * and the drag is the sheet's; anything else — up, or down a list scrolled part-way —
   * is the list's, and the sheet lets go of it.
   */
  private onTouchMove(event: TouchEvent): void {
    const touch = this.touch;
    if (!touch || event.touches.length !== 1) return;
    if (touch.owner === 'undecided') {
      const dy = event.touches[0].clientY - touch.startY;
      if (Math.abs(dy) < touch.slop) return;
      touch.owner = dy > 0 && this.scroller.scrollTop <= 0 ? 'sheet' : 'scroll';
      // onPointerMove waits for this answer, so the sheet has not moved yet to put back.
      if (touch.owner === 'scroll') this.dragging = false;
    }
    if (touch.owner === 'sheet' && event.cancelable) event.preventDefault();
  }

  private onPointerDown(event: PointerEvent): void {
    // A docked panel isn't dragged — it's always fully open (see applyDetent).
    if (prefersDockedSheet()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!this.canDragFrom(event.target)) return;

    this.dragging = true;
    this.remeasureDue = false;
    this.passedSlop = false;
    this.slop = slopFrom(event.target);
    this.pointerId = event.pointerId;
    this.startY = this.lastY = event.clientY;
    this.startOffset = this.offsets()[this.current];
    this.lastTime = event.timeStamp;
    this.velocity = 0;
    this.element.classList.remove('sheet-animating');
  }

  private onPointerMove(event: PointerEvent): void {
    if (!this.dragging || event.pointerId !== this.pointerId) return;
    // A finger in the body: whose drag it is comes with the touchmove that follows this
    // pointermove (onTouchMove). Moving first would shift the sheet under a list scroll.
    if (event.pointerType === 'touch' && this.touch?.owner === 'undecided') return;

    const delta = event.clientY - this.startY;
    if (!this.passedSlop) {
      if (Math.abs(delta) < this.slop) return;
      this.passedSlop = true;
      // Claimed only once this is definitely a drag, so a tap on the sheet still reaches
      // whatever it landed on.
      this.element.setPointerCapture(event.pointerId);
    }

    const elapsed = Math.max(1, event.timeStamp - this.lastTime);
    this.velocity = (event.clientY - this.lastY) / elapsed;
    this.lastY = event.clientY;
    this.lastTime = event.timeStamp;

    const offsets = this.offsets();
    const clamped = Math.min(offsets.peek, Math.max(offsets.full, this.startOffset + delta));
    this.element.style.transform = `translateY(${clamped}px)`;
    // Recorded, as applyDetent records its own: a drag that ends back on the detent it
    // started from has to be put back there, and with the detent's offset still on record
    // as written, applyDetent took the snap for no change and left the sheet where the
    // finger let go of it.
    this.appliedOffset = clamped;
  }

  private onPointerUp(event: PointerEvent): void {
    if (!this.dragging || event.pointerId !== this.pointerId) return;
    this.dragging = false;
    this.pointerId = null;

    if (this.element.hasPointerCapture?.(event.pointerId)) {
      this.element.releasePointerCapture(event.pointerId);
    }

    if (!this.passedSlop) {
      // Never moved: a tap, and nothing to do. Doing nothing matters. Applying the detent
      // again reports a layout, which rebuilds the chip row (main.ts), and iOS drops the
      // click of a tap whose page changes between the finger lifting and the click: every
      // button in the sheet's body was dead on an iPhone (2026-12-24). Only a measurement
      // put off while the finger was down is still owed.
      if (this.remeasureDue) this.applyDetent(this.current, false);
      this.remeasureDue = false;
      return;
    }
    this.remeasureDue = false;

    const offsets = this.offsets();
    const offset = Math.min(
      offsets.peek,
      Math.max(offsets.full, this.startOffset + (event.clientY - this.startY)),
    );
    this.applyDetent(snapDetent(offset, this.velocity, offsets), true);
  }
}
