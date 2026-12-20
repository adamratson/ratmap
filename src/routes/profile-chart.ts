import type { ElevationProfile } from './profile';
import { formatDistance, type LngLat } from './geo';
import { formatHeight, heightStyle } from '../app/units';

// The elevation profile as an inline SVG.
//
// SVG rather than canvas: it scales with the panel, works with the app's CSS, and needs no
// device-pixel-ratio handling to stay sharp on a phone. The whole chart is a handful of
// path elements, so there is nothing here a canvas would do faster.

export interface ChartOptions {
  width?: number;
  height?: number;
  /**
   * Distance along the route to mark as "here", metres. Draws nothing when null/undefined,
   * outside the route, or landing inside a DEM coverage gap — a dot on invented ground
   * would be exactly the kind of confident wrong answer this chart otherwise avoids.
   */
  currentDistanceM?: number | null;
  /** Faint lines across the chart at these heights, metres: see {@link renderProfileFigure}. */
  gridlinesM?: readonly number[];
  /**
   * Lets a pointer read the chart: hover with a mouse, or drag a finger along it, for the
   * distance and height at that point. {@link renderProfileFigure} only.
   */
  scrub?: ProfileScrub;
}

/** Top and bottom margin inside the chart, in viewBox units, so the line never touches an edge. */
const INSET = 4;

/** Where a height falls down the chart, 0 at the top to 1 at the bottom. */
function verticalPosition(ele: number, low: number, high: number, height: number): number {
  const range = Math.max(1, high - low);
  return (height - ((ele - low) / range) * (height - 2 * INSET) - INSET) / height;
}

/**
 * Render the profile, or null when there is nothing worth drawing.
 *
 * Gaps in DEM coverage break the filled area into separate spans rather than being
 * interpolated across. A profile drawn straight through a hole reads as a gentle slope
 * over ground we have no data for, which is precisely the kind of confident wrong answer
 * this app is built to avoid.
 */
export function renderProfileChart(
  profile: ElevationProfile,
  options: ChartOptions = {},
): SVGSVGElement | null {
  const width = options.width ?? 320;
  const height = options.height ?? 90;
  const points = profile.points.filter((point) => point.ele !== null);
  if (points.length < 2 || profile.minEle === null || profile.maxEle === null) return null;

  const totalM = profile.points[profile.points.length - 1]?.distanceM ?? 0;
  if (totalM <= 0) return null;

  // verticalPosition floors the range at 1: a flat route would otherwise divide by zero
  // and collapse to a line at the top.
  const low = profile.minEle;
  const high = profile.maxEle;

  const x = (distanceM: number): number => (distanceM / totalM) * width;
  const y = (ele: number): number => verticalPosition(ele, low, high, height) * height;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'profile-chart');
  svg.setAttribute('role', 'img');
  svg.setAttribute(
    'aria-label',
    `Elevation profile: ${formatHeight(low)} to ${formatHeight(high)} over ${formatDistance(totalM)}`,
  );

  const areas: SVGPathElement[] = [];
  const lines: SVGPathElement[] = [];
  for (const span of contiguousSpans(profile)) {
    const line: string[] = [];
    const area: string[] = [];

    span.forEach((point, index) => {
      const px = x(point.distanceM).toFixed(2);
      const py = y(point.ele!).toFixed(2);
      line.push(`${index === 0 ? 'M' : 'L'}${px},${py}`);
      area.push(`${index === 0 ? 'M' : 'L'}${px},${py}`);
    });

    const first = x(span[0].distanceM).toFixed(2);
    const last = x(span[span.length - 1].distanceM).toFixed(2);
    area.push(`L${last},${height}`, `L${first},${height}`, 'Z');

    areas.push(path(area.join(' '), 'profile-area'));
    lines.push(path(line.join(' '), 'profile-line'));
  }

  // Fill, then the gridlines over it so they read under the profile as well as above,
  // then the line over both.
  svg.append(...areas);
  for (const metres of options.gridlinesM ?? []) {
    const rule = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    const at = y(metres).toFixed(2);
    rule.setAttribute('x1', '0');
    rule.setAttribute('x2', String(width));
    rule.setAttribute('y1', at);
    rule.setAttribute('y2', at);
    rule.setAttribute('class', 'profile-gridline');
    svg.append(rule);
  }

  svg.append(...lines);

  if (options.currentDistanceM != null) {
    const ele = elevationAt(profile, options.currentDistanceM);
    if (ele !== null) {
      const marker = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      marker.setAttribute('cx', x(options.currentDistanceM).toFixed(2));
      marker.setAttribute('cy', y(ele).toFixed(2));
      marker.setAttribute('r', '4');
      marker.setAttribute('class', 'profile-position');
      svg.append(marker);
    }
  }

  return svg;
}

