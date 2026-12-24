import { boundsOf, distanceMetres, type LngLat } from './geo';
import { MinHeap, costMultiplier, type Costing } from './path-graph';
import { globalToLngLat, lngLatToGlobal, tilesForBbox, type PathLine, type TileCoord } from './path-tiles';

// Finds roughly which way a leg goes when it is too long to load whole.
//
// A leg is routed over every z15 tile between its ends (router.ts). That box grows with the
// square of the distance: a 100 km leg would need 25,000 tiles or more, against the
// thousand or so a phone can read while someone waits. So for a long leg this file searches
// a wide area on a network with everything but its junctions thrown away, and the router
// reads full detail along the way it finds, and routes properly on that. Nothing here is
// ever drawn or measured.
//
// **Read at z14, not lower.** z14 is the lowest zoom at which the basemap carries the whole
// walkable network, and it carries it nearly whole: 55,111 vertices against z15's 61,293
// over 27 km of the Cairngorms, in a quarter of the tiles (scotland-basemap.pmtiles,
// 2026-12-24).
//
// **But z14 cannot be trusted.** It has no `access` tag at all (same archive, same date:
// z15 has it), so every private estate road looks open there. A way found on it is a guess
// until the z15 tiles it runs through have been swapped in and the search still picks it.
// The router does that swapping (`routeLong`), which is why a network here can mix zooms.
//
// **Junctions only.** Every bend as a node made 670,000 nodes and 300 MB of the 78 km from
// Glasgow to Perth. A bend is not a choice, so a run of them is one edge here, carrying
// its true length.

export const COARSE_ZOOM = 14;

const EXTENT = 4096;
/** The zoom whose global units every network is in, whichever zoom its tile was read at. */
const UNIT_ZOOM = 15;
const WORLD = EXTENT * 2 ** UNIT_ZOOM;

/**
 * How far the search may wander: a tile is read if going through it makes the trip no more
 * than this many times the straight line. For 100 km that is 28 km to either side.
 *
 * Widened to 1.5, three Scottish legs of 78-109 km took exactly the same way, for two and
 * a half times the tiles. The wider search is still tried when this one finds no way.
 */
export const COARSE_DETOURS = [1.15, 1.5] as const;

/**
 * How far apart two tiles may put the point where a way crosses between them. About 2 m:
 * a z14 tile beside a z15 one has the way simplified as well as rounded.
 */
const SEAM_TOLERANCE_UNITS = 12;

/**
 * PathGraph's own two repairs (JUNCTION_JOIN_M, GAP_BRIDGE_M), so both searches see the
 * same network.
 *
 * At z14 the join is far wider, on purpose. Simplifying the two lines pulls a real junction
 * apart: 3 m missed a track meeting a road at 56.96, -4.21, and sent
 * Aviemore to Fort William 1.5% the long way round. A join too many costs nothing, since
 * full detail throws it out when the way is checked; one too few is never found again.
 */
const JOIN_M = 1;
const COARSE_JOIN_M = 10;
const GAP_M = 20;

/** One tile's network: its junctions, and what lies between them. */
export interface CoarseTile {
  /** Global units at UNIT_ZOOM: [x0, y0, x1, y1, …]. */
  nodes: Float64Array;
  /** Node index pairs, local to the tile. */
  edges: Uint32Array;
  /** Per edge: metres, weighted by the kind of way. */
  costs: Float32Array;
  /** Node pairs a small gap apart, joined only if nothing else joins the two sides. */
  gaps: Uint32Array;
  gapCosts: Float32Array;
}

/** Every coarse tile between two points, out to `detour` times the straight line. */
export function coarseTiles(from: LngLat, to: LngLat, detour: number): TileCoord[] {
  const direct = distanceMetres(from, to);
  const limit = direct * detour;
  // Half the width of the ellipse whose foci are the two ends.
  const reach = Math.sqrt(limit * limit - direct * direct) / 2;
  const bbox = boundsOf([from, to], reach)!;
  return tilesForBbox(bbox, COARSE_ZOOM).filter((tile) => {
    const size = tileUnits(tile);
    const centre = globalToLngLat((tile.x + 0.5) * size, (tile.y + 0.5) * size, WORLD);
    // Slack for a tile that only pokes into the ellipse.
    const slack = 2 * size * metresPerUnit(centre[1]);
    return distanceMetres(from, centre) + distanceMetres(centre, to) <= limit + slack;
  });
}

/** Whether a tile lies within `radiusM` of a point: where bends are kept, to snap to. */
export function tileIsNear(tile: TileCoord, point: LngLat, radiusM: number): boolean {
  const [x, y] = lngLatToGlobal(point[0], point[1], WORLD);
  const pad = radiusM / metresPerUnit(point[1]);
  const size = tileUnits(tile);
  return (
    x + pad >= tile.x * size &&
    x - pad <= (tile.x + 1) * size &&
    y + pad >= tile.y * size &&
    y - pad <= (tile.y + 1) * size
  );
}

