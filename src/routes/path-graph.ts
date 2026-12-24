import { distanceMetres, type LngLat } from './geo';
import { globalToLngLat, lngLatToGlobal, type PathLine } from './path-tiles';

// The offline router's graph. Built from `PathLine`s decoded out of a downloaded region's
// basemap tiles, so there is no routing engine, no routing artifact and no network call
// anywhere in this file.
//
// Every vertex becomes a node. That is more nodes than a contracted graph needs, but a
// junction in vector-tile geometry *is* a shared vertex — two ways meeting have a
// coordinate in common and nothing else marks the connection — so collapsing the
// intermediate vertices would have to reconstruct exactly the information it discarded.
// At the scale this runs at (one route leg, a few hundred tiles) plain Dijkstra over
// every vertex is fast enough to not be worth the complexity.

/**
 * Cost multipliers on ground distance, by Protomaps `kind` / `kind_detail`.
 *
 * These are travel *preferences*, not impossibilities — a route may use anything in the
 * graph if that is genuinely the only way through. On foot (walking and running alike) the
 * route prefers paths and tolerates lanes; by bike it inverts most of that.
 *
 * Defensible defaults rather than a settled model — the same status as the contour and
 * path styling in `region-layers.ts` (§8.3). Tuning them changes which of two parallel
 * ways a route picks, never whether a route exists.
 */
const WALKING_COST: Record<string, number> = {
  path: 1,
  footway: 1,
  track: 1,
  bridleway: 1,
  cycleway: 1.05,
  // Steps are legitimate on foot but slow, and stack up on a stepped ascent.
  steps: 1.35,
  minor_road: 1.2,
  medium_road: 1.6,
  // Walkable in the legal sense, unpleasant and often dangerous in the real one.
  major_road: 2.2,
};

/**
 * By bike. The basemap carries no `bicycle` tag, so this cannot know where riding is
 * allowed — only which kinds of way usually suit it. A `footway` is usually closed to
 * bikes (and a UK public footpath always is), a bridleway is a right of way for them in
 * England and Wales, and a plain `path` could be either. Steps are not barred: a short
 * flight between two rideable stretches is a normal thing to carry a bike up.
 */
const CYCLING_COST: Record<string, number> = {
  cycleway: 0.85,
  minor_road: 1,
  track: 1.2,
  medium_road: 1.2,
  bridleway: 1.3,
  path: 1.6,
  major_road: 1.8,
  footway: 2.5,
  steps: 6,
};

/** Which network weighting to route with. Walking and running both go `foot`. */
export type Costing = 'foot' | 'bicycle';

export function costMultiplier(kind: string, detail: string | null, costing: Costing): number {
  const table = costing === 'bicycle' ? CYCLING_COST : WALKING_COST;
  return table[detail ?? ''] ?? table[kind] ?? 1.5;
}

/**
 * Node-merge tolerance, in global tile units.
 *
 * Exact key matching is not enough at tile seams. A way crossing a boundary is stored as
 * integers in both tiles, each rounded independently, so the two clipped ends land up to
 * about half a unit apart — near-identical, never equal. Merging within a couple of units
 * (sub-metre on the ground at z15) closes that, and is far below the spacing of any two
 * genuinely distinct path vertices.
 */
const MERGE_TOLERANCE_UNITS = 2;

/** Coarser grid used only for snapping a tapped point to the network. */
const SNAP_CELL_UNITS = 256;

/** How many nearby nodes `routeBetween` weighs up per end. */
export const SNAP_CANDIDATE_LIMIT = 8;

/**
 * Real-world gap a dead end may be bridged across, in metres.
 *
 * The basemap's road geometry is Protomaps' upstream build (C13) — not ours to fix — and
 * imprecise OSM digitisation routinely leaves a driveway or lane ending short of the road
 * it obviously joins: two features traced independently (different imagery, different
 * survey) that were never given a shared vertex. Verified against a real case in the
 * Montenegro region (2026-08-24): a residential lane's mapped end sat 16 m from the nearest
 * vertex of the surrounding street grid, itself only ~5 m from the tapped point — visually
 * one junction, topologically two islands, so every route touching that exact spot reported
 * unroutable. A defensible default, the same status as the cost multipliers above: generous
 * enough to close a gap like that one, not so generous it would stitch two genuinely
 * separate roads a block apart.
 */
