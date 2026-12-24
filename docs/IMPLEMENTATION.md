# OSM Summit Map — PWA Implementation Spec

**Audience: the implementing agent.** Read *Hard constraints* before writing any code.
Each one exists because the obvious approach fails, usually silently.

**Where this file belongs:** the app repo, at `docs/IMPLEMENTATION.md`, with `CLAUDE.md`
pointing at it. (Original copy: `plans/harmonic-booping-sprout.md`.)

**Product:** offline-first OpenStreetMap mountain map, delivered as an installable PWA for
iOS and Android. Map viewer → offline region download → hiking, running and cycling route
planner with GPX. Not turn-by-turn navigation, not background track recording (see §7).

**Why PWA over native:** MapLibre GL JS is the reference implementation and ahead of
Native; PMTiles in a browser is the format's native habitat; `queryTerrainElevation`
exists in GL JS and *not* in the React Native binding, which deletes the hardest deferred
problem outright. No App Store review, no $99/yr, no native modules. The tradeoff is no
background geolocation and no background downloads — accepted, see §7.

---

## 1. Hard constraints

| # | Constraint | Why |
|---|---|---|
| C1 | **Call `navigator.storage.persist()` at startup and verify with `persisted()`. Refuse to start a region download if it returns false** — explain why instead. | Default storage is best-effort and evictable. Persistent mode is *excluded from eviction*. Never let a user believe they have offline maps they don't — they find out with no signal, on a mountain. |
| C2 | **Installation gates persistence on both platforms — drive it in onboarding.** Detect standalone via `display-mode: standalone`. On **iOS** hand-hold Share → Add to Home Screen; on **Android** capture `beforeinstallprompt` and offer a real install button. | Both engines key `persist()` on installation: WebKit grants it "based on heuristics like whether the website is opened as a Home Screen Web App", and Chromium's heuristic counts PWA installation plus engagement. Install is not just discovery — it *gates the storage guarantee*. Only iOS lacks `beforeinstallprompt`, so only iOS needs the manual walkthrough. |
| C3 | **Every PMTiles artifact must have a globally unique filename.** | `FileSource.getKey()` returns `file.name`, and that key is how `Protocol.add()` registers the archive. Two regions each shipping `basemap.pmtiles` collide and silently serve the wrong region's tiles. Use `<region>-basemap.pmtiles`. |
| C4 | **The tile bucket must return CORS-permitted range requests: allow the `Range` request header, expose `ETag` and `Content-Range`.** | Unlike a native app, a browser enforces CORS on range requests. Without exposed `ETag`, the pmtiles library cannot do its archive-consistency check. Classic silent failure — tiles just never load. Provider-specific note: R2 needed a hand-written CORS policy (§4 Phase 1); Krystal's gateway emits this fixed and unconfigurable, so there's nothing to configure there — but re-verify with the curl check in `infra/README.md` on any future provider change, since this is a constraint on the outcome, not a one-time setup step. |
| C5 | **Store `.pmtiles` archives in OPFS, not the service-worker Cache API.** Keep the SW cache for the app shell only. | Cache API has a much smaller effective quota; OPFS gives real random-access file handles, which is what range reads need. |
| C6 | **Do not expect an elevation value on Protomaps peaks.** | Schema v4 puts peaks in `pois` as `kind=peak` with `kind`, `cuisine`, `religion`, `sport`, `iata` — no `ele`. (v2's `physical_point` had it; that layer is gone.) Use our own `peaks.pmtiles`. |
| C7 | **Bundle glyphs and sprites locally.** | They load from URLs independent of the tile archive. Left remote, the offline map renders geometry with no labels and no icons. |
| C8 | **No tile server, no Worker, no runtime compute for tiles.** | PMTiles is read by HTTP range request straight from static storage. |
| C9 | **No geocoding API.** Search is a local SQLite FTS5 index via `sql.js`/`wa-sqlite`, or an IndexedDB inverted index. | Works offline, no key or quota, queries never leave the device. |
| C10 | **Persist routes as complete coordinate arrays, never a server-side route ID.** | A saved route must render with the network permanently off. |
| C11 | **Waypoint placement must not require a successful network snap.** | If a waypoint only commits after `/trace_route`, offline editing becomes impossible. Allow unsnapped waypoints with deferred snapping. |
| C12 | **Baseline: region downloads are resumable, chunked, and hold a Screen Wake Lock while running. Enhancement: use the Background Fetch API where available.** Build the baseline first; the enhancement is strictly optional and must not be a second code path of equal weight. | iOS has no Background Fetch or Background Sync, so a multi-GB download only progresses in the foreground and *will* be interrupted — the resumable baseline is mandatory. Chromium on Android **does** support Background Fetch, letting a download survive app close with browser-provided progress and cancel UI. Detect, don't assume. |
| C13 | **Pin the Protomaps basemap build version.** Never track `latest`. | A schema bump between v2 and v4 silently removed `ele`. Treat their schema as a dependency that breaks. |
| C14 | **Never generate tiles in the browser.** | Valhalla tile builds need ~600 GB scratch, up to ~1.6 TB with elevation. Contours likewise. Build offline, ship the output. |
| C15 | **Do not hotlink Protomaps or Mapterhorn buckets in production.** | Both explicitly ask users to copy to their own storage. Extract regions into our bucket. |
| C16 | **The region manifest schema is versioned and open-ended** — a region is "a set of named artifacts". | So routing tiles are an additive artifact later, not a migration. |
| C17 | **`maplibregl.addProtocol` should be called exactly once in the app lifecycle.** | Documented library guidance; repeated registration causes subtle cache and handler issues. |
| C18 | **Persist a bagged summit as a self-contained record — name, coordinates, elevation, list id, date — never as a bare OSM node id.** Keep the id as a *join hint* for re-matching, not as the record. | Same failure as C10. OSM nodes get deleted, re-created with a new id, or moved when a survey corrects them; a peaks rebuild then silently empties someone's log of twenty years of hillwalking. Irreplaceable user data must not depend on a foreign key we do not control. |
| C19 | **Derive editorial list membership from CC0/ODbL sources (Wikidata, OSM tags) only. Never transcribe a publisher's table**, and carry per-list source and licence in the artifact. | Individual heights are facts, but a *curated selection* is exactly what UK/EU sui generis database right protects, and the Wainwrights are the selection of an in-copyright work. Attribution is already a hard requirement here for ODbL (Phase 2); a bagging list is the second place we ship someone else's data. |

---

## 2. Evidence status

### Verified directly (this session)

| Claim | How |
|---|---|
| PMTiles serves from static storage with no tile server | `curl -H "Range: bytes=0-126"` against a live public archive → HTTP **206**, `accept-ranges: bytes`, 127 bytes, magic `PMTiles`, spec v3 |
| `FileSource` does lazy range reads from a browser `File` | Read `js/src/index.ts` — `getBytes()` is `file.slice(offset, offset+length)` then `.arrayBuffer()` |
| `FileSource.getKey()` returns `file.name` → **C3** | Same file |
| `Protocol` exposes `add(p: PMTiles)` / `get(url)` to register preloaded archives | Read `js/src/adapters.ts` |
| Home Screen web apps get **browser-tier** quota: origin up to 60% of disk, overall up to 80% (non-browser apps get 15%/20%) | WebKit storage policy |
| `persist()` granted heuristically, keyed on Home Screen install; persistent mode excluded from eviction → **C1, C2** | WebKit storage policy |
| Protomaps v4 `pois` has `kind=peak`, no `ele` | Read v2 and v4 schema docs |
| Mapterhorn planet terrain ≈ 706 GB, terrarium-encoded WebP from Copernicus DEM 30 m, as PMTiles | `content-length: 705886514815` + project docs |
| GDAL reads a VRT's sources on parallel threads by default, and on abutting Copernicus tiles the threads race for the 1° seam pixels. So `fetch-dem.sh` (prominence, contours, avalanche) returned a different DEM every run until it pinned `VRT_NUM_THREADS=1` (2026-09-23). Two identical fetches differed by up to 109 m on seams, so `prom`, and any rule-derived list thresholded on it (Phase 3.5), could flip between builds of the same data | Read `frmts/vrt/vrtdataset.cpp` at v3.10.3 (`NUM_THREADS` → `VRT_NUM_THREADS` → `GDAL_NUM_THREADS`, default `ALL_CPUS`); reproduced run-to-run on Scotland and Switzerland, and single-threaded fetches came out byte-identical — see `infra/README.md` |
| A printed sheet's scale is only true if the print map is built for it (2026-11-18, `src/print/`). MapLibre lowers `pixelRatio` without a word once a canvas passes `maxCanvasSize` (default 4096², `Map._resize`), so the page raster is held to 10 px/mm. The canvas can only be read back after its frame with `canvasContextAttributes.preserveDrawingBuffer` (the v5 home of that flag). The style's detail is gated by zoom for screens, so at screen symbol sizes a 1:25 000 sheet in Scotland renders at z12.7, under the z13 where every contour starts; the print map renders half a zoom higher with smaller type (`DETAIL_BOOST`). Even so, 1:50 000 gets index contours only. The sheet is delivered as a PDF, not `window.print()`, whose behaviour in an installed iOS web app could not be confirmed | Read `src/ui/map.ts` and `geojson_source.ts` at 5.24.0; rendered 1:25 000 and 1:50 000 sheets over the Andorra region in headless Chromium and checked them with `pdfinfo`/`pdftoppm`; `e2e/print.spec.ts` measures the on-screen frame against MapLibre's own `distanceTo` |
| "Open in" links must carry a label for Apple Maps and a wrapped longitude for all three (2026-11-02). `https://maps.apple.com/?ll=…` alone only centres the map; `?ll=…&q=…` places a labelled pin. The newer `/place?coordinate=` form needs iOS 18.4, above this app's iOS 17 floor. `map.unproject`, so every click's `lngLat`, does not wrap: a tap on a repeated world copy reports a longitude past ±180 | Followed `maps.apple.com` redirects with an iPhone user agent (`?ll=` → `/frame?center=`, `?ll=&q=` → `/place?coordinate=&name=`), read Apple's unified Maps URLs reference, read `MercatorCoordinate.toLngLat` via `mercator_transform.ts`; `www.waze.com` serves an `apple-app-site-association` covering `/ul` |
| The Protomaps `roads` layer carries `access` but no `foot` or `designation`, and its z15 geometry can drop a T-junction's shared vertex (2026-11-18, Phase 4). Both broke routing in the College Valley: the valley road is `access=private` yet a public bridleway, and Red Cribs ends 0.1 m from the Pennine Way's line but 29 m from its nearest vertex | Decoded every `roads` feature in the valley's z15 tiles of `scotland-basemap.pmtiles` (keys: `kind`, `kind_detail`, `access`, `name`, `ref`, `is_bridge`, …); read ways 34571653, 723066310 and 1433102090 on openstreetmap.org; ran `OfflineRouter` over ten real legs before and after each fix |
| A phone's compass heading in the browser is **magnetic** on both engines, not true (2026-11-25). WebKit fills `webkitCompassHeading` from `CLHeading.magneticHeading` and never reads `trueHeading`; Chromium on Android backs absolute orientation with `TYPE_ROTATION_VECTOR` (or an accelerometer + magnetometer fusion), whose Y axis Android documents as pointing to magnetic north, and applies no `GeomagneticField`. `src/location/heading.ts` had assumed true north, so the location dot's cone was a declination out (about 1° in Britain today, tens of degrees in the Arctic). The cone is now turned by the WMM declination, and the compass panel shows the measured magnetic bearing with true and grid worked out from it | Read `Source/WebCore/platform/ios/WebCoreMotionManager.mm` (WebKit main); read `platform_sensor_provider_android.cc`, `PlatformSensor.java` and `platform_sensor_fusion.cc` under `services/device/generic_sensor/` (Chromium main); Android `SensorEvent` reference, `TYPE_ROTATION_VECTOR` |

### Documented upstream, not tested here

- Storage API fully supported from Safari 17 / iOS 17.
- No Background Fetch or Background Sync on iOS → **C12**.
- Background Fetch **is** supported on Chromium (Android + desktop), not in WebView →
  **C12** enhancement path.
- Chromium grants `persist()` silently via heuristic — PWA installation and engagement are
  the criteria; it is silently *denied*, never prompted → **C1, C2**.
- Firefox behaves differently again: it *prompts* the user for persistence rather than
  deciding heuristically. Treat as a third behaviour, not a Chromium clone.
- **No background geolocation on any platform**, Android included → §7.
- Screen Wake Lock supported from Safari 16.4.
- `map.setTerrain({source, exaggeration})` and hillshade layers work off a `raster-dem`
  source; custom protocols can feed DEM sources.

### Must spike before relying on (Phase 0)

1. **`raster-dem` fed by `pmtiles://` carrying WebP terrarium tiles**, rendering hillshade
   *and* `setTerrain` in **iOS Safari specifically**. Least-proven link in the chain.
   ✅ **Confirmed** (2026-08-21, real iPhone, corrected renderer): `usgs-mt-whitney-8-15-webp-512.pmtiles`
   loaded via the OPFS spike (OPFS → FileSource → Protocol.add() → `raster-dem` source,
   `encoding: 'terrarium'`) renders real, correctly-decoded relief shading. (First attempt
   the same day, before the spike drew a proper `hillshade` layer, gave a false positive —
   see git history / earlier revision of this doc for that trail. Left out here since the
   corrected result supersedes it.)
   That run covered 2D hillshade only, from the OPFS spike rather than the main map's own
   terrain source. ✅ **Closed** (2026-10-29, Adam's on-device pass): `setTerrain`/3D and
   the real terrain archives both confirmed on a physical phone.
2. **OPFS → `getFile()` → `FileSource` → `Protocol.add()`** serving a local archive, and
   how it behaves after the app is backgrounded and resumed.
   ✅ **Confirmed** (2026-08-21, real iPhone): loaded via the OPFS spike picker, backgrounded
   the app, resumed — archive stayed registered and rendered. Not yet stress-tested (long
   background duration, OS memory pressure evicting the tab, multiple archives at once).
3. **`persist()` actually granted** on a real iOS device once installed to Home Screen,
   and observed retention past 7 days of no use.
   ✅ **Confirmed**: granted on install (2026-08-21), and retention past 7 days of no use
   confirmed in Adam's on-device pass (2026-10-29).
4. Sustained OPFS write throughput for a multi-GB download on a mid-range phone.
   The first signal was weak: 471 MB/s on a small (single-digit MB) test file (2026-08-21,
   real iPhone), a burst write rather than a sustained one. ✅ **Confirmed** (2026-10-29,
   Adam's on-device pass): multi-GB downloads complete on a phone. No sustained throughput
   figure was recorded, so the 471 MB/s burst number above is still the only measurement.

**The Phase 0 OPFS spike harness (the "pick a local .pmtiles file" picker) was removed on
2026-08-23.** It existed to prove items 2 and 4 above before a real downloader existed;
Phase 3's region downloader now does the same OPFS → `FileSource` → `Protocol.add()` path
for real, at size, with resume — and is covered by the Playwright suite. Leaving debug
scaffolding in the shipping UI was just clutter. The spike results recorded above stand;
re-running them now means downloading a region.

If (1) fails, fall back to AWS Open Data terrain tiles
(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`) for online
hillshade and accept that offline terrain needs a different encoding.

---

## 3. Architecture

**Everything is a static file.** One object storage bucket (CORS per C4; custom domain
still deferred — the bucket's own raw public URL is fine for now, see §8), plus static app
hosting. **Deployed:** GitHub Pages at `<user>.github.io/ratmap`, not the Cloudflare Pages
this section originally named — decided during Phase 0, no material difference to this
architecture (still static hosting, still zero compute). **Bucket migrated from Cloudflare
R2 to Krystal Object Storage 2026-08-28** (`plans/krystal-migration.md`) — R2 has no UK
data-residency jurisdiction and Krystal is a UK company; no material difference to this
architecture either (still one bucket, still zero compute), see §8 for the decision.
Zero runtime compute through Phase 3.

**§8.2 resolved: catalog-only**, not full planet (2026-08-21). No `planet-<version>.pmtiles`.
Instead a small low-zoom world extract for "pan anywhere at low detail," plus regions built
on demand (Phase 3). Intended to cut storage from ~120 GB/~$3/month (R2 pricing) to a
rounding error — **that no longer holds**: the catalogue extended 2026-08-25 to global
coverage (§8.2) landed the live bucket at 213 GB, and Krystal's cost model is a £5/month
floor covering 250 GB + 1 TB transfer rather than R2's per-GB/no-egress-fee model, so
further catalogue growth is a real cost decision now (see §5). The zoom-cap tradeoff is
unchanged: panning outside a downloaded region shows nothing useful above the low zoom cap
until that region is extracted.

```
Krystal bucket (CORS: allow Range, expose ETag + Content-Range — fixed/unconfigurable here)
├─ world-catalog-<version>.pmtiles Protomaps basemap, low-zoom extract, pinned (C13)
├─ terrain-global.pmtiles          coarse, pmtiles extract from Mapterhorn
├─ peaks-global.pmtiles            ours: natural=peak|volcano|saddle + ele
├─ sac-global.pmtiles              ours: sac_scale ways, normalized to T1-T6
├─ paths-global.pmtiles            ours: the walkable network at z12-13 only
├─ regions/manifest.json           versioned, open-ended artifact list  (C16)
└─ regions/<id>/<id>-{basemap,terrain,contours,sac,paths}.pmtiles  unique (C3)

app (static, service worker)
├─ SW cache:  app shell only                                            (C5)
└─ OPFS:      downloaded region archives + places index                 (C5)
```

**Central module: `TileSourceRegistry`.** Owns which archive backs each style source, and
is the only place `Protocol.add()` is called. Remote archives use `FetchSource` via a
`pmtiles://https://…` URL; local archives are `new PMTiles(new FileSource(await handle.getFile()))`
registered under a unique key (C3). Basemap, terrain and contours all route through it.
Build in Phase 2; every later phase reuses it.

**Runtime servers: zero. Full stop.** This originally read "zero through Phase 3", with
Valhalla arriving in Phase 4 for route computation. That is no longer true — Phase 4 was
built without a routing engine (see below), so the serverless posture now holds across
every phase that has shipped.

---

## 4. Phases

### Phase 0 — Foundations (days, not weeks)

No Xcode, no CocoaPods, no Android SDK, no simulators. Verified present: Node v25.9.0,
npm 11.12.1.

1. Vite + TypeScript + `maplibre-gl` + `pmtiles` + `vite-plugin-pwa` (Workbox). Web app
   manifest with `display: standalone`, icons, and iOS meta tags.
2. Static hosting on Cloudflare Pages; custom domain. **HTTPS is mandatory** — service
   workers, OPFS and geolocation all require a secure context.
3. Run the four spikes in §2 **on a real iPhone, not the simulator or desktop Safari** —
   storage policy and Wake Lock behaviour differ.

**Acceptance:** an installed Home Screen web app on a physical iPhone renders a remote
`pmtiles://` basemap with hillshade, and `navigator.storage.persisted()` returns true.

### Phase 1 — Tile and data infrastructure

Separate repo or `infra/`. Scripted and re-runnable on data refresh. **Identical to the
native plan except for CORS.**

- Krystal Object Storage bucket (migrated from R2, §8), **no custom domain yet** (use the
  bucket's raw `katapultobjects.com` URL — a custom domain remains open, §8), no compute
  layer in front of it, CORS per C4 (satisfied by default on Krystal — see §1).
- **Catalog-only (§8.2, decided 2026-08-21):** `pmtiles extract` a low-zoom-capped world
  cutout from a pinned Protomaps published build — not the full ~120 GB planet. Full
  per-region detail comes from Phase 3's on-demand extracts, not this file.
- `peaks-global.pmtiles`: OSM extract → filter `natural=peak`, `natural=volcano`,
  `natural=saddle`, `mountain_pass=yes` → keep `name`, `ele`, `prominence`, `wikidata` →
  `tippecanoe`. Prefer OSM's surveyed `ele` over DEM sampling; it matches signage. Drive
  low-zoom filtering off `ele` thresholds with `wikidata` presence as a notability proxy
  (`prominence` is too sparsely tagged).
- `terrain-global.pmtiles`: coarse `pmtiles extract` from Mapterhorn, run against the
  remote archive over range requests — no 706 GB download.
- `places.sqlite`: FTS5 over `place=city|town|village|hamlet|suburb` joined with peaks.
- Fork the Protomaps style into the repo — we rewrite `glyphs`/`sprite` URLs per
  environment anyway.
- Vendor glyphs + sprites (C7). (Since 2026-09-19 the map's glyphs are the "Barlow Noto"
  stacks built by `scripts/build-map-glyphs.sh`, with Protomaps' Noto ranges as build input;
  see plans/signature-style.md step 6.)

**Acceptance:** `curl -H "Range: …"` against the custom domain returns 206 with correct
bytes, **and a cross-origin `fetch` with a `Range` header from the app origin succeeds
with `ETag` readable**. Pipeline asserts known elevations — Ben Nevis 1345, Mont Blanc
4808 — so a schema regression fails CI, not the device.

### Phase 2 — MVP

- Map screen: pan/zoom/rotate/pitch, MapLibre GL JS.
- **`TileSourceRegistry`** (§3). Structural — do not defer.
- **Storage bootstrap**: request `persist()`, surface state in UI, gate downloads (C1).
- **Install onboarding**: detect iOS + non-standalone, walk the user through Share → Add
  to Home Screen, explaining that offline maps depend on it (C2).
- Hillshade from the terrain archive; optionally `setTerrain` for 3D.
- Summits: peaks overlay with name + elevation labels, tap for detail sheet.
- Location: `watchPosition`, user dot, follow mode. Foreground only — say so in the UI.
- Search: local FTS5, prefix match ranked by distance from viewport. Place and peak names
  only, not addresses (C9).
- Saved places: IndexedDB.
- **Attribution UI — legally required.** Visible "OpenStreetMap" credit, tappable, links
  to `openstreetmap.org/copyright`, makes ODbL discoverable, **not auto-hidden without
  user action**.
- Offline app shell via service worker, so a cold start with no network still boots.

**Acceptance:** installed to Home Screen, Airplane Mode, force-quit and relaunch → app
shell boots, map renders labelled tiles, summits show names and heights, search returns
results. Same on Android Chrome.

**Status (2026-08-21): built, desktop-verified.** Every bullet above is implemented and
checked in a real browser (headless Chromium against the production build). Notes:

- **Search uses `@sqlite.org/sqlite-wasm`, not `sql.js`** as this doc suggested. sql.js
  ships FTS3 only — `USING fts5` fails at runtime with "no such module: fts5", confirmed
  against its compile options. The official build has `ENABLE_FTS5`. It is deserialized
  in-memory rather than via the OPFS VFS, because that VFS wants SharedArrayBuffer, which
  needs COOP/COEP headers, which GitHub Pages cannot set.
- **`places.sqlite` ships in `public/`** and is service-worker precached, rather than
  living in OPFS as §3 describes. That is what makes search work on a cold offline start
  *before* any region download exists. (Since 2026-09-28 each region carries its own
  index, `<id>-places-1.sqlite`, downloaded with it into OPFS, and this copy is the
  no-region-yet fallback: cities, towns and notable summits only. See
  `infra/README.md`, "Search indexes".)
- **Offline tile rendering is not durably solved yet, and cannot be until Phase 3.** In the
  offline cold-start test the basemap did render labelled tiles — but from the browser's
  ordinary HTTP cache, which is evictable and not a guarantee. Hillshade and peaks did not
  render at all. Genuine offline tiles require the OPFS region downloader (C5, C12). Treat
  the tile half of this acceptance criterion as *pending Phase 3*, not met.
- This was all checked on desktop first. The iPhone run (installed to Home Screen,
  Airplane Mode, force-quit, relaunch) and the Android Chrome equivalent were done in
  Adam's on-device pass on 2026-10-29 and passed.

### Phase 3 — Offline regions

- Build pipeline (offline, not a service): `pmtiles extract` per region → the bucket, plus a
  static versioned manifest of name, bbox, per-artifact size, build date (C16). Unique
  filenames (C3).
- Terrain per region needs **no generation** — an extract from Mapterhorn.
- Contours per region: `gdal_contour` over Mapterhorn's DEM (GLO-30 until 2026-11-18; see
  `infra/scripts/fetch-dem.sh`) → `tippecanoe`. Carry `ele`
  per line; tag index contours (every 5th) at generation time. **Fine-interval global
  contours are hundreds of GB — never build them.** Coarse 100 m global is optional.
- App: chunked resumable downloader writing into OPFS, with Wake Lock, progress, storage
  accounting, delete (C12). Re-register archives with `TileSourceRegistry` on completion.
- Show `estimate()` vs region size before starting; refuse if it won't fit.
- **The catalogue is generated, and covers the globe** (2026-08-25). `regions.json` is the
  catalogue — nothing discovers regions — so it is built by `infra/scripts/build-catalog.sh`
  from Geofabrik's `index-v1.json` rather than written by hand. Every candidate is sized
  with `pmtiles extract --dry-run` and subdivided into its children while it exceeds the
  per-artifact cap. A region with nothing left to split into — Greenland, the Siberian
  Federal District, Qikiqtaaluk — is quartered on a measured quadtree instead, keeping full
  zoom and dropping the empty cells, which is most of them in the Arctic. Cells are named
  for their centre, never numbered: C3 makes the id an OPFS key, and numbering renumbers
  every cell after an insertion. Only where even that bottoms out does a region ship at a
  lower zoom ceiling, carried per-region in the catalogue and recorded per-artifact in the
  manifest — which is what lets the app's detail notice keep telling the truth about it.
- **Contours stay opt-in** (`"contours": true`). Per square degree they cost ~300 MB of
  intermediate GeoJSON; across a global catalogue that is the planet contour build this
  spec says never to attempt, reached by iterating a loop rather than by deciding to.
- At catalogue scale the app has to stop treating the region list as a list: statuses come
  from one OPFS directory listing rather than two lookups per artifact, and the sheet opens
  on downloaded regions plus what covers the current view, with everything else behind a
  search field.

**Acceptance:** download a region, force-quit, Airplane Mode, relaunch → pan at full zoom
with hillshade and contours rendering entirely from OPFS. Kill the app mid-download and
confirm it resumes rather than restarting.

**Status (2026-08-23): built and desktop-verified, contours included.**

Verified end-to-end in headless Chromium against the production build, using a small test
region (`lochaber`, 44.1 MB — basemap z13 + terrain z11 + contours z11–14):

- Download → all three artifacts land in OPFS at exactly their manifest sizes.
- Offline cold relaunch → region renders **from OPFS at hiking zoom with no network**:
  legible contours, streams, and named climbing features on Ben Nevis's north face
  (Tower Gully, The Comb, North East Buttress) at a 200 m scale bar. The detail-limit
  notice correctly stops showing, because region data now exists at that zoom.
- Interrupt mid-download → 16.7 MB partial retained, the button becomes **Resume**, and
  resuming completes rather than restarting.
- The **C1 gate genuinely blocks**: with persistence denied the download refuses and
  explains why. Confirmed by observing the refusal — headless Chromium will not grant
  `persist()` (no site-engagement/install heuristic, and CDP `Browser.grantPermissions`
  `durableStorage` reports success but changes nothing), so the *downloader itself* was
  exercised with persistence stubbed in the harness.

**Contours** came from Copernicus GLO-30 read as COG through GDAL's `/vsicurl`, so only
the region's bbox is fetched rather than the global DEM. (Since 2026-11-18 they, the
avalanche layer and prominence read Mapterhorn's DEM instead, which carries lidar and
national models wherever they are published: median summit error 2.4 m against GLO-30's
4.7 m on the central Lakes. `infra/scripts/fetch-dem.sh` has the measurements.) 10 m interval with every 5th
(50 m) tagged as an index contour at generation time. Adding them required **no app
change** — the manifest, downloader and layer code all iterate declared artifacts, which
is exactly what C16 exists to buy.

Seven real bugs found and fixed during verification:

- Every failed tile posted its own status card, so going offline buried the map behind
  dozens of identical banners. Errors are now deduplicated with a repeat count, and an
  offline map reports once, plainly, instead of shouting per tile.
- Interrupted writes stranded Chromium writable swap files (`<name>.N.crswap`) in OPFS —
  6.4 MB leaked from a single cancelled download, silently consuming the storage this
  feature exists to manage. Now aborted rather than closed on error, plus a sweep for
  files stranded by a page teardown we don't control.
- The offline banner keyed off `navigator.onLine`, which reported `true` on a fully
  offline map, so the wrong message showed. It now keys off the fetch failure itself —
  `navigator.onLine` reports the OS link state, not whether requests succeed, so it also
  lies behind a captive portal or a dead uplink, which is this app's whole situation.
- **Downloading a region turned the rest of the map grey.** Protomaps' `layers()` emits a
  viewport-filling `background` layer; the region code copied all 71 layers, so each
  region added its own background and painted flat `#cccccc` over the entire global map.
  Region layers are now restricted to source-bound ones — a style needs exactly one
  background, and the global basemap already supplies it.
- **Hillshade painted over the labels.** Every region artifact was inserted at the peaks
  layer, which stacks each on top of the last; artifacts load basemap → contours →
  terrain, so relief ended up above the basemap's own labels and washed out the gully and
  corrie names. Relief and contours now insert beneath the region's *own* first label
  layer — region-scoped deliberately, since targeting the first label in the whole style
  would bury the relief under the region's opaque fills instead.
- **Index contours were never emphasised.** `build-contours.sh` tags them via SQLite,
  which emits an integer `0/1` under the alias `idx`; the style read `index` compared to
  `true`, matching neither the name nor the type, so every contour silently drew at the
  thin weight. Caught by reading the published tiles' own metadata rather than trusting
  the code.
- **Paths were effectively invisible** — both a data and a styling problem. Protomaps tags
  paths with `min_zoom: 14`, so the region basemap's z13 ceiling generalised nearly all of
  them away (decoding a z13 tile over Ben Nevis found exactly one path feature); and the
  `light` flavour draws what remains as a 0.5 px `#ebebeb` hairline on a near-white
  background. Region basemaps now build to z15 (4.9 MB → 14 MB for Lochaber, and z15 is
  the source archive's own maximum), and paths get a dedicated cased, dashed layer with
  tracks drawn solid and heavier than footpaths. On a walking map the paths are the single
  most important feature on the sheet.

First run on a real iPhone (2026-08-23) found an eighth, iOS-only bug: **every completed
download failed at the last step** with `TypeError: Not enough arguments`. WebKit
implements only `move(destinationDirectory, newName)`; the single-argument
`move(newName)` overload Chromium accepts throws there — so the full-size `.part` could
never be promoted to its final name. The region stayed on **Resume** and each retry
re-failed instantly, since resume had nothing left to fetch. Finalisation now uses the
two-argument form (accepted by both engines) and treats a `move()` failure as a fall
through to copy+delete rather than a fatal error. Confirmed against Safari directly, not
inferred; covered by `src/regions/opfs-store.test.ts`.

Still open:

- ~~Full on-device verification has still not been run~~ — **done 2026-10-29** (Adam's
  on-device pass: iPhone install → Airplane Mode → force-quit → relaunch, and the Android
  Chrome equivalent, both passing).
- Only `lochaber` is published. `cairngorms` and `scotland` are defined in
  `infra/regions.json` but not built or uploaded. Scotland-scale contours are untested and
  will be far larger — Lochaber alone is 21 MB for a 1°×0.6° box.
- Contour interval/styling and the hillshade fade at high zoom are defensible defaults,
  **not** the cartographic decision §8.3 still asks for.

The manifest now records each artifact's real `minzoom`/`maxzoom`, read from its PMTiles
header at build time. The app derives its detail ceiling from that rather than a hardcoded
constant, which had drifted from the pipeline and made the "limited detail" notice fire
over a fully-downloaded region — a warning that cries wolf is worse than none.

There is a Playwright suite (`npm run test:e2e`) covering the download path, offline cold
start, and each of the regressions above; it runs against the production build via
`vite preview`, so service workers, precaching and the `/ratmap/` base path are real.

**Offline audit (2026-09-24).** An audit of C1–C19 and the offline paths found four gaps,
each confirmed in the production build before being fixed:

- **Summits were online-only.** `peaks-global.pmtiles` was read only from the bucket and
  no region carried it, so offline — even inside a downloaded region — ratmap's own summit
  markers, heights and detail cards were gone (0 drawn over Andorra; the basemap's
  Protomaps labels gave names only, C6). Regions now carry `<id>-peaks-1.pmtiles`, a
  `pmtiles extract` of the global archive (1.8 MB for Andorra, 2.3 MB for Scotland), and
  `TileSourceRegistry.addRegionalCopy` serves its tiles in place of the network's inside
  the region — the same bytes, so the existing layers draw them unchanged.
- **~60% of summits were never drawn, online or offline.** The app capped the summit
  source at z5 over an archive tippecanoe had built to z6, thinning z5 as it went (4,555 of
  7,644 around Lochaber). The cap is gone; the source reads the header. The published
  archive also predates the Munro `lists` property (built 4 Sep, Munros shipped 11 Sep),
  and still thinned its top zoom; `build-peaks.sh` now extends zooms until nothing is
  dropped and checks the built *tiles*. **Needs a peaks rebuild and upload to take effect.**
- **A weak signal hid downloaded regions.** Restore waited for the catalogue before
  drawing what was on disk, with no timeout: with the request hanging, no region at all
  after 15 s. It now draws from the saved copy first (86 layers within 5 s), and the fetch
  gives up after 5 s. The saved copy moved from localStorage to OPFS (`app-data/`), where
  a failed save is no longer swallowed.
- **Nothing said whether the app could open offline yet.** A first visit precaches ~24 MB;
  until it finishes — or if it fails — a downloaded region is on the phone but the app
  will not start without signal. The update controller now reports the state, a banner
  shows it, and the download gate refuses while a failed setup stands.

Verified on a real phone in Adam's on-device pass (2026-10-29). See §4 Phase 6.

### Phase 3.5 — Summit lists (peak bagging)

Numbered 3.5 rather than inserted as a new 4: it depends on Phase 3's manifest machinery
and on the prominence pipeline, **not** on routing, and the later phase numbers are
referenced from code comments and from §5 and §8 below. Ordering is by dependency, not by
importance — this can ship before Phase 4.

**What this is.** Named collections of summits that people work through and tick off:
**Munros** (Scottish summits over 3000 ft, per the SMC's Munro Tables), **Wainwrights**
(the 214 Lakeland fells of the *Pictorial Guides*), Corbetts, Grahams, Donalds, Hewitts,
Nuttalls, Marilyns, and non-UK equivalents (Colorado 14ers, the NH 4000-footers, the UIAA
Alpine 4000ers). For a large share of hill walkers this *is* why they open a map at all.
It is also the first feature in this plan whose value is a list of things the user has
**not** done yet, which changes what the map is for: the primary query stops being "what
is around me" and becomes "what is around me that I still need".

#### The split that determines everything else: rule-derived vs editorial

| Kind | Lists | Where membership comes from |
|---|---|---|
| **Rule-derived** | Marilyns (P ≥ 150 m), Hewitts (≥ 2000 ft, P ≥ 30 m), Nuttalls (≥ 2000 ft, P ≥ 15 m), Corbetts (2500–3000 ft, P ≥ 500 ft), Grahams (2000–2500 ft, P ≥ 150 m) | Computed from `ele` + `prom`, both of which the peaks pipeline already produces, clipped to a boundary polygon. Costs nothing new and doubles as a hard test of `compute-prominence.py`. |
| **Editorial** | **Munros**, Munro Tops, **Wainwrights**, Donalds | Not derivable. Membership is a published editorial judgement about what counts as a separate mountain. Must be joined from an outside source (C19). |

**Do not try to fit a rule to the Munros.** The tables promote and demote by judgement, so
a threshold tuned to reproduce today's count is wrong at the next revision — and wrong
*silently*, which is the failure mode this document exists to prevent. The Wainwrights are
worse: they are one man's selection, several of them are low-prominence shoulders that no
rule would ever pick, and that is the whole point of the list.

#### Pipeline (`infra/`)

- **`build-summit-lists`** (Go, in `infra/scripts/tools/cmd/`) → `summit-lists.json`, a
  new **global artifact** alongside `peaks-global.pmtiles`. Structure: `{ version, lists:
  [{ id, name, region, source, licence, revision, criteria?, members: [...] }] }`. A
  member is `{ osmId, wikidata?, name, lat, lng, ele }` — enough to render and to
  re-match without the tiles (C18).
- **Rule-derived lists are generated**, from the same normalized GeoJSONL that
  `build-peaks.sh` already produces, plus a boundary polygon per list (Scotland, England
  and Wales, the Lake District national park). Criteria live in the artifact so the app
  can explain *why* a summit qualifies.
- **Editorial lists are joined, never transcribed (C19).** Route: a SPARQL query against
  Wikidata (CC0) for list membership, joined onto our peaks by `wikidata` QID, with OSM
  tags as the cross-check and the fallback for peaks with no QID. **Verify before relying
  on this** — the same standard as §2:
  1. Does OSM actually carry a usable membership tag in Scotland and the Lake District
     (`munro=*` and friends)? Check taginfo for real key/value usage and coverage, not
     the wiki page.
  2. Does Wikidata's modelling of these lists give a clean, complete membership query, and
     how many members fail to join onto an OSM peak we hold?
  3. Whatever the join rate, it will not be 100%. Decide the policy *before* building:
     an unmatched member is a visible gap in the list, not a silently shorter list.
- **Count assertions in the build, exactly like the Ben Nevis elevation check.** Pin each
  list's expected count *and the revision it comes from* and fail the build on drift —
  currently published as 282 Munros and 214 Wainwrights, but **verify both against the
  source at build time; do not take them from this document.** A list that quietly loses
  four summits to a broken join is the bug this catches.
- Bake a `lists` property into `peaks-global.pmtiles` as well (a delimited string, e.g.
  `munro;marilyn`), so the map can style and filter membership without loading the JSON.
  The JSON stays the source of truth for the checklist UI; the tile property is a render
  hint. Rebuilding peaks is already scripted, so keeping the two in step is a pipeline
  ordering problem, not a schema problem.
- **Not per-region.** All UK lists together are a few thousand entries — low hundreds of
  KB gzipped. It ships with the app shell and is precached, like `places.sqlite`, so
  lists work on a cold offline start before any region is downloaded.

#### App

- **List browser**: pick a list → members with height, distance and bagged state; sort by
  height, by distance, or unbagged-first; progress as `n/282` with a bar.
- **Nearest unbagged**, from the GPS fix or the viewport centre. This is the single
  feature that makes a bagging app worth opening, and it is pure local computation over a
  few hundred points — no network, no index.
- **Bag from the peak detail sheet.** The sheet already carries name, elevation, coords
  and a Save action (`src/overlays/feature-sheets.ts`); "Bag" sits next to "Save place" and records date and
  an optional note. Storage is IndexedDB, a new store beside `saved-places` — a bagged
  ascent is a log entry, not a bookmark, and merging the two would lose the distinction.
- **Map rendering: list membership must override the notability filter.**
  `PEAKS_NOTABILITY_FILTER` ranks on prominence, so a low-prominence Wainwright is exactly
  the kind of summit it is designed to drop — and would vanish from the map at the zoom
  the user is actually walking at. When a list is active its members always render,
  filter regardless. Bagged and unbagged need distinct symbols that survive a greyscale
  screen in rain; colour alone is not enough.
- **Export and import.** The bagged log is irreplaceable user data that we hold in a
  browser's IndexedDB, so it must be trivially extractable — GeoJSON/CSV out and back in,
  sharing the Phase 4 export plumbing if that lands first, its own if not. Also the
  migration path *in* from whatever the user already tracks.
- **Attribution per list** in the UI, carried from the artifact's `source`/`licence`
  fields (C19), sitting with the existing OSM attribution.

#### Acceptance

Airplane Mode throughout, on a device with `lochaber` downloaded:

1. Open Munros → 282 members, progress `0/282`, nearest unbagged named with a distance.
2. That nearest summit is visible on the map, **and so is a deliberately chosen
   low-prominence Wainwright with the Wainwrights list active** — the filter-override
   case, which is the one that regresses.
3. Bag a summit, force-quit, relaunch → still bagged, with its date.
4. Export the log, clear site data, re-import → identical log.
5. Rebuild `peaks-global.pmtiles` with a changed OSM id for a bagged summit → the log
   still renders that summit (C18). This is the test that proves the storage decision,
   and it is easy to skip because nothing looks broken until years of data are gone.

#### Cost and scope

No new infrastructure and no runtime compute — one more static file in the bucket, a few
hundred KB. §5 is unchanged.

**Out of scope here:** verified/GPS-proven ascents, social features, leaderboards, and
any account or sync (§8.5 still says local-only). Bagging is a private log.

#### Status (2026-09-11): Munro visual ID shipped; full Phase 3.5 (bagging) not started

What landed is deliberately smaller than this section: map + sheet show which summits are
Munros, with no list browser, no bagging log, no export/import. Scoped down from the full
phase at Adam's call, since that is what was actually asked for.

**Munros — clean, built.** Verified against taginfo (2026-09-11) before writing anything:
OSM's own `munro=yes` tag has exactly 282 uses, matching the SMC's current published
count exactly — no editorial join needed, C19 is satisfied by the OSM tag alone.
`infra/scripts/tools/cmd/normalize-peaks` derives a `lists` property (`"munro"`) straight from
the tag; `infra/scripts/build-peaks.sh` bakes it into `peaks-global.pmtiles` and asserts
the count is exactly 282 at build time, same standard as the Ben Nevis elevation check.
App side (`src/overlays/peaks.ts`): a `▲` label prefix and a distinct marker colour/size for Munros,
with list membership added as an unconditional override to the zoom/prominence filter — a
marginal-prominence Munro must not vanish, the same principle §Phase 3.5 states for the
Wainwrights below. The tap sheet (`src/overlays/feature-sheets.ts`) shows a "▲ Munro" badge. Verified in a
real browser against a locally-rebuilt Scotland-only `peaks-global.pmtiles` (headless
Chromium, both themes): correct styling on Munro and non-Munro peaks, correct sheet badge,
no false positives.

**Wainwrights — blocked, no compliant source found.** Checked all three routes C19 allows,
2026-09-11:
- OSM tags: no `wainwright` key exists at all (0 uses on taginfo; confirmed with an
  Overpass query too, in case it was modelled as a relation instead — it isn't).
- Wikidata: "list of Wainwrights" (Q17033985) carries no structured membership — no
  `P361`/`P527` statements link individual fells to it. It is a Wikipedia-list stub, not
  queryable data.
- The one dataset that actually has Wainwright membership, the [Database of British and
  Irish Hills](https://www.hill-bagging.co.uk/dobih/downloads/) (DoBIH), is CC BY 3.0/4.0
  — open and attributable, but not CC0/ODbL, which is what C19 as written requires.

This reopens open decision §8 item 6 with a concrete finding rather than a question: ship
Wainwrights only if C19 is amended to accept CC BY sources (DoBIH specifically), or a
CC0/ODbL source turns up later. Not decided here — flagged for Adam.

### Phase 4 — Route planning

**Decision, 2026-08-23: there is no routing engine.** This phase originally specified
Valhalla behind an async cancellable interface, hosted or on a small VPS, with `/route`
and `/trace_route`, and accepted that route *computation* would be online-only while
following and the elevation profile worked offline. Adam's call was that an offline-first
mountain map should not have an online-only planner at its centre — so routing was built
on-device instead, and Valhalla is gone from the plan entirely rather than deferred.

**What replaced it.** The network is read straight out of the `roads` layer inside the
region basemap archive the user already downloaded in Phase 3. No new artifact, no new
build step, no server, and nothing to keep in sync — the network we draw the map from is
the network we route over. Verified before building on it (2026-08-23): the Ben Nevis
Mountain Path is present in `lochaber-basemap.pmtiles` at z15 as `kind=path,
kind_detail=path`, with its name.

- **`src/routes/path-tiles.ts`** — decodes one vector tile into walkable lines. Works in
  *global tile units* (`tile.x * extent + localX`), an integer grid shared by every tile
  at a zoom, and clips each tile's geometry to its **exact** bounds, discarding the
  rendering buffer. That clip is what makes the graph stitch: two tiles' buffered copies
  of a crossing way end at different points, and joined naively they leave a hole at every
  tile seam — a router that silently refuses to cross a boundary, which only shows up on
  long routes, which is to say in the field.
- **`src/routes/path-graph.ts`** — every vertex is a node (a junction in tile geometry
  *is* a shared vertex, so contracting them would have to reconstruct what it discarded),
  with a sub-metre merge tolerance for the seam case, and Dijkstra over cost multipliers
  per `kind`/`kind_detail`, replacing what Valhalla's `pedestrian` costing was for. Two
  weightings: `foot` and `bicycle`. (A `cycling` table existed briefly and was removed
  2026-08-25; brought back 2026-12-11 with running, below.)
- **Walk, run or cycle (`src/routes/activity.ts`), 2026-12-11.** A route records which.
  Walking and running route on foot; cycling on the `bicycle` table, and onto a restricted
  way only where the access artifact's `designation` is a bridleway, byway or Scottish core
  path (`openToBikes` in walkable-access.ts) — `foot` and public footpaths say nothing for
  a bike. The basemap has no `bicycle` tag, so a bike route can still use a footpath; the
  panel says so. Changing to or from cycling routes again every leg the router drew (each
  leg records its `costing`), never a file's geometry or a freehand leg. The time is
  Naismith's distance–climb equivalence (100 m up = 833 m along) at the activity's flat
  speed, which is the person's own: typed in the panel, one per activity per device — a
  pace for walking and running (per km or per mile, as the units setting says), a speed
  for cycling (km/h or mph). Defaults: 12:00 /km walking (Naismith's 5 km/h, and then the
  time is Naismith's to the second), 6:00 /km running, 15 km/h cycling. Scarf found the
  same ratio held for fell-running records and for cycling on mountain roads.
- **`src/routes/router.ts`** — keeps the interface the Valhalla client was going to have:
  async, cancellable by `AbortSignal`, and free to fail. C11 is the reason it never
  rejects for a routing failure — an unroutable leg comes back as an explicitly-marked
  straight one, drawn dashed and called out in the panel, never passed off as a path.
- **Elevation profile: `src/routes/terrain-sampler.ts`, not `queryTerrainElevation()`.**
  The spec named MapLibre's call and it is genuinely the reason this project is a PWA — but
  reading its implementation before relying on it (maplibre-gl v5, `src/render/terrain.ts`)
  showed two disqualifying properties for a *route* profile: `getDEMElevation()` returns
  **0, not null**, for any DEM tile not currently loaded, and tiles load only for the
  current viewport — so a profile for a route that does not fit on screen reads as sea
  level over half its length, indistinguishable from genuinely being at sea level. It also
  multiplies by the terrain exaggeration. Sampling the region's terrarium tiles directly is
  viewport-independent, exaggeration-independent, returns null where there is no data, and
  needs no `setTerrain()`. Ascent is threshold-filtered at 5 m: summing raw sample-to-sample
  differences turns DEM noise into hundreds of metres of phantom climb.
- Tap to add a waypoint, tap the line to insert one mid-route, drag to move, long-press to
  remove, undo. Placement always commits first (C11).
- Local-first persistence (C10), GPX + GeoJSON import/export, Web Share API where files
  can be shared and a download where they cannot.

**Offline route *following* ships in this phase** and needs no engine: view saved routes
offline, follow against the GPS dot, off-route distance with two thresholds so it cannot
flap at the boundary, GPX import. Foreground only, and the panel says so (§7).

**The tiles' network has two gaps of its own, found in the College Valley (2026-11-18).**
Reported as "the path mapping isn't great for snap to paths"; running the real router over
ten legs there on `scotland-basemap.pmtiles` turned most into straight lines, and the one
that did snap, Hethpool → Mounthooly, came back as 15.6 km over the border ridge for a 5.9 km
walk up the valley, with nothing on screen to say so.

- **Junctions missing their shared vertex.** A way that meets another at a T in OSM can
  arrive with the junction vertex gone from the through-way, its end lying on the line
  0-0.3 m off but tens of metres from any vertex, which the vertex-to-vertex gap bridge
  cannot see. 11 such dead ends in the valley, among them Red Cribs onto the Pennine Way
  (OSM way 1433102090 shares nodes with it at both ends). `PathGraph` now cuts the through-way at
  any dead end lying within 1 m of it (`JUNCTION_JOIN_M`), before gap bridging. No geometry
  is moved or invented: the junction is the side way's own end.
- **Private ways open on foot.** The basemap carries a way's `access` and nothing else
  about who may use it, so the router dropped every `private`/`no` way, the valley road
  among them: `highway=track access=private foot=designated designation=public_bridleway`
  (way 34571653). Keeping them all is no fix, since only 10% (Cumbria) to 12% (Scotland) of
  restricted paths and tracks say a walker may use them. So
  `infra/scripts/build-access.sh` builds `access-global.pmtiles`: the restricted highways
  whose `foot` (yes/designated/permissive) or, with no `foot`, right-of-way
  `designation` opens them (`tools/cmd/normalize-access`), at z15 and unsimplified, cut
  per region as `<id>-access-1.pmtiles`. The router keeps a restricted way only along the
  stretches one of those lies on (`src/routes/walkable-access.ts`): within 4 m and 25° at
  every sample, five metres apart, so a public path crossing or running beside a private
  drive opens nothing. The tolerance is measured, not chosen: of the restricted segments
  near an open way in Scotland, 16,522 (479 km) lie within 0.5 m all along, and the thin
  tail to 4 m is ways edited since the basemap's OSM snapshot. A region without the
  artifact routes exactly as before. Additive under C16.

With both, every one of the ten legs routes, Hethpool → Mounthooly as 5.9 km up the valley
road. Measured with the Northumberland extract, which the Scotland region's OSM-derived
artifacts do not otherwise include. The global build reads the continent extracts, so the
production region covers it.

**Legs up to 120 km (2026-12-24).** A leg used to be refused past a box of 1,024 z15 tiles,
about 21 km a side, and a 100 km one would need 25,000 or more. Those legs now go in two
stages (`src/routes/coarse-network.ts`, `routeLong` in router.ts); shorter ones are routed
as before.

- **Find roughly which way, at z14.** It has 90% of z15's vertices in a quarter of the
  tiles. The search covers an ellipse round the two ends, over junctions only: with every
  bend kept, Glasgow to Perth was 670,000 nodes and 300 MB.
- **Check it at z15, and look again.** z14 carries no `access` tag at all, so private roads
  look open. The tiles along the way found, and those beside them, are swapped for z15 and
  the search repeated until it settles on ground already checked. The leg is then routed at
  z15 over those tiles, so what is drawn and measured is always full detail.
- **How good.** Seven Scottish legs of 49-117 km, each on foot and by bike, against one
  search of all the z15 tiles in the ellipse: 12 of 14 the same cost, the others 0.4% and
  0.5% more.
- **How fast.** 4-7 s for a first 100 km leg and 1-2 s after moving a point, about 125 MB,
  in Chromium at a quarter speed. **Not measured on a phone.**
- Past 120 km in a straight line the leg is straight and says to add a point in between.

**Across region borders (2026-12-24).** A leg can start in one downloaded region and end in
another, and pass through any in between.

- **There is nothing to stitch.** Every region's basemap and access archives are bbox cuts
  of one worldwide archive each, copied tile for tile. Compared 78 pairs of shared basemap,
  access and terrain tiles across five British borders in the published regions: all the
  same bytes. So the router reads each tile from any one region whose box includes it
  (`mapsHolding` in router.ts, the rule `RegionalArchive` already draws the map by).
  **This holds only while neighbours are built from the same pinned source** (C13): two
  regions cut from different basemap builds could disagree at the border.
- **Checked** by cutting Scotland into two and three and routing three legs of 78-109 km, on
  foot and by bike: every point the same as over the whole. Kendal to Leyburn, 74 km over
  the published north-west and Yorkshire maps, routes too.
- **Elevation, SAC grades and avalanche terrain** are read in runs, each from the region it
  lies in (`runsByRegion` in route-planner.ts). If any part of the route is in no region
  with that data, it is not shown at all, as before.
- With one end off the downloaded maps the leg is straight and the panel offers the region
  that is missing. A map missing in the *middle* is not noticed: the leg goes round it if it
  can, or finds no path.

**Regions whose basemap stops short of z15 (2026-12-24).** Nineteen of the 184 regions are
too large to ship at full detail and are capped at z14 or z13 (`basemapMaxzoom`). The router
reads z15, found no tiles there, and drew every leg in them straight.

- **They get the network as a file of its own**, `<id>-network-1.pmtiles`: the same cut of
  the same pinned basemap for the zooms the region's own lacks, less everything but the
  `roads` lines and the tags the router reads (`tools/cmd/reduce-network`). They also get
  the `access` cutout, which used to be skipped for them. The router tries a tile in the
  basemap, then here. Nothing on the map draws it.
- **Not z14 instead.** It carries no `access`, and 103 of 258 Scottish test legs went a
  different way from z15's.
- **The same routes as a full map.** Geometry is copied byte for byte. 251 Scottish legs
  over a map cut to z14 or z13 plus this file, four of them 47-109 km, were each the same
  points as over the whole basemap.
- **Size.** Belgium's is 85 MB, where the full z15 cut is 739 MB. 114 km across it routes in
  3.2 s on a desktop with the tiles in memory.
- **Until a region is updated** the route panel says its map has no paths to route along,
  and offers the update once the catalogue lists one (`regionWithoutPaths` in coverage.ts).

**Ends beside a cut-off path (2026-12-24).** Each end weighs up its eight nearest path
points, and eight is no more than a garden path's worth. In central Namur all eight were on
a scrap of footway leading nowhere, 74 m short of the streets, and the leg came back straight.

- **When the nearest points do not connect**, each end joins the nearest piece of network
  within 250 m that reaches both (`skipCutOff` in path-graph.ts). A leg the nearest points
  can make is never changed.
- **Only once every search has failed.** A path along a loch may connect only the long way
  round, and passing it over early would start the route on the far shore. For the same
  reason the coarse stage of a long leg now sets off from the same eight points, not from
  anything within 250 m.
- **Checked** on 2,342 random short legs: 11 of 875 round Belgian towns and 10 of 1,467 in
  Scotland now route where they were straight, and the other 1,635 routes are unchanged. Of
  176 Scottish legs of 25-110 km, two more route and none is lost or costlier.
- **What it cannot know** is what lies between the end and the path it joins. The line there
  is straight, up to 250 m, and may cross water or a wall, as it always could.

**What this costs, honestly.** On-device routing over tile geometry is not Valhalla. It has
no turn restrictions, no one-way handling, no ferry or barrier logic, no access-time
conditions, and no idea about surface or gradient beyond what `kind_detail` carries. Access
is read from the way's `access` tag plus the exceptions above, so a way barred on foot by
`foot=no` alone, with no `access` tag, is still routed over. For
a hill map, where the question is
"which path goes up this mountain", that is the right trade; for street navigation it
would not be. §7 gains this as a stated limitation, not a footnote.

**Acceptance:** with a region downloaded and Airplane Mode on throughout — plan a route
that follows real paths, read a correct ascent total, save it, force-quit, relaunch, and
follow it against the GPS dot.

### Phase 4.5 — Path difficulty (SAC scale)

**Added 2026-09-06.** The SAC hiking scale (T1-T6) on the paths that carry it: a coloured
band under the path on the map, the grade written along it from z14, a tap sheet quoting
what the grade demands, and a per-grade distance breakdown on a planned route.

**It needs its own artifact, because the basemap has none of it.** Decoding a z15 tile of
`scotland-basemap.pmtiles` over the Ben Nevis Mountain Path (2026-09-06) gives exactly
`kind`, `kind_detail`, `min_zoom`, `name`, `sort_rank` — no `sac_scale`, no `surface`, no
`trail_visibility`. Same situation as C6's missing `ele`, and the same answer:
`infra/scripts/build-sac.sh` builds `sac-global.pmtiles` from the OSM extracts, and
`build-region.sh` cuts `<id>-sac.pmtiles` per region with `pmtiles extract` exactly as it
does for the basemap and terrain. Global build, per-region delivery — a grade that only
appeared online would be worthless on the phone that needs it. Additive under C16: nothing
migrates, and a region built before this existed is still a valid region.

**Coverage is partial and that is the design problem, not a caveat.** ~921 k ways
worldwide carry `sac_scale` (taginfo, 2026-09-06); in a Lochaber/Cairngorms box it is 397
of 5,948 walkable ways, about 7%, and far denser in the Alps. So every surface here has to
distinguish *graded T1* from *not graded*: the route panel leads with coverage
("Graded on 24% of the route; the rest is untagged, not necessarily easier"), the stat is
labelled "Hardest graded" rather than "Hardest", an ungraded route says so in words rather
than showing nothing, and the legend says an unbanded path is untagged. Reading an
ungraded path as an easy one is this feature's version of the C1 failure.

**The join is geometric, and deliberately conservative.** The route comes from Protomaps'
tiling of the OSM ways; the grades come from our own tippecanoe tiling of the same ways,
and there is no shared id to match on — Protomaps does not carry the OSM way id. So
`src/routes/sac-sampler.ts` matches each route sample to the nearest graded line within
**12 m** *and* within 40° of the route's own bearing. The bearing test is what stops a
route inheriting the grade of a path it merely crosses; the tight tolerance is what stops
it inheriting the path on the other side of the burn. Anything that fails either is left
ungraded rather than guessed at, and a stretch counts as graded only when both its ends
are — which under-reports coverage and never over-reports it. Verified against the real
archives (`src/routes/sac-real-data.test.ts`, skipped when they are not on the machine):
a route built from the *basemap's* Ben Nevis Mountain Path geometry comes back >90%
graded, >500 m of it T2, from the *sac* archive.

Free-text handling stays in the pipeline, as with `ele` (`infra/scripts/tools/cmd/normalize-sac`):
`sac_scale` is a documented enum with 184 values in the wild. A range (`T2-T3`) takes the
harder end; a modifier (`T2+`) takes its base grade; `strolling` is dropped rather than
mapped to T1, because the scale starts at T1 and a path tagged as a stroll is better shown
ungraded than as the easiest graded thing on the hill. The build self-tests the parser and
asserts known paths (Ben Nevis Mountain Path T2, Aonach Eagach T5).

**Getting grades onto a region someone already downloaded.** Publishing a new artifact
kind changes what the catalogue says a region *is*, and the app compares that against
what is on disk — so this is a catalogue change that reaches into existing installs.
Found by testing it rather than by reasoning about it: `restoreDownloadedRegions` took
only regions whose every manifest artifact was present, so the day the grades were
published, every already-downloaded region would have stopped rendering at startup —
offline, with no network to explain why and nothing on screen tying it to a change made
on a server. Two fixes, both in place before any upload:

- Restore draws **whatever is on disk**, narrowed to the artifacts actually present, so
  the "limited detail" notice, the router and the samplers never see a manifest entry
  with no file behind it.
- `RegionState` gained `update`, distinct from `partial`: every artifact held is
  complete, and the region has simply gained one. The catalogue row then offers
  **Update** rather than **Resume**, and quotes the bytes it will actually fetch (1.8 MB,
  not the region's 646 MB) — `downloadArtifact` already skips what OPFS holds, so the
  download really is only the new file. The two are told apart by whether a `.part` file
  exists, which is honest about disk and cannot read minds; a download interrupted exactly
  between artifacts also reads as `update`, which is a slightly odd word and correct
  behaviour.

**The grades exposed a hole in the basemap, and filling it is now part of this phase.**
Reported from the hill (2026-09-08): at z13 the coloured bands drew over blank hillside,
with no path under them. The cause is not a style threshold — Protomaps tags paths
`min_zoom: 14` and thins them below it, measured on `scotland-basemap.pmtiles` over Ben
Nevis as 2 path features in the z14 tile, 1 in the z13 tile and none at z12. Our own
tiles have no such floor, so the annotation outlived the thing it annotates. No style
change can draw geometry that is not in the tile.

`infra/scripts/build-paths.sh` therefore builds `paths-global.pmtiles` — the walkable
network (`highway=path|footway|bridleway|steps|track`) at **z12-13 only**, cut per region
like everything else. The basemap keeps z14 and up (drawn from z15, see below), where it carries names, bridges and
access tags this does not; duplicating that would be an order of magnitude more bytes to
say the same thing. Measured on Scotland: 372,205 ways → 13 MB against a 646 MB basemap.

Two details that make the seam invisible. The artifact emits Protomaps' own property
names (`kind`, `kind_detail`), so one set of paint expressions in `addPathLayers` drives
both sources — the surest way to make two layers look identical is to give them the same
expressions. And the basemap's path layers are created with `minzoom` already at the
handoff when the region carries this artifact, rather than being raised afterwards:
`setLayerZoomRange` throws "Style is not done loading" if it lands mid-load, and this runs
at startup and after every download, so the mutating version could abort a restore partway
through — the same class of failure as the one above, found the same way.

**The handoff is at z15, not z14** (2026-11-29). Reported around Aydon, Northumberland:
paths drawn at z13 vanished on zooming in. Protomaps holds every `access=private|no` way
back to z15 (`Roads.java`, "Render access=no,private roads only at zoom 15", #491), and
this artifact keeps them, so with a z14 handoff each private track and path drew at
z12-13, went blank across z14 and came back at z15. Decoding the z13 paths tiles against
the z14 basemap tiles over ~4x4 km round Aydon, 22% of the length drawn at z13 had
nothing under it at z14 — farm tracks mostly (OSM ways 331523943, 458165875, 181146023
and others) — and a public bridleway tagged private to cars goes blank the same way. The
artifact's z13 tiles are now overzoomed through z14 and the basemap takes over at z15,
which fixes every region already downloaded without a rebuild. The cost is that this
artifact cannot tell a pavement from a footpath, so the `footway=sidewalk|crossing` ways
the basemap's layer filters out still draw at z14 in towns, as they already did at
z12-13. Dropping them in `reduce-paths` would fix all three zooms at the next rebuild.

**Not in scope, deliberately:** the grade does **not** feed routing cost. Doing that means
matching grades onto graph edges rather than onto a finished route, and a router that
silently avoids a path because of a tag on a *neighbouring* way would be the same
class of quiet wrongness this whole document is written against. If it is wanted, it is a
Phase 5 entry with the edge-matching problem stated up front.

### Phase 5 — Deferred

Much smaller than the native plan — offline elevation and 3D terrain are already done.

- ~~**Offline routing.**~~ **Shipped in Phase 4**, by a different route than this entry
  imagined. It assumed offline routing meant Valhalla tiles per region (Germany ~4.6 GB)
  plus an immature WASM build, and priced it as the one genuinely hard remaining item.
  Routing over the `roads` layer already inside the basemap archive costs **zero extra
  bytes** and no new build step. What that does *not* buy is Valhalla's road model — turn
  restrictions, one-way handling, barriers, access conditions, cross-region routing. If a
  use case ever needs those, this entry comes back with its original scope; nothing in
  Phase 4 forecloses it, since the router sits behind the same async cancellable interface
  a Valhalla client would have used.
- **Trail rendering** — if Protomaps path coverage is inadequate at high zoom, custom
  `tippecanoe` from OSM extracts. Verify coverage during Phase 1.

### Phase 6 — Launch

Small, compared to the native path — no review, no store, no privacy manifest.

- Deploy to production domain; verify the manifest, icons and iOS splash screens.
- Lighthouse PWA audit clean.
- Verify update flow: a new SW version must not strand a user mid-download.

**Acceptance:** a stranger can reach the URL, install it, and use it offline.

**Carried into this phase from earlier work:**

- ~~App icons are placeholders~~ — replaced 2026-09-19 (plans/signature-style.md step 5):
  `public/icons/mark.svg` rendered by `scripts/gen-icons.mjs` into the `any`, maskable and
  apple-touch sizes.
- ~~No iOS splash screens exist~~ — eleven portrait `apple-touch-startup-image`s from the
  same script, linked in `index.html`. **Verified on a device 2026-10-29** (Adam's
  on-device pass): iOS picks them up, online and on an offline launch (they are
  deliberately not precached; see `vite.config.ts`).
- The bucket is on its raw `katapultobjects.com` URL rather than a custom domain. Unlike
  R2's `*.r2.dev` this isn't documented as rate-limited, but a custom domain is still
  cleaner long-term (own DNS, a future provider swap becomes a config change only) and
  would resolve §8.1 too.
- ~~On-device verification has never been run~~ — **done 2026-10-29** (Adam's on-device
  pass: iPhone Home Screen install + Airplane Mode + force-quit, and the Android Chrome
  equivalent).

---

## 5. Cost

| Item | Cost |
|---|---|
| Krystal Object Storage (213 GB catalogue, 2026-08-28) | £5/month flat — covers 250 GB storage + 1 TB transfer; £0.02/GB over either cap |
| GitHub Pages hosting | Free |
| Domain | ~$10–15 / year, still open (§8) |
| Workers / search / app stores | $0 — not used |
| Routing engine | **$0 — none.** Phase 4 routes on-device over the region tiles already in the bucket |

**£5/month (~$6) plus a domain, with zero compute** — while the catalogue and its
downloads stay inside the included 250 GB / 1 TB. Was R2's ~$3/month no-egress model
through 2026-08-27; migrated to Krystal 2026-08-28 (`plans/krystal-migration.md`, a UK
data-residency decision, not a cost one — Krystal is *more* expensive per GB once past its
included tiers, since unlike R2 its egress isn't free). No $99/yr Apple fee, no $25 Play
fee. Cost now tracks region-download volume as well as stored bytes, once past 1 TB/month
transfer — worth an alert before it becomes a surprise bill.

---

## 6. What changed from the native plan

Kept, unchanged: the entire tile/data infrastructure, the peaks overlay, contours,
Mapterhorn terrain, the serverless posture, and the routing engine choice.

| Native constraint | Fate |
|---|---|
| Never use `offlineManager.createPack()` | **Gone** — no such API in GL JS |
| Never read PMTiles from Android assets | **Gone** — OPFS handles local archives on both platforms |
| Always fully specify the URL inside `pmtiles://` | **Gone** |
| Declare hillshade in style JSON, not `<Layer>` | **Inverted** — GL JS takes hillshade layers at runtime |
| Offline elevation queries are hard (deferred) | **Gone** — `queryTerrainElevation` works offline |
| `isExcludedFromBackup` on iOS | **Gone** — no iOS filesystem |
| App Store review, 4.2 risk, privacy manifest, TestFlight, 12-testers/14-days | **Gone** |

New in exchange: storage persistence (C1), install-gates-persistence (C2), filename
collisions (C3), CORS (C4), OPFS vs SW cache (C5), foreground-only downloads (C12).

---

## 7. Accepted limitations

State these plainly in the product, not just here.

- **No background geolocation — on either platform.** Cannot record a track with the phone
  pocketed and screen off. Following a route means app foregrounded and screen on. There is
  no Web API for this on any platform; Android does not rescue it. This is a capability
  that does not exist, not a workaround gap.
- **No background downloads on iOS.** Region downloads only progress in the foreground
  there. Android gets Background Fetch (C12).
- **iOS install friction.** No install prompt; Share → Add to Home Screen manually — and it
  gates persistence (C2). Android has a real install button.
- **Routing is a hill-path router, not a road router.** Phase 4 routes on-device over the
  path network inside the downloaded regions. It has no turn restrictions, no one-way
  handling, no barrier or ferry logic and no access-time conditions.
  Good for "which path goes up this mountain"; not a substitute for street navigation.
- **Routing and the elevation profile need the region downloaded.** With only the
  worldwide catalogue there is no path network to route over, and the global terrain layer
  is a z0-4 extract — roughly 5 km per pixel — so the app draws no profile rather than a
  smooth curve that means nothing.
- **Route planning is pointer-only.** Waypoints are added by tapping the map, moved by
  dragging and removed by long-press or right-click; there is no keyboard or
  screen-reader equivalent yet, so those users can follow an imported GPX route but not
  plan one. The same holds for reading a path's SAC grade, which only opens from a tap
  on the map. Summit details are reachable without a pointer, through search, and your
  own position's through the position readout, a button (since 2026-11-25). Found by the 2026-09-23 accessibility review and
  left for a later decision (an "add waypoint at map centre" control plus a reorderable
  waypoint list would close it, since the map already pans with the arrow keys).

### Platform matrix

Android is the stronger platform throughout. Where behaviour differs, iOS is the
constraint that shapes the design — build for iOS, enhance for Android.

| Capability | iOS Safari | Android Chromium |
|---|---|---|
| MapLibre GL JS, PMTiles, OPFS | ✅ | ✅ |
| Storage quota (installed) | up to 60% origin / 80% overall | comparable, disk-proportional |
| `persist()` | heuristic, keyed on Home Screen install | heuristic, keyed on install + engagement |
| Install prompt | ❌ manual Share → Add to Home Screen | ✅ `beforeinstallprompt` |
| Background Fetch | ❌ | ✅ |
| Background Sync | ❌ | ✅ |
| **Background geolocation** | ❌ | ❌ |
| Store distribution without rewrite | ❌ needs Capacitor | ✅ TWA via Bubblewrap |

Two consequences worth internalising: **nothing platform-specific is required for the core
product** — every capability the app depends on exists on both. And the *only* hard
limitation that survives on both is background geolocation, which is precisely why this is
scoped as a route planner rather than a track recorder.

**Escape hatch — do not design against it, but know it exists.** The two platforms offer
asymmetric exits. On **Android**, a TWA built with Bubblewrap puts this exact PWA on the
Play Store with no code change. On **iOS**, and for background geolocation on either
platform, wrap the same web codebase in **Capacitor**: native plugins plus store
distribution, still no rewrite. The cost is re-acquiring the native build and review
overhead. Nothing in this spec forecloses
it — which is why C10 and C11 are still here even though nothing in the PWA path needs
them yet.

---

## 8. Open decisions — ask Adam, do not guess

1. **App name:** `ratmap` (decided Phase 0). **Domain:** still open, but no longer blocking
   — app hosting uses GitHub Pages' free subdomain, the bucket uses its raw
   `katapultobjects.com` URL. Revisit at Phase 6.
2. ~~Planet or catalog-only?~~ **Decided 2026-08-21: catalog-only.** Low-zoom world extract
   plus on-demand regions (Phase 3), not the ~120 GB planet. See §3. **Extended 2026-08-25:**
   the catalogue itself now covers the globe — a few hundred generated regions rather than
   four hand-written ones. That does not reopen this decision: what the bucket holds is
   still per-region cutouts, and what the app downloads is still one region at a time. The
   upstream archives it cuts from are 134.8 GB (Protomaps planet, z0–15) and 705.9 GB
   (Mapterhorn planet, z0–12), measured; neither is hosted or hotlinked (C15). This
   extension is also what pushed the live bucket to 213 GB — see decision 4 below on why
   that stopped being cost-irrelevant.
3. Contour interval and styling — needs a cartographic call on real target regions.
   The routing cost multipliers in `src/routes/path-graph.ts` are the same kind of open
   call: they decide which of two parallel ways a route prefers, never whether a route
   exists, and the current values are defensible defaults rather than a tuned model.
   **Partly resolved 2026-08-23:** peak *selection* no longer needs per-region tuning.
   It ranks on topographic prominence computed from the DEM at build time
   (`infra/scripts/tools/cmd/compute-prominence`, a Go port of the original
   `compute-prominence.py` with byte-identical output, 2026-09-25)
   rather than absolute elevation, which encoded
   an assumption about Scottish terrain — at `ele >= 1000` Montenegro carried 268x
   Scotland's peaks per square degree; on prominence the same figure is 2.8x, which is a
   real difference in the terrain rather than an artefact. Validated against ten published
   Scottish prominences at 19 m median error. Contour interval, path styling and the exact
   zoom thresholds (600/300/120/30 m at z9/11/13/15) remain judgement calls, not decisions.
4. Street-level address search — currently out of scope; would ship per-region.
5. Accounts/sync — currently none, all local.
6. **Which summit lists ship first (Phase 3.5), and in what order?** The rule-derived
   ones are nearly free once prominence exists; Munros and Wainwrights are the ones
   people actually ask for and are the ones with a sourcing question (C19). Also: do we
   ship non-UK lists at all, given that regions so far are Scotland and Montenegro?
7. **Is a bagged ascent ever more than a tick?** Date and note are assumed. Photos,
   companions, a linked route, weather — each is cheap on its own and together they are
   a different product. Needs a call before the IndexedDB schema is written, because it
   is user data and migrating it is the expensive kind of change.
8. ~~R2 or Krystal?~~ **Decided 2026-08-28: migrated from Cloudflare R2 to Krystal Object
   Storage.** Driven by UK data residency, not cost — R2 has no UK jurisdiction option
   (only EU/FedRAMP/US), and Krystal is a UK company. Before cutover, CORS and range
   requests were verified directly against the live Krystal bucket (`infra/SETUP.md`):
   Krystal's Swift-based S3 gateway emits a fixed, unconfigurable
   `Access-Control-Allow-Origin: *` with no CORS policy to write, unlike R2. **Correction
   (2026-09-04):** that header set exposes `ETag` but *not* `Content-Range`, so C4 is not
   met in full — this entry originally claimed it was. Harmless in practice (nothing reads
   `Content-Range`) and unfixable on Krystal, but do not write code that depends on it.
   One real incompatibility found and worked
   around: `pmtiles upload` (gocloud's aws-sdk-go-v2 client) fails every write against
   Krystal with `SignatureDoesNotMatch` regardless of region string or path-style
   addressing; `infra/scripts/upload.sh` now uses `aws s3 cp` instead, which signs
   correctly (see that script's header comment). The full 213 GB catalogue was mirrored
   directly bucket-to-bucket (`rclone`, run from a VM rather than home upload bandwidth —
   see `plans/krystal-migration.md`) and checked byte-for-byte against the R2 source before
   the app's config was repointed. Traded away by this move: R2's free egress and
   Cloudflare edge caching — see §5 Cost. One unrelated gap surfaced by re-publishing a
   fresh manifest during cutover: commit 9d1ba06 retired the `lochaber`/`cairngorms`
   regions with no replacement, and e2e's Ben Nevis coverage now has none either —
   tracked separately, not part of this decision.
9. ~~Move off Krystal for download speed?~~ **Decided 2026-09-04: no. Stay on Krystal, and
   raise download concurrency instead.** Benchmarked Krystal, Civo (LON1) and Scaleway
   (fr-par) back-to-back on an identical 37 MB artifact with a Cloudflare-edge control on
   the same link: 12-way aggregate 7.22 / 7.00 / 7.97 MB/s against a 9.5 control. All
   within noise — **there is no faster provider among these**, and single-stream
   differences (where Civo led by ~45%) vanish entirely under concurrency. What actually
   governs download speed is `FETCH_CONCURRENCY` in `src/regions/downloader.ts`: 1-way
   2.73 MB/s vs 12-way 7.22 MB/s on the same bucket. Raised 4 → 12, which reaches ~75% of
   CDN throughput with no infrastructure change; the ceiling is memory
   (`FETCH_CONCURRENCY × CHUNK_BYTES` = 48 MB of buffers), not the network.

   Two measurement lessons worth keeping, because both produced confidently wrong
   conclusions before being caught: (a) a VPN holding the default route halved every
   number and made different providers look identical — check `route get default` before
   trusting any throughput measurement; (b) absolute figures drift enough hour to hour
   that only back-to-back runs with a known-fast control are comparable. The harness that
   encodes both is in `plans/` scratch, not yet a repo script.
