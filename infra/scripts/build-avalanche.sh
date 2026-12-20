#!/usr/bin/env bash
# Builds a region's avalanche terrain artifact (Phase 4.6).
#
#   ./build-avalanche.sh <region-id>
#
# Output: dist/regions/<id>/<id>-avalanche-3.pmtiles — a raster pyramid carrying
# R = slope in whole degrees, G = aspect octant, B = runout (0 until Stage B).
#
# **This layer shows avalanche *terrain*, never avalanche *risk*.** Danger is terrain x
# snowpack x weather and this pipeline has one of the three, permanently. See
# plans/avalanche-terrain.md §1 — the naming is a safety property, not a preference.
#
# Source is fetch-dem.sh's DEM (Mapterhorn's terrain; GLO-30 until 2026-11-18), exactly
# like build-contours.sh: only the region's bbox moves, nothing is generated in the
# browser (C14), and no third-party live feed is involved anywhere.
#
# Gated on `"avalanche": true` in regions.json — this is a mountain artifact and building
# it for the whole global catalogue would be CPU and bytes spent on flat ground.
#
# The trailing `-1` in the filename is a **content version**, and it is load-bearing:
# `downloadArtifact` skips an artifact whose filename is already in OPFS
# (src/regions/downloader.ts:355), so a rebuilt file under an unchanged name would never
# reach anyone who already has the region. `-2` is slope from Mapterhorn's DEM instead of
# GLO-30 (fetch-dem.sh, 2026-11-18); `-3` is without the false 60° line along the bbox
# edge (the warp below, 2026-12-20); Stage B's runout channel publishes `-4`.
SCRIPT_DIR="$(dirname "${BASH_SOURCE[0]}")"
source "$SCRIPT_DIR/lib.sh"
require_cmd gdalwarp
require_cmd gdal_translate
require_cmd pmtiles

REGION_ID="${1:?Usage: build-avalanche.sh <region-id>}"
REGIONS_JSON="$INFRA_DIR/regions.json"

require_cmd go

# Zoom floor. Cheap (z8 was 16 kB of the 562 kB Ben Nevis pyramid) and it gives the
# region-wide "where is the steep ground" view before any detail is legible.
ZMIN="${AVALANCHE_MINZOOM:-8}"

# The maximum zoom is a property of the source data, not a preference (constraint A5).
# fetch-dem.sh's DEM is read at the zoom whose pixel is no coarser than 30 m, so 30 m is
# still the resolution to claim — even where the lidar under it is far finer, it reaches
# this pipeline averaged to that pixel. Publishing finer would present interpolation as
# measurement. Web Mercator ground resolution at 512 px tiles is
# 40075017*cos(lat)/(2^z*512), so the cap is latitude-dependent — z11 in Scotland, z12 in
# the Alps and nearer the equator.
if ! REGION_VARS="$(go_run catalog region-vars avalanche "$REGIONS_JSON" "$REGION_ID" "$ZMIN")"; then
  exit 1
fi
eval "$REGION_VARS"

OUT_DIR="$DIST_DIR/regions/$REGION_ID"
mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/$REGION_ID-avalanche-3.pmtiles"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

echo "Region: $REGION_NAME ($REGION_ID)"
echo "  bbox: $BBOX"
if [ "$BOXES" -gt 1 ]; then
  for i in $(seq 1 "$BOXES"); do v="BOX_${i}_BBOX"; echo "    box $i: ${!v}"; done
fi
echo "  zoom $ZMIN-$ZMAX (capped at the DEM's own ~30 m resolution)"
echo

# Slope, aspect and the pyramid are Go (tools/cmd/encode-avalanche), the port of
# encode-avalanche.py: the same files out, without numpy. Built from this checkout
# (lib.sh), into this region's own WORK_DIR.
echo "==> building encode-avalanche and assemble-avalanche"
ENCODE_BIN="$(go_tool encode-avalanche "$WORK_DIR")"
ASSEMBLE_BIN="$(go_tool assemble-avalanche "$WORK_DIR")"

