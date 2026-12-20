import type { Map as MLMap } from 'maplibre-gl';
import {
  CatalogueTooNew,
  fetchManifest,
  formatBytes,
  formatDuration,
  loadCachedManifest,
  type Region,
  type RegionManifest,
} from './manifest';
import {
  deleteRegion,
  downloadRegion,
  regionStatuses,
  DownloadCancelled,
  DownloadStalled,
  type DownloadProgress,
  type RegionDiskState,
} from './downloader';
import { addRegionToMap, removeRegionFromMap } from './region-layers';
import { evaluateGate, readStorage } from './storage-budget';
import { deleteOrphan, findOrphans, type OrphanRegion } from './orphans';
import type { TileSourceRegistry } from '../map/tile-source-registry';
import type { OfflineState } from '../app/update';
import type { Theme } from '../ui/theme';

/** How long a delete stays armed before reverting to its safe label. */
const ARM_TIMEOUT_MS = 5000;

/**
 * How many regions not yet on the phone to offer before the user has typed anything.
 *
 * The catalogue covers the whole globe, so listing it is not a list — it is a wall. What
 * someone opening this sheet almost always wants is the ground they are looking at, which
 * is what the map is already centred on. Four, not six (2026-12-01): the rest is a search
 * away, and every row is sheet over the map.
 */
const NEARBY_COUNT = 4;

/**
 * Whether the Downloaded fold is open. Kept across drawings, as the sheet redraws itself
 * after every download and delete: an update finishing must not fold away the next one's
 * progress.
 */
let heldOpen = false;

/** Set while Update all works through its list, one region at a time. */
let updatingAll = false;

/** Cap on search results: a one-letter query matches half the planet. */
const MAX_RESULTS = 40;

/**
 * Detaches the previous render's map listener.
 *
 * The sheet re-renders itself after every download and delete, and each render subscribes
 * to the map — without this they would stack up, every one of them redrawing the same
 * list on every pan.
 */
let stopFollowingMap: (() => void) | null = null;

/** The parts of a region's row that show a download. */
interface RowParts {
  action: HTMLButtonElement;
  progress: HTMLElement;
  bar: HTMLElement;
  label: HTMLElement;
}

/** A download under way, held apart from any one drawing of the sheet. */
interface RunningDownload {
  controller: AbortController;
  /** The latest report, so a row drawn part-way through starts from where it has got to. */
  progress: DownloadProgress | null;
}

/**
 * Downloads in progress, by region id.
 *
 * Kept here rather than in the row that started one. The sheet is redrawn on every search
 * keystroke, every time it is reopened and as the map pans, and a download held only by
 * its row's own closures outlived the row: the new row read Resume, with no progress and
 * no Cancel, while the download ran on unseen — holding the screen awake and the app
 * update back — and a tap on that Resume started a second download of the same files.
 */
const running = new Map<string, RunningDownload>();

/** Regions whose storage checks are under way, so a second tap cannot start a second. */
const starting = new Set<string>();

/**
 * The row drawn most recently for each region, which is where its download reports —
 * whichever drawing of the sheet the download was started from.
 */
const rows = new Map<string, RowParts>();

interface DrawnSheet {
  container: HTMLElement;
  list: HTMLUListElement;
  deps: RegionsUiDeps;
}

/**
 * The sheet as last drawn, for a download or delete finishing to redraw.
 *
 * Only while it is still showing: every view draws into the same sheet body, and a
 * download that finished while someone was reading a summit card, or planning a route,
 * drew the regions list straight over it.
 */
let currentSheet: DrawnSheet | null = null;

function refreshSheet(): void {
  if (!currentSheet?.container.contains(currentSheet.list)) return;
  void renderRegionsSheet(currentSheet.deps);
}

/** Stops the current drawing listening to its search box — see renderRegionsSheet. */
let detachSearch: (() => void) | null = null;

export interface RegionsUiDeps {
  map: MLMap;
  registry: TileSourceRegistry;
  /** A getter, not a value: the theme can change while a download is running. */
  theme(): Theme;
  container: HTMLElement;
  onStatus(message: string, kind: 'ok' | 'warn' | 'error'): void;
  /** Open on this search, when something has already said which region is wanted. */
  initialQuery?: string;
  /**
   * A search box outside the sheet to filter with — the app's main one — instead of a box
   * of the view's own. Two boxes stacked looked like the same thing twice; hiding the main
   * one moved the whole peek row up and down every time Maps opened and closed. One box
   * that stays put and changes what it searches does neither. Its value is the query, so
   * an `initialQuery` goes in it before the view is drawn.
   */
  searchInput?: HTMLInputElement;
  /**
   * What is on disk may have changed: after every download attempt, since a paused or
   * failed one can still have completed some artifacts, and after a delete. Not after a
   * refusal, which changes nothing.
   */
  onRegionsChanged?(): void;
  /**
   * Whether the app itself can open with no signal (app/update.ts). A region is only
   * worth downloading if it can be; see the gate in startDownload.
   */
  offlineState?(): OfflineState;
}

