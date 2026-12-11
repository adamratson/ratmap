import type {
  FilterSpecification,
  MapGeoJSONFeature,
  Map as MLMap,
  PointLike,
} from 'maplibre-gl';
import { OSM_ATTRIBUTION, PEAKS_PMTILES_URL } from '../app/config';
import { isCoarsePointer } from '../ui/pointer';
import type { TileSourceRegistry } from '../map/tile-source-registry';
import { MAP_FONTS, mapInk, type MapInk } from '../map/flavor';
import { TOWN_LABEL_LAYER_ID } from '../map/landuse';
import type { Theme } from '../ui/theme';
import { formatHeight, heightStyle } from '../app/units';
import { ensureShapeImage, GRID, type Shape } from './icon-shapes';

// Summits overlay, backed by our own peaks-global.pmtiles — Protomaps v4 dropped `ele`
// from its POI layer (C6), so upstream peaks are unusable for a mountain map.
//
// `ele` arrives here already normalized to a number by infra/scripts/tools/cmd/normalize-peaks;
// the raw OSM tag is free text ("~340", "1141m"). Keep the messy-input handling in the
// build pipeline, not in style expressions.

export const PEAKS_SOURCE_ID = 'peaks';
export const PEAKS_LAYER_ID = 'peaks-symbol';
export const PEAKS_SOURCE_LAYER = 'peaks';

/** The subset of properties the pipeline keeps (infra/scripts/build-peaks.sh). */
export interface PeakProperties {
  name?: string;
  /** Metres, already normalized to a number at build time. Absent if unparseable. */
  ele?: number;
  /**
   * Topographic prominence in metres, computed from the DEM at build time and quantised
   * to 20 m. Absent for peaks outside every built region. This is what the zoom filter
   * ranks on — see PEAKS_NOTABILITY_FILTER.
   */
  prom?: number;
  /** OSM's own prominence tag. Sparse; kept for reference, not used for filtering. */
  prominence?: string | number;
  wikidata?: string;
  /**
   * Semicolon-delimited editorial/rule-derived list membership, e.g. `"munro"` — see
   * docs/IMPLEMENTATION.md Phase 3.5. Only `munro` is populated today: it comes straight
   * from OSM's own `munro=yes` tag (infra/scripts/tools/cmd/normalize-peaks), which taginfo shows
   * at exactly 282 uses — the SMC's current published Munro count — so it needs no
   * separate editorial join. Wainwrights are deliberately not here: no OSM tag exists for
   * them, and Wikidata carries no structured membership for the list either (verified
   * 2026-09-11) — the only dataset that has it (DoBIH) is CC BY, not the CC0/ODbL C19
   * requires, so there is no compliant source yet.
   */
  lists?: string;
}

/** True if `lists` names the given list (semicolon-delimited membership string). */
export function hasList(properties: PeakProperties, list: string): boolean {
  return (properties.lists ?? '').split(';').includes(list);
}

export function isMunro(properties: PeakProperties): boolean {
  return hasList(properties, 'munro');
}

/**
 * Matches a peak whose `lists` property names it, as a style expression — mirrors
 * {@link hasList} but evaluated by MapLibre rather than in JS. `in` on a string operand
 * checks substring, so this only needs the raw property, no split.
 */
// `any`: style expressions aren't typed as tuples once pulled out of a paint/layout
// literal; see PEAKS_NOTABILITY_FILTER's own `as unknown as FilterSpecification` casts for
// the same reason.
const MUNRO_EXPR: any = ['in', 'munro', ['coalesce', ['get', 'lists'], '']];

/** Human-readable elevation, or null when the peak has no usable one. */
export function formatElevation(ele: unknown): string | null {
  return typeof ele === 'number' && Number.isFinite(ele) ? formatHeight(ele) : null;
}

/**
 * A summit's label: its name over its height, in the units set in Settings. The tiles carry
 * metres; feet are worked out in the expression. Munros get their marker.
 *
 * Exported for main.ts, which sets it again on every peak layer when the units change.
 */
