import { NAISMITH_CLIMB_M_PER_HR, NAISMITH_FLAT_M_PER_HR, naismithSeconds } from './naismith';
import type { Costing } from './path-graph';
import { distanceUnits, METRES_PER_MILE, type DistanceUnits } from '../app/units';

// How a route is to be travelled: on foot at a walk, on foot at a run, or by bike. Two
// things follow from it — which network the router prefers, and how long the route is
// estimated to take — and nothing else does.
//
// The time model is Naismith's for all three, with only the flat speed changed. That is
// not a guess: Naismith's rule is a *distance–climb equivalence* (5 km per 600 m, so a metre
// up costs as long as 8.3 m along), and Scarf tested it against fell-running records
// (1:8 for men, 1:10 for women) and, with Grehan, against cycling stage races on mountain
// roads (1:8.2). The equivalence held for both; what differs is how fast the flat goes.
// See https://en.wikipedia.org/wiki/Naismith%27s_rule and Scarf (2007), "Route choice in
// mountain navigation, Naismith's rule, and the equivalence of distance and climb".
//
// The flat speed is the traveller's own, one per activity, set in the route panel (below):
// a pace for walking and running, a speed for cycling. The defaults are planning figures
// with the standing of Naismith's 5 km/h — a fit person, a dry day, no stops — and walking's
// *is* Naismith's. Descent is not in the rule, which on a bike makes it pessimistic on the
// way down — said in the panel rather than modelled.

export type Activity = 'walking' | 'running' | 'cycling';

export const ACTIVITIES: readonly Activity[] = ['walking', 'running', 'cycling'];

/** A metre of climb costs as long as this many metres on the flat — Naismith's ratio. */
export const CLIMB_EQUIVALENCE = NAISMITH_FLAT_M_PER_HR / NAISMITH_CLIMB_M_PER_HR;

interface ActivityInfo {
  /** The control's label. */
  label: string;
  /** Which network weighting the router uses. Walking and running share the paths. */
  costing: Costing;
  /** What the time figure is called in the panel. */
  timeLabel: string;
}

const CLIMB_NOTE = 'plus Naismith’s allowance for climb (100 m up as long as 833 m along)';

/** Speed on the flat, metres per hour: the pace set for the activity, read when asked. */
function flatMPerHr(activity: Activity): number {
  return 3_600_000 / paceSetting(activity);
}

/** What an activity's time assumes, for the figure's tooltip. */
export function timeNote(activity: Activity): string {
  const flat = `${formatPaceSetting(activity, paceSetting(activity))} ${paceSettingUnit(activity)} on the flat`;
  // Naismith in its own words while it is Naismith's own speed.
  if (activity === 'walking' && paceSetting('walking') === DEFAULT_PACE_S_PER_KM.walking) {
    return '5 km/h plus an hour per 600 m climbed. No stops, weather or rough ground.';
  }
  if (activity === 'cycling') {
    return `${flat}, ${CLIMB_NOTE}. Descents are not counted as faster. No stops, weather or pushing.`;
  }
  return `${flat}, ${CLIMB_NOTE}. No stops, weather or rough ground.`;
}

const INFO: Record<Activity, ActivityInfo> = {
  walking: {
    label: 'Walk',
    costing: 'foot',
    // The rule's own name: it reads as a rule of thumb rather than "the time".
    timeLabel: 'Naismith',
  },
  running: { label: 'Run', costing: 'foot', timeLabel: 'Run time' },
  cycling: { label: 'Cycle', costing: 'bicycle', timeLabel: 'Ride time' },
};

export function activityInfo(activity: Activity): ActivityInfo {
  return INFO[activity];
}

/** A stored or imported value as an activity. Anything unknown — including absent — walks. */
export function parseActivity(value: unknown): Activity {
  return value === 'running' || value === 'cycling' ? value : 'walking';
}

