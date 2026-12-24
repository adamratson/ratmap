// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { MapMouseEvent, Map as MLMap } from 'maplibre-gl';
import type { Region } from '../regions/manifest';
import type { TileSourceRegistry } from '../map/tile-source-registry';
import { fakeStyleMap } from '../test-support/fake-map';
import { distanceMetres, pathLengthMetres, type LngLat } from './geo';
import type { ComputedLeg, RouteRequest } from './router';
import type { RoutePlannerOptions, RouteSummary } from './route-planner';

// The planner is the glue between the draft, the router, the samplers, the map and the
// markers. The router and samplers have their own tests; here they are stood in for, so
// what is under test is the planner's own promises: a waypoint commits before any routing
// (C11), a superseded computation never lands, a loaded route is never re-routed (C10),
// and following holds the screen awake.

const fakes = vi.hoisted(() => ({
  markers: [] as Array<{
    options: { element: HTMLElement; draggable: boolean };
    lngLat: [number, number];
    removed: boolean;
    handlers: Record<string, () => void>;
  }>,
  computeLeg: vi.fn(),
  clearCache: vi.fn(),
  terrainSample: vi.fn(),
  avalancheCells: vi.fn(),
  wakeLock: { acquire: vi.fn(async () => {}), release: vi.fn(async () => {}) },
}));

vi.mock('maplibre-gl', () => {
  class Marker {
    options: { element: HTMLElement; draggable: boolean };
    lngLat: [number, number] = [0, 0];
    removed = false;
    handlers: Record<string, () => void> = {};
    constructor(options: { element: HTMLElement; draggable: boolean }) {
      this.options = options;
      fakes.markers.push(this);
    }
    setLngLat(lngLat: [number, number]) {
      this.lngLat = lngLat;
      return this;
    }
    addTo() {
      return this;
    }
    on(event: string, handler: () => void) {
      this.handlers[event] = handler;
      return this;
    }
    getLngLat() {
      return { lng: this.lngLat[0], lat: this.lngLat[1] };
    }
    remove() {
      this.removed = true;
    }
  }
  return { Marker };
});

vi.mock('./router', () => ({
  OfflineRouter: class {
    computeLeg = fakes.computeLeg;
    clearCache = fakes.clearCache;
  },
}));

vi.mock('./terrain-sampler', () => ({
  // The base class too: avalanche-sampler.ts extends it, and a mock without it fails at
  // import rather than at the point anything is sampled.
  RasterSampler: class {
    sampleWith = (points: unknown) => fakes.avalancheCells(points);
  },
  TerrainSampler: class {
    sample = fakes.terrainSample;
  },
}));

vi.mock('../app/wake-lock', () => ({
  WakeLock: class {
    acquire = fakes.wakeLock.acquire;
    release = fakes.wakeLock.release;
  },
}));

const { RoutePlanner } = await import('./route-planner');

const ACHINTEE: LngLat = [-5.0930, 56.8110];
const SUMMIT: LngLat = [-5.0036, 56.7969];
const CIC_HUT: LngLat = [-5.0180, 56.8120];

/** A routed leg that follows the straight line — enough geometry for the planner. */
function snapped(from: LngLat, to: LngLat): ComputedLeg {
  return { coords: [from, to], distanceM: distanceMetres(from, to), kind: 'snapped', wayNames: [] };
}

function planMap() {
  const map = fakeStyleMap();
  return Object.assign(map, {
    getCanvas: () => ({ style: { cursor: '' } }),
    queryRenderedFeatures: vi.fn((): unknown[] => []),
    fitBounds: vi.fn(),
  });
}

