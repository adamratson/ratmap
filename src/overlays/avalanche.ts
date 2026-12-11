import type { Map as MLMap, SourceSpecification } from 'maplibre-gl';
import type { Theme } from '../ui/theme';

// Avalanche **terrain** — Phase 4.6, plans/avalanche-terrain.md.
//
// Avalanche danger is snowpack x weather x terrain. Offline, with no bulletin and no
// observations, this app has one of the three, permanently. So this layer answers "could
// this slope slide, on the shape of the ground alone" and never "will it today". That is
// not a caveat bolted on at the end: it fixes the name, the palette (§5 — it must not read
// as a bulletin's danger scale) and every string in the UI. Someone reading a terrain
// layer as a forecast can die of it.
//
// The data is a per-region raster built by infra/scripts/build-avalanche.sh from
// Mapterhorn's DEM (Copernicus GLO-30 until 2026-11-18, infra/scripts/fetch-dem.sh) — no
// third-party live feed anywhere, and nothing computed in the browser (C14).

/** Layer id suffix, used to find these layers for toggling and removal. */
const SHADE_SUFFIX = '-shade';

/**
 * How the artifact's channels decode.
 *
 * R = slope in whole degrees, G = aspect octant (0-8), B = runout (0 until Stage B).
 *
 * The factors are chosen so the DEM "elevation" MapLibre ramps over *is* the slope angle,
 * with no arithmetic in the style. Two properties of `packDEMData()` force the shape:
 *
 *   - **No factor may be zero.** MapLibre packs the colour ramp's own elevation stops back
 *     into RGB using `minScale = min(red, green, blue)` and divides by it, so a single zero
 *     makes every stop NaN and the shader's binary search collapses — silently, rendering
 *     nothing. The obvious layout (slope alone in G, the others zeroed) is unusable.
 *   - So the other channels ride *underneath* slope rather than beside it. G contributes at
 *     most 8/256 = 0.031 deg and B at most 90/65536 = 0.0014 deg — far inside the 1-degree
 *     quantisation and the 5-degree classes, so what the ramp sees is the slope.
 *
 * Verified on iOS Safari 26.4, WebKit and Chromium: `spike/color-relief.html`, 15/15 exact.
 */
export const AVALANCHE_ENCODING = {
  encoding: 'custom',
  redFactor: 1,
  greenFactor: 1 / 256,
  blueFactor: 1 / 65536,
  baseShift: 0,
} as const;

/** Bytes below this in the R channel mean "below the drawn threshold", never "flat" (A7). */
export const SLOPE_FLOOR_DEG = 25;

export interface SlopeClass {
  /** Inclusive lower bound in degrees. */
  from: number;
  /** Exclusive upper bound; `null` for the open-ended top class. */
  to: number | null;
  label: string;
  note: string;
  /** The day map's colour, drawn at {@link DAY_OPACITY}. */
  color: string;
  /**
   * The night map's: the dark sheet's lighter swatch (--avalanche-c* in style.css) with a
   * strength of its own, drawn as it is. The day ramp at half strength on graphite ran
   * backwards: 25–29° came out a bright olive at 4.5:1 and 40–44° a plum at 1.4, so the
   * gentlest class was the loudest thing on a mountain at night (2026-12-11). Each class
   * now reads stronger than the one below it — 1.3, 1.7, 2.2, 2.5:1, and 45°+ 2.4 in its
   * own blue — and contours (2.0:1 or more for the 50 m lines) and paths (2.5 or more)
   * still read through every class.
   */
  nightColor: string;
}

/** The day ramp's strength: half, so the ground reads through it. */
const DAY_OPACITY = 0.5;

/**
 * The slope classes, and the colours the map draws them in.
 *
 * **Deliberately not a green-amber-red ramp.** That is the visual grammar of every
 * avalanche bulletin in the world, and borrowing it would assert exactly the thing this
 * layer cannot know. This is a pale-to-saturated sequence through yellow and orange, read
 * as "how much of the ground is in the release window", not as a danger level.
 *
 * The ramp is also **not monotonic at the top**. Ground at 45 degrees and above is not
 * "worse" than 35-40: it sluffs continuously and rarely builds the slabs that kill people,
 * so it is a different failure mode rather than more of the same one. Making it hotter
 * would teach the wrong thing, so it steps to a cool blue instead — visibly a different
 * category, not the end of a heat ramp.
 *
 * 35-40 gets the strongest treatment because that is where the distribution of slab
 * releases actually peaks.
 *
 * Styling call, not a settled decision — §8.3 is still open, and so is this plan's §5.
 */
