import { expect, test, type Page, type Route } from './test';
import {
  clearConditions,
  clearOpfs,
  focusTestRegionRow,
  gotoApp,
  openRegionsSheet,
  opfsFileSize,
  opfsTotalBytes,
  simulateInstalledPwa,
} from './helpers';

// C12: region downloads are chunked and resumable, and must survive exactly the
// conditions a real hike puts on a phone's connection — a deliberate pause, a stalled
// request, a flaky signal, and a connection that drops out entirely. Each of those is a
// distinct failure mode in downloader.ts (cancellation, the per-chunk timeout, ordinary
// fetch rejection, and retry exhaustion) and each is exercised here against the real
// browser network stack — a real hung fetch racing a real timer — which is exactly what
// downloader.test.ts's mocked fetch cannot stand in for.
//
// TEST_REGION's artifacts, measured against the live manifest (2026-09-19): six of them,
// 23.7 MB in total, of which
//   andorra-basemap.pmtiles  7,101,792 bytes
//   andorra-terrain.pmtiles  8,837,636 bytes
// Every `route.fallback()` below passes the request on to the local copy of the region
// (e2e/test.ts). `route.continue()` would skip that and go to the real bucket.
//
// downloadRegion() requests region.artifacts in manifest order, one artifact at a time.
// That order is the manifest's, *not* alphabetical-with-basemap-first as this comment
// claimed while the region had three artifacts: `avalanche` sorts ahead of `basemap`
// today, so intercepting the basemap targets an artifact partway through the run, not the
// first one. Nothing below may assume which artifact is in flight at a given moment (C16
// — avalanche, SAC grades and the low-zoom path network all arrived without notice).
// Re-check these if the fixture region is ever rebuilt; see TEST_REGION in helpers.ts.
const BASEMAP_FILE = 'andorra-basemap.pmtiles';
const BASEMAP_URL = '**/regions/andorra/andorra-basemap.pmtiles';
const BASEMAP_BYTES = 7_101_792;
const TERRAIN_URL = '**/regions/andorra/andorra-terrain.pmtiles';
/** Every artifact of the test region, whatever kinds the catalogue currently ships. */
const REGION_FILES_URL = '**/regions/andorra/*.pmtiles';

/**
 * How long a whole-region download may take here.
 *
 * Sized off the region (23.7 MB) and the bucket, which has been measured at well under
 * 1 MB/s, plus whatever stall the individual test injects on purpose — the old 45 s and
 * 60 s caps predate the region growing to six artifacts, and turned a slow-but-working
 * download into a red test. Still far below the 300 s per-test timeout, so a genuinely
 * stuck download fails the assertion rather than the whole file.
 */
const REGION_COMPLETE_MS = 180_000;

/** How long to wait for the first bytes of a partial artifact to reach OPFS. */
const FIRST_BYTES_MS = 60_000;

/** Parse `Range: bytes=<start>-<end>` off a request. */
function rangeOf(route: Route): { start: number; end: number } {
  const header = route.request().headers().range ?? '';
  const match = /bytes=(\d+)-(\d+)/.exec(header);
  if (!match) throw new Error(`Request to ${route.request().url()} carried no Range header`);
  return { start: Number(match[1]), end: Number(match[2]) };
}

async function startTestRegionDownload(page: Page): Promise<void> {
  await focusTestRegionRow(page);
  await page.locator('.region-action').first().click();
}

const action = (page: Page) => page.locator('.region-action').first();

