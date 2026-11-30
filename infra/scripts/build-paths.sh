#!/usr/bin/env bash
# Builds paths-global.pmtiles: the walkable network at z12-13 only, where the region
# basemap does not have one.
#
# Why it exists. Protomaps tags paths `min_zoom: 14` and thins them out below that.
# Decoded from a real region archive over Ben Nevis (2026-09-08): the z14 tile holds 2
# path features, the z13 tile 1, the z12 tile none. So at the zoom where a walker is
# still deciding which corrie to head for — and where the SAC grade bands were already
# drawing, since those are our own tiles — the map showed no paths at all. No style
# change can draw geometry that is not in the tile.
#
# Deliberately only z12-13. The basemap carries the network from z14 up, with names,
# bridges, tunnels and access tags this does not have; duplicating that would be an order
# of magnitude more bytes to say the same thing. The app draws this below z15 (its z13
# tiles overzoomed through z14) and the basemap from z15, with identical paint on both
# sides of the handoff. z15 because the basemap holds `access=private|no` ways back to
# z15 and this keeps them: see BASEMAP_PATHS_MIN_ZOOM in src/regions/region-layers.ts.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_cmd osmium
require_cmd tippecanoe
require_cmd go

# The reduce step below is Go (tools/cmd/reduce-paths), built once here from this checkout
# (lib.sh) and shared by every continent worker.
TOOLS_DIR="$(mktemp -d)"
trap 'rm -rf "$TOOLS_DIR"' EXIT
echo "==> building reduce-paths"
REDUCE_BIN="$(go_tool reduce-paths "$TOOLS_DIR")"

# Space-separated .osm.pbf URLs, same convention (and same cache) as build-peaks.sh and
# build-sac.sh. Defaults to the union of every region's `osmExtract`.
PATHS_SOURCE_URLS="${PATHS_SOURCE_URLS:-$(go_run region-osm-sources)}"

# Per-continent tilesets, cached between runs. This is the unit of work, and it is what
# makes a stage that runs for hours survivable: the first planet attempt spent 29 minutes
# filtering and then died in a single global tippecanoe, with nothing to show for it.
#
# Keyed on the *pinned* source basename (europe-260823, not europe-latest), so when the
# pin moves the key moves with it and the tileset is rebuilt — the same invalidation rule
# cached_osm_extract uses for the extracts themselves. Sits in CACHE_ROOT (lib.sh), which
# on the container is the /work volume rather than the container's own disk.
PATHS_TILE_CACHE="${PATHS_TILE_CACHE:-$CACHE_ROOT/paths-tiles}"
mkdir -p "$PATHS_TILE_CACHE"

# How many continents to tile at once. One by default: tippecanoe already uses every core
# for its own tiling. What parallelism actually buys here is the *serial* stretches — the
# osmium export and the single-threaded reduce below — during which one continent leaves
# the rest of the box idle.
#
# A worker costs 2-3 GB, measured 2026-09-08: `osmium tags-filter` peaks at ~1.9 GB and
# stays there whatever the extract (1.89 GB on 33 MB of Montenegro, 1.96 GB on 310 MB of
# Scotland — it is an id bitmap over OSM's global id space, not a function of the input),
# the reduce step is 17 MB (10 MB since it moved to Go), and tippecanoe went 172 MB to 227 MB for a 4x larger input
# because its sort is disk-backed. So the default of 3 is ~9 GB and the limit becomes cpu;
# more than 3 buys little, since only europe, asia and north-america are big enough to be
# worth overlapping.
PATHS_PARALLEL="${PATHS_PARALLEL:-$(workers_for_budget 3 3)}"

# ...but not on a box that cannot hold them. The preflight admits hosts down to 4 GB, and
# a fixed default of 3 would turn this stage from slow into killed there. workers_for_budget
# (lib.sh) budgets 3 GB a worker against the memory this process can actually see — the
# shared version of the arithmetic this stage used to do for itself, now that every
# parallel stage sizes itself the same way. An explicit PATHS_PARALLEL is still capped by
# it: a number you type is a statement about the work, not about the machine.
PATHS_AFFORDABLE="$(workers_for_budget 3 3)"
if [ "$PATHS_PARALLEL" -gt "$PATHS_AFFORDABLE" ]; then
  echo "Limiting to $PATHS_AFFORDABLE worker(s): $(usable_memory_gb) GB usable," \
       "and a continent costs about 3 GB to tile."
  PATHS_PARALLEL="$PATHS_AFFORDABLE"
