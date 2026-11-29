#!/usr/bin/env bash
# Builds sac-global.pmtiles: every OSM way tagged `sac_scale`, carrying the normalized
# grade (t=1..6) and its name. This is the artifact the map colours footpaths from and the
# route planner reports a route's hardest section out of.
#
# It exists because the basemap does not carry the tag: decoding a z15 tile of
# scotland-basemap.pmtiles over the Ben Nevis Mountain Path (2026-09-06) gives exactly
# `kind, kind_detail, min_zoom, name, sort_rank`. Protomaps has no room for a hiking tag in
# a general-purpose road schema, so this is ours — same shape as peaks-global.pmtiles,
# which exists for the same reason (C6).
#
# Global build, per-region delivery: build-region.sh cuts each region's `<id>-sac.pmtiles`
# out of this file with `pmtiles extract`, exactly as it does for the basemap and terrain.
# A grade that only shows up online would be worse than none — the phone that needs it is
# the one with no signal.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_cmd osmium
require_cmd tippecanoe
require_cmd go

# Space-separated .osm.pbf URLs, same convention (and same cache) as build-peaks.sh.
# Defaults to the union of every region's `osmExtract`, so a newly published region gets
# grades without anyone remembering to widen this.
SAC_SOURCE_URLS="${SAC_SOURCE_URLS:-$(go_run region-osm-sources)}"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

# The normalizer is Go (tools/cmd/normalize-sac), the port of normalize-sac.py: the same
# grades, the same features kept and dropped, the same report. Built from this checkout
# (lib.sh).
echo "==> building normalize-sac"
NORMALIZE_SAC_BIN="$(go_tool normalize-sac "$WORK_DIR")"
CHECK_OUTPUT_BIN="$(go_tool check-output "$WORK_DIR")"

# The parser earns a test of its own: `sac_scale` is a documented enum that in practice
# carries 184 distinct values, and the difference between reading "T2-T3" as 3 and
# discarding it is a graded path silently vanishing from the map.
"$NORMALIZE_SAC_BIN" --self-test

# Ways only. `sac_scale` on a node or a relation is a tagging error — the scale describes a
# stretch of path — and either would export as geometry the app cannot draw as a band or
# match a route against.
SAC_FILTER="w/sac_scale"

filtered_pbfs=()
i=0
for url in $SAC_SOURCE_URLS; do
  i=$((i + 1))
  echo "Source: $url"
  src="$(cached_osm_extract "$url")"
  # Filtered from the subset all five OSM stages share (lib.sh), not the whole extract.
  src="$(osm_subset "$src" $SAC_FILTER)"

  filtered="$WORK_DIR/filtered-$i.osm.pbf"
  osmium tags-filter "$src" $SAC_FILTER -o "$filtered" --overwrite
  filtered_pbfs+=("$filtered")
done

# Export each filtered extract separately and concatenate the line-delimited GeoJSON,
# rather than `osmium merge`-ing the PBFs into one first.
#
# The merge is what killed the first planet run of the sibling paths build (2026-09-08):
# it exits with "Way ID twice in input. Maybe you are using a history or change file?".
# The continents are pinned to *dated* Geofabrik snapshots and those dates are resolved
# per continent — europe-260823 alongside north-america-260824 in that run — because they
# do not all rebuild at the same hour. A way crossing a continent seam therefore appears
# in two files with two different versions, which is a history file, and `osmium merge`
# says so (its own `-H` flag exists to silence exactly that warning). Nothing downstream
# can read it. This build survived the same structure by luck: with ~921 k graded ways
# worldwide, none happened to sit on a seam.
#
# Concatenating the exports sidesteps it, and drops a full extra copy of the merged PBF
# from the working set. `-a id` carries the OSM way id through so normalize-sac can
# drop a way it has already seen — a set of ids at this scale is affordable. The paths
# build cannot afford that and does not do it; see build-paths.sh.
#
# Line-delimited so every stage below streams, as in build-peaks.sh. `-x
# print_record_separator=false` drops the RFC8142 RS byte, leaving plain JSON per line.
: > "$WORK_DIR/sac.geojsonl"
for pbf in "${filtered_pbfs[@]}"; do
  osmium export "$pbf" -o "$WORK_DIR/part.geojsonl" \
    -f geojsonseq -x print_record_separator=false --overwrite -a id
  cat "$WORK_DIR/part.geojsonl" >> "$WORK_DIR/sac.geojsonl"
  rm -f "$WORK_DIR/part.geojsonl"
