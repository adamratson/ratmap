import { expect, test } from '@playwright/test';
import type { Map as MLMap } from 'maplibre-gl';
import {
  clearConditions,
  clearSavedData,
  clickPeak,
  emptyMapPoint,
  gotoApp,
  pxFromVisibleCentre,
  openChip,
  showArea,
} from './helpers';

// Summits and the places saved from them. The peaks overlay is our own archive rather than
// the basemap's POIs (C6 — Protomaps v4 dropped `ele`), and a saved place is a
// self-contained record (C18): name, coordinates and height, never a bare OSM node id.

const BEN_NEVIS_AREA: [number, number, number, number] = [-5.1, 56.78, -4.98, 56.82];

test.describe('summits and saved places', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
    await clearSavedData(page);
    await clearConditions(page);
    await showArea(page, BEN_NEVIS_AREA);
  });

  test('opens a summit and reports the summit’s own position', async ({ page }) => {
    const peak = await clickPeak(page);

    await expect(page.locator('#sheet-body h2')).toHaveText(peak.name);
    await expect(page.locator('#sheet-body')).toHaveAttribute('aria-label', 'Summit details');

    // The coordinates shown are the summit's, not the tap's. The tap box is 22 px, which
    // is kilometres at low zoom — reporting the tap would put the sheet, and anything
    // saved from it, somewhere the summit is not.
    await expect(page.locator('.sheet-coords')).toHaveText(
      `${peak.lat.toFixed(5)}, ${peak.lng.toFixed(5)}`,
    );

    await expect(page.locator('.sheet-ele')).toHaveText(
      peak.ele === null ? 'Elevation unknown' : `${Math.round(peak.ele)} m`,
    );
  });

  test('tells you about right-click for coordinates, until you have used it', async ({ page }) => {
    await clickPeak(page);
    // A mouse here, so the mouse's gesture.
    await expect(page.locator('.sheet-hint')).toContainText('right-click anywhere on the map');

    // Used once: a point's coordinates, from a right-click on bare map.
    const view = await page.evaluate(() => {
      const map = (window as unknown as { __ratmapMap: MLMap }).__ratmapMap;
      return { center: map.getCenter().toArray() as [number, number], zoom: map.getZoom() };
    });
    const box = (await page.locator('#map').boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.75, box.y + 80, { button: 'right' });
    await expect(page.locator('#sheet-body')).toHaveAttribute('aria-label', 'Coordinates');

    // Picking a point centres the map on it, which can leave no summit where clickPeak
    // looks; back to where the summits were.
    await page.evaluate((v) => {
      const map = (window as unknown as { __ratmapMap: MLMap }).__ratmapMap;
      map.stop();
      map.jumpTo(v);
    }, view);

    await clickPeak(page);
    await expect(page.locator('#sheet-body h2')).toBeVisible();
    await expect(page.locator('.sheet-hint')).toHaveCount(0);
  });

  test('closes the summit sheet when the next tap misses', async ({ page }) => {
    await clickPeak(page);
    await expect(page.locator('#sheet-body h2')).toBeVisible();

    // A detail card, not a destination: it must not keep half the map it was opened on.
    const miss = await emptyMapPoint(page);
    await page.mouse.click(miss.x, miss.y);
    await expect(page.locator('#sheet-body h2')).toHaveCount(0);
    await expect(page.locator('#sheet')).toHaveClass(/at-peek/);
  });

  test('saves a summit, and keeps it across a relaunch', async ({ page }) => {
    const peak = await clickPeak(page);

    await page.locator('.sheet-save').click();
    // Named as it is saved; the summit's own name is offered, and kept here.
    await page.locator('.place-name-save').click();
    await expect(page.locator('.toast.ok', { hasText: `Saved “${peak.name}”` })).toBeVisible();

    await openChip(page, 'Places');
    await expect(page.locator('.place-goto')).toContainText(peak.name);
    if (peak.ele !== null) {
      await expect(page.locator('.place-goto')).toContainText(`${Math.round(peak.ele)} m`);
    }

    // C18/C10 in the same spirit: the record stands on its own, so it survives a cold
    // start with nothing in memory.
    await page.reload();
    await page.locator('#map').waitFor();
    await clearConditions(page);

    await openChip(page, 'Places');
    await expect(page.locator('.place-goto')).toContainText(peak.name);
  });

  test('opens a saved place from the list, with a pin on it', async ({ page }) => {
    const peak = await clickPeak(page);
    await page.locator('.sheet-save').click();
    // Named as it is saved; the summit's own name is offered, and kept here.
    await page.locator('.place-name-save').click();
    await expect(page.locator('.toast.ok', { hasText: `Saved “${peak.name}”` })).toBeVisible();

    // Somewhere else entirely, so arriving is unambiguous.
    await showArea(page, [-3.2, 55.9, -3.1, 56.0]);

    await openChip(page, 'Places');
    await page.locator('.place-goto').first().click();

    // Its card, as a point picked on the map opens one, under the name it was saved as.
    await expect(page.locator('#sheet-body h2')).toHaveText(peak.name);
    await expect(page.locator('#sheet-body h2 .place-title')).toHaveText(peak.name);
    await expect(page.locator('.point-marker')).toBeVisible();

    // In the middle of the map the sheet leaves showing, not under the sheet.
    await expect.poll(() => pxFromVisibleCentre(page, peak)).toBeLessThan(2);
  });

  test('names a place as it is saved, and renames it by tapping its name', async ({ page }) => {
    await clickPeak(page);
    await page.locator('.sheet-save').click();
    await page.locator('.place-name-input').fill('Lunch stop');
    await page.locator('.place-name-input').press('Enter');
    await expect(page.locator('.toast.ok', { hasText: 'Saved “Lunch stop”' })).toBeVisible();

    await openChip(page, 'Places');
    await page.locator('.place-goto', { hasText: 'Lunch stop' }).click();
    await page.locator('#sheet-body h2 .place-title').click();
    await page.locator('.place-title-input').fill('Second breakfast');
    await page.locator('.place-title-input').press('Enter');
    await expect(page.locator('#sheet-body h2')).toHaveText('Second breakfast');
    await expect(page.locator('.toast.ok', { hasText: 'Renamed to “Second breakfast”' })).toBeVisible();

    await openChip(page, 'Places');
    await expect(page.locator('.place-goto')).toHaveCount(1);
    await expect(page.locator('.place-goto')).toContainText('Second breakfast');
  });

  test('deletes a place immediately, and takes it back on Undo', async ({ page }) => {
    const peak = await clickPeak(page);
    await page.locator('.sheet-save').click();
    // Named as it is saved; the summit's own name is offered, and kept here.
    await page.locator('.place-name-save').click();
    await expect(page.locator('.toast.ok', { hasText: `Saved “${peak.name}”` })).toBeVisible();

    await openChip(page, 'Places');
    await page.locator('.place-delete').first().click();

    // Deleted straight away rather than behind a confirmation dialog — the way back is the
    // undo, and it has to restore the same record rather than a copy of it.
    await expect(page.locator('.places-empty')).toBeVisible();
    const undo = page.locator('.toast .toast-action', { hasText: 'Undo' });
    await expect(undo).toBeVisible();

    await undo.click();
    await expect(page.locator('.place-goto')).toContainText(peak.name);
    await expect(page.locator('.place-goto')).toHaveCount(1);
  });

  test('says the list is empty rather than showing nothing at all', async ({ page }) => {
    await openChip(page, 'Places');
    await expect(page.locator('.places-empty')).toContainText(/Save place/);
  });
});