function click(at: LngLat, target: Element = document.createElement('canvas')): MapMouseEvent {
  return {
    lngLat: { lng: at[0], lat: at[1] },
    point: { x: 0, y: 0 },
    originalEvent: { target },
  } as unknown as MapMouseEvent;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let map: ReturnType<typeof planMap>;
let summaries: RouteSummary[];
let onStatus: Mock<NonNullable<RoutePlannerOptions['onStatus']>>;
let regions: Region[];
let registry: { get: Mock };
let describePoint: Mock<NonNullable<RoutePlannerOptions['describePoint']>>;
let planner: InstanceType<typeof RoutePlanner>;

const last = () => summaries[summaries.length - 1];

beforeEach(() => {
  fakes.markers = [];
  fakes.computeLeg.mockReset();
  fakes.computeLeg.mockImplementation(async (from: LngLat, to: LngLat) => snapped(from, to));
  fakes.clearCache.mockReset();
  fakes.terrainSample.mockReset();
  fakes.avalancheCells.mockReset();
  fakes.wakeLock.acquire.mockClear();
  fakes.wakeLock.release.mockClear();

  map = planMap();
  summaries = [];
  onStatus = vi.fn();
  regions = [];
  registry = { get: vi.fn() };
  describePoint = vi.fn(() => null);
  // The activity last chosen outlives a planner, as it should; not a test.
  localStorage.removeItem('ratmap:route-activity');
  planner = new RoutePlanner({
    map: map as unknown as MLMap,
    registry: registry as unknown as TileSourceRegistry,
    downloadedRegions: () => regions,
    describePoint,
    onChange: (summary) => summaries.push(summary),
    onStatus,
    theme: () => 'dark',
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('placing waypoints', () => {
  it('ignores map taps until planning is switched on', () => {
    expect(planner.handleMapClick(click(ACHINTEE))).toBe(false);
    expect(planner.getDraft().waypointCount).toBe(0);
  });

  it('commits a waypoint at once, before any route is computed (C11)', () => {
    fakes.computeLeg.mockImplementation(() => new Promise(() => {})); // never answers
    planner.activate();

    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));

    expect(last()).toMatchObject({ waypointCount: 2, pendingLegs: 1 });
    const pins = fakes.markers.filter((m) => !m.removed && m.options.element.classList.contains('route-waypoint'));
    expect(pins).toHaveLength(2);
  });

  it('fills the leg in once the router answers', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();

    expect(fakes.computeLeg).toHaveBeenCalledWith(ACHINTEE, SUMMIT, expect.anything());
    expect(last()).toMatchObject({ pendingLegs: 0, hasStraightLegs: false });
    expect(last().distanceM).toBeCloseTo(distanceMetres(ACHINTEE, SUMMIT));
  });

  it('names a waypoint dropped on a summit, and the route after it', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    describePoint.mockReturnValueOnce({ name: 'Ben Nevis', ele: 1345 });
    planner.handleMapClick(click(SUMMIT));

    expect(planner.getDraft().getWaypoints()[1]).toMatchObject({ name: 'Ben Nevis', ele: 1345 });
    expect(planner.getName()).toBe('Ben Nevis');
  });

  it('does not drop a second waypoint on top of one that was tapped', () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    const marker = fakes.markers[0].options.element;

    expect(planner.handleMapClick(click(ACHINTEE, marker.firstElementChild!))).toBe(true);
    expect(planner.getDraft().waypointCount).toBe(1);
  });

  it('inserts into the route, rather than appending, when the tap lands on the line', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();

    map.queryRenderedFeatures.mockReturnValue([{}]);
    planner.handleMapClick(click(CIC_HUT));

    const order = planner.getDraft().getWaypoints().map((w) => [w.lng, w.lat]);
    expect(order).toEqual([ACHINTEE, CIC_HUT, SUMMIT]);
  });

  it('counts a finger landing beside the line as on it, wider than a mouse', () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));

    const reach = (pointerType: string): number => {
      const event = click(CIC_HUT);
      (event.originalEvent as unknown as { pointerType: string }).pointerType = pointerType;
      planner.handleMapClick(event);
      const [box] = map.queryRenderedFeatures.mock.calls.at(-1) as unknown as [[[number, number], [number, number]]];
      return box[1][0] - box[0][0];
    };

    // A box round the tap, not its one pixel: the line is a few px wide, a fingertip ~40.
    expect(reach('touch')).toBeGreaterThanOrEqual(40);
    expect(reach('mouse')).toBeLessThan(reach('touch'));
  });

  it('removes a waypoint on right-click, and undoes that', () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));

    fakes.markers.at(-1)!.options.element.dispatchEvent(new MouseEvent('contextmenu', { cancelable: true }));
    expect(planner.getDraft().waypointCount).toBe(1);

    planner.undo();
    expect(planner.getDraft().waypointCount).toBe(2);
  });

  it('re-routes a waypoint dragged somewhere new', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();
    fakes.computeLeg.mockClear();

    const dragged = fakes.markers.at(-1)!;
    dragged.lngLat = CIC_HUT;
    dragged.handlers.dragend();
    await settle();

    expect(fakes.computeLeg).toHaveBeenCalledWith(ACHINTEE, CIC_HUT, expect.anything());
  });

  it('draws legs straight while snap to paths is off, and keeps them so', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.setSnapToPath(false);
    planner.handleMapClick(click(SUMMIT));
    await settle();

    expect(fakes.computeLeg).toHaveBeenLastCalledWith(
      ACHINTEE,
      SUMMIT,
      expect.objectContaining({ snap: false }),
    );
    expect(last().snapToPath).toBe(false);

    // Switched back on, a drag of the freehand leg's end still draws it freehand: the
    // switch is for legs made from now on.
    planner.setSnapToPath(true);
    fakes.computeLeg.mockClear();
    const dragged = fakes.markers.at(-1)!;
    dragged.lngLat = CIC_HUT;
    dragged.handlers.dragend();
    await settle();

    expect(fakes.computeLeg).toHaveBeenCalledWith(
      ACHINTEE,
      CIC_HUT,
      expect.objectContaining({ snap: false }),
    );
  });

  it('routes back to the start, the way new legs are drawn', async () => {
    planner.activate();
    describePoint.mockReturnValueOnce({ name: 'Achintee' });
    planner.handleMapClick(click(ACHINTEE));
    describePoint.mockReturnValueOnce({ name: 'Ben Nevis', ele: 1345 });
    planner.handleMapClick(click(SUMMIT));
    await settle();
    expect(last().canCloseLoop).toBe(true);

    planner.setSnapToPath(false);
    planner.closeLoop();
    await settle();

    expect(fakes.computeLeg).toHaveBeenLastCalledWith(
      SUMMIT,
      ACHINTEE,
      expect.objectContaining({ snap: false }),
    );
    expect(last()).toMatchObject({ waypointCount: 3, pendingLegs: 0, canCloseLoop: false });
    // Named for where the walk goes, not for the car park it starts and ends at.
    expect(planner.getName()).toBe('Ben Nevis');
  });

  it('does not close a route that is only being followed', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();
    planner.startFollowing();
    expect(planner.isFollowing()).toBe(true);

    planner.closeLoop();

    expect(planner.getDraft().waypointCount).toBe(2);
  });

  it('lets markers be dragged only while planning', () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    expect(fakes.markers.at(-1)!.options.draggable).toBe(true);

    planner.deactivate();
    expect(fakes.markers.at(-1)!.options.draggable).toBe(false);
  });
});

