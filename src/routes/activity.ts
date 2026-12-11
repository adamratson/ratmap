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
// The flat speeds for walking and cycling are planning defaults with the same status as
// Naismith's 5 km/h: a fit person, a dry day, no stops. Running's is the runner's own pace,
// set in the panel (below): runners know theirs, and it varies by a factor of two between
// them. Descent is not in the rule, which on a bike makes it pessimistic on the way down —
// said in the panel rather than modelled.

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

/** Speed on the flat, metres per hour. Running's is the pace set, read when asked. */
function flatMPerHr(activity: Activity): number {
  if (activity === 'running') return 3_600_000 / runPace();
  return activity === 'cycling' ? 15_000 : NAISMITH_FLAT_M_PER_HR;
}

/** What an activity's time assumes, for the figure's tooltip. */
export function timeNote(activity: Activity): string {
  switch (activity) {
    case 'walking':
      return '5 km/h plus an hour per 600 m climbed. No stops, weather or rough ground.';
    case 'running':
      return `${formatPace(runPace())} ${paceUnit()} on the flat, ${CLIMB_NOTE}. No stops, weather or rough ground.`;
    case 'cycling':
      return `15 km/h on the flat, ${CLIMB_NOTE}. Descents are not counted as faster. No stops, weather or pushing.`;
  }
}

const INFO: Record<Activity, ActivityInfo> = {
  walking: {
    label: 'Walk',
    costing: 'foot',
    // The rule's own name: it reads as a rule of thumb rather than "the time".
    timeLabel: 'Naismith',
  },
  running: { label: 'Run', costing: 'foot', timeLabel: 'Run time' },
  cycling: {
    label: 'Cycle',
    // 15 km/h on the flat: between a road bike on lanes and a mountain bike on tracks,
    // which is what a route here mixes. At Naismith's ratio a steady 6% climb comes out
    // at about 600 m an hour.
    costing: 'bicycle',
    timeLabel: 'Ride time',
  },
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
  if (activity === 'walking') return naismithSeconds(distanceM, ascentM);
  if (!Number.isFinite(distanceM) || !Number.isFinite(ascentM)) return NaN;
  const equivalentM = Math.max(0, distanceM) + Math.max(0, ascentM) * CLIMB_EQUIVALENCE;
  return (equivalentM / flatMPerHr(activity)) * 3600;
}

// --- Running pace ----------------------------------------------------------------------
//
// One per device, not per route: it is the runner's, and the same runner plans many
// routes. Kept in seconds per kilometre whatever the units, and shown and typed in the
// units set (app/units.ts) — per mile in imperial.
//
// It is the pace *on the flat*. The climb is added on top at Naismith's rate, as for the
// other two, so an average pace from hilly runs would count the hills twice; the field
// says "on the flat" for that reason.

const PACE_KEY = 'ratmap.run-pace';

/** 6:00 /km, 10 km/h. Over the Ben Nevis Race course (14 km, 1340 m up) that is 2 hr 30 min, a mid-field finish. */
export const DEFAULT_RUN_PACE_S_PER_KM = 360;

/**
 * The paces the field accepts, seconds per km: 2:30 /km (faster than the marathon world
 * record) to 15:00 /km (4 km/h, a walk). Outside that it is a typo, most often a pace per
 * mile typed as one per km or the reverse, and a run time from it would mislead.
 */
export const RUN_PACE_RANGE_S_PER_KM = [150, 900] as const;

function readRunPace(): number {
  try {
    const stored = Number(globalThis.localStorage?.getItem(PACE_KEY));
    return inPaceRange(stored) ? stored : DEFAULT_RUN_PACE_S_PER_KM;
  } catch {
    return DEFAULT_RUN_PACE_S_PER_KM;
  }
}

function inPaceRange(secondsPerKm: number): boolean {
  return (
    Number.isFinite(secondsPerKm) &&
    secondsPerKm >= RUN_PACE_RANGE_S_PER_KM[0] &&
    secondsPerKm <= RUN_PACE_RANGE_S_PER_KM[1]
  );
}

let runPaceSPerKm = readRunPace();
const paceListeners = new Set<() => void>();

/** The running pace on the flat, seconds per kilometre. */
export function runPace(): number {
  return runPaceSPerKm;
}

/** Set the running pace, seconds per km. False, and nothing changed, outside the range. */
export function setRunPace(secondsPerKm: number): boolean {
  if (!inPaceRange(secondsPerKm)) return false;
  if (secondsPerKm === runPaceSPerKm) return true;
  runPaceSPerKm = secondsPerKm;
  try {
    globalThis.localStorage?.setItem(PACE_KEY, String(secondsPerKm));
  } catch {
    // Not kept past this visit, but in force for it.
  }
  for (const listener of paceListeners) listener();
  return true;
}

/** Hear about the pace changing, to redraw what shows a run time. Returns what stops listening. */
export function onRunPaceChange(listener: () => void): () => void {
  paceListeners.add(listener);
  return () => paceListeners.delete(listener);
}

/** Re-read the pace from storage. For tests, which share one module across cases. */
export function reloadRunPaceForTests(): void {
  runPaceSPerKm = readRunPace();
}

function metresPerPaceUnit(units: DistanceUnits): number {
  return units === 'imperial' ? METRES_PER_MILE : 1000;
}

/** "/km" or "/mi", as the pace is shown and typed. */
export function paceUnit(units: DistanceUnits = distanceUnits()): string {
  return units === 'imperial' ? '/mi' : '/km';
}

/** A pace per km as it is written in the units set: "5:30", or per mile "8:51". */
export function formatPace(secondsPerKm: number, units: DistanceUnits = distanceUnits()): string {
  const total = Math.round((secondsPerKm * metresPerPaceUnit(units)) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * A typed pace, in the units set, as seconds per km — or null when it is not one, or not
 * one anybody runs at (see RUN_PACE_RANGE_S_PER_KM).
 *
 * Minutes and seconds, as a watch shows them: "5:30". A phone's number pad has no colon,
 * so "5.30", "5,30", "5'30" and "5 30" mean the same — two figures of seconds, never a
 * decimal fraction of a minute, which is how runners write a pace and why "5.5" is
 * refused rather than guessed at. Whole minutes alone are fine: "6".
 */
export function parsePace(text: string, units: DistanceUnits = distanceUnits()): number | null {
  const match = /^\s*(\d{1,2})(?:\s*[:.,'’ ]\s*(\d{2}))?\s*(?:\/?\s*(?:km|mi|mile))?\s*$/i.exec(text);
  if (!match) return null;
  const seconds = Number(match[2] ?? 0);
  if (seconds >= 60) return null;
  const perKm = ((Number(match[1]) * 60 + seconds) * 1000) / metresPerPaceUnit(units);
  return inPaceRange(perKm) ? perKm : null;
}
