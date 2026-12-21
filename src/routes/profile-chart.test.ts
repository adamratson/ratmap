// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  heightTicks,
  ProfileScrub,
  profileReadingAt,
  renderProfileChart,
  renderProfileFigure,
} from './profile-chart';
import { setDistanceUnits } from '../app/units';
import { buildProfile } from './profile';
import type { LngLat } from './geo';

/** Four points, 1 km apart, for readable distances. */
const line: LngLat[] = [
  [0, 0],
  [0.009, 0],
  [0.018, 0],
  [0.027, 0],
];

describe('renderProfileChart current-position marker', () => {
  it('draws nothing without a currentDistanceM', () => {
    const profile = buildProfile(line, [100, 110, 120, 130]);
    const svg = renderProfileChart(profile)!;
    expect(svg.querySelector('.profile-position')).toBeNull();
  });

  it('places the marker at the interpolated elevation for a mid-leg distance', () => {
    const profile = buildProfile(line, [100, 110, 120, 130]);
    const halfway = profile.points[2].distanceM / 2; // between points[1] and points[2]
    const svg = renderProfileChart(profile, { currentDistanceM: halfway })!;
    const marker = svg.querySelector('.profile-position')!;
    expect(marker).not.toBeNull();

    // x should land between the x of points[1] and points[2].
    const width = 320;
    const totalM = profile.points[profile.points.length - 1].distanceM;
    const expectedX = (halfway / totalM) * width;
    expect(Number(marker.getAttribute('cx'))).toBeCloseTo(expectedX, 1);
  });

  it('omits the marker when the distance falls outside the route', () => {
    const profile = buildProfile(line, [100, 110, 120, 130]);
    const totalM = profile.points[profile.points.length - 1].distanceM;
    const svg = renderProfileChart(profile, { currentDistanceM: totalM + 500 })!;
    expect(svg.querySelector('.profile-position')).toBeNull();
  });

  it('omits the marker when it lands inside a DEM coverage gap', () => {
    const profile = buildProfile(line, [100, null, 120, 130]);
    const gapDistance = (profile.points[0].distanceM + profile.points[2].distanceM) / 2;
    const svg = renderProfileChart(profile, { currentDistanceM: gapDistance })!;
    expect(svg.querySelector('.profile-position')).toBeNull();
  });
});

describe('the height axis', () => {
  afterEach(() => setDistanceUnits('metric'));

  it('labels round heights inside the route’s own range, two to four of them', () => {
    expect(heightTicks(812, 1344)).toEqual([1000, 1200]);
    expect(heightTicks(30, 1344)).toEqual([500, 1000]);
    expect(heightTicks(812, 905)).toEqual([825, 850, 875, 900]);
  });

  it('labels the ends of a range too small for two round figures', () => {
    expect(heightTicks(100, 103)).toEqual([100, 103]);
    expect(heightTicks(100, 100.2)).toEqual([100]);
  });

  it('counts in feet when Settings says imperial', () => {
    setDistanceUnits('imperial');
    const feet = heightTicks(812, 1344).map((m) => Math.round(m / 0.3048));
    expect(feet).toEqual([3000, 3500, 4000]);
  });

  it('draws a label and a gridline at each tick, level with each other', () => {
    const profile = buildProfile(line, [812, 1000, 1344, 900]);
    const figure = renderProfileFigure(profile)!;
    const labels = [...figure.querySelectorAll<HTMLElement>('.profile-tick')];
    const rules = [...figure.querySelectorAll('.profile-gridline')];
    expect(labels.map((label) => label.textContent)).toEqual(['1000 m', '1200 m']);
    expect(rules).toHaveLength(2);
    // Same place down the chart: the label's top is a percentage of the chart's height.
    labels.forEach((label, i) => {
      const fraction = Number(rules[i].getAttribute('y1')) / 90;
      expect(parseFloat(label.style.top) / 100).toBeCloseTo(fraction, 3);
    });
    // The higher height is the higher label.
    expect(parseFloat(labels[1].style.top)).toBeLessThan(parseFloat(labels[0].style.top));
  });
});

