import { test as base } from '@playwright/test';
import { serveRegionLocally, useRealBucket } from './local-region';

export { expect } from '@playwright/test';
export type { Page, Route, BrowserContext } from '@playwright/test';

/**
 * `test` for every spec here: Playwright's own, with the test region served from the
 * local cache (see e2e/local-region.ts).
 *
 * `test.use({ localRegion: false })` sends a describe block's downloads to the real bucket.
 */
export const test = base.extend<{ localRegion: boolean }>({
  localRegion: [true, { option: true }],

  context: async ({ context, localRegion }, use) => {
    if (localRegion && !useRealBucket()) {
      // Tracks setOffline so the local route can fail requests the way a dead connection
      // does. A fulfilled response would otherwise get through with the network off.
      let offline = false;
      const setOffline = context.setOffline.bind(context);
      context.setOffline = async (value: boolean) => {
        offline = value;
        await setOffline(value);
      };
      await serveRegionLocally(context, () => offline);
    }
    await use(context);
  },
});
