import type { ExpressionSpecification, Map as MLMap, SymbolLayerSpecification } from 'maplibre-gl';
import { parseHex } from '../overlays/terrain-features';
import type { Theme } from '../ui/theme';
import { MAP_FONTS, mapInk, type MapInk } from './flavor';

// Car parks. On a hill map these are trailheads: where a walk starts is usually where the
// car is left. They ride on their own artifact, `<region>-parking-1.pmtiles`, built from
// OSM `amenity=parking` by infra/scripts/build-parking.sh and cut per region (C16).
//
// They used to come from the basemap, where Protomaps keeps them as `kind: "parking"` in
// `pois`. It keeps too few. Over the central Lake District its z15 tiles held 79 of 81 named
// public car parks but only 51 of 241 unnamed ones, and 25 of the 181 unnamed areas under
// 500 m² — the laybys and trailhead lots walks actually start from — and its z13 tiles held
// 8 car parks in all (measured against the england-north-west basemap, 2026-10-28). The
// artifact carries all 540 there, at every zoom from z13; collision does the thinning.
//
// What reaches the tiles is already curated (tools/cmd/normalize-parking): private,
// residents' and permit car parks and lock-up garages are dropped, areas are reduced to one
// point with their size, and customers-only car parks — pubs, hotels — are flagged.

/** Icon edge in CSS px. The image is rendered at PIXEL_RATIO times this. */
const ICON_SIZE = 16;
const PIXEL_RATIO = 2;
/** Samples per pixel edge, for antialiasing without a canvas. */
const SUPERSAMPLE = 4;

/** Image id per theme: a theme swap replaces the style, and the two signs differ in ink. */
export function parkingIconId(theme: Theme): string {
  return `ratmap-parking-${theme}`;
}

/**
 * Which part of the sign a point (in image px, 0..px) falls in: outside it, the rim, the
 * letter, or the blue field. The letter is a stem plus a half-ring bowl joined by two bars,
 * so it needs no font — glyphs are SDF and MapLibre will not put text inside an icon box.
 */
function signPart(x: number, y: number, px: number): 'none' | 'rim' | 'glyph' | 'field' {
  const s = px / 32; // Geometry below is laid out on a 32-unit grid.
  const u = x / s;
  const v = y / s;

  // Rounded square, radius 6, with a 2-unit rim. `inside` is the distance to its edge
  // (the standard rounded-box distance, negated so positive is inside).
  const r = 6;
  const qx = Math.abs(u - 16) - (16 - r);
  const qy = Math.abs(v - 16) - (16 - r);
  const inside = r - Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - Math.min(Math.max(qx, qy), 0);
  if (inside < 0) return 'none';
  if (inside < 2) return 'rim';

  // "P": stem x 10..14, y 7..25; bowl centred (16.5, 12.5), radii 1.5..5.5, right half
  // only, joined to the stem by bars at the top and bottom of the bowl.
  const stem = u >= 10 && u <= 14 && v >= 7 && v <= 25;
  const d = Math.hypot(u - 16.5, v - 12.5);
  const bowl = u >= 16.5 && d >= 1.5 && d <= 5.5;
  const bars = u >= 14 && u <= 16.5 && ((v >= 7 && v <= 11) || (v >= 14 && v <= 18));
  return stem || bowl || bars ? 'glyph' : 'field';
}

/**
 * RGBA pixels for the parking sign: the road-sign white "P" on a blue square, ringed in the
 * theme's halo so it holds over hillshade and woodland. Built by hand rather than on a
 * canvas so it needs no DOM and is the same bytes everywhere (see stippleImage).
 */
export function parkingImage(ink: MapInk): { width: number; height: number; data: Uint8ClampedArray } {
  const colors = {
    rim: parseHex(ink.parkingRim),
    glyph: parseHex(ink.parkingGlyph),
    field: parseHex(ink.parkingFill),
  };
  const px = ICON_SIZE * PIXEL_RATIO;
  const data = new Uint8ClampedArray(px * px * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const part = signPart(x + (sx + 0.5) / SUPERSAMPLE, y + (sy + 0.5) / SUPERSAMPLE, px);
          if (part === 'none') continue;
          const [cr, cg, cb] = colors[part];
          r += cr;
          g += cg;
          b += cb;
          covered++;
        }
      }
      if (covered === 0) continue;
      // Straight (not premultiplied) alpha, as addImage expects: the colour is the mean of
      // the covered samples, the alpha is how many were covered.
      const at = (y * px + x) * 4;
      data[at] = Math.round(r / covered);
      data[at + 1] = Math.round(g / covered);
      data[at + 2] = Math.round(b / covered);
      data[at + 3] = Math.round((covered / samples) * 255);
    }
  }
  return { width: px, height: px, data };
}