/**
 * Loads every already-downloaded region into the map. Called at startup so a cold offline
 * launch renders from OPFS with no network and no user action — the core of the Phase 3
 * acceptance test.
 */
export async function restoreDownloadedRegions(
  map: MLMap,
  registry: TileSourceRegistry,
  regions: Region[],
  theme: Theme,
  /**
   * A region that is on disk but could not be drawn. The rest still are: one bad region
   * used to abort the loop, leaving every region after it undrawn with nothing said.
   */
  onFailure?: (region: Region, error: Error) => void,
): Promise<Region[]> {
  // One directory listing for the whole catalogue, not two OPFS lookups per artifact:
  // this runs before the map can show a downloaded region, on a phone, at startup.
  const statuses = await regionStatuses(regions);

  const restored: Region[] = [];
  for (const region of regions) {
    const disk = statuses.get(region.id);
    // Whatever is on disk gets drawn, not only a region that matches the catalogue
    // exactly. The day the catalogue published a new artifact kind, an exact-match rule
    // would have made every already-downloaded region stop rendering — offline, with no
    // network to explain why, and nothing on screen to connect it to a catalogue change
    // that happened on a server.
    if (!disk || disk.present.length === 0) continue;

    // Narrowed to what is actually here. Everything downstream — the "limited detail"
    // notice, the router, the elevation and grade samplers — reads artifacts off this
    // object and looks each one up in the registry, so an artifact with no file behind it
    // is how the app comes to claim data it does not have.
    const onDisk = withArtifacts(region, disk.present);
    try {
      await addRegionToMap(map, registry, onDisk, theme);
      restored.push(onDisk);
    } catch (err) {
      onFailure?.(region, err instanceof Error ? err : new Error(String(err)));
    }
  }
  return restored;
}

/**
 * What to say when the catalogue could not be fetched, given whether there is a saved copy
 * on the screen instead.
 *
 * Said rather than swallowed. The sheet used to hide the search box and return on any
 * failure, leaving it empty — out of signal, that hid the regions already downloaded, so
 * they could not even be deleted; and it swallowed the one error written to be read, the
 * "update the app" of a catalogue newer than this build.
 */
function catalogueFailure(err: unknown, showingSaved: boolean): string {
  if (err instanceof CatalogueTooNew) {
    return showingSaved
      ? 'The region catalogue is newer than this version of ratmap. Showing regions from the last catalogue it could read.'
      : err.message;
  }
  // A connection too weak to answer in time is not "an operation was aborted".
  const reason =
    (err as Error)?.name === 'TimeoutError'
      ? 'no answer within a few seconds'
      : ((err as Error)?.message ?? 'unknown error');
  return showingSaved
    ? `Can’t reach the region catalogue (${reason}). Showing the copy saved on this phone.`
    : `Can’t reach the region catalogue (${reason}).`;
}

/** The same catalogue, to the byte: nothing to redraw for. */
function sameCatalogue(a: RegionManifest, b: RegionManifest): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The same region, described by a subset of its artifacts. */
function withArtifacts(region: Region, artifacts: Region['artifacts']): Region {
  if (artifacts.length === region.artifacts.length) return region;
  return {
    ...region,
    artifacts,
    totalBytes: artifacts.reduce((bytes, artifact) => bytes + artifact.bytes, 0),
  };
}

/**
 * Draw the Maps sheet. From the catalogue saved on the phone at once, when there is one,
 * while the published one is fetched behind it; the sheet is drawn again only if that
 * turns out different. It used to wait on the network first, every time it opened — up to
 * {@link MANIFEST_TIMEOUT_MS} on a weak connection — to draw a list that had almost always
 * not changed.
 */
export function renderRegionsSheet(deps: RegionsUiDeps): Promise<void> {
  return drawRegionsSheet(deps, null);
}