const GAP_BRIDGE_M = 20;

/** How many nearby nodes `bridgeGaps` considers per dead end before picking the closest. */
const GAP_BRIDGE_CANDIDATE_LIMIT = 6;

/**
 * How close a dead end must lie to the *line* of another way to be joined into it, in
 * metres.
 *
 * The case: a way that meets another at a T-junction in OSM — a shared node, a real
 * junction — arrives in the tile with the junction vertex missing from the through-way.
 * The side way's end is still exactly on the line, but nothing in the tile geometry marks
 * the connection, and gap bridging cannot see it either: that measures vertex to vertex,
 * and the through-way's nearest remaining vertex can be tens of metres off along a straight
 * flagstone section. Measured in the College Valley (scotland-basemap.pmtiles, 2026-11-18):
 * 11 dead ends 0-0.3 m from another way's line and 20-166 m from its nearest vertex, among
 * them the path up Red Cribs, which OSM joins to the Pennine Way at both ends (way
 * 1433102090). Leaving them split made Mounthooly → The Schil unroutable.
 *
 * One metre is several times what the measured cases need (tile units are ~0.17 m there)
 * and an order of magnitude below the gap bridge, so it adds junctions that are in the
 * data and invents none that a person would see as a gap.
 */
const JUNCTION_JOIN_M = 1;

export interface RouteLeg {
  coords: LngLat[];
  distanceM: number;
  /** Names of the ways used, in order, deduplicated. Empty when nothing is named. */
  wayNames: string[];
}

/** A node a point could join the network at, and how far off it is. */
interface SnapCandidate {
  id: number;
  distanceM: number;
}

export class PathGraph {
  /** `extent * 2 ** zoom` — the global unit grid these coordinates live on. */
  readonly world: number;

  private readonly nodeX: number[] = [];
  private readonly nodeY: number[] = [];
  private readonly adjacency: number[][] = [];
  private readonly mergeCells = new Map<number, number[]>();
  private snapCells: Map<number, number[]> | null = null;

  /**
   * Union-find over nodes, kept live as edges arrive.
   *
   * Tells `bridgeGaps` which dead ends are cut off from the way beside them, so it joins
   * only those, and never adds a short cut between two points already connected.
   */
  private readonly parent: number[] = [];
  /** Set once `bridgeGaps()` has run — it's a one-time pass, not a per-query search. */
  private gapsBridged = false;

  private readonly edgeA: number[] = [];
  private readonly edgeB: number[] = [];
  private readonly edgeLengthM: number[] = [];
  private readonly edgeKind: string[] = [];
  private readonly edgeDetail: (string | null)[] = [];
  private readonly edgeName: (string | null)[] = [];

  constructor(world: number) {
    this.world = world;
  }

  get nodeCount(): number {
    return this.nodeX.length;
  }

  get edgeCount(): number {
    return this.edgeA.length;
  }

  /** Add one decoded, tile-clipped way. Safe to call with overlapping duplicates. */
  addLine(line: PathLine): void {
    const { coords } = line;
    if (coords.length < 4) return;

    let previous = this.nodeAt(coords[0], coords[1]);
    for (let i = 2; i < coords.length; i += 2) {
      const node = this.nodeAt(coords[i], coords[i + 1]);
      if (node !== previous) {
        this.addEdge(previous, node, line);
        previous = node;
      }
    }
    // Any change to the node set invalidates the snap index and the gap bridging, which
    // is keyed off the dead ends this line may have just added or resolved.
    this.snapCells = null;
    this.gapsBridged = false;
  }

  private nodeAt(gx: number, gy: number): number {
    const cx = Math.floor(gx / MERGE_TOLERANCE_UNITS);
    const cy = Math.floor(gy / MERGE_TOLERANCE_UNITS);

    // Search the 3x3 neighbourhood, not just the containing cell: two points a hair apart
    // can still fall either side of a cell boundary, which is precisely the seam case
    // this exists to fix.
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = this.mergeCells.get(cellKey(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const id of bucket) {
          if (Math.hypot(this.nodeX[id] - gx, this.nodeY[id] - gy) <= MERGE_TOLERANCE_UNITS) {
            return id;
          }
        }
      }
    }

