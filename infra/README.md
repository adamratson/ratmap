# infra

Phase 1 tile/data pipeline (see `../docs/IMPLEMENTATION.md` §4 Phase 1). Scripted and
re-runnable on data refresh — nothing here is a one-off manual process except the bucket
itself (`SETUP.md`, needs your Krystal account).

## Prerequisites

```sh
brew install tippecanoe pmtiles osmium-tool gdal go   # gdal and go: contours, prominence, avalanche
```

`aws`/`curl` are assumed present.

## One-time setup

Follow `SETUP.md` to create the bucket, then:

```sh
cp .env.example .env   # fill in S3_BUCKET, S3_ENDPOINT, S3_REGION, PUBLIC_BASE_URL, AWS_* keys
```

`.env` is gitignored — never commit it.

## Build

Each script writes to `dist/` (gitignored) and is independent — run whichever artifacts
changed.

```sh
./scripts/build-world-catalog.sh   # low-zoom world basemap (§8.2 catalog-only)
./scripts/build-terrain.sh         # coarse global hillshade terrain
./scripts/build-peaks.sh           # natural=peak|volcano|saddle + mountain_pass=yes
./scripts/build-sac.sh             # sac-global.pmtiles — SAC hiking grades T1-T6
./scripts/build-paths.sh           # paths-global.pmtiles — the walkable network at z12-13
./scripts/build-landmarks.sh       # landmarks-global.pmtiles — masts, trig points, cairns, lighthouses, wind turbines
./scripts/build-detail.sh          # detail-global.pmtiles — walls, fences, power lines, gates, stiles, fords
./scripts/build-parking.sh         # parking-global.pmtiles — car parks, the laybys the basemap drops included
./scripts/build-huts.sh            # huts-global.pmtiles — huts, bothies, shelters, campsites, drinking water, springs
./scripts/build-routes.sh          # routes-global.pmtiles — named walking routes, international to regional
./scripts/build-access.sh          # access-global.pmtiles — ways tagged private that are open on foot, for the router
./scripts/build-places.sh          # search indexes (C9): one per region, and the app's fallback
```

All were run for real (2026-08-21) against small/coarse inputs to verify the commands are
actually correct, not just plausible — see the comments at the top of each script for what
was verified and the exact numbers.

**`build-peaks.sh`, `build-sac.sh`, `build-paths.sh` and `build-places.sh` derive their inputs from `regions.json`** — the
deduplicated union of every region's `osmExtract` (see `scripts/tools/cmd/region-osm-sources`). Both
produce single *global* artifacts that have to cover whatever the catalogue publishes, so
deriving the list means adding a region can't silently ship a map with no summits and no
search. Re-run both whenever you add a region.

