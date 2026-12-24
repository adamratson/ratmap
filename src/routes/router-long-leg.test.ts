import { describe, expect, it, vi } from 'vitest';
import { fromGeojsonVt } from 'vt-pbf';
import type { PMTiles } from 'pmtiles';
import { distanceMetres, nearestPointOnPath, type LngLat } from './geo';
import { clipToBounds, globalToLngLat } from './path-tiles';
import { OfflineRouter } from './router';
import type { Region } from '../regions/manifest';
import { tileOverlaps, type TileSourceRegistry } from '../map/tile-source-registry';

// Legs too long to load whole (see coarse-network.ts), over a made-up network served as
// real vector tiles at both zooms. As in the real archives, only z15 says what is private.

const EXTENT = 4096;
const BUFFER = 64;
/** z15 tile over the Highlands: a tile is about 670 m across. */
const ORIGIN = { x: 15928, y: 10072 };

interface Way {
  /** Vertices in z15 tiles from ORIGIN. */
  at: [number, number][];
  kind?: string;
  access?: string;
}

const place = (x: number, y: number): LngLat =>
  globalToLngLat((ORIGIN.x + x) * EXTENT, (ORIGIN.y + y) * EXTENT, EXTENT * 2 ** 15);

function tileOf(ways: Way[], z: number, x: number, y: number): { data: ArrayBuffer } | undefined {
  const factor = 2 ** (z - 15);
  const originX = x * EXTENT;
  const originY = y * EXTENT;
  const features = ways.flatMap(({ at, kind = 'path', access }) => {
    const coords = at.flatMap(([wx, wy]) => [(ORIGIN.x + wx) * EXTENT * factor, (ORIGIN.y + wy) * EXTENT * factor]);
    const pieces = clipToBounds(
      coords,
      originX - BUFFER,
      originY - BUFFER,
      originX + EXTENT + BUFFER,
      originY + EXTENT + BUFFER,
    );
    return pieces.map((piece) => ({
      type: 2,
      geometry: [
        Array.from({ length: piece.length / 2 }, (_, i) => [
          Math.round(piece[i * 2] - originX),
          Math.round(piece[i * 2 + 1] - originY),
        ]),
      ],
      tags: { kind, ...(access && z === 15 ? { access } : {}) },
    }));
  });
  if (features.length === 0) return undefined;
  return { data: fromGeojsonVt({ roads: { features } }, { version: 2, extent: EXTENT }).slice().buffer as ArrayBuffer };
}

/** Two regions meeting `border` tiles east of ORIGIN, each serving only its own cut. */
function setupBorder(ways: Way[], border: number, have = [true, true]) {
  const lng = place(border, 0)[0];
  const boxes: Region['bbox'][] = [
    [-12, 50, lng, 62],
    [lng, 50, 4, 62],
  ];
  const archives = boxes.map((bbox) => ({
    getZxy: vi.fn(async (z: number, x: number, y: number) =>
      tileOverlaps(z, x, y, bbox) ? tileOf(ways, z, x, y) : undefined,
    ),
  }));
  const regions = boxes.map(
    (bbox, i): Region => ({
      id: `r${i}`,
      name: `Region ${i}`,
      bbox,
      totalBytes: 1,
      artifacts: [{ kind: 'basemap', filename: `${i}.pmtiles`, path: 'x', bytes: 1 }],
    }),
  );
  const downloaded = regions.filter((_, i) => have[i]);
  const registry = {
    get: (key: string) => archives[Number(key[0])] as unknown as PMTiles,
  } as unknown as TileSourceRegistry;
  return { router: new OfflineRouter({ registry, downloadedRegions: () => downloaded }), archives, downloaded, regions };
}

function setup(ways: Way[]) {
  const getZxy = vi.fn(async (z: number, x: number, y: number, signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return tileOf(ways, z, x, y);
  });
  const region: Region = {
    id: 'test',
    name: 'Test',
    bbox: [-12, 50, 4, 62],
    totalBytes: 1,
    artifacts: [{ kind: 'basemap', filename: 'b.pmtiles', path: 'b.pmtiles', bytes: 1 }],
  };
  const registry = { get: () => ({ getZxy }) as unknown as PMTiles } as unknown as TileSourceRegistry;
  return { router: new OfflineRouter({ registry, downloadedRegions: () => [region] }), getZxy };
}

