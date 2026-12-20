import type { LayerSpecification } from 'maplibre-gl';
import type { Theme } from '../ui/theme';
import { mapInk, type MapInk } from './flavor';
import { drawImage, type HandDrawnImage } from './hand-drawn';

// Cliffs: a line along the top edge with teeth hanging down the drop, as a paper hill map
// draws a crag. Without them the map said nothing about a crag beyond the contours, and at
// a 10 m interval a 15 m crag can fall between two lines.
//
// The basemap already carries them: Protomaps keeps OSM `natural=cliff` ways as lines in
// its `earth` layer, `kind: "cliff"`, from z13 (decoded from scotland-basemap.pmtiles,
// 2026-12-20: 159 in 90 z14 tiles of the Highlands and Islands, densest on the Cuillin).
// Upstream's style draws nothing from them.
//
// **Which side the teeth go.** OSM draws a cliff with the drop on the right of the way.
// Checked on 2026-12-20 that both halves hold:
// - The tiles keep the way's direction. 189 cliff lines in 12 areas of Scotland matched
//   their OSM ways vertex by vertex, none reversed (scotland-latest.osm.pbf).
// - The mapping is mostly right. 2442 of 2662 Cumbrian cliff ways (92%) have the lower
//   ground on their right, 40 m out either side on the 23 m Mapterhorn DEM. The rest are
//   crags too small for the DEM and ways drawn backwards; a backwards way puts its teeth
//   uphill, which nothing here can tell from the tiles.

/** One tooth's spacing along the line, in CSS px. */
const PATTERN_LENGTH = 6;
/**
 * The pattern's height across the line, in CSS px. The spine runs down its middle, over the
 * cliff's own geometry, and the teeth fill one half, so the line's width must be this at
 * full size (see {@link cliffLayer}).
 */
const PATTERN_WIDTH = 10;
const MID = PATTERN_WIDTH / 2;
const SPINE_HALF_WIDTH = 0.8;
const TOOTH_LENGTH = 4;
const TOOTH_BASE_HALF_WIDTH = 1.1;

/**
 * Which half of the image MapLibre lays on the right of the line's direction. The line
 * pattern shader reads the image's rows from the line's normal (`y = 0.5 * v_normal.y +
 * 0.5`, line_pattern.fragment.glsl at 6.20.0); which way the normal points is the line
 * bucket's business, so this was settled on screen rather than reasoned out: with the
 * teeth in the bottom half, a line drawn west to east grew them on its north side, its
 * left. e2e/cliffs.spec.ts draws one each way and keeps it so.
 */
const DROP_SIDE: 'top' | 'bottom' = 'top';

export const CLIFF_MIN_ZOOM = 13;

export function cliffPatternId(theme: Theme): string {
  return `ratmap-cliff-${theme}`;
}

/** Whether (x, y), CSS px across one pattern repeat, is on the spine or the tooth. */
function onCliff(x: number, y: number): boolean {
  if (Math.abs(y - MID) <= SPINE_HALF_WIDTH) return true;
  // Distance down the drop from the spine; a tooth tapers from its base to a point.
  const down = DROP_SIDE === 'bottom' ? y - MID : MID - y;
  if (down < 0 || down > TOOTH_LENGTH) return false;
  return Math.abs(x - PATTERN_LENGTH / 2) <= TOOTH_BASE_HALF_WIDTH * (1 - down / TOOTH_LENGTH);
}

export function cliffPatternImage(ink: MapInk): HandDrawnImage {
  return drawImage(PATTERN_LENGTH, PATTERN_WIDTH, ink.cliff, onCliff);
}

/** The cliff pattern for a missing image id, or null if the id is not one of ours. */
export function cliffPatternFor(id: string): HandDrawnImage | null {
  for (const theme of ['light', 'dark'] as const) {
    if (id === cliffPatternId(theme)) return cliffPatternImage(mapInk(theme));
  }
  return null;
}

/**
 * The cliff layer. A line pattern is scaled to the line's width, so the width is what
 * sizes the teeth: 70% at z13, full size by z15. Drawn over the ground, the contours
 * included, but under every road and path (landuse.ts puts it just above the water).
 */
export function cliffLayer(source: string, theme: Theme): LayerSpecification {
  return {
    id: 'earth_cliffs',
    type: 'line',
    source,
    'source-layer': 'earth',
    minzoom: CLIFF_MIN_ZOOM,
    // The earth layer is mostly land polygons; a line layer would outline every one.
    filter: [
      'all',
      ['==', ['get', 'kind'], 'cliff'],
      ['in', ['geometry-type'], ['literal', ['LineString', 'MultiLineString']]],
    ],
    layout: { 'line-join': 'round' },
    paint: {
      'line-pattern': cliffPatternId(theme),
      'line-width': ['interpolate', ['linear'], ['zoom'], CLIFF_MIN_ZOOM, PATTERN_WIDTH * 0.7, 15, PATTERN_WIDTH],
    },
  };
}

/** Legend swatch: the cliff line across, teeth hanging below it, in the map's own ink. */
export function cliffSwatch(ink: MapInk): string {
  const teeth = [8, 14, 20, 26, 32]
    .map((x) => `<path d="M${x - 1.4},11 L${x + 1.4},11 L${x},16 Z"/>`)
    .join('');
  return (
    `<svg viewBox="0 0 40 24"><g fill="${ink.cliff}">` +
    `<rect x="4" y="10" width="32" height="1.8" rx="0.9"/>${teeth}</g></svg>`
  );
}
