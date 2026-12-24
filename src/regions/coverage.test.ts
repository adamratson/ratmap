// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Map as MLMap } from 'maplibre-gl';
import type { Region, RegionManifest } from './manifest';
import type { TileSourceRegistry } from '../map/tile-source-registry';

const deps = vi.hoisted(() => ({
  fetchManifest: vi.fn(),
  loadCachedManifest: vi.fn(),
  restoreDownloadedRegions: vi.fn(),
  renderFootprints: vi.fn(),
  applyAllStoredVisibility: vi.fn(),
  listArtifactNames: vi.fn(async () => new Set<string>()),
}));

vi.mock('./manifest', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./manifest')>()),
  fetchManifest: deps.fetchManifest,
  loadCachedManifest: deps.loadCachedManifest,
}));
vi.mock('./regions-ui', () => ({ restoreDownloadedRegions: deps.restoreDownloadedRegions }));
vi.mock('./region-footprints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./region-footprints')>()),
  renderFootprints: deps.renderFootprints,
}));
vi.mock('../map/layers', () => ({ applyAllStoredVisibility: deps.applyAllStoredVisibility }));
vi.mock('./opfs-store', () => ({ listArtifactNames: deps.listArtifactNames }));

const { RegionCoverage } = await import('./coverage');

const region = (id: string, name: string, bbox: Region['bbox'], maxzoom = 15): Region => ({
  id,
  name,
  bbox,
  totalBytes: 1,
  artifacts: [{ kind: 'basemap', filename: `${id}-basemap.pmtiles`, path: 'x', bytes: 1, maxzoom }],
});

const LOCHABER = region('lochaber', 'Lochaber', [-5.6, 56.5, -4.6, 57.1]);
const CAIRNGORMS = region('cairngorms', 'Cairngorms', [-4.2, 56.8, -3.2, 57.3]);
const MANIFEST: RegionManifest = { schemaVersion: 1, builtAt: 'x', regions: [LOCHABER, CAIRNGORMS] };

function fakeMap() {
  const handlers: Record<string, Array<() => void>> = {};
  const once: Record<string, Array<() => void>> = {};
  const view = { zoom: 6, lng: -5.0, lat: 56.8 };
  return {
    view,
    move(zoom: number, lng = view.lng, lat = view.lat) {
      Object.assign(view, { zoom, lng, lat });
      for (const handler of handlers.move ?? []) handler();
    },
    fireOnce(event: string) {
      const pending = once[event] ?? [];
      once[event] = [];
      for (const handler of pending) handler();
    },
    pendingOnce: (event: string) => (once[event] ?? []).length,
    on: (event: string, handler: () => void) => void (handlers[event] ??= []).push(handler),
    once: (event: string, handler: () => void) => void (once[event] ??= []).push(handler),
    getZoom: () => view.zoom,
    getCenter: () => ({ lng: view.lng, lat: view.lat }),
  };
}

let map: ReturnType<typeof fakeMap>;
let notice: HTMLButtonElement;
let onOpenRegions: Mock<() => void>;
let onRestoreProblem: Mock<(message: string | null) => void>;
let coverage: InstanceType<typeof RegionCoverage>;

beforeEach(() => {
  vi.clearAllMocks();
  deps.fetchManifest.mockResolvedValue(MANIFEST);
  deps.loadCachedManifest.mockResolvedValue(null);
  deps.listArtifactNames.mockResolvedValue(new Set());
  deps.restoreDownloadedRegions.mockResolvedValue([]);
  map = fakeMap();
  notice = document.createElement('button');
  onOpenRegions = vi.fn();
  onRestoreProblem = vi.fn();
  coverage = new RegionCoverage({
    map: map as unknown as MLMap,
    registry: {} as TileSourceRegistry,
    theme: () => 'dark',
    notice,
    onOpenRegions,
    onRestoreProblem,
  });
  coverage.setStyleReady(true);
});

/** What the last footprint render drew, by region id. */
const drawnIds = () =>
  (deps.renderFootprints.mock.lastCall?.[1] as Array<{ region: Region }> | undefined)?.map((f) => f.region.id);

