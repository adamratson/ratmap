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

/**
 * Tile edge in CSS px, at a whole zoom. MapLibre stretches a fill pattern with the map up
 * to the next whole zoom, so trees and gaps alike are up to twice this on screen.
 */
const TILE_SIZE = 112;

/**
 * Where each tree stands in the tile, in CSS px: four, each 55 to 61 px from its nearest
 * neighbours (across the tile's edges too), and no two in line, so it reads as a scatter
 * rather than a grid.
 *
 * Few and large on purpose. They were 2.6 px crowns every 20 px, eight times as many, and
 * a wooded hillside became a screen of dots over its own contours and paths. The green
 * fill already shows where the wood ends; the trees only have to say what the green is.
 */
const TREES: ReadonlyArray<readonly [number, number]> = [
  [24, 30],
  [82, 18],
  [44, 88],
  [98, 72],
];

/** Tree shape, in CSS px from the tree's position: a round crown on a short trunk. */
const CROWN_RADIUS = 4.2;
const CROWN_CENTRE_Y = -2;
const TRUNK_HALF_WIDTH = 0.8;
const TRUNK_BOTTOM_Y = 5.5;

/** The basemap `landuse` kinds that are woodland (see the header). */
export const WOODLAND_KINDS = ['wood', 'forest'] as const;

/** Fading in from z13, where the contours and car parks start, to full strength by z14. */
export const WOODLAND_TREES_MIN_ZOOM = 13;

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

/** Legend swatch: the woodland green with two trees on it, in the map's own inks. */
export function woodlandSwatch(ink: MapInk): string {
  const tree = (x: number, y: number) =>
    `<circle cx="${x}" cy="${y - 2}" r="4.2"/><rect x="${x - 0.8}" y="${y}" width="1.6" height="5.5"/>`;
  return (
    `<svg viewBox="0 0 40 24"><rect x="2" y="3" width="36" height="18" rx="3" fill="${ink.woodGround}"/>` +
    `<g fill="${ink.woodTree}">${tree(13, 11)}${tree(27, 13)}</g></svg>`
  );
}
