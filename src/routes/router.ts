import type { PMTiles } from 'pmtiles';
import { boundsOf, distanceMetres, pathLengthMetres, type Bbox, type LngLat } from './geo';
import { PathGraph, type Costing, type RouteLeg } from './path-graph';
import { decodePathLines, globalToLngLat, tilesForBbox, type PathLine, type TileCoord } from './path-tiles';
import { ACCESS_SOURCE_LAYER, admitRestricted, decodeAccessLines, openToBikes } from './walkable-access';
import type { Region } from '../regions/manifest';
import type { TileSourceRegistry } from '../map/tile-source-registry';

// Turns a downloaded region's basemap archive into a routable network, on the device,
// with the network off.
//
// §4 Phase 4 originally specified Valhalla behind an async cancellable interface. That was
// dropped on 2026-08-23 in favour of routing over the tiles we already ship — see the
// spec's Phase 4 section. The *interface* survives the change unaltered: async, cancellable
// via AbortSignal, and free to fail, because C11 requires waypoint placement to work
// whether or not a route can be computed. Only the implementation behind it moved from a
// server to this file.

/**
 * Zoom the network is read at.
 *
 * The region basemaps are built to z15 and paths appear from z14, so this is the archive's
 * own maximum detail. Reading a lower zoom would drop geometry — planetiler simplifies as
 * it generalises — and a simplified path is a *wrong* path length, which is the number
 * someone uses to decide whether they get back before dark.
 */
export const ROUTING_ZOOM = 15;

/**
 * How far outside the straight line between two waypoints to load the network.
 *
 * The shortest walkable route between two points is routinely nothing like the straight
 * line — a zigzag ascent, a detour to a bridge, a path around a crag. Too tight a box and
 * the router either finds a worse route or none at all, with nothing to indicate the box
 * was the reason.
 */
function padForLeg(from: LngLat, to: LngLat): number {
  return Math.max(1_200, distanceMetres(from, to) * 0.35);
}

/**
 * Tile budget per leg. At z15 and 57°N a tile is about 670 m across, so this covers a
 * box roughly 21 km on a side.
 *
 * A cap rather than an unbounded load: a waypoint dropped on the far side of the country
 * would otherwise try to decode tens of thousands of tiles and hang the app. Exceeding it
 * is reported as an explicit fallback reason, not a silent straight line (C1's principle:
 * never let the user believe they have something they do not).
 */
const MAX_TILES_PER_LEG = 1024;

/** Nothing further than this from a path can be snapped onto the network. */
const MAX_SNAP_M = 250;

export type LegKind = 'snapped' | 'straight';

export interface ComputedLeg {
  coords: LngLat[];
  distanceM: number;
  kind: LegKind;
  /** Named ways the route follows, in order. Empty for a straight leg. */
  wayNames: string[];
  /**
   * Why this leg is straight rather than snapped. Absent when it snapped, and when it was
   * drawn freehand — that one is straight because it was asked to be, not for a reason.
   */
  reason?: string;
  /**
   * Drawn straight on purpose, with snap to paths off. Still `kind: 'straight'`: it is a
   * line across country exactly like a leg that failed to route, and is drawn as one.
   */
  freehand?: true;
  /**
   * The network weighting this leg was routed with, on any leg the router was asked to
   * route — snapped, or fallen back to straight. Absent on a freehand leg and on geometry
   * that came from a file: those are not the router's to route again when the activity
   * changes. Legs saved before cycling existed were all `foot`; route-planner says so
   * when it opens them.
   */
  costing?: Costing;
}

export interface RouteRequest {
  signal?: AbortSignal;
  /** Network weighting. Default `foot`. */
  costing?: Costing;
  /** False to draw the leg as a straight line without consulting the network. Default true. */
  snap?: boolean;
}

export interface OfflineRouterOptions {
  registry: TileSourceRegistry;
  /** The regions whose archives are actually present in OPFS right now. */
  downloadedRegions: () => Region[];
  /**
   * Decoded tiles to keep. Default is the per-leg tile budget: a leg re-routed while a
   * waypoint is dragged reads the same tiles again, and they must all still be here.
   */
  cacheSize?: number;
}

export class OfflineRouter {
  private readonly registry: TileSourceRegistry;
  private readonly downloadedRegions: () => Region[];
  /**
   * Decoded lines by `${filename}[+${access filename}]/${z}/${x}/${y}`. Decoding dominates
   * the cost. The access artifact is part of the key because it changes the answer: the
   * same basemap tile routes over more ways once the region carries one.
   */
  private readonly tileCache = new Map<string, PathLine[]>();
  private readonly cacheSize: number;