Override with `PEAKS_SOURCE_URLS` / `SAC_SOURCE_URLS` / `PATHS_SOURCE_URLS` / `PLACES_SOURCE_URLS` for a genuinely global build off
Geofabrik's continent extracts — that's 85 GB of source; don't kick it off by accident.
`docker/` packages exactly that run — see [Running the whole planet](#running-the-whole-planet-docker).

`build-peaks.sh` normalizes OSM's free-text `ele` into a real number
(`scripts/tools/cmd/normalize-peaks` — the raw tag includes values like `~340` and `1141m`) and asserts
known summit elevations (Ben Nevis 1345 m) so a parsing or schema regression fails the
build rather than surfacing on a mountain.

### One OSM pass for eight stages

Peaks, places, SAC, paths, terrain features, landmarks, field detail and car parks each filter the same source extracts. They
used to do it separately — at planet scale 85 GB per stage, and nine or ten passes over it
in all, since osmium reads its input once for a node-only filter, twice for a way filter
and up to four times for `nwr/`. Now the first of them to run builds a **shared subset**
(`osm_subset` in `lib.sh`): one `tags-filter` for the union of all five filters, cached as
`.cache/osm/subsets/<extract>.<key>.osm.pbf`. Each stage still runs its own filter,
unchanged, over the subset instead of the extract.

The output is the same file byte for byte — checked for all five stages on Scotland
(2026-09-23) — because `tags-filter` keeps every matching object plus everything it
references, and a stage's filter can only match and reference what the union kept. The
subset is about a tenth of its extract (33 MB of Scotland's 325 MB). The saving was 18% of
filter time on a laptop with the extract in page cache; the planet paths filter ran at
~100 MB/s, bound by the disk, where skipping five or six full passes is worth more.

The union lives in `RATMAP_OSM_SUBSET_FILTER` in `lib.sh`. A stage asking for an
expression it does not list stops with an error rather than silently losing data, so a new
filter goes there first. The cache key covers the union and the extract's size and mtime,
so either changing builds a fresh subset. `RATMAP_NO_OSM_SUBSET=1` filters from the whole
extract as before.

### Summits per region

`build-region.sh` cuts `<id>-peaks-1.pmtiles` out of `peaks-global.pmtiles`, like the SAC
grades below, so summits and their heights work offline inside a downloaded region —
before this, the app read them only from the bucket. The app serves a region's copy in
place of the global archive's tiles inside that region (see `TileSourceRegistry` in the
app). The name is versioned: a region already on a phone only fetches a file whose name it
does not hold, so bump the `-1` in both `build-region.sh` and `scripts/tools/cmd/build-manifest` when the
summit set changes.

To publish it (2026-09-24 — also fixes Munros and the thinned top zoom, see the spec's
Phase 3 status):

```sh
./scripts/build-peaks.sh                          # checks the built tiles now, not just the input
./scripts/upload.sh                               # the new peaks-global first
for id in $(<regions to update>); do ./scripts/build-region.sh "$id" --only=peaks; done
./scripts/build-manifest.sh --base-live   # merge, don't rebuild
./scripts/upload.sh                               # the region files, then the manifest
```

Phones that already hold a region see **Update** for it, and fetch only the new file.

**The tile check.** `build-peaks.sh` builds the archive under a dotted name and moves it
into place only once `check-peak-tiles` (scripts/tools) agrees that the top zoom holds every peak and
every Munro. It counts each peak where MapLibre would draw it: only inside its own tile,
never from a neighbour's buffer. A failed check exits non-zero and names the peaks that
went missing. It also keeps the archive and its input in `dist/.peaks-failed/`, which
`upload.sh` never sees, so a failure after hours of prominence scoring can be looked at
without running it all again.

tippecanoe can silently lose a peak in two ways, and `prepare-peak-tiles` (scripts/tools) deals with
both before tiling, with counts in the log:

- **Beyond Web Mercator.** Tiles stop at ±85.0511°, so peaks beyond ±85.0501° are left
  out. The 0.001° margin keeps any peak from snapping onto the edge of the world. On the
  planet that is 181 Antarctic summits, which no map in the app can show anyway.
- **On a rounding tie.** A peak exactly half a pixel short of a tile edge rounds out of its
  own tile and out of its neighbour's too, so it is drawn by neither. It is moved 1e-7°
  (~1 cm) into its own tile. On the planet that was one summit at z7, Хонголдойский Голец
  (node 4707311223).

### SAC grades

`build-sac.sh` is the same shape: filter `sac_scale` ways out of the OSM extracts,
normalize the free-text tag into an integer 1-6 (`scripts/tools/cmd/normalize-sac`), and tile to z12-15.
It exists because the basemap has no room for it — a z15 tile of
`scotland-basemap.pmtiles` over the Ben Nevis Mountain Path carries exactly `kind`,
`kind_detail`, `min_zoom`, `name`, `sort_rank` (decoded 2026-09-06).

Unlike the peaks and places artifacts this one is **not** read from the bucket at runtime:
`build-region.sh` cuts each region's `<id>-sac.pmtiles` out of it with `pmtiles extract`,
alongside the basemap and terrain, so grades work with the phone in Airplane Mode. Run
`build-sac.sh` before rebuilding regions; a region built without it simply ships no grades
(C16) and says so in the build output.

Two checks run inside the build, both cheap and both there because a mis-parsed enum would
quietly thin the map rather than fail: `normalize-sac --self-test` covers the parser
against the values OSM actually carries (`T2-T3`, `alpine_hiking (T4)`, `strolling`,
`yes`), and the build then asserts known paths — Ben Nevis Mountain Path T2, West Highland
Way T1, Aonach Eagach T5 — plus that more than one grade came out at all.

Scotland + Montenegro build to 2.3 MB from 5,165 graded ways (2026-09-06); Scotland's own
cutout is 1.8 MB against a 646 MB basemap, so this is free in practice.

### The low-zoom path network

`build-paths.sh` fills a hole the grades exposed. Protomaps tags paths `min_zoom: 14` and
thins them out below it — decoded from `scotland-basemap.pmtiles` over Ben Nevis
(2026-09-08), the z14 tile carries 2 path features, the z13 tile 1, the z12 tile none —
so at z13 the map drew SAC grade bands over blank hillside, because those bands come from
our own tiles and had no such floor. No style change can draw geometry that is not in the
tile.

So: `highway=path|footway|bridleway|steps|track` from the same OSM extracts, reduced to
`kind`/`kind_detail` (Protomaps' own property names, so one set of paint expressions
drives both sources and the handoff is invisible), tiled at **z12-13 only**. The basemap
still owns z14 and up, where it has names, bridges and access tags this does not.

Measured on Scotland (2026-09-08): 372,205 ways → 13 MB, against a 646 MB basemap.
`--simplification=8` is half a screen pixel at both zooms and saves 28% over the default.

**Each source extract is tiled on its own and the results are `tile-join`ed.** A planet run
of this stage is hours of tiling — the first attempt spent 29 minutes filtering and then
died inside one global tippecanoe with nothing kept. Per-continent tilesets are cached
under `.cache/paths-tiles` (on the container, `/work/cache/paths-tiles`), keyed by the
*pinned* source basename, so a re-run skips what is already built and an interrupted run
resumes at the continent it died on. Verified 2026-09-08: a full re-run of the
Scotland+Montenegro build is 2.2 s of pure join, and deleting one tileset rebuilds only
that one.

`tile-join` merges the features of tiles that appear in more than one input, which at this
scale is only the tiles a continent boundary runs through — checked across 40 tiles present
in two inputs, the joined tile holds exactly the sum of both, none dropped. `-pk` is there
because the tile size limit was already applied per continent by
`--drop-densest-as-needed`; re-applying it on the join would thin a map at its seams,
which is the worst possible place to do it.

`PATHS_PARALLEL` (or `RATMAP_PATHS_PARALLEL` through the container) tiles several
continents at once, **up to 3**, sized to the memory the box can actually see — 3 GB a
worker, so a 16 GB host gets 3 and a 4 GB one gets 1. tippecanoe already uses every core for its own
tiling; what parallelism buys is the serial stretches — the osmium export and the
single-threaded reduce — during which one continent leaves the rest of the box idle.

A worker costs 2-3 GB (measured 2026-09-08: `osmium tags-filter` a flat ~1.9 GB whatever
the extract size, the reduce step 17 MB, tippecanoe 172 MB at 259 k features and 227 MB at
1.04 M). The script checks the memory it can actually see, budgets 3 GB a worker and says
so if it lowers the number — including when you asked for more, since the host is what it
is. On a 4 GB box that means 1, which is what this stage used to be everywhere.

With more than one worker, continents go largest first, and the next starts as soon as one
finishes. They used to go in batches of three in Geofabrik's order, which never put asia,
europe and north-america together, so the stage took about as long as those three back to
back. Against a stub worker that takes time in proportion to extract size, the batches
took 72 s and this takes 41 s on a 65 GB budget (2026-11-04); how much of that a real run
keeps depends on how well three tippecanoes share the cores.

The other bound is disk. A worker's scratch peaks at about 0.8× its extract (Scotland:
from 310 MB, 132 MB of export beside 130 MB of reduced GeoJSON, then that beside 123 MB of
tippecanoe temp), so those three at once would want ~57 GB. A continent starts only while
the extract sizes of everything running, its own included, fit in the free space where its
scratch goes (`TMPDIR`) when the stage began — `PATHS_SCRATCH_MB` to set it yourself. One that does not fit waits
and a smaller one goes first; the first always starts, so a continent bigger than the
budget is still built, alone. tippecanoe's temp is in that budget because every stage
passes it `-t` with its work directory: left alone, tippecanoe writes to `/tmp` whatever
`TMPDIR` says.

