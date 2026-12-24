import type { PMTiles } from 'pmtiles';
import {
  COARSE_DETOURS,
  COARSE_ZOOM,
  childTiles,
  coarseTiles,
  coarseWay,
  contractTile,
  tileIsNear,
  type CoarseTile,
} from './coarse-network';
import { boundsOf, distanceMetres, pathLengthMetres, type Bbox, type LngLat } from './geo';
import { PathGraph, SNAP_CANDIDATE_LIMIT, type Costing, type RouteLeg } from './path-graph';
import { decodePathLines, globalToLngLat, tilesForBbox, type PathLine, type TileCoord } from './path-tiles';
import { ACCESS_SOURCE_LAYER, admitRestricted, decodeAccessLines, openToBikes } from './walkable-access';
import type { Region } from '../regions/manifest';
import { hasPathNetwork, ROUTING_ZOOM } from '../regions/path-network';
import { tileOverlaps, type TileSourceRegistry } from '../map/tile-source-registry';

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
 * Region basemaps are built to z15 and paths appear from z14, so this is the source's own
 * maximum detail. The largest regions' basemaps stop at z13 or z14 to keep the download
 * down; those carry the zooms above that, roads alone, in a `network` artifact
 * (infra/scripts/build-region.sh). Reading a lower zoom would drop geometry — planetiler simplifies as
 * it generalises — and a simplified path is a *wrong* path length, which is the number
 * someone uses to decide whether they get back before dark.
 */
export { ROUTING_ZOOM };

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
 * Most tiles a leg is routed over whole. At z15 and 57°N a tile is about 670 m across, so
 * this covers a box roughly 21 km on a side.
 *
 * A leg needing more is routed in two stages instead: roughly which way, then full detail
 * along it (see coarse-network.ts). Loading its whole box would decode tens of thousands of
 * tiles and hang the app.
 */
const MAX_TILES_PER_LEG = 1024;

/**
 * Longest leg to route, in a straight line, which on the ground is some 150-170 km.
 *
 * Room for a 100 km leg and to spare. There is still a limit because the coarse stage grows
 * with the square of the distance, in reading and in memory both. Past it the leg says so rather than passing off a straight line as a
 * route (C1's principle: never let the user believe they have something they do not).
 */
const MAX_LEG_M = 120_000;

/**
 * Times to look for a way through again after checking the last one against full detail.
 * Each pass reads only what it has not checked yet. Past this the leg is routed over what
 * has been checked, and searched for more widely if that holds no way through.
 */
const MAX_CHECKS = 12;

/** Coarse tiles to keep: enough for the longest leg's area at 57°N, and the way through it. */
const COARSE_CACHE_SIZE = 8000;

/** Tiles read at once. Each read is mostly waiting on the disk. */
const READ_BATCH = 16;

/**
 * Longest to work without letting the app draw or take a tap. Tiles already in the cache
 * are answered without a break, so a re-routed 100 km leg froze the screen for its whole
 * 1.7 s (Chromium at a quarter speed), and could not be cancelled until it was done.
 */
const MAX_BUSY_MS = 30;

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
   * Decoded tiles to keep. Default is three times the most a leg is routed over whole,
   * which also covers a long leg's corridor: a leg re-routed while a waypoint is dragged
   * reads the same tiles again, and they must all still be here.
   */
  cacheSize?: number;
}

/**
 * A downloaded region's part of the network.
 *
 * Every region's basemap and access archives are `pmtiles extract --bbox` cuts of one
 * worldwide archive each, copied tile for tile, so where two regions meet, their shared
 * tiles are the same bytes: 78 pairs compared across five British borders in the published
 * regions, all identical (2026-12-24). That is what lets a leg cross a border with nothing
 * to stitch: each tile is read from any one region that has it.
 */
interface RegionMap {
  bbox: Region['bbox'];
  /** The basemap, then the network artifact above it where the basemap stops short. */
  sources: { filename: string; archive: PMTiles }[];
  access: { filename: string; archive: PMTiles } | null;
}

export class OfflineRouter {
  private readonly registry: TileSourceRegistry;
  private readonly downloadedRegions: () => Region[];
  /**
   * Decoded lines, by the files they came from and the tile (see tileKey). Decoding
   * dominates the cost.
   */
  private readonly tileCache = new Map<string, PathLine[]>();
  private readonly cacheSize: number;
  /** Coarse tiles, by the same kind of key. Tiny beside decoded ones, so many more fit. */
  private readonly coarseCache = new Map<string, CoarseTile>();

  constructor(options: OfflineRouterOptions) {
    this.registry = options.registry;
    this.downloadedRegions = options.downloadedRegions;
    this.cacheSize = options.cacheSize ?? 3 * MAX_TILES_PER_LEG;
  }

