// How distances, heights and angles are written: metric or imperial, degrees or mils.
//
// Two settings, not one "units" switch, because they are separate questions. Imperial is
// how a British walker may think of a day's length and a hill's height; mils are how a
// compass is marked in the services and some search-and-rescue teams, and either can go
// with either.
//
// Read by the formatters themselves (geo.ts's formatDistance, bearing.ts's formatBearing,
// and the rest), not passed down to them: there are some thirty call sites, and one that
// was missed would quietly show metres to someone who had asked for feet. Each view draws
// with what is set when it draws; main.ts redraws what stays on screen when it changes.
//
// What stays metric whatever is set: contour lines and their labels (the data is a 10 m
// and 50 m interval, and 8038 ft is not a contour anyone reads), slope angles (the
// avalanche classes are defined in degrees everywhere they are published), and the
// printed sheet's scale bar and grid, which are measured in metres on the paper.

export type DistanceUnits = 'metric' | 'imperial';
export type AngleUnits = 'degrees' | 'mils';

const DISTANCE_KEY = 'ratmap.distance-units';
const ANGLE_KEY = 'ratmap.angle-units';

/** NATO mils: 6400 to the circle, so 1° is 17.8 mils. */
export const MILS_PER_CIRCLE = 6400;

const METRES_PER_FOOT = 0.3048;
export const METRES_PER_MILE = 1609.344;
/** Below this a distance is said in feet: a tenth of a mile, 528 ft. */
const FEET_BELOW_M = METRES_PER_MILE / 10;

function read<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return allowed.includes(raw as T) ? (raw as T) : fallback;
  } catch {
    // Private mode, storage blocked, or no storage at all: the default is a working answer.
    return fallback;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not kept past this visit, but in force for it.
  }
}

let distance: DistanceUnits = read(DISTANCE_KEY, ['metric', 'imperial'] as const, 'metric');
let angle: AngleUnits = read(ANGLE_KEY, ['degrees', 'mils'] as const, 'degrees');
const listeners = new Set<() => void>();

export function distanceUnits(): DistanceUnits {
  return distance;
}

export function angleUnits(): AngleUnits {
  return angle;
}

export function setDistanceUnits(units: DistanceUnits): void {
  if (units === distance) return;
  distance = units;
  write(DISTANCE_KEY, units);
  for (const listener of listeners) listener();
}

export function setAngleUnits(units: AngleUnits): void {
  if (units === angle) return;
  angle = units;
  write(ANGLE_KEY, units);
  for (const listener of listeners) listener();
}

/** Hear about either setting changing. Returns what stops listening. */
export function onUnitsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-read both settings from storage. For tests, which share one module across cases. */
export function reloadUnitsForTests(): void {
  distance = read(DISTANCE_KEY, ['metric', 'imperial'] as const, 'metric');
  angle = read(ANGLE_KEY, ['degrees', 'mils'] as const, 'degrees');
}

// --- Distance ------------------------------------------------------------------------

/**
 * A distance along the ground: "450 m" and "8.20 km", or "300 ft" and "5.10 mi".
 *
 * `whole` drops the decimals from the larger unit, for a rough figure: "12 km away".
 */
export function formatDistance(metres: number, { whole = false }: { whole?: boolean } = {}): string {
  if (!Number.isFinite(metres)) return '—';
  if (distance === 'imperial') {
    if (metres < FEET_BELOW_M) return `${Math.round(metres / METRES_PER_FOOT / 10) * 10} ft`;
    const miles = metres / METRES_PER_MILE;
    return `${whole ? Math.round(miles) : miles.toFixed(miles < 10 ? 2 : 1)} mi`;
  }
  if (metres < 1000) return `${Math.round(metres / 10) * 10} m`;
  const km = metres / 1000;
  return `${whole ? Math.round(km) : km.toFixed(metres < 10_000 ? 2 : 1)} km`;
}

/** A height or a climb, to the whole unit: "1344 m" or "4409 ft". */
export function formatHeight(metres: number): string {
  if (!Number.isFinite(metres)) return '—';
  return distance === 'imperial' ? `${Math.round(metres / METRES_PER_FOOT)} ft` : `${Math.round(metres)} m`;
}

/** The unit word a height is in, spelled out: for screen-reader text. */
export function heightUnitName(): string {
  return distance === 'imperial' ? 'feet' : 'metres';
}

/** A height in the current unit, as a number: for text a style expression builds. */
export function heightValue(metres: number): number {
  return distance === 'imperial' ? metres / METRES_PER_FOOT : metres;
}

/** The factor a style expression multiplies metres by, and the suffix it appends. */
export function heightStyle(): { factor: number; suffix: string } {
  return distance === 'imperial' ? { factor: 1 / METRES_PER_FOOT, suffix: ' ft' } : { factor: 1, suffix: ' m' };
}

// --- Angle ---------------------------------------------------------------------------

function normalise(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

/**
 * A bearing as it is set on a compass: "047°", three figures, or "0836 mils", four.
 */
export function formatBearing(degrees: number): string {
  if (angle === 'mils') {
    const mils = Math.round((normalise(degrees) / 360) * MILS_PER_CIRCLE) % MILS_PER_CIRCLE;
    return `${mils.toString().padStart(4, '0')} mils`;
  }
  const whole = Math.round(normalise(degrees)) % 360;
  return `${whole.toString().padStart(3, '0')}°`;
}

/**
 * The size of an angle, without a direction: "1.4°", "12°", or "25 mils".
 *
 * Degrees to a tenth below 10°, as a declination is quoted; mils always whole, a mil
 * being already finer than a tenth of a degree (0.056°).
 */
export function formatAngleSize(degrees: number): string {
  const abs = Math.abs(degrees);
  if (angle === 'mils') return `${Math.round((abs / 360) * MILS_PER_CIRCLE)} mils`;
  return `${abs < 9.95 ? abs.toFixed(1) : Math.round(abs).toString()}°`;
}

/** Whether an angle comes out as nothing at the precision it is written to. */
export function angleRoundsToZero(degrees: number): boolean {
  return /^0(\.0)?(°| mils)$/.test(formatAngleSize(degrees));
}

/** An angle's size to the whole unit: "12°" or "213 mils". For a turn, or a compass's error. */
export function formatAngleWhole(degrees: number): string {
  const abs = Math.abs(degrees);
  return angle === 'mils' ? `${Math.round((abs / 360) * MILS_PER_CIRCLE)} mils` : `${Math.round(abs)}°`;
}
