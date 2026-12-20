import type { LayerSpecification } from 'maplibre-gl';
import { parseHex } from '../overlays/terrain-features';
import type { Theme } from '../ui/theme';
import { mapInk, type MapInk } from './flavor';

// Tree symbols scattered over woodland once you are close enough to walk it, as a paper
// hill map prints them.
//
// The green tint alone does not say "trees": upstream paints `landuse=forest` in the same
// green as a park, a nature reserve or a golf course (`park_b`, @protomaps/basemaps
// base_layers.ts at 5.7.2), so a conifer plantation and a town park looked the same. The
// trees answer what a walker is asking of that green: is there tree cover here, and so
// shelter, no view, and maybe no way through off the path.
//
// Both OSM tags count. The basemap keeps `natural=wood` as `kind: "wood"` and
// `landuse=forest` as `kind: "forest"` (decoded from scotland-basemap.pmtiles, 2026-12-20:
// Galloway's forests are almost all `forest`, Glen Affric's pinewoods mostly `wood`), and
// carries nothing else on them — no `leaf_type` — so one tree stands for every kind.

/** Tile edge in CSS px. The image is rendered at PIXEL_RATIO times this. */
const TILE_SIZE = 28;
const PIXEL_RATIO = 2;
/** Samples per pixel edge, for antialiasing without a canvas. */
const SUPERSAMPLE = 4;

/**
 * Where each tree stands in the tile, in CSS px: two trees, half a tile apart each way, so
 * the pattern tiles as a staggered (brick) grid. A square grid reads as wallpaper; the
 * stagger reads as a scatter while staying even, with no clumps or holes.
 */
const TREES: ReadonlyArray<readonly [number, number]> = [
  [7, 7],
  [21, 21],
];

/** Tree shape, in CSS px from the tree's position: a round crown on a short trunk. */
const CROWN_RADIUS = 2.6;
const CROWN_CENTRE_Y = -1.2;
const TRUNK_HALF_WIDTH = 0.5;
const TRUNK_BOTTOM_Y = 3.4;

/** The basemap `landuse` kinds that are woodland (see the header). */
export const WOODLAND_KINDS = ['wood', 'forest'] as const;

/** From z14 — about 1:35 000 on a phone — full strength by z15. Below that a tree is mud. */
export const WOODLAND_TREES_MIN_ZOOM = 14;

/** Image id per theme: a theme swap replaces the style, and the two patterns differ in ink. */
export function treePatternId(theme: Theme): string {
  return `ratmap-trees-${theme}`;
}

/** Whether a point (CSS px, tile-relative) falls on any tree, wrapping at the tile edge. */
function onTree(x: number, y: number): boolean {
  for (const [tx, ty] of TREES) {
    for (const ox of [-TILE_SIZE, 0, TILE_SIZE]) {
      for (const oy of [-TILE_SIZE, 0, TILE_SIZE]) {
        const dx = x - (tx + ox);
        const dy = y - (ty + oy);
        if (Math.hypot(dx, dy - CROWN_CENTRE_Y) <= CROWN_RADIUS) return true;
        if (Math.abs(dx) <= TRUNK_HALF_WIDTH && dy >= 0 && dy <= TRUNK_BOTTOM_Y) return true;
      }
    }
  }
  return false;
}

/**
 * RGBA pixels for the seamlessly tiling tree pattern, in the theme's tree ink. Built by
 * hand rather than on a canvas so it needs no DOM and is the same bytes everywhere (see
 * stippleImage). Straight (not premultiplied) alpha, as addImage expects.
 */
export function treePatternImage(ink: MapInk): { width: number; height: number; data: Uint8ClampedArray } {
  const [r, g, b] = parseHex(ink.woodTree);
  const px = TILE_SIZE * PIXEL_RATIO;
  const data = new Uint8ClampedArray(px * px * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const u = (x + (sx + 0.5) / SUPERSAMPLE) / PIXEL_RATIO;
          const v = (y + (sy + 0.5) / SUPERSAMPLE) / PIXEL_RATIO;
          if (onTree(u, v)) covered++;
        }
      }
      if (covered === 0) continue;
      const at = (y * px + x) * 4;
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = Math.round((covered / samples) * 255);
    }
  }
  return { width: px, height: px, data };
}

/** The tree pattern for a missing image id, or null if the id is not one of ours. */
export function treePatternFor(id: string): ReturnType<typeof treePatternImage> | null {
  for (const theme of ['light', 'dark'] as const) {
    if (id === treePatternId(theme)) return treePatternImage(mapInk(theme));
  }
  return null;
}

/**
 * The tree pattern over the basemap's woodland, laid directly over the landuse fills, so
 * the contours, paths and roads all draw over it. Part of the basemap's own layer set, so
 * every downloaded region's copy gets it too (region-layers.ts); the image comes from the
 * missing-image resolver (map-images.ts), which survives every style replacement.
 */
export function woodlandTreesLayer(source: string, theme: Theme): LayerSpecification {
  return {
    id: 'landuse_wood_trees',
    type: 'fill',
    source,
    'source-layer': 'landuse',
    minzoom: WOODLAND_TREES_MIN_ZOOM,
    filter: ['in', ['get', 'kind'], ['literal', [...WOODLAND_KINDS]]],
    paint: {
      'fill-pattern': treePatternId(theme),
      'fill-opacity': ['interpolate', ['linear'], ['zoom'], WOODLAND_TREES_MIN_ZOOM, 0, WOODLAND_TREES_MIN_ZOOM + 1, 1],
    },
  };
}

/** Legend swatch: the woodland green with three trees on it, in the map's own inks. */
export function woodlandSwatch(ink: MapInk): string {
  const tree = (x: number, y: number) =>
    `<circle cx="${x}" cy="${y - 1.2}" r="3"/><rect x="${x - 0.6}" y="${y}" width="1.2" height="4"/>`;
  return (
    `<svg viewBox="0 0 40 24"><rect x="2" y="3" width="36" height="18" rx="3" fill="${ink.woodGround}"/>` +
    `<g fill="${ink.woodTree}">${tree(10, 10)}${tree(20, 15)}${tree(30, 10)}</g></svg>`
  );
}