export function peakTextField(): unknown {
  const { factor, suffix } = heightStyle();
  const height = ['concat', ['to-string', ['round', ['*', ['get', 'ele'], factor]]], suffix];
  // Base label text, unadorned — wrapped with a Munro marker so the two peak kinds share
  // one case chain instead of duplicating the has-name/has-ele fallbacks.
  const base = [
    'case',
    ['all', ['has', 'name'], ['has', 'ele']],
    ['concat', ['get', 'name'], '\n', height],
    ['has', 'name'],
    ['get', 'name'],
    ['has', 'ele'],
    height,
    '',
  ];
  return ['case', MUNRO_EXPR, ['concat', '▲ ', base], base];
}

/** Metres of prominence a peak needs for its Wikidata id to bring it in early: z13's floor. */
const WIKIDATA_MIN_PROMINENCE = 30;

/**
 * Zoom-dependent notability filter. Without it every tagged bump renders at once and the
 * map is a solid mass of overlapping labels.
 *
 * Ranks on **topographic prominence**, not elevation. Elevation encodes an assumption
 * about local terrain and does not travel between regions: measured 2026-08-23, at
 * `ele >= 1000` Montenegro carries 268x Scotland's peaks per square degree, so any
 * threshold readable in one is unusable in the other. On prominence the same comparison
 * is 2.8x — which is a genuine difference in how mountainous the two places are, rather
 * than an artefact of the measure.
 *
 * `prom` is computed from the DEM at build time (infra/scripts/tools/cmd/compute-prominence);
 * OSM's own `prominence` tag is far too sparse to filter on. Prominence also separates a
 * massif properly where elevation cannot: on Durmitor, Bobotov Kuk scores 1483 m against
 * Savin kuk's 93 m, though their elevations are 2523 m and 2313 m.
 */
export const PEAKS_NOTABILITY_FILTER = [
  'any',
  // Prominence is the primary gate. -1 is a sentinel for "no computed prominence" —
  // peaks outside every built region. The final step is -1, not 0, so those still appear
  // at the highest zoom: with a floor of 0 the sentinel never clears it and such peaks
  // would vanish from the map at every zoom rather than merely ranking last.
  [
    '>=',
    ['coalesce', ['get', 'prom'], -1],
    ['step', ['zoom'], 600, 9, 300, 11, 120, 13, 30, 15, -1],
  ],
  // `wikidata` is a tiebreaker from z9, not an override at every zoom. Applying it
  // globally floods country-level views in well-catalogued walking regions — verified
  // over the Highlands, where enough hills carry a Wikidata id to swamp z6 on their own.
  //
  // And only for a real top: at least the z13 floor, or no computed prominence to judge
  // by. Without it, a Wikidata id carried bumps and cols from z9: over Andorra at z10,
  // Roques Feres (prominence 0.2 m) and the col Coll Blanc (5.9 m) were named while Pica
  // d'Estats (1267 m) and Comapedrosa, the country's highest, were not (2026-11-26).
  [
    'all',
    ['>=', ['zoom'], 9],
    ['has', 'wikidata'],
    ['any', ['!', ['has', 'prom']], ['>=', ['get', 'prom'], WIKIDATA_MIN_PROMINENCE]],
  ],
] as const;

/**
 * What actually renders: the notability filter, with list membership as an unconditional
 * override. A Munro must never vanish because it happens to have modest topographic
 * prominence — Phase 3.5 calls this out explicitly for the Wainwrights (a deliberately
 * low-prominence list), and the same rule applies here even though most Munros already
 * clear the prominence floor on their own merits.
 *
 * And only a summit with something to write beside it: a name or a height. One with
 * neither is a bare dot nobody can read — a 227 m-prominence top east of Encamp, mapped
 * with no name and no `ele`, was the one unnamed dot on the map at z12 (2026-11-27).
 */
export const PEAKS_RENDER_FILTER = [
  'all',
  ['any', ['has', 'name'], ['has', 'ele']],
  ['any', PEAKS_NOTABILITY_FILTER, MUNRO_EXPR],
] as const;