  constructor(options: OfflineRouterOptions) {
    this.registry = options.registry;
    this.downloadedRegions = options.downloadedRegions;
    this.cacheSize = options.cacheSize ?? MAX_TILES_PER_LEG;
  }

  /** True when some downloaded region could route between these points. */
  canRoute(from: LngLat, to: LngLat): boolean {
    return this.regionFor(from, to) !== null;
  }

  /**
   * Route one leg.
   *
   * Never rejects for a routing failure — an unroutable leg comes back as a straight one
   * with a reason. C11: a waypoint must commit whether or not the network can be snapped
   * to, or offline editing becomes impossible. The only rejection is cancellation.
   */
  async computeLeg(from: LngLat, to: LngLat, request: RouteRequest = {}): Promise<ComputedLeg> {
    const costing = request.costing ?? 'foot';
    const straight = (reason: string): ComputedLeg => ({
      coords: [from, to],
      distanceM: distanceMetres(from, to),
      kind: 'straight',
      wayNames: [],
      reason,
      costing,
    });

    if (request.snap === false) {
      return {
        coords: [from, to],
        distanceM: distanceMetres(from, to),
        kind: 'straight',
        wayNames: [],
        freehand: true,
      };
    }

    const region = this.regionFor(from, to);
    if (!region) {
      return straight('No downloaded region covers both ends of this leg.');
    }

    const archive = this.archiveFor(region);
    if (!archive) {
      return straight(`${region.name} is listed but its map archive is not loaded.`);
    }

    const bbox = boundsOf([from, to], padForLeg(from, to))!;
    const tiles = tilesForBbox(bbox, ROUTING_ZOOM);
    if (tiles.length > MAX_TILES_PER_LEG) {
      return straight('This leg is too long to route.');
    }

    const graph = await this.buildGraph(archive, region, tiles, costing, request.signal);
    const leg = graph.routeBetween(from, to, { maxSnapM: MAX_SNAP_M, costing });

    if (!leg) {
      return straight('No connected path between these points in the downloaded map.');
    }

    return {
      coords: withEndpoints(from, to, leg),
      // Recomputed over the returned geometry, which includes the two spurs joining the
      // tapped points to where they snapped. Reporting the graph's own figure would
      // under-report every leg by up to the snap radius at each end.
      distanceM: pathLengthMetres(withEndpoints(from, to, leg)),
      kind: 'snapped',
      wayNames: leg.wayNames,
      costing,
    };
  }

  /** Drop cached tiles — call when a region is deleted so stale geometry cannot linger. */
  clearCache(): void {
    this.tileCache.clear();
  }

  /**
   * The downloaded region containing both endpoints.
   *
   * Both, not either: a leg spanning two regions would need a graph stitched across two
   * archives, and half a route is worse than an honest straight line.
   */
  private regionFor(from: LngLat, to: LngLat): Region | null {
    for (const region of this.downloadedRegions()) {
      if (!region.artifacts.some((artifact) => artifact.kind === 'basemap')) continue;
      if (containsPoint(region.bbox, from) && containsPoint(region.bbox, to)) return region;
    }
    return null;
  }

  private archiveFor(region: Region): PMTiles | null {
    const basemap = region.artifacts.find((artifact) => artifact.kind === 'basemap');
    if (!basemap) return null;
    // C3 again: the artifact filename is the registry key, because that is what
    // FileSource.getKey() returns for the OPFS file.
    return this.registry.get(basemap.filename) ?? null;
  }

  /**
   * The region's walkable-access archive (walkable-access.ts), when it has one on disk.
   *
   * Absent on a region downloaded before the artifact existed, or one with no such ways;
   * the router then drops every restricted way, exactly as it always has. Only an archive
   * that reaches the routing zoom counts: build-access.sh tiles it at z15 alone.
   */
  private accessFor(region: Region): { archive: PMTiles; filename: string } | null {
    const artifact = region.artifacts.find((candidate) => candidate.kind === 'access');
    if (!artifact) return null;
    if (typeof artifact.maxzoom === 'number' && artifact.maxzoom < ROUTING_ZOOM) return null;
    const archive = this.registry.get(artifact.filename);
    return archive ? { archive, filename: artifact.filename } : null;
  }