fi
echo "Tiling ${PATHS_PARALLEL} continent(s) at a time"

# The walker's network, matching what the router already treats as travelable on foot
# (ROUTABLE_KINDS in src/routes/path-tiles.ts) minus the roads, which the basemap draws at
# every zoom anyway.
PATHS_FILTER="w/highway=path,footway,bridleway,steps,track"

# --simplification=8 is half a screen pixel at both zooms this archive holds — at z13 a
# tile unit is 0.67 m and a CSS pixel about 11 m of ground, at z12 it is 1.33 m against
# 22 m — so it is invisible and it is not free: measured on Scotland (2026-09-08), 18 MB
# at the default 1, 13 MB at 8, for 372,205 ways.
#
# --drop-densest-as-needed thins a tile that would exceed the size limit, which in
# practice means some urban footways at z12. That is the right place to lose detail on a
# map for hills, and the same mechanism the basemap itself uses.
#
# One progress line per tile writes a 177 MB log on a planet run (measured 2026-09-08) —
# into /work/logs *and* through docker's json-file driver, for a stage whose progress a
# human reads about twice. `--progress-interval` costs no time (12.71 s with full progress
# against 12.74 s with none, on the same input), so this is about the log, not the clock.
tile_one_source() {
  local url="$1" src key out building work
  # Explicit: this runs as `tile_one_source ... || true` and in the background, where
  # set -e does not reach, and a failed download must not go on to tile nothing.
  src="$(cached_osm_extract "$url")" || return 1
  key="$(basename "${src%.osm.pbf}")"
  out="$PATHS_TILE_CACHE/$key-paths.pmtiles"
  # Still ends in .pmtiles, deliberately: tippecanoe and tile-join both choose their
  # output *format* from the extension, so the obvious "$out.building" quietly writes an
  # MBTiles file that then fails `pmtiles verify` for a reason that has nothing to do with
  # the data. The leading dot keeps it out of the way instead.
  building="$PATHS_TILE_CACHE/.$key-paths.building.pmtiles"

  if [ -s "$out" ]; then
    echo "  $key: cached tileset ($(du -h "$out" | cut -f1))"
    return 0
  fi

  # Per-source scratch, removed as soon as its tileset exists. The old shape built one
  # concatenated GeoJSON of the entire planet — tens of GB live at once; this never holds
  # more than one continent's worth.
  work="$(mktemp -d)"

  # Filtered from the subset all five OSM stages share (lib.sh), not the whole extract —
  # asked for only here, past the cache check, so a cached tileset costs no subset. The
  # tileset key above stays the extract's own name either way.
  local subset
  subset="$(osm_subset "$src" $PATHS_FILTER)"
  osmium tags-filter "$subset" $PATHS_FILTER -o "$work/filtered.osm.pbf" --overwrite

  # Lines only. tags-filter carries each way's tagged nodes along with it (gates, stiles,
  # crossings), and osmium exports a closed way as an area as well as a line; the reduce
  # below keeps only the lines, so emitting the rest was writing features to throw them
  # away — 86,842 of 459,047 for Scotland, with the reduce's output byte-identical either
  # way (2026-09-23).
  osmium export "$work/filtered.osm.pbf" -o "$work/raw.geojsonl" \
    -f geojsonseq -x print_record_separator=false --overwrite \
    --geometry-types=linestring
  rm -f "$work/filtered.osm.pbf"

  reduce_to_path_properties "$work/raw.geojsonl" "$work/final.geojsonl" "$key"
  rm -f "$work/raw.geojsonl"

  # -t: tippecanoe puts its temp files in /tmp whatever TMPDIR says (main.cpp), which in
  # the image is the container's own layer rather than /work. Here they sit with the rest
  # of this worker's scratch, where the disk budget below counts them.
  tippecanoe -o "$building" -t "$work" -Z12 -z13 \
    --include=kind --include=kind_detail \
    -l paths -n "ratmap low-zoom paths" \
    --simplification=8 --drop-densest-as-needed --progress-interval=10 --force \
    "$work/final.geojsonl"

  rm -rf "$work"

  # Same rule as build-region.sh: nothing appears under its real name until it has been
  # verified, or an interrupted run leaves a plausibly-sized file with a zeroed header
  # that the next run happily adopts as "cached".
  if ! pmtiles verify "$building" >/dev/null 2>&1; then
    echo "  $key: FAILED verification — not a valid PMTiles archive" >&2
    rm -f "$building"
    return 1
  fi
  mv "$building" "$out"
  echo "  $key: built $(du -h "$out" | cut -f1)"
}

