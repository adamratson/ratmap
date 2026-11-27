import type { ExpressionSpecification, Map as MLMap } from 'maplibre-gl';
import { MAP_FONTS, type MapInk } from '../map/flavor';

// Named walking routes: the West Highland Way, the GR and Wanderland routes, the E-paths.
// OSM route relations, which neither the Protomaps basemap nor
// our paths artifact carries, so they ride on their own artifact,
// `<region>-routes-1.pmtiles`, built by infra/scripts/build-routes.sh and cut per region
// like the huts (C16).
//
// Each feature is a route's ways joined end to end (infra/scripts/tools/cmd/normalize-routes),
// each way drawn as the most important route it is on: `network`, OSM's level — iwn, nwn
// or rwn — and `name`, the route's name, its parent trail's for a stage, or its ref where
// it has no name (Italy's CAI trails are numbered rather than named).
//
// **No local routes.** OSM does not say whether a local route is waymarked, and the tint
// says it is. In Cumbria 62 of 106 local routes were written-up walks copied from websites
// — the National Trust's "…, North Lakes Outdoors" walks among them — and Switzerland's
// 25,032 its whole signposted network, which the paths already draw. normalize-routes
// leaves them out (keeping a stage tagged local as the longer route it is part of), and
// this filters them too, for regions downloaded before it did (2026-11-27).
//
// **The level is OSM's, and means different things in different countries.** Montenegro
// tags its numbered trails national, Norway most of its routes regional. So the map does
// not draw a national route as more important than a regional one: nothing a walker could
// rely on would back that up.
//
// Each part answers one question, the same way at every zoom:
//
//   - **Where does it go?** National and regional routes are drawn as paths from z10, in
//     the path ink, two zooms before the rest of the network (the paths archive starts at
//     z12): the paths worth seeing while choosing a walk. Under the roads, so a stretch
//     along a road is the road. They hand over to the paths themselves at z12.
//   - **Is this path waymarked, and which way does the route go at a junction?** From z12,
//     a pale tint round the path, wider than the SAC grade band so a graded path on a route
//     shows both. Not below z12: there every path drawn is a route, and the tint would say
//     nothing.
//   - **What do the signs call it?** The name along the line.
//
// There were OS-style diamonds on national routes. They told a walker nothing the name did
// not, appeared from z8 with no path under them, and at z14 were 13 px marks every 21 px
// along a 1.4 px path, drawn over the roads (2026-11-27). Gone.
//
// The tint is not a line beside the path: a route's ways run in whatever direction each
// was mapped, so an offset line would swap sides at every join. And not translucent:
// MapLibre draws every join of a line as its own fan, and where a path's vertices crowd
// together the overlapping fans of a translucent line built up into dark starbursts (seen
// along the West Highland Way at z12, 2026-11-18). So the tint is opaque, and lies under
// the hillshade and contours, which still read across it.

export const ROUTES_SOURCE_LAYER = 'routes';

export const ROUTES_LEGEND = {
  label: 'National or regional route',
  note: 'Long-distance and regional trails such as the West Highland Way or the GR routes. Drawn as paths from zoom 10, before the rest of the network; tinted from zoom 12.',
} as const;

/** The OSM levels drawn: international, national and regional. */
export const ROUTE_NETWORKS = ['iwn', 'nwn', 'rwn'] as const;

/** From z10: national and regional routes, drawn as paths. */
export const ROUTES_MIN_ZOOM = 10;

/** Where the paths archive starts (build-paths.sh's -Z12): the routes become a tint round them. */
const TINT_ZOOM = 12;

export function routesLineLayerId(sourceId: string): string {
  return `${sourceId}-line`;
}

export function routesPathLayerId(sourceId: string): string {
  return `${sourceId}-path`;
}

export function routesLabelLayerId(sourceId: string): string {
  return `${sourceId}-labels`;
}

const drawn: ExpressionSpecification = ['in', ['get', 'network'], ['literal', ROUTE_NETWORKS]];