/**
 * Reduce one tile's ways to junctions and the runs between them.
 *
 * `keepBends` leaves every vertex a node, for the tiles round the leg's two ends: a tap
 * half way along a path is nowhere near a junction, and still has to find the path.
 */
export function contractTile(
  lines: readonly PathLine[],
  tile: TileCoord,
  costing: Costing,
  keepBends = false,
): CoarseTile {
  // In here, the tile's own units: the lines' coordinates are at its zoom.
  const originX = tile.x * EXTENT;
  const originY = tile.y * EXTENT;
  const factor = tileUnits(tile) / EXTENT;
  const middle = globalToLngLat(originX * factor, (originY + EXTENT / 2) * factor, WORLD);
  const scale = metresPerUnit(middle[1]) * factor;
  const seam = SEAM_TOLERANCE_UNITS / factor;
  const key = (x: number, y: number): number =>
    Math.round(x - originX) * (EXTENT + 1) + Math.round(y - originY);
  const onSeam = (x: number, y: number): boolean =>
    x - originX <= seam ||
    y - originY <= seam ||
    originX + EXTENT - x <= seam ||
    originY + EXTENT - y <= seam;

  // A vertex two ways share is a junction: nothing else in a vector tile marks one.
  const uses = new Map<number, number>();
  const junctions = new Set<number>();
  for (const { coords } of lines) {
    for (let i = 0; i < coords.length; i += 2) {
      const k = key(coords[i], coords[i + 1]);
      const count = (uses.get(k) ?? 0) + 1;
      uses.set(k, count);
      if (count > 1 || keepBends || i === 0 || i === coords.length - 2) junctions.add(k);
    }
  }

  // Ways that stop short of one they obviously meet.
  const boxes = lines.map(({ coords }) => box(coords));
  const joins = new Map<string, { t: number; x: number; y: number }[]>();
  const gapEnds: { x: number; y: number; toX: number; toY: number; units: number }[] = [];
  const join = (tile.z > COARSE_ZOOM ? JOIN_M : COARSE_JOIN_M) / scale;
  const reach = GAP_M / scale;
  for (let own = 0; own < lines.length; own++) {
    const { coords } = lines[own];
    for (const at of [0, coords.length - 2]) {
      const x = coords[at];
      const y = coords[at + 1];
      if (uses.get(key(x, y))! > 1 || onSeam(x, y)) continue;

      let nearestLine = join;
      let split: { line: number; segment: number; t: number } | null = null;
      let nearestVertex = reach;
      let vertex: [number, number] | null = null;
      for (let other = 0; other < lines.length; other++) {
        if (other === own) continue;
        const [minX, minY, maxX, maxY] = boxes[other];
        if (x < minX - reach || x > maxX + reach || y < minY - reach || y > maxY + reach) continue;
        const c = lines[other].coords;
        for (let i = 0; i < c.length; i += 2) {
          const toVertex = Math.hypot(c[i] - x, c[i + 1] - y);
          if (toVertex <= nearestVertex) {
            nearestVertex = toVertex;
            vertex = [c[i], c[i + 1]];
          }
          if (i === 0) continue;
          const ax = c[i - 2];
          const ay = c[i - 1];
          const dx = c[i] - ax;
          const dy = c[i + 1] - ay;
          const lengthSq = dx * dx + dy * dy;
          if (lengthSq === 0) continue;
          const t = ((x - ax) * dx + (y - ay) * dy) / lengthSq;
          if (t <= 0 || t >= 1) continue;
          const toLine = Math.hypot(ax + t * dx - x, ay + t * dy - y);
          if (toLine <= nearestLine) {
            nearestLine = toLine;
            split = { line: other, segment: i, t };
          }
        }
      }

      if (split) {
        const id = `${split.line}:${split.segment}`;
        const found = joins.get(id);
        if (found) found.push({ t: split.t, x, y });
        else joins.set(id, [{ t: split.t, x, y }]);
      } else if (vertex) {
        junctions.add(key(vertex[0], vertex[1]));
        gapEnds.push({ x, y, toX: vertex[0], toY: vertex[1], units: nearestVertex });
      }
    }
  }

  const nodes: number[] = [];
  const nodeOf = new Map<number, number>();
  const node = (x: number, y: number): number => {
    const k = key(x, y);
    let id = nodeOf.get(k);
    if (id === undefined) {
      id = nodes.length / 2;
      nodes.push(x, y);
      nodeOf.set(k, id);
    }
    return id;
  };

  const edges: number[] = [];
  const costs: number[] = [];
  for (let n = 0; n < lines.length; n++) {
    const { coords, kind, kindDetail } = lines[n];
    const weight = scale * costMultiplier(kind, kindDetail, costing);
    let previous = node(coords[0], coords[1]);
    let units = 0;
    const arrive = (x: number, y: number): void => {
      const next = node(x, y);
      if (next !== previous) {
        edges.push(previous, next);
        costs.push(units * weight);
      }
      previous = next;
      units = 0;
    };
    for (let i = 2; i < coords.length; i += 2) {
      const length = Math.hypot(coords[i] - coords[i - 2], coords[i + 1] - coords[i - 1]);
      let along = 0;
      const splits = joins.size > 0 ? joins.get(`${n}:${i}`) : undefined;
      if (splits) {
        for (const { t, x, y } of splits.sort((p, q) => p.t - q.t)) {
          units += (t - along) * length;
          along = t;
          arrive(x, y);
        }
      }
      units += (1 - along) * length;
      if (junctions.has(key(coords[i], coords[i + 1]))) arrive(coords[i], coords[i + 1]);
    }
  }

  const gaps: number[] = [];
  const gapCosts: number[] = [];
  for (const gap of gapEnds) {
    const joined = tile.z === COARSE_ZOOM && gap.units <= join;
    (joined ? edges : gaps).push(node(gap.x, gap.y), node(gap.toX, gap.toY));
    (joined ? costs : gapCosts).push(gap.units * scale * costMultiplier('gap', null, costing));
  }

  return {
    nodes: Float64Array.from(nodes, (unit) => unit * factor),
    edges: Uint32Array.from(edges),
    costs: Float32Array.from(costs),
    gaps: Uint32Array.from(gaps),
    gapCosts: Float32Array.from(gapCosts),
  };
}

