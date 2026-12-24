import type { Locator } from '@playwright/test';
import { expect, test, type Page } from './test';
import {
  clearConditions,
  clearSavedData,
  gotoApp,
  jumpTo,
  openChip,
  openMore,
  saveRouteAs,
  sheetHeight,
  startNewRoute,
  styleLayers,
} from './helpers';

// The sheet is the app's one non-map surface, so every destination is reached through it
// and every one of them has to give the map back. This file covers that contract, the
// theme it is drawn in, and the notice that explains a stretched map — the parts of the
// UI that need no network and no downloaded region.

/** Ben Nevis, at a zoom well past the world catalog's z5 ceiling. */
const BEN_NEVIS: [number, number] = [-5.0037, 56.7969];

test.describe('the sheet', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
    await clearConditions(page);
  });

  test('rests at peek with the controls that must always be in reach', async ({ page }) => {
    await expect(page.locator('#sheet')).toHaveClass(/at-peek/);
    await expect(page.locator('#search-input')).toBeVisible();
    await expect(page.locator('#chips .chip')).toHaveText(['Routes', 'Maps', 'Places', 'Layers', 'More']);
  });

  test('fits every destination on a phone, without scrolling, planning included', async ({ page }) => {
    // Seven controls used to share this row; on an iPhone it scrolled, Layers cut off at
    // the edge and Print out of sight, with nothing to say they were there.
    await page.setViewportSize({ width: 375, height: 812 });
    const overflow = () =>
      page.locator('#chips').evaluate((row) => row.scrollWidth - row.clientWidth);
    expect(await overflow()).toBeLessThanOrEqual(0);

    await startNewRoute(page);
    await expect(page.locator('#chips .chip')).toHaveText(['Planning', 'Maps', 'Places', 'Layers', 'More']);
    expect(await overflow()).toBeLessThanOrEqual(0);
  });

  test('opens where it was closed', async ({ page }) => {
    await jumpTo(page, BEN_NEVIS, 13.5);
    // Saved when the map comes to rest; jumpTo has, by the time it returns.
    await page.reload();
    await page.locator('#map').waitFor();

    const view = await page.evaluate(() => {
      const map = (window as unknown as { __ratmapMap: { getCenter(): { lng: number; lat: number }; getZoom(): number } }).__ratmapMap;
      return { ...map.getCenter(), zoom: map.getZoom() };
    });
    expect(view.lng).toBeCloseTo(BEN_NEVIS[0], 4);
    expect(view.lat).toBeCloseTo(BEN_NEVIS[1], 4);
    expect(view.zoom).toBeCloseTo(13.5, 1);
  });

  test('keeps the search box and chips in place when Maps opens', async ({ page }) => {
    // Maps used to hide the main search box for its own, which moved the chip row up
    // and back down under the thumb every time it opened and closed.
    const chipsOffset = () =>
      page.evaluate(() => {
        const sheet = document.querySelector('#sheet')!.getBoundingClientRect();
        return document.querySelector('#chips')!.getBoundingClientRect().top - sheet.top;
      });
    const before = await chipsOffset();

    await openChip(page, 'Maps');
    await expect(page.locator('#search-input')).toBeVisible();
    await expect(page.locator('#search-input')).toHaveAttribute('placeholder', 'Search regions');
    expect(await chipsOffset()).toBeCloseTo(before, 0);
    await expect(page.locator('input[type="search"]')).toHaveCount(1);
  });

  test('opens a destination from its chip, and closes it from the same chip', async ({ page }) => {
    const routes = page.locator('#chips .chip', { hasText: 'Routes' });
    await expect(routes).toHaveAttribute('aria-expanded', 'false');

    await openChip(page, 'Routes');

    // A disclosure, not a tab: the chip reports that its own view is open.
    await expect(routes).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#sheet-body')).toHaveAttribute('aria-label', 'Routes');

    // Tapping the open one puts the map back, so every chip is its own way out — there
    // are no per-panel close buttons left.
    await routes.click();
    await expect(page.locator('#sheet')).toHaveClass(/at-peek/);
    await expect(routes).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#sheet-body')).toBeEmpty();
  });

  test('puts the map back on Escape', async ({ page }) => {
    await openChip(page, 'Maps');
    await expect(page.locator('#sheet-body')).toHaveAttribute('aria-label', 'Offline maps');

    // The one thing every dismissible surface owes a keyboard user, and with no close
    // buttons anywhere it is the only key that closes anything.
    await page.keyboard.press('Escape');
    await expect(page.locator('#sheet')).toHaveClass(/at-peek/);
    await expect(page.locator('#sheet-body')).toBeEmpty();
  });

  test('swaps one destination for another without stacking them', async ({ page }) => {
    await openChip(page, 'Routes');
    await openChip(page, 'Places');

    await expect(page.locator('#sheet-body')).toHaveAttribute('aria-label', 'Saved places');
    await expect(page.locator('#chips .chip', { hasText: 'Places' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(page.locator('#chips .chip', { hasText: 'Routes' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    // One view at a time: the previous one's contents are gone, not merely hidden.
    await expect(page.locator('.routes-toolbar')).toHaveCount(0);
  });

  test('turns the debug overlay on from settings, and remembers it', async ({ page }) => {
    await openMore(page);
    await page.locator('#debug-overlay-toggle').waitFor();
    await expect(page.locator('.debug-overlay')).toHaveCount(0);

    await page.locator('#debug-overlay-toggle').check();
    await expect(page.locator('.debug-overlay')).toBeVisible();

    // It holds a ResizeObserver and a repeating timer, so it is created and destroyed
    // with the setting rather than left running and hidden.
    await page.locator('#debug-overlay-toggle').uncheck();
    await expect(page.locator('.debug-overlay')).toHaveCount(0);
  });
});

// The bottom sheet's geometry — detents, and the --sheet-visible height everything above
// it is lifted by — only exists on a touch screen. The project's Desktop Chrome window is
// wide enough, with a fine pointer, to get the docked panel instead
// (plans/desktop-ux-review.md), so these run as a phone. Behaviour that is the same in
// both layouts (chips, Escape, one view at a time) stays in 'the sheet' above, on desktop.
test.describe('the touch sheet', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
    await clearConditions(page);
  });

  test('is the bottom sheet, not the docked panel', async ({ page }) => {
    // Guards the test setup as much as the app: if this emulation ever stops reading as
    // a touch screen, everything below would be testing the docked panel by mistake.
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await expect(page.locator('.sheet-grip')).toBeVisible();
  });

  test('takes room even at rest, so nothing above it ends up underneath', async ({ page }) => {
    await expect(page.locator('#sheet')).toHaveClass(/at-peek/);
    // Everything positioned above the sheet reads this number — the map attribution,
    // which is legally required and must never end up underneath.
    expect(await sheetHeight(page)).toBeGreaterThan(0);
  });

  test('grows when a destination opens, and gives the room back when it closes', async ({
    page,
  }) => {
    const resting = await sheetHeight(page);
    await openChip(page, 'Routes');
    expect(await sheetHeight(page)).toBeGreaterThan(resting);

    await page.locator('#chips .chip', { hasText: 'Routes' }).click();
    await expect(page.locator('#sheet')).toHaveClass(/at-peek/);
    await expect.poll(() => sheetHeight(page)).toBe(resting);
  });
});

// Every button in the sheet's body was dead on an iPhone (2026-12-24). iOS drops the click
// of a tap when the page changes between the finger lifting and the click, or when any move
// of that finger was cancelled; the sheet did both. Chromium forgives the first and shows a
// click regardless, so a test that only looked for the click would have passed throughout.
// These check what iOS needs from the app as well: nothing changed, nothing cancelled.
test.describe('taps in the touch sheet', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
    await clearSavedData(page);
    await clearConditions(page);
  });

  /** Tap `target` with a finger that rolls `roll` px down, and report what iOS would see. */
  async function fingerTap(page: Page, target: Locator, roll: number) {
    await target.scrollIntoViewIfNeeded();
    // The sheet eases open; a tap aimed at where a button was would miss it.
    await target.click({ trial: true });
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __tap: string[] }).__tap = seen;
      const changes = new MutationObserver(() => seen.push('changed'));
      window.addEventListener(
        'touchstart',
        () => {
          // The chips by name: on a phone they are in the tab bar, outside the sheet.
          for (const part of ['#sheet', '#chips']) {
            changes.observe(document.querySelector(part)!, { childList: true, subtree: true });
          }
        },
        { once: true, capture: true },
      );
      window.addEventListener(
        'click',
        () => {
          changes.disconnect();
          seen.push('click');
        },
        { once: true, capture: true },
      );
    });

    const box = (await target.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    // Handed to the page directly: Chromium keeps a move this small to itself, where iOS
    // reports every pixel.
    for (let moved = 1; moved <= roll; moved++) {
      await target.evaluate(
        (el, at) => {
          const touch = new Touch({ identifier: 0, target: el, clientX: at.x, clientY: at.y });
          const move = new TouchEvent('touchmove', { touches: [touch], bubbles: true, cancelable: true });
          if (!el.dispatchEvent(move)) (window as unknown as { __tap: string[] }).__tap.push('cancelled');
        },
        { x, y: y + moved },
      );
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    const seen = () => page.evaluate(() => (window as unknown as { __tap: string[] }).__tap);
    await expect.poll(seen).toContain('click');
    return seen();
  }

  for (const [how, roll] of [
    ['a still finger', 0],
    ['a finger that rolls a little', 3],
  ] as const) {
    test(`New route opens the planner, with ${how}`, async ({ page }) => {
      await openChip(page, 'Routes');
      const button = page.getByRole('button', { name: 'New route', exact: true });
      expect(await fingerTap(page, button, roll)).toEqual(['click']);
      await expect(page.locator('#chips .chip', { hasText: 'Planning' })).toBeVisible();
    });

    test(`Import GPX asks for a file, and the saved route opens, with ${how}`, async ({ page }) => {
      await openChip(page, 'Routes');
      const asked = page.waitForEvent('filechooser');
      expect(await fingerTap(page, page.locator('.route-import'), roll)).toEqual(['click']);
      await (await asked).setFiles({
        name: 'tapped.gpx',
        mimeType: 'application/gpx+xml',
        buffer: Buffer.from(
          `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Tapped</name><trkseg>
            <trkpt lat="42.5425" lon="1.7333"></trkpt><trkpt lat="42.575" lon="1.7"></trkpt>
          </trkseg></trk></gpx>`,
        ),
      });
      await expect(page.locator('.toast', { hasText: 'Opened “Tapped”' })).toBeVisible();

      await saveRouteAs(page, 'Tapped');
      await page.getByRole('button', { name: 'All routes' }).click();
      expect(await fingerTap(page, page.locator('.route-open', { hasText: 'Tapped' }), roll)).toEqual([
        'click',
      ]);
      await expect(page.locator('.routes-list')).toHaveCount(0);
    });
  }
});