/** A path wandering east for `tiles` tiles, a vertex every tile. */
const wandering = (tiles: number): [number, number][] =>
  Array.from({ length: tiles + 1 }, (_, i) => [i + 0.3, 0.5 + 3 * Math.sin(i / 6)]);

const nearest = (coords: LngLat[], point: LngLat): number => nearestPointOnPath(coords, point)!.distanceM;

describe('OfflineRouter over a long leg', () => {
  it('routes 100 km along the path, at full detail', async () => {
    const line = wandering(150);
    const { router, getZxy } = setup([{ at: line }]);
    const from = place(...line[0]);
    const to = place(...line[150]);
    expect(distanceMetres(from, to)).toBeGreaterThan(98_000);

    const leg = await router.computeLeg(from, to);

    expect(leg.kind).toBe('snapped');
    // Every vertex of the path is on the route, to within a tile unit or two.
    for (const vertex of line) expect(nearest(leg.coords, place(...vertex))).toBeLessThan(1);
    // Nowhere near the 25,000-odd full-detail tiles of the box between the ends.
    expect(getZxy.mock.calls.filter(([z]) => z === 15).length).toBeLessThan(2_500);
  });

  it('goes round a private road the coarse zoom takes for an open one', async () => {
    const { router } = setup([
      { at: [[0.5, 0.5], [20.5, 0.5]] },
      { at: [[20.5, 0.5], [40.5, 0.5]], access: 'private' },
      { at: [[40.5, 0.5], [60.5, 0.5]] },
      // The open way, well outside the tiles read along the private one.
      { at: [[20.5, 0.5], [30.5, 9.5], [40.5, 0.5]] },
    ]);

    const leg = await router.computeLeg(place(0.5, 0.5), place(60.5, 0.5));

    expect(leg.kind).toBe('snapped');
    expect(nearest(leg.coords, place(30.5, 9.5))).toBeLessThan(1);
    expect(nearest(leg.coords, place(30.5, 0.5))).toBeGreaterThan(1_000);
  });

  it('says there is no way through when the only one is private', async () => {
    const { router } = setup([
      { at: [[0.5, 0.5], [20.5, 0.5]] },
      { at: [[20.5, 0.5], [40.5, 0.5]], access: 'no' },
      { at: [[40.5, 0.5], [60.5, 0.5]] },
    ]);
    const leg = await router.computeLeg(place(0.5, 0.5), place(60.5, 0.5));
    expect(leg).toMatchObject({ kind: 'straight', reason: expect.stringContaining('No connected path') });
  });

  it('starts and ends part way along a path, far from any junction', async () => {
    const { router } = setup([{ at: wandering(90) }]);
    const line = wandering(90);
    const from = place(...line[10]);
    const to = place(...line[80]);
    const leg = await router.computeLeg(from, to);
    expect(leg.kind).toBe('snapped');
    expect(distanceMetres(leg.coords[0], from)).toBeLessThan(1);
    expect(distanceMetres(leg.coords[leg.coords.length - 1], to)).toBeLessThan(1);
  });

  it('weighs a bike route its own way', async () => {
    const { router } = setup([
      { at: [[0.5, 0.5], [60.5, 0.5]], kind: 'path' },
      { at: [[0.5, 0.5], [30.5, 5.5], [60.5, 0.5]], kind: 'minor_road' },
    ]);
    const ends = [place(0.5, 0.5), place(60.5, 0.5)] as const;
    const onRoad = async (costing: 'foot' | 'bicycle'): Promise<number> =>
      nearest((await router.computeLeg(...ends, { costing })).coords, place(30.5, 5.5));
    // Same router both times: one's coarse tiles must not answer for the other.
    expect(await onRoad('foot')).toBeGreaterThan(1_000);
    expect(await onRoad('bicycle')).toBeLessThan(1);
  });

  /** Vertices close enough together that the nearest eight to its start are all its own. */
  const closeTo = (x: number, y: number): [number, number][] =>
    Array.from({ length: 12 }, (_, i) => [x + i * 0.01, y]);

  it.each([
    ['short', 8.5],
    ['long', 60.5],
  ])('starts a %s leg past a path that leads nowhere', async (_, end) => {
    // About 200 m from the way through, and nearer the tap than any of it.
    const { router } = setup([{ at: closeTo(0.5, 0.5) }, { at: [[0.5, 0.8], [end, 0.8]] }]);
    const leg = await router.computeLeg(place(0.5, 0.5), place(end, 0.8));
    expect(leg.kind).toBe('snapped');
    expect(nearest(leg.coords, place(0.5, 0.8))).toBeLessThan(1);
    // The walk over to it is on the line, and counted.
    expect(distanceMetres(leg.coords[0], place(0.5, 0.5))).toBeLessThan(1);
  });

  it.each([
    ['a little', 9],
    // Past the first search's reach, so only the second can find it.
    ['a long', 25],
  ])('keeps to the path that was tapped when it goes %s way round', async (_, out) => {
    const { router } = setup([
      // The near shore of a loch, and the far one 200 m off and more direct.
      { at: [...closeTo(0.5, 0.5), [30.5, 0.5 - out], [60.5, 0.5]] },
      { at: [[0.5, 0.8], [60.5, 0.8], [60.5, 0.5]] },
    ]);
    const leg = await router.computeLeg(place(0.5, 0.5), place(60.5, 0.5));
    expect(leg.kind).toBe('snapped');
    expect(nearest(leg.coords, place(30.5, 0.5 - out))).toBeLessThan(1);
    expect(nearest(leg.coords, place(0.5, 0.8))).toBeGreaterThan(100);
  });

  it('gives up at once when an end is nowhere near a path', async () => {
    const { router, getZxy } = setup([{ at: wandering(90) }]);
    const leg = await router.computeLeg(place(0.3, 0.5), place(80, 30));
    expect(leg.kind).toBe('straight');
    expect(getZxy.mock.calls.length).toBeLessThan(50);
  });

  it('says a leg is too far without reading anything', async () => {
    const { router, getZxy } = setup([{ at: wandering(10) }]);
    const leg = await router.computeLeg(place(0, 0), place(200, 0));
    expect(leg).toMatchObject({ kind: 'straight', reason: expect.stringContaining('Too far') });
    expect(getZxy).not.toHaveBeenCalled();
  });

  it('stops reading when cancelled, and routes properly when asked again', async () => {
    const line = wandering(100);
    const { router, getZxy } = setup([{ at: line }]);
    const controller = new AbortController();
    const serve = getZxy.getMockImplementation()!;
    let reads = 0;
    getZxy.mockImplementation(async (...args) => {
      if (++reads === 200) controller.abort();
      return serve(...args);
    });

    await expect(
      router.computeLeg(place(...line[0]), place(...line[100]), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(reads).toBeLessThan(250);

    expect((await router.computeLeg(place(...line[0]), place(...line[100]))).kind).toBe('snapped');
  });

  it('can be cancelled while re-routing over tiles it already holds', async () => {
    const line = wandering(100);
    const { router } = setup([{ at: line }]);
    const ends = [place(...line[0]), place(...line[100])] as const;
    await router.computeLeg(...ends);

    // A drag's next move arrives as an event, which nothing answered from a cache waits for.
    const controller = new AbortController();
    setTimeout(() => controller.abort());
    await expect(router.computeLeg(...ends, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('OfflineRouter across two regions', () => {
  // A short leg and a long one, each crossing the border away from any tile's edge.
  it.each([
    ['short', 8, 4.4],
    ['long', 150, 70.4],
  ])('routes a %s leg over the border exactly as over one map', async (_, tiles, border) => {
    const line = wandering(tiles);
    const ends = [place(...line[0]), place(...line[tiles])] as const;

    const whole = await setup([{ at: line }]).router.computeLeg(...ends);
    const { router, archives } = setupBorder([{ at: line }], border);
    const split = await router.computeLeg(...ends);

    expect(split.kind).toBe('snapped');
    expect(split.coords).toEqual(whole.coords);
    for (const { getZxy } of archives) expect(getZxy).toHaveBeenCalled();
  });

  it('goes straight, and says why, when one end is off the downloaded maps', async () => {
    const line = wandering(8);
    const { router, archives } = setupBorder([{ at: line }], 4.4, [true, false]);
    const leg = await router.computeLeg(place(...line[0]), place(...line[8]));
    expect(leg).toMatchObject({ kind: 'straight', reason: expect.stringContaining('outside your downloaded maps') });
    expect(archives[0].getZxy).not.toHaveBeenCalled();
  });

  it('uses the second map as soon as it is there', async () => {
    const line = wandering(8);
    const { router, downloaded, regions } = setupBorder([{ at: line }], 4.4, [true, false]);
    const ends = [place(...line[0]), place(...line[8])] as const;
    // Within the first map alone, so its tiles are cached before the other arrives.
    expect((await router.computeLeg(ends[0], place(...line[3]))).kind).toBe('snapped');
    downloaded.push(regions[1]);
    expect((await router.computeLeg(...ends)).kind).toBe('snapped');
  });

  it('reads a border tile from the neighbour when one copy cannot be read', async () => {
    const line = wandering(8);
    const { router, archives } = setupBorder([{ at: line }], 4.4);
    const serve = archives[0].getZxy.getMockImplementation()!;
    const borderX = ORIGIN.x + 4;
    archives[0].getZxy.mockImplementation(async (z, x, y) => {
      if (x === borderX) throw new Error('unreadable');
      return serve(z, x, y);
    });
    expect((await router.computeLeg(place(...line[0]), place(...line[8]))).kind).toBe('snapped');
  });
});

describe('OfflineRouter over a map that stops short of the routing zoom', () => {
  /** A region whose basemap ends at `ceiling`, with the zooms above it in its own file. */
  function setupCapped(ways: Way[], ceiling: number, withNetwork = true) {
    const archive = (from: number, to: number) => ({
      getZxy: vi.fn(async (z: number, x: number, y: number) => (z >= from && z <= to ? tileOf(ways, z, x, y) : undefined)),
    });
    const files: Record<string, ReturnType<typeof archive>> = {
      'b.pmtiles': archive(0, ceiling),
      'n.pmtiles': archive(ceiling + 1, 15),
    };
    const region: Region = {
      id: 'capped',
      name: 'Belgium',
      bbox: [-12, 50, 4, 62],
      totalBytes: 1,
      artifacts: [
        { kind: 'basemap', filename: 'b.pmtiles', path: 'x', bytes: 1, maxzoom: ceiling },
        ...(withNetwork ? [{ kind: 'network', filename: 'n.pmtiles', path: 'x', bytes: 1, maxzoom: 15 }] : []),
      ],
    };
    const registry = { get: (key: string) => files[key] as unknown as PMTiles } as unknown as TileSourceRegistry;
    return { router: new OfflineRouter({ registry, downloadedRegions: () => [region] }), files };
  }

  it.each([
    ['short', 8, 14],
    ['long', 100, 14],
    ['short', 8, 13],
    // Its coarse search needs z14, which is in the network file too.
    ['long', 100, 13],
  ])('routes a %s leg as a full map would (%i tiles, map to z%i)', async (_, tiles, ceiling) => {
    const line = wandering(tiles);
    const ends = [place(...line[0]), place(...line[tiles])] as const;
    const whole = await setup([{ at: line }]).router.computeLeg(...ends);
    const capped = await setupCapped([{ at: line }], ceiling).router.computeLeg(...ends);
    expect(capped.kind).toBe('snapped');
    expect(capped.coords).toEqual(whole.coords);
  });

  it('says the map has no paths, rather than that there is no way through', async () => {
    const line = wandering(8);
    const { router, files } = setupCapped([{ at: line }], 14, false);
    const leg = await router.computeLeg(place(...line[0]), place(...line[8]));
    expect(leg).toMatchObject({ kind: 'straight', reason: 'The downloaded map of Belgium has no paths to route along.' });
    expect(files['b.pmtiles'].getZxy).not.toHaveBeenCalled();
  });
});