describe('routing', () => {
  it('drops a result that an edit has already superseded', async () => {
    // A drag fires an edit per frame; a slower earlier answer must not overwrite a newer one.
    let answerFirst!: (leg: ComputedLeg) => void;
    let firstSignal: AbortSignal | undefined;
    fakes.computeLeg.mockImplementationOnce((_from: LngLat, _to: LngLat, request: RouteRequest) => {
      firstSignal = request.signal;
      return new Promise<ComputedLeg>((resolve) => (answerFirst = resolve));
    });
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));

    planner.handleMapClick(click(CIC_HUT)); // supersedes the first computation
    expect(firstSignal?.aborted).toBe(true);
    await settle();

    answerFirst({ ...snapped(ACHINTEE, SUMMIT), distanceM: 999_999 });
    await settle();

    expect(last().distanceM).toBeLessThan(999_999);
  });

  it('says so when a leg cannot be planned, rather than failing silently', async () => {
    fakes.computeLeg.mockRejectedValue(new Error('archive unreadable'));
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();

    expect(onStatus).toHaveBeenCalledWith(expect.stringContaining('archive unreadable'), 'error');
  });

  it('forgets cached tiles when regions change', () => {
    planner.invalidateRegions();
    expect(fakes.clearCache).toHaveBeenCalled();
  });

  describe('when the regions on the device change', () => {
    const NO_REGION = 'This leg goes outside your downloaded maps.';
    /** As the router answers: straight with a reason, or freehand when asked not to snap. */
    const answer = (from: LngLat, to: LngLat, request?: RouteRequest): ComputedLeg =>
      request?.snap === false
        ? { coords: [from, to], distanceM: distanceMetres(from, to), kind: 'straight', wayNames: [], freehand: true }
        : { coords: [from, to], distanceM: distanceMetres(from, to), kind: 'straight', wayNames: [], reason: NO_REGION };

    it('routes again a leg drawn straight before the regions on disk were read', async () => {
      // A cold start offline: a tap in the first second, before the restore has listed
      // what is downloaded, routed over nothing and stayed straight.
      fakes.computeLeg.mockImplementationOnce(async (from: LngLat, to: LngLat) => answer(from, to));
      planner.activate();
      planner.handleMapClick(click(ACHINTEE));
      planner.handleMapClick(click(SUMMIT));
      await settle();
      expect(planner.getDraft().getLegs()[0]).toMatchObject({ kind: 'straight', reason: NO_REGION });

      planner.invalidateRegions();
      await settle();

      expect(fakes.computeLeg).toHaveBeenCalledTimes(2);
      expect(planner.getDraft().getLegs()[0]).toMatchObject({ kind: 'snapped' });
      expect(last()).toMatchObject({ pendingLegs: 0, hasStraightLegs: false });
    });

    it('leaves a freehand leg straight: it was drawn so on purpose', async () => {
      fakes.computeLeg.mockImplementation(async (from: LngLat, to: LngLat, request: RouteRequest) =>
        request.snap === false ? answer(from, to, request) : snapped(from, to),
      );
      planner.activate();
      planner.handleMapClick(click(ACHINTEE));
      planner.setSnapToPath(false);
      planner.handleMapClick(click(SUMMIT));
      await settle();
      fakes.computeLeg.mockClear();

      planner.invalidateRegions();
      await settle();

      expect(fakes.computeLeg).not.toHaveBeenCalled();
      expect(planner.getDraft().getLegs()[0]).toMatchObject({ kind: 'straight', freehand: true });
    });

    it('leaves an opened route as it was saved, straight legs and all (C10)', async () => {
      const waypoints = [
        { id: 'a', lng: ACHINTEE[0], lat: ACHINTEE[1] },
        { id: 'b', lng: SUMMIT[0], lat: SUMMIT[1] },
      ];
      planner.load({ id: 'r1', name: 'Saved', coords: [ACHINTEE, SUMMIT], waypoints, legs: [answer(ACHINTEE, SUMMIT)] });

      planner.invalidateRegions();
      await settle();

      expect(fakes.computeLeg).not.toHaveBeenCalled();
      expect(planner.getDraft().getLegs()[0]).toMatchObject({ kind: 'straight' });
    });

    it('leaves the line being followed alone', async () => {
      fakes.computeLeg.mockImplementationOnce(async (from: LngLat, to: LngLat) => answer(from, to));
      planner.activate();
      planner.handleMapClick(click(ACHINTEE));
      planner.handleMapClick(click(SUMMIT));
      await settle();
      planner.startFollowing();
      fakes.computeLeg.mockClear();

      planner.invalidateRegions();
      await settle();

      expect(fakes.computeLeg).not.toHaveBeenCalled();
      expect(planner.getDraft().getLegs()[0]).toMatchObject({ kind: 'straight' });
    });
  });
});