describe('restoring downloaded regions', () => {
  it('restores what is on disk and knows it for the router', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);

    await coverage.restore();

    expect(deps.restoreDownloadedRegions).toHaveBeenCalledWith(
      map,
      {},
      MANIFEST.regions,
      'dark',
      expect.any(Function),
    );
    expect(coverage.downloadedRegions()).toEqual([LOCHABER]);
    expect(drawnIds()).toEqual(['lochaber']);
  });

  it('falls back to the last catalogue it saw when offline — the cold offline start', async () => {
    deps.fetchManifest.mockRejectedValue(new TypeError('Failed to fetch'));
    deps.loadCachedManifest.mockResolvedValue(MANIFEST);
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);

    await coverage.restore();

    expect(coverage.downloadedRegions()).toEqual([LOCHABER]);
  });

  it('is quiet, not an error, offline with no catalogue ever seen', async () => {
    deps.fetchManifest.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(coverage.restore()).resolves.toBeUndefined();
    expect(coverage.downloadedRegions()).toEqual([]);
  });

  it('names a region it could not draw, and keeps the rest', async () => {
    deps.restoreDownloadedRegions.mockImplementation(async (_m, _r, _regions, _t, onFailure) => {
      onFailure(CAIRNGORMS, new Error('Layer with id already exists'));
      return [LOCHABER];
    });

    await coverage.restore();

    expect(coverage.downloadedRegions()).toEqual([LOCHABER]);
    expect(onRestoreProblem).toHaveBeenLastCalledWith(expect.stringMatching(/Couldn’t draw Cairngorms/));
  });

  it('clears the problem once a restore goes cleanly', async () => {
    await coverage.restore();
    expect(onRestoreProblem).toHaveBeenLastCalledWith(null);
  });

  it('reports a restore that fails outright, instead of rejecting unheard', async () => {
    deps.restoreDownloadedRegions.mockRejectedValue(new Error('OPFS unavailable'));

    await expect(coverage.restore()).resolves.toBeUndefined();
    expect(onRestoreProblem).toHaveBeenLastCalledWith(expect.stringMatching(/OPFS unavailable/));
  });

  it('draws what is on disk without waiting for the network — the one-bar hillside', async () => {
    // Measured before this: with the catalogue request hanging, no region at all after 15 s.
    deps.loadCachedManifest.mockResolvedValue(MANIFEST);
    deps.fetchManifest.mockReturnValue(new Promise(() => {})); // never answers
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);

    void coverage.restore();
    await vi.waitFor(() => expect(coverage.downloadedRegions()).toEqual([LOCHABER]));

    expect(deps.restoreDownloadedRegions).toHaveBeenCalledWith(map, {}, MANIFEST.regions, 'dark', expect.any(Function));
  });

  it('draws once when the fresh catalogue is the one already saved', async () => {
    deps.loadCachedManifest.mockResolvedValue(MANIFEST);
    deps.fetchManifest.mockResolvedValue(MANIFEST);

    await coverage.restore();

    expect(deps.restoreDownloadedRegions).toHaveBeenCalledTimes(1);
  });

  it('draws again from a fresh catalogue that has changed', async () => {
    const newer = { ...MANIFEST, builtAt: 'later', regions: [LOCHABER] };
    deps.loadCachedManifest.mockResolvedValue(MANIFEST);
    deps.fetchManifest.mockResolvedValue(newer);

    await coverage.restore();

    expect(deps.restoreDownloadedRegions).toHaveBeenCalledTimes(2);
    expect(deps.restoreDownloadedRegions).toHaveBeenLastCalledWith(map, {}, newer.regions, 'dark', expect.any(Function));
  });

  it('says so when downloads are on disk but no catalogue survives to describe them', async () => {
    deps.fetchManifest.mockRejectedValue(new TypeError('Failed to fetch'));
    deps.listArtifactNames.mockResolvedValue(new Set(['lochaber-basemap.pmtiles']));

    await coverage.restore();

    expect(onRestoreProblem).toHaveBeenLastCalledWith(expect.stringMatching(/on this phone, but the catalogue/));
  });

  it('re-applies layer visibility after drawing the outlines', async () => {
    await coverage.restore();
    expect(deps.applyAllStoredVisibility).toHaveBeenCalledWith(map);
  });
});

