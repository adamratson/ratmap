import { describe, expect, it } from 'vitest';
import { COARSE_ZOOM, childTiles, coarseTiles, coarseWay, contractTile, tileIsNear } from './coarse-network';
import { globalToLngLat, type PathLine, type TileCoord } from './path-tiles';

const TILE: TileCoord = { z: COARSE_ZOOM, x: 7964, y: 5036 };
const at = (x: number, y: number, tile = TILE): [number, number] => [tile.x * 4096 + x, tile.y * 4096 + y];
const way = (points: [number, number][], kind = 'path'): PathLine => ({
  coords: points.flatMap(([x, y]) => at(x, y)),
  kind,
  kindDetail: null,
  name: null,
});
const lngLat = (x: number, y: number): [number, number] => {
  const [gx, gy] = at(x, y);
  return globalToLngLat(gx, gy, 4096 * 2 ** COARSE_ZOOM);
};

describe('contractTile', () => {
  it('drops the bends and keeps the length', () => {
    const bent = contractTile([way([[1000, 1000], [1000, 2000], [2000, 2000]])], TILE, 'foot');
    const straight = contractTile([way([[1000, 1000], [3000, 1000]])], TILE, 'foot');
    expect(bent.nodes).toHaveLength(4);
    expect(bent.costs).toHaveLength(1);
    expect(bent.costs[0]).toBeCloseTo(straight.costs[0], 1);
  });

  it('keeps a vertex two ways share', () => {
    const { costs } = contractTile(
      [way([[1000, 1000], [2000, 1000], [3000, 1000]]), way([[2000, 1000], [2000, 3000]])],
      TILE,
      'foot',
    );
    expect(costs).toHaveLength(3);
  });

  it('keeps every bend round an end of the leg', () => {
    const { costs } = contractTile([way([[1000, 1000], [1000, 2000], [2000, 2000]])], TILE, 'foot', true);
    expect(costs).toHaveLength(2);
  });

  it('joins a way that stops on the line of another, with no vertex there', () => {
    const { costs, gapCosts } = contractTile(
      [way([[1000, 1000], [3000, 1000]]), way([[2000, 1010], [2000, 3000]])],
      TILE,
      'foot',
    );
    expect(costs).toHaveLength(3);
    expect(gapCosts).toHaveLength(0);
  });

  it('only offers a wider gap, to be used if nothing else joins the two', () => {
    // 45 units is about 15 m here.
    const { costs, gapCosts } = contractTile(
      [way([[1000, 1000], [2000, 1000]]), way([[2045, 1000], [3000, 1000]])],
      TILE,
      'foot',
    );
    expect(costs).toHaveLength(2);
    expect(gapCosts.length).toBeGreaterThan(0);
  });
});

describe('coarseWay', () => {
  const network = (lines: PathLine[]) => [{ tile: TILE, network: contractTile(lines, TILE, 'foot', true) }];

  it('names the tiles the way runs through', () => {
    expect(coarseWay(network([way([[500, 500], [3500, 500]])]), lngLat(500, 500), lngLat(3500, 500), 250)).toEqual([TILE]);
  });

  it('crosses a small gap only where it must', () => {
    const lines = [way([[500, 500], [2000, 500]]), way([[2045, 500], [3500, 500]])];
    expect(coarseWay(network(lines), lngLat(500, 500), lngLat(3500, 500), 250)).toEqual([TILE]);
  });

  it('is null when nothing joins the two ends', () => {
    const lines = [way([[500, 500], [1500, 500]]), way([[2500, 500], [3500, 500]])];
    expect(coarseWay(network(lines), lngLat(500, 500), lngLat(3500, 500), 250)).toBeNull();
  });

  it('crosses between a coarse tile and a full-detail one beside it', () => {
    const next = { ...TILE, x: TILE.x + 1 };
    // The same way in the next tile, at twice the resolution and a unit out at the seam.
    const child = childTiles(next)[0];
    const fine: PathLine = {
      coords: [...at(0, 1003, child), ...at(3000, 1000, child)],
      kind: 'path',
      kindDetail: null,
      name: null,
    };
    const tiles = [
      { tile: TILE, network: contractTile([way([[500, 500], [4096, 500]])], TILE, 'foot', true) },
      { tile: child, network: contractTile([fine], child, 'foot', true) },
    ];
    const end = globalToLngLat(...at(3000, 1000, child), 4096 * 2 ** child.z);
    expect(coarseWay(tiles, lngLat(500, 500), end, 250)).toEqual([TILE, child]);
  });
});

describe('coarseTiles', () => {
  const from = lngLat(2048, 2048);
  const to: [number, number] = [from[0] + 1, from[1] + 0.3];

  it('covers both ends, and more of the country as the detour grows', () => {
    const near = coarseTiles(from, to, 1.15);
    expect(near.some((tile) => tileIsNear(tile, from, 0))).toBe(true);
    expect(near.some((tile) => tileIsNear(tile, to, 0))).toBe(true);
    expect(coarseTiles(from, to, 1.5).length).toBeGreaterThan(near.length * 2);
  });
});
