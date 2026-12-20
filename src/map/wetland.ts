import type { FilterSpecification, LayerSpecification } from 'maplibre-gl';
import type { Theme } from '../ui/theme';
import { mapInk, type MapInk } from './flavor';
import { drawImage, onStroke, onTiledMark, type HandDrawnImage } from './hand-drawn';

// Bog and marsh: tufts of rush over a faint wash of the water colour. It answers what a
// walker asks of a stretch of open hill before leaving the path: will it be wet underfoot,
// and slow.
//
// The basemap carries OSM `natural=wetland` as `kind: "wetland"` in its `landuse` layer
// (decoded from scotland-basemap.pmtiles, 2026-12-20: 44 areas in 90 z14 tiles, most in
// the Flow Country and Torridon), but upstream's style leaves it out of every fill, so it
// was drawn as nothing at all. Nothing else rides on it — no `wetland=bog|marsh` — so one
// symbol stands for every kind of wet ground.
//
// **Coverage is partial**, like the scree's: Rannoch Moor, as wet as anywhere in Scotland,
// came back with a single area. No tufts does not mean dry ground.

/** Tile edge in CSS px. */
const TILE_SIZE = 22;

/** Two tufts per tile, staggered like the trees (woodland.ts), so it reads as a scatter. */
const TUFTS: ReadonlyArray<readonly [number, number]> = [
  [5.5, 7],
  [16.5, 18],
];

const STROKE = 0.45;
/** One tuft at (dx, dy) from its foot: a level line with three blades fanning up from it. */
function onTuft(dx: number, dy: number): boolean {
  return (
    onStroke(dx, dy, [-3.2, 0], [3.2, 0], STROKE) ||
    onStroke(dx, dy, [0, 0], [0, -3.2], STROKE) ||
    onStroke(dx, dy, [-0.9, 0], [-2.3, -2.4], STROKE) ||
    onStroke(dx, dy, [0.9, 0], [2.3, -2.4], STROKE)
  );
}

/** How strongly the water colour is washed over wet ground: enough to show its edge. */
export const WETLAND_WASH_OPACITY = 0.3;

/** From z13: the tufts need the room, and a bog is a thing you plan a line round. */
export const WETLAND_MIN_ZOOM = 13;

export function wetlandPatternId(theme: Theme): string {
  return `ratmap-wetland-${theme}`;
}

export function wetlandPatternImage(ink: MapInk): HandDrawnImage {
  return drawImage(TILE_SIZE, TILE_SIZE, ink.wetlandMark, (x, y) => onTiledMark(x, y, TILE_SIZE, TUFTS, onTuft));
}

/** The wetland pattern for a missing image id, or null if the id is not one of ours. */
export function wetlandPatternFor(id: string): HandDrawnImage | null {
  for (const theme of ['light', 'dark'] as const) {
    if (id === wetlandPatternId(theme)) return wetlandPatternImage(mapInk(theme));
  }
  return null;
}

/**
 * The wash, then the tufts over it: two layers, since one fill cannot carry both a colour
 * and a pattern. Among the landuse fills, so contours, paths and roads draw over them.
 */
export function wetlandLayers(source: string, theme: Theme): LayerSpecification[] {
  const ink = mapInk(theme);
  const base = {
    type: 'fill' as const,
    source,
    'source-layer': 'landuse',
    minzoom: WETLAND_MIN_ZOOM,
    filter: ['==', ['get', 'kind'], 'wetland'] as FilterSpecification,
  };
  const fadeIn = (to: number) => ['interpolate', ['linear'], ['zoom'], WETLAND_MIN_ZOOM, 0, WETLAND_MIN_ZOOM + 1, to];
  return [
    {
      ...base,
      id: 'landuse_wetland',
      paint: { 'fill-color': ink.wetlandWash, 'fill-opacity': fadeIn(WETLAND_WASH_OPACITY) },
    } as LayerSpecification,
    {
      ...base,
      id: 'landuse_wetland_tufts',
      paint: { 'fill-pattern': wetlandPatternId(theme), 'fill-opacity': fadeIn(1) },
    } as LayerSpecification,
  ];
}

/** Legend swatch: the wash with two tufts on it, in the map's own inks. */
export function wetlandSwatch(ink: MapInk): string {
  const tuft = (x: number, y: number) =>
    `<path d="M${x - 4},${y} H${x + 4} M${x},${y} V${y - 4} M${x - 1.1},${y} L${x - 2.9},${y - 3} M${x + 1.1},${y} L${x + 2.9},${y - 3}"/>`;
  return (
    `<svg viewBox="0 0 40 24"><rect x="2" y="3" width="36" height="18" rx="3" fill="${ink.wetlandWash}" fill-opacity="${WETLAND_WASH_OPACITY}"/>` +
    `<g fill="none" stroke="${ink.wetlandMark}" stroke-width="1" stroke-linecap="round">${tuft(12, 11)}${tuft(28, 17)}</g></svg>`
  );
}