describe('saying when the catalogue arrives', () => {
  // The planner's "no map downloaded here" offer reads the catalogue; a route restored at
  // startup drew its panel before the catalogue came, and was never told.
  it('says so once, when the catalogue first lands, and not for a redraw of the same one', async () => {
    const onCatalogueChange = vi.fn();
    coverage = new RegionCoverage({
      map: map as unknown as MLMap,
      registry: {} as TileSourceRegistry,
      theme: () => 'dark',
      notice,
      onOpenRegions,
      onRestoreProblem,
      onCatalogueChange,
    });
    coverage.setStyleReady(true);
    deps.loadCachedManifest.mockResolvedValue(MANIFEST);

    await coverage.restore();
    await vi.waitFor(() => expect(onCatalogueChange).toHaveBeenCalled());
    const calls = onCatalogueChange.mock.calls.length;
    await coverage.restore();
    expect(onCatalogueChange).toHaveBeenCalledTimes(calls);
  });
});

describe('saying when the regions on the device change', () => {
  // The planner measures routes against what is downloaded. A route opened before the
  // startup restore finished was measured against nothing, and nothing told it otherwise.
  let onDownloadedChange: Mock<() => void>;

  beforeEach(() => {
    onDownloadedChange = vi.fn();
    coverage = new RegionCoverage({
      map: map as unknown as MLMap,
      registry: {} as TileSourceRegistry,
      theme: () => 'dark',
      notice,
      onOpenRegions,
      onRestoreProblem,
      onDownloadedChange,
    });
    coverage.setStyleReady(true);
  });

  it('says so once the startup restore has read them off disk', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);

    await coverage.restore();

    expect(onDownloadedChange).toHaveBeenCalledTimes(1);
  });

  it('says so as soon as what is on disk is drawn, not after the network has answered', async () => {
    deps.loadCachedManifest.mockResolvedValue(MANIFEST);
    deps.fetchManifest.mockReturnValue(new Promise(() => {})); // never answers
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);

    void coverage.restore();

    await vi.waitFor(() => expect(onDownloadedChange).toHaveBeenCalledTimes(1));
  });

  it('stays quiet when a restore finds what was already there — a theme change redraws it all', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);

    await coverage.restore();
    await coverage.restore();

    expect(onDownloadedChange).toHaveBeenCalledTimes(1);
  });

  it('stays quiet with nothing downloaded', async () => {
    await coverage.restore();
    expect(onDownloadedChange).not.toHaveBeenCalled();
  });

  it('says so again when a region is deleted', async () => {
    deps.restoreDownloadedRegions.mockResolvedValueOnce([LOCHABER, CAIRNGORMS]).mockResolvedValue([LOCHABER]);

    await coverage.restore();
    await coverage.restore();

    expect(onDownloadedChange).toHaveBeenCalledTimes(2);
  });

  it('says so when a region gains an archive, as an Update gives it', async () => {
    const updated = {
      ...LOCHABER,
      artifacts: [...LOCHABER.artifacts, { kind: 'sac', filename: 'lochaber-sac.pmtiles', path: 'x', bytes: 1 }],
    };
    deps.restoreDownloadedRegions.mockResolvedValueOnce([LOCHABER]).mockResolvedValue([updated]);

    await coverage.restore();
    await coverage.restore();

    expect(onDownloadedChange).toHaveBeenCalledTimes(2);
  });
});

describe('a downloaded map with no paths to route along', () => {
  const BEN_NEVIS: [number, number] = [-5.0, 56.8];
  const capped = region('lochaber', 'Lochaber', [-5.6, 56.5, -4.6, 57.1], 14);
  const network = { kind: 'network', filename: 'lochaber-network-1.pmtiles', path: 'x', bytes: 1, maxzoom: 15 };

  it('is named, with nothing to do about it while the catalogue has no network for it', async () => {
    const unlisted = { ...capped, id: 'unlisted' };
    deps.restoreDownloadedRegions.mockResolvedValue([unlisted]);
    await coverage.restore();
    expect(coverage.regionWithoutPaths([BEN_NEVIS])).toEqual({ region: unlisted, canUpdate: false });
  });

  it('is nothing to say once the network is on disk, or where a full map covers the point', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([{ ...capped, artifacts: [...capped.artifacts, network] }]);
    await coverage.restore();
    expect(coverage.regionWithoutPaths([BEN_NEVIS])).toBeNull();

    deps.restoreDownloadedRegions.mockResolvedValue([capped, region('scotland', 'Scotland', [-8, 54, 0, 61])]);
    await coverage.restore();
    expect(coverage.regionWithoutPaths([BEN_NEVIS])).toBeNull();
  });

  it('can be updated when the catalogue has a file that would fix it', async () => {
    // MANIFEST's Lochaber is routable: what is on disk is an older cut of it.
    deps.restoreDownloadedRegions.mockResolvedValue([capped]);
    await coverage.restore();
    await vi.waitFor(() => expect(coverage.regionWithoutPaths([BEN_NEVIS])).toEqual({ region: LOCHABER, canUpdate: true }));
  });

  it('leaves a point with no map at all to the download offer', () => {
    expect(coverage.regionWithoutPaths([BEN_NEVIS])).toBeNull();
  });
});

