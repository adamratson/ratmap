import type { ElevationProfile } from './profile';
import { formatDistance } from './geo';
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
  figure.append(axis, svg);
  return figure;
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

  for (let i = 1; i < points.length; i++) {
    if (points[i].distanceM < distanceM) continue;
    const a = points[i - 1];
    const b = points[i];
    if (a.ele === null || b.ele === null) return null;
    if (b.distanceM === a.distanceM) return a.ele;
    const t = (distanceM - a.distanceM) / (b.distanceM - a.distanceM);
    return a.ele + t * (b.ele - a.ele);
  }

  return points[points.length - 1].ele;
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