# Reduce to the two properties the style actually reads, under **Protomaps' own names**.
# `kind_detail` rather than something of our own so one set of paint expressions can drive
# both this source and the basemap's `roads` layer (see addPathLayers in
# src/regions/region-layers.ts) — the handoff at z15 has to be invisible, and the surest
# way to make two layers look identical is to give them the same expressions.
#
# Every walkable way on the planet passes through here, ~85 M of them, which is why it is
# Go: the Python it replaces rewrote Scotland's 372 k ways in 3.5 s and this does it in
# 1.4 s, keeping the same features and tiling to identical tiles (2026-09-25). What it
# keeps and how it writes them is in tools/cmd/reduce-paths/main.go.
reduce_to_path_properties() {
  "$REDUCE_BIN" "$1" "$2" "$3"
}

LOG_DIR_PATHS="${RATMAP_WORK:-$INFRA_DIR}/logs"
mkdir -p "$LOG_DIR_PATHS"

# Joined in the order the sources were given, whatever order they are tiled in: tile-join
# merges a seam tile's features in input order, so this keeps the output independent of
# the scheduling below.
tilesets=()
for url in $PATHS_SOURCE_URLS; do
  key="$(basename "${url%.osm.pbf}")"
  tilesets+=("$PATHS_TILE_CACHE/$key-paths.pmtiles")
done

# Scratch one continent needs, in MB, judged by its extract. A worker's files peak at about
# 0.8x the extract — Scotland, 2026-11-04: from a 310 MB extract, 132 MB of export beside
# 130 MB of reduced GeoJSON, then that beside 123 MB of tippecanoe temp — counted as 1x
# for headroom. 0 for a continent already tiled, whose worker only checks the cache, and
# for one not downloaded yet, which leaves nothing to go on.
scratch_mb() {
  local url="$1" key extract
  key="$(basename "${url%.osm.pbf}")"
  extract="$OSM_CACHE_DIR/$(basename "${url%%\?*}")"
  if [ -s "$PATHS_TILE_CACHE/$key-paths.pmtiles" ] || [ ! -s "$extract" ]; then
    echo 0
  else
    echo $(( $(wc -c < "$extract") / 1048576 ))
  fi
}

if [ "$PATHS_PARALLEL" -le 1 ]; then
  for url in $PATHS_SOURCE_URLS; do
    echo "Source: $url"
    tile_one_source "$url" || true
  done
else
  # Largest first, starting the next as soon as a worker finishes rather than in batches.
  # Batches of three in the order Geofabrik lists them never ran asia, europe and
  # north-america together — 71 of the 85 GB — so the stage took about as long as those
  # three back to back. Largest first, the rest fit in around europe.
  #
  # Bounded by disk as well as by workers: those three at once need ~57 GB of scratch
  # (scaled from Scotland above), against a /work floor of 65 GB that also holds the
  # caches. So a continent starts only while the scratch of everything running, its own
  # included, fits in what was free when the stage began; one that does not waits, and a
  # smaller one goes ahead of it. Whatever is first always starts, so a continent larger
  # than the budget still gets built, alone, as it would serially.
  #
  # Measured where mktemp actually puts a worker's scratch, rather than at TMPDIR: macOS's
  # mktemp -d does not always go there.
  probe="$(mktemp -d)"
  PATHS_SCRATCH_MB="${PATHS_SCRATCH_MB:-$(df -Pk "$probe" | awk 'NR==2 {print int($4 / 1024)}')}"
  echo "Scratch budget: $((PATHS_SCRATCH_MB / 1024)) GB, free beside $probe"
  rmdir "$probe"

  queue=()
  queue_mb=()
  while read -r mb url; do
    queue+=("$url")
    queue_mb+=("$mb")
  done < <(for url in $PATHS_SOURCE_URLS; do echo "$(scratch_mb "$url") $url"; done | sort -k1,1nr)

  pids=()
  pids_mb=()
  held_mb=0
  while [ "${#queue[@]}" -gt 0 ] || [ "${#pids[@]}" -gt 0 ]; do
    # Reap whatever has finished and give back its scratch. From bash's own job table, not
    # kill -0, which a reused pid would answer. Exit codes are not looked at: the artifact
    # check below is what decides.
    running_now=" $(jobs -rp | tr '\n' ' ') "
    still=()
    still_mb=()
    for i in "${!pids[@]}"; do
      if [[ "$running_now" == *" ${pids[$i]} "* ]]; then
        still+=("${pids[$i]}")
        still_mb+=("${pids_mb[$i]}")
      else
        wait "${pids[$i]}" || true
        held_mb=$((held_mb - pids_mb[i]))
      fi
    done
    pids=("${still[@]}")
    pids_mb=("${still_mb[@]}")

    waiting=()
    waiting_mb=()
    for i in "${!queue[@]}"; do
      url="${queue[$i]}"
      mb="${queue_mb[$i]}"
      if [ "${#pids[@]}" -lt "$PATHS_PARALLEL" ] &&
         { [ "${#pids[@]}" -eq 0 ] || [ $((held_mb + mb)) -le "$PATHS_SCRATCH_MB" ]; }; then
        # Each worker's output to its own log: several at once would interleave line by
        # line into one unreadable stream. Same idiom as the contours stage in
        # build-global.sh.
        key="$(basename "${url%.osm.pbf}")"
        echo "Source: $url (~$mb MB scratch; log: $LOG_DIR_PATHS/paths-$key.log)"
        tile_one_source "$url" > "$LOG_DIR_PATHS/paths-$key.log" 2>&1 &
        pids+=("$!")
        pids_mb+=("$mb")
        held_mb=$((held_mb + mb))
      else
        waiting+=("$url")
        waiting_mb+=("$mb")
      fi
    done
    queue=("${waiting[@]}")
    queue_mb=("${waiting_mb[@]}")

    if [ "${#pids[@]}" -gt 0 ]; then
      sleep 5
    fi
  done