describe('opening a saved or imported route', () => {
  const coords: LngLat[] = [ACHINTEE, CIC_HUT, SUMMIT];

  it('shows the geometry as it was saved, without re-routing it (C10)', () => {
    planner.load({ id: 'r1', name: 'Pony track', coords });

    expect(fakes.computeLeg).not.toHaveBeenCalled();
    expect(planner.getDraft().coordinates()).toEqual(coords);
    expect(last().distanceM).toBeCloseTo(pathLengthMetres(coords));
    expect(planner.getLoadedRouteId()).toBe('r1');
    expect(planner.getName()).toBe('Pony track');
    expect(map.fitBounds).toHaveBeenCalled();
  });

  it('restores the waypoints and legs of a route planned here, so it can be edited', () => {
    const waypoints = [
      { id: 'a', lng: ACHINTEE[0], lat: ACHINTEE[1] },
      { id: 'b', lng: CIC_HUT[0], lat: CIC_HUT[1] },
      { id: 'c', lng: SUMMIT[0], lat: SUMMIT[1] },
    ];
    const legs = [snapped(ACHINTEE, CIC_HUT), snapped(CIC_HUT, SUMMIT)];

    planner.load({ name: 'Edited', coords, waypoints, legs });

    expect(planner.getDraft().getWaypoints()).toEqual(waypoints);
    expect(fakes.computeLeg).not.toHaveBeenCalled();
  });

  it('forgets which saved route it was once cleared, so Save makes a new one', () => {
    planner.load({ id: 'r1', name: 'Pony track', coords });
    planner.clear();

    expect(planner.getLoadedRouteId()).toBeNull();
    expect(planner.getName()).toBe('Untitled route');
  });

  it('puts an import’s ends on its own track, not on the first and last of its waypoints', () => {
    // A file's <wpt>s are whatever its author marked. Made the route's ends, two points of
    // interest partway along left the markers off the line, and dragging one re-routed the
    // whole import between them.
    const pointsOfInterest = [
      { id: 'p1', lng: CIC_HUT[0], lat: CIC_HUT[1], name: 'CIC hut' },
      { id: 'p2', lng: -5.03, lat: 56.8, name: 'Lochan' },
    ];

    planner.load({ name: 'Imported', coords, waypoints: pointsOfInterest });

    const ends = planner.getDraft().getWaypoints();
    expect(ends.map((w) => [w.lng, w.lat])).toEqual([ACHINTEE, SUMMIT]);
    expect(ends.map((w) => w.name)).toEqual([undefined, undefined]);
    expect(planner.getDraft().coordinates()).toEqual(coords);
  });

  it('still names an end after a waypoint the file put on it', () => {
    const waypoints = [
      { id: 'a', lng: ACHINTEE[0], lat: ACHINTEE[1], name: 'Achintee' },
      { id: 'b', lng: SUMMIT[0], lat: SUMMIT[1], name: 'Ben Nevis', ele: 1345 },
    ];

    planner.load({ name: 'Imported', coords, waypoints });

    expect(planner.getDraft().getWaypoints()).toMatchObject([
      { lng: ACHINTEE[0], lat: ACHINTEE[1], name: 'Achintee' },
      { lng: SUMMIT[0], lat: SUMMIT[1], name: 'Ben Nevis', ele: 1345 },
    ]);
  });

  it('routes a leg the route arrived without, rather than leaving it pending for good', async () => {
    // Nothing else would ever compute it: legs are routed after an edit, and opening a
    // route is not one.
    const waypoints = [
      { id: 'a', lng: ACHINTEE[0], lat: ACHINTEE[1] },
      { id: 'b', lng: SUMMIT[0], lat: SUMMIT[1] },
    ];

    planner.load({ name: 'Waypoints only', coords: [], waypoints, legs: [null] });
    await settle();

    expect(fakes.computeLeg).toHaveBeenCalledWith(ACHINTEE, SUMMIT, expect.anything());
    expect(last().pendingLegs).toBe(0);
  });

  describe('putting back the plan it replaced', () => {
    function planAchinteeToCicHut(): void {
      planner.activate();
      planner.handleMapClick(click(ACHINTEE));
      planner.handleMapClick(click(CIC_HUT));
    }

    it('brings the plan back, with its own undo history', async () => {
      planAchinteeToCicHut();
      await settle();

      const putBack = planner.load({ id: 'r1', name: 'Pony track', coords });
      expect(putBack?.()).toBe(true);

      expect(planner.getDraft().getWaypoints().map((w) => [w.lng, w.lat])).toEqual([ACHINTEE, CIC_HUT]);
      expect(planner.getLoadedRouteId()).toBeNull();
      planner.undo();
      expect(planner.getDraft().waypointCount).toBe(1);
    });

    it('brings back which saved route it was, so Save still updates it', () => {
      planner.load({ id: 'r1', name: 'Pony track', coords });
      const putBack = planner.load({ id: 'r2', name: 'Other way', coords: [SUMMIT, CIC_HUT] });

      expect(putBack?.()).toBe(true);
      expect(planner.getLoadedRouteId()).toBe('r1');
      expect(planner.getName()).toBe('Pony track');
    });

    it('has nothing to offer when nothing was being planned', () => {
      expect(planner.load({ name: 'Pony track', coords })).toBeNull();
    });

    it('has nothing to offer when the same saved route is reopened unedited', () => {
      planner.load({ id: 'r1', name: 'Pony track', coords });
      expect(planner.load({ id: 'r1', name: 'Pony track', coords })).toBeNull();
    });

    it('declines once the route it opened has been edited — going back would lose that', () => {
      planAchinteeToCicHut();
      const putBack = planner.load({ id: 'r1', name: 'Pony track', coords });
      planner.handleMapClick(click(SUMMIT));

      expect(putBack?.()).toBe(false);
      expect(planner.getLoadedRouteId()).toBe('r1');
      expect(planner.getDraft().waypointCount).toBe(3);
    });
  });
});