test.describe('the docked panel', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
    await clearConditions(page);
  });

  test('docks down the left edge on a mouse-width window, and lifts nothing', async ({
    page,
  }) => {
    const panel = await page.locator('#sheet').boundingBox();
    const viewport = page.viewportSize()!;
    expect(panel).not.toBeNull();
    // Full height, on the left, a fixed width — not a bottom sheet stretched to 1280 px.
    expect(panel!.x).toBe(0);
    expect(panel!.height).toBeGreaterThanOrEqual(viewport.height - 1);
    expect(panel!.width).toBeLessThan(viewport.width / 2);
    await expect(page.locator('.sheet-grip')).toBeHidden();

    // Nothing sits at the bottom any more, so nothing is lifted clear of it...
    expect(await sheetHeight(page)).toBe(0);
    // ...and opening a destination doesn't change that: it fills the panel, not the map.
    await openChip(page, 'Routes');
    expect(await sheetHeight(page)).toBe(0);

    // The attribution (ODbL, legally required) is on the map, clear of the panel. MapLibre
    // keeps the control hidden until a source has supplied attribution text, so wait for it:
    // measured straight away, it sometimes has no box yet.
    const attributionControl = page.locator('.maplibregl-ctrl-attrib');
    await expect(attributionControl).toBeVisible();
    const attribution = await attributionControl.boundingBox();
    expect(attribution).not.toBeNull();
    expect(attribution!.x).toBeGreaterThanOrEqual(panel!.x + panel!.width);
    expect(attribution!.y + attribution!.height).toBeLessThanOrEqual(viewport.height);
  });
});