### Search indexes: one per region, and the app's fallback

`build-places.sh` builds the planet's full index in its work directory — a few hundred MB,
too big to ship — and writes two kinds of cut from it (`tools/cmd/build-places-db/cut.go`):

- `dist/regions/<id>/<id>-places-1.sqlite`, every place and summit in the region. A region
  artifact like its archives: `build-manifest.sh` lists it as kind `places`, `upload.sh`
  publishes it, and the app downloads it with the region and searches it from OPFS.
- `dist/places.sqlite`, the global fallback for search before any region is downloaded:
  the largest cities and towns, and the highest summits with a Wikidata item. It does
  **not** get uploaded — copy it into the app, where the service worker precaches it so
  search works on a cold offline start:

```sh
cp dist/places.sqlite ../public/data/places.sqlite
```

`build-places.sh` refuses a fallback over the 6 MiB the service worker precaches a file
up to; `build-places-db --fallback-places / --fallback-summits` set its size.

```sh
./scripts/vendor-assets.sh         # C7: glyphs + sprites -> ../public, not dist/
```

Not a data artifact — writes straight into the app's `public/fonts` and `public/sprites`
(~13 MB), which then get bundled and service-worker-precached like any other app-shell
asset. Re-run only if the glyph/sprite set needs to change (new language support, etc.);
this doesn't need re-running on every data refresh the way the others do.

## Upload

```sh
./scripts/upload.sh
```

Uploads the archives in `dist/` that the bucket does not already hold at the same size, via
`aws s3 cp` (S3-compatible, uses the `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` in `.env`) —
not `pmtiles upload`; see `upload.sh`'s header comment for why. Then the manifest, last.
New files go first and region files replacing ones already there go last, straight before
the manifest: until it is up, a phone starting one of those downloads would read the new
file to the old manifest's length (infra/docker/README.md, "Upload"). A global run does
all this itself, as its last stage.

The manifest goes up gzipped with `Content-Encoding: gzip` (387 kB → 69 kB), since the
bucket cannot compress on the fly and the app fetches it on every start. The script then
fetches it back over `PUBLIC_BASE_URL` and checks the header and contents; if the gateway
has dropped the header — gzip bytes a browser would try to read as JSON — it re-uploads the
plain file and exits non-zero. Anything that reads the stored copy directly (`aws s3 cp`,
`build-manifest.sh --base-live`) gets gzip bytes, and both handle that.

What is already there is decided from a single bucket listing, so the first thing it prints
is `Checking N archive(s)` followed by how many need sending. It used to `head-object` each
archive in turn and print nothing for the ones already present — ~0.44 s a call, so a run
with nothing new sat silent for ~5 minutes across the ~600-archive catalogue and looked
hung. If the listing cannot be used it says why and falls back to that per-file check, now
with progress every 25. `FORCE_UPLOAD=1` skips the check and re-sends everything, for the
rare archive rebuilt at exactly the same size.

