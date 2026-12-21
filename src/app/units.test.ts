// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  angleRoundsToZero,
  distanceUnits,
  formatAngleSize,
  formatAngleWhole,
  formatBearing,
  formatDistance,
  formatHeight,
  onUnitsChange,
  reloadUnitsForTests,
  setAngleUnits,
  setDistanceUnits,
} from './units';

afterEach(() => {
  setDistanceUnits('metric');
  setAngleUnits('degrees');
  localStorage.clear();
});

describe('distance', () => {
  it('is metric until someone chooses otherwise', () => {
    localStorage.clear();
    reloadUnitsForTests();
    expect(distanceUnits()).toBe('metric');
    expect(formatDistance(450)).toBe('450 m');
    expect(formatDistance(8200)).toBe('8.20 km');
    expect(formatDistance(12_345)).toBe('12.3 km');
    expect(formatDistance(12_345, { whole: true })).toBe('12 km');
    expect(formatHeight(1344.6)).toBe('1345 m');
  });

  it('says short distances in feet and longer ones in miles', () => {
    setDistanceUnits('imperial');
    expect(formatDistance(30)).toBe('100 ft');
    // A tenth of a mile is where feet stop.
    expect(formatDistance(150)).toBe('490 ft');
    expect(formatDistance(161)).toBe('0.10 mi');
    expect(formatDistance(8200)).toBe('5.10 mi');
    expect(formatDistance(20_000)).toBe('12.4 mi');
    expect(formatDistance(20_000, { whole: true })).toBe('12 mi');
    expect(formatHeight(1345)).toBe('4413 ft');
  });

  it('keeps the choice across a reload', () => {
    setDistanceUnits('imperial');
    reloadUnitsForTests();
    expect(distanceUnits()).toBe('imperial');
  });

  it('ignores a stored value it does not know', () => {
    localStorage.setItem('ratmap.distance-units', 'furlongs');
    reloadUnitsForTests();
    expect(distanceUnits()).toBe('metric');
  });
});

describe('angles', () => {
  it('writes a bearing in three figures of degrees, or four of mils', () => {
    expect(formatBearing(47.2)).toBe('047°');
    expect(formatBearing(359.7)).toBe('000°');
    setAngleUnits('mils');
    expect(formatBearing(47)).toBe('0836 mils');
    expect(formatBearing(90)).toBe('1600 mils');
    expect(formatBearing(359.99)).toBe('0000 mils');
    expect(formatBearing(-90)).toBe('4800 mils');
  });

  it('writes a declination to a tenth of a degree, or whole mils', () => {
    expect(formatAngleSize(-1.43)).toBe('1.4°');
    expect(formatAngleSize(12.4)).toBe('12°');
    setAngleUnits('mils');
    expect(formatAngleSize(-1.43)).toBe('25 mils');
    expect(formatAngleWhole(23)).toBe('409 mils');
  });

  it('knows an angle that comes out as nothing', () => {
    expect(angleRoundsToZero(0.04)).toBe(true);
    expect(angleRoundsToZero(0.06)).toBe(false);
    setAngleUnits('mils');
    expect(angleRoundsToZero(0.02)).toBe(true);
    expect(angleRoundsToZero(0.06)).toBe(false);
  });
});

it('tells listeners about a change, and only a real one', () => {
  const listener = vi.fn();
  const stop = onUnitsChange(listener);
  setDistanceUnits('metric');
  expect(listener).not.toHaveBeenCalled();
  setDistanceUnits('imperial');
  setAngleUnits('mils');
  expect(listener).toHaveBeenCalledTimes(2);
  stop();
  setAngleUnits('degrees');
  expect(listener).toHaveBeenCalledTimes(2);
});
