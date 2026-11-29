#!/usr/bin/env bash
# Builds peaks-global.pmtiles: natural=peak|volcano|saddle + mountain_pass=yes, keeping
# name/ele/prominence/wikidata. Needed because Protomaps v4 dropped elevation from its own
# peaks (C6) — this is ours.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_cmd osmium
require_cmd tippecanoe
# Up front, not where compute-prominence is built: that is after the OSM filtering, which
# is hours into a planet run.
require_cmd go

# Space-separated .osm.pbf URLs to build from; each is filtered and exported on its own.
#
# For a real global peaks-global.pmtiles, override with Geofabrik's continent extracts —
# that's tens of GB combined and will take a long time, run it somewhere with disk and
# bandwidth to spare:
#   export PEAKS_SOURCE_URLS="
#     https://download.geofabrik.de/africa-latest.osm.pbf
#     https://download.geofabrik.de/antarctica-latest.osm.pbf
#     https://download.geofabrik.de/asia-latest.osm.pbf
#     https://download.geofabrik.de/australia-oceania-latest.osm.pbf
#     https://download.geofabrik.de/central-america-latest.osm.pbf
#     https://download.geofabrik.de/europe-latest.osm.pbf
#     https://download.geofabrik.de/north-america-latest.osm.pbf
#     https://download.geofabrik.de/south-america-latest.osm.pbf
#   "
# Defaults to the union of every region's `osmExtract` in regions.json, so publishing a
# region automatically gives it summits rather than silently shipping a map with none.
PEAKS_SOURCE_URLS="${PEAKS_SOURCE_URLS:-$(go_run region-osm-sources)}"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

# Every step below that is not osmium, GDAL or tippecanoe is Go, in tools/cmd: the ports
# of normalize-peaks.py, compute-prominence.py, prepare-peak-tiles.py and
# check-peak-tiles.py, each giving the features, report and verdict its Python did, and
# of the checks and header read this script used to run as inline Python.
# Built here, before any of the work, from this checkout (lib.sh): a checkout that does
# not compile fails in the first second rather than after hours of prominence scoring.
echo "==> building the peaks tools"
NORMALIZE_PEAKS_BIN="$(go_tool normalize-peaks "$WORK_DIR")"
PROM_BIN="$(go_tool compute-prominence "$WORK_DIR")"
PREPARE_PEAK_TILES_BIN="$(go_tool prepare-peak-tiles "$WORK_DIR")"
CHECK_PEAK_TILES_BIN="$(go_tool check-peak-tiles "$WORK_DIR")"
CHECK_OUTPUT_BIN="$(go_tool check-output "$WORK_DIR")"
PMTILES_HEADER_BIN="$(go_tool pmtiles-header "$WORK_DIR")"

PEAKS_FILTER="n/natural=peak,volcano,saddle n/mountain_pass=yes"

filtered_pbfs=()
i=0
for url in $PEAKS_SOURCE_URLS; do
  i=$((i + 1))
  echo "Source: $url"
  # Cached outside WORK_DIR so a rerun (or the places build) costs no re-download.
  src="$(cached_osm_extract "$url")"
  # Filtered from the subset all five OSM stages share (lib.sh), not the whole extract.
  src="$(osm_subset "$src" $PEAKS_FILTER)"

  filtered="$WORK_DIR/filtered-$i.osm.pbf"
  osmium tags-filter "$src" $PEAKS_FILTER -o "$filtered" --overwrite
  filtered_pbfs+=("$filtered")
done

# munro=yes lives on the same natural=peak nodes the filter above already keeps in full
# (osmium tags-filter keeps every tag on a matching object, it doesn't project down to the
# filter tags), so no extra filter expression is needed here — normalize-peaks reads it
# straight off the export.
#
# Each filtered extract is exported on its own and the exports concatenated, not
# `osmium merge`d into one PBF first: the continent-seam trap build-sac.sh describes. The
# continents are dated snapshots resolved separately (asia-261126 beside europe-261127),
# so a node on a seam that was edited in between is in two files at two versions. The
# merge passes that through as a history file, and `osmium export` refuses it: "Node ID
# twice in input". That stopped the 2026-11-28 global run's peaks stage, after the
# planet's peaks had built this way on earlier snapshots by luck. normalize-peaks drops
# the second copy by `@id`, which `-a id` writes.
#
# Line-delimited, not a single GeoJSON document: at planet scale this file is ~1.2 M
# features and every consumer below streams it instead of loading it whole. `-f` is
# explicit because osmium doesn't infer the format from a .geojsonl suffix, and
# `print_record_separator=false` drops the RFC8142 RS byte so each line is plain JSON.
: > "$WORK_DIR/peaks.geojsonl"
for pbf in "${filtered_pbfs[@]}"; do
  osmium export "$pbf" -o "$WORK_DIR/part.geojsonl" \
    -f geojsonseq -x print_record_separator=false --overwrite -a id
  cat "$WORK_DIR/part.geojsonl" >> "$WORK_DIR/peaks.geojsonl"
  rm -f "$WORK_DIR/part.geojsonl"