    const id = this.nodeX.length;
    this.nodeX.push(gx);
    this.nodeY.push(gy);
    this.adjacency.push([]);
    this.parent.push(id);

    const key = cellKey(cx, cy);
    const bucket = this.mergeCells.get(key);
    if (bucket) bucket.push(id);
    else this.mergeCells.set(key, [id]);

    return id;
  }

  private addEdge(a: number, b: number, line: PathLine): void {
    this.union(a, b);

    // Adjacent tiles both carry the buffer copy of a shared way, so the same edge arrives
    // twice. Duplicates would not change the route, but they double the graph.
    for (const edge of this.adjacency[a]) {
      if (this.edgeA[edge] === b || this.edgeB[edge] === b) return;
    }

    const id = this.edgeA.length;
    this.edgeA.push(a);
    this.edgeB.push(b);
    this.edgeLengthM.push(distanceMetres(this.nodeLngLat(a), this.nodeLngLat(b)));
    this.edgeKind.push(line.kind);
    this.edgeDetail.push(line.kindDetail);
    this.edgeName.push(line.name);
    this.adjacency[a].push(id);
    this.adjacency[b].push(id);
  }

  nodeLngLat(id: number): LngLat {
    return globalToLngLat(this.nodeX[id], this.nodeY[id], this.world);
  }

  /**
   * Nearest network node to a point, or null if nothing is within `maxDistanceM`.
   *
   * Nearest *vertex*, not nearest point along an edge. Tile vertices at z15 sit roughly
   * every 15 m, so the snap is off by at most half that — well inside the accuracy of the
   * tap that produced the query, and it keeps the graph immutable during a route request.
   */
  snap(point: LngLat, maxDistanceM: number): number | null {
    const index = this.snapIndex();
    const [gx, gy] = lngLatToGlobal(point[0], point[1], this.world);
    const cx = Math.floor(gx / SNAP_CELL_UNITS);
    const cy = Math.floor(gy / SNAP_CELL_UNITS);

    // Widen the ring until something is found or the search box exceeds the radius.
    const maxRings = Math.max(1, Math.ceil(metresToUnits(maxDistanceM, point[1], this.world) / SNAP_CELL_UNITS));

    let best: number | null = null;
    let bestDistance = maxDistanceM;
    let foundAtRing = -1;

    for (let ring = 0; ring <= maxRings; ring++) {
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dy = -ring; dy <= ring; dy++) {
          // Only the newly-added perimeter — inner cells were covered by earlier rings.
          if (ring > 0 && Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
          for (const id of index.get(cellKey(cx + dx, cy + dy)) ?? []) {
            const distance = distanceMetres(point, this.nodeLngLat(id));
            if (distance < bestDistance) {
              bestDistance = distance;
              best = id;
              if (foundAtRing < 0) foundAtRing = ring;
            }
          }
        }
      }
      // Search one ring past the first hit before stopping. Rings are measured in cells,
      // not metres, so a node in the next ring out can still be closer — the corner of
      // ring k reaches further than the edge of ring k+1. Stopping on the hit itself
      // (rather than one ring later) quietly returns the second-nearest node.
      if (foundAtRing >= 0 && ring > foundAtRing) break;
    }

    return best;
  }

  /**
   * Every network node within `maxDistanceM` of a point, nearest first.
   *
   * Feeds `routeBetween`'s connectivity check — `snap()` alone always commits to the single
   * closest vertex, which is exactly wrong when that vertex is a short dead-end stub and the
   * real network is only a little further out but still in range.
   */
  private nearestCandidates(point: LngLat, maxDistanceM: number): SnapCandidate[] {
    const index = this.snapIndex();
    const [gx, gy] = lngLatToGlobal(point[0], point[1], this.world);
    const cx = Math.floor(gx / SNAP_CELL_UNITS);
    const cy = Math.floor(gy / SNAP_CELL_UNITS);
    const maxRings = Math.max(1, Math.ceil(metresToUnits(maxDistanceM, point[1], this.world) / SNAP_CELL_UNITS));

    const found: SnapCandidate[] = [];
    for (let dx = -maxRings; dx <= maxRings; dx++) {
      for (let dy = -maxRings; dy <= maxRings; dy++) {
        for (const id of index.get(cellKey(cx + dx, cy + dy)) ?? []) {
          const distanceM = distanceMetres(point, this.nodeLngLat(id));
          if (distanceM <= maxDistanceM) found.push({ id, distanceM });
        }
      }
    }

    return found.sort((a, b) => a.distanceM - b.distanceM);
  }

  /** Union-find lookup, with path compression. */
  private find(id: number): number {
    while (this.parent[id] !== id) {
      this.parent[id] = this.parent[this.parent[id]];
      id = this.parent[id];
    }
    return id;
  }

  private union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.parent[rootA] = rootB;
  }

  /**
   * Link each dead end to the nearest node of a different component within `GAP_BRIDGE_M`
   * — see the constant's own comment for why this is needed at all. The far side need not
   * be a dead end itself: a driveway's mapped end typically wants to join the nearest point
   * of the street it approaches, which is usually an ordinary vertex or junction on that
   * street, not another loose end that happens to stop at the same spot.
   *
   * Runs once, lazily, before the first `route()`/`routeBetween()` call: gap distances need
   * every tile in the leg decoded first, so there is no earlier point where "final" degree
   * is known. Each dead end bridges to its single nearest opposite-component match, not
   * every one in range — a defensible default, not a claim that it finds the one true
   * missing link.
   */
  private bridgeGaps(): void {
    if (this.gapsBridged) return;
    this.gapsBridged = true;

    // First, so a dead end that is really a T-junction is joined where it actually meets
    // the other way, rather than bridged to that way's nearest vertex — or not at all.
    this.joinJunctions();

    const deadEnds: number[] = [];
    for (let id = 0; id < this.nodeX.length; id++) {
      if (this.adjacency[id].length === 1) deadEnds.push(id);
    }

    for (const id of deadEnds) {
      // An earlier bridge in this same pass may already have resolved this one.
      if (this.adjacency[id].length !== 1) continue;

      const root = this.find(id);
      const candidates = this.nearestCandidates(this.nodeLngLat(id), GAP_BRIDGE_M).slice(
        0,
        GAP_BRIDGE_CANDIDATE_LIMIT,
      );
      const match = candidates.find((candidate) => candidate.id !== id && this.find(candidate.id) !== root);
      if (match) this.addGapEdge(id, match.id, match.distanceM);
    }
  }

  /**
   * Split another way's edge at each dead end lying on it — see JUNCTION_JOIN_M.
   *
   * The dead end itself becomes the junction: the edge it lies on is cut in two there. No
   * vertex is moved or invented, so the route passes through a point that is in the tile
   * data, at most JUNCTION_JOIN_M off the line it was drawn along.
   *
   * Only a projection that lands strictly inside the edge counts. One landing on (or within
   * the merge tolerance of) the edge's own end is a vertex-to-vertex gap, which is
   * `bridgeGaps`' job and is measured with its own, wider tolerance.
   */
  private joinJunctions(): void {
    // Edges by the snap cells their bounding box covers. Tolerance is far below a cell, so
    // a dead end need only look in its own cell and the eight around it.
    const cells = new Map<number, number[]>();
    const index = (edge: number): void => {
      const a = this.edgeA[edge];
      const b = this.edgeB[edge];
      const x0 = Math.floor(Math.min(this.nodeX[a], this.nodeX[b]) / SNAP_CELL_UNITS);
      const x1 = Math.floor(Math.max(this.nodeX[a], this.nodeX[b]) / SNAP_CELL_UNITS);
      const y0 = Math.floor(Math.min(this.nodeY[a], this.nodeY[b]) / SNAP_CELL_UNITS);
      const y1 = Math.floor(Math.max(this.nodeY[a], this.nodeY[b]) / SNAP_CELL_UNITS);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const key = cellKey(x, y);
          const bucket = cells.get(key);
          if (bucket) bucket.push(edge);
          else cells.set(key, [edge]);
        }
      }
    };
    for (let edge = 0; edge < this.edgeA.length; edge++) index(edge);

    for (let id = 0; id < this.nodeX.length; id++) {
      if (this.adjacency[id].length !== 1) continue;

      const px = this.nodeX[id];
      const py = this.nodeY[id];
      const tolerance = metresToUnits(JUNCTION_JOIN_M, this.nodeLngLat(id)[1], this.world);
      const cx = Math.floor(px / SNAP_CELL_UNITS);
      const cy = Math.floor(py / SNAP_CELL_UNITS);

      let best = -1;
      let bestDistance = tolerance;
      const checked = new Set<number>();
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (const edge of cells.get(cellKey(cx + dx, cy + dy)) ?? []) {
            if (checked.has(edge)) continue;
            checked.add(edge);
            const a = this.edgeA[edge];
            const b = this.edgeB[edge];
            if (a === id || b === id) continue;

            const ax = this.nodeX[a];
            const ay = this.nodeY[a];
            const vx = this.nodeX[b] - ax;
            const vy = this.nodeY[b] - ay;
            const length = Math.hypot(vx, vy);
            if (length === 0) continue;
            // Distance along the edge from `a`, in units: strictly inside, clear of both ends.
            const along = ((px - ax) * vx + (py - ay) * vy) / length;
            if (along <= MERGE_TOLERANCE_UNITS || along >= length - MERGE_TOLERANCE_UNITS) continue;

            const distance = Math.abs((px - ax) * vy - (py - ay) * vx) / length;
            if (distance <= bestDistance) {
              bestDistance = distance;
              best = edge;
            }
          }
        }
      }

      if (best >= 0) index(this.splitEdge(best, id));
    }
  }

  /** Cut edge `edge` (a–b) at node `at` into a–at and at–b. Returns the new at–b edge. */
  private splitEdge(edge: number, at: number): number {
    const a = this.edgeA[edge];
    const b = this.edgeB[edge];

    this.edgeB[edge] = at;
    this.edgeLengthM[edge] = distanceMetres(this.nodeLngLat(a), this.nodeLngLat(at));

    const id = this.edgeA.length;
    this.edgeA.push(at);
    this.edgeB.push(b);
    this.edgeLengthM.push(distanceMetres(this.nodeLngLat(at), this.nodeLngLat(b)));
    this.edgeKind.push(this.edgeKind[edge]);
    this.edgeDetail.push(this.edgeDetail[edge]);
    this.edgeName.push(this.edgeName[edge]);

    const atB = this.adjacency[b].indexOf(edge);
    this.adjacency[b][atB] = id;
    this.adjacency[at].push(edge, id);
    this.union(a, at);
    return id;
  }

  /** A synthetic edge from `bridgeGaps()`. Costed like anything else unlisted — see costMultiplier. */
  private addGapEdge(a: number, b: number, lengthM: number): void {
    this.union(a, b);
    const id = this.edgeA.length;
    this.edgeA.push(a);
    this.edgeB.push(b);
    this.edgeLengthM.push(lengthM);
    this.edgeKind.push('gap');
    this.edgeDetail.push(null);
    this.edgeName.push(null);
    this.adjacency[a].push(id);
    this.adjacency[b].push(id);
  }

  private snapIndex(): Map<number, number[]> {
    if (this.snapCells) return this.snapCells;

    const cells = new Map<number, number[]>();
    for (let id = 0; id < this.nodeX.length; id++) {
      const key = cellKey(Math.floor(this.nodeX[id] / SNAP_CELL_UNITS), Math.floor(this.nodeY[id] / SNAP_CELL_UNITS));
      const bucket = cells.get(key);
      if (bucket) bucket.push(id);
      else cells.set(key, [id]);
    }

    this.snapCells = cells;
    return cells;
  }

  /**
   * Shortest weighted path between two nodes, or null when they are not connected.
   *
   * Null is a normal outcome, not a failure: the two sides of a river or a route leg that
   * leaves the downloaded region are genuinely unconnected in this graph, and the planner
   * answers that with a straight-line leg (C11) rather than refusing the waypoint.
   */
  route(startNode: number, endNode: number, costing: Costing = 'foot'): RouteLeg | null {
    this.bridgeGaps();

    if (startNode === endNode) {
      return { coords: [this.nodeLngLat(startNode)], distanceM: 0, wayNames: [] };
    }

    const found = this.search([{ id: startNode, distanceM: 0 }], [{ id: endNode, distanceM: 0 }], costing);
    return found && this.reconstructPath(found.end, found.cameFromEdge);
  }

  /**
   * Dijkstra from every start at once to the best of the ends, weighted by `costing`.
   *
   * Each start begins at the cost of walking to it, and each end adds the walk from it, so
   * one run weighs every pair of them: the cheapest total is the same one a run per start
   * would find. Stops once nothing still queued could beat it.
   */
  private search(
    starts: readonly SnapCandidate[],
    ends: readonly SnapCandidate[],
    costing: Costing,
  ): { end: number; cameFromEdge: Int32Array } | null {
    const cost = new Float64Array(this.nodeX.length).fill(Infinity);
    const cameFromEdge = new Int32Array(this.nodeX.length).fill(-1);
    const settled = new Uint8Array(this.nodeX.length);
    const queue = new MinHeap();
    const spurs = new Map(ends.map((end) => [end.id, end.distanceM]));

    for (const start of starts) {
      cost[start.id] = start.distanceM;
      queue.push(start.id, start.distanceM);
    }

    let end = -1;
    let total = Infinity;
    while (queue.size > 0) {
      const node = queue.pop()!;
      if (settled[node]) continue;
      if (cost[node] >= total) break;
      settled[node] = 1;

      const spur = spurs.get(node);
      if (spur !== undefined && cost[node] + spur < total) {
        end = node;
        total = cost[node] + spur;
      }

      for (const edge of this.adjacency[node]) {
        const next = this.edgeA[edge] === node ? this.edgeB[edge] : this.edgeA[edge];
        if (settled[next]) continue;

        const nextCost =
          cost[node] +
          this.edgeLengthM[edge] *
            costMultiplier(this.edgeKind[edge], this.edgeDetail[edge], costing);

        if (nextCost < cost[next]) {
          cost[next] = nextCost;
          cameFromEdge[next] = edge;
          queue.push(next, nextCost);
        }
      }
    }

    return end < 0 ? null : { end, cameFromEdge };
  }

  /** Walk a search tree back from `endNode` to the start it grew from, into ground-distance coordinates. */
  private reconstructPath(endNode: number, cameFromEdge: Int32Array): RouteLeg {
    const coords: LngLat[] = [];
    const names: string[] = [];
    let distanceM = 0;

    let node = endNode;
    for (let edge = cameFromEdge[node]; edge >= 0; edge = cameFromEdge[node]) {
      coords.push(this.nodeLngLat(node));
      distanceM += this.edgeLengthM[edge];
      const name = this.edgeName[edge];
      if (name && names[names.length - 1] !== name) names.push(name);
      node = this.edgeA[edge] === node ? this.edgeB[edge] : this.edgeA[edge];
    }
    coords.push(this.nodeLngLat(node));

    coords.reverse();
    names.reverse();

    // Consecutive duplicates can survive the reverse when a route leaves a named way and
    // rejoins it; collapse them so the description reads as a walker would say it.
    const wayNames = names.filter((name, i) => name !== names[i - 1]);

    return { coords, distanceM, wayNames };
  }

  /**
   * Snap both ends and route between them in one call.
   *
   * Does not just take the single nearest vertex at each end (that's `snap()`) — it tries
   * up to `SNAP_CANDIDATE_LIMIT` nearby nodes per end and picks the pair with the shortest
   * *actual route*, not the pair with the shortest snap-in-plus-snap-out distance. Those
   * are not the same thing: the nearest vertex at each end is sometimes connected only by
   * a long way around (a switchback further up the hill, a loop through the next village),
   * while a vertex a little further from the tap connects by a direct, short path. Ranking
   * candidates on snap distance alone picked routes that were technically connected but
   * absurdly circuitous — confirmed against a real case (2026-08-24) where the nearest-snap
   * pair produced a 2.4 km route between two points 200 m apart, and a pair 12 m worse on
   * snap distance produced the 190 m route that was obviously the right one.
   *
   * With `skipCutOff`, ends whose nearest nodes do not connect join the nearest piece of
   * network that reaches both instead. Eight nodes is no more than a garden path's worth:
   * in central Namur all eight were on a scrap of footway leading nowhere, with the streets
   * 74 m away, and every route from there came back straight (2026-12-24). It never changes
   * a route the nearest nodes can make. Leave it off while there is more ground still to
   * load, which might yet connect them.
   */
  routeBetween(
    from: LngLat,
    to: LngLat,
    options: { maxSnapM?: number; costing?: Costing; skipCutOff?: boolean } = {},
  ): RouteLeg | null {
    // Must happen before the component check below, not just inside route(): bridging can
    // merge the very components this method is about to compare.
    this.bridgeGaps();

    const maxSnapM = options.maxSnapM ?? 150;
    const costing = options.costing ?? 'foot';
    const nearStart = this.nearestCandidates(from, maxSnapM);
    const nearEnd = this.nearestCandidates(to, maxSnapM);
    let starts = nearStart.slice(0, SNAP_CANDIDATE_LIMIT);
    let ends = nearEnd.slice(0, SNAP_CANDIDATE_LIMIT);

    if (this.nearestShared(starts, ends) === null) {
      const shared = options.skipCutOff ? this.nearestShared(nearStart, nearEnd) : null;
      if (shared === null) return null;
      const onShared = ({ id }: SnapCandidate): boolean => this.find(id) === shared;
      starts = nearStart.filter(onShared).slice(0, SNAP_CANDIDATE_LIMIT);
      ends = nearEnd.filter(onShared).slice(0, SNAP_CANDIDATE_LIMIT);
    }

    // Weighted route cost and the snap spurs are both already in metres-of-ground-distance
    // units (costMultiplier scales ground distance, never converts it), so summing them is
    // a fair score even though the route portion isn't pure distance.
    const found = this.search(starts, ends, costing);
    return found && this.reconstructPath(found.end, found.cameFromEdge);
  }

  /**
   * The connected piece of network within reach of both ends that is the least walk to join
   * and leave, as its union-find root. Null when they share none. Both lists nearest first.
   */
  private nearestShared(starts: readonly SnapCandidate[], ends: readonly SnapCandidate[]): number | null {
    const nearest = (candidates: readonly SnapCandidate[]): Map<number, number> => {
      const byPiece = new Map<number, number>();
      for (const { id, distanceM } of candidates) {
        const root = this.find(id);
        if (!byPiece.has(root)) byPiece.set(root, distanceM);
      }
      return byPiece;
    };

    const endPieces = nearest(ends);
    let best: number | null = null;
    let bestWalk = Infinity;
    for (const [root, distanceM] of nearest(starts)) {
      const walk = distanceM + (endPieces.get(root) ?? Infinity);
      if (walk < bestWalk) {
        bestWalk = walk;
        best = root;
      }
    }
    return best;
  }
}