/** @param fresh a catalogue just fetched, to draw without fetching it again. */
async function drawRegionsSheet(deps: RegionsUiDeps, fresh: RegionManifest | null): Promise<void> {
  const { container, map, registry, onStatus } = deps;

  // No close button: the sheet's own chip toggles this view, and dragging the sheet down
  // works from anywhere. A per-panel × was the only way out when each panel owned its own
  // corner of the screen.
  // A download or a delete re-renders this whole sheet. Losing what someone had typed at
  // that moment would throw them back to the nearby list with their region no longer in
  // it — the one search they had already done, undone by finishing.
  const external = deps.searchInput;
  const previousQuery = external
    ? external.value
    : (container.querySelector<HTMLInputElement>('.regions-search')?.value ?? deps.initialQuery ?? '');

  container.innerHTML = `
    ${
      external
        ? ''
        : `<input class="regions-search" type="search" enterkeyhint="search" autocomplete="off"
           placeholder="Search regions" aria-label="Search regions" />`
    }
    <p class="regions-notice" role="status" hidden></p>
    <section class="regions-held" hidden>
      <div class="regions-held-head">
        <button type="button" class="regions-held-toggle" aria-expanded="false"
          aria-controls="regions-held-list"><span class="regions-held-title">Downloaded</span>
          <span class="regions-held-count"></span></button>
        <button type="button" class="regions-update-all"></button>
      </div>
      <ul class="regions-list regions-held-list" id="regions-held-list" hidden></ul>
    </section>
    <p class="regions-hint" aria-live="polite"></p>
    <ul class="regions-list regions-offered"></ul>
    <div class="regions-orphans" hidden>
      <h3>Not in the catalogue</h3>
      <p class="regions-orphans-note"></p>
      <ul class="regions-orphan-list"></ul>
    </div>
  `;

  const hint = container.querySelector<HTMLParagraphElement>('.regions-hint')!;
  const notice = container.querySelector<HTMLParagraphElement>('.regions-notice')!;
  const search = external ?? container.querySelector<HTMLInputElement>('.regions-search')!;
  // Only one drawing listens to an outside box at a time: a download redraws the view.
  detachSearch?.();
  detachSearch = null;
  const list = container.querySelector<HTMLUListElement>('.regions-offered')!;
  currentSheet = { container, list, deps };

  // After every wait below: has another view, or a later drawing of this one, taken the
  // sheet body over in the meantime? Then there is nothing here left to draw into.
  const replaced = (): boolean => !container.contains(list);

  const showNotice = (text: string): void => {
    notice.textContent = text;
    notice.hidden = false;
  };

  let manifest = fresh ?? (await loadCachedManifest());
  if (replaced()) return;

  if (!manifest) {
    // Nothing saved yet — a first open — so the published one is all there is to draw.
    // Up to MANIFEST_TIMEOUT_MS on a weak connection: say something meanwhile.
    hint.textContent = 'Loading regions…';
    try {
      manifest = await fetchManifest();
    } catch (err) {
      if (replaced()) return;
      hint.textContent = '';
      showNotice(catalogueFailure(err, false));
      // Not the app's own search box, which is never the view's to hide.
      if (!external) search.hidden = true;
      return;
    }
    if (replaced()) return;
    hint.textContent = '';
  } else if (!fresh) {
    // Drawn from the saved copy below; the published one is checked behind it. Same or
    // newer, fetchManifest saves it, so the next open starts from it either way.
    const saved = manifest;
    fetchManifest().then(
      (published) => {
        if (replaced() || sameCatalogue(saved, published)) return;
        void drawRegionsSheet(deps, published);
      },
      (err: unknown) => {
        if (!replaced()) showNotice(catalogueFailure(err, true));
      },
    );
  }

  if (manifest.regions.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'places-empty';
    empty.textContent = 'No regions published yet.';
    list.append(empty);
    if (!external) search.hidden = true;
    return;
  }

  const statuses = await regionStatuses(manifest.regions);
  if (replaced()) return;

  // On the phone already: folded away, apart from the list of what could be downloaded.
  // Never filtered by the search box, like the orphans below — it is a short list of your
  // own, not a catalogue to be searched.
  const held = manifest.regions
    .filter((region) => isHeld(statuses.get(region.id)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const heldIds = new Set(held.map((region) => region.id));
  const offered = manifest.regions.filter((region) => !heldIds.has(region.id));
  const openHeld = drawHeld(container, held, statuses, deps);

  // What the list is currently showing. Panning across a region's interior produces the
  // same answer over and over, and rebuilding the rows each time would fight the thumb
  // that is scrolling them.
  let drawn: string | null = null;

  const draw = (query: string): void => {
    const matches = query.trim() ? searchRegions(offered, query) : null;
    const shown = matches ?? nearbySelection(offered, statuses, centreOf(map));

    // The total is part of the key because it is part of the hint: two queries can select
    // the same first 40 rows out of different numbers of matches.
    const key = `${matches ? matches.total : 'near'}:${shown.map((region) => region.id).join(' ')}`;
    if (key === drawn) return;
    drawn = key;

    // Searched for by name, and already on the phone: shown where it is, not "no match".
    const onlyHeld = matches?.total === 0 && searchRegions(held, query).total > 0;
    if (onlyHeld) openHeld();
    hint.textContent = onlyHeld
      ? 'Already on this phone, under Downloaded.'
      : describe(shown.length, matches?.total ?? null);
    list.replaceChildren(
      ...shown.map((region) => renderRegionRow(region, statuses.get(region.id) ?? ABSENT, deps)),
    );
  };

  // No debounce: filtering a few hundred strings is not work, and a delay on a search
  // that already has an answer is felt as lag.
  const onInput = (): void => {
    // The view has gone (closed, or redrawn): the box is the app's again.
    if (!list.isConnected) {
      search.removeEventListener('input', onInput);
      return;
    }
    draw(search.value);
  };
  search.addEventListener('input', onInput);
  detachSearch = () => search.removeEventListener('input', onInput);
  search.value = previousQuery;
  draw(previousQuery);

  // Deliberately outside `draw`, and never filtered by the search box. An orphan is
  // something the user cannot find by name — it is not in the catalogue to be searched —
  // so hiding it behind a query would leave it exactly as unreachable as before.
  await renderOrphans(container, manifest.regions, deps);
  // Checked before touching the listener below, which belongs to whichever drawing is
  // current: a stale one taking it over would leave the live list deaf to the map.
  if (replaced()) return;

  // The nearby list answers "what covers the ground I am looking at", so it has to follow
  // the map. Otherwise it keeps answering for wherever the map happened to be when the
  // sheet was opened — and panning to the valley you want to download changes nothing.
  stopFollowingMap?.();
  const onMoveEnd = (): void => {
    if (!list.isConnected) {
      // The sheet was closed, or a later render replaced this one: nothing here owns a
      // list any more.
      map.off?.('moveend', onMoveEnd);
      return;
    }
    // A search answers by name, not by where you are. A running download needs no
    // holding back for: its row is redrawn with it, Cancel and all (see `running`).
    if (search.value.trim()) return;
    draw('');
  };
  map.on?.('moveend', onMoveEnd);
  stopFollowingMap = () => map.off?.('moveend', onMoveEnd);

  void registry;
  void onStatus;
}

/**
 * What to show before anything is typed: any download under way or interrupted, then the
 * regions covering where the map is pointed, {@link NEARBY_COUNT} in all. `regions` holds
 * none already on the phone: those are under Downloaded.
 *
 * A download under way is kept however far away it is: its row holds the Cancel, and an
 * interrupted one its Resume. Those are never cut to make the count.
 */
function nearbySelection(
  regions: Region[],
  statuses: Map<string, RegionDiskState>,
  centre: [number, number] | null,
): Region[] {
  const begun = regions.filter(
    (region) => statuses.get(region.id)?.state === 'partial' || running.has(region.id),
  );
  const begunIds = new Set(begun.map((region) => region.id));
  const rest = regions.filter((region) => !begunIds.has(region.id));
  const room = Math.max(0, NEARBY_COUNT - begun.length);

  if (centre === null) return [...begun, ...rest.slice(0, room)];

  const near = rest
    .map((region) => ({ region, distance: distanceTo(region.bbox, centre) }))
    // Ties happen constantly — nested regions all contain the centre and score 0 — so
    // break them on size: the smaller region is the cheaper download and the more
    // specific answer to "what covers this valley".
    .sort((a, b) => a.distance - b.distance || bboxArea(a.region.bbox) - bboxArea(b.region.bbox))
    .slice(0, room)
    .map((scored) => scored.region);

  return [...begun, ...near];
}

/**
 * On the phone: every file there, or every file of an earlier catalogue with a newer one
 * to fetch. An interrupted download is not — it is still being got, and its Resume stays
 * in the list of offers.
 */
function isHeld(disk: RegionDiskState | undefined): boolean {
  return disk?.state === 'downloaded' || disk?.state === 'update';
}

/**
 * The Downloaded fold: its head, which says how many and offers Update all, and the rows.
 *
 * Its own toggle button rather than a <details>: a button inside a <summary> toggles the
 * fold as well as doing its own job. Returns what opens the fold.
 */
function drawHeld(
  container: HTMLElement,
  held: Region[],
  statuses: Map<string, RegionDiskState>,
  deps: RegionsUiDeps,
): () => void {
  const section = container.querySelector<HTMLElement>('.regions-held')!;
  if (held.length === 0) return () => {};
  section.hidden = false;

  const toggle = section.querySelector<HTMLButtonElement>('.regions-held-toggle')!;
  const list = section.querySelector<HTMLUListElement>('.regions-held-list')!;
  section.querySelector('.regions-held-count')!.textContent = String(held.length);

  const showFold = (): void => {
    toggle.setAttribute('aria-expanded', String(heldOpen));
    list.hidden = !heldOpen;
  };
  toggle.addEventListener('click', () => {
    heldOpen = !heldOpen;
    showFold();
  });
  showFold();

  list.replaceChildren(
    ...held.map((region) => renderRegionRow(region, statuses.get(region.id) ?? ABSENT, deps)),
  );

  const outdated = held.filter((region) => statuses.get(region.id)?.state === 'update');
  const updateAll = section.querySelector<HTMLButtonElement>('.regions-update-all')!;
  if (updatingAll) {
    updateAll.textContent = 'Updating…';
    updateAll.disabled = true;
  } else if (outdated.length === 0) {
    updateAll.textContent = 'Up to date';
    updateAll.disabled = true;
  } else {
    // What it will fetch, not what the regions weigh: an update is the new files only.
    const bytes = outdated.reduce((sum, region) => sum + (statuses.get(region.id)?.missingBytes ?? 0), 0);
    updateAll.textContent = `Update all · ${formatBytes(bytes)}`;
    updateAll.addEventListener('click', () => {
      heldOpen = true;
      void updateRegions(outdated, deps);
    });
  }

  return () => {
    heldOpen = true;
    showFold();
  };
}

/**
 * Update each region in turn — one at a time, since side by side they only share the same
 * connection. Stops at the first that does not finish: one cancelled means stop, and one
 * that failed will most likely fail the rest the same way.
 */
async function updateRegions(regions: Region[], deps: RegionsUiDeps): Promise<void> {
  if (updatingAll) return;
  updatingAll = true;
  refreshSheet();
  try {
    for (const region of regions) {
      if ((await startDownload(region, deps)) !== 'done') break;
    }
  } finally {
    updatingAll = false;
    refreshSheet();
  }
}

interface SearchResult extends Array<Region> {
  total: number;
}

/**
 * Name and group matches, prefix matches first.
 *
 * Group is searchable because the catalogue has genuine name collisions once it covers
 * the globe — Georgia the country and Georgia the state — and the continent is what
 * tells them apart.
 */
function searchRegions(regions: Region[], query: string): SearchResult {
  const needle = fold(query);
  const scored: { region: Region; rank: number }[] = [];

  for (const region of regions) {
    const name = fold(region.name);
    const group = fold(region.group ?? '');
    if (name.startsWith(needle)) scored.push({ region, rank: 0 });
    else if (name.includes(needle)) scored.push({ region, rank: 1 });
    else if (group.includes(needle)) scored.push({ region, rank: 2 });
  }

  scored.sort((a, b) => a.rank - b.rank || a.region.name.localeCompare(b.region.name));

  const results = scored.slice(0, MAX_RESULTS).map((s) => s.region) as SearchResult;
  results.total = scored.length;
  return results;
}

/** Lower-case and strip accents, so "polynesie" finds "Polynésie française". */
function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * What the hint above the list says, if anything.
 *
 * Nothing at rest: the nearby list speaks for itself, and a standing line of prose above
 * six rows was a caption on a picture that needed none. It earns its place only once a
 * search has an answer that the rows alone cannot give — no matches at all, or more
 * matches than are being shown.
 */
function describe(shown: number, matched: number | null): string {
  if (matched === null) return '';
  if (matched === 0) return 'No region matches that name.';
  if (matched > shown) return `${matched} matches — showing the first ${shown}.`;
  return matched === 1 ? '1 match.' : `${matched} matches.`;
}

/**
 * Where the map is pointed, or null before it has a centre.
 *
 * Null is a real state, not just a test convenience: this sheet can be opened from a
 * cold start before the style has loaded.
 */
function centreOf(map: MLMap): [number, number] | null {
  const centre = map.getCenter?.();
  return centre ? [centre.lng, centre.lat] : null;
}

/** Rough degrees from a point to a bbox — 0 inside it. Only used for ordering. */
function distanceTo(bbox: Region['bbox'], [lng, lat]: [number, number]): number {
  const dx = Math.max(bbox[0] - lng, 0, lng - bbox[2]);
  const dy = Math.max(bbox[1] - lat, 0, lat - bbox[3]);
  // Longitude degrees shrink towards the poles; without this a region due north scores
  // worse than one far to the east.
  const scale = Math.cos((lat * Math.PI) / 180);
  return Math.hypot(dx * scale, dy);
}

function bboxArea(bbox: Region['bbox']): number {
  return Math.abs(bbox[2] - bbox[0]) * Math.abs(bbox[3] - bbox[1]);
}

async function renderOrphans(
  container: HTMLElement,
  regions: Region[],
  deps: RegionsUiDeps,
): Promise<void> {
  const section = container.querySelector<HTMLDivElement>('.regions-orphans')!;
  const note = container.querySelector<HTMLParagraphElement>('.regions-orphans-note')!;
  const list = container.querySelector<HTMLUListElement>('.regions-orphan-list')!;

  const orphans = await findOrphans(regions);
  if (orphans.length === 0) return;

  const total = orphans.reduce((sum, orphan) => sum + orphan.bytes, 0);
  note.textContent =
    `${formatBytes(total)} downloaded for ${orphans.length === 1 ? 'a region' : 'regions'} ` +
    'the catalogue no longer offers. The map does not use them.';
  list.replaceChildren(...orphans.map((orphan) => renderOrphanRow(orphan, deps)));
  section.hidden = false;
}

function renderOrphanRow(orphan: OrphanRegion, deps: RegionsUiDeps): HTMLLIElement {
  const item = document.createElement('li');
  item.className = 'region-row';

  const info = document.createElement('div');
  info.className = 'region-info';

  const name = document.createElement('span');
  name.className = 'region-name';
  // The id, because that is genuinely all there is: the display name lived in the manifest
  // entry that no longer exists. Better the id than a guess.
  name.textContent = orphan.id;

  const meta = document.createElement('span');
  meta.className = 'region-meta';
  meta.textContent = `${formatBytes(orphan.bytes)} · withdrawn from the catalogue`;

  info.append(name, meta);

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'region-action danger';
  action.textContent = 'Delete';

  // Two taps, as everywhere else a delete costs a re-download — except this one cannot be
  // undone from the app at all, because there is no catalogue entry left to download it
  // from again. If anything it earns the confirmation more than the others do.
  let armTimer: ReturnType<typeof setTimeout> | null = null;
  const disarm = (): void => {
    if (armTimer !== null) clearTimeout(armTimer);
    armTimer = null;
    action.textContent = 'Delete';
    action.classList.remove('armed');
  };

  action.addEventListener('click', () => {
    if (armTimer === null) {
      action.textContent = `Delete ${formatBytes(orphan.bytes)}?`;
      action.classList.add('armed');
      armTimer = setTimeout(disarm, ARM_TIMEOUT_MS);
      return;
    }

    disarm();
    void (async () => {
      try {
        await deleteOrphan(orphan);
        deps.onStatus(`Deleted ${orphan.id} — ${formatBytes(orphan.bytes)} reclaimed.`, 'ok');
      } catch (err) {
        deps.onStatus(`Could not delete ${orphan.id}: ${(err as Error).message}`, 'error');
      }
      // Either way, redraw from what is actually on disk now.
      refreshSheet();
    })();
  });

  item.append(info, action);
  return item;
}

/** A region with nothing of it on this device. */
const ABSENT: RegionDiskState = { state: 'absent', present: [], missingBytes: 0 };

function renderRegionRow(region: Region, disk: RegionDiskState, deps: RegionsUiDeps): HTMLLIElement {
  const status = disk.state;
  const item = document.createElement('li');
  item.className = 'region-row';

  const info = document.createElement('div');
  info.className = 'region-info';

  const name = document.createElement('span');
  name.className = 'region-name';
  name.textContent = region.name;

  const meta = document.createElement('span');
  meta.className = 'region-meta';
  // Not the artifact kinds: a region is downloaded whole, so the list of what is in it is
  // a dozen words nobody acts on, and it grows with every kind the pipeline adds.
  //
  // The group disambiguates the collisions a global catalogue creates — Georgia the
  // country and Georgia the state are otherwise the same row twice.
  const where = region.group ? `${region.group} · ` : '';
  // For an update, the number that matters is what it will cost *now* — quoting the
  // region total next to an "Update" button reads as a full re-download and is the
  // difference between tapping it and not.
  const size =
    status === 'update'
      ? `${formatBytes(disk.missingBytes)} to add`
      : formatBytes(region.totalBytes);
  meta.textContent = `${where}${size}`;

  info.append(name, meta);

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'region-action';

  const progress = document.createElement('div');
  progress.className = 'region-progress';
  progress.hidden = true;
  // A progressbar to assistive tech, not just a coloured div: the value and the same
  // "X of Y · N min left" the label shows are readable on demand. Deliberately not a live
  // region — reading every chunk aloud would drown everything else; the completion toast
  // announces the end.
  progress.setAttribute('role', 'progressbar');
  progress.setAttribute('aria-label', `Downloading ${region.name}`);
  progress.setAttribute('aria-valuemin', '0');
  progress.setAttribute('aria-valuemax', '100');
  progress.setAttribute('aria-valuenow', '0');
  const bar = document.createElement('div');
  bar.className = 'region-progress-bar';
  progress.append(bar);

  // Visible, not just `action.title`. A tooltip needs a hover, which a phone does not
  // have, and this is a phone-first app where the thing being described is a download
  // measured in hundreds of megabytes — exactly when someone needs to know whether to
  // wait for it.
  const progressLabel = document.createElement('p');
  progressLabel.className = 'region-progress-label';
  progressLabel.hidden = true;

  if (status === 'downloaded') {
    // Two taps, not one. This button sits in the same slot every other row uses for
    // "Download", and the mistake costs a re-download of the whole region — which on a
    // hill is not a mistake you can undo. The second tap names the size so the cost is
    // visible at the moment of confirming.
    action.textContent = 'Delete';
    action.classList.add('danger');

    let armTimer: ReturnType<typeof setTimeout> | null = null;
    const disarm = (): void => {
      if (armTimer !== null) clearTimeout(armTimer);
      armTimer = null;
      action.textContent = 'Delete';
      action.classList.remove('armed');
    };

    action.addEventListener('click', () => {
      if (armTimer === null) {
        action.textContent = `Delete ${formatBytes(region.totalBytes)}?`;
        action.classList.add('armed');
        // Reverts on its own: an armed delete left sitting there is a trap for the next
        // tap, and the next tap is often someone scrolling back to this row.
        armTimer = setTimeout(disarm, ARM_TIMEOUT_MS);
        return;
      }

      disarm();
      void (async () => {
        removeRegionFromMap(deps.map, deps.registry, region);
        try {
          await deleteRegion(region);
          deps.onStatus(`Deleted ${region.name}.`, 'ok');
        } catch (err) {
          // Some of it is still on disk. Said plainly, rather than "Deleted" over storage
          // that was never reclaimed; the restore below puts back whatever remains.
          deps.onStatus(`Could not delete all of ${region.name}: ${(err as Error).message}`, 'error');
        }
        deps.onRegionsChanged?.();
        refreshSheet();
      })();
    });
  } else {
    // Three different things, three different words: an interrupted download resumes, a
    // region that gained an artifact updates, and everything else downloads.
    action.textContent =
      status === 'partial' ? 'Resume' : status === 'update' ? 'Update' : 'Download';
    const row: RowParts = { action, progress, bar, label: progressLabel };
    rows.set(region.id, row);

    // Already downloading — started from an earlier drawing of this sheet. Shown as it
    // is, Cancel and all, rather than as a Resume that would start it a second time.
    const download = running.get(region.id);
    if (download) showDownload(row, download.progress);

    // One listener for both states, deciding at the moment of the tap: the row it was
    // drawn for may have been replaced several times over since.
    action.addEventListener('click', () => {
      const current = running.get(region.id);
      if (current) current.controller.abort();
      else void startDownload(region, deps);
    });
  }

  item.append(info, action, progress, progressLabel);
  return item;
}

/** Turn `row` into a running download's: Cancel, and progress from wherever it has got to. */
function showDownload(row: RowParts, progress: DownloadProgress | null): void {
  row.action.textContent = 'Cancel';
  row.action.classList.add('danger');
  row.progress.hidden = false;
  row.label.hidden = false;
  if (progress) showProgress(row, progress);
  else row.label.textContent = 'Starting…';
}

function showProgress({ action, progress, bar, label }: RowParts, p: DownloadProgress): void {
  const pct = p.totalBytes > 0 ? Math.min((p.receivedBytes / p.totalBytes) * 100, 100) : 0;
  bar.style.width = `${pct.toFixed(1)}%`;
  progress.setAttribute('aria-valuenow', String(Math.round(pct)));

  const transferred = `${formatBytes(p.receivedBytes)} of ${formatBytes(p.totalBytes)}`;
  // No ETA until the estimator has settled — before that it says nothing rather than
  // quoting a number that would visibly halve on the next tick.
  const remaining = p.etaSeconds === null ? '' : ` · ${formatDuration(p.etaSeconds)} left`;
  label.textContent = `${transferred}${remaining}`;
  progress.setAttribute('aria-valuetext', `${transferred}${remaining}`);
  action.title = `${transferred}${remaining}`;
}

/** The checks a download has to pass before it starts. Says why when one refuses. */
async function mayDownload(region: Region, deps: RegionsUiDeps): Promise<boolean> {
  // C1: both gates checked immediately before starting, not at page load — persistence
  // and free space can both change while the app is open.
  //
  // Its own try: this ran before the one below, so a storage API that threw made the
  // Download button do nothing at all. Failing closed is right for C1 — no download
  // without the check — but it has to say so.
  let gate: ReturnType<typeof evaluateGate>;
  try {
    gate = evaluateGate(region, await readStorage());
  } catch (err) {
    deps.onStatus(
      `Couldn’t check storage before downloading ${region.name}: ${(err as Error).message}. Nothing was downloaded.`,
      'error',
    );
    return false;
  }
  if (!gate.allowed) {
    deps.onStatus(gate.message, 'warn');
    return false;
  }

  // The same principle as the C1 gate above, one level up: a region on the phone is no use
  // on the hill if the app holding it will not start there. Only a *failed* setup refuses;
  // one still running goes ahead, since it finishes long before a region does.
  if (deps.offlineState?.() === 'failed') {
    deps.onStatus(
      `Not downloading ${region.name}: ratmap isn’t set up to open without signal yet.`,
      'warn',
    );
    return false;
  }

  return true;
}

/** Whether the region's files all arrived: `stopped` for refused, cancelled or failed. */
type DownloadOutcome = 'done' | 'stopped';

async function startDownload(region: Region, deps: RegionsUiDeps): Promise<DownloadOutcome> {
  if (starting.has(region.id) || running.has(region.id)) return 'stopped';
  starting.add(region.id);
  try {
    if (!(await mayDownload(region, deps))) return 'stopped';
  } finally {
    starting.delete(region.id);
  }

  const download: RunningDownload = { controller: new AbortController(), progress: null };
  running.set(region.id, download);
  // The latest row, not necessarily the one tapped: a keystroke or a pan during the checks
  // above redraws the list, and the tapped row is gone.
  const shownIn = rows.get(region.id);
  if (shownIn) showDownload(shownIn, null);

  try {
    await downloadRegion(region, {
      signal: download.controller.signal,
      onProgress: (p) => {
        download.progress = p;
        const row = rows.get(region.id);
        if (row) showProgress(row, p);
      },
    });

    // Separate from the download's own failures: by here every byte is on disk, and
    // "Download failed" would send someone to download it all again for nothing.
    try {
      await addRegionToMap(deps.map, deps.registry, region, deps.theme());
      deps.onStatus(`${region.name} is available offline.`, 'ok');
    } catch (err) {
      deps.onStatus(
        `${region.name} downloaded, but couldn’t be drawn on the map: ${(err as Error).message}.`,
        'error',
      );
    }
    // It leaves the list of offers for the Downloaded fold: open, so it is seen to land
    // there rather than seeming to vanish.
    heldOpen = true;
    return 'done';
  } catch (err) {
    if (err instanceof DownloadCancelled) {
      // Partial data is kept deliberately, so Resume picks up where this left off.
      deps.onStatus(`Paused ${region.name}. Progress is kept.`, 'warn');
    } else if (err instanceof DownloadStalled) {
      // Deliberately not phrased as a pause. This branch used to be reached through an
      // `AbortError` name check that also caught the download's own stall timeout, so a
      // connection that had died reported itself as "Paused — progress is kept": no
      // error, nothing to act on, and on a slow link nothing was kept either.
      deps.onStatus(
        `${region.name} stopped downloading: the connection dropped or is too slow. Progress is kept.`,
        'error',
      );
    } else if ((err as { name?: unknown })?.name === 'QuotaExceededError') {
      // The browser's own words for this are about "quota" and "origin". What the person
      // needs is what ran out and what to do about it.
      deps.onStatus(
        `The phone ran out of storage for ${region.name}. Progress is kept.`,
        'error',
      );
    } else {
      deps.onStatus(`Download failed: ${(err as Error).message}`, 'error');
    }
    return 'stopped';
  } finally {
    running.delete(region.id);
    deps.onRegionsChanged?.();
    refreshSheet();
  }
}