export const SLOPE_CLASSES: readonly SlopeClass[] = [
  {
    from: 25,
    to: 30,
    label: '25–29°',
    note: 'Release uncommon. Runout zones and terrain traps.',
    color: '#ffeb82',
    nightColor: 'rgba(242, 220, 99, 0.12)',
  },
  {
    from: 30,
    to: 35,
    label: '30–34°',
    note: 'Slab release becomes common.',
    color: '#fab03c',
    nightColor: 'rgba(247, 176, 78, 0.25)',
  },
  {
    from: 35,
    to: 40,
    label: '35–39°',
    note: 'Where most slab avalanches release.',
    color: '#e25028',
    nightColor: 'rgba(255, 122, 88, 0.43)',
  },
  {
    from: 40,
    to: 45,
    label: '40–44°',
    note: 'Frequent, smaller, more often loose snow than slab.',
    color: '#962878',
    nightColor: 'rgba(214, 112, 184, 0.52)',
  },
  {
    from: 45,
    to: null,
    label: '45°+',
    note: 'Sluffs continuously and rarely builds slabs.',
    color: '#3c5ac8',
    nightColor: 'rgba(127, 151, 238, 0.46)',
  },
];

/** CSS variable for a class, for sheet text and legend swatches — see sacCssColor. */
export function slopeCssColor(index: number): string {
  return SLOPE_CLASSES[index] ? `var(--avalanche-c${SLOPE_CLASSES[index].from})` : 'currentColor';
}

/** The class a slope angle falls in, or null below the floor. */
export function slopeClassFor(degrees: number): SlopeClass | null {
  if (!Number.isFinite(degrees) || degrees < SLOPE_FLOOR_DEG) return null;
  return (
    SLOPE_CLASSES.find((c) => degrees >= c.from && (c.to === null || degrees < c.to)) ?? null
  );
}

/**
 * The standing line every avalanche surface carries (§1, A6). Two things the layer cannot
 * know, said every time: the snow, and what is above you — a slope layer colours where a
 * slab could release and leaves the runout under it white.
 */
export const AVALANCHE_TERRAIN_ONLY =
  'Terrain only: this layer has never seen the snow, and it does not show what could slide onto you from above.';

export interface ForecastService {
  name: string;
  url: string;
}

/**
 * The avalanche forecast for each region the artifact is built for, by region id.
 *
 * A link is not live data: it costs nothing offline, and "get the forecast" is the most
 * useful thing this feature can say (§1). Taken from the EAWS member list
 * (avalanches.org/about, each service's own "warnings" address) and checked to load on
 * 2026-10-29 — not from memory. Regions with no EAWS member get no entry, and the sheet
 * says so, rather than a guessed link to a general weather site. Austria has no single
 * national service, only one per province, so it points at the EAWS list itself.
 */
const FORECAST_SERVICES: Record<string, ForecastService> = (() => {
  const slf = { name: 'SLF (Swiss avalanche bulletin)', url: 'https://www.slf.ch/en/avalanche-bulletin-and-snow-situation/' };
  const meteoFrance = { name: 'Météo-France mountain bulletins', url: 'https://meteofrance.com/meteo-montagne' };
  const aineva = { name: 'AINEVA', url: 'https://aineva.it/bollettini/' };
  const bavaria = { name: 'Lawinenwarndienst Bayern', url: 'https://lawinenwarndienst.bayern.de/' };
  const aemet = { name: 'AEMET Pyrenees bulletin', url: 'https://www.aemet.es/en/eltiempo/prediccion/montana/boletin_peligro_aludes' };
  const varsom = { name: 'Varsom (NVE)', url: 'https://www.varsom.no/en/' };
  return {
    scotland: { name: 'Scottish Avalanche Information Service', url: 'https://www.sais.gov.uk/' },
    switzerland: slf,
    liechtenstein: slf,
    austria: { name: 'Austria’s provincial services (EAWS list)', url: 'https://www.avalanches.org/about/#members' },
    oberbayern: bavaria,
    schwaben: bavaria,
    'rhone-alpes': meteoFrance,
    'provence-alpes-cote-d-azur': meteoFrance,
    'midi-pyrenees': meteoFrance,
    aquitaine: meteoFrance,
    corse: meteoFrance,
    'nord-ovest': aineva,
    'nord-est': aineva,
    centro: { name: 'Meteomont Carabinieri', url: 'https://meteomont.carabinieri.it/home' },
    slovenia: { name: 'ARSO avalanche bulletin', url: 'https://www.vreme.si/plazovi/' },
    andorra: { name: 'Andorra snow and avalanche bulletin', url: 'https://www.meteo.ad/estatneu' },
    aragon: aemet,
    navarra: aemet,
    cataluna: {
      name: 'ICGC avalanche bulletin',
      url: 'https://www.icgc.cat/ca/Ambits-tematics/Riscos-i-emergencies/Allaus/Butlleti-de-Perill-dAllaus-BPA',
    },
    'nord-norge': varsom,
    vestlandet: varsom,
    ostlandet: varsom,
    trondelag: varsom,
    sweden: { name: 'Lavinprognoser (Swedish EPA)', url: 'https://lavinprognoser.se/' },
    iceland: { name: 'Icelandic Met Office avalanche forecast', url: 'https://en.vedur.is/#tab=avalanche' },
    slovakia: { name: 'Slovak avalanche prevention centre', url: 'https://avalanches.sk/bulletin/latest' },
    malopolskie: { name: 'TOPR avalanche bulletin (Tatras)', url: 'https://lawiny.topr.pl/' },
    romania: { name: 'ANM snow and avalanche bulletin', url: 'https://www.meteoromania.ro/Upload-Produse/nivologie/nivologie.pdf' },
    ukraine: { name: 'UHMC avalanche warnings', url: 'https://www.meteo.gov.ua/en/Sniholavinni-poperedzhennya' },
  };
})();