/**
 * The summit's mark: a dot 5 px across in a 1.4 px halo, at every zoom, a Munro's the same
 * in gold.
 *
 * It answers one question, where exactly the top is, and the name and height under it say
 * what it is. So it is a point, not a weight. At 13 px of near-black in a white ring it was
 * the heaviest mark on the map (2026-11-27): it filled the top contour rings that show a
 * summit's shape, outweighed the summit's own name, and covered any trig pillar on the top,
 * whose symbol is drawn beneath it. At 5 px it sits inside the ring, and a trig's triangle
 * shows round it. A Munro is told by the ▲ and the gold, not by a bigger dot.
 */
export const PEAK_DOT_PX = 5;
export const PEAK_DOT_RIM_PX = 1.4;
/** The image's edge in CSS px: the dot and its halo, and the antialiasing round them. */
const PEAK_DOT_SIZE = 9;
const UNITS_PER_PX = GRID / PEAK_DOT_SIZE;
const PEAK_DOT: Shape = {
  discs: [[GRID / 2, GRID / 2, (PEAK_DOT_PX / 2) * UNITS_PER_PX]],
  rim: PEAK_DOT_RIM_PX * UNITS_PER_PX,
};

function peakDotColors(ink: MapInk, munro: boolean) {
  return { glyph: munro ? ink.peakMunroDot : ink.peakDot, rim: ink.peakDotStroke };
}

/** The summit's dot as a legend swatch, at the size the map draws it. */
export function peakSwatch(ink: MapInk): string {
  return (
    '<svg viewBox="0 0 40 24">' +
    `<circle cx="20" cy="12" r="${PEAK_DOT_PX / 2 + PEAK_DOT_RIM_PX}" fill="${ink.peakDotStroke}"/>` +
    `<circle cx="20" cy="12" r="${PEAK_DOT_PX / 2}" fill="${ink.peakDot}"/>` +
    '</svg>'
  );
}

/**
 * Placement order, lowest first: Munros, then by prominence, then — for summits outside
 * every built region, which have none — by elevation. Elevation is mapped into -1..-0.1
 * (under 9000 m), below a prominence of 0 m, so it never outranks a computed prominence.
 */
export const PEAKS_SORT_KEY = [
  '-',
  ['case', MUNRO_EXPR, -100000, 0],
  ['coalesce', ['get', 'prom'], ['-', ['/', ['coalesce', ['get', 'ele'], 0], 10000], 1]],
] as const;