# The maths that decides which slopes get drawn earns a test of its own, run on every
# build — same standard as normalize-sac. Its last case fails loudly if the Mercator
# cos(lat) correction is ever dropped, which is the regression that would otherwise ship a
# map reading 21 degrees for a 36-degree slope.
echo "==> checking the slope maths"
"$ENCODE_BIN" --self-test

# A 512 MB GDAL block cache for everything below — the warp, the level rasters and
# assemble-avalanche's tiling, which inherits it — where the image sets 2048 for the whole
# pipeline. Every one of them streams and fills whatever cache it is given, so with 2048 a
# region's cost grew with the region: the warp peaked at 1209 MB for Aragón and 1460 MB
# for Switzerland, against 1078 MB and 1042 MB capped, and ran no slower (2026-09-27).
# Capped, a region costs the same ~1.1 GB whatever its size, which is what
# build-global.sh's avalanche budget assumes. fetch-dem.sh caps its own at the same figure.
export GDAL_CACHEMAX=512

# Each box the build covers (catalog's avalancheBoxes: the bbox, or the region's
# avalancheBbox, one box or several) is fetched, warped and pyramided on its own, in a
# directory of its own, and every box's levels go to one assembly below. The catalog
# refuses boxes close enough to make the same tile, so the pyramids never meet.
LEVELS=""
for i in $(seq 1 "$BOXES"); do
BOX_DIR="$WORK_DIR/box-$i"
mkdir -p "$BOX_DIR"
v="BOX_${i}_WEST"; BW="${!v}"; v="BOX_${i}_SOUTH"; BS="${!v}"
v="BOX_${i}_EAST"; BE="${!v}"; v="BOX_${i}_NORTH"; BN="${!v}"
v="BOX_${i}_TE"; TE="${!v}"
[ "$BOXES" -gt 1 ] && echo "==> box $i of $BOXES: $BW,$BS,$BE,$BN"

echo "==> fetching DEM"
"$SCRIPT_DIR/fetch-dem.sh" "$BW" "$BS" "$BE" "$BN" "$BOX_DIR/clip.tif"

echo "==> warping to the tile grid"
# Bilinear here, on *elevation*, before any derivative is taken — resampling the DEM is
# ordinary, and the alternative (resampling a finished slope raster) would smooth the
# gradients themselves.
#
# `-dstnodata nan`: the grid ($TE) is the bbox snapped outwards to whole tiles, so it
# reaches past the DEM, which is fetched for the bbox exactly (fetch-dem.sh's cache key,
# shared with the contours stage). Without it gdalwarp fills that margin with 0 m, and the
# slope across the last real pixel and the first zero one is a cliff: every avalanche
# artifact up to `-2` carried a line two pixels wide at the 60° ceiling along its whole
# bbox edge, drawn in the steepest class (found 2026-12-20, on switzerland-avalanche-2's
# northern edge and two test boxes in Morocco). NaN instead makes the slope there NaN,
# which the encoder stores as 0, "nothing drawn" (quantise in encode-avalanche): one
# pixel of real ground at the very edge goes undrawn, about 20 m that the neighbouring
# region's own artifact covers. Sea is untouched by this: tiles Mapterhorn does not
# publish come out of fetch-dem.sh as 0 m, which is what sea level is.
gdalwarp -q -t_srs EPSG:3857 -te $TE -tr "$RES" "$RES" -r bilinear -ot Float32 \
  -dstnodata nan "$BOX_DIR/clip.tif" "$BOX_DIR/dem.tif"

# Slope, aspect, and the whole pyramid in one pass. The reduction lives in the encoder,
# not in `gdal_translate -r max`: GDAL does not implement max reduction and falls back to
# nearest with only a warning ("GDAL_RASTERIO_RESAMPLING = max not supported"), which
# would build a pyramid that loses exactly the steep pockets A4 exists to keep — silently,
# and looking entirely normal.
echo "==> slope, aspect and pyramid"
"$ENCODE_BIN" \
  --zmax "$ZMAX" --zmin "$ZMIN" --stats-json "$BOX_DIR/stats.json" \
  "$BOX_DIR/dem.tif" "$BOX_DIR"
# The warped DEM is the box's largest file and nothing below reads it.
rm -f "$BOX_DIR/dem.tif" "$BOX_DIR/clip.tif"