/** The avalanche forecast service for a region, or null where none is known. */
export function forecastServiceFor(regionId: string): ForecastService | null {
  return FORECAST_SERVICES[regionId] ?? null;
}

/** Compass names for the aspect octants the G channel stores (1-8; 0 means none). */
export const ASPECT_OCTANTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export function aspectName(octant: number): string | null {
  return ASPECT_OCTANTS[octant - 1] ?? null;
}

/**
 * The `color-relief-color` ramp: hard bands out of an `interpolate` expression.
 *
 * It must be `interpolate`. MapLibre's `_createColorRamp()` only reads stops from an
 * `Interpolate` expression; a `step` expression yields an empty ramp and a fully
 * transparent layer, with no error anywhere. Hard edges therefore come from *duplicating*
 * each stop at both ends of its band, and the tiny gap between one band's top and the
 * next band's bottom is where the interpolation happens — invisible, because stored values
 * are integers and can never land inside it.
 */
export function avalancheColorRamp(theme: Theme): unknown {
  const stops: unknown[] = [
    // Everything below the floor is transparent, so the map shows through unchanged.
    0,
    'rgba(0,0,0,0)',
    SLOPE_FLOOR_DEG - 0.01,
    'rgba(0,0,0,0)',
  ];
  for (const entry of SLOPE_CLASSES) {
    const color = theme === 'dark' ? entry.nightColor : entry.color;
    stops.push(entry.from, color);
    stops.push(entry.to === null ? 90 : entry.to - 0.01, color);
  }
  return ['interpolate', ['linear'], ['elevation'], ...stops];
}

export function avalancheSourceSpec(url: string, attribution: string): SourceSpecification {
  return {
    type: 'raster-dem',
    url,
    ...AVALANCHE_ENCODING,
    attribution,
  } as unknown as SourceSpecification;
}

export function avalancheLayerId(sourceId: string): string {
  return `${sourceId}${SHADE_SUFFIX}`;
}

/**
 * Off by default: a walking map that arrives pre-shaded in five colours is not what most
 * people want in June, and a safety layer that is always on is a layer people stop
 * seeing. Visibility itself (on/off, and remembering it) is owned by layers.ts, alongside
 * every other overlay's — see its `avalanche` LayerGroup.
 */
export function addAvalancheLayer(
  map: MLMap,
  sourceId: string,
  { minzoom, maxzoom, before, theme }: {
    theme: Theme;
    minzoom: number;
    /** The archive's own top zoom, from the manifest — where `nearest` takes over. */
    maxzoom: number;
    before?: string;
  },
): void {
  map.addLayer(
    {
      id: avalancheLayerId(sourceId),
      type: 'color-relief',
      source: sourceId,
      minzoom,
      layout: { visibility: 'none' },
      paint: {
        'color-relief-color': avalancheColorRamp(theme) as never,
        // Translucent: this annotates the ground, it does not replace it. Contours and
        // the path network have to stay readable underneath, because the decision the
        // layer supports is "does my route cross this", not "look at the pretty slope".
        // At night the strength is in each class's own colour (nightColor), not here.
        'color-relief-opacity': theme === 'dark' ? 1 : DAY_OPACITY,
        // Above the archive's own zoom the data is being stretched, and a smooth gradient
        // across a class boundary is a value that exists in neither cell. Showing the
        // real 30 m grid is the honest rendering — blocky says "this is as much as is
        // known", where smooth would quietly imply detail that was never measured (A5).
        resampling: ['step', ['zoom'], 'linear', maxzoom + 1, 'nearest'],
      } as never,
    },
    before,
  );
}