  private async buildGraph(
    archive: PMTiles,
    region: Region,
    tiles: TileCoord[],
    costing: Costing,
    signal?: AbortSignal,
  ): Promise<PathGraph> {
    const basemap = region.artifacts.find((artifact) => artifact.kind === 'basemap')!;
    const access = this.accessFor(region);
    const graph = new PathGraph(4096 * 2 ** ROUTING_ZOOM);

    for (const tile of tiles) {
      // Cancellation is checked per tile rather than per leg: dragging a waypoint fires a
      // new request on every frame, and an abandoned one must stop reading immediately
      // instead of finishing a few hundred tile decodes nobody is waiting for.
      if (signal?.aborted) throw new DOMException('Route cancelled', 'AbortError');

      // The costing is in the key only with an access artifact: that is the one thing it
      // changes about a tile's lines (a bike is let onto fewer restricted ways).
      const source = access ? `${basemap.filename}+${access.filename}:${costing}` : basemap.filename;
      const key = `${source}/${tile.z}/${tile.x}/${tile.y}`;
      const lines =
        this.tileCache.get(key) ??
        (await this.readTile(archive, key, tile, costing, signal, access?.archive));
      for (const line of lines) graph.addLine(line);
    }

    return graph;
  }

  /**
   * Decode one tile's walkable lines, caching only answers that describe the archive.
   *
   * An absent tile is a real answer — most of a mountain region is empty at z15 — and is
   * cached as `[]`. A *failed* read is not. This used to catch everything, AbortError
   * included, and cache the empty result: pmtiles checks the signal between its header,
   * directory and tile reads, so every waypoint drag that cancelled a leg left whichever
   * tile was in flight permanently empty. Later legs then routed around a hole in the
   * network — a detour, or a false "no connected path" — with nothing to say why.
   */
  private async readTile(
    archive: PMTiles,
    key: string,
    tile: TileCoord,
    costing: Costing,
    signal?: AbortSignal,
    access?: PMTiles,
  ): Promise<PathLine[]> {
    let lines: PathLine[];
    try {
      const response = await archive.getZxy(tile.z, tile.x, tile.y, signal);
      lines = response ? decodePathLines(response.data, tile, { keepRestricted: !!access }).lines : [];
      if (access && lines.some((line) => line.restricted)) {
        lines = await this.admitOpen(lines, access, tile, costing, signal);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // An unreadable tile routes as empty for this leg, but is asked again next time.
      return [];
    }

    // Bounded, oldest-first, like the samplers' caches: a session of planning across a
    // region would otherwise hold every tile it ever touched.
    if (this.tileCache.size >= this.cacheSize) {
      const oldest = this.tileCache.keys().next().value;
      if (oldest !== undefined) this.tileCache.delete(oldest);
    }
    this.tileCache.set(key, lines);
    return lines;
  }

  /**
   * Replace each restricted line with the stretches of it the access tile opens — on foot,
   * or for a bike only where it is a right of way that carries one (see openToBikes) — and
   * drop the rest.
   *
   * A failed access read throws like a failed basemap read, so `readTile` does not cache
   * the tile with its restricted ways missing, and asks again next time.
   */
  private async admitOpen(
    lines: PathLine[],
    access: PMTiles,
    tile: TileCoord,
    costing: Costing,
    signal?: AbortSignal,
  ): Promise<PathLine[]> {
    const response = await access.getZxy(tile.z, tile.x, tile.y, signal);
    const open = response
      ? decodeAccessLines(
          response.data,
          tile,
          ACCESS_SOURCE_LAYER,
          costing === 'bicycle' ? openToBikes : undefined,
        )
      : [];
    const world = 4096 * 2 ** tile.z;
    const lat = globalToLngLat((tile.x + 0.5) * 4096, (tile.y + 0.5) * 4096, world)[1];
    return lines.flatMap((line) => (line.restricted ? admitRestricted(line, open, world, lat) : [line]));
  }
}

/**
 * Join the tapped points to the route with short spurs.
 *
 * Without this the drawn line starts wherever the snap landed, so a waypoint placed on a
 * summit visibly detaches from its own marker — and the reported distance omits the walk
 * from the marker to the path.
 */
function withEndpoints(from: LngLat, to: LngLat, leg: RouteLeg): LngLat[] {
  const coords = [...leg.coords];
  if (coords.length === 0) return [from, to];

  // A metre of slack: reproducing a coordinate the snap already matched would leave a
  // zero-length segment, which is harmless but shows up as a duplicate vertex in GPX.
  if (distanceMetres(from, coords[0]) > 1) coords.unshift(from);
  if (distanceMetres(to, coords[coords.length - 1]) > 1) coords.push(to);
  return coords;
}

function containsPoint(bbox: Bbox | readonly number[], point: LngLat): boolean {
  return (
    point[0] >= bbox[0] && point[0] <= bbox[2] && point[1] >= bbox[1] && point[1] <= bbox[3]
  );
}