/**
 * The tiles the cheapest way between two points runs through, in order, or null when no way
 * joins them. The tiles may be at different zooms, so long as none covers another.
 *
 * `endLimit` starts and ends it on only that many of the nearest nodes, as `routeBetween`
 * does. Free to use any within reach, it can set off along the far shore of a loch, and the
 * way out from the path that was tapped is then never read.
 */
export function coarseWay(
  tiles: readonly { tile: TileCoord; network: CoarseTile }[],
  from: LngLat,
  to: LngLat,
  maxSnapM: number,
  endLimit = Infinity,
): TileCoord[] | null {
  let nodeTotal = 0;
  let edgeTotal = 0;
  for (const { network } of tiles) {
    nodeTotal += network.nodes.length / 2;
    edgeTotal += network.costs.length + network.gapCosts.length;
  }

  const xs = new Float64Array(nodeTotal);
  const ys = new Float64Array(nodeTotal);
  const parent = new Int32Array(nodeTotal);
  const ends = new Int32Array(edgeTotal * 2);
  const costs = new Float32Array(edgeTotal);
  const edgeTile = new Int32Array(edgeTotal);
  let nodeCount = 0;
  let edgeCount = 0;

  const find = (id: number): number => {
    while (parent[id] !== id) {
      parent[id] = parent[parent[id]];
      id = parent[id];
    }
    return id;
  };
  const connect = (a: number, b: number, cost: number, tile: number): void => {
    ends[edgeCount * 2] = a;
    ends[edgeCount * 2 + 1] = b;
    costs[edgeCount] = cost;
    edgeTile[edgeCount++] = tile;
    parent[find(a)] = find(b);
  };

  // Only a node on a tile's edge can be the same point as one in another tile.
  const seams = new Map<number, number[]>();
  const cellKey = (cx: number, cy: number): number => cx * 2 ** 26 + cy;
  const seamNode = (x: number, y: number): number => {
    const cx = Math.floor(x / SEAM_TOLERANCE_UNITS);
    const cy = Math.floor(y / SEAM_TOLERANCE_UNITS);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const id of seams.get(cellKey(cx + dx, cy + dy)) ?? []) {
          if (Math.hypot(xs[id] - x, ys[id] - y) <= SEAM_TOLERANCE_UNITS) return id;
        }
      }
    }
    const id = addNode(x, y);
    const bucket = seams.get(cellKey(cx, cy));
    if (bucket) bucket.push(id);
    else seams.set(cellKey(cx, cy), [id]);
    return id;
  };
  const addNode = (x: number, y: number): number => {
    xs[nodeCount] = x;
    ys[nodeCount] = y;
    parent[nodeCount] = nodeCount;
    return nodeCount++;
  };

  const pendingGaps: { a: number; b: number; cost: number; tile: number }[] = [];
  tiles.forEach(({ tile, network }, tileIndex) => {
    const size = tileUnits(tile);
    const minX = tile.x * size + SEAM_TOLERANCE_UNITS;
    const minY = tile.y * size + SEAM_TOLERANCE_UNITS;
    const maxX = (tile.x + 1) * size - SEAM_TOLERANCE_UNITS;
    const maxY = (tile.y + 1) * size - SEAM_TOLERANCE_UNITS;
    const ids = new Int32Array(network.nodes.length / 2);
    for (let i = 0; i < ids.length; i++) {
      const x = network.nodes[i * 2];
      const y = network.nodes[i * 2 + 1];
      ids[i] = x > minX && x < maxX && y > minY && y < maxY ? addNode(x, y) : seamNode(x, y);
    }
    network.costs.forEach((cost, i) =>
      connect(ids[network.edges[i * 2]], ids[network.edges[i * 2 + 1]], cost, tileIndex),
    );
    network.gapCosts.forEach((cost, i) =>
      pendingGaps.push({ a: ids[network.gaps[i * 2]], b: ids[network.gaps[i * 2 + 1]], cost, tile: tileIndex }),
    );
  });
  // Last, once it is known what is already joined some other way.
  for (const { a, b, cost, tile } of pendingGaps) {
    if (find(a) !== find(b)) connect(a, b, cost, tile);
  }

  // Edges by node, packed: `incident[first[n] .. first[n + 1]]`.
  const first = new Int32Array(nodeCount + 1);
  for (let i = 0; i < edgeCount * 2; i++) first[ends[i] + 1]++;
  for (let i = 0; i < nodeCount; i++) first[i + 1] += first[i];
  const fill = first.slice();
  const incident = new Int32Array(edgeCount * 2);
  for (let i = 0; i < edgeCount * 2; i++) incident[fill[ends[i]]++] = i >> 1;

  const near = (point: LngLat): Map<number, number> => {
    const [x, y] = lngLatToGlobal(point[0], point[1], WORLD);
    const scale = metresPerUnit(point[1]);
    const found = new Map<number, number>();
    for (let id = 0; id < nodeCount; id++) {
      const metres = Math.hypot(xs[id] - x, ys[id] - y) * scale;
      if (metres <= maxSnapM) found.set(id, metres);
    }
    if (found.size <= endLimit) return found;
    return new Map([...found].sort((a, b) => a[1] - b[1]).slice(0, endLimit));
  };
  const targets = near(to);
  if (targets.size === 0) return null;

  // Every way on to the network at once, each starting with the walk to reach it.
  const cost = new Float64Array(nodeCount).fill(Infinity);
  const cameBy = new Int32Array(nodeCount).fill(-1);
  const settled = new Uint8Array(nodeCount);
  const queue = new MinHeap();
  for (const [id, metres] of near(from)) {
    cost[id] = metres;
    queue.push(id, metres);
  }
  let best = -1;
  let bestTotal = Infinity;
  while (queue.size > 0) {
    const id = queue.pop()!;
    if (settled[id]) continue;
    if (cost[id] >= bestTotal) break;
    settled[id] = 1;
    const spur = targets.get(id);
    if (spur !== undefined && cost[id] + spur < bestTotal) {
      best = id;
      bestTotal = cost[id] + spur;
    }
    for (let i = first[id]; i < first[id + 1]; i++) {
      const edge = incident[i];
      const next = ends[edge * 2] === id ? ends[edge * 2 + 1] : ends[edge * 2];
      const total = cost[id] + costs[edge];
      if (total < cost[next]) {
        cost[next] = total;
        cameBy[next] = edge;
        queue.push(next, total);
      }
    }
  }
  if (best < 0) return null;

  const way: TileCoord[] = [];
  let last = -1;
  for (let id = best; cameBy[id] >= 0; ) {
    const edge = cameBy[id];
    if (edgeTile[edge] !== last) {
      last = edgeTile[edge];
      way.push(tiles[last].tile);
    }
    id = ends[edge * 2] === id ? ends[edge * 2 + 1] : ends[edge * 2];
  }
  return way.reverse();
}

/** The four tiles a coarse tile is made of at the next zoom down. */
export function childTiles(tile: TileCoord): TileCoord[] {
  return [0, 1, 2, 3].map((i) => ({ z: tile.z + 1, x: tile.x * 2 + (i & 1), y: tile.y * 2 + (i >> 1) }));
}

/** A tile's edge in UNIT_ZOOM units. */
function tileUnits(tile: TileCoord): number {
  return EXTENT * 2 ** (UNIT_ZOOM - tile.z);
}

function metresPerUnit(lat: number): number {
  return (40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / WORLD;
}

function box(coords: readonly number[]): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < coords.length; i += 2) {
    if (coords[i] < minX) minX = coords[i];
    if (coords[i] > maxX) maxX = coords[i];
    if (coords[i + 1] < minY) minY = coords[i + 1];
    if (coords[i + 1] > maxY) maxY = coords[i + 1];
  }
  return [minX, minY, maxX, maxY];
}