  /** True when the downloaded regions could route between these points. */
  canRoute(from: LngLat, to: LngLat): boolean {
    return [from, to].every((end) => this.regionsAt(end).length > 0);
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

    const maps = this.regionMaps();
    for (const end of [from, to]) {
      const regions = this.regionsAt(end);
      if (regions.length === 0) return straight('This leg goes outside your downloaded maps.');
      if (!maps.some((map) => containsPoint(map.bbox, end))) {
        return straight(`${regions[0].name} is listed but its map archive is not loaded.`);
      }
      if (!regions.some(hasPathNetwork)) {
        return straight(`The downloaded map of ${regions[0].name} has no paths to route along.`);
      }
    }

    if (distanceMetres(from, to) > MAX_LEG_M) {
      return straight('Too far to route in one go. Add a point in between.');
    }

    const bbox = boundsOf([from, to], padForLeg(from, to))!;
    const tiles = tilesForBbox(bbox, ROUTING_ZOOM);
    let leg: RouteLeg | null;
    if (tiles.length <= MAX_TILES_PER_LEG) {
      const graph = await this.buildGraph(maps, tiles, costing, request.signal);
      leg = graph.routeBetween(from, to, { maxSnapM: MAX_SNAP_M, costing, skipCutOff: true });
    } else {
      leg = await this.routeLong(maps, from, to, costing, request.signal);
    }

    if (!leg) {
      return straight('No connected path between these points in the downloaded maps.');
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
    this.coarseCache.clear();
  }

  /** The downloaded regions with a basemap that reach a point. */
  private regionsAt(point: LngLat): Region[] {
    return this.downloadedRegions().filter(
      (region) =>
        region.artifacts.some((artifact) => artifact.kind === 'basemap') && containsPoint(region.bbox, point),
    );
  }

  /** Every downloaded region whose basemap is open to read. */
  private regionMaps(): RegionMap[] {
    return this.downloadedRegions().flatMap((region) => {
      const open = (kind: string): RegionMap['sources'] => {
        const artifact = region.artifacts.find((candidate) => candidate.kind === kind);
        // C3 again: the artifact filename is the registry key, because that is what
        // FileSource.getKey() returns for the OPFS file.
        const archive = artifact && this.registry.get(artifact.filename);
        return archive ? [{ filename: artifact.filename, archive }] : [];
      };
      const basemap = open('basemap');
      if (basemap.length === 0) return [];
      return [{ bbox: region.bbox, sources: [...basemap, ...open('network')], access: this.accessFor(region) }];
    });
  }

  /**
   * The region's walkable-access archive (walkable-access.ts), when it has one on disk.
   *
   * Absent on a region downloaded before the artifact existed, or one with no such ways;
   * the router then drops every restricted way, exactly as it always has. Only an archive
   * that reaches the routing zoom counts: build-access.sh tiles it at z15 alone.
   */
  private accessFor(region: Region): RegionMap['access'] {
    const artifact = region.artifacts.find((candidate) => candidate.kind === 'access');
    if (!artifact) return null;
    if (typeof artifact.maxzoom === 'number' && artifact.maxzoom < ROUTING_ZOOM) return null;
    const archive = this.registry.get(artifact.filename);
    return archive ? { archive, filename: artifact.filename } : null;
  }

  /**
   * Route a leg too long to load whole: find roughly which way it goes on the coarse
   * network, then route over the full-detail tiles along it. See coarse-network.ts.
   *
   * The coarse zoom does not know a private road from an open one, so its first way is only
   * a guess. Every tile it runs through, and those beside it, are swapped for full detail
   * and the search is run again, until it settles on a way already checked.
   *
   * Unchecked ground nearly always looks better than it is, so a way that still wins
   * against it is the best one or very close. Not always: a junction the coarse zoom has
   * lost hides a way for good. Of 14 real legs of 49-117 km checked against a search of
   * all the full detail (2026-12-24), 12 were the best way and the others 0.4% and 0.5%
   * costlier.
   */
  private async routeLong(
    maps: readonly RegionMap[],
    from: LngLat,
    to: LngLat,
    costing: Costing,
    signal?: AbortSignal,
  ): Promise<RouteLeg | null> {
    const nearEnd = (tile: TileCoord): boolean =>
      tileIsNear(tile, from, MAX_SNAP_M) || tileIsNear(tile, to, MAX_SNAP_M);
    const id = (x: number, y: number): number => x * 2 ** COARSE_ZOOM + y;

    // Kept between the two detours: checked ground stays checked.
    const checked = new Map<number, { tile: TileCoord; network: CoarseTile }[]>();
    const detail: TileCoord[] = [];
    const check = async (tiles: TileCoord[]): Promise<void> => {
      const fresh = tiles.filter((tile) => !checked.has(id(tile.x, tile.y)));
      const children = fresh.flatMap(childTiles);
      const networks = await inBatches(children, signal, (tile) =>
        this.readNetwork(maps, tile, costing, nearEnd(tile), signal),
      );
      fresh.forEach((tile, i) =>
        checked.set(
          id(tile.x, tile.y),
          networks.slice(i * 4, i * 4 + 4).map((network, n) => ({ tile: children[i * 4 + n], network })),
        ),
      );
      detail.push(...children);
    };
    const search = async (detour: number, skipCutOff: boolean): Promise<RouteLeg | null> => {
      const tiles = coarseTiles(from, to, detour);
      await check(tiles.filter(nearEnd));
      const coarse = await inBatches(tiles, signal, (tile) =>
        this.readNetwork(maps, tile, costing, false, signal),
      );
      for (let pass = 0; pass < MAX_CHECKS; pass++) {
        await breathe(signal);
        const way = coarseWay(
          tiles.flatMap((tile, i) => checked.get(id(tile.x, tile.y)) ?? [{ tile, network: coarse[i] }]),
          from,
          to,
          MAX_SNAP_M,
          skipCutOff ? Infinity : SNAP_CANDIDATE_LIMIT,
        );
        if (!way) break;
        const guesses = way.filter((tile) => tile.z === COARSE_ZOOM);
        if (guesses.length === 0) break;
        await check(withNeighbours(guesses));
      }

      // Tried even when the coarse search came to nothing: full detail bridges a few gaps
      // between tiles that it cannot.
      const graph = await this.buildGraph(maps, detail, costing, signal);
      return graph.routeBetween(from, to, { maxSnapM: MAX_SNAP_M, costing, skipCutOff });
    };

    // A point on open hillside has no path to start from, and should not cost a search of
    // the country to find that out.
    await check(coarseTiles(from, to, COARSE_DETOURS[0]).filter(nearEnd));
    const ends = await this.buildGraph(maps, detail, costing, signal);
    if (ends.snap(from, MAX_SNAP_M) === null || ends.snap(to, MAX_SNAP_M) === null) return null;

    // The paths nearest each end get both searches before any are passed over as cut off.
    // They may only connect the long way round, and giving up on them early would start the
    // route on the far shore of a loch from the path that was tapped.
    for (const skipCutOff of [false, true]) {
      for (const detour of COARSE_DETOURS) {
        const leg = await search(detour, skipCutOff);
        if (leg) return leg;
      }
    }
    return null;
  }

  private async buildGraph(
    maps: readonly RegionMap[],
    tiles: TileCoord[],
    costing: Costing,
    signal?: AbortSignal,
  ): Promise<PathGraph> {
    const graph = new PathGraph(4096 * 2 ** ROUTING_ZOOM);
    // Cancellation is checked per batch rather than per leg: dragging a waypoint fires a
    // new request on every frame, and an abandoned one must stop reading immediately
    // instead of finishing a few hundred tile decodes nobody is waiting for.
    await inBatches(
      tiles,
      signal,
      (tile) => this.readTile(maps, tile, costing, signal),
      (lines) => {
        for (const line of lines) graph.addLine(line);
      },
    );
    return graph;
  }

  /**
   * Cache key for a tile's lines: every file it could be read from, since a tile missing
   * from the regions here is not missing once another is downloaded. The access archives
   * are in it because they change the answer, and so then is the costing, which decides
   * what they open (a bike is let onto fewer restricted ways).
   */
  private tileKey(maps: readonly RegionMap[], tile: TileCoord, costing: Costing): string {
    const files: string[] = [];
    let access = false;
    for (const map of mapsHolding(maps, tile)) {
      for (const { filename } of map.sources) files.push(filename);
      if (map.access) files.push(map.access.filename);
      access ||= map.access !== null;
    }
    return `${files.join('|')}${access ? `:${costing}` : ''}/${tile.z}/${tile.x}/${tile.y}`;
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
    maps: readonly RegionMap[],
    tile: TileCoord,
    costing: Costing,
    signal?: AbortSignal,
  ): Promise<PathLine[]> {
    const key = this.tileKey(maps, tile, costing);
    const cached = this.tileCache.get(key);
    if (cached) return cached;
    const lines = await this.decodeTile(maps, tile, costing, signal);
    // An unreadable tile routes as empty for this leg, but is asked again next time.
    if (!lines) return [];
    remember(this.tileCache, key, lines, this.cacheSize);
    return lines;
  }

  /** One tile cut down to its junctions, cached on the same terms as {@link readTile}. */
  private async readNetwork(
    maps: readonly RegionMap[],
    tile: TileCoord,
    costing: Costing,
    keepBends: boolean,
    signal?: AbortSignal,
  ): Promise<CoarseTile> {
    // Unlike the lines, a contracted tile has its ways' costs worked into it.
    const key = `${this.tileKey(maps, tile, costing)}:${costing}${keepBends ? ':bends' : ''}`;
    const cached = this.coarseCache.get(key);
    if (cached) return cached;
    // Full detail goes through the line cache: the leg is about to be routed over it.
    const lines =
      tile.z === ROUTING_ZOOM
        ? await this.readTile(maps, tile, costing, signal)
        : await this.decodeTile(maps, tile, costing, signal);
    const network = contractTile(lines ?? [], tile, costing, keepBends);
    const read = tile.z === ROUTING_ZOOM ? this.tileCache.has(this.tileKey(maps, tile, costing)) : lines !== null;
    if (read) remember(this.coarseCache, key, network, COARSE_CACHE_SIZE);
    return network;
  }

  /** A tile's walkable lines, or null if it could not be read. Rejects only when cancelled. */
  private async decodeTile(
    maps: readonly RegionMap[],
    tile: TileCoord,
    costing: Costing,
    signal?: AbortSignal,
  ): Promise<PathLine[] | null> {
    const holding = mapsHolding(maps, tile);
    const access = holding.flatMap((map) => map.access?.archive ?? []);
    let failed = false;
    for (const { archive } of holding.flatMap((map) => map.sources)) {
      try {
        const response = await archive.getZxy(tile.z, tile.x, tile.y, signal);
        // Missing here, but the region's network artifact may have it, or a neighbour cut
        // to a deeper zoom.
        if (!response) continue;
        const { lines } = decodePathLines(response.data, tile, { keepRestricted: access.length > 0 });
        if (access.length > 0 && lines.some((line) => line.restricted)) {
          return await this.admitOpen(lines, access, tile, costing, signal);
        }
        return lines;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') throw err;
        failed = true;
      }
    }
    return failed ? null : [];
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
    access: readonly PMTiles[],
    tile: TileCoord,
    costing: Costing,
    signal?: AbortSignal,
  ): Promise<PathLine[]> {
    let response: { data: ArrayBuffer } | undefined;
    for (const archive of access) {
      response = await archive.getZxy(tile.z, tile.x, tile.y, signal);
      if (response) break;
    }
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

/** The regions whose cut includes a tile. */
function mapsHolding(maps: readonly RegionMap[], tile: TileCoord): RegionMap[] {
  return maps.filter((map) => tileOverlaps(tile.z, tile.x, tile.y, map.bbox));
}

/** `tiles` and the eight round each, once apiece. */
function withNeighbours(tiles: readonly TileCoord[]): TileCoord[] {
  const found = new Map<string, TileCoord>();
  for (const { z, x, y } of tiles) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const tile = { z, x: x + dx, y: y + dy };
        if (Math.min(tile.x, tile.y) < 0 || Math.max(tile.x, tile.y) >= 2 ** z) continue;
        found.set(`${tile.x}/${tile.y}`, tile);
      }
    }
  }
  return [...found.values()];
}