/** Steps an axis may count in, in metres or feet: round numbers someone can read off. */
const STEPS = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];

/** The most labels the axis carries: it is 5.5rem tall, and more would crowd the type. */
const MAX_TICKS = 4;

/**
 * Heights to label up the side of the chart, metres: round figures in the units set in
 * Settings — 800, 1000, 1200 m, or 2500, 3000, 3500 ft — inside the route's own range.
 *
 * The chart is not stretched out to the round figures: a profile fills its height, which
 * is what makes a climb visible, and padding a 40 m rise out to 0–100 would flatten it.
 * When the range is too small to hold two round figures, its own bottom and top are
 * labelled instead.
 */
export function heightTicks(lowM: number, highM: number): number[] {
  const { factor } = heightStyle();
  const low = lowM * factor;
  const high = highM * factor;
  for (const step of STEPS) {
    const first = Math.ceil(low / step) * step;
    const count = Math.floor((high - first) / step) + 1;
    if (count >= 2 && count <= MAX_TICKS) {
      return Array.from({ length: count }, (_, i) => (first + i * step) / factor);
    }
  }
  return Math.round(low) === Math.round(high) ? [lowM] : [lowM, highM];
}

/**
 * The profile with a height axis: labels up the left, faint lines across at the same
 * heights. For the planner and the follow screen; the route strip's sparkline has no
 * room for one and keeps the bare chart.
 *
 * The labels are HTML beside the SVG, not SVG text: the chart is drawn with
 * preserveAspectRatio="none" to fill any width, which would stretch text with it.
 */
export function renderProfileFigure(profile: ElevationProfile, options: ChartOptions = {}): HTMLElement | null {
  const height = options.height ?? 90;
  if (profile.minEle === null || profile.maxEle === null) return null;
  const ticks = heightTicks(profile.minEle, profile.maxEle);
  const svg = renderProfileChart(profile, { ...options, height, gridlinesM: ticks });
  if (!svg) return null;

  const figure = document.createElement('div');
  figure.className = 'profile-figure';
  const axis = document.createElement('div');
  axis.className = 'profile-axis';
  // Read out by the chart's own label, which gives the range: these would only repeat it.
  axis.setAttribute('aria-hidden', 'true');
  for (const metres of ticks) {
    const label = document.createElement('span');
    label.className = 'profile-tick';
    label.textContent = formatHeight(metres);
    label.style.top = `${(verticalPosition(metres, profile.minEle, profile.maxEle, height) * 100).toFixed(2)}%`;
    axis.append(label);
  }
  const plot = document.createElement('div');
  plot.className = 'profile-plot';
  plot.append(svg);
  if (options.scrub) {
    // A finger on the chart is reading it, not dragging the sheet (sheet.ts canDragFrom).
    plot.dataset.claimsDrag = '';
    options.scrub.attach(plot, profile, height);
  }
  figure.append(axis, plot);
  return figure;
}