/**
 * Supply the parking sign whenever a style asks for it. The layer lives in the basemap's
 * own layer set — the global style and every downloaded region's copy — so the image has
 * to survive every style replacement; a missing-image resolver covers each one without
 * the theme swap or region restore having to remember (the map hands it to every new
 * style, style.ts at 6.20.0). Register once.
 *
 * A resolver, not a `styleimagemissing` listener: since MapLibre 6 that event fires only
 * after the tile's images have been gathered (image_manager.ts), so a sign added from it
 * misses the tile that asked and car parks would draw without one.
 */
export function supplyParkingIcons(map: MLMap): void {
  map.setMissingStyleImageResolver((id) => {
    for (const theme of ['light', 'dark'] as const) {
      if (id === parkingIconId(theme) && !map.hasImage(id)) {
        map.addImage(id, parkingImage(mapInk(theme)) as never, { pixelRatio: PIXEL_RATIO });
      }
    }
  });
}

/** Layer name inside `<region>-parking-1.pmtiles`, set by infra/scripts/build-parking.sh. */
export const PARKING_SOURCE_LAYER = 'parking';

/** From z13, the parking archive's own floor (build-parking.sh's -Z13). */
export const PARKING_MIN_ZOOM = 13;

export function parkingLayerId(sourceId: string): string {
  return `${sourceId}-symbols`;
}

/**
 * The car park symbol layer: the sign from z13, its name beside it from z15, thinned
 * where they crowd by the room kept round each (`icon-padding`).
 *
 * Placement order when signs collide, first to last: named car parks, as the ones a walk
 * description sends you to; then the rest; customers-only after public within each; and
 * within those, larger first, so at z13 the lot at the head of a valley holds its place
 * over a layby beside it. `size` is the area in m² (0 for a car park mapped as a point),
 * folded into (-1, 0] so it never outranks the steps above it.
 */
export function parkingLayer(sourceId: string, theme: Theme, minzoom: number): SymbolLayerSpecification {
  const ink = mapInk(theme);
  const size: ExpressionSpecification = ['coalesce', ['get', 'size'], 0];
  return {
    id: parkingLayerId(sourceId),
    type: 'symbol',
    source: sourceId,
    'source-layer': PARKING_SOURCE_LAYER,
    minzoom: Math.max(PARKING_MIN_ZOOM, minzoom),
    layout: {
      'icon-image': parkingIconId(theme),
      'icon-size': ['interpolate', ['linear'], ['zoom'], 13, 0.8, 15, 1],
      // Room round each sign, so where car parks crowd — a town centre — collision keeps
      // the first of them (in the order below) and drops the rest, while a lone lot at
      // the head of a valley, with nothing near it, is untouched. At the default 2 px the
      // middle of Andorra la Vella showed about 40 signs at z15. Shrinks as you zoom in,
      // where there is room for more of them.
      'icon-padding': ['interpolate', ['linear'], ['zoom'], 13, 20, 15, 12, 16, 6, 17, 2],
      'symbol-sort-key': [
        '+',
        ['case', ['has', 'name'], 0, 2],
        ['coalesce', ['get', 'customers'], 0],
        ['-', ['/', size, ['+', size, 500]]],
      ],
      'text-field': ['step', ['zoom'], '', 15, ['coalesce', ['get', 'name'], '']],
      'text-font': [MAP_FONTS.regular],
      'text-size': 11,
      'text-max-width': 8,
      'text-offset': [1.1, 0],
      'text-variable-anchor': ['left', 'right'],
      'text-justify': 'auto',
      // A sign with no room for its name still shows; the name never shows without it.
      'text-optional': true,
    },
    paint: {
      'text-color': ink.parkingText,
      'text-halo-color': ink.labelHalo,
      'text-halo-width': 1.4,
    },
  };
}
