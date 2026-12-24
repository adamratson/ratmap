import { expect, test } from './test';
import {
  clearOpfs,
  waitForServiceWorkerControl,
  clickMapAt,
  clearConditions,
  openChip,
  downloadTestRegion,
  gotoApp,
  openRegionsSheet,
  plannerState,
  showArea,
  simulateInstalledPwa,
  startNewRoute,
  storedDraftWaypoints,
  styleLayers,
  TEST_REGION,
} from './helpers';

// Phase 4 acceptance, run against the production build with no routing engine anywhere in
// the picture: the network comes out of the downloaded region's own basemap tiles and the
// elevation out of its terrain tiles.
//
// Andorra, not Ben Nevis (see TEST_REGION in helpers.ts for why): a real z15 footpath
// running from the Pas de la Casa valley up onto the ridge to its northwest. Verified
// directly against the live router before writing these thresholds — snaps to a real path,
// ~8.2 km, ~608 m of ascent, full terrain coverage, 476 vertices. Numbers below carry
// margin around those measured values, not the values themselves, so a routine basemap or
// terrain rebuild doesn't break the suite over noise.

const TRAILHEAD: [number, number] = [1.7333, 42.5425];
const RIDGE: [number, number] = [1.7, 42.575];
// Taller than the two points need, so the extra room absorbs the route sheet opening
// beneath startNewRoute() and covering the lower ~60% of the screen — otherwise a click
// meant for the map can land on the sheet instead.
const TEST_AREA: [number, number, number, number] = [1.66, 42.45, 1.76, 42.6];
/** A real vertex on the snapped route between {@link TRAILHEAD} and {@link RIDGE}. */
const ON_ROUTE_FIX: [number, number] = [1.715624, 42.548822];