/**
 * Estimated moving time, seconds.
 *
 * Takes the threshold-filtered ascent from profile.ts, as naismithSeconds does, and gives
 * exactly its answer for walking.
 */
export function travelSeconds(activity: Activity, distanceM: number, ascentM: number): number {
  // Exactly the rule's own arithmetic at the rule's own speed, not a rounding away from it.
  if (activity === 'walking' && paceSetting('walking') === DEFAULT_PACE_S_PER_KM.walking) {
    return naismithSeconds(distanceM, ascentM);
  }
  if (!Number.isFinite(distanceM) || !Number.isFinite(ascentM)) return NaN;
  const equivalentM = Math.max(0, distanceM) + Math.max(0, ascentM) * CLIMB_EQUIVALENCE;
  return (equivalentM / flatMPerHr(activity)) * 3600;
}

// --- Pace on the flat -------------------------------------------------------------------
//
// One per activity per device, not per route: it is the walker's, runner's or rider's own,
// and the same person plans many routes. Kept in seconds per kilometre whatever the units
// and whatever the activity, and shown and typed in the units set (app/units.ts): walking
// and running as a pace, "12:00 /km" or "/mi", the way a watch shows it; cycling as a
// speed, "15 km/h" or "mph", because that is how a rider knows theirs.
//
// It is the pace *on the flat*. The climb is added on top at Naismith's rate, so an
// average from hilly outings would count the hills twice; the field says "on the flat"
// for that reason.

const PACE_KEYS: Record<Activity, string> = {
  walking: 'ratmap.walk-pace',
  running: 'ratmap.run-pace',
  cycling: 'ratmap.ride-pace',
};

/**
 * Seconds per km. Walking: 12:00 /km, Naismith's 5 km/h. Running: 6:00 /km, 10 km/h — over
 * the Ben Nevis Race course (14 km, 1340 m up) 2 hr 30 min, a mid-field finish. Cycling:
 * 15 km/h, between a road bike on lanes and a mountain bike on tracks, which is what a
 * route here mixes; at Naismith's ratio a steady 6% climb then goes at about 600 m an hour.
 */
export const DEFAULT_PACE_S_PER_KM: Readonly<Record<Activity, number>> = {
  walking: 720,
  running: 360,
  cycling: 240,
};

/**
 * What the field accepts, seconds per km. Outside it is a typo — most often a pace per
 * mile typed as one per km, or the reverse — and a time from it would mislead.
 *
 * - Walking: 6:00 /km (10 km/h, a run) to 30:00 /km (2 km/h, a scramble).
 * - Running: 2:30 /km (faster than the marathon world record) to 15:00 /km (4 km/h, a walk).
 * - Cycling: 5 km/h (pushing) to 50 km/h (a road race on the flat).
 */
export const PACE_RANGE_S_PER_KM: Readonly<Record<Activity, readonly [number, number]>> = {
  walking: [360, 1800],
  running: [150, 900],
  cycling: [72, 720],
};

function inPaceRange(activity: Activity, secondsPerKm: number): boolean {
  const [fastest, slowest] = PACE_RANGE_S_PER_KM[activity];
  return Number.isFinite(secondsPerKm) && secondsPerKm >= fastest && secondsPerKm <= slowest;
}

function readPace(activity: Activity): number {
  try {
    const raw = globalThis.localStorage?.getItem(PACE_KEYS[activity]);
    const stored = raw === null || raw === undefined ? NaN : Number(raw);
    return inPaceRange(activity, stored) ? stored : DEFAULT_PACE_S_PER_KM[activity];
  } catch {
    return DEFAULT_PACE_S_PER_KM[activity];
  }
}

function readPaces(): Record<Activity, number> {
  return { walking: readPace('walking'), running: readPace('running'), cycling: readPace('cycling') };
}

let paces = readPaces();
const paceListeners = new Set<() => void>();

/** The pace on the flat set for an activity, seconds per kilometre. */
export function paceSetting(activity: Activity): number {
  return paces[activity];
}

