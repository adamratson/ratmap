import type { Map as MLMap } from 'maplibre-gl';
import { BASEMAP_MAX_ZOOM } from '../app/config';
import { describeDetailLimit } from '../map/detail-limit';
import { applyAllStoredVisibility } from '../map/layers';
import type { TileSourceRegistry } from '../map/tile-source-registry';
import type { Theme } from '../ui/theme';
import {
  bestAvailableZoom,
  fetchManifest,
  loadCachedManifest,
  type Region,
  type RegionManifest,
} from './manifest';
import { hasPathNetwork } from './path-network';
import { listArtifactNames } from './opfs-store';
import {
  contains,
  regionAt,
  regionCovering,
  renderFootprints,
  visibleFootprints,
  type Footprint,
} from './region-footprints';
import { restoreDownloadedRegions } from './regions-ui';

// What detail the map has, and where more could come from: the downloaded regions restored
// onto the map, the coverage outlines, and the notice that says when the map is being
// stretched past its data (§8.2 catalog-only makes that reachable).

/** What {@link RegionCoverage.regionOfferFor} found for a route with no map under it. */
export type RouteRegionOffer =
  /** One region holds everything missing. `partly`: the rest is downloaded already. */
  | { kind: 'region'; region: Region; partly: boolean }
  /** It would take more than one. */
  | { kind: 'spans' };

export interface RegionCoverageOptions {
  map: MLMap;
  registry: TileSourceRegistry;
  theme: () => Theme;
  /** The "Limited detail here" button over the map. */
  notice: HTMLButtonElement;
  /** Tapping the notice. */
  onOpenRegions: () => void;
  /**
   * What went wrong restoring downloaded regions, in words for the user — or null once a
   * restore has gone cleanly. A standing condition rather than a toast: it stays true
   * until something changes it.
   */
  onRestoreProblem?: (message: string | null) => void;
  /**
   * The regions on this device have changed: read off disk at startup, or after a download
   * or a delete. Anything worked out from the old set has to be worked out again. At
   * startup nothing else says so, and a route opened in the first moments went on reading
   * "Elevation profile needs a downloaded region" over one that had been there all along.
   */
  onDownloadedChange?: () => void;
  /**
   * The catalogue of regions on offer has arrived, or changed. What depends on it — the
   * planner's "no map downloaded here, get Scotland" — was worked out against none, if it
   * was drawn before.
   */
  onCatalogueChange?: () => void;
}

export class RegionCoverage {
  private readonly map: MLMap;
  private readonly registry: TileSourceRegistry;
  private readonly theme: () => Theme;
  private readonly notice: HTMLButtonElement;
  private readonly onRestoreProblem?: (message: string | null) => void;
  private readonly onDownloadedChange?: () => void;
  private readonly onCatalogueChange?: () => void;

  /**
   * Regions whose archives are actually present in OPFS.
   *
   * The route planner reads its network and its elevation data straight out of these
   * archives (Phase 4), so it needs to know which ones are live — not which ones the
   * catalogue lists.
   */
  private downloaded: Region[] = [];

  /**
   * Everything the catalogue offers, downloaded or not.
   *
   * Kept alongside {@link downloaded} so the map can show where detail *could* come
   * from, not only where it already has some.
   */
  private catalogue: Region[] = [];

  /**
   * The one region the detail notice is currently offering, if any.
   *
   * Drawn alongside the downloaded ones so "get Lochaber" has a visible extent — otherwise
   * the notice names a place without showing how much of the screen it would cover.
   */
  private offeredRegionId: string | null = null;

  /**
   * Whether the style is installed, i.e. whether it will accept sources and layers.
   *
   * Deliberately not `map.isStyleLoaded()`: that is also false while *tiles* are still
   * arriving, which is the normal state for a second or so after every pan, zoom and
   * download. Anything that gated on it and then deferred to `map.once('load', …)` was
   * waiting for an event that had already fired — see drawFootprints, where that combination
   * meant the coverage outlines were never drawn at all on a cold start. What `addSource`
   * actually requires is a ready style, which is precisely when main.ts's installAppLayers
   * marks it.
   */
  private styleReady = false;

  constructor(options: RegionCoverageOptions) {
    this.map = options.map;
    this.registry = options.registry;
    this.theme = options.theme;
    this.notice = options.notice;
    this.onRestoreProblem = options.onRestoreProblem;
    this.onDownloadedChange = options.onDownloadedChange;
    this.onCatalogueChange = options.onCatalogueChange;

    // `move`, not `zoom`: the notice names whichever region covers the map's *centre*
    // (`covering` below), so it has to be re-evaluated on a pure pan too, not only when the
    // zoom level changes — `zoom` alone left the suggested region stuck on whatever was
    // centred when the last zoom happened, silently wrong after any drag. `move` fires for
    // zoom changes as well (they are a movement), so this also replaces the old listener
    // rather than adding a second one beside it.
    this.map.on('move', this.renderDetailLimit);
    this.map.on('load', this.renderDetailLimit);

    this.notice.addEventListener('click', () => options.onOpenRegions());
  }