A dropped connection doesn't end the upload. Each request gets `AWS_MAX_ATTEMPTS`
attempts (default 10, against aws-cli's own 3), and a file that still fails is sent
again whole, `UPLOAD_TRIES` times in all (default 3, a minute's wait more each time).
One that fails every try is listed at the end, after the rest have gone up, and the
script exits 1 *without* uploading the manifest, which would otherwise offer downloads
that 404. Run it again to send what is missing.

### Pruning the bucket

upload.sh never deletes, so a file the manifest stops listing stays in the bucket: a
region dropped from the catalogue, or a version a rebuild replaced (`-contours` once
contours became `-contours-1`). By 2026-11-24 that came to 134 GB of a 273 GB bucket.
`prune-bucket.sh` deletes them, but not straight away:

```sh
./scripts/prune-bucket.sh             # report: what is unlisted, what can go now, when the rest can
./scripts/prune-bucket.sh --list      # and each file, with why it waits
./scripts/prune-bucket.sh --delete    # delete what can go now
```

A file goes once it was uploaded more than `PRUNE_DAYS` ago (default 7; `--days N`) and no
manifest live in that time lists it. A phone that read the old manifest may still be
downloading a file the new one dropped, and an upload in progress puts its archives up
before the manifest that lists them. To know which manifests were live, upload.sh keeps
each one it replaces as `regions/manifest-history/<when it went up>.json` (about 160 kB
each, never deleted) and no longer re-uploads a manifest identical to the published one.
That history begins on 2026-11-27. Where it runs out, nothing is deleted until that point
is `PRUNE_DAYS` ago, and that applies to anything that replaces the manifest without keeping
it, such as an upload.sh from before then on a host that has not pulled. Files outside
`regions/` are never touched: the app's own build names the global files, and an older
build can still be running on a phone.

upload.sh ends by running the report, so each upload, and each `global all` run, which
ends with the upload, says what is waiting and when it can go. Deleting is always by hand, and permanent: the bucket keeps no versions.

## Verify (C4 acceptance check)

After uploading, confirm CORS and range requests actually work from a browser origin, not
just `curl` — this is the exact failure mode C4 exists to catch. Send an `Origin` header;
without one some providers return no CORS headers at all and a plain `curl` looks
deceptively fine:

```sh
curl -s -H "Origin: https://example.github.io" -H "Range: bytes=0-126" -D - \
  "$PUBLIC_BASE_URL/world-catalog-<date>.pmtiles" -o /dev/null
# expect: 206, Content-Range, Accept-Ranges, Access-Control-Allow-Origin,
#         Access-Control-Expose-Headers listing ETag + Content-Range
```

Then load the app and confirm it renders — a browser enforces CORS on range requests where
`curl` doesn't, so a clean `curl` result alone proves nothing. The app defaults to this
bucket (`src/app/config.ts`); override with `VITE_TILES_BASE_URL` in a repo-root `.env.local`
to point at a different one.

**Verified end-to-end 2026-08-21** against Cloudflare R2; **migrated to Krystal Object
Storage 2026-08-28** (`plans/krystal-migration.md`) — CORS/range re-verified directly
against the live Krystal bucket before cutover, and the full 213 GB catalog mirrored and
checked byte-for-byte against the R2 source.

Krystal's gateway emits a fixed, unconfigurable CORS header set: `ETag` is exposed but
**`Content-Range` is not**, so C4 is not met in full — harmless today because nothing reads
that header, and unfixable on Krystal. See `SETUP.md` §2.

**Provider re-evaluated 2026-09-04** against Civo (LON1) and Scaleway (fr-par), identical
37 MB artifact, back-to-back with a Cloudflare-edge control. All three landed within noise
of each other (12-way aggregate: Krystal 7.22, Civo 7.00, Scaleway 7.97 MB/s; control
9.5). There is no faster provider to move to — download speed is governed by request
concurrency, not by which of these buckets the bytes sit in. Both Civo and Scaleway do
support `put-bucket-cors` and pass C4 in full, which is the one thing they do better.

## Not yet built

- Forked Protomaps style as a static JSON artifact (the app currently generates its style
  at runtime via the `@protomaps/basemaps` package — see `src/main.ts`)
- Elevation assertions run inside `build-peaks.sh` but are **not wired into CI** — nothing
  runs the data pipeline on a schedule or on push, so a regression is only caught when
  someone rebuilds by hand
- A global (rather than Scotland-only) peaks/places build has **not been run**. The
  toolchain and driver for it exist (`docker/`, below); what's missing is someone
  spending the days and the 85 GB of downloads

## Running the whole planet (Docker)

Everything above is sized for a laptop and the sources `regions.json` implies. For the
global peaks/places build the README keeps pointing at, `docker/` has a pinned toolchain
image and a driver that runs the whole pipeline against Geofabrik's eight continent
extracts:

```sh
cd docker
docker compose build
docker compose run --rm infra doctor       # tool versions + resource preflight
docker compose run --rm infra global all   # days; ~85 GB downloaded once
```

It runs these same scripts with these same defaults — it adds a resumable, md5-verified
source cache (otherwise peaks and places each download 85 GB, with no resume), a
preflight that refuses to start on a box that can't finish, and per-stage logs.

Two things worth knowing before starting: it needs **~150 GB of disk but only ~4 GB of
RAM** (disk is the binding constraint — the GeoJSON intermediates are line-delimited and
streamed, so memory doesn't scale with the planet), and **contours stay per-region** — a
planet contour build is the C14 scratch-space problem, not something the image hides.
Details and the escape hatches are in `docker/README.md`.

## Offline regions (Phase 3)

Region definitions live in `regions.json` (`id`, display `name`, `bbox`). The id becomes
part of every artifact filename, which is also the OPFS key and the TileSourceRegistry key
— so ids must stay unique and stable (C3).

### The catalogue is generated, not hand-written

`regions.json` *is* the catalogue: nothing in the pipeline discovers regions, and
`ratmap global regions` builds exactly the ids that file defines. Covering the globe
therefore means several hundred definitions, which is `scripts/build-catalog.sh`'s job.

```sh
./scripts/build-catalog.sh --no-estimate --print   # rough shape of the catalogue, seconds
./scripts/build-catalog.sh --print                 # measured; first run takes an hour or two
./scripts/build-catalog.sh                         # same, and writes regions.json
```

It reads Geofabrik's `index-v1.json` — the same hierarchy the OSM extracts come from — and
walks down it, so every region has a name people recognise rather than a grid reference.
Three things it does that a straight dump of that file does not:

- **Sizes every candidate with `pmtiles extract --dry-run`** rather than guessing from
  bbox area, because area is a bad proxy: a square degree of Switzerland is 108 MB of
  basemap and a square degree of Montenegro is 31 MB. Anything over `--max-bytes` is
  subdivided into its Geofabrik children; anything with no children left to split gets a
  lower zoom ceiling (`basemapMaxzoom`/`terrainMaxzoom`, which `build-region.sh` reads)
  instead of becoming a download nobody can finish. Measurements are cached in
  `.cache/catalog-estimates.json`, so a re-run is free and an interrupted one resumes.
- **Cuts up what the hierarchy cannot.** Geofabrik has nothing below the Siberian Federal
  District, Greenland or Nunavut's Qikiqtaaluk region, and each is several GB even after
  the zoom ladder has taken two levels of detail away. Those get quartered instead
  (`--max-depth`, default 3, so up to 64 cells), recursively and on measurements rather
  than area — an empty quadrant measures zero and is dropped, which is most of what a
  quadtree over the Arctic produces. Cells are named for their centre
  (`siberian-fed-district-n62e082`, "Siberian Federal District (62°N 82°E)") rather than
  numbered: numbering means one new cell renumbers every cell after it, and C3 makes those
  names the OPFS keys of archives people have already downloaded.
- **Fixes the bboxes that would otherwise be planet-wide.** A bbox taken from a country
  polygon is `[-180, …, 180, …]` for the US, Russia, New Zealand, Fiji, Kiribati and
  Alaska — they cross the antimeridian, and `pmtiles extract` cannot wrap. Distant parts
  become separate regions (Hawaii is not a corner of Alaska's bounding box) and a genuine
  crossing is emitted as two.
- **Leaves out what `EXCLUDED_IDS` names**, with everything beneath it — currently
  `russia`, `us` and `south-america`. A decision about what is worth building, not a
  technical limit, and printed on every run so a hole in world coverage is a line in the
  output rather than something someone finds on a hill. Note the global peaks and places
  artifacts still cover that ground (they are built from the continent extracts), so
  search and summits work there while no region is downloadable — the world basemap is
  what those users get.
- **Drops Geofabrik's convenience aggregates** (`alps`, `dach`, `britain-and-ireland`,
  `sea`, the `us-*` groupings), which are unions of regions published separately. It also
  reads the US state extracts as children of `us` rather than as siblings, which is how
  the index actually lists them — taken at face value the catalogue would publish the
  whole United States *and* all 53 state extracts.

Hand-written regions survive regeneration: anything without a `geofabrikId` is preserved
verbatim, which is what keeps Lochaber and the Cairngorms — curated areas Geofabrik has no
equivalent for, and already published — in the catalogue. So do the two per-region
decisions the generator cannot make for itself:

- `"contours": true` — this region is worth the most expensive artifact in the pipeline.
- `"maxBytes": 1200000000` — this region is worth more than the default cap. Switzerland
  carries it: its basemap is 980 MB at z15, and the 900 MB default would drop it to z14,
  trading detail over the Alps for 20% of a download people take on wifi before a trip.
  Raising the cap for one region beats raising `--max-bytes` for all 469.

### Contours are opt-in

`ratmap global contours` builds only regions carrying `"contours": true`. Contours are by
far the most expensive artifact (roughly 300 MB of intermediate GeoJSON per square degree)
and there are now hundreds of regions; running the stage over all of them is the global
contour build C14 says never to attempt, arrived at by accident.

### Building a global catalogue

`RATMAP_REGION_FILTER` (an extended regexp over ids) splits the work up, which matters
when the whole set is a multi-day run:

```sh
RATMAP_REGION_FILTER='^(france|germany|switzerland|austria|italy)' \
  docker compose run --rm infra global regions manifest
./scripts/upload.sh
```

`upload.sh` skips archives already in the bucket at the same size, so re-running it after
each slice costs a few hundred HEAD requests rather than re-pushing everything. Set
`FORCE_UPLOAD=1` to re-push regardless.

Two numbers worth knowing before starting. The upstream archives are **134.8 GB**
(Protomaps planet, z0–15) and **705.9 GB** (Mapterhorn planet, z0–12) — measured, not
estimated — and a catalogue of region cutouts at the default ceilings adds up to a large
fraction of the first plus roughly a quarter of the second. On Krystal that landed the live
catalogue at **213 GB** (2026-08-28) — close enough to the £5/month plan's 250 GB included
storage that growing the catalogue further is a real cost decision, not a rounding error
the way R2's per-GB pricing made it (see §5 Cost in `docs/IMPLEMENTATION.md`); the same
plan's 1 TB/month included transfer is the number to watch as region downloads add up,
since unlike R2 egress isn't free here. The cost that bites hardest either way is the days
of extraction, which is why the build is resumable at every level.

Extraction is latency-bound, not bandwidth-bound: the upstream archives answer each range
request slowly, so what speeds a region up is having more of them in flight.
`build-region.sh` runs `pmtiles extract` with 16 download threads rather than the
default 4 (`REGION_DOWNLOAD_THREADS`). A Praha basemap cutout took 14.0–14.7 s against
18.4–26.0 s, byte-identical (2026-09-23). It also downloads the terrain (Mapterhorn)
alongside the basemap (Source Cooperative) and the smaller cutouts, so a region costs about
the longer of the two. `RATMAP_REGIONS_PARALLEL` builds several regions at once in the
container's regions stage. It is sized to the host — up to 4, and half the cores below
that — rather than fixed, but stays capped low because what it buys depends on the link
rather than on the box.

```sh
./scripts/build-region.sh lochaber --dry-run   # size it first
./scripts/build-region.sh lochaber             # extract basemap + terrain
./scripts/build-contours.sh lochaber           # contours (needs gdal)
./scripts/build-manifest.sh --base-live  # merge, don't rebuild
./scripts/upload.sh                            # archives, then the manifest
```

`build-manifest.sh` picks up whatever artifacts exist in a region's directory, so a new
artifact kind needs no code change anywhere — that is what C16's open-ended schema buys.

**Always pass `--base-live` (or `--base`) for anything short of a from-scratch catalogue
build.** No single machine has ever held every region's archives at once — the catalogue
is 180+ regions built incrementally, often across different sessions and hosts — so
`dist/` here is a *partial* build, not the whole thing. Run bare (no `--base-live`),
`build-manifest.sh` only knows what's on this disk right now, and publishing that would
unpublish every region it can't see. `--base-live` fetches the currently-published
manifest itself (reads `PUBLIC_BASE_URL` from the environment or `infra/.env` — no need
to `curl` it separately first) and merges into it: only the regions actually present in
`dist/regions/` are (re)computed (by artifact kind — a region that already has
basemap+terrain live and only had contours added here keeps all three, not just the one
just built), everything else in the base carries over untouched. `--base <path-or-url>`
does the same against an arbitrary manifest, for anything that isn't the live one. Add
`--prune` to also drop base regions whose id is no longer in `regions.json` — a
deliberate unpublish, never implicit.

**Also pass `--only <regex>` whenever `dist/` holds more than this run's own output** —
which, in practice, is most of the time: an incrementally-built catalogue's `dist/`
accumulates scratch from unrelated regions across sessions. Without it, a single corrupt
archive *anywhere* in `dist/regions/` — even one this run never touched — trips the
fails-closed check below and blocks publishing everything, not just its own region. Hit
for real: a stray corrupt `austria-contours.pmtiles` left over from an earlier run
blocked an unrelated Scotland/Wales/England publish (2026-09) until `--only` existed.

```sh
./scripts/build-manifest.sh --base-live --only '^lochaber$'
```

`upload.sh` deliberately uploads the manifest **last**: a manifest listing artifacts that
aren't in the bucket yet would offer the user a download that 404s.

### Guards against publishing something broken

The first three exist because the corresponding failure actually happened during the
Montenegro build (2026-08-23); the fourth, during the Montenegro *contours* addition and
the England/Scotland/Wales split (2026-09-04):

- **Extraction is atomic.** `build-region.sh` extracts to `<name>.building`, runs
  `pmtiles verify`, and only then renames. An interrupted `pmtiles extract` leaves a file
  of exactly the right *size* whose header is all zeros — it looks fine in `ls` and only
  fails on "magic number not detected".

  One valid kind of archive fails `verify` too: a sparse cutout. `pmtiles extract` writes
  the zoom range it was *asked* for into the header, and a small region can hold tiles at
  only some of those zooms, which `verify` rejects (`header MaxZoom=15 does not match max
  tile z 12`). That stopped `monaco-terrain-features` on the 2026-09-23 run. Such a cutout
  is now accepted only if a copy, with its header narrowed to the zooms it actually holds,
  passes every `verify` check. The published file keeps its header, because the app reads
  each source's zoom range from it, and a narrowed one would overzoom coarse neighbouring
  features at high zoom. A failure now also prints `verify`'s own reason.
- **The manifest fails closed.** `build-manifest.sh` aborts if it can't read an archive's
  PMTiles header, rather than recording `zNone-None` and carrying on. That is precisely
  what it did for the corrupt terrain file, one command away from publishing it.
- **`upload.sh` refuses to unpublish.** `dist/` is disposable scratch; one `rm -rf` and
  the next manifest silently delists every region that wasn't rebuilt, orphaning its
  archives in the bucket. The uploader diffs against the published manifest and stops.
  Override with `ALLOW_UNPUBLISH=1` when a delist is genuinely intended.
- **`--base` merges by artifact kind, not by whole region.** The first version of this
  merge replaced a base region's entire artifact list with whatever this run rebuilt —
  which for a contours-only rebuild of an already-published region meant silently
  dropping its basemap and terrain from the manifest. Caught in testing before it was
  ever uploaded, not after. `--base` now unions artifacts by kind, so rebuilding one kind
  never deletes the others.

Source extracts are cached in `infra/.cache/osm` (gitignored) and downloaded with retry
and resume — Geofabrik drops connections, and a bare `curl` gave up on the first blip
partway through a 320 MB transfer. Running peaks then places re-downloads nothing.

Measured sizes (2026-08-21/22), useful for choosing maxzooms:

| Region | area | basemap | terrain | contours |
|---|---|---|---|---|
| lochaber | 0.6 sq° | z13 → 4.9 MB, z14 → 8.4 MB, **z15 → 14 MB** | z11 → 18 MB | z11–14 → 21 MB |
| switzerland | 9 sq° | z15 → 980 MB | z11 → 269 MB | untested |
| montenegro | 3.6 sq° | z15 → 113 MB | z11 → 67 MB | z11–14 → see below |
| scotland | 51 sq° | z12 → 84 MB, z13 → 175 MB | z10 → 107 MB, z11 → 340 MB, z12 → 1.1 GB | untested, expect large |

Size scales with area, so dry-run (`build-region.sh <id> --dry-run`) before committing to
a large one. Contours are the slowest step by far: the intermediate GeoJSON is roughly
300 MB per square degree before tiling.

Copernicus only publishes DEM tiles for cells containing land, so an all-ocean cell 404s.
`build-contours.sh` checks availability up front and prints which cells were skipped —
Montenegro legitimately skips N41/E018 (open Adriatic). A missing *land* tile would leave
a silent hole in the contours, so this is reported rather than left to a buried GDAL
warning.

Raster terrain grows far faster per zoom level than the vector basemap — hence the
different default ceilings (`REGION_BASEMAP_MAXZOOM`, `REGION_TERRAIN_MAXZOOM`).

**A basemap capped below z15 comes with a network file.** The app's router reads z15, so a
region with `basemapMaxzoom` 13 or 14 also gets `<id>-network-1.pmtiles`: the zooms its
basemap lacks, holding only the lines and tags the router reads. The build downloads the
whole cut and reduces it, so it needs that much free space under `TMPDIR` for a while
(Belgium: 739 MB fetched, 85 MB kept, one minute; the 19 capped regions fetch at least
15 GB between them). On its own:

```sh
./scripts/build-region.sh belgium --only=network,access
```

**Basemap defaults to z15, not z13.** Paths carry `min_zoom: 14` in the Protomaps schema,
so a z13 cutout generalises almost all of them away — decoding a z13 tile over Ben Nevis
turned up exactly one path feature. On a walking map that is the wrong thing to drop, and
the extra detail is cheap (4.9 MB → 14 MB for Lochaber). z15 is also the source archive's
own maximum.

## Peak prominence

`build-peaks.sh` computes topographic prominence per region bbox and writes it as `prom`;
the app's zoom filter ranks on that. The scoring is Go, `scripts/tools/cmd/compute-prominence`,
compiled from the working copy on every run (so it needs `go` on PATH, nothing else).

It is a port of `compute-prominence.py`, which needed numpy and scipy in a venv, and it
was checked against it rather than assumed equal (2026-09-25): `--regions` over Scotland,
Montenegro, Switzerland and Liechtenstein (inside Switzerland's box, so the overwrite
order is exercised) plus an all-ocean region with no DEM, and single-DEM runs at
downsample 1, 3 and 4 and steps 7.5, 10 and 20 — output files, stdout and stderr
byte-identical in every case. The one algorithmic change is that the level-set
components live in a union-find rather than being relabelled at every threshold: the
same components at every threshold, so the same merges, but each cell is added once
rather than once per threshold: that four-region run took 8.8 s against the Python's 31 s
with every DEM already cached.

Why not elevation: at `ele >= 1000 m` Montenegro carries 268x Scotland's peaks per square
degree, so a threshold readable in one is an unreadable wall in the other. On prominence
the same comparison is 2.8x. It also separates a massif — Bobotov Kuk scores 1457 m
against Savin kuk's 81 m though they stand 2523 m and 2313 m.

Accuracy was checked against published figures rather than assumed: median error 19 m
across ten well-known Scottish summits, inside the 20 m quantisation step. Read
the notes at the top of `scripts/tools/cmd/compute-prominence/main.go` (carried over
from `compute-prominence.py`'s docstring) before treating any value as authoritative — notably,
the highest peak in a bbox is over-ranked when the true high ground belongs to a peak
outside the OSM extract (Montenegro's box clips higher Albanian terrain).

The whole catalogue is one pass. `compute-prominence --regions` reads the peaks once,
fetches each region's DEM (`PROM_FETCH_WORKERS` at a time, up to 3 and sized to the
host's memory) and scores the
regions smallest bbox first, so a larger region's value overwrites a smaller overlapping
one's. It used to be re-run per region, re-parsing and rewriting every peak each time —
3.3 s and 1.1 GB per region at Europe scale (658 k features), 184 times over. The output is
byte-identical to that loop's: checked 2026-09-23 on overlapping Balkan and northern
England regions, a nested box and an equal-area tie, against the same DEMs. Memory is one
region's 90 m raster and its union-find, ~9.1 bytes a pixel (1.30 GB for Scotland's 143
Mpx; the Python was 1.35 GB, and 1.94 GB before that), budgeted at 9.5, so the largest
bbox sets the floor: svalbard-janmayen's 712 Mpx is ~6.3 GB on
its own, before the fetches running ahead (the container's preflight adds those up).

### The DEM fetch is deterministic, and cached

Since 2026-11-18 `fetch-dem.sh` reads Mapterhorn's `planet.pmtiles` (lidar and national
models over GLO-30), pinned by ETag in `lib.sh`; a Mapterhorn republish fails the fetch
until it is re-pinned on purpose. `DEM_SOURCE=glo30` reads Copernicus GLO-30 as below.
Contours, avalanche and summits built from it carry new filenames (`-contours-1`,
`-avalanche-2`, `-peaks-2`) so they reach regions already downloaded. What follows was
written about the GLO-30 path; the cache and the retries apply to both.

**Contours read a finer zoom where lidar allows it.** By default every consumer reads the
coarsest zoom no coarser than 30 m (z11 over Britain and the Alps, ~22 m), which for most
regions is all there is. Where lidar or a fine national model lies under at least half a
contour region's land, `regions.json` gives it `"contourDemZoom": 12` (~11–13 m), and its
contours are traced from that. Measured on england-north-west (2026-11-27): summits 1.3 m
out against 2.4 m, crags and knolls drawn as their own lines, 1.9x the build time, a 29%
bigger file and a 3.8x DEM. That DEM leaves the cache once traced; avalanche and
prominence stay at the rule's zoom. Contours became `-contours-2` with this, for every
region; a region without `contourDemZoom` keeps its lines, and `prune-caches.sh` renames
its `-contours-1` rather than drop it. Which regions qualify is measured, not guessed:

```sh
cd scripts/tools && go run ./cmd/dem-coverage ../../regions.json
```

prints each contour region's share of land under 10 m-or-finer sources, from
Mapterhorn's coverage tiles, and every region where `regions.json` disagrees with the 50%
rule. 40 of the 62 qualified on 2026-11-27; england-south-west (46%) and wales (43%) fell
just short, Scotland (14%) far short.

`fetch-dem.sh` — prominence, contours and avalanche all go through it — used to return a
slightly different DEM every time. GDAL reads a VRT's sources on parallel threads by
default; the Copernicus tiles abut, so at every 1° seam both neighbours write the same
output pixels and whichever thread finishes last wins. Two identical Scotland fetches
differed in 7,843 pixels, all on seams, by up to 53 m; Switzerland by up to 109 m
(2026-09-23). Summit snapping and key cols read those pixels, so a peak near a seam could
change prominence between two builds of identical data. The VRT is now read on one thread,
in sorted tile order, and two fetches are byte-identical. **The first rebuild after this
moves some seam values once** against what is published — the fix taking effect, not a
regression.

It also retries network failures itself, minutes apart (`DEM_RETRY_WAITS`, default
`15 60 180` seconds). This covers two cases:

- **The availability check:** tiles that got no HTTP answer are asked again.
- **The raster read:** a read that fails is run again as a new `gdal_translate`. The
  failure seen is a range request answered 206 with its body cut short, which GDAL treats
  as success and never retries, whatever `GDAL_HTTP_*` says.

The 2026-09-24 global run lost prominence for 12 of 184 regions to exactly these two
failures (nine unanswered probes, three short reads), each a one-off. Only when every
retry fails does a region go without, and nothing partial is ever cached.

One thread is slower on a first fetch (Switzerland at 90 m: 66–70 s before, 156–220 s
now), and two things pay for it:

- **A cache.** GLO-30 is a static dataset, so each clip is kept in `DEM_CACHE_DIR` —
  `infra/.cache/dem` on a laptop, `/work/cache/dem` in the container, empty to disable —
  keyed on bbox and resolution. Rebuilding peaks re-fetches nothing, and the avalanche
  stage reuses the contours stage's 30 m clips for the 36 regions that have both. Clear it
  if Copernicus ever republishes GLO-30. **It costs disk.** Clips are stored
  DEFLATE-compressed, with identical pixels, but land still takes 50–70% of raw:
  ~3.3 MB/sq° at 90 m, against almost nothing for sea (Scotland, mostly sea by area:
  63 MB). The whole catalogue at 90 m is roughly 3–14 GB depending on how much of its
  4,389 sq° is sea. A 30 m clip has nine times the pixels, so caching every contours and
  avalanche region (1,867 sq°) would reach ~55 GB. Set `DEM_CACHE_DIR=` for a run that
  should not keep them.
- **Concurrency.** The prominence pass fetches regions three at a time: three similar
  regions took 70 s together against 146 s one after another, identical DEMs. The
  container's contours stage fetches the next regions' DEMs into the cache while the
  current one traces (`RATMAP_CONTOURS_FETCH_AHEAD`, default 2), so its downloads hide
  behind `gdal_contour`. That is new speed, not just recovered speed: native 30 m fetches
  measured no slower single-threaded (Alsace 139.7 s, against 152.7 s threaded), because
  at full resolution the link's bandwidth is the limit rather than round trips.

A tile check that answers anything but 200 or 404 now fails the fetch. Only a 404 means an
all-ocean cell; a timeout on a coastal tile used to be filed as "not published" too, and
became a silent hole in the DEM that a cache would then have kept.