describe('what to download for a route with no map under it', () => {
  const BEN_NEVIS: [number, number] = [-5.0, 56.8];
  const GLENCOE: [number, number] = [-5.1, 56.68];
  const AVIEMORE: [number, number] = [-3.8, 57.2];

  it('has nothing to say until the catalogue is known', () => {
    expect(coverage.regionOfferFor([BEN_NEVIS])).toBeNull();
  });

  it('names the region that holds the whole route', async () => {
    await coverage.restore();
    await vi.waitFor(() =>
      expect(coverage.regionOfferFor([BEN_NEVIS, GLENCOE])).toEqual({
        kind: 'region',
        region: LOCHABER,
        partly: false,
      }),
    );
  });

  it('says so when no one region holds it', async () => {
    await coverage.restore();
    await vi.waitFor(() =>
      expect(coverage.regionOfferFor([BEN_NEVIS, AVIEMORE])).toEqual({ kind: 'spans' }),
    );
  });

  it('names the other region when one end is already downloaded', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);
    await coverage.restore();
    await vi.waitFor(() =>
      expect(coverage.regionOfferFor([BEN_NEVIS, AVIEMORE])).toEqual({
        kind: 'region',
        region: CAIRNGORMS,
        partly: true,
      }),
    );
  });

  it('offers nothing when two downloaded regions hold it between them', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER, CAIRNGORMS]);
    await coverage.restore();
    expect(coverage.regionOfferFor([BEN_NEVIS, AVIEMORE])).toBeNull();
  });

  it('offers nothing once a downloaded region covers it', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);
    await coverage.restore();
    expect(coverage.regionOfferFor([BEN_NEVIS, GLENCOE])).toBeNull();
  });
});

describe('drawing the coverage outlines', () => {
  it('waits for a style that will accept them, then draws', async () => {
    // A restore can finish before the style exists; addSource would throw.
    coverage.setStyleReady(false);
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);

    await coverage.restore();
    expect(deps.renderFootprints).not.toHaveBeenCalled();
    expect(map.pendingOnce('styledata')).toBe(1);

    coverage.setStyleReady(true);
    map.fireOnce('styledata');
    expect(drawnIds()).toEqual(['lochaber']);
  });
});

