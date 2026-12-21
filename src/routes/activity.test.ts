// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  activityInfo,
  CLIMB_EQUIVALENCE,
  DEFAULT_PACE_S_PER_KM,
  formatPaceSetting,
  onPaceChange,
  paceSetting,
  paceSettingUnit,
  parseActivity,
  parsePaceSetting,
  reloadPacesForTests,
  setPaceSetting,
  timeNote,
  travelSeconds,
  type Activity,
} from './activity';
import { setDistanceUnits } from '../app/units';

afterEach(() => {
  for (const activity of ['walking', 'running', 'cycling'] as Activity[]) {
    setPaceSetting(activity, DEFAULT_PACE_S_PER_KM[activity]);
  }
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

describe('the pace on the flat', () => {
  it('starts at Naismith’s 5 km/h walking, 6:00 /km running and 15 km/h cycling', () => {
    expect(formatPaceSetting('walking', paceSetting('walking'))).toBe('12:00');
    expect(formatPaceSetting('running', paceSetting('running'))).toBe('6:00');
    expect(formatPaceSetting('cycling', paceSetting('cycling'))).toBe('15');
  });

  it('times each activity at its own pace, with the climb on top', () => {
    setPaceSetting('running', 300); // 5:00 /km, 12 km/h
    expect(travelSeconds('running', 12_000, 0)).toBe(3600);
    // 100 m up is 833 m more at 5:00 /km: 250 s.
    expect(travelSeconds('running', 0, 100)).toBeCloseTo(250, 0);

    setPaceSetting('walking', 900); // 15:00 /km, 4 km/h
    expect(travelSeconds('walking', 4000, 0)).toBeCloseTo(3600, 6);
    expect(travelSeconds('walking', 0, 600)).toBeCloseTo(4500, 0);

    setPaceSetting('cycling', 180); // 20 km/h
    expect(travelSeconds('cycling', 20_000, 0)).toBe(3600);
  });

  it('keeps one activity’s pace out of the others', () => {
    setPaceSetting('walking', 900);
    expect(travelSeconds('running', 10_000, 0)).toBe(3600);
    expect(travelSeconds('cycling', 15_000, 0)).toBe(3600);
  });

  it('is kept across a reload, each on its own', () => {
    setPaceSetting('walking', 800);
    setPaceSetting('running', 330);
    setPaceSetting('cycling', 200);
    reloadPacesForTests();
    expect([paceSetting('walking'), paceSetting('running'), paceSetting('cycling')]).toEqual([800, 330, 200]);
  });

  it('refuses a pace outside the activity’s range, and keeps the one it had', () => {
    expect(setPaceSetting('running', 60)).toBe(false);
    expect(setPaceSetting('walking', 300)).toBe(false); // 12 km/h is a run
    expect(setPaceSetting('cycling', 60)).toBe(false); // 60 km/h
    expect(paceSetting('running')).toBe(DEFAULT_PACE_S_PER_KM.running);
    expect(paceSetting('walking')).toBe(DEFAULT_PACE_S_PER_KM.walking);
    expect(paceSetting('cycling')).toBe(DEFAULT_PACE_S_PER_KM.cycling);
  });

  it('says when one changes', () => {
    let heard = 0;
    const stop = onPaceChange(() => heard++);
    setPaceSetting('cycling', 200);
    setPaceSetting('cycling', 200);
    stop();
    setPaceSetting('walking', 800);
    expect(heard).toBe(1);
  });

  it('is shown in the tooltip of the time', () => {
    setPaceSetting('running', 330);
    expect(timeNote('running')).toMatch(/^5:30 \/km on the flat/);
    setPaceSetting('cycling', 180);
    expect(timeNote('cycling')).toMatch(/^20 km\/h on the flat/);
    // Naismith in its own words at its own speed, and the pace once it is changed.
    expect(timeNote('walking')).toMatch(/^5 km\/h plus an hour per 600 m/);
    setPaceSetting('walking', 900);
    expect(timeNote('walking')).toMatch(/^15:00 \/km on the flat/);
  });
});

describe('parsePaceSetting', () => {
  it('reads minutes and seconds per km, however a phone lets them be typed', () => {
    for (const text of ['5:30', '5.30', '5,30', "5'30", '5 30', ' 5:30 ', '5:30/km', '5:30 /km']) {
      expect(parsePaceSetting('running', text, 'metric'), text).toBe(330);
    }
    expect(parsePaceSetting('running', '6', 'metric')).toBe(360);
    expect(parsePaceSetting('walking', '12', 'metric')).toBe(720);
    expect(parsePaceSetting('walking', '14:30', 'metric')).toBe(870);
  });

  it('reads a pace per mile in imperial, and shows it back the same', () => {
    const perKm = parsePaceSetting('running', '8:51', 'imperial')!;
    expect(perKm).toBeCloseTo(330, 0);
    expect(formatPaceSetting('running', perKm, 'imperial')).toBe('8:51');
    expect(formatPaceSetting('walking', 720, 'imperial')).toBe('19:19');
    expect(paceSettingUnit('running', 'imperial')).toBe('/mi');
  });

  it('reads a ride as a speed, in km/h or mph', () => {
    expect(parsePaceSetting('cycling', '20', 'metric')).toBe(180);
    expect(parsePaceSetting('cycling', '17,5 km/h', 'metric')).toBeCloseTo(205.7, 1);
    expect(parsePaceSetting('cycling', '10 mph', 'imperial')).toBeCloseTo(223.7, 1);
    expect(formatPaceSetting('cycling', 205.7, 'metric')).toBe('17.5');
    expect(formatPaceSetting('cycling', 240, 'imperial')).toBe('9.5');
    expect(paceSettingUnit('cycling', 'metric')).toBe('km/h');
    expect(paceSettingUnit('cycling', 'imperial')).toBe('mph');
  });

  it('refuses what is not a pace rather than guessing', () => {
    // A decimal minute is not how a pace is written: 5.5 is neither 5:05 nor 5:30 for sure.
    for (const text of ['', 'fast', '5.5', '5:75', '5:3', '-5:30', '1:00:00']) {
      expect(parsePaceSetting('running', text, 'metric'), text).toBeNull();
    }
    for (const text of ['', 'fast', '0', '15:00', '-15', '15.25']) {
      expect(parsePaceSetting('cycling', text, 'metric'), text).toBeNull();
    }
  });

  it('refuses a pace outside what anybody travels at', () => {
    expect(parsePaceSetting('running', '2:00', 'metric')).toBeNull();
    expect(parsePaceSetting('running', '16:00', 'metric')).toBeNull();
    // 4:00 /mi is 2:29 /km: just faster than the limit.
    expect(parsePaceSetting('running', '4:00', 'imperial')).toBeNull();
    expect(parsePaceSetting('walking', '5:00', 'metric')).toBeNull();
    expect(parsePaceSetting('cycling', '4', 'metric')).toBeNull();
    expect(parsePaceSetting('cycling', '55', 'metric')).toBeNull();
  });
});