/** Set an activity's pace, seconds per km. False, and nothing changed, outside its range. */
export function setPaceSetting(activity: Activity, secondsPerKm: number): boolean {
  if (!inPaceRange(activity, secondsPerKm)) return false;
  if (secondsPerKm === paces[activity]) return true;
  paces = { ...paces, [activity]: secondsPerKm };
  try {
    globalThis.localStorage?.setItem(PACE_KEYS[activity], String(secondsPerKm));
  } catch {
    // Not kept past this visit, but in force for it.
  }
  for (const listener of paceListeners) listener();
  return true;
}

/** Hear about any pace changing, to redraw what shows a time. Returns what stops listening. */
export function onPaceChange(listener: () => void): () => void {
  paceListeners.add(listener);
  return () => paceListeners.delete(listener);
}

/** Re-read the paces from storage. For tests, which share one module across cases. */
export function reloadPacesForTests(): void {
  paces = readPaces();
}

function metresPerUnit(units: DistanceUnits): number {
  return units === 'imperial' ? METRES_PER_MILE : 1000;
}

/** Whether the activity's setting is written as a speed rather than a pace. */
export function isSpeedSetting(activity: Activity): boolean {
  return activity === 'cycling';
}

/** "/km", "/mi", "km/h" or "mph": what the setting is shown and typed in. */
export function paceSettingUnit(activity: Activity, units: DistanceUnits = distanceUnits()): string {
  if (isSpeedSetting(activity)) return units === 'imperial' ? 'mph' : 'km/h';
  return units === 'imperial' ? '/mi' : '/km';
}

/**
 * The setting as it is written, in the units set: a pace "5:30" (per km) or "8:51" (per
 * mile); a speed "15" or "17.5" — to the half, which is as fine as anyone knows theirs.
 */
export function formatPaceSetting(
  activity: Activity,
  secondsPerKm: number,
  units: DistanceUnits = distanceUnits(),
): string {
  if (isSpeedSetting(activity)) {
    const speed = Math.round(((3_600_000 / secondsPerKm / metresPerUnit(units)) * 2)) / 2;
    return Number.isInteger(speed) ? String(speed) : speed.toFixed(1);
  }
  const total = Math.round((secondsPerKm * metresPerUnit(units)) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Typed text, in the units set, as seconds per km — or null when it is not a pace (or
 * speed), or not one anybody travels at (see PACE_RANGE_S_PER_KM).
 *
 * A pace is minutes and seconds, as a watch shows them: "5:30". A phone's number pad has
 * no colon, so "5.30", "5,30", "5'30" and "5 30" mean the same — two figures of seconds,
 * never a decimal fraction of a minute, which is how a pace is written and why "5.5" is
 * refused rather than guessed at. Whole minutes alone are fine: "12".
 *
 * A speed is a number, with a decimal point or comma: "15", "17.5", "17,5".
 */
export function parsePaceSetting(
  activity: Activity,
  text: string,
  units: DistanceUnits = distanceUnits(),
): number | null {
  let perKm: number;
  if (isSpeedSetting(activity)) {
    const match = /^\s*(\d{1,2}(?:[.,]\d)?)\s*(?:km\/?h|kph|mph)?\s*$/i.exec(text);
    if (!match) return null;
    const speed = Number(match[1].replace(',', '.'));
    if (!(speed > 0)) return null;
    perKm = 3_600_000 / (speed * metresPerUnit(units));
  } else {
    const match = /^\s*(\d{1,2})(?:\s*[:.,'’ ]\s*(\d{2}))?\s*(?:\/?\s*(?:km|mi|mile))?\s*$/i.exec(text);
    if (!match) return null;
    const seconds = Number(match[2] ?? 0);
    if (seconds >= 60) return null;
    perKm = ((Number(match[1]) * 60 + seconds) * 1000) / metresPerUnit(units);
  }
  return inPaceRange(activity, perKm) ? perKm : null;
}