describe('the detail notice', () => {
  it('stays hidden while the map has real data at this zoom', async () => {
    await coverage.restore();
    map.move(6);
    expect(notice.hidden).toBe(true);
  });

  it('names the download that fixes a stretched map', async () => {
    await coverage.restore();
    map.move(12, -5.0, 56.8);

    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe('Limited detail here — get Lochaber');
  });

  it('follows the map on a pan, not only on a zoom', async () => {
    await coverage.restore();
    map.move(12, -5.0, 56.8);
    map.move(12, -3.7, 57.05);

    expect(notice.textContent).toBe('Limited detail here — get Cairngorms');
    // And outlines what it is offering.
    expect(drawnIds()).toEqual(['cairngorms']);
  });

  it('falls back to a plain warning where no region covers the view', async () => {
    await coverage.restore();
    map.move(12, 20, 0);

    expect(notice.textContent).toBe('Limited detail at this zoom');
  });

  it('goes away over a downloaded region, whose data reaches this zoom', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);
    await coverage.restore();
    map.move(12, -5.0, 56.8);

    expect(notice.hidden).toBe(true);
  });

  it('comes back after the region is deleted — the ceiling is lowered, not only raised', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);
    await coverage.restore();
    deps.restoreDownloadedRegions.mockResolvedValue([]);
    await coverage.restore();

    map.move(12, -5.0, 56.8);
    expect(notice.hidden).toBe(false);
  });

  describe('where a downloaded region overlaps one that is not', () => {
    // The real boxes: North West England's north-east corner lies inside North East
    // England's south-west corner.
    const NORTH_EAST = region('england-north-east', 'North East England', [-2.6907, 54.4502, -1.1016, 55.8487]);
    const NORTH_WEST = region('england-north-west', 'North West England', [-3.9075, 52.9455, -1.908, 55.1886]);
    const OVERLAP: [number, number] = [-2.3, 54.8];

    beforeEach(() => {
      deps.fetchManifest.mockResolvedValue({ ...MANIFEST, regions: [NORTH_EAST, NORTH_WEST] });
      deps.restoreDownloadedRegions.mockResolvedValue([NORTH_EAST]);
    });

    it('does not offer the other region, even past the downloaded one’s ceiling', async () => {
      await coverage.restore();
      map.move(18, ...OVERLAP);

      // Nothing to download here, so nothing to say.
      expect(notice.hidden).toBe(true);
      expect(drawnIds()).toEqual(['england-north-east']);
    });

    it('stays hidden there at hiking zoom', async () => {
      await coverage.restore();
      map.move(14, ...OVERLAP);

      expect(notice.hidden).toBe(true);
    });

    it('still offers it just outside the downloaded box', async () => {
      await coverage.restore();
      map.move(12, -3.0, 54.5);

      expect(notice.hidden).toBe(false);
      expect(notice.textContent).toBe('Limited detail here — get North West England');
    });
  });

  describe('at Fort William, where Ireland’s box reaches into Scotland', () => {
    // The catalogue's real boxes (infra/regions.json).
    const SCOTLAND = region('scotland', 'Scotland', [-14.8615, 54.54, 0.2161, 61.1356]);
    const IRELAND = region('ireland-and-northern-ireland', 'Ireland and Northern Ireland', [-14.4022, 49.6, -5.0593, 56.8655]);
    const FORT_WILLIAM: [number, number] = [-5.1121, 56.8167];

    beforeEach(() => {
      deps.fetchManifest.mockResolvedValue({ ...MANIFEST, regions: [SCOTLAND, IRELAND] });
    });

    it('offers Scotland, not Ireland', async () => {
      deps.restoreDownloadedRegions.mockResolvedValue([]);
      await coverage.restore();
      map.move(12, ...FORT_WILLIAM);

      expect(notice.textContent).toBe('Limited detail here — get Scotland');
    });

    it('offers nothing at all once Scotland is downloaded, at any zoom', async () => {
      deps.restoreDownloadedRegions.mockResolvedValue([SCOTLAND]);
      await coverage.restore();

      for (const zoom of [12, 15, 18, 22]) {
        map.move(zoom, ...FORT_WILLIAM);
        expect(notice.hidden).toBe(true);
        expect(drawnIds()).toEqual(['scotland']);
      }
    });
  });

  it('warns over undownloaded country even with a region downloaded elsewhere', async () => {
    deps.restoreDownloadedRegions.mockResolvedValue([LOCHABER]);
    await coverage.restore();
    map.move(12, -3.7, 57.05);

    expect(notice.textContent).toBe('Limited detail here — get Cairngorms');
  });

  it('stops outlining the offer once zoomed back out', async () => {
    await coverage.restore();
    map.move(12, -5.0, 56.8);
    expect(drawnIds()).toEqual(['lochaber']);

    map.move(6);
    expect(notice.hidden).toBe(true);
    expect(drawnIds()).toEqual([]);
  });

  it('redraws the outlines only when the offered region changes, not on every frame', async () => {
    await coverage.restore();
    deps.renderFootprints.mockClear();

    for (let i = 0; i < 10; i++) map.move(12 + i * 0.1, -5.0, 56.8);

    expect(deps.renderFootprints).toHaveBeenCalledTimes(1);
  });

  it('opens the regions sheet when tapped', () => {
    notice.click();
    expect(onOpenRegions).toHaveBeenCalled();
  });
});
