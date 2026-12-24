import type { Region, RegionArtifact } from './manifest';

// Which of a region's files routes are worked out from. On its own, away from manifest.ts,
// because the router asks and has no use for the rest of it: fetching, or a window.

/**
 * Archives the router reads and the map never draws (src/routes/router.ts): the walkable
 * network of a region whose basemap stops short of the router's zoom, and the restricted
 * ways open on foot. Both reach z15 whatever the map does.
 */
const ROUTING_ONLY_KINDS = new Set(['network', 'access']);

export function isRoutingOnly(artifact: Pick<RegionArtifact, 'kind'>): boolean {
  return ROUTING_ONLY_KINDS.has(artifact.kind);
}

/** The zoom routes are worked out at, the deepest a region's basemap is cut to. */
export const ROUTING_ZOOM = 15;

/**
 * Whether a region's files hold a path network to route over: a basemap that reaches the
 * router's zoom, or the network as a file of its own. The largest regions' basemaps stop at
 * z13 or z14 to keep the download down, and until 2026-12-24 had neither.
 *
 * A basemap with no zoom recorded, from an older manifest, is taken at its word.
 */
export function hasPathNetwork(region: Region): boolean {
  return region.artifacts.some(
    ({ kind, maxzoom }) => kind === 'network' || (kind === 'basemap' && (maxzoom ?? ROUTING_ZOOM) >= ROUTING_ZOOM),
  );
}
