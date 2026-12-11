import { afterEach, describe, expect, it } from 'vitest';
import { heightTicks, renderProfileChart, renderProfileFigure } from './profile-chart';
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
