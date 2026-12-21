import { defineConfig, devices } from '@playwright/test';

// End-to-end tests run against the *production build*, not the dev server: the things
// worth testing here — service-worker precaching, offline cold starts, the /ratmap/ base
// path — only exist in a real build. `vite preview` serves exactly what deploys.
const PORT = 5210;
const BASE_PATH = '/ratmap/';

export default defineConfig({
  testDir: './e2e',
  // Fetches the test region once, checked against the live manifest's sha256s. Tests are
  // served from that copy rather than the bucket: see e2e/local-region.ts.
  globalSetup: './e2e/global-setup.ts',
  // Region downloads are tens of MB over the network; the default 30 s is not enough.
  // Comfortably above the downloader's own limit in e2e/helpers.ts, so a slow bucket
  // surfaces as that helper's explanatory error rather than as a bare test timeout.
  timeout: 300_000,
  expect: { timeout: 15_000 },
  // Spec files run in parallel. Tests can't see each other's downloads: every test gets a
  // fresh browser context, and contexts don't share OPFS, storage or service workers.
  // Checked 2026-12-20 with two contexts in one browser: a file written to OPFS in one was
  // not there in the other. Workers are separate browsers anyway.
  //
  // Measured on 8 cores (2026-12-20, region served locally): serial 5.6 min; 3 workers
  // 3.6; 4 workers 3.3 and 4.3; fully parallel at 4 workers 3.6, at 6 workers 3.8. Past
  // about half the cores, the browsers compete for CPU (the map renders in software
  // WebGL) and every test slows down. So '50%', and tests within a file stay on one
  // worker, in order, because splitting them gained nothing.
  fullyParallel: false,
  workers: '50%',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${PORT}${BASE_PATH}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}${BASE_PATH}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