  /** The regions actually on this device. */
  downloadedRegions(): Region[] {
    return this.downloaded;
  }

  /** Set false when the style is being replaced, and true once it will accept layers. */
  setStyleReady(ready: boolean): void {
    this.styleReady = ready;
  }

  /**
   * Redraw every downloaded region from OPFS, and the coverage around them.
   *
   * Never rejects. It runs at startup and after every download, fire-and-forget, so a
   * rejection here was an unhandled one: no regions on the map, and nothing on screen to
   * say why.
   */
  async restore(): Promise<void> {
    try {
      await this.restoreRegions();
    } catch (err) {
      this.onRestoreProblem?.(
        `Couldn’t restore downloaded regions: ${(err as Error)?.message ?? 'unknown error'}`,
      );
    }
  }

  /**
   * Draw from the copy saved on the phone first, then from the network's if it differs.
   *
   * The other way round, as it used to be, the map waited on the network before drawing
   * what was already on disk — fine offline, where the request fails at once, and useless
   * on the connection a hillside actually has, which neither works nor fails: measured, no
   * downloaded region at all after 15 s. What is on disk no longer waits for anything.
   */
  private async restoreRegions(): Promise<void> {
    const cached = await loadCachedManifest();
    if (cached) await this.drawFrom(cached.regions);

    let fresh: RegionManifest | null = null;
    try {
      fresh = await fetchManifest();
    } catch {
      // Offline, a connection too weak to answer in time, or a catalogue newer than this
      // build (the regions sheet says which). What is on disk is already drawn.
    }

    if (fresh) {
      // A catalogue can gain an artifact kind or a region; drawing is idempotent, so
      // anything already on the map is left alone and only what is new is added.
      if (!cached || fresh.builtAt !== cached.builtAt) await this.drawFrom(fresh.regions);
      return;
    }

    if (!cached) await this.reportUnreadableDownloads();
  }

  /** Restore the downloaded regions among `regions`, and report any that would not draw. */
  private async drawFrom(regions: Region[]): Promise<void> {
    const failed: string[] = [];
    let restored: Region[];
    try {
      restored = await restoreDownloadedRegions(this.map, this.registry, regions, this.theme(), (region) =>
        failed.push(region.name),
      );
    } catch (err) {
      // Before any region was drawn: reading what is on disk failed outright.
      this.onRestoreProblem?.(
        `Couldn’t read downloaded regions from storage: ${(err as Error)?.message ?? 'unknown error'}`,
      );
      return;
    }

    // Compared rather than announced on every draw: a theme change redraws everything, and
    // the cached catalogue and the fresh one usually describe the same regions.
    const changed = downloadedKey(restored) !== downloadedKey(this.downloaded);
    const catalogueChanged = downloadedKey(regions) !== downloadedKey(this.catalogue);
    this.downloaded = restored;
    this.catalogue = regions;
    // Deleting a region has to bring the notice back, as much as downloading one hides it.
    this.renderDetailLimit();
    this.drawFootprints();
    this.onRestoreProblem?.(
      failed.length > 0
        ? `Couldn’t draw ${failed.join(', ')} from storage.`
        : null,
    );
    if (changed) this.onDownloadedChange?.();
    if (catalogueChanged) this.onCatalogueChange?.();
  }

  /**
   * No catalogue from anywhere — but are there downloads on disk that it would describe?
   *
   * Then they cannot be drawn, and the person holding the phone should hear that from the
   * app rather than find a blank map on the hill. (The saved copy is written by every
   * catalogue fetch, so this takes losing it after downloading, and then no signal.)
   */
  private async reportUnreadableDownloads(): Promise<void> {
    let names: Set<string>;
    try {
      names = await listArtifactNames();
    } catch {
      return; // No OPFS, so nothing downloaded either.
    }
    if ([...names].some((name) => name.endsWith('.pmtiles'))) {
      this.onRestoreProblem?.(
        'Downloaded regions are on this phone, but the catalogue that describes them isn’t, so they can’t be drawn.',
      );
    }
  }

  /**
   * How far the data under `point` actually reaches: the best of the downloaded regions
   * covering it, or the worldwide map's ceiling where none does.
   *
   * Per place, not one figure for the whole device. A single ceiling taken from every
   * download hid the notice over undownloaded country the moment anything was downloaded,
   * and past that ceiling it fired inside a downloaded region and offered the neighbouring
   * one — "get North West England" over a corner North East England already covers.
   *
   * Read from the artifacts' real PMTiles zoom ranges rather than a constant — a hardcoded
   * guess drifts from whatever the pipeline last built and made the notice fire over a
   * fully-downloaded region.
   *
   * The box is the real coverage, not an approximation of it. Every region artifact is a
   * `pmtiles extract --bbox` of a worldwide archive, cut with exactly the catalogue's box
   * (infra/scripts/build-region.sh), so a downloaded Ireland holds full detail at Fort
   * William, in the corner of its box that reaches into Scotland. Asking the archives
   * whether a tile exists here would give the same answer at the cost of a read per frame.
   */
  private dataHere(point: [number, number]): { maxZoom: number; fromRegion: boolean } {
    const here = this.downloaded.filter((region) => contains(region.bbox, point));
    return here.length > 0
      ? { maxZoom: bestAvailableZoom(here, BASEMAP_MAX_ZOOM), fromRegion: true }
      : { maxZoom: BASEMAP_MAX_ZOOM, fromRegion: false };
  }