export function addPeaksLayer(map: MLMap, registry: TileSourceRegistry, theme: Theme): void {
  const ink = mapInk(theme);
  // Downloaded regions carry their own copy, served in place of the network's inside
  // them — see TileSourceRegistry.addRegionalCopy and the `peaks` artifact in
  // region-layers.ts. Without it, summits vanished from a downloaded region offline.
  registry.addRemote(PEAKS_PMTILES_URL, { regionalCopies: true });

  map.addSource(PEAKS_SOURCE_ID, {
    type: 'vector',
    url: registry.sourceUrl(PEAKS_PMTILES_URL),
    // No `maxzoom` here: the archive's header says what it holds, and MapLibre reads it
    // and overzooms past it. A constant here said z5 over an archive tippecanoe had built
    // to z6 — thinning the lower zoom as it went — so ~60% of summits (4,555 of 7,644
    // around Lochaber, measured 2026-09-24) were never drawn at any zoom.
    attribution: OSM_ATTRIBUTION,
  });

  // Base label text, unadorned — wrapped below with a Munro marker so the two peak kinds
  // share one case chain instead of duplicating the has-name/has-ele fallbacks. Same `any`
  // reasoning as MUNRO_EXPR: factored out of the layout literal, it loses the tuple typing
  // contextual inference would otherwise give it.

  // Inserted below the basemap's town/city labels (TOWN_LABEL_LAYER_ID, from
  // @protomaps/basemaps), not appended on top. MapLibre resolves symbol collisions in
  // reverse layer order — the topmost layer places first and claims the screen space, and
  // everything beneath it only gets a label if there's room left. With the Lake District's
  // fell density, appending peaks last (the default for a plain addLayer) let them claim
  // every collision box near a town before place labels got a turn, so Keswick, Penrith,
  // Whitehaven etc. never rendered at all. Placing peaks before `places_locality` instead
  // means towns place first and peaks yield around them, while peaks still draw above
  // roads, landuse and hillshade — everything else in the basemap stack comes earlier
  // still.
  //
  // Only the *global* catalog's copy exists yet — addPeaksLayer runs before any downloaded
  // region's basemap is restored (installAppLayers' call order). region-layers.ts anchors
  // each region's own town-label layer against this same id, so peaks ends up beneath
  // both the catalog's and every downloaded region's town labels, not just the catalog's.
  const beforeId = map.getLayer(TOWN_LABEL_LAYER_ID) ? TOWN_LABEL_LAYER_ID : undefined;

  // The summit's dot is this layer's icon, not a layer of its own. It used to be a separate
  // circle layer, and that went wrong in two ways (measured over Andorra, 2026-11-26):
  // a downloaded region's ground went in above it, so inside every region the dot was
  // painted over and the names hung off nothing; and a circle takes no part in label
  // collision, so at z9 there were 803 dots for 107 names. Here a dot and its name place
  // together or not at all.
  map.addLayer(
    {
      id: PEAKS_LAYER_ID,
      type: 'symbol',
      source: PEAKS_SOURCE_ID,
      'source-layer': PEAKS_SOURCE_LAYER,
      filter: PEAKS_RENDER_FILTER as unknown as FilterSpecification,
      layout: {
        'icon-image': [
          'case',
          MUNRO_EXPR,
          ensureShapeImage(map, 'ratmap-peak-munro', PEAK_DOT, peakDotColors(ink, true), PEAK_DOT_SIZE),
          ensureShapeImage(map, 'ratmap-peak', PEAK_DOT, peakDotColors(ink, false), PEAK_DOT_SIZE),
        ],
        // Name on the first line, elevation on the second — dropped cleanly when either is
        // missing rather than leaving a stray separator or a blank line. A Munro gets a ▲
        // prefix: colour alone isn't a safe way to mark list membership (washes out on a
        // greyscale screen in rain), so shape carries it too.
        'text-field': peakTextField() as never,
        // Medium, not Regular: the only weight above Regular we bundle (public/fonts has no
        // Bold), but heavy enough to hold up against a busy hillshaded background.
        'text-font': [MAP_FONTS.medium],
        'text-size': 12,
        // Just under the dot and its halo (3.9 px from the point): the name belongs to it.
        'text-offset': [0, 0.4],
        'text-anchor': 'top',
        // Neither optional: a dot without its name is a dot nobody can read, and a name
        // without its dot does not say where the summit is.
        'text-optional': false,
        'icon-optional': false,
        'text-allow-overlap': false,
        'icon-allow-overlap': false,
        // The most prominent summits claim their place first, Munros before all. Without
        // this, which of two colliding summits kept its name was down to tile order.
        // MapLibre sorts a data-driven key across tiles, not only within one (LayerPlacement,
        // maplibre-gl 5.24). Elevation ranks the summits with no computed prominence, below
        // any that have one.
        'symbol-sort-key': PEAKS_SORT_KEY as unknown as number,
      },
      paint: {
        // Ink, not the brown used previously — that brown sat one shade off the contour
        // and footpath colours, so a peak label read as more relief or path clutter than a
        // distinct feature. Munro gold is kept, darkened by day and lifted at night, so it
        // pops off the halo rather than blending into hillshade ochre. See mapInk().
        'text-color': ['case', MUNRO_EXPR, ink.peakMunroText, ink.peakText],
        'text-halo-color': ink.labelHalo,
        'text-halo-width': 1.6,
      },
    },
    beforeId,
  );
}

/**
 * A summit the user hit, and where that summit actually is.
 *
 * `lngLat` is the peak's own position, never the tapped position. They can be far apart:
 * the tap box below is 22 px wide, which is 50 m at hiking zoom and kilometres at z6 — so
 * saving a place or naming a waypoint from the tap point put it somewhere the summit is
 * not.
 */