describe('the elevation profile', () => {
  const coords: LngLat[] = [ACHINTEE, SUMMIT];

  it('says why there is none without a downloaded region, rather than drawing a guess', async () => {
    planner.load({ name: 'x', coords });
    await settle();

    expect(last().profile).toBeNull();
    expect(last().profileNote).toMatch(/needs a downloaded region/);
  });

  it('measures from the region’s terrain when the whole route is inside it', async () => {
    regions = [
      {
        id: 'lochaber',
        name: 'Lochaber',
        bbox: [-5.6, 56.5, -4.6, 57.1],
        totalBytes: 1,
        artifacts: [{ kind: 'terrain', filename: 'lochaber-terrain.pmtiles', path: 'x', bytes: 1, maxzoom: 11 }],
      },
    ];
    registry.get.mockReturnValue({});
    fakes.terrainSample.mockImplementation(async (samples: LngLat[]) =>
      samples.map((_, i) => 50 + i * 5),
    );

    planner.load({ name: 'x', coords });
    await settle();

    expect(last().profile).not.toBeNull();
    expect(last().profile!.ascentM).toBeGreaterThan(0);
    expect(last().profileNote).toBeNull();
  });

  describe('when a route is opened over one already measured', () => {
    beforeEach(() => {
      regions = [
        {
          id: 'lochaber',
          name: 'Lochaber',
          bbox: [-5.6, 56.5, -4.6, 57.1],
          totalBytes: 1,
          artifacts: [{ kind: 'terrain', filename: 'lochaber-terrain.pmtiles', path: 'x', bytes: 1, maxzoom: 11 }],
        },
      ];
      registry.get.mockReturnValue({});
      fakes.terrainSample.mockImplementation(async (samples: LngLat[]) => samples.map((_, i) => 50 + i * 5));
    });

    it('keeps the profile up when it is the same route — Save reopens what it stored', async () => {
      planner.load({ id: 'r1', name: 'Pony track', coords });
      await settle();
      expect(last().profile).not.toBeNull();

      const before = summaries.length;
      planner.load({ id: 'r1', name: 'Pony track', coords });

      // Every summary since, not only the last: no moment with the chart blanked.
      expect(summaries.length).toBeGreaterThan(before);
      expect(summaries.slice(before).every((summary) => summary.profile !== null)).toBe(true);
    });

    it('does not show the old route’s profile against a new one while that is measured', async () => {
      planner.load({ name: 'Pony track', coords });
      await settle();

      planner.load({ name: 'Somewhere else', coords: [ACHINTEE, CIC_HUT] });

      expect(last().profile).toBeNull();
      await settle();
      expect(last().profile).not.toBeNull();
    });
  });

  describe('over two regions', () => {
    const part = (id: string, west: number, east: number): Region => ({
      id,
      name: id,
      bbox: [west, 56.5, east, 57.1],
      totalBytes: 1,
      artifacts: [{ kind: 'terrain', filename: `${id}-terrain.pmtiles`, path: 'x', bytes: 1, maxzoom: 11 }],
    });
    const middle = (coords[0][0] + coords[coords.length - 1][0]) / 2;

    beforeEach(() => {
      registry.get.mockReturnValue({});
      // A height that is the point's own, so one put back in the wrong place would show.
      fakes.terrainSample.mockImplementation(async (samples: LngLat[]) => samples.map(([lng]) => (lng + 6) * 1000));
    });

    it('measures each part from its own region, in route order', async () => {
      regions = [part('west', -5.6, middle), part('east', middle, -4.6)];
      planner.load({ name: 'x', coords });
      await settle();

      expect(fakes.terrainSample.mock.calls.length).toBeGreaterThan(1);
      expect(last().profile!.coverage).toBe(1);
      const split = last().profile!.ascentM;

      regions = [part('whole', -5.6, -4.6)];
      planner.invalidateRegions();
      await settle();
      expect(last().profile!.ascentM).toBe(split);
    });

    it('measures nothing when there is a gap between them', async () => {
      regions = [part('west', -5.6, middle - 0.002), part('east', middle + 0.002, -4.6)];
      planner.load({ name: 'x', coords });
      await settle();
      expect(fakes.terrainSample).not.toHaveBeenCalled();
      expect(last().profile).toBeNull();
    });
  });

  it('will not measure a route that runs out of the region — it would understate the climb', async () => {
    regions = [
      {
        id: 'tiny',
        name: 'Tiny',
        bbox: [-5.05, 56.79, -5.0, 56.8],
        totalBytes: 1,
        artifacts: [{ kind: 'terrain', filename: 'tiny-terrain.pmtiles', path: 'x', bytes: 1 }],
      },
    ];
    registry.get.mockReturnValue({});

    planner.load({ name: 'x', coords });
    await settle();

    expect(fakes.terrainSample).not.toHaveBeenCalled();
    expect(last().profileNote).toMatch(/needs a downloaded region/);
  });
});

describe('avalanche terrain', () => {
  const coords: LngLat[] = [ACHINTEE, SUMMIT];
  const alpine = (): Region => ({
    id: 'lochaber',
    name: 'Lochaber',
    bbox: [-5.6, 56.5, -4.6, 57.1],
    totalBytes: 1,
    artifacts: [
      { kind: 'avalanche', filename: 'lochaber-avalanche-1.pmtiles', path: 'x', bytes: 1, maxzoom: 11 },
    ],
  });

  it('totals the route by slope class, sampled finer than the profile', async () => {
    regions = [alpine()];
    registry.get.mockReturnValue({});
    fakes.avalancheCells.mockImplementation(async (samples: LngLat[]) =>
      samples.map((_, i) => ({ slope: i % 10 === 0 ? 37 : 0, aspect: 1 })),
    );

    planner.load({ name: 'x', coords });
    await settle();

    const samples = fakes.avalancheCells.mock.calls[0][0] as LngLat[];
    for (let i = 1; i < samples.length; i++) {
      expect(distanceMetres(samples[i - 1], samples[i])).toBeLessThanOrEqual(10.01);
    }
    expect(last().avalanche?.steepest).toBe(37);
    expect(last().avalanche?.metresByClass.get(35)).toBeGreaterThan(0);
    expect(last().avalancheNote).toBeNull();
  });

  it('has nothing to say where the region carries no avalanche artifact', async () => {
    planner.load({ name: 'x', coords });
    await settle();
    expect(fakes.avalancheCells).not.toHaveBeenCalled();
    expect(last().avalanche).toBeNull();
  });

  it('reads one point for the tap sheet, with the region it came from', async () => {
    regions = [alpine()];
    registry.get.mockReturnValue({});
    fakes.avalancheCells.mockResolvedValue([{ slope: 42, aspect: 3 }]);

    expect(await planner.avalancheAt(SUMMIT)).toEqual({
      cell: { slope: 42, aspect: 3 },
      region: regions[0],
    });
  });

  it('is null at a point no downloaded region covers', async () => {
    expect(await planner.avalancheAt(SUMMIT)).toBeNull();
  });
});

describe('the height of a single point', () => {
  it('reads it from the downloaded region’s terrain', async () => {
    regions = [
      {
        id: 'lochaber',
        name: 'Lochaber',
        bbox: [-5.6, 56.5, -4.6, 57.1],
        totalBytes: 1,
        artifacts: [{ kind: 'terrain', filename: 'lochaber-terrain.pmtiles', path: 'x', bytes: 1, maxzoom: 11 }],
      },
    ];
    registry.get.mockReturnValue({});
    fakes.terrainSample.mockResolvedValue([1338.6]);

    expect(await planner.elevationAt(SUMMIT)).toBe(1338.6);
    expect(fakes.terrainSample).toHaveBeenCalledWith([SUMMIT]);
  });

  it('is null outside every downloaded region, rather than a guess from the coarse world layer', async () => {
    expect(await planner.elevationAt(SUMMIT)).toBeNull();
    expect(fakes.terrainSample).not.toHaveBeenCalled();
  });
});