/** Bounded, oldest-first, like the samplers' caches, or a session would hold every tile it touched. */
function remember<T>(cache: Map<string, T>, key: string, value: T, limit: number): void {
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Let the app catch up, and stop here if the request was cancelled meanwhile. */
async function breathe(signal?: AbortSignal): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve));
  if (signal?.aborted) throw new DOMException('Route cancelled', 'AbortError');
}

/**
 * Read `tiles` a batch at a time, in order, stopping as soon as the request is cancelled.
 * `use` is called with each result in turn, for a caller that need not keep them all.
 */
async function inBatches<T>(
  tiles: readonly TileCoord[],
  signal: AbortSignal | undefined,
  read: (tile: TileCoord) => Promise<T>,
  use?: (result: T) => void,
): Promise<T[]> {
  const results: T[] = [];
  let since = performance.now();
  for (let i = 0; i < tiles.length; i += READ_BATCH) {
    if (signal?.aborted) throw new DOMException('Route cancelled', 'AbortError');
    if (performance.now() - since > MAX_BUSY_MS) {
      await breathe(signal);
      since = performance.now();
    }
    const batch = await Promise.all(tiles.slice(i, i + READ_BATCH).map(read));
    if (use) batch.forEach(use);
    else results.push(...batch);
  }
  return results;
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