test.describe('theme', () => {
  // The app follows the device now, so these need a known device. Dark, because that is
  // the theme the rest of the suite's screenshots and flavour assertions assume.
  test.use({ colorScheme: 'dark' });

  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
    await clearConditions(page);
  });

  test('follows the device until someone chooses, remembers it, and can hand it back', async ({
    page,
  }) => {
    const root = page.locator('html');
    // Each radio is laid invisibly over its segment, so it is the radio that takes the tap.
    const option = (name: string) => page.getByRole('radio', { name });

    // The project runs with the device in dark mode (see the emulation below), and with
    // nothing stored the app takes it. The peek row has no theme control at all.
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('#theme-btn')).toHaveCount(0);

    // Following: the device flipping to light takes the app with it.
    await openMore(page);
    await expect(option('Device')).toBeChecked();
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(root).toHaveAttribute('data-theme', 'light');

    // A manual choice wins over the device.
    await option('Dark').check();
    await expect(root).toHaveAttribute('data-theme', 'dark');

    // Stored, not re-derived on every launch — the device still says light.
    await page.reload();
    await page.locator('#map').waitFor();
    await expect(root).toHaveAttribute('data-theme', 'dark');

    // And handed back: Device follows the device again.
    await openMore(page);
    await option('Device').check();
    await expect(root).toHaveAttribute('data-theme', 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(root).toHaveAttribute('data-theme', 'dark');
  });

  test('keeps the app’s own layers across a theme change', async ({ page }) => {
    // Protomaps ships flavours as whole layer sets, so switching means replacing the
    // style — which drops every source and layer the app added on top of it. Losing the
    // summits (or a half-planned route) because someone turned the map dark would be its
    // own bug.
    await expect.poll(async () => (await styleLayers(page)).map((l) => l.id)).toContain(
      'peaks-symbol',
    );

    // Switch away from the default and back, so the style really is replaced twice.
    await openMore(page);
    await page.getByRole('radio', { name: 'Light' }).check();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByRole('radio', { name: 'Dark' }).check();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await expect
      .poll(async () => (await styleLayers(page)).map((l) => l.id), { timeout: 30_000 })
      .toEqual(expect.arrayContaining(['peaks-symbol', 'route-line']));
  });
});