describe('following a route', () => {
  const coords: LngLat[] = [ACHINTEE, SUMMIT];

  it('refuses with nothing to follow', () => {
    planner.startFollowing();

    expect(onStatus).toHaveBeenCalledWith(expect.stringMatching(/Nothing to follow/), 'warn');
    expect(planner.isFollowing()).toBe(false);
  });

  it('keeps the screen awake while following, and lets it sleep after', () => {
    planner.load({ name: 'x', coords });

    planner.startFollowing();
    expect(fakes.wakeLock.acquire).toHaveBeenCalled();
    expect(last().following).toBe(true);

    planner.stopFollowing();
    expect(fakes.wakeLock.release).toHaveBeenCalled();
    expect(last().following).toBe(false);
  });

  it('draws the way back when a fix is off the route, and clears it on stopping', () => {
    planner.load({ name: 'x', coords });
    planner.startFollowing();

    planner.updatePosition([-5.05, 56.83]); // well north of the line

    const offRoute = map.sources.get('route-off-route')!.data as { features: unknown[] };
    expect(last().follow?.isOffRoute).toBe(true);
    expect(offRoute.features).toHaveLength(1);

    planner.stopFollowing();
    expect((map.sources.get('route-off-route')!.data as { features: unknown[] }).features).toEqual([]);
  });

  it('places a nearby fix on the profile even when only viewing the plan', () => {
    planner.load({ name: 'x', coords });

    planner.updatePosition(ACHINTEE);
    expect(last().currentDistanceM).toBeCloseTo(0, 0);

    // Planning from across town is not "here" on the route.
    planner.updatePosition([-4.2, 57.5]);
    expect(last().currentDistanceM).toBeNull();
  });

  it('stops following when the route is cleared', () => {
    planner.load({ name: 'x', coords });
    planner.startFollowing();

    planner.clear();

    expect(planner.isFollowing()).toBe(false);
    expect(fakes.wakeLock.release).toHaveBeenCalled();
  });

  it('takes a tap on the map as a tap, not a waypoint, while following', () => {
    // A stray tap used to add a waypoint: the route on the map changed under the follower,
    // which kept tracking the old one, on a screen with no Undo.
    planner.load({ name: 'x', coords });
    planner.activate();
    planner.startFollowing();

    expect(planner.handleMapClick(click(CIC_HUT))).toBe(false);
    expect(planner.getDraft().waypointCount).toBe(2);

    planner.stopFollowing();
    expect(planner.handleMapClick(click(CIC_HUT))).toBe(true);
  });

  it('pins the waypoints while following, and frees them after', () => {
    planner.load({ name: 'x', coords });
    planner.activate();
    const draggable = () => fakes.markers.slice(-2).map((marker) => marker.options.draggable);
    expect(draggable()).toEqual([true, true]);

    planner.startFollowing();
    expect(draggable()).toEqual([false, false]);

    planner.stopFollowing();
    expect(draggable()).toEqual([true, true]);
  });

  it('stops following when a different route is opened', () => {
    planner.load({ name: 'x', coords });
    planner.startFollowing();

    planner.load({ name: 'y', coords: [SUMMIT, CIC_HUT] });

    expect(planner.isFollowing()).toBe(false);
    expect(fakes.wakeLock.release).toHaveBeenCalled();
  });
});

describe('suggested names', () => {
  it('falls back from a named waypoint, to the distance, to "Untitled route"', async () => {
    expect(planner.getName()).toBe('Untitled route');

    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();

    expect(planner.getName()).toMatch(/ route$/);
  });
});

describe('closing a route', () => {
  async function plan(): Promise<void> {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();
  }

  it('takes the route off the map and leaves planning', async () => {
    await plan();
    planner.close();

    expect(last()).toMatchObject({ active: false, waypointCount: 0, following: false });
    expect(fakes.markers.filter((m) => !m.removed)).toHaveLength(0);
    // A tap on the map is a tap on the map again, not a waypoint.
    expect(planner.handleMapClick(click(CIC_HUT))).toBe(false);
  });

  it('stops following on the way out', async () => {
    await plan();
    planner.startFollowing();
    planner.close();

    expect(planner.isFollowing()).toBe(false);
    expect(fakes.wakeLock.release).toHaveBeenCalled();
  });

  it('puts the route back, in planning, with its undo history', async () => {
    await plan();
    const putBack = planner.close()!;

    expect(putBack()).toBe(true);
    expect(last()).toMatchObject({ active: true, waypointCount: 2 });
    planner.undo();
    expect(planner.getDraft().waypointCount).toBe(1);
  });

  it('will not put it back over another route', async () => {
    await plan();
    const putBack = planner.close()!;
    planner.activate();
    planner.handleMapClick(click(CIC_HUT));

    expect(putBack()).toBe(false);
    expect(planner.getDraft().getWaypoints()).toHaveLength(1);
  });

  it('has nothing to put back for an empty plan', () => {
    planner.activate();
    expect(planner.close()).toBeNull();
  });
});

describe('reopening the route it has just saved', () => {
  it('leaves the map where it is', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();
    const draft = planner.getDraft();
    map.fitBounds.mockClear();

    // What persist() does after writing the record.
    planner.load({
      id: 'route-1',
      name: 'Ben Nevis',
      coords: draft.coordinates(),
      waypoints: draft.getWaypoints(),
      legs: draft.getLegs(),
    });

    expect(map.fitBounds).not.toHaveBeenCalled();
  });
});

describe('unsaved changes', () => {
  const saved = {
    id: 'route-1',
    name: 'Ben Nevis',
    coords: [ACHINTEE, SUMMIT],
    waypoints: [
      { id: 'a', lng: ACHINTEE[0], lat: ACHINTEE[1] },
      { id: 'b', lng: SUMMIT[0], lat: SUMMIT[1], name: 'Ben Nevis' },
    ],
    legs: [snapped(ACHINTEE, SUMMIT)],
  };

  it('counts a route never saved as unsaved', async () => {
    planner.activate();
    expect(planner.hasUnsavedChanges()).toBe(false);
    planner.handleMapClick(click(ACHINTEE));
    expect(planner.hasUnsavedChanges()).toBe(true);
    expect(last()).toMatchObject({ unsaved: true, saved: false });
  });

  it('counts a saved route as saved until it is edited', async () => {
    planner.load(saved);
    planner.activate();
    expect(last()).toMatchObject({ unsaved: false, saved: true, name: 'Ben Nevis' });

    planner.handleMapClick(click(CIC_HUT));
    expect(last()).toMatchObject({ unsaved: true, saved: true });

    // Undoing the edit is the saved route again.
    planner.undo();
    expect(planner.hasUnsavedChanges()).toBe(false);
  });

  it('counts an import as unsaved', () => {
    planner.load({ name: 'From a file', coords: [ACHINTEE, SUMMIT] });
    expect(planner.hasUnsavedChanges()).toBe(true);
  });
});