done

# Clean the free-text OSM `ele` into a real number before tiling — see
# tools/cmd/normalize-peaks.
"$NORMALIZE_PEAKS_BIN" \
  "$WORK_DIR/peaks.geojsonl" "$WORK_DIR/peaks-normalized.geojsonl"

# Compute topographic prominence from the DEM, per region bbox.
#
# This is what the zoom filter ranks on. Absolute elevation encodes an assumption about
# local terrain and does not travel: at ele>=1000 m Montenegro carries 268x Scotland's
# peaks per square degree, so a threshold tuned on one is meaningless on the other. On
# prominence the same comparison is 2.8x — which is a real difference in how mountainous
# the two places are, not an artefact of the measure. OSM's own `prominence` tag is far
# too sparse to use, so it is derived here.
#
# Peaks outside every region bbox keep no `prom` and fall back to elevation in the app.
SCRIPT_DIR_PK="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# tools/cmd/compute-prominence, built at the top of this script.

# 90 m rather than the DEM's native 30 m: GDAL serves it straight from the COG overviews,
# and Scotland at 30 m would be a 2.7 GB raster for no gain — prominence of a *notable*
# peak is not a 30 m-scale quantity.
PROM_RES="${PROM_DEM_RES:-0.000833333}"

# How many DEM fetches run ahead of the scorer. Each is a gdal_translate whose block
# cache fetch-dem.sh caps at 512 MB, plus the image's VSI cache: ~1.25 GB at most
# (docker/README.md's table). They sit alongside the region being scored, which is itself
# the larger allocation on a big region, so this is the knob the preflight tells anyone
# short of memory to turn down — and now the one it no longer has to, because three is
# what a roomy box gets and a small one sizes itself down.
PROM_FETCH_WORKERS="${PROM_FETCH_WORKERS:-$(workers_for_budget 1.25 3)}"

# The whole catalogue in one run: the peaks are read once, each region's DEM is fetched
# (fetch-dem.sh, cached in DEM_CACHE_DIR) PROM_FETCH_WORKERS at a time, and the regions are
# scored smallest bbox first so a larger region overwrites a smaller overlapping one. This
# used to be a loop here that re-ran the script — and re-parsed every peak — once per
# region; the ordering rule and its reasons now live in compute-prominence's
# runRegions(). A region with no DEM keeps no prominence and is listed at the end.
"$PROM_BIN" \
  --regions "$INFRA_DIR/regions.json" \
  --fetch-dem "$SCRIPT_DIR_PK/fetch-dem.sh" \
  --res "$PROM_RES" \
  --work-dir "$WORK_DIR" \
  --fetch-workers "$PROM_FETCH_WORKERS" \
  --step "${PROM_STEP:-20}" --downsample 1 \
  "$WORK_DIR/peaks-normalized.geojsonl" "$WORK_DIR/peaks-final.geojsonl"

# Elevation regression check (plan §4 Phase 1 acceptance): a schema or parsing change that
# silently breaks `ele` should fail the build here, not be discovered on a mountain.
# Only asserts summits actually present in the sources being built.
# The expected elevations are read out of a real build's output before being asserted,
# not taken from a guidebook — OSM's `ele` is what the pipeline must preserve, and it does
# not always match the published height (Zla Kolata is tagged 2535, commonly cited as
# 2534). Matched on name prefix: OSM often carries a multilingual name for a summit. See
# tools/cmd/check-output.
"$CHECK_OUTPUT_BIN" peaks "$WORK_DIR/peaks-final.geojsonl"