export interface PeakHit {
  properties: PeakProperties;
  /** Null only if the feature arrived without point geometry, which should not happen. */
  lngLat: [number, number] | null;
}

/**
 * Half-width, in pixels, of the box a tap searches for a summit.
 *
 * A finger is not a pixel. The rendered dot was then a 2.5-4 px circle, and querying the
 * single tapped pixel gave an effective target of about 18 px including the label —
 * measured in the running app, where a probe 18 px from a peak's centre already returned
 * nothing. Apple's minimum is 44 pt, so half of that is the floor.
 */
export const COARSE_TAP_PADDING_PX = 22;

/**
 * Zero for a mouse, {@link COARSE_TAP_PADDING_PX} for a finger.
 *
 * A mouse pointer really is one pixel and padding it would make a click select a summit
 * the cursor is visibly not over — so this is a touch accommodation, not a global one.
 */
export function tapPadding(): number {
  return isCoarsePointer() ? COARSE_TAP_PADDING_PX : 0;
}

function screenXY(point: PointLike): { x: number; y: number } {
  return Array.isArray(point) ? { x: point[0], y: point[1] } : { x: point.x, y: point.y };
}

function pointCoordinates(feature: MapGeoJSONFeature): [number, number] | null {
  const geometry = feature.geometry;
  if (geometry?.type !== 'Point') return null;
  const [lng, lat] = geometry.coordinates;
  return typeof lng === 'number' && typeof lat === 'number' ? [lng, lat] : null;
}

function toHit(feature: MapGeoJSONFeature): PeakHit {
  return { properties: feature.properties as PeakProperties, lngLat: pointCoordinates(feature) };
}

/**
 * The hit whose summit renders closest to the tap.
 *
 * Not `hits[0]`: `queryRenderedFeatures` returns features in render order, which for a
 * symbol layer is label placement order and has nothing to do with the tap. Measured in
 * the running app, a box query near Ben Chonzie returned Ben Lawers first — so taking the
 * first would open the wrong summit precisely when two are close enough to need the box.
 */
function nearest(map: MLMap, hits: MapGeoJSONFeature[], x: number, y: number): MapGeoJSONFeature {
  let best = hits[0];
  let bestDistance = Infinity;

  for (const hit of hits) {
    const coordinates = pointCoordinates(hit);
    // A feature with no usable geometry cannot be measured, so it can only win by being
    // the sole candidate — which `best` already covers.
    if (!coordinates) continue;
    const projected = map.project(coordinates);
    const distance = (projected.x - x) ** 2 + (projected.y - y) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = hit;
    }
  }

  return best;
}

/**
 * The summit at a screen point, or null if none is there.
 *
 * Queries only once the layer exists: `queryRenderedFeatures` *throws* on an unknown
 * layer id rather than returning nothing. The peaks layer is added on the map's `load`
 * event, but pointer handlers are live from construction — so any mouse movement before
 * load (or after a style reload drops them) would otherwise raise "The layer
 * 'peaks-symbol' does not exist in the map's style and cannot be queried for features".
 *
 * @param paddingPx half-width of the search box. Defaults to {@link tapPadding}; pass an
 *   explicit value to override the pointer-type heuristic.
 */
export function peakAt(map: MLMap, point: PointLike, paddingPx = tapPadding()): PeakHit | null {
  if (!map.getLayer(PEAKS_LAYER_ID)) return null;
  const layers = [PEAKS_LAYER_ID];

  // A mouse queries the bare point, exactly as before — no box, and so no projection work
  // and no chance of selecting something the cursor is not on.
  if (paddingPx <= 0) {
    const hits = map.queryRenderedFeatures(point, { layers });
    return hits.length > 0 ? toHit(hits[0]) : null;
  }

  const { x, y } = screenXY(point);
  const hits = map.queryRenderedFeatures(
    [
      [x - paddingPx, y - paddingPx],
      [x + paddingPx, y + paddingPx],
    ],
    { layers },
  );
  if (hits.length === 0) return null;

  return toHit(nearest(map, hits, x, y));
}