/** What the chart says at one distance along the route. */
export interface ProfileReading {
  /** From the start, metres. */
  distanceM: number;
  /** Null inside a DEM coverage gap: the chart has no height there, so neither does this. */
  ele: number | null;
  /** Where on the route that is, so the map can show it too. */
  coord: LngLat;
}

/**
 * The reading at a distance along the route, clamped to its ends; null for an empty
 * profile. Height and position are interpolated between the two samples either side,
 * 25 m apart (profile.ts SAMPLE_SPACING_M), which is as finely as the DEM knows anyway.
 */
export function profileReadingAt(profile: ElevationProfile, distanceM: number): ProfileReading | null {
  const points = profile.points;
  if (points.length === 0) return null;
  const first = points[0];
  if (distanceM <= first.distanceM) {
    return { distanceM: first.distanceM, ele: first.ele, coord: first.coord };
  }
  for (let i = 1; i < points.length; i++) {
    const b = points[i];
    if (b.distanceM < distanceM) continue;
    const a = points[i - 1];
    const t = b.distanceM === a.distanceM ? 0 : (distanceM - a.distanceM) / (b.distanceM - a.distanceM);
    return {
      distanceM,
      ele: a.ele === null || b.ele === null ? null : a.ele + t * (b.ele - a.ele),
      coord: [a.coord[0] + t * (b.coord[0] - a.coord[0]), a.coord[1] + t * (b.coord[1] - a.coord[1])],
    };
  }
  const last = points[points.length - 1];
  return { distanceM: last.distanceM, ele: last.ele, coord: last.coord };
}

/** The readout's words: "2.4 km · 845 m". */
export function formatReading(reading: ProfileReading): string {
  const height = reading.ele === null ? 'no height data' : formatHeight(reading.ele);
  return `${formatDistance(reading.distanceM)} · ${height}`;
}

interface ScrubPlot {
  element: HTMLElement;
  profile: ElevationProfile;
  totalM: number;
  height: number;
  cursor: HTMLElement;
  dot: HTMLElement;
  readout: HTMLElement;
}

/**
 * Reading the profile with a pointer: a line down the chart where it is, the distance and
 * height there, and — through the listener — the same point on the map.
 *
 * A mouse reads it on hover. A finger reads it while it is down and dragging, and lets go
 * of it on lift: a reading that stayed up would need a way to put it away, and the map dot
 * would outlive the gesture that asked for it.
 *
 * One of these outlives the charts it reads. The follow screen redraws on every GPS fix,
 * once a second or so, and a scrub tied to one drawing would drop out from under the
 * finger each time; so the reading is kept here and put back on each new drawing, and a
 * finger's moves are followed on the document rather than on a chart that may be gone.
 */
export class ProfileScrub {
  private plot: ScrubPlot | null = null;
  private distanceM: number | null = null;
  private fingerId: number | null = null;
  private readonly onReading: (reading: ProfileReading | null) => void;

  constructor(onReading: (reading: ProfileReading | null) => void = () => {}) {
    this.onReading = onReading;
  }