# Munro count assertion (C19, same standard as the elevation check above): 282, the SMC's
# current published count, verified directly against taginfo's munro=yes usage count
# (2026-09-11) rather than taken from a guidebook. A rebuild that silently drops munros —
# a changed osmium filter, a broken tag passthrough — fails here, not on someone's phone.
"$CHECK_OUTPUT_BIN" munros "$WORK_DIR/peaks-final.geojsonl"

OUT="$DIST_DIR/peaks-global.pmtiles"
# Built in the work directory and moved to OUT only once every check below has passed: a
# failed check used to leave the archive at OUT, and build-global.sh's peaks stage skips
# when OUT exists — so the next run called it "already built" and cut regions from it
# unchecked. The work directory rather than beside OUT for tippecanoe's sake: see
# move_into_dist in lib.sh. Still ending in .pmtiles, since tippecanoe and pmtiles both
# pick the format by extension (anything else is written as MBTiles).
PARTIAL="$WORK_DIR/peaks-global.pmtiles"

# Only peaks the app can draw: tippecanoe loses some without a word, beyond Web Mercator's
# edge and on a rounding tie at a tile edge (181 and 1 of them on the planet, 2026-09-25).
# prepare-peak-tiles leaves the first out and moves the second 1 cm, and says so. The
# places database still has every peak, from its own copy.
"$PREPARE_PEAK_TILES_BIN" \
  "$WORK_DIR/peaks-final.geojsonl" "$WORK_DIR/peaks-tiled.geojsonl"

# `prom` is the computed prominence the app's zoom filter ranks on; `prominence` is OSM's
# own sparse tag, kept for reference. `lists` is the summit-list membership derived in
# normalize-peaks (Phase 3.5, C19).
# `--extend-zooms-if-still-dropping`: `--drop-densest-as-needed` thins even the top zoom
# when a tile is too big, and the top zoom is the complete set — the app overzooms from
# it. Found 2026-09-24 decoding the published archive: "Sandpit Hil" (-0.108, 53.832) is
# missing from its z6 tile and survives only in a neighbour's buffer. This adds zooms
# until nothing needs dropping; the app and build-region.sh both read the top zoom from
# the header, so a deeper archive needs no change anywhere else. The tile check below
# fails the build if anything is still missing.
# -t: tippecanoe writes its temp files to /tmp whatever TMPDIR says, which in the
# image is the container's own layer, not /work. See build-paths.sh.
tippecanoe -o "$PARTIAL" -t "$WORK_DIR" -zg --drop-densest-as-needed --extend-zooms-if-still-dropping \
  --include=name --include=ele --include=prom --include=prominence --include=wikidata \
  --include=lists \
  -l peaks -n "ratmap peaks" --force \
  "$WORK_DIR/peaks-tiled.geojsonl"

# Check the tiles, not only the input: every peak and every Munro at the top zoom. See
# tools/cmd/check-peak-tiles, which on failure also names the peaks that went missing.
#
# A failure keeps the archive and what it was built from, in dist/.peaks-failed/ (dotted,
# so upload.sh never sees it). This step runs after hours of prominence scoring; a failure
# here should be something to look at, not something to reproduce by running it all again.
# To re-check them by hand, from infra/:
#   go build -C scripts/tools -o "$PWD/check-peak-tiles" ./cmd/check-peak-tiles
#   tippecanoe-decode -zZ -ZZ peaks.pmtiles | ./check-peak-tiles peaks.geojsonl peaks.pmtiles Z
MAXZOOM="$(pmtiles show --header-json "$PARTIAL" | "$PMTILES_HEADER_BIN" maxzoom)"
if ! tippecanoe-decode -z"$MAXZOOM" -Z"$MAXZOOM" "$PARTIAL" \
    | "$CHECK_PEAK_TILES_BIN" \
        "$WORK_DIR/peaks-tiled.geojsonl" "$PARTIAL" "$MAXZOOM"; then
  FAILED="$DIST_DIR/.peaks-failed"
  rm -rf "$FAILED"
  mkdir -p "$FAILED"
  mv "$PARTIAL" "$FAILED/peaks.pmtiles"
  mv "$WORK_DIR/peaks-tiled.geojsonl" "$FAILED/peaks.geojsonl"
  echo "  kept for inspection: $FAILED (z$MAXZOOM)" >&2
  exit 1
fi

move_into_dist "$PARTIAL" "$OUT"
pmtiles show "$OUT"
echo "Built $OUT"