for z in $(seq "$ZMIN" "$ZMAX"); do
  LEVELS="$LEVELS $z:$BOX_DIR/rgb-$z.vrt"
done

# One RGB view per level. B is an all-zero band held for Stage B's runout channel; it is
# produced by scaling the slope raster's whole range onto 0..0, which needs no extra file
# and no arithmetic driver.
for z in $(seq "$ZMIN" "$ZMAX"); do
  gdal_translate -q -ot Byte -scale 0 255 0 0 \
    "$BOX_DIR/slope-$z.tif" "$BOX_DIR/zero-$z.tif"
  gdalbuildvrt -q -separate "$BOX_DIR/rgb-$z.vrt" \
    "$BOX_DIR/slope-$z.tif" "$BOX_DIR/aspect-$z.tif" "$BOX_DIR/zero-$z.tif"
done
done

# Lossless WebP by default: measured 61% of PNG on this region, and assemble-avalanche
# decodes every re-encoded tile back and compares it byte for byte before accepting the
# pass, so the size win costs no trust. AVALANCHE_NO_WEBP=1 falls back to PNG.
WEBP_FLAG="--webp"
[ -n "${AVALANCHE_NO_WEBP:-}" ] && WEBP_FLAG=""

# Cores this region may use for the WebP pass.
#
# Only set when the *stage* is building several regions at once
# (RATMAP_AVALANCHE_PARALLEL): assemble-avalanche would otherwise take its own share in
# each of them, which is several times the machine's cores in `cwebp` processes and queues
# rather than goes faster. Dividing gives each region a slice of one budget.
#
# Left unset for a plain single-region run, so assemble-avalanche applies its own
# default of half the cores. Passing an explicit job count here used to override that with
# *every* core — which is what made the first Aragón run take the laptop down with it.
#
# `getconf` rather than `nproc`: nproc is GNU coreutils and absent on a Mac, where this
# script is run by hand often enough to matter. Floor of 1, so an over-large outer number
# cannot silently ask for zero.
JOBS_FLAG=""
if [ -n "${RATMAP_AVALANCHE_PARALLEL:-}" ]; then
  AVALANCHE_CORES="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
  AVALANCHE_JOBS=$(( AVALANCHE_CORES / RATMAP_AVALANCHE_PARALLEL ))
  [ "$AVALANCHE_JOBS" -lt 1 ] && AVALANCHE_JOBS=1
  JOBS_FLAG="--jobs=$AVALANCHE_JOBS"
fi

echo "==> tiling"
# `--bounds=` with an equals sign, not a space. A bbox whose western longitude is negative
# starts with `-`, which a parser can read as an option name rather than a value: under
# the Python's argparse every region west of Greenwich died with "argument --bounds:
# expected one argument". Go's flag package would take it either way; the equals sign
# keeps it unambiguous for any parser.
# shellcheck disable=SC2086
"$ASSEMBLE_BIN" \
  --out "$WORK_DIR/out.mbtiles" \
  --name "ratmap avalanche terrain $REGION_ID" \
  --bounds="$BBOX" \
  $JOBS_FLAG \
  $WEBP_FLAG \
  $LEVELS

echo "==> converting"
# Built under a temporary name and only moved into place after verification — an
# interrupted convert leaves a file of plausible size whose header is all zeros, which
# looks fine in `ls` and fails only when a phone tries to read it. Same guard as
# build-region.sh's extract_verified().
TMP_OUT="$OUT.building"
rm -f "$TMP_OUT"
pmtiles convert "$WORK_DIR/out.mbtiles" "$TMP_OUT" 2>&1 | tail -1
if ! pmtiles verify "$TMP_OUT" >/dev/null 2>&1; then
  echo "FAILED verification: $(basename "$OUT") is not a valid PMTiles archive" >&2
  rm -f "$TMP_OUT"
  exit 1
fi
mv "$TMP_OUT" "$OUT"

echo
echo "Built $OUT ($(du -h "$OUT" | cut -f1))"
echo "Next:"
echo "  ./scripts/build-manifest.sh --base-live"
echo "  ./scripts/upload.sh"