describe('walking, running and cycling', () => {
  const waypoints = [
    { id: 'a', lng: ACHINTEE[0], lat: ACHINTEE[1] },
    { id: 'b', lng: SUMMIT[0], lat: SUMMIT[1] },
  ];

  async function planned(): Promise<void> {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();
  }

  it('routes on foot until told otherwise', async () => {
    await planned();
    expect(last().activity).toBe('walking');
    expect(fakes.computeLeg).toHaveBeenLastCalledWith(
      ACHINTEE,
      SUMMIT,
      expect.objectContaining({ costing: 'foot' }),
    );
  });

  it('routes again by bike when switched to cycling, and back on undo', async () => {
    fakes.computeLeg.mockImplementation(async (from: LngLat, to: LngLat, request: RouteRequest) => ({
      ...snapped(from, to),
      costing: request.costing,
    }));
    await planned();
    fakes.computeLeg.mockClear();

    planner.setActivity('cycling');
    await settle();
    expect(last().activity).toBe('cycling');
    expect(fakes.computeLeg).toHaveBeenCalledWith(
      ACHINTEE,
      SUMMIT,
      expect.objectContaining({ costing: 'bicycle' }),
    );

    planner.undo();
    await settle();
    expect(last().activity).toBe('walking');
    expect(planner.getDraft().getLegs()[0]?.costing).toBe('foot');
  });

  it('keeps the line for a run, which uses the same paths as a walk', async () => {
    fakes.computeLeg.mockImplementation(async (from: LngLat, to: LngLat, request: RouteRequest) => ({
      ...snapped(from, to),
      costing: request.costing,
    }));
    await planned();
    fakes.computeLeg.mockClear();

    planner.setActivity('running');
    await settle();
    expect(last().activity).toBe('running');
    expect(fakes.computeLeg).not.toHaveBeenCalled();
  });

  it('never re-routes an imported track to change the activity (C10)', async () => {
    planner.load({ name: 'From a file', coords: [ACHINTEE, CIC_HUT, SUMMIT] });
    await settle();
    planner.setActivity('cycling');
    await settle();
    expect(fakes.computeLeg).not.toHaveBeenCalled();
    expect(planner.getDraft().coordinates()).toEqual([ACHINTEE, CIC_HUT, SUMMIT]);
  });

  it('re-routes a route saved before there was a choice, whose legs were walked', async () => {
    planner.load({ id: 'old', name: 'Old', coords: [ACHINTEE, SUMMIT], waypoints, legs: [snapped(ACHINTEE, SUMMIT)] });
    expect(last().activity).toBe('walking');
    planner.setActivity('cycling');
    await settle();
    expect(fakes.computeLeg).toHaveBeenCalledWith(
      ACHINTEE,
      SUMMIT,
      expect.objectContaining({ costing: 'bicycle' }),
    );
  });

  it('opens a saved route as what it was saved for, and counts a change as unsaved', () => {
    const legs = [{ ...snapped(ACHINTEE, SUMMIT), costing: 'bicycle' as const }];
    planner.load({ id: 'ride', name: 'Ride', coords: [ACHINTEE, SUMMIT], waypoints, legs, activity: 'cycling' });
    expect(last()).toMatchObject({ activity: 'cycling', unsaved: false });
    expect(fakes.computeLeg).not.toHaveBeenCalled();

    planner.setActivity('running');
    expect(planner.hasUnsavedChanges()).toBe(true);
  });

  it('starts the next new route as the activity last chosen', async () => {
    await planned();
    planner.setActivity('running');
    planner.close();
    expect(planner.summary().activity).toBe('running');
  });

  it('keeps the activity across a reload', async () => {
    await planned();
    planner.setActivity('cycling');
    await settle();
    const snapshot = planner.snapshot()!;
    expect(snapshot.activity).toBe('cycling');

    localStorage.removeItem('ratmap:route-activity');
    const reloaded = new RoutePlanner({
      map: map as unknown as MLMap,
      registry: registry as unknown as TileSourceRegistry,
      downloadedRegions: () => regions,
      onChange: () => {},
      theme: () => 'dark',
    });
    reloaded.restore(snapshot);
    expect(reloaded.summary().activity).toBe('cycling');
  });
});