  /** Take over a newly drawn chart, carrying a reading in progress over onto it. */
  attach(element: HTMLElement, profile: ElevationProfile, height: number): void {
    const totalM = profile.points[profile.points.length - 1]?.distanceM ?? 0;
    const cursor = part('profile-cursor');
    const dot = part('profile-cursor-dot');
    const readout = part('profile-readout');
    readout.setAttribute('role', 'status');
    element.append(cursor, dot, readout);
    this.plot = { element, profile, totalM, height, cursor, dot, readout };

    element.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'mouse') this.readAt(event.clientX);
    });
    element.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'mouse') this.clear();
    });
    element.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' || this.fingerId !== null) return;
      this.fingerId = event.pointerId;
      document.addEventListener('pointermove', this.onFingerMove);
      document.addEventListener('pointerup', this.onFingerUp);
      document.addEventListener('pointercancel', this.onFingerUp);
      this.readAt(event.clientX);
    });

    if (this.distanceM !== null) this.show(this.distanceM);
  }

  /** Put the reading away, here and on the map. */
  clear(): void {
    this.distanceM = null;
    this.stopFollowingFinger();
    if (this.plot) {
      for (const node of [this.plot.cursor, this.plot.dot, this.plot.readout]) node.hidden = true;
    }
    this.onReading(null);
  }

  private readonly onFingerMove = (event: PointerEvent): void => {
    if (event.pointerId === this.fingerId) this.readAt(event.clientX);
  };

  private readonly onFingerUp = (event: PointerEvent): void => {
    if (event.pointerId === this.fingerId) this.clear();
  };

  private stopFollowingFinger(): void {
    this.fingerId = null;
    document.removeEventListener('pointermove', this.onFingerMove);
    document.removeEventListener('pointerup', this.onFingerUp);
    document.removeEventListener('pointercancel', this.onFingerUp);
  }

  private readAt(clientX: number): void {
    const plot = this.plot;
    if (!plot?.element.isConnected || plot.totalM <= 0) return;
    const box = plot.element.getBoundingClientRect();
    if (box.width <= 0) return;
    const fraction = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
    this.show(fraction * plot.totalM);
  }

  private show(distanceM: number): void {
    const plot = this.plot;
    if (!plot || plot.totalM <= 0) return;
    // Clamped: a route edited shorter under a reading in progress keeps it on the route.
    const reading = profileReadingAt(plot.profile, Math.min(distanceM, plot.totalM));
    if (!reading) return;
    this.distanceM = reading.distanceM;

    const left = `${((reading.distanceM / plot.totalM) * 100).toFixed(2)}%`;
    plot.cursor.style.left = left;
    plot.cursor.hidden = false;

    const { minEle, maxEle } = plot.profile;
    if (reading.ele === null || minEle === null || maxEle === null) {
      plot.dot.hidden = true;
    } else {
      plot.dot.style.left = left;
      plot.dot.style.top = `${(verticalPosition(reading.ele, minEle, maxEle, plot.height) * 100).toFixed(2)}%`;
      plot.dot.hidden = false;
    }

    plot.readout.textContent = formatReading(reading);
    plot.readout.hidden = false;
    // Centred on the cursor, but kept inside the chart's width at either end.
    const width = plot.element.clientWidth;
    const wide = plot.readout.offsetWidth;
    const centre = (reading.distanceM / plot.totalM) * width;
    plot.readout.style.left = `${Math.max(0, Math.min(width - wide, centre - wide / 2))}px`;

    this.onReading(reading);
  }
}

function part(className: string): HTMLElement {
  const node = document.createElement('div');
  node.className = className;
  node.hidden = true;
  node.setAttribute('aria-hidden', 'true');
  return node;
}

/**
 * Elevation at an arbitrary distance along the route, interpolated between the two
 * bracketing samples. Null outside the route or when either bracketing sample has no DEM
 * value — see the note on {@link ChartOptions.currentDistanceM}.
 */
function elevationAt(profile: ElevationProfile, distanceM: number): number | null {
  const points = profile.points;
  if (points.length === 0) return null;
  if (distanceM < points[0].distanceM || distanceM > points[points.length - 1].distanceM) {
    return null;
  }
  return profileReadingAt(profile, distanceM)?.ele ?? null;
}

function path(d: string, className: string): SVGPathElement {
  const element = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  element.setAttribute('d', d);
  element.setAttribute('class', className);
  return element;
}

/** Runs of consecutive samples that have elevation data. */
function contiguousSpans(profile: ElevationProfile): ElevationProfile['points'][] {
  const spans: ElevationProfile['points'][] = [];
  let current: ElevationProfile['points'] = [];

  for (const point of profile.points) {
    if (point.ele === null) {
      if (current.length > 1) spans.push(current);
      current = [];
      continue;
    }
    current.push(point);
  }
  if (current.length > 1) spans.push(current);

  return spans;
}
