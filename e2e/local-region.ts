import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Route } from '@playwright/test';

/**
 * A local copy of the test region, served to the browser in place of the bucket.
 *
 * Why: about twenty tests download the whole region, ~28 MB each time, and from here the
 * bucket delivers 1–2 MB/s. Measured 2026-12-20: those downloads were ~466 s of a 586 s
 * suite. The wire was the slow part, not the app.
 *
 * What stays real: the manifest is still fetched live, so the catalogue, the region's
 * artifact list and its sha256s are the ones that deploy. The cache is checked against
 * those sha256s on every run and refetched where they differ, so a rebuilt region can't be
 * tested from stale bytes. The browser still sends real Range requests and the app still
 * streams them into OPFS. Only the server answering them is local.
 *
 * What it can no longer catch: a problem in the bucket itself, such as range support,
 * CORS or ETags. One test keeps the real bucket for that (`localRegion: false` in
 * offline-regions.spec.ts). Set E2E_REAL_BUCKET=1 to run every test against the bucket.
 */

/** Same default as src/app/config.ts, and the same override the build reads. */
export const TILES_BASE_URL =
  process.env.VITE_TILES_BASE_URL ?? 'https://ratmap-tiles.uk-lon-1.katapultobjects.com';

/** The manifest id of TEST_REGION in helpers.ts. */
const REGION_ID = 'andorra';

const CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '.cache', REGION_ID);
const INDEX_FILE = path.join(CACHE_DIR, 'index.json');

export const useRealBucket = (): boolean => process.env.E2E_REAL_BUCKET === '1';

interface CachedArtifact {
  /** URL path on the bucket, e.g. `/regions/andorra/andorra-basemap.pmtiles`. */
  urlPath: string;
  file: string;
  bytes: number;
  /** What the bucket sends as ETag. Content md5 there, so the same value here. */
  etag: string;
}

interface ManifestArtifact {
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const md5 = (data: Buffer): string => createHash('md5').update(data).digest('hex');

/**
 * Global setup: bring the cache in line with the live manifest.
 *
 * It fails rather than falling back to the bucket. A test run quietly back on the wire
 * would only look like a slow day.
 */
export async function ensureRegionCache(): Promise<void> {
  if (useRealBucket()) return;

  const response = await fetch(`${TILES_BASE_URL}/regions/manifest.json`);
  if (!response.ok) throw new Error(`Region manifest: HTTP ${response.status}`);
  const manifest = (await response.json()) as {
    regions: Array<{ id: string; artifacts: ManifestArtifact[] }>;
  };
  const region = manifest.regions.find((r) => r.id === REGION_ID);
  if (!region) throw new Error(`The live manifest has no "${REGION_ID}" region`);

  await mkdir(CACHE_DIR, { recursive: true });
  const index: CachedArtifact[] = [];

  for (const artifact of region.artifacts) {
    const file = path.join(CACHE_DIR, artifact.filename);
    let data = existsSync(file) ? await readFile(file) : null;

    if (!data || sha256(data) !== artifact.sha256) {
      const url = `${TILES_BASE_URL}/${artifact.path}`;
      const fetched = await fetch(url);
      if (!fetched.ok) throw new Error(`${url}: HTTP ${fetched.status}`);
      data = Buffer.from(await fetched.arrayBuffer());
      if (sha256(data) !== artifact.sha256) {
        throw new Error(`${url} does not match the manifest's sha256`);
      }
      // Written aside and renamed, so an interrupted fetch never leaves a short file
      // where the next run would find it. (It would fail the sha check anyway, but costs
      // a refetch to find out.)
      await writeFile(`${file}.tmp`, data);
      await rename(`${file}.tmp`, file);
    }

    if (data.length !== artifact.bytes) {
      throw new Error(`${artifact.filename}: ${data.length} bytes, manifest says ${artifact.bytes}`);
    }
    index.push({
      urlPath: new URL(`${TILES_BASE_URL}/${artifact.path}`).pathname,
      file: artifact.filename,
      bytes: data.length,
      etag: `"${md5(data)}"`,
    });
  }

  await writeFile(INDEX_FILE, JSON.stringify(index, null, 2));
}

let loaded: Map<string, { artifact: CachedArtifact; data: Buffer }> | null = null;

/** The cache, read once per worker process. */
function cachedArtifacts(): Map<string, { artifact: CachedArtifact; data: Buffer }> {
  if (loaded) return loaded;
  if (!existsSync(INDEX_FILE)) {
    throw new Error(`${INDEX_FILE} is missing: the e2e global setup did not run`);
  }
  const index = JSON.parse(readFileSync(INDEX_FILE, 'utf8')) as CachedArtifact[];
  loaded = new Map(
    index.map((artifact) => [
      artifact.urlPath,
      { artifact, data: readFileSync(path.join(CACHE_DIR, artifact.file)) },
    ]),
  );
  return loaded;
}

/**
 * Answer the test region's artifact requests in this context from the cache.
 *
 * It's a context route, so a spec's own `page.route` runs first and can delay, drop or
 * hold a request. To pass a request on to this local copy, the spec's handler calls
 * `route.fallback()`. `route.continue()` skips every other handler and goes to the bucket.
 *
 * `isOffline` matters because a fulfilled response never touches the network, so
 * `context.setOffline(true)` alone would not stop it. Offline, the request fails the way a
 * real dropped connection does.
 */
export async function serveRegionLocally(
  context: BrowserContext,
  isOffline: () => boolean,
): Promise<void> {
  const artifacts = cachedArtifacts();
  const origin = new URL(TILES_BASE_URL).origin;

  await context.route(
    (url) => url.origin === origin && artifacts.has(url.pathname),
    async (route: Route) => {
      if (isOffline()) {
        await route.abort('internetdisconnected');
        return;
      }
      const { artifact, data } = artifacts.get(new URL(route.request().url()).pathname)!;
      // The headers the bucket sends (checked with curl, 2026-12-20). The app depends on
      // the 206, the exposed ETag and CORS.
      const headers: Record<string, string> = {
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'etag, content-type, last-modified',
        'Content-Type': 'binary/octet-stream',
        ETag: artifact.etag,
      };

      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      if (!range) {
        await route.fulfill({ status: 200, headers, body: data });
        return;
      }
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : artifact.bytes - 1, artifact.bytes - 1);
      if (start > end) {
        await route.fulfill({
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${artifact.bytes}` },
        });
        return;
      }
      await route.fulfill({
        status: 206,
        headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${artifact.bytes}` },
        body: data.subarray(start, end + 1),
      });
    },
  );
}