describe('reading the profile at a point', () => {
  it('interpolates the height and the place between samples', () => {
    const profile = buildProfile(line, [100, 110, 120, 130]);
    const total = profile.points[profile.points.length - 1].distanceM;
    const reading = profileReadingAt(profile, total / 2)!;

    expect(reading.distanceM).toBeCloseTo(total / 2);
    expect(reading.ele).toBeCloseTo(115, 0);
    expect(reading.coord[0]).toBeCloseTo(0.0135, 3);
    expect(reading.coord[1]).toBeCloseTo(0);
  });

  it('keeps to the ends of the route', () => {
    const profile = buildProfile(line, [100, 110, 120, 130]);
    const total = profile.points[profile.points.length - 1].distanceM;
    expect(profileReadingAt(profile, -50)!.distanceM).toBe(0);
    expect(profileReadingAt(profile, total + 50)!.distanceM).toBe(total);
  });

  it('has no height inside a DEM gap, but still a place', () => {
    const profile = buildProfile(line, [100, null, null, 130]);
    const total = profile.points[profile.points.length - 1].distanceM;
    const reading = profileReadingAt(profile, total / 2)!;
    expect(reading.ele).toBeNull();
    expect(reading.coord[0]).toBeCloseTo(0.0135, 3);
  });
});

describe('scrubbing the profile', () => {
  /** A figure on the page whose plot is 300 px wide from x = 10. */
  function scrubbable(onReading = vi.fn(), scrub = new ProfileScrub(onReading)) {
    const profile = buildProfile(line, [100, 110, 120, 130]);
    const figure = renderProfileFigure(profile, { scrub })!;
    document.body.append(figure);
    const plot = figure.querySelector<HTMLElement>('.profile-plot')!;
    plot.getBoundingClientRect = () => ({ left: 10, width: 300, top: 0, height: 88 }) as DOMRect;
    const total = profile.points[profile.points.length - 1].distanceM;
    return { figure, plot, onReading, scrub, total };
  }

  function pointer(target: EventTarget, type: string, clientX: number, pointerType = 'mouse', pointerId = 1) {
    const event = new MouseEvent(type, { bubbles: true, clientX });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    target.dispatchEvent(event);
  }

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('reads the distance and height under a hovering mouse, and lets go when it leaves', () => {
    const { plot, onReading, total } = scrubbable();

    pointer(plot, 'pointermove', 160); // halfway across

    const readout = plot.querySelector<HTMLElement>('.profile-readout')!;
    expect(readout.hidden).toBe(false);
    expect(readout.textContent).toBe('1.50 km · 115 m');
    expect(parseFloat(plot.querySelector<HTMLElement>('.profile-cursor')!.style.left)).toBe(50);
    expect(onReading.mock.lastCall?.[0].distanceM).toBeCloseTo(total / 2);

    pointer(plot, 'pointerleave', 400);
    expect(readout.hidden).toBe(true);
    expect(onReading.mock.lastCall?.[0]).toBeNull();
  });

  it('follows a finger dragged along it, and lets go on lift', () => {
    const { plot, onReading, total } = scrubbable();

    pointer(plot, 'pointerdown', 10, 'touch');
    expect(onReading.mock.lastCall?.[0].distanceM).toBe(0);
    // Moves are followed on the document: the finger can leave the chart, and the chart
    // can be redrawn under it.
    pointer(document, 'pointermove', 400, 'touch');
    expect(onReading.mock.lastCall?.[0].distanceM).toBeCloseTo(total);

    pointer(document, 'pointerup', 400, 'touch');
    expect(onReading.mock.lastCall?.[0]).toBeNull();
    pointer(document, 'pointermove', 100, 'touch');
    expect(onReading.mock.lastCall?.[0]).toBeNull();
  });

  it('keeps a reading in progress when the chart is redrawn under it', () => {
    const first = scrubbable();
    pointer(first.plot, 'pointerdown', 160, 'touch');
    first.figure.remove();

    // The follow screen redraws on every fix.
    const second = scrubbable(first.onReading, first.scrub);
    expect(second.plot.querySelector<HTMLElement>('.profile-readout')!.hidden).toBe(false);
    expect(parseFloat(second.plot.querySelector<HTMLElement>('.profile-cursor')!.style.left)).toBe(50);

    pointer(document, 'pointermove', 85, 'touch');
    expect(second.onReading.mock.lastCall?.[0].distanceM).toBeCloseTo(second.total / 4);
  });

  it('is not read by the sheet as a drag', () => {
    const { plot } = scrubbable();
    expect(plot.hasAttribute('data-claims-drag')).toBe(true);
  });

  it('is left out where there is nothing to read it with', () => {
    const profile = buildProfile(line, [100, 110, 120, 130]);
    const plot = renderProfileFigure(profile)!.querySelector('.profile-plot')!;
    expect(plot.hasAttribute('data-claims-drag')).toBe(false);
    expect(plot.querySelector('.profile-readout')).toBeNull();
  });
});
