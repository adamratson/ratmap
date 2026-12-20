import type { LayerSpecification } from 'maplibre-gl';
import type { Theme } from '../ui/theme';
import { mapInk, type MapInk } from './flavor';
import { drawImage, onTiledMark, type HandDrawnImage } from './hand-drawn';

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

/** Tile edge in CSS px. */
const TILE_SIZE = 28;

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

/** One tree, at (dx, dy) CSS px from where it stands. */
function onTree(dx: number, dy: number): boolean {
  if (Math.hypot(dx, dy - CROWN_CENTRE_Y) <= CROWN_RADIUS) return true;
  return Math.abs(dx) <= TRUNK_HALF_WIDTH && dy >= 0 && dy <= TRUNK_BOTTOM_Y;
}

/** RGBA pixels for the seamlessly tiling tree pattern, in the theme's tree ink. */
export function treePatternImage(ink: MapInk): HandDrawnImage {
  return drawImage(TILE_SIZE, TILE_SIZE, ink.woodTree, (x, y) => onTiledMark(x, y, TILE_SIZE, TREES, onTree));
}

/** The tree pattern for a missing image id, or null if the id is not one of ours. */
export function treePatternFor(id: string): HandDrawnImage | null {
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
