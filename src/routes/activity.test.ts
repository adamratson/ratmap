import { describe, expect, it } from 'vitest';
import { activityInfo, CLIMB_EQUIVALENCE, parseActivity, travelSeconds } from './activity';
import { naismithSeconds } from './naismith';

describe('travelSeconds', () => {
  it('is Naismith exactly for a walk', () => {
    expect(travelSeconds('walking', 8500, 1300)).toBe(naismithSeconds(8500, 1300));
  });

  it('keeps Naismith’s climb equivalence for every activity', () => {
    // 100 m up costs as long as 833 m along, whatever the flat speed.
    expect(CLIMB_EQUIVALENCE).toBeCloseTo(8.33, 2);
    for (const activity of ['running', 'cycling'] as const) {
      expect(travelSeconds(activity, 0, 100)).toBeCloseTo(travelSeconds(activity, 833.33, 0), 0);
    }
  });

  it('runs 10 km of flat in an hour and rides 15', () => {
    expect(travelSeconds('running', 10_000, 0)).toBe(3600);
    expect(travelSeconds('cycling', 15_000, 0)).toBe(3600);
  });

  it('puts the Ben Nevis Race course at a mid-field 2 hr 30 min', () => {
    expect(travelSeconds('running', 14_000, 1340) / 3600).toBeCloseTo(2.52, 2);
  });

  it('ignores negative inputs and has no answer for unknown ones', () => {
    expect(travelSeconds('cycling', 15_000, -200)).toBe(3600);
    expect(travelSeconds('running', NaN, 0)).toBeNaN();
  });
});

describe('activityInfo', () => {
  it('routes walking and running on foot, cycling by bike', () => {
    expect(activityInfo('walking').costing).toBe('foot');
    expect(activityInfo('running').costing).toBe('foot');
    expect(activityInfo('cycling').costing).toBe('bicycle');
  });
});

describe('parseActivity', () => {
  it('walks for anything it does not know, including nothing', () => {
    expect(parseActivity(undefined)).toBe('walking');
    expect(parseActivity('skiing')).toBe('walking');
    expect(parseActivity('cycling')).toBe('cycling');
  });
});