fi

# Checked on the artifacts rather than on worker exit codes: with several running in the
# background a lost exit status is easy and a missing continent is not — and this same
# check is what makes a resumed run correct, since a tileset that is present was verified
# before it got its name.
missing=()
for tileset in "${tilesets[@]}"; do
  if [ -s "$tileset" ]; then
    # A one-line result per continent reaches the stage log even when the detail went to
    # a worker log — the same split the contours stage uses. Without it, the parallel
    # default would make a multi-hour stage look like it was doing nothing at all.
    echo "  $(basename "$tileset" .pmtiles): $(du -h "$tileset" | cut -f1)"
  else
    missing+=("$(basename "$tileset")")
  fi
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo >&2
  echo "FAILED: ${#missing[@]} continent tileset(s) missing: ${missing[*]}" >&2
  echo "  Their logs are in $LOG_DIR_PATHS. Re-running skips the ones already built." >&2
  exit 1
fi

OUT="$DIST_DIR/paths-global.pmtiles"
# Joined in a scratch directory and moved into dist/ after: tile-join writes PMTiles the
# way tippecanoe does — see move_into_dist in lib.sh. Ends in .pmtiles for the same
# reason as the per-continent temp name above.
JOIN_DIR="$(mktemp -d)"
trap 'rm -rf "$TOOLS_DIR" "$JOIN_DIR"' EXIT
OUT_BUILDING="$JOIN_DIR/paths-global.pmtiles"

# Join the continents into the artifact the regions are cut from.
#
# tile-join merges the features of tiles that appear in more than one input, which at this
# scale is only the tiles a continent boundary runs through — everywhere else each tile
# comes from exactly one continent and is copied through untouched. -pk because the size
# limit was already applied per continent by --drop-densest-as-needed: re-applying it to a
# joined seam tile would drop features for the second time, and a seam is a bad place to
# thin a map on purpose.
echo
echo "Joining ${#tilesets[@]} continent tilesets"
tile-join -o "$OUT_BUILDING" -pk --force \
  -n "ratmap low-zoom paths" \
  -N "The walkable network at z12-13, where the basemap carries none" \
  "${tilesets[@]}"

if ! pmtiles verify "$OUT_BUILDING" >/dev/null 2>&1; then
  echo "FAILED verification: the joined archive is not valid PMTiles" >&2
  exit 1
fi
move_into_dist "$OUT_BUILDING" "$OUT"

pmtiles show "$OUT"
echo "Built $OUT"
echo
echo "Next:"
echo "  ./scripts/build-region.sh <region-id>   # cuts <id>-paths.pmtiles out of this"
echo "  ./scripts/build-manifest.sh --base-live"
echo "  ./scripts/upload.sh"