test.describe('route planning', () => {
  test.beforeEach(async ({ context, page }) => {
    await simulateInstalledPwa(context);
    await gotoApp(page);
    await clearOpfs(page);
    await clearConditions(page);
  });

  test('places waypoints and draws a route with no region downloaded', async ({ page }) => {
    // C11: waypoint placement must not require a successful snap. With no region there is
    // no network to snap to at all, and editing still has to work.
    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);

    await expect.poll(async () => (await plannerState(page)).pending).toBe(0);

    const state = await plannerState(page);
    expect(state.waypoints).toBe(2);
    expect(state.legKinds).toEqual(['straight']);
    // Straight-line distance between the two points is ~4.5 km.
    expect(state.distanceM).toBeGreaterThan(4000);

    // The straight leg is drawn, and flagged in the panel rather than passed off as a path.
    const layers = await styleLayers(page);
    expect(layers.some((l) => l.id === 'route-line')).toBe(true);
    // With no region at all, the one warning says why, and offers the map that fixes it.
    await expect(
      page.locator('.route-note.warn').filter({ hasText: /straight lines/i }),
    ).toBeVisible();
    await expect(page.locator('.route-get-region')).toBeVisible();
  });

  test('routes along real paths from the downloaded region', async ({ page }) => {
    await openRegionsSheet(page);
    await downloadTestRegion(page);
    await clearConditions(page);

    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);

    await expect.poll(async () => (await plannerState(page)).pending, { timeout: 30_000 }).toBe(0);

    const state = await plannerState(page);
    expect(state.legKinds).toEqual(['snapped']);

    // The real path is ~8.2 km, against ~4.5 km straight-line. A route close to the
    // straight-line distance would mean it fell back without saying so.
    expect(state.distanceM).toBeGreaterThan(6000);
    expect(state.distanceM).toBeLessThan(12_000);
    // A snapped route follows tile geometry, so it has hundreds of vertices, not two.
    expect(state.coordCount).toBeGreaterThan(100);
  });

  test('routes a leg too long to load whole, across the country', async ({ page }) => {
    // 22.7 km, whose box is 1,218 z15 tiles: past the 1,024 a leg is routed over in one go,
    // so this takes the two-stage way (src/routes/coarse-network.ts) in the real build.
    // Measured at 33.7 km and 2,038 vertices, 2026-12-24.
    await openRegionsSheet(page);
    await downloadTestRegion(page);
    await clearConditions(page);

    // South of the leg by as much again, to leave it clear of the route sheet.
    await showArea(page, [1.44, 42.2, 1.78, 42.6]);
    await startNewRoute(page);
    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, 1.48, 42.46);

    await expect.poll(async () => (await plannerState(page)).pending, { timeout: 30_000 }).toBe(0);

    const state = await plannerState(page);
    expect(state.waypoints).toBe(2);
    expect(state.legKinds).toEqual(['snapped']);
    expect(state.distanceM).toBeGreaterThan(28_000);
    expect(state.distanceM).toBeLessThan(42_000);
    expect(state.coordCount).toBeGreaterThan(1_000);
  });

  test('routes from one downloaded region into the next', async ({ page }) => {
    // The test region as two, meeting at 1.6°E: the same files under two sets of names, so
    // the app has only each half's box to say which tiles are whose. Nothing published is
    // both small enough to download here and next door to something else that is.
    await page.route('**/regions/manifest.json', async (route) => {
      const response = await route.fetch();
      const manifest = await response.json();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const whole = manifest.regions.find((region: any) => region.name === TEST_REGION);
      const half = (id: string, name: string, west: number, east: number) => ({
        ...whole,
        id,
        name,
        bbox: [west, whole.bbox[1], east, whole.bbox[3]],
        artifacts: whole.artifacts
          .filter(({ kind }: { kind: string }) => ['basemap', 'access', 'terrain'].includes(kind))
          .map((artifact: { filename: string }) => ({ ...artifact, filename: `${id}-${artifact.filename}` })),
      });
      manifest.regions = [
        half('left', 'Leftland', whole.bbox[0], 1.6),
        half('right', 'Rightland', 1.6, whole.bbox[2]),
      ];
      await route.fulfill({ response, json: manifest });
    });
    await gotoApp(page);
    const download = async (name: string): Promise<void> => {
      await openRegionsSheet(page);
      const row = page.locator('.region-row:visible', { hasText: name });
      await row.locator('.region-action').click();
      await expect(page.locator('.region-row', { hasText: name }).locator('.region-action')).toHaveText('Delete', {
        timeout: 60_000,
      });
      await clearConditions(page);
    };
    await download('Rightland');

    await showArea(page, [1.44, 42.2, 1.78, 42.6]);
    await startNewRoute(page);
    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, 1.48, 42.46);

    // One end is off the map that is here: straight, and it names the map that is missing.
    await expect.poll(async () => (await plannerState(page)).legKinds).toEqual(['straight']);
    await expect(page.locator('.route-get-region')).toContainText('Get Leftland');

    // The leg is routed again by itself once that is here, over both.
    await download('Leftland');
    await expect
      .poll(async () => (await plannerState(page)).legKinds, { timeout: 30_000 })
      .toEqual(['snapped']);
    await expect.poll(async () => (await plannerState(page)).coverage, { timeout: 30_000 }).toBe(1);
    const state = await plannerState(page);
    expect(state.distanceM).toBeGreaterThan(28_000);
    expect(state.distanceM).toBeLessThan(42_000);
    expect(state.ascentM).toBeGreaterThan(500);
  });

  test('says when a map has no paths to route along, and routes once it is updated', async ({ page }) => {
    // A region too large to ship at z15, before and after its network was published
    // (`<id>-network-1.pmtiles`). Nothing published is both that and small enough to
    // download here, so the test region stands in: its z12-13 paths archive as a basemap
    // that stops short, and its real basemap as the network.
    let published = false;
    await page.route('**/regions/manifest.json', async (route) => {
      const response = await route.fetch();
      const manifest = await response.json();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const whole = manifest.regions.find((region: any) => region.name === TEST_REGION);
      const as = (from: string, kind: string, maxzoom: number) => ({
        ...whole.artifacts.find((artifact: { kind: string }) => artifact.kind === from),
        kind,
        filename: `capped-${kind}.pmtiles`,
        maxzoom,
      });
      const artifacts = [as('paths', 'basemap', 13), ...(published ? [as('basemap', 'network', 15)] : [])];
      manifest.regions = [{ ...whole, id: 'capped', name: 'Cappedland', artifacts }];
      // As a publish does: the app passes over a catalogue built when its saved one was.
      if (published) manifest.builtAt = new Date().toISOString();
      await route.fulfill({ response, json: manifest });
    });
    await gotoApp(page);
    const row = page.locator('.region-row', { hasText: 'Cappedland' });
    await openRegionsSheet(page);
    await row.locator('.region-action').click();
    await expect(row.locator('.region-action')).toHaveText('Delete', { timeout: 60_000 });
    await clearConditions(page);

    await showArea(page, TEST_AREA);
    await startNewRoute(page);
    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).legKinds).toEqual(['straight']);
    await expect(page.locator('.route-missing-map')).toContainText('map of Cappedland has no paths');
    await expect(page.locator('.route-get-region')).toHaveCount(0);

    // The network is published, and the app opened again. A new route, since one restored
    // from before keeps the legs it was recorded with (C10).
    await page.locator('.route-actions button', { hasText: 'Close' }).click();
    await page.locator('dialog button', { hasText: 'Discard' }).click();
    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(0);
    published = true;
    await gotoApp(page);
    await showArea(page, TEST_AREA);
    await startNewRoute(page);
    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).legKinds).toEqual(['straight']);
    await page.locator('.route-get-region', { hasText: 'Update Cappedland' }).click();
    await row.locator('.region-action', { hasText: 'Update' }).click();
    await expect(row.locator('.region-action')).toHaveText('Delete', { timeout: 60_000 });

    // Routed again by itself, along the same path a full map gives.
    await expect.poll(async () => (await plannerState(page)).legKinds, { timeout: 30_000 }).toEqual(['snapped']);
    const state = await plannerState(page);
    expect(state.distanceM).toBeGreaterThan(6000);
    expect(state.distanceM).toBeLessThan(12_000);
    await openChip(page, 'Planning');
    await expect(page.locator('.route-missing-map')).toHaveCount(0);
  });

  test('draws a straight leg with snap to paths off, even where a path exists', async ({ page }) => {
    await openRegionsSheet(page);
    await downloadTestRegion(page);
    await clearConditions(page);

    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    const snap = page.locator('.route-snap input[type=checkbox]');
    await expect(snap).toBeChecked();
    await snap.uncheck();

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending, { timeout: 30_000 }).toBe(0);

    const state = await plannerState(page);
    expect(state.legKinds).toEqual(['straight']);
    expect(state.coordCount).toBe(2);
    await expect(
      page.locator('.route-note.warn').filter({ hasText: /drawn freehand/i }),
    ).toBeVisible();
    await expect(
      page.locator('.route-note.warn').filter({ hasText: /no route was found/i }),
    ).toHaveCount(0);

    // Back on, the next leg follows the path again; the freehand one stays as it was.
    await snap.check();
    await page.locator('.route-actions button', { hasText: 'Undo' }).click();
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending, { timeout: 30_000 }).toBe(0);
    expect((await plannerState(page)).legKinds).toEqual(['snapped']);
  });

  test('closes a route into a round trip along real paths', async ({ page }) => {
    await openRegionsSheet(page);
    await downloadTestRegion(page);
    await clearConditions(page);

    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending, { timeout: 30_000 }).toBe(0);
    const outM = (await plannerState(page)).distanceM;

    const roundTrip = page.locator('.route-tools button', { hasText: 'Round trip' });
    await roundTrip.click();
    await expect.poll(async () => (await plannerState(page)).pending, { timeout: 30_000 }).toBe(0);

    const state = await plannerState(page);
    expect(state.waypoints).toBe(3);
    expect(state.legKinds).toEqual(['snapped', 'snapped']);
    // Back the way it came, near enough: the same path is the shortest one both ways.
    expect(state.distanceM).toBeGreaterThan(outM * 1.8);
    expect(state.distanceM).toBeLessThan(outM * 2.2);
    await expect(roundTrip).toBeDisabled();
  });

  test('computes an elevation profile offline from the region terrain archive', async ({
    page,
  }) => {
    // The headline Phase 4 capability, and the one that is easy to get subtly wrong: the
    // terrarium decode, the tile maths and the ascent filter all have to be right at once
    // for this number to land. The trail climbs ~608 m from the valley to the ridge.
    await openRegionsSheet(page);
    await downloadTestRegion(page);
    await clearConditions(page);

    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);

    await expect
      .poll(async () => (await plannerState(page)).ascentM, { timeout: 45_000 })
      .toBeGreaterThan(400);

    const state = await plannerState(page);
    expect(state.ascentM).toBeLessThan(900);
    // Full coverage, or the totals are understated — and the panel would say so.
    expect(state.coverage).toBe(1);

    await expect(page.locator('.route-stats')).toContainText('Ascent');
    // Naismith rides on the ascent figure, so it appears with it and never before.
    await expect(page.locator('.route-stats')).toContainText(/Naismith\s*\d+ (hr|min)/);
    await expect(page.locator('svg.profile-chart')).toBeVisible();
  });

  test('times the route for a walk, a run or a ride, and routes a ride by bike', async ({ page }) => {
    await openRegionsSheet(page);
    await downloadTestRegion(page);
    await clearConditions(page);

    await showArea(page, TEST_AREA);
    await startNewRoute(page);
    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect
      .poll(async () => (await plannerState(page)).ascentM, { timeout: 45_000 })
      .toBeGreaterThan(400);

    const stats = page.locator('.route-stats');
    const minutes = async (label: string): Promise<number> => {
      const text = (await stats.locator('.route-stat', { hasText: label }).locator('dd').textContent()) ?? '';
      const hours = /(\d+) hr/.exec(text)?.[1] ?? '0';
      const mins = /(\d+) min/.exec(text)?.[1] ?? '0';
      return Number(hours) * 60 + Number(mins);
    };

    const walk = await minutes('Naismith');
    await page.locator('.route-activity label', { hasText: 'Run' }).click();
    await expect(stats).toContainText(/Run time\s*\d+ (hr|min)/);
    await expect(stats).not.toContainText('Naismith');
    // The same climb allowance at twice the flat speed: half the walk, to the rounding.
    expect(Math.abs((await minutes('Run time')) - walk / 2)).toBeLessThanOrEqual(5);

    await page.locator('.route-activity label', { hasText: 'Cycle' }).click();
    await expect(stats).toContainText(/Ride time\s*\d+ (hr|min)/);
    await expect(page.locator('.route-activity .route-note')).toContainText('can’t tell where cycling is allowed');
    // Routed again for a bike, along the paths still — not given up as a straight line.
    await expect
      .poll(async () => (await plannerState(page)).legKinds, { timeout: 45_000 })
      .toEqual(['snapped']);
  });

  test('measures a route opened before the downloaded regions are restored', async ({ page }) => {
    // At startup the regions on disk are read back a moment after the map can take a route.
    // A route opened in that moment was measured against no region at all — "Elevation
    // profile needs a downloaded region" — and nothing ever told it otherwise.
    await openRegionsSheet(page);
    await downloadTestRegion(page);

    await page.addInitScript(
      ([start, end]) => {
        let map: { once(event: string, handler: () => void): void } | undefined;
        Object.defineProperty(window, '__ratmapMap', {
          configurable: true,
          get: () => map,
          set: (value) => {
            map = value;
            // Registered ahead of main.ts's own `styledata` handler, so this runs first: the
            // route is open, and measured, before the restore that handler starts.
            value.once('styledata', () => {
              const planner = (window as unknown as { __ratmapPlanner: { load(route: unknown): void } })
                .__ratmapPlanner;
              planner.load({ name: 'Opened early', coords: [start, end] });
            });
          },
        });
      },
      [TRAILHEAD, RIDGE] as const,
    );
    await page.reload();

    await expect
      .poll(async () => (await plannerState(page)).ascentM, { timeout: 45_000 })
      .toBeGreaterThan(0);
  });

  test('undoes an edit', async ({ page }) => {
    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await clickMapAt(page, 1.71, 42.56);
    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(3);

    await page.locator('.route-actions button', { hasText: 'Undo' }).click();
    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(2);
  });

  test('saves a route and reopens it', async ({ page }) => {
    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending).toBe(0);

    // One tap, under the name the route already has; then renamed from the name.
    await page.locator('.route-actions button', { hasText: 'Save' }).click();
    await expect(page.locator('.toast', { hasText: /^Saved “/ })).toBeVisible();
    await page.locator('.toast button', { hasText: 'Rename' }).click();
    await page.locator('.route-name-input').fill('Andorra test route');
    await page.locator('.route-name-input').press('Enter');

    await expect(page.locator('.toast', { hasText: 'Saved “Andorra test route”' })).toBeVisible();
    // Reopen from a fresh page: the record has to stand alone (C10), with no in-memory
    // state and no network.
    await page.reload();
    await page.locator('#map').waitFor();
    await clearConditions(page);

    // The route that was on screen comes back first, as the saved route it is — not as
    // the unsaved copy from before the save.
    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(2);
    await expect(page.locator('.route-status')).toContainText('Saved');
    await expect(page.locator('.route-status')).not.toContainText('Not saved');

    // And the list is still a tap away while it is open.
    await openChip(page, 'Routes');
    await expect(page.locator('.route-name')).toContainText('Andorra test route');

    await page.locator('.route-open').first().click();
    await expect.poll(async () => (await plannerState(page)).coordCount).toBeGreaterThan(1);
  });

  test('imports a GPX file and opens it for following', async ({ page }) => {
    await showArea(page, TEST_AREA);
    await openChip(page, 'Routes');

    // Fabricated track, unrelated to the downloaded catalogue — an import stands on its
    // own geometry (C10) regardless of what regions exist, so any three points will do.
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Imported walk</name><trkseg>
    <trkpt lat="42.5425" lon="1.7333"><ele>1900</ele></trkpt>
    <trkpt lat="42.56" lon="1.71"><ele>2200</ele></trkpt>
    <trkpt lat="42.575" lon="1.70"><ele>2500</ele></trkpt>
  </trkseg></trk>
</gpx>`;

    await page.locator('.route-import input[type=file]').setInputFiles({
      name: 'imported-walk.gpx',
      mimeType: 'application/gpx+xml',
      buffer: Buffer.from(gpx),
    });

    await expect(page.locator('.toast')).toContainText('Imported walk');
    await expect.poll(async () => (await plannerState(page)).coordCount).toBe(3);

    // An import must not be re-routed — the imported geometry is the route (C10).
    const state = await plannerState(page);
    expect(state.legKinds).toEqual(['snapped']);
    expect(state.distanceM).toBeGreaterThan(4000);
  });

  test('says there is no map here before the first point goes down', async ({ page }) => {
    await showArea(page, TEST_AREA);
    await startNewRoute(page);
    await expect(page.locator('.route-missing-map')).toContainText('straight lines');
    await expect(page.locator('.route-get-region')).toContainText('Get Andorra');
  });

  test('routes from where you are to a place picked on the map', async ({ context, page }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ longitude: RIDGE[0], latitude: RIDGE[1] });
    await showArea(page, TEST_AREA);

    // Right-click: the coordinates card, with its way into the planner.
    await clickMapAt(page, ...TRAILHEAD, { button: 'right' });
    await page.locator('.sheet-route button', { hasText: 'Route here' }).click();

    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(2);
    const ends = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const waypoints = (window as any).__ratmapPlanner.getDraft().getWaypoints();
      return [waypoints[0], waypoints[waypoints.length - 1]].map((w: { lng: number; lat: number }) => [w.lng, w.lat]);
    });
    // From you, to the place.
    expect(ends[0][0]).toBeCloseTo(RIDGE[0], 3);
    expect(ends[0][1]).toBeCloseTo(RIDGE[1], 3);
    expect(ends[1][0]).toBeCloseTo(TRAILHEAD[0], 2);
    expect(ends[1][1]).toBeCloseTo(TRAILHEAD[1], 2);
    await expect(page.locator('#chips .chip-mode')).toHaveText('Planning');
  });

  test('starts a route at a place picked on the map', async ({ page }) => {
    await showArea(page, TEST_AREA);
    await clickMapAt(page, ...TRAILHEAD, { button: 'right' });
    await page.locator('.sheet-route button', { hasText: 'Route from here' }).click();

    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(1);
    // Planning, so the next tap carries on from it.
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(2);
  });

  test('keeps an unsaved route across a reload', async ({ page }) => {
    // iOS ends a backgrounded web app when it likes, and an update reloads the page. Either
    // used to take a route being planned with it.
    await showArea(page, TEST_AREA);
    await startNewRoute(page);
    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending).toBe(0);
    await expect(page.locator('.route-status')).toContainText('Not saved');
    await expect.poll(() => storedDraftWaypoints(page)).toBe(2);

    await page.reload();

    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(2);
    await expect(page.locator('#chips .chip-mode')).toHaveText('Planning');
    await expect(page.locator('.route-status')).toContainText('Not saved');
  });

  test('asks before closing an unsaved route, and Discard can be undone', async ({ page }) => {
    await showArea(page, TEST_AREA);
    await startNewRoute(page);
    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending).toBe(0);

    await page.locator('.route-actions button', { hasText: 'Close' }).click();
    await expect(page.locator('dialog h2')).toHaveText(/^Save “.+”\?$/);
    await page.locator('dialog button', { hasText: 'Discard' }).click();

    // Off the map and out of planning — not left drawn with no way back to it.
    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(0);
    await expect(page.locator('#chips .chip-mode')).toHaveCount(0);

    await page.locator('.toast button', { hasText: 'Undo' }).click();
    await expect.poll(async () => (await plannerState(page)).waypoints).toBe(2);
    await expect(page.locator('#chips .chip-mode')).toHaveText('Planning');
  });

  test('follows a route against a simulated position', async ({ context, page }) => {
    await context.grantPermissions(['geolocation']);
    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending).toBe(0);

    await context.setGeolocation({ longitude: ON_ROUTE_FIX[0], latitude: ON_ROUTE_FIX[1] });
    await page.locator('.route-actions button', { hasText: 'Follow' }).click();
    // Following starts the GPS itself. It used to wait on "Waiting for a position fix…"
    // until someone found the locate button.
    await expect(page.locator('#locate-btn')).toHaveClass(/active/);
    // The mode is named in the peek row, where it stays readable with the sheet at rest —
    // a tap on the map means something different in each mode, so it must never be silent.
    await expect(page.locator('#chips .chip-mode')).toHaveText('Following');
    await expect(page.locator('.route-follow')).toBeVisible();

    // Feed a fix roughly on the line: the follower is fed from the location watch in the
    // app, so drive it the same way the watch would.
    await page.evaluate((position) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__ratmapPlanner.updatePosition(position);
    }, ON_ROUTE_FIX);

    await expect(page.locator('.follow-figures')).toContainText('Remaining');
    await expect(page.locator('.follow-progress-fill')).toBeVisible();

    // §7 has to be stated in the product, not only in the plan.
    await expect(
      page.locator('.follow-note').filter({ hasText: /screen on/i }),
    ).toBeVisible();
  });

  test('follows a route when the GPS is already watching', async ({ context, page }) => {
    // Follow with the dot already on: start() reports the fix there is at once, which
    // re-entered the planner's change handler before it had noted that following began,
    // which started the GPS again — round until "Maximum call stack size exceeded".
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ longitude: ON_ROUTE_FIX[0], latitude: ON_ROUTE_FIX[1] });
    await showArea(page, TEST_AREA);
    await startNewRoute(page);

    await clickMapAt(page, ...TRAILHEAD);
    await clickMapAt(page, ...RIDGE);
    await expect.poll(async () => (await plannerState(page)).pending).toBe(0);

    // Find yourself first, and wait for the fix, so the watch is live before Follow.
    await page.locator('#locate-btn').click();
    await expect(page.locator('#locate-btn')).toHaveClass(/active/);
    await expect(page.locator('#locate-btn')).not.toHaveClass(/locating/);

    await page.locator('.route-actions button', { hasText: 'Follow' }).click();
    await expect(page.locator('#chips .chip-mode')).toHaveText('Following');
    // Fed by the watch's own fix, with no hand-fed position: the figures are there at once.
    await expect(page.locator('.follow-figures')).toContainText('Remaining');
    expect(errors.filter((e) => /call stack|Something went wrong/i.test(e))).toEqual([]);
    await expect(page.getByText(/Something went wrong/)).toHaveCount(0);
  });

  test('plans, profiles and follows a route with the network off', async ({ context, page }) => {
    // The Phase 4 acceptance test, end to end: no engine, no server, and no network at
    // all — only the archives already in OPFS.
    await openRegionsSheet(page);
    await downloadTestRegion(page);
    await waitForServiceWorkerControl(page);
    await context.setOffline(true);

    // A fresh page, not a reload: this is the force-quit-and-relaunch case.
    const cold = await context.newPage();
    await gotoApp(cold);
    await clearConditions(cold);
    await showArea(cold, TEST_AREA);

    await startNewRoute(cold);
    await clickMapAt(cold, ...TRAILHEAD);
    await clickMapAt(cold, ...RIDGE);

    await expect
      .poll(async () => (await plannerState(cold)).ascentM, { timeout: 60_000 })
      .toBeGreaterThan(400);

    const state = await plannerState(cold);
    // Snapped to real paths, from tiles read out of OPFS with no connection.
    expect(state.legKinds).toEqual(['snapped']);
    expect(state.distanceM).toBeGreaterThan(6000);

    await cold.locator('.route-actions button', { hasText: 'Follow' }).click();
    await cold.evaluate((position) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__ratmapPlanner.updatePosition(position);
    }, ON_ROUTE_FIX);
    await expect(cold.locator('.follow-figures')).toContainText('Remaining');

    await cold.close();
  });
});