test.describe('pausing a download', () => {
  test.beforeEach(async ({ context, page }) => {
    await simulateInstalledPwa(context);
    await gotoApp(page);
    await clearOpfs(page);
    await clearConditions(page);
  });

  test('resumes from the byte it stopped at, not from the start', async ({ page }) => {
    // Every request's Range, tagged by whether it happened before the pause or after the
    // resume — the load-bearing assertion below is about the second group only.
    const ranges: Array<{ start: number; end: number; phase: 'before' | 'after' }> = [];
    let phase: 'before' | 'after' = 'before';

    await page.route(BASEMAP_URL, async (route) => {
      const { start, end } = rangeOf(route);
      ranges.push({ start, end, phase });
      // Hold the artifact's last chunk open indefinitely. Its first chunk (below) is left
      // to complete, so there is always a clean window — the first
      // chunk on disk, the second still pending — in which to cancel: this test needs a
      // genuinely partial `.part` file, not a lucky race against however fast the wire
      // happens to be today.
      if (end === BASEMAP_BYTES - 1 && phase === 'before') return; // never resolves
      await route.fallback();
    });

    await openRegionsSheet(page);
    await startTestRegionDownload(page);

    // The window described above: the first chunk has landed, the second is the one held
    // open by the route handler. Waits on bytes, not on the file existing — the writer
    // creates the `.part` up front when it takes its lock, so it is there at size 0 well
    // before anything has been written into it.
    await expect
      .poll(async () => (await opfsFileSize(page, `${BASEMAP_FILE}.part`)) ?? 0, {
        timeout: FIRST_BYTES_MS,
      })
      .toBeGreaterThan(0);
    const pausedAt = (await opfsFileSize(page, `${BASEMAP_FILE}.part`))!;
    expect(pausedAt).toBeLessThan(BASEMAP_BYTES);

    await action(page).click(); // Cancel
    await expect(page.locator('.toast.warn', { hasText: /progress is kept/i })).toBeVisible();
    await expect(action(page)).toHaveText('Resume');

    // Cancelling must not lose what was already on disk.
    expect(await opfsFileSize(page, `${BASEMAP_FILE}.part`)).toBe(pausedAt);

    phase = 'after';
    await action(page).click(); // Resume
    await expect(action(page)).toHaveText('Delete', { timeout: REGION_COMPLETE_MS });

    // The actual proof: nothing requested after the resume reached back before the byte
    // the pause left off at. A restart-from-zero would show up here as a `start: 0` entry
    // in the "after" phase.
    const afterResume = ranges.filter((r) => r.phase === 'after');
    expect(afterResume.length).toBeGreaterThan(0);
    for (const r of afterResume) expect(r.start).toBeGreaterThanOrEqual(pausedAt);

    expect(await opfsFileSize(page, BASEMAP_FILE)).toBe(BASEMAP_BYTES);
  });

  test('survives a relaunch and still resumes from the same byte', async ({ page }) => {
    // The realistic version of a pause: the app isn't merely backgrounded, it's actually
    // closed — force-quit on a phone, or the tab reloaded — and reopened later with the
    // partial download just sitting in OPFS. C12 promises resume across exactly this, not
    // only across an in-session Cancel.
    let sawRequestAfterReload = false;
    let firstRangeAfterReload: number | null = null;

    await page.route(BASEMAP_URL, async (route) => {
      const { start, end } = rangeOf(route);
      if (sawRequestAfterReload && firstRangeAfterReload === null) firstRangeAfterReload = start;
      if (end === BASEMAP_BYTES - 1 && !sawRequestAfterReload) return; // held open, as above
      await route.fallback();
    });

    await openRegionsSheet(page);
    await startTestRegionDownload(page);
    // Bytes on disk, not merely a `.part` file — see the note in the test above.
    await expect
      .poll(async () => (await opfsFileSize(page, `${BASEMAP_FILE}.part`)) ?? 0, {
        timeout: FIRST_BYTES_MS,
      })
      .toBeGreaterThan(0);
    const pausedAt = (await opfsFileSize(page, `${BASEMAP_FILE}.part`))!;

    await action(page).click(); // Cancel
    await expect(action(page)).toHaveText('Resume');

    // Force-quit and relaunch: a reload, not a resumed session. Route handlers on `page`
    // survive a reload in Playwright, so the last-chunk hold is still armed here — the
    // flag below lets it through once the resumed download actually reaches it.
    await page.reload();
    await page.locator('#map').waitFor();
    await clearConditions(page);
    expect(await opfsFileSize(page, `${BASEMAP_FILE}.part`)).toBe(pausedAt);

    await openRegionsSheet(page);
    // The row starts however the catalogue was last searched before the reload; refocus.
    await focusTestRegionRow(page);
    await expect(action(page)).toHaveText('Resume');

    sawRequestAfterReload = true;
    await action(page).click(); // Resume, post-relaunch
    await expect(action(page)).toHaveText('Delete', { timeout: REGION_COMPLETE_MS });

    // The same proof as the in-session case, across the reload boundary: the first byte
    // requested after relaunching was not byte zero.
    expect(firstRangeAfterReload).not.toBeNull();
    expect(firstRangeAfterReload!).toBeGreaterThanOrEqual(pausedAt);
    expect(await opfsFileSize(page, BASEMAP_FILE)).toBe(BASEMAP_BYTES);
  });
});