done

# Free text in, integer 1-6 out — see tools/cmd/normalize-sac. Anything it cannot read is
# dropped and counted, never guessed at.
"$NORMALIZE_SAC_BIN" "$WORK_DIR/sac.geojsonl" "$WORK_DIR/sac-final.geojsonl"

# Grade regression check, in the same spirit as build-peaks.sh's elevation assertions: a
# parser or schema change that silently mis-reads `sac_scale` should fail here, not be
# discovered by someone who followed a blue line onto the Aonach Eagach.
#
# Each expected value was read out of a real build's output (Scotland + Montenegro,
# 2026-09-06) rather than from a guidebook — what the pipeline must preserve is what OSM
# says. A named path is usually several ways of differing grade, so the assertion is on
# the *hardest* way carrying that name, which is also the number the app reports.
# Expected grades and the always-on check are in tools/cmd/check-output: the named paths'
# hardest grades, and more than one grade across the whole build — a single grade means
# the parser has collapsed the scale, which would otherwise ship as a uniformly-coloured
# map.
"$CHECK_OUTPUT_BIN" sac "$WORK_DIR/sac-final.geojsonl"

OUT="$DIST_DIR/sac-global.pmtiles"

# -Z12: the app never draws this below z12 (a region's own layers are suppressed at low
# zoom, and a grade band with no visible path under it annotates nothing), so lower zooms
# would be bytes on a phone for pixels nobody sees.
#
# -z15: the basemap's own ceiling, and the zoom the route sampler reads at. Paths carry
# min_zoom 14 in the Protomaps schema, so below z15 the network the grades are matched
# against is already generalised.
# One progress line per tile writes a 177 MB log on a planet run (measured 2026-09-08) —
# into /work/logs *and* through docker's json-file driver, for a stage whose progress a
# human reads about twice. `--progress-interval` costs no time (12.71 s with full progress
# against 12.74 s with none, on the same input), so this is about the log, not the clock:
# a line every 10 s still answers "is it alive and where is it", at about 60 kB for a
# five-hour stage instead of 177 MB.
# -t: tippecanoe writes its temp files to /tmp whatever TMPDIR says, which in the
# image is the container's own layer, not /work. See build-paths.sh.
#
# Tiled in the work directory and moved into dist/ after, as every other stage is: see
# move_into_dist in lib.sh. This was the one left writing to OUT directly, and the
# 2026-11-28 global run, the first to rebuild it over an existing archive, failed here at
# once with "tippecanoe: async: file is not a database". tippecanoe opens a SQLite
# database at the output path; --force unlinks the path first but never checks that it
# worked, and when it doesn't, the old PMTiles archive is what it opens. That is the only
# way to get the message (reproduced: a rebuild over an archive works, the same rebuild
# in a directory that refuses the unlink fails like this). In the work directory there is
# nothing to unlink. Should dist/ still refuse to let the archive be replaced, the move
# fails with mv's own error, naming the file. A failed or killed build also no longer
# leaves a half-written file at OUT.
tippecanoe -o "$WORK_DIR/sac-global.pmtiles" -t "$WORK_DIR" -Z12 -z15 \
  --include=t --include=name \
  -l sac -n "ratmap SAC grades" \
  --drop-densest-as-needed --progress-interval=10 --force \
  "$WORK_DIR/sac-final.geojsonl"
move_into_dist "$WORK_DIR/sac-global.pmtiles" "$OUT"

pmtiles show "$OUT"
echo "Built $OUT"
echo
echo "Next:"
echo "  ./scripts/build-region.sh <region-id>   # cuts <id>-sac.pmtiles out of this"
echo "  ./scripts/build-manifest.sh --base-live"
echo "  ./scripts/upload.sh"