/**
 * The tint round the path from z12, the national and regional routes drawn as paths at
 * z10-11, and the names along them.
 *
 * Each goes before its own anchor: the tint before `beforeLine`, under everything drawn over
 * the ground; the paths before `beforePath`, over the relief and water but under the roads;
 * the names before `beforeLabels`, with the region's other text. Names from z11.
 */
export function addRoutesLayers(
  map: MLMap,
  sourceId: string,
  {
    minzoom,
    ink,
    beforeLine,
    beforePath,
    beforeLabels,
  }: { minzoom: number; ink: MapInk; beforeLine?: string; beforePath?: string; beforeLabels?: string },
): void {
  const base = { source: sourceId, 'source-layer': ROUTES_SOURCE_LAYER };

  map.addLayer(
    {
      ...base,
      id: routesLineLayerId(sourceId),
      type: 'line',
      minzoom: Math.max(TINT_ZOOM, minzoom),
      filter: drawn,
      layout: {
        // Butt, not round: a route is many ways end to end, and round caps overlap at every
        // join. Butt ends meet flush.
        'line-cap': 'butt',
        'line-join': 'round',
      },
      paint: {
        'line-color': ink.walkRouteTint,
        // Wider than the SAC band (SAC_BAND_WIDTH, on the same exponential curve), so a ring
        // of the tint shows outside the grade: at 1.2x the band's old width it was under
        // 2 px a side at z14.5 and lost against the band.
        'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], TINT_ZOOM, 9, 16, 23],
      },
    },
    beforeLine,
  );

  // National and regional routes as paths at z10-11, in the paths' own ink and dash
  // (addPathLayers in src/regions/region-layers.ts), thinning to their z12 width so the
  // hand-over to the paths archive does not show. No casing: the paths have none below
  // z14.
  map.addLayer(
    {
      ...base,
      id: routesPathLayerId(sourceId),
      type: 'line',
      minzoom: Math.max(ROUTES_MIN_ZOOM, minzoom),
      maxzoom: TINT_ZOOM,
      filter: drawn,
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': ink.pathLine,
        'line-width': ['interpolate', ['linear'], ['zoom'], ROUTES_MIN_ZOOM, 0.8, TINT_ZOOM, 1],
        'line-dasharray': [2.5, 1.5],
      },
    },
    beforePath,
  );

  map.addLayer(
    {
      ...base,
      id: routesLabelLayerId(sourceId),
      type: 'symbol',
      minzoom: Math.max(11, minzoom),
      filter: ['all', drawn, ['has', 'name']],
      layout: {
        'text-field': ['get', 'name'],
        'text-font': [MAP_FONTS.medium],
        'text-size': 10.5,
        'text-letter-spacing': 0.04,
        'symbol-placement': 'line',
        'symbol-spacing': 400,
        // 60, as for the grade and contour labels: at 45 a trail's switchbacks rejected
        // nearly every placement (the West Highland Way unnamed from z11 to z13 over
        // Kinlochleven, 2026-11-18).
        'text-max-angle': 60,
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': ink.walkRouteText,
        'text-halo-color': ink.labelHalo,
        'text-halo-width': 1.6,
      },
    },
    beforeLabels,
  );
}

/** A route as a legend swatch, in the inks the map uses: a path in its tint. */
export function routeSwatch(ink: MapInk): string {
  return (
    '<svg viewBox="0 0 40 24">' +
    `<line x1="3" y1="12" x2="37" y2="12" stroke="${ink.walkRouteTint}" stroke-width="9" stroke-linecap="butt"/>` +
    `<line x1="3" y1="12" x2="37" y2="12" stroke="${ink.pathCasing}" stroke-width="3.5" stroke-linecap="round"/>` +
    `<line x1="3" y1="12" x2="37" y2="12" stroke="${ink.pathLine}" stroke-width="1.5" stroke-dasharray="4 3"/>` +
    '</svg>'
  );
}