test.describe('a poor connection', () => {
  test.beforeEach(async ({ context, page }) => {
    await simulateInstalledPwa(context);
    await gotoApp(page);
    await clearOpfs(page);
    await clearConditions(page);
  });

  test('recovers a stalled request through its own timeout, without user action', async ({
    page,
  }) => {
    // The failure mode the CHUNK_TIMEOUT_MS comment in downloader.ts describes as
    // observed in the field: a request that neither resolves nor rejects, which a mocked
    // fetch in a unit test cannot reproduce because there is no real timer racing a real
    // pending promise. Left genuinely unresolved here, once, so the app's own 20 s timeout
    // is what has to notice and retry — nothing in this test drives that itself.
    let firstAttemptSeen = false;
    await page.route(BASEMAP_URL, async (route) => {
      const { start } = rangeOf(route);
      if (start === 0 && !firstAttemptSeen) {
        firstAttemptSeen = true;
        return; // never resolves — the app's CHUNK_TIMEOUT_MS has to catch this
      }
      await route.fallback();
    });

    await openRegionsSheet(page);
    await startTestRegionDownload(page);

    // No failure toast while this plays out — a timeout-and-retry is not, from the
    // user's side, an error at all.
    await expect(page.locator('.toast.error')).toHaveCount(0);
    // The app's own retry has to actually fire, and this test doesn't shortcut it: the
    // budget covers the injected 20 s stall on top of a full 23.7 MB download.
    await expect(action(page)).toHaveText('Delete', { timeout: REGION_COMPLETE_MS });

    expect(await opfsFileSize(page, BASEMAP_FILE)).toBe(BASEMAP_BYTES);
  });

  test('finishes a download despite every chunk dropping once', async ({ page }) => {
    // The other kind of bad connection: not a hang, a request that just fails outright —
    // what `route.abort()` produces is exactly what a real dropped connection produces,
    // `fetch()` rejecting rather than hanging. Every chunk across both artifacts is made
    // to fail its first attempt, forcing the app's retry-with-backoff to actually run, in
    // a real browser, for every single chunk — not the one chunk downloader.test.ts mocks.
    const seen = new Set<string>();
    let failuresInjected = 0;

    const flaky = async (route: Route): Promise<void> => {
      const key = route.request().headers().range ?? route.request().url();
      if (!seen.has(key)) {
        seen.add(key);
        failuresInjected += 1;
        await route.abort('failed');
        return;
      }
      await route.fallback();
    };
    await page.route(BASEMAP_URL, flaky);
    await page.route(TERRAIN_URL, flaky);

    await openRegionsSheet(page);
    await startTestRegionDownload(page);

    await expect(action(page)).toHaveText('Delete', { timeout: REGION_COMPLETE_MS });
    await expect(page.locator('.toast.error')).toHaveCount(0);

    // Every chunk actually failed once and still recovered — not a vacuously-passing test
    // where the route handler never ran.
    expect(failuresInjected).toBeGreaterThan(0);
    expect(await opfsFileSize(page, BASEMAP_FILE)).toBe(BASEMAP_BYTES);
  });

  test('fails cleanly when the connection drops entirely, and resumes once it returns', async ({
    context,
    page,
  }) => {
    // Not flaky, gone: MAX_CHUNK_ATTEMPTS worth of retries exhausted with nothing coming
    // back at all. This is the one failure real users hit hiking out of signal mid
    // download, and the contract is specific — a clear error, not a silent stall or a
    // lost download, and progress kept so Resume actually means something once back in
    // range.
    //
    // The window to pull the plug in is made, not waited for. Timing it against one
    // artifact's `.part` file used to work when the region had three artifacts and the
    // basemap was slow enough to still be in flight; with six artifacts and 12 chunks in
    // parallel the basemap often finished first, its `.part` was renamed away, and the
    // test measured a file that no longer existed (a null size) while the download
    // carried on into the next artifact.
    //
    // So: let the first couple of chunks through, hold every chunk after them at the gate
    // below, and open it only once the context is offline — at which point the request
    // fails, exactly as a connection dropping mid-transfer does. (`fallback()` hands it to
    // the local copy in e2e/local-region.ts, which fails requests while offline.)
    //
    // The app's own offline setup finishes first. Pulled mid-precache, the plug fails the
    // service worker's install too, and the app then rightly refuses Resume ("isn't set up
    // to open without signal yet") — a different failure from the one under test, and one
    // this test hit about one run in three, depending on how fast the shell precached.
    await page.evaluate(() => navigator.serviceWorker.ready);

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let allowance = 2;
    await page.route(REGION_FILES_URL, async (route) => {
      if (allowance > 0) {
        allowance -= 1;
        await route.fallback();
        return;
      }
      await gate;
      await route.fallback();
    });

    await openRegionsSheet(page);
    await startTestRegionDownload(page);

    // Some real progress first, so there is something worth resuming — bytes on disk,
    // not just the `.part` file the writer creates when it opens. Counted across all of
    // OPFS, because which artifact those bytes belong to is not this test's business.
    await expect
      .poll(() => opfsTotalBytes(page), { timeout: FIRST_BYTES_MS })
      .toBeGreaterThan(0);
    const beforeOffline = await opfsTotalBytes(page);
    // Still mid-download, which is the whole point of the interruption.
    await expect(action(page)).toHaveText('Cancel');

    await context.setOffline(true);
    openGate();

    await expect(
      page.locator('.toast.error', { hasText: /Download failed/ }),
    ).toBeVisible({ timeout: 30_000 });

    // The bytes already on disk before the connection dropped must survive the failure —
    // a failed download is not a deleted one.
    expect(await opfsTotalBytes(page)).toBeGreaterThanOrEqual(beforeOffline);

    // The failure's own refresh can't reach the catalogue either. It used to leave the
    // sheet blank — search hidden, nothing said. It now works from the copy saved on the
    // phone and says so, so the interrupted region is still there to resume.
    await expect(page.locator('.regions-notice')).toContainText('copy saved on this phone');
    await focusTestRegionRow(page);
    await expect(action(page)).toHaveText('Resume');

    // Back in signal: close and reopen the sheet, the way someone actually would, rather
    // than reload — the point is that the *same session*
    // recovers once the catalogue is reachable again.
    //
    // Not `openChip` for the close step: it waits for the sheet to reach an *open*
    // detent, which a click that closes an already-open view can never satisfy — that
    // combination hung this test for its full timeout the first time round.
    await context.setOffline(false);
    await page.locator('#chips .chip', { hasText: 'Maps' }).click();
    await page.locator('#sheet.at-peek').waitFor();
    await openRegionsSheet(page);
    await focusTestRegionRow(page);
    await expect(action(page)).toHaveText('Resume');

    await action(page).click(); // Resume
    await expect(action(page)).toHaveText('Delete', { timeout: REGION_COMPLETE_MS });

    expect(await opfsFileSize(page, BASEMAP_FILE)).toBe(BASEMAP_BYTES);
  });
});