  /** Current coverage, downloaded state and all. */
  /**
   * What to download for a route that arrived with no map under it.
   *
   * Null when the downloaded regions already hold every point between them, or when the
   * catalogue has not loaded and there is nothing true to say. Which of them holds which
   * point does not matter: routes and their profiles cross from one into the next.
   */
  regionOfferFor(points: readonly [number, number][]): RouteRegionOffer | null {
    const footprints = this.footprints();
    if (footprints.length === 0) return null;
    const missing = points.filter((point) => !regionAt(footprints, point, { downloaded: true }));
    if (missing.length === 0) return null;
    const region = regionCovering(footprints, missing);
    return region ? { kind: 'region', region, partly: missing.length < points.length } : { kind: 'spans' };
  }

  /**
   * The first downloaded region under these points that has a map but no paths to route
   * along, and whether updating it would add them. Null where every point is routable, or
   * has no map at all, which is {@link regionOfferFor}'s to say.
   */
  regionWithoutPaths(points: readonly [number, number][]): { region: Region; canUpdate: boolean } | null {
    for (const point of points) {
      const here = this.downloaded.filter((region) => contains(region.bbox, point));
      if (here.length === 0 || here.some(hasPathNetwork)) continue;
      // What is on disk is this region less the files it has not got yet: the catalogue
      // has the rest.
      const listed = here.map(({ id }) => this.catalogue.find((region) => region.id === id));
      const update = listed.find((region) => region && hasPathNetwork(region));
      return { region: update ?? here[0], canUpdate: update !== undefined };
    }
    return null;
  }

  private footprints(): Footprint[] {
    const have = new Set(this.downloaded.map((region) => region.id));
    return this.catalogue.map((region) => ({ region, downloaded: have.has(region.id) }));
  }

  /** An arrow, so the same reference can be handed to `map.once` as a retry. */
  private readonly drawFootprints = (): void => {
    // The style has to exist first — this runs from a restore that can finish before the
    // map has loaded, and addSource throws on a style that is not ready.
    if (!this.styleReady) {
      // `styledata` rather than `load`: it fires on the way to a ready style *and* on every
      // theme swap, so a retry registered after load has already gone by still gets its
      // chance. Re-entering here simply re-arms it.
      this.map.once('styledata', this.drawFootprints);
      return;
    }
    renderFootprints(this.map, visibleFootprints(this.footprints(), this.offeredRegionId));
    applyAllStoredVisibility(this.map);
  };

  private readonly renderDetailLimit = (): void => {
    const centre = this.map.getCenter();
    const point: [number, number] = [centre.lng, centre.lat];
    const data = this.dataHere(point);
    const state = describeDetailLimit(this.map.getZoom(), data.maxZoom, { fromRegion: data.fromRegion });
    this.notice.hidden = !state.overzoomed;

    // Naming the region turns a complaint into an instruction. The notice reports that the
    // map is stretched here; the thing that fixes it is a specific download, and until now
    // nothing connected the two — you had to open a list of four names and work out for
    // yourself which one you were looking at.
    //
    // Never over a downloaded region: describeDetailLimit keeps quiet there, since past
    // its own ceiling another region would not add anything.
    const covering =
      state.overzoomed
        ? regionAt(this.footprints(), point, { downloaded: false })
        : null;

    if (state.overzoomed) {
      this.notice.textContent = covering
        ? `Limited detail here — get ${covering.name}`
        : (state.label ?? '');
      this.notice.title = state.detail ?? '';
    }

    // Withdrawn along with the notice, too: returning early once the notice was hidden left
    // the last offer outlined on the map after zooming back out, pointing at nothing.
    //
    // Only when it changes: this runs on every zoom frame, and re-feeding the source on
    // each one would be work for an identical result.
    if ((covering?.id ?? null) !== this.offeredRegionId) {
      this.offeredRegionId = covering?.id ?? null;
      this.drawFootprints();
    }
  };
}

/**
 * What a set of downloaded regions is, for telling whether it changed: which regions, and
 * which archives each one has — gaining an artifact (an Update) changes what can be read.
 * Sorted, so two catalogues listing the same things in another order compare equal.
 */
function downloadedKey(regions: readonly Region[]): string {
  return regions
    .map((region) => `${region.id}:${region.artifacts.map((artifact) => artifact.filename).sort().join(',')}`)
    .sort()
    .join('|');
}