test.describe('detail limit', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
    await clearConditions(page);
  });

  test('stays quiet while the map is showing data it actually has', async ({ page }) => {
    // The world catalog holds z0-5, so nothing is being stretched at the opening view.
    await expect(page.locator('#detail-notice')).toBeHidden();
  });

  test('says the map is stretched here, and names the download that fixes it', async ({
    page,
  }) => {
    await jumpTo(page, BEN_NEVIS, 12);

    const notice = page.locator('#detail-notice');
    await expect(notice).toBeVisible();
    // Naming the region turns a complaint into an instruction: the notice reports that
    // the map is enlarged, and a specific download is the thing that fixes it. "Scotland"
    // since the catalogue's Great Britain entry was later split into England/Scotland/
    // Wales (infra/regions.json) — check the live catalogue if this drifts again rather
    // than re-guessing which UK region currently covers Ben Nevis.
    await expect(notice).toHaveText(/Limited detail/);
    await expect(notice).toHaveText(/Scotland/);

    // The offered region gets an outline, so "get Scotland" has a visible extent rather
    // than naming a place without showing how much of the screen it covers.
    await expect
      .poll(async () => (await styleLayers(page)).map((l) => l.id))
      .toEqual(expect.arrayContaining(['region-footprints-fill', 'region-footprints-line']));

    await notice.click();
    await expect(page.locator('#sheet-body')).toHaveAttribute('aria-label', 'Offline maps');
  });

  test('goes quiet again on zooming back out', async ({ page }) => {
    await jumpTo(page, BEN_NEVIS, 12);
    await expect(page.locator('#detail-notice')).toBeVisible();

    await jumpTo(page, BEN_NEVIS, 5);
    await expect(page.locator('#detail-notice')).toBeHidden();
  });
});
