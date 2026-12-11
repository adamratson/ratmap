import { afterEach, describe, expect, it } from 'vitest';
import {
  activityInfo,
  CLIMB_EQUIVALENCE,
  DEFAULT_RUN_PACE_S_PER_KM,
  formatPace,
  onRunPaceChange,
  paceUnit,
  parseActivity,
  parsePace,
  reloadRunPaceForTests,
  runPace,
  setRunPace,
  timeNote,
  travelSeconds,
} from './activity';
import { setDistanceUnits } from '../app/units';

afterEach(() => {
  setRunPace(DEFAULT_RUN_PACE_S_PER_KM);
  setDistanceUnits('metric');
});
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

describe('the running pace', () => {
  it('starts at 6:00 /km, which is 10 km/h', () => {
    expect(runPace()).toBe(DEFAULT_RUN_PACE_S_PER_KM);
    expect(formatPace(runPace())).toBe('6:00');
  });

  it('times a run at the pace set, with the climb on top', () => {
    setRunPace(300); // 5:00 /km, 12 km/h
    expect(travelSeconds('running', 12_000, 0)).toBe(3600);
    // 100 m up is 833 m more at 5:00 /km: 250 s.
    expect(travelSeconds('running', 0, 100)).toBeCloseTo(250, 0);
    // Walking and cycling do not move with it.
    expect(travelSeconds('walking', 5000, 0)).toBe(3600);
    expect(travelSeconds('cycling', 15_000, 0)).toBe(3600);
  });

  it('is kept across a reload', () => {
    setRunPace(330);
    reloadRunPaceForTests();
    expect(runPace()).toBe(330);
  });

  it('refuses a pace nobody runs at, and keeps the one it had', () => {
    expect(setRunPace(60)).toBe(false);
    expect(setRunPace(2000)).toBe(false);
    expect(runPace()).toBe(DEFAULT_RUN_PACE_S_PER_KM);
  });

  it('says when it changes', () => {
    let heard = 0;
    const stop = onRunPaceChange(() => heard++);
    setRunPace(320);
    setRunPace(320);
    stop();
    setRunPace(340);
    expect(heard).toBe(1);
  });

  it('is shown in the tooltip of the run time', () => {
    setRunPace(330);
    expect(timeNote('running')).toMatch(/^5:30 \/km on the flat/);
  });
});

describe('parsePace', () => {
  it('reads minutes and seconds per km, however a phone lets them be typed', () => {
    for (const text of ['5:30', '5.30', '5,30', "5'30", '5 30', ' 5:30 ', '5:30/km', '5:30 /km']) {
      expect(parsePace(text, 'metric'), text).toBe(330);
    }
    expect(parsePace('6', 'metric')).toBe(360);
  });

  it('reads a pace per mile in imperial, and shows it back the same', () => {
    const perKm = parsePace('8:51', 'imperial')!;
    expect(perKm).toBeCloseTo(330, 0);
    expect(formatPace(perKm, 'imperial')).toBe('8:51');
    expect(formatPace(330, 'imperial')).toBe('8:51');
    expect(paceUnit('imperial')).toBe('/mi');
  });

  it('refuses what is not a pace rather than guessing', () => {
    // A decimal minute is not how a pace is written: 5.5 is neither 5:05 nor 5:30 for sure.
    for (const text of ['', 'fast', '5.5', '5:75', '5:3', '-5:30', '1:00:00']) {
      expect(parsePace(text, 'metric'), text).toBeNull();
    }
  });

  it('refuses a pace outside what anybody runs at', () => {
    expect(parsePace('2:00', 'metric')).toBeNull();
    expect(parsePace('16:00', 'metric')).toBeNull();
    // 4:00 /mi is 2:29 /km: just faster than the limit.
    expect(parsePace('4:00', 'imperial')).toBeNull();
  });
});