describe('keeping the route across a reload', () => {
  it('copies the route on screen, legs and all', async () => {
    const onDraftChange = vi.fn();
    planner = new RoutePlanner({
      map: map as unknown as MLMap,
      registry: registry as unknown as TileSourceRegistry,
      downloadedRegions: () => regions,
      onChange: (summary) => summaries.push(summary),
      theme: () => 'dark',
      onDraftChange,
    });
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();

    expect(onDraftChange).toHaveBeenCalled();
    const copy = planner.snapshot()!;
    expect(copy.waypoints).toHaveLength(2);
    expect(copy.legs[0]?.coords).toEqual([ACHINTEE, SUMMIT]);
    expect(copy).toMatchObject({ routeId: null, following: false, snapToPath: true });
  });

  it('leaves the map where it reopened, rather than fitting the whole route over it', async () => {
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();
    const copy = JSON.parse(JSON.stringify(planner.snapshot()));
    planner.close();
    map.fitBounds.mockClear();

    planner.restore(copy);

    expect(map.fitBounds).not.toHaveBeenCalled();
  });

  it('has nothing to keep when there is no route', () => {
    expect(planner.snapshot()).toBeNull();
  });

  it('does not count a GPS fix as a change to keep', async () => {
    const onDraftChange = vi.fn();
    planner = new RoutePlanner({
      map: map as unknown as MLMap,
      registry: registry as unknown as TileSourceRegistry,
      downloadedRegions: () => regions,
      onChange: () => {},
      theme: () => 'dark',
      onDraftChange,
    });
    planner.activate();
    planner.handleMapClick(click(ACHINTEE));
    planner.handleMapClick(click(SUMMIT));
    await settle();
    onDraftChange.mockClear();

    planner.updatePosition(CIC_HUT);
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it('brings a copy back as it was, edited saved route included, without re-routing it', async () => {
    planner.load({
      id: 'route-1',
      name: 'Ben Nevis',
      coords: [ACHINTEE, SUMMIT],
      waypoints: [
        { id: 'a', lng: ACHINTEE[0], lat: ACHINTEE[1] },
        { id: 'b', lng: SUMMIT[0], lat: SUMMIT[1] },
      ],
      legs: [snapped(ACHINTEE, SUMMIT)],
    });
    planner.activate();
    planner.handleMapClick(click(CIC_HUT));
    await settle();
    planner.startFollowing();
    const copy = JSON.parse(JSON.stringify(planner.snapshot()));
    expect(copy.following).toBe(true);

    fakes.computeLeg.mockClear();
    planner.close();
    planner.restore(copy);
    await settle();

    expect(fakes.computeLeg).not.toHaveBeenCalled();
    expect(last()).toMatchObject({
      active: true,
      waypointCount: 3,
      saved: true,
      unsaved: true,
      name: 'Ben Nevis',
      // Following waits to be asked for: it needs the GPS.
      following: false,
    });
    expect(planner.getLoadedRouteId()).toBe('route-1');
  });
});

describe('starting a route from a place, or from where you are', () => {
  const BEN_NEVIS = { lng: SUMMIT[0], lat: SUMMIT[1], name: 'Ben Nevis', ele: 1345 };
  let requestPosition: Mock<() => void>;

  beforeEach(() => {
    requestPosition = vi.fn();
    Object.assign(map, { easeTo: vi.fn() });
    planner = new RoutePlanner({
      map: map as unknown as MLMap,
      registry: registry as unknown as TileSourceRegistry,
      downloadedRegions: () => regions,
      onChange: (summary) => summaries.push(summary),
      theme: () => 'dark',
      requestPosition,
    });
    planner.activate();
  });

  const waypoints = () => planner.getDraft().getWaypoints();

  it('puts a named place on the end of the route', () => {
    planner.appendWaypoint(BEN_NEVIS);
    expect(waypoints()).toEqual([expect.objectContaining({ name: 'Ben Nevis', ele: 1345, lng: SUMMIT[0] })]);
  });

  it('starts from a fresh fix nearby, in front of the place', () => {
    planner.updatePosition(ACHINTEE);
    planner.appendWaypoint(BEN_NEVIS);
    planner.startFromMyLocation();

    expect(waypoints().map((w) => [w.lng, w.lat])).toEqual([ACHINTEE, SUMMIT]);
    expect(last().startPrompt).toBeNull();
    expect(requestPosition).not.toHaveBeenCalled();
  });

  it('asks the GPS when it has no fix, and starts from the first one', () => {
    planner.appendWaypoint(BEN_NEVIS);
    planner.startFromMyLocation();

    expect(requestPosition).toHaveBeenCalled();
    expect(last().startPrompt).toEqual({ kind: 'locating' });

    planner.updatePosition(ACHINTEE);
    expect(waypoints().map((w) => [w.lng, w.lat])).toEqual([ACHINTEE, SUMMIT]);
    expect(last().startPrompt).toBeNull();
  });

  it('asks for a tap instead of routing from somewhere far away', () => {
    const EDINBURGH: LngLat = [-3.19, 55.95];
    planner.updatePosition(EDINBURGH);
    planner.appendWaypoint(BEN_NEVIS);
    planner.startFromMyLocation();

    expect(waypoints()).toHaveLength(1);
    const prompt = last().startPrompt;
    expect(prompt).toMatchObject({ kind: 'tap' });
    expect(prompt && 'awayM' in prompt ? prompt.awayM : 0).toBeGreaterThan(100_000);

    // The tap becomes the start — in front, not after the summit.
    planner.handleMapClick(click(ACHINTEE));
    expect(waypoints().map((w) => [w.lng, w.lat])).toEqual([ACHINTEE, SUMMIT]);
    expect(last().startPrompt).toBeNull();
  });

  it('takes a tap as the start while still waiting on the GPS', () => {
    planner.appendWaypoint(BEN_NEVIS);
    planner.startFromMyLocation();
    planner.handleMapClick(click(CIC_HUT));

    expect(waypoints().map((w) => [w.lng, w.lat])).toEqual([CIC_HUT, SUMMIT]);
    // A fix arriving afterwards changes nothing.
    planner.updatePosition(ACHINTEE);
    expect(waypoints()).toHaveLength(2);
  });

  it('begins an empty route where you are, however far away that is', () => {
    planner.updatePosition([-3.19, 55.95]);
    planner.startFromMyLocation();
    expect(waypoints().map((w) => [w.lng, w.lat])).toEqual([[-3.19, 55.95]]);
  });

  it('asks for a tap once the GPS is refused, rather than go on saying it is looking', () => {
    planner.appendWaypoint(BEN_NEVIS);
    planner.startFromMyLocation();
    planner.positionUnavailable();
    expect(last().startPrompt).toEqual({ kind: 'tap' });
  });

  it('lets the route start where it already does', () => {
    planner.appendWaypoint(BEN_NEVIS);
    planner.startFromMyLocation();
    planner.dismissStartPrompt();

    expect(last().startPrompt).toBeNull();
    planner.handleMapClick(click(ACHINTEE));
    // Back to ordinary taps: on the end.
    expect(waypoints().map((w) => [w.lng, w.lat])).toEqual([SUMMIT, ACHINTEE]);
  });
});