/**
 * One number for a grid cell. A string key per lookup was most of the cost of building a
 * long leg's graph. Exact: the finest grid here is 2^26 cells a side at z15, and two of
 * those fit in the 53 bits a number holds.
 */
function cellKey(cx: number, cy: number): number {
  return cx * 2 ** 26 + cy;
}

function metresToUnits(metres: number, lat: number, world: number): number {
  const metresPerUnit = (40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / world;
  return metres / metresPerUnit;
}

/**
 * Binary min-heap keyed by cost.
 *
 * A sorted array or a linear scan makes Dijkstra quadratic, which is invisible on the
 * handful of nodes a unit test uses and unusable on the ~10^5 a real route leg produces.
 */
export class MinHeap {
  private readonly items: number[] = [];
  private readonly priorities: number[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: number, priority: number): void {
    this.items.push(item);
    this.priorities.push(priority);

    let i = this.items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.priorities[parent] <= this.priorities[i]) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  pop(): number | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const lastItem = this.items.pop()!;
    const lastPriority = this.priorities.pop()!;

    if (this.items.length > 0) {
      this.items[0] = lastItem;
      this.priorities[0] = lastPriority;

      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.items.length && this.priorities[left] < this.priorities[smallest]) {
          smallest = left;
        }
        if (right < this.items.length && this.priorities[right] < this.priorities[smallest]) {
          smallest = right;
        }
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }

    return top;
  }

  private swap(a: number, b: number): void {
    [this.items[a], this.items[b]] = [this.items[b], this.items[a]];
    [this.priorities[a], this.priorities[b]] = [this.priorities[b], this.priorities[a]];
  }
}
