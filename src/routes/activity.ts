import { NAISMITH_CLIMB_M_PER_HR, NAISMITH_FLAT_M_PER_HR, naismithSeconds } from './naismith';
import type { Costing } from './path-graph';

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
// The flat speeds are planning defaults with the same status as Naismith's 5 km/h: a fit
// person, a dry day, no stops. Descent is not in the rule, which on a bike makes it
// pessimistic on the way down — said in the panel rather than modelled.

export type Activity = 'walking' | 'running' | 'cycling';

export const ACTIVITIES: readonly Activity[] = ['walking', 'running', 'cycling'];

/** A metre of climb costs as long as this many metres on the flat — Naismith's ratio. */
export const CLIMB_EQUIVALENCE = NAISMITH_FLAT_M_PER_HR / NAISMITH_CLIMB_M_PER_HR;

interface ActivityInfo {
  /** The control's label. */
  label: string;
  /** Speed on the flat, metres per hour. */
  flatMPerHr: number;
  /** Which network weighting the router uses. Walking and running share the paths. */
  costing: Costing;
  /** What the time figure is called in the panel. */
  timeLabel: string;
  /** What the figure assumes, for its tooltip. */
  timeNote: string;
}

const INFO: Record<Activity, ActivityInfo> = {
  walking: {
    label: 'Walk',
    flatMPerHr: NAISMITH_FLAT_M_PER_HR,
    costing: 'foot',
    // The rule's own name: it reads as a rule of thumb rather than "the time".
    timeLabel: 'Naismith',
    timeNote: '5 km/h plus an hour per 600 m climbed. No stops, weather or rough ground.',
  },
  running: {
    label: 'Run',
    // 6 min/km. Over the Ben Nevis Race course (14 km, 1340 m up) this gives 2 hr 30 min,
    // which is a mid-field finish — the right kind of optimistic for a planning figure.
    flatMPerHr: 10_000,
    costing: 'foot',
    timeLabel: 'Run time',
    timeNote:
      '10 km/h on the flat, plus Naismith’s allowance for climb (100 m up as long as 833 m along). No stops, weather or rough ground.',
  },
  cycling: {
    label: 'Cycle',
    // Between a road bike on lanes and a mountain bike on tracks, which is what a route
    // here mixes. At Naismith's ratio a steady 6% climb comes out at about 600 m an hour.
    flatMPerHr: 15_000,
    costing: 'bicycle',
    timeLabel: 'Ride time',
    timeNote:
      '15 km/h on the flat, plus Naismith’s allowance for climb (100 m up as long as 833 m along). Descents are not counted as faster. No stops, weather or pushing.',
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
  return (equivalentM / INFO[activity].flatMPerHr) * 3600;
}
