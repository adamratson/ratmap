#!/usr/bin/env bash
# Planet-scale driver for the infra/ pipeline. Lives in docker/ but is installed as
# /usr/local/bin/ratmap-global inside the image, deliberately outside the infra tree.
#
#   ratmap global all
#   ratmap global prefetch peaks places
#   ratmap global regions contours manifest
#
# What this adds over calling the build-*.sh scripts by hand:
#
#  1. A *verified, pinned* source cache. lib.sh's cached_osm_extract already keeps each
#     extract across runs and shares it between the peaks and places builds; this points
#     it at the /osm volume (OSM_CACHE_DIR) so it survives the container, and warms it
#     up front checking each file against Geofabrik's published md5 — fetch_to resumes
#     and retries but never verifies, and a truncated europe extract would show up as
#     missing summits rather than as an error. The continents are pinned to dated
#     snapshots (europe-260823.osm.pbf, not europe-latest.osm.pbf) so that a run
#     spanning days is one coherent planet rather than a smear across several.
#
#  2. A preflight. This run takes days and hundreds of GB; finding out that /work has
#     40 GB free, or that the container is capped at 8 GB of RAM, belongs at minute one
#     and not at hour thirty.
#
#  3. Per-stage logs and timings under /work/logs, because nobody watches a three-day
#     terminal.
#
# It does not change any pipeline decision — zoom ceilings, contour intervals and source
# URLs are all still the build scripts' own defaults, overridable by the same environment
# variables as on a laptop.
set -euo pipefail

# Deliberately NOT derived from BASH_SOURCE. This script is installed outside the infra
# tree (as /usr/local/bin/ratmap-global) precisely so that bind-mounting a working copy
# over /opt/ratmap/infra/scripts — the normal way to iterate on the pipeline without
# rebuilding the image — replaces the build scripts without also hiding this driver.
INFRA_DIR="${RATMAP_INFRA_DIR:-/opt/ratmap/infra}"
SCRIPTS_DIR="$INFRA_DIR/scripts"
DIST_DIR="$INFRA_DIR/dist"
WORK_DIR="${RATMAP_WORK:-/work}"
CACHE_DIR="${RATMAP_CACHE:-$WORK_DIR/cache}"
# The same directory lib.sh's cached_osm_extract uses — the Dockerfile sets
# OSM_CACHE_DIR to /osm, a volume of its own. One cache, shared by prefetch and the builds.
OSM_CACHE="${OSM_CACHE_DIR:-$CACHE_DIR/osm}"
export OSM_CACHE_DIR="$OSM_CACHE"
LOG_DIR="$WORK_DIR/logs"

# Geofabrik's continent set covers the planet exactly once, with no overlap between
# continents (their sub-extracts overlap; the continent files do not). build-places-db
# still dedupes, which covers the seams.
CONTINENTS=(
  africa
  antarctica
  asia
  australia-oceania
  central-america
  europe
  north-america
  south-america
)
GEOFABRIK_BASE="${GEOFABRIK_BASE:-https://download.geofabrik.de}"

# Hard minimums, checked in preflight. Rationale in docker/README.md; briefly:
#   work: 85 GB of continent extracts + a ~35 GB working copy of the largest + exports.
#         When /osm is on a filesystem of its own the extracts are checked there instead
#         (OSM_EXTRACTS_GB) and the work figure drops by the same amount.
#   mem:  the GeoJSON intermediates are streamed a feature at a time, so the only large
#         allocation left is build-places-db's dedupe set — ~210 B per surviving row
#         (measured on 1.5 M, 2026-09-25), so ~1.1 GB for the planet's ~5.1 M
#         places+peaks. The Python it replaced held every row as well: ~319 B, ~1.6 GB.
MIN_WORK_GB="${RATMAP_MIN_WORK_GB:-150}"
OSM_EXTRACTS_GB=85
MIN_DIST_GB="${RATMAP_MIN_DIST_GB:-20}"
MIN_MEM_GB="${RATMAP_MIN_MEM_GB:-4}"
REC_MEM_GB=8

ALL_STAGES=(prefetch world terrain peaks sac paths terrain-features landmarks detail parking huts routes access places regions contours avalanche manifest upload)
FORCE=""
DRY_RUN=""
SKIP_PREFLIGHT=""
PREFLIGHT_ONLY=""
REPIN=""
NO_UPLOAD=""
UPLOAD_ANYWAY=""
stages=()

# What the console shows. info: one live progress line per stage and the lines that
# matter — results, warnings, failures — with everything else in the stage's log (see
# scripts/tools/cmd/stage-console). debug: everything on the console as well, as it used
# to be.
LOG_LEVEL="${RATMAP_LOG_LEVEL:-info}"

for arg in "$@"; do
  case "$arg" in
    --debug)           LOG_LEVEL=debug ;;
    --force)           FORCE=1 ;;
    --dry-run)         DRY_RUN="--dry-run" ;;
    --skip-preflight)  SKIP_PREFLIGHT=1 ;;
    --preflight-only)  PREFLIGHT_ONLY=1 ;;
    --repin)           REPIN=1 ;;
    --no-upload)       NO_UPLOAD=1 ;;
    --upload-anyway)   UPLOAD_ANYWAY=1 ;;
    all)               stages=("${ALL_STAGES[@]}") ;;
    prefetch|world|terrain|peaks|sac|paths|terrain-features|landmarks|detail|parking|huts|routes|access|places|regions|contours|avalanche|manifest|upload) stages+=("$arg") ;;
    -*)  echo "Unknown flag: $arg" >&2; exit 2 ;;
    *)   echo "Unknown stage: $arg (known: ${ALL_STAGES[*]}, all)" >&2; exit 2 ;;
  esac
done

if [ -n "$NO_UPLOAD" ] && [ "${#stages[@]}" -gt 0 ]; then
  kept=()
  for s in "${stages[@]}"; do [ "$s" = upload ] || kept+=("$s"); done
  stages=(${kept[@]+"${kept[@]}"})
fi

case "$LOG_LEVEL" in
  info|debug) ;;
  *) echo "RATMAP_LOG_LEVEL=$LOG_LEVEL: want info or debug" >&2; exit 2 ;;
esac

mkdir -p "$OSM_CACHE" "$LOG_DIR" "$DIST_DIR" "${TMPDIR:-$WORK_DIR/tmp}"

hr()  { printf '%s\n' "----------------------------------------------------------------"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
# Inside a stage, which stage-console reads: `note` is a line for the stage's log only
# (the console shows it at debug), and `progress` moves the stage's progress bar.
note()     { printf '  %s\n' "$*"; }
progress() { printf '@@progress %s %s %s\n' "$1" "$2" "$3"; }
# `result` is a line for the stage's row in the summary that ends the run (run_summary):
# what it built, or why it built nothing. A stage runs on the left of a pipe, in a
# subshell, so its lines reach the summary through a file of its own.
result() {
  [ -n "${RESULTS:-}" ] && printf '%s\n' "$*" >> "$RESULTS/$stage"
  return 0
}
# region_result <built> <already built> [failed id...] — a per-region stage's result.
region_result() {
  local built="$1" already="$2" line
  shift 2
  line="$built built"
  [ "$#" -gt 0 ] && line="$line, $# FAILED"
  [ "$already" -gt 0 ] && line="$line, $already already built"
  result "$line"
  [ "$#" -gt 0 ] && result "failed: $*"
  return 0
}
# 75 -> 1:15, 11045 -> 3:04:05
duration() {
  if [ "$1" -ge 3600 ]; then
    printf '%d:%02d:%02d' $(($1 / 3600)) $((($1 % 3600) / 60)) $(($1 % 60))
  else
    printf '%d:%02d' $(($1 / 60)) $(($1 % 60))
  fi
}

gb_free() { df -PB1 "$1" 2>/dev/null | awk 'NR==2 {printf "%.0f", $4/1073741824}'; }

mem_limit_gb() {
  # Smallest of: cgroup v2 limit, cgroup v1 limit, host MemTotal. Under Docker Desktop
  # the number that actually matters is the VM's, and it is routinely 8 GB by default.
  local bytes=""
  if [ -r /sys/fs/cgroup/memory.max ]; then
    local v; v="$(cat /sys/fs/cgroup/memory.max)"
    [ "$v" != "max" ] && bytes="$v"
  elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
    local v; v="$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes)"
    # cgroup v1 spells "unlimited" as a nonsense-large number.
    [ "$v" -lt 9223372036854000000 ] 2>/dev/null && bytes="$v"
  fi
  local host_kb; host_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
  local host_bytes=$((host_kb * 1024))
  if [ -z "$bytes" ] || [ "$bytes" -gt "$host_bytes" ]; then bytes="$host_bytes"; fi
  awk -v b="$bytes" 'BEGIN {printf "%.0f", b/1073741824}'
}

# --- sizing the worker pools ---------------------------------------------------------
#
# Every parallel stage takes the per-worker cost it was measured at (docker/README.md
# keeps the table) and asks what this box can hold, rather than carrying a number that
# assumed one. The same helpers live in scripts/lib.sh for stages run directly; this
# driver deliberately does not source lib.sh (see available_memory_gb's note there), so
# they are duplicated here — keep the two in step.

# Exported: the stages source scripts/lib.sh, which reads the same variable, so a run
# that reserves more (or less) reserves it everywhere rather than only in this driver.
export RATMAP_MEM_RESERVE_GB="${RATMAP_MEM_RESERVE_GB:-1}"

usable_mem_gb() {
  local total; total="$(mem_limit_gb)"
  local usable=$(( total - RATMAP_MEM_RESERVE_GB ))
  [ "$usable" -lt 1 ] && usable=1
  echo "$usable"
}

# workers_for_budget <gb_per_worker> [cap] — see scripts/lib.sh.
workers_for_budget() {
  local per_worker="$1" cap="${2:-0}" cpus affordable
  cpus="$(nproc)"
  affordable="$(awk -v m="$(usable_mem_gb)" -v p="$per_worker" 'BEGIN { print int(m / p) }')"
  [ "$affordable" -gt "$cpus" ] && affordable="$cpus"
  [ "$cap" -gt 0 ] && [ "$affordable" -gt "$cap" ] && affordable="$cap"
  [ "$affordable" -lt 1 ] && affordable=1
  echo "$affordable"
}

# How the contours stage spends the box, as "<regions at once> <cells each>".
#
# build-contours.sh traces every region in cells of at most 3600 DEM pixels a side and
# budgets CONTOURS_CELL_GB for one (373 MB worst measured, a Swiss alpine cell under the
# image's GDAL settings, 2026-09-27; see there), so the
# cost of a region no longer depends on its size. It used to be estimated from Corsica's
# 6.4 GB, scaled by the square root of area, which came to 70 GB for morocco; that figure
# was GDAL's GeoJSON writer, not the tracing, and cells bound the rest.
#
# So the box is <slots> cells at once, after the DEM fetch-ahead that runs beside them
# (RATMAP_CONTOURS_FETCH_AHEAD fetches, FETCH_DEM_GB each), and no more than its cores.
# They are split between regions: two at a time by default, so one region's serial tail
# (joining its cells, tippecanoe) overlaps the next one's tracing, and each gets half the
# cells. RATMAP_CONTOURS_PARALLEL sets the regions and RATMAP_CONTOURS_CELL_WORKERS the
# cells each, both still held to what the box can hold.
CONTOURS_CELL_GB=1
contours_workers() {
  local slots regions cells
  slots="$(awk -v m="$(usable_mem_gb)" -v a="${RATMAP_CONTOURS_FETCH_AHEAD:-2}" \
             -v f="$FETCH_DEM_GB" -v c="$CONTOURS_CELL_GB" \
             'BEGIN { s = int((m - a * f) / c); print (s < 1 ? 1 : s) }')"
  [ "$slots" -gt "$(nproc)" ] && slots="$(nproc)"
  regions="${RATMAP_CONTOURS_PARALLEL:-2}"
  [ "$regions" -gt "$slots" ] && regions="$slots"
  [ "$regions" -lt 1 ] && regions=1
  cells="${RATMAP_CONTOURS_CELL_WORKERS:-$(( slots / regions ))}"
  [ "$(( cells * regions ))" -gt "$slots" ] && cells=$(( slots / regions ))
  [ "$cells" -lt 1 ] && cells=1
  echo "$regions $cells"
}

# overlapping_io_parallel <gb_per_worker> <max> — for the stages whose workers spend most
# of their time on the network.
#
# regions and avalanche both overlap downloads with a little compute, so past a handful
# of workers they stop buying throughput long before they stop costing memory. Both are
# therefore capped at <max> however large the host is, and at half its cores below that:
# each worker still has compute of its own (a tippecanoe, a WebP pass that takes a thread
# per core divided by this very number), and on a 2-core floor host the old sequential
# behaviour is the right one.
overlapping_io_parallel() {
  local per_worker="$1" max="$2"
  local cap=$(( $(nproc) / 2 ))
  [ "$cap" -lt 1 ] && cap=1
  [ "$cap" -gt "$max" ] && cap="$max"
  workers_for_budget "$per_worker" "$cap"
}

# PROM_FETCH_WORKERS this box can afford, using the same model the preflight checks with:
# the largest pairing of "region being scored" plus "DEM fetches running ahead".
peaks_fetch_workers() {
  local usable w need
  usable="$(usable_mem_gb)"
  for w in 3 2 1; do
    need="$(PROM_FETCH_WORKERS="$w" peaks_mem_gb | awk '{print $1}')"
    [ "$need" -le "$usable" ] && { echo "$w"; return; }
  done
  echo 1
}

# GB the regions stage still has to write, from the catalogue's own estimates.
#
# MIN_DIST_GB's default of 20 was written when the catalogue was four regions. It is now
# several hundred, and dist/ is a bind mount onto the host's disk — so the failure this
# guards against is a twenty-hour run dying of ENOSPC somewhere in the middle, with no
# way to tell how far it got. Counts only regions whose basemap is not already built, so
# a resumed run asks for what it still needs rather than for the whole catalogue again.
catalogue_dist_gb() {
  catalog dist-gb "$INFRA_DIR/regions.json" "$DIST_DIR"
}

# Memory the peaks stage's prominence pass needs, as "<GB> <largest region> <its Mpx>".
#
# compute-prominence (scripts/tools) scores one region's 90 m DEM at a time, holding
# the raster and a union-find of the same shape, and hands each region's memory back
# before reading the next. Measured under the image's GDAL settings (2026-09-27): ~73 MB
# plus 7.8 bytes a pixel, which is 8.1-8.2 bytes a pixel all told from 118 Mpx up (1.12 GB
# for Scotland's 143 Mpx, 3.26 GB for 429 Mpx). Budgeted at 8.5: the regions that decide
# the figure are the big ones, and below ~60 Mpx the fixed part is under 100 MB. That
# holds because its DEM conversion caps GDAL's block cache (internal/gdal); uncapped, the
# conversion alone took a 118 Mpx region to 11.6 bytes a pixel. Beside it run up to
# PROM_FETCH_WORKERS DEM fetches for the regions next in line, each a gdal_translate whose
# block cache fetch-dem.sh caps at 512 MB, plus the image's 512 MB VSI cache and the
# process itself: FETCH_DEM_GB at most.
# Regions are scored smallest first, so the fetches running ahead are always for bigger
# regions than the one being scored; the peak is the worst of those pairings, computed
# here in that same order — the largest region itself is scored with nothing left to fetch.
PEAKS_BYTES_PER_PX=8.5
FETCH_DEM_GB=1.25
peaks_mem_gb() {
  catalog peaks-mem "$INFRA_DIR/regions.json" "${PROM_DEM_RES:-0.000833333}" "${PROM_FETCH_WORKERS:-3}" \
    "$FETCH_DEM_GB" "$PEAKS_BYTES_PER_PX"
}

preflight() {
  local work_gb dist_gb mem_gb cpus fail=0

  # Only when this run is actually building regions — a peaks-only run must not be told
  # it needs 250 GB of output space.
  if printf '%s\n' "${stages[@]}" | grep -qx regions; then
    local need_dist
    need_dist="$(catalogue_dist_gb)"
    [ "${need_dist:-0}" -gt "$MIN_DIST_GB" ] && MIN_DIST_GB="$need_dist"
  fi
  # Likewise only when this run builds peaks.
  local peaks_need="" peaks_region="" peaks_mpx=""
  if printf '%s\n' "${stages[@]}" | grep -qx peaks; then
    # Resolved here, not left to build-peaks.sh, so the figure the preflight checks and
    # the figure the stage runs with are the same one. An explicit setting is honoured
    # and then checked, exactly as before.
    export PROM_FETCH_WORKERS="${PROM_FETCH_WORKERS:-$(peaks_fetch_workers)}"
    read -r peaks_need peaks_region peaks_mpx < <(peaks_mem_gb)
  fi
  # The extracts on a filesystem of their own (compose.yml's /osm mount on another disk)
  # are checked there: room for whatever of the set is not downloaded yet. On the same
  # filesystem as /work they are already in MIN_WORK_GB.
  local osm_gb="" osm_held_gb=0 osm_need=0
  if [ "$(stat -c %d "$OSM_CACHE")" != "$(stat -c %d "$WORK_DIR")" ]; then
    osm_gb="$(gb_free "$OSM_CACHE")"
    osm_held_gb="$( (du -ck "$OSM_CACHE"/*.osm.pbf 2>/dev/null || true) \
      | awk '{ k = $1 } END { printf "%.0f", k / 1048576 }')"
    osm_need=$(( OSM_EXTRACTS_GB - ${osm_held_gb:-0} ))
    [ "$osm_need" -lt 0 ] && osm_need=0
    if [ -z "${RATMAP_MIN_WORK_GB:-}" ]; then
      MIN_WORK_GB=$(( MIN_WORK_GB - OSM_EXTRACTS_GB ))
    fi
  fi
  work_gb="$(gb_free "$WORK_DIR")"
  dist_gb="$(gb_free "$DIST_DIR")"
  mem_gb="$(mem_limit_gb)"
  cpus="$(nproc)"

  hr
  echo "preflight"
  printf '  %-28s %s GB free  (need >= %s)\n' "$WORK_DIR" "$work_gb" "$MIN_WORK_GB"
  printf '  %-28s %s GB free  (need >= %s)\n' "$DIST_DIR" "$dist_gb" "$MIN_DIST_GB"
  if [ -n "$osm_gb" ]; then
    printf '  %-28s %s GB free  (need >= %s; %s GB of extracts already there)\n' \
      "$OSM_CACHE" "$osm_gb" "$osm_need" "$osm_held_gb"
  fi
  printf '  %-28s %s GB        (need >= %s, %s recommended)\n' "memory available" "$mem_gb" "$MIN_MEM_GB" "$REC_MEM_GB"
  if [ -n "$peaks_need" ]; then
    printf '  %-28s %s GB        (%s, %s Mpx at 90 m)\n' "peaks prominence needs" "$peaks_need" "$peaks_region" "$peaks_mpx"
  fi
  printf '  %-28s %s\n' "cpus" "$cpus"
  printf '  %-28s %s\n' "source cache" "$OSM_CACHE"

  # What those numbers buy, per stage. Sized here rather than carried as fixed defaults:
  # the same run is made on an 8 GB laptop and a 64 GB workstation, and a number that
  # suits one kills or idles the other. Each figure is the measured per-worker cost from
  # docker/README.md's table divided into the memory above, capped by cores and by
  # whatever the stage has its own reason for. Every one is still overridable.
  printf '  %-28s %s GB reserved for the page cache and the kernel\n' \
    "memory not budgeted" "$RATMAP_MEM_RESERVE_GB"
  local stage
  for stage in "${stages[@]}"; do
    case "$stage" in
      paths)
        printf '  %-28s %s worker(s)   (~3 GB each)\n' "paths parallel" \
          "${RATMAP_PATHS_PARALLEL:-$(workers_for_budget 3 3)}" ;;
      peaks)
        printf '  %-28s %s fetch(es)   (~%s GB each, alongside the region being scored)\n' \
          "peaks DEM fetch-ahead" "${PROM_FETCH_WORKERS:-$(peaks_fetch_workers)}" "$FETCH_DEM_GB" ;;
      regions)
        printf '  %-28s %s region(s)   (link-bound; capped at 4)\n' "regions parallel" \
          "${RATMAP_REGIONS_PARALLEL:-$(overlapping_io_parallel 1.5 4)}" ;;
      avalanche)
        printf '  %-28s %s region(s)   (~1.5 GB each)\n' "avalanche parallel" \
          "${RATMAP_AVALANCHE_PARALLEL:-$(overlapping_io_parallel 1.5 4)}" ;;
      contours)
        local c_regions c_cells
        read -r c_regions c_cells < <(contours_workers)
        printf '  %-28s %s region(s)   (%s cells each, ~%s GB a cell, whatever the region)\n' \
          "contours parallel" "$c_regions" "$c_cells" "$CONTOURS_CELL_GB" ;;
    esac
  done

  # The free-space figure above is the VM's, and on Docker Desktop the VM's disk is a
  # sparse file on the host: it reports its *virtual* size (routinely 400 GB+) while only
  # the used blocks are actually backed. A run can therefore sail through this check and
  # still die of ENOSPC when the host fills. Nothing inside the container can see the
  # host's free space, so this can only be flagged, not checked.
  if df -PT "$WORK_DIR" 2>/dev/null | awk 'NR==2 {exit !($2 == "overlay" || $2 == "ext4")}'; then
    echo "  ~ $WORK_DIR is inside the Docker VM. If that VM's disk is a sparse image"
    echo "    (Docker Desktop's default), the $work_gb GB above is virtual — check the"
    echo "    HOST has room for it, or bind-mount $WORK_DIR to a real disk. A planet run"
    echo "    needs ~105 GB live at peak (85 GB of extracts + contour scratch + output),"
    echo "    plus the shared OSM subset (~9 GB) and the DEM cache as it grows."
  fi

  # Guarded on mountpoint existing: without the guard, a missing binary reads as
  # "not a mount" and fails preflight on a perfectly good setup.
  if command -v mountpoint >/dev/null 2>&1 \
     && ! mountpoint -q "$WORK_DIR" 2>/dev/null \
     && [ -z "${RATMAP_ALLOW_UNMOUNTED_WORK:-}" ]; then
    echo "  ! $WORK_DIR is not a mounted volume — a planet run will fill the container's"
    echo "    writable layer. Mount it (see docker/README.md) or set"
    echo "    RATMAP_ALLOW_UNMOUNTED_WORK=1 if you really mean it."
    fail=1
  fi
  if command -v mountpoint >/dev/null 2>&1 \
     && ! mountpoint -q "$OSM_CACHE" 2>/dev/null \
     && [ "$(stat -c %d "$OSM_CACHE")" != "$(stat -c %d "$WORK_DIR")" ] \
     && [ -z "${RATMAP_ALLOW_UNMOUNTED_WORK:-}" ]; then
    echo "  ! $OSM_CACHE is not a mounted volume — the extracts would fill the container's"
    echo "    writable layer and go with it. Mount it (compose.yml does) or set"
    echo "    RATMAP_ALLOW_UNMOUNTED_WORK=1 if you really mean it."
    fail=1
  fi
  # Before 2026-10-27 the extracts lived in $CACHE_DIR/osm on /work. Left there they would
  # sit unused while every stage downloaded the planet again into $OSM_CACHE, so stop and
  # say how to move them. cp -a keeps mtimes, which the shared subsets' cache key is made
  # of — the subsets themselves stay put, in $CACHE_DIR/osm/subsets.
  local old_osm="$CACHE_DIR/osm"
  if [ "$old_osm" != "$OSM_CACHE" ] && compgen -G "$old_osm/*.osm.pbf" >/dev/null; then
    echo "  ! continent extracts in $old_osm, where they lived before $OSM_CACHE had a"
    echo "    mount of its own. Move them, or delete them to download afresh:"
    echo "      cd $old_osm && cp -a ./*.osm.pbf pinned-sources.tsv $OSM_CACHE/ \\"
    echo "        && rm ./*.osm.pbf pinned-sources.tsv"
    fail=1
  fi
  [ "$work_gb" -lt "$MIN_WORK_GB" ] && { echo "  ! not enough space on $WORK_DIR"; fail=1; }
  if [ -n "$osm_gb" ] && [ "$osm_gb" -lt "$osm_need" ]; then
    echo "  ! not enough space on $OSM_CACHE"
    fail=1
  fi
  [ "$dist_gb" -lt "$MIN_DIST_GB" ] && { echo "  ! not enough space on $DIST_DIR"; fail=1; }
  if [ "$mem_gb" -lt "$MIN_MEM_GB" ]; then
    echo "  ! ${mem_gb} GB of memory will not survive the places stage."
    echo "    build-places-db holds one dedupe key per surviving feature (~1.1 GB for the"
    echo "    planet). Raise the Docker VM's memory, or run peaks/places"
    echo "    a few continents at a time via PLACES_SOURCE_URLS."
    fail=1
  elif [ "$mem_gb" -lt "$REC_MEM_GB" ]; then
    echo "  ~ ${mem_gb} GB is above the floor but tight; ${REC_MEM_GB} GB is the comfortable figure."
  fi
  if [ -n "$peaks_need" ] && [ "$mem_gb" -lt "$peaks_need" ]; then
    echo "  ! ${mem_gb} GB of memory will not survive the peaks stage's prominence pass."
    echo "    It scores one region's 90 m DEM at a time, ~${PEAKS_BYTES_PER_PX} bytes a pixel, with up"
    echo "    to ${PROM_FETCH_WORKERS:-3} DEM fetches running ahead (the largest region here is"
    echo "    $peaks_region, ${peaks_mpx} Mpx). Raise the Docker VM's memory, or set"
    echo "    PROM_FETCH_WORKERS=1."
    fail=1
  fi
  hr

  if [ "$fail" = 1 ]; then
    echo "preflight failed — fix the above, or re-run with --skip-preflight to override." >&2
    return 1
  fi
  return 0
}

########################################################################
# prefetch — one resumable, checksum-verified copy of each continent
########################################################################
# How far back to look when pinning, and the file the resolved pins live in. The pin
# file sits in the cache next to the extracts it names, because that is exactly the
# scope it is valid for: throw the cache away and the pins mean nothing.
PIN_LOOKBACK_DAYS="${RATMAP_PIN_LOOKBACK_DAYS:-8}"
PIN_FILE="$OSM_CACHE/pinned-sources.tsv"

snapshot_date() {  # snapshot_date <days-ago> -> YYMMDD
  # GNU date in the image; the BSD fallback is for running this on a Mac by hand.
  date -u -d "$1 days ago" +%y%m%d 2>/dev/null || date -u -v-"$1"d +%y%m%d
}

# Echoes the md5 digest at a Geofabrik .md5 URL; non-zero if the URL did not serve a
# readable one.
#
# Deliberately not `md5sum -c`: -c matches on the *filename* recorded in the .md5, and
# that name is not stable across Geofabrik's hosts. The origin rewrites it to
# "europe-latest.osm.pbf"; the mirror it redirects the big continents to serves the file
# it actually has on disk, "europe-260823.osm.pbf". -c would go looking for that dated
# name in the cache, not find it, and condemn a perfectly good 35 GB download.
published_md5() {
  local md5_url="$1" md5_path="$2" want
  # -L is not optional. download.geofabrik.de 302s the larger continents (europe and
  # north-america at the time of writing) to ftp5.gwdg.de, and -f does not fail on a 3xx,
  # so without -L curl writes the redirect's HTML body into the .md5 and every check
  # afterwards dies with "no properly formatted checksum lines found".
  # --retry-connrefused, deliberately NOT --retry-all-errors. resolve_pin calls this to
  # probe dates that may not exist, and --retry-all-errors retries 404s: measured at
  # 51.7s to establish that a snapshot is missing, against 0.29s here. Transient and 5xx
  # failures still retry, which is the case that actually wants retrying.
  curl -fsSL --retry 5 --retry-delay 10 --retry-connrefused -o "$md5_path" "$md5_url" || return 1
  want="$(awk 'NR == 1 { print $1 }' "$md5_path" 2>/dev/null)"
  case "$want" in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]\
[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]\
[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]\
[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
    *) return 1 ;;
  esac
  printf '%s' "$want"
}

file_md5_is() {  # file_md5_is <path> <expected-hex>
  [ -f "$1" ] && [ "$(md5sum < "$1" | cut -d' ' -f1)" = "$2" ]
}

# Resolve one continent to a dated Geofabrik snapshot. Echoes "<basename>\t<md5>".
#
# Why dated rather than "-latest": Geofabrik regenerates <continent>-latest.osm.pbf
# every day, and keeps the dated files for about a week (measured 2026-08-24: six days
# back, then 404; first-of-month snapshots stick around far longer as archives). A
# planet run takes days. Verifying against "-latest" therefore means
# checking yesterday's bytes against today's digest — a guaranteed mismatch partway
# through the run, and a 35 GB refetch of a file that was never corrupt. Pinning once,
# up front, makes the whole run one coherent snapshot of the planet instead of a
# smear across however many days the run happens to span.
#
# Resolved per continent, not once globally: the daily rebuilds do not land
# simultaneously, so inside the rollover window some continents have today's file and
# some still only have yesterday's. A day of skew between disjoint continent extracts
# is meaningless; a run that dies because one continent had not rebuilt yet is not.
#
# The dated URLs are also served from the origin rather than 302'd to a mirror, so
# pinning sidesteps the mirror inconsistency that made this necessary in the first place.
resolve_pin() {
  local name="$1" d dt base want
  for (( d = 0; d < PIN_LOOKBACK_DAYS; d++ )); do
    dt="$(snapshot_date "$d")"
    base="${name}-${dt}.osm.pbf"
    # A 200 on the .md5 proves the snapshot exists *and* hands us its digest, so this
    # is one request, not a probe followed by a fetch.
    # Quiet: today's snapshot legitimately does not exist yet for part of every day, so
    # a 404 here is the normal path, not a fault. A real failure is reported by the
    # "no dated snapshot" line once the whole window has been tried.
    if want="$(published_md5 "$GEOFABRIK_BASE/${base}.md5" "$OSM_CACHE/${base}.md5" 2>/dev/null)"; then
      printf '%s\t%s' "$base" "$want"
      return 0
    fi
    rm -f "$OSM_CACHE/${base}.md5"
  done
  echo "  $name: no dated snapshot in the last $PIN_LOOKBACK_DAYS days at $GEOFABRIK_BASE" >&2
  return 1
}

pin_lookup() {  # pin_lookup <continent> -> "<basename>\t<md5>"
  [ -f "$PIN_FILE" ] || return 1
  awk -F'\t' -v c="$1" '$1 == c { printf "%s\t%s", $2, $3; found = 1 } END { exit !found }' "$PIN_FILE"
}

pin_for() {  # pin_for <continent> -> "<basename>\t<md5>", resolving and recording once
  local name="$1" pin
  if pin="$(pin_lookup "$name")"; then
    printf '%s' "$pin"
    return 0
  fi
  pin="$(resolve_pin "$name")" || return 1
  printf '%s\t%s\n' "$name" "$pin" >> "$PIN_FILE"
  printf '%s' "$pin"
}

url_exists() { curl -fsSL --retry 3 --retry-delay 5 -o /dev/null -r 0-0 "$1"; }

fetch_continent() {
  local name="$1" pin base want url dest

  pin="$(pin_for "$name")" || return 1
  base="${pin%%$'\t'*}"
  want="${pin##*$'\t'}"
  url="$GEOFABRIK_BASE/$base"
  dest="$OSM_CACHE/$base"

  if file_md5_is "$dest" "$want"; then
    log "  $name: cached and verified — $base ($(du -h "$dest" | cut -f1))"
    return 0
  fi

  # Reclaim a "-latest" download from before this script pinned dates, or from a
  # RATMAP_NO_CACHE run where the build scripts fetched lazily. If the bytes hash to the
  # pinned snapshot's digest then they *are* that snapshot, whatever the file is called,
  # and adopting it saves re-downloading up to 35 GB to arrive at the same file.
  local legacy="$OSM_CACHE/${name}-latest.osm.pbf"
  if [ ! -f "$dest" ] && [ -f "$legacy" ]; then
    log "  $name: checking cached ${name}-latest.osm.pbf against $base"
    if file_md5_is "$legacy" "$want"; then
      log "  $name: adopted it as $base — no re-download needed"
      mv -f "$legacy" "$dest"
      return 0
    fi
    log "  $name: it is a different snapshot; leaving it alone"
  fi

  # An aged-out pin is a 404, not a slow download. Catch it here so it reads as "re-pin"
  # rather than as two mystifying failed attempts at a file that is simply gone.
  if [ ! -f "$dest" ] && ! url_exists "$url"; then
    echo "  $name: $base is no longer on the server." >&2
    echo "    Geofabrik keeps roughly a week of daily snapshots and this pin has aged out." >&2
    echo "    Re-run the prefetch stage with --repin to pin a current one." >&2
    return 1
  fi

  local attempt
  for attempt in 1 2; do
    log "  $name: downloading (attempt $attempt) $url"
    # curl's default meter emits a progress table line per second, which turns a 35 GB
    # download into thousands of lines of `docker logs`. Its --progress-bar redraws one
    # line in place instead, which stage-console turns into this stage's progress bar at
    # info; at debug that would reach the console raw, so it is silent there unless asked.
    local meter=--no-progress-meter
    if [ "$LOG_LEVEL" = info ] || [ -n "${RATMAP_CURL_PROGRESS:-}" ]; then
      meter=--progress-bar
    fi

    # -C - resumes a partial from an interrupted run, which is worth having on a 35 GB
    # continent — and now that the target is a dated file rather than "-latest", the
    # resume is always resuming the same bytes it started on. A refusal (a leftover
    # already >= the current length draws `curl: (33) ... Cannot resume`) falls straight
    # through to a clean download rather than eating a whole attempt.
    if [ -f "$dest" ]; then
      curl -fL --retry 2 --retry-delay 5 --retry-all-errors \
        "$meter" -C - -o "$dest" "$url" \
        || { log "  $name: cannot resume the cached partial — restarting from scratch"; rm -f "$dest"; }
    fi
    if [ ! -f "$dest" ]; then
      curl -fL --retry 5 --retry-delay 10 --retry-all-errors \
        "$meter" -o "$dest" "$url"
    fi

    if file_md5_is "$dest" "$want"; then
      log "  $name: verified ($(du -h "$dest" | cut -f1))"
      return 0
    fi
    if [ "$attempt" = 1 ]; then
      log "  $name: md5 mismatch — discarding and refetching from scratch"
      rm -f "$dest"
    fi
  done

  # Keep the bytes rather than rm them. This is up to 35 GB and, on a domestic line,
  # several hours; renaming it aside leaves it for inspection (`osmium fileinfo`, a
  # manual md5sum against a different mirror) while still making sure the next run's
  # `-C -` cannot resume on top of a file we already know is wrong.
  mv -f "$dest" "${dest}.unverified" 2>/dev/null || true
  echo "  $name: failed md5 twice, giving up" >&2
  echo "    kept the last download as ${dest}.unverified" >&2
  return 1
}

stage_prefetch() {
  # Writes into the very directory lib.sh's cached_osm_extract reads
  # (OSM_CACHE_DIR, set to /osm in the Dockerfile), so the build scripts find
  # every continent already present and download nothing. What this stage adds over
  # letting them fetch lazily is the md5 check against Geofabrik's published digest —
  # fetch_to resumes and retries but never verifies, and a silently truncated 35 GB
  # europe-latest would surface as mysteriously missing summits, not as an error.
  if [ -n "${RATMAP_NO_CACHE:-}" ]; then
    log "RATMAP_NO_CACHE set — skipping the verified prefetch;"
    log "  the build scripts will still cache lazily into $OSM_CACHE, just unverified"
    result "skipped: RATMAP_NO_CACHE is set"
    return 0
  fi
  if [ -n "$REPIN" ] && [ -f "$PIN_FILE" ]; then
    log "--repin: discarding the existing pins in $PIN_FILE"
    rm -f "$PIN_FILE"
  fi

  # Every continent pinned before anything downloads, so that what the pins replace can
  # go first: a re-pin otherwise holds two snapshots of the planet at once, ~170 GB, on
  # the disk that is this run's binding constraint (see preflight). No stage reads a
  # snapshot it has not pinned, and the pins are written as they resolve, so a run killed
  # part-way through the downloads still resumes the same snapshot. prune-caches.sh --osm
  # removes the replaced extracts, and the subsets and paths tilesets built from them.
  local c n=0
  progress 0 "${#CONTINENTS[@]}" extracts
  echo "==> pinning snapshots"
  for c in "${CONTINENTS[@]}"; do
    pin_for "$c" > /dev/null || return 1
  done
  local line
  { "$SCRIPTS_DIR/prune-caches.sh" --osm $DRY_RUN \
      || echo "  ! prune-caches.sh --osm failed; carrying on without it"; } \
    | while IFS= read -r line; do
        case "$line" in
          "  nothing to prune") ;;
          *) log "${line#  }" ;;
        esac
      done

  for c in "${CONTINENTS[@]}"; do
    echo "==> $c"
    # Explicit || return: these stage functions run as the condition of an `if` in the
    # driver loop below, which switches errexit off inside them — without this a failed
    # continent would be logged and the run would carry on to build a partial planet.
    fetch_continent "$c" || return 1
    n=$((n + 1))
    progress "$n" "${#CONTINENTS[@]}" extracts
  done

  # Worth printing in full: every later stage reads these pins, and when someone comes
  # back to a three-day-old log asking "which planet is this build of?", this is the
  # answer.
  log "pinned snapshots ($PIN_FILE):"
  awk -F'\t' '{ printf "    %-20s %s\n", $1, $2 }' "$PIN_FILE"
  log "cache total: $(du -sh "$OSM_CACHE" | cut -f1)"

  # What the pruning above leaves, because nothing says it is stale: an extract of a
  # continent this run does not pin (dropped from CONTINENTS, say), or a -latest one from
  # a lazy RATMAP_NO_CACHE run that no pin adopted. Flagged rather than deleted, but
  # flagged, so a later stage does not die of ENOSPC with no explanation.
  local orphans f
  orphans="$(cd "$OSM_CACHE" && ls -1 ./*.osm.pbf 2>/dev/null | sed 's|^\./||' \
    | grep -vxF -f <(cut -f2 "$PIN_FILE") || true)"
  if [ -n "$orphans" ]; then
    log "extracts in the cache that no current pin refers to — safe to delete:"
    while IFS= read -r f; do
      log "    $f ($(du -h "$OSM_CACHE/$f" | cut -f1))"
    done <<< "$orphans"
  fi
}

# The source list handed to build-peaks.sh / build-places.sh. Both iterate it unquoted
# and word-split on whitespace, so newline-separated is what they want.
#
# These are the *pinned* dated URLs, which matters for more than consistency:
# cached_osm_extract derives its cache filename from the URL's basename, so handing it
# the same dated URL prefetch downloaded is what makes it find the file already there
# and fetch nothing. Hand it "-latest" instead and it would download a second, differently
# named copy of every continent — another 85 GB, and a different snapshot to boot.
#
# Falls back to "-latest" only when there are no pins at all, i.e. prefetch was skipped
# (RATMAP_NO_CACHE) or never run, which is the documented unverified-lazy-fetch path.
#
# With continents named, those only: the overlay stages pass REGION_CONTINENTS.
osm_source_urls() {
  local c pin
  local -a cs=("$@")
  [ "${#cs[@]}" -gt 0 ] || cs=("${CONTINENTS[@]}")
  for c in "${cs[@]}"; do
    if pin="$(pin_lookup "$c")"; then
      echo "$GEOFABRIK_BASE/${pin%%$'\t'*}"
    else
      echo "$GEOFABRIK_BASE/${c}-latest.osm.pbf"
    fi
  done
}

# The continents some region in the catalogue is cut from, by its osmExtract — what the
# nine overlay stages (sac, paths, terrain-features, landmarks, detail, parking, huts,
# routes, access) read, rather than all of CONTINENTS. Their global files reach the app
# only as region cutouts, so a continent no region lies in is hours of work for nothing:
# on 2026-11-27 every region was in europe or africa, 40.5 GB of extracts, and the other
# six were 39.7 GB more (north-america alone 18.2 GB, and hours of the paths stage). Peaks
# and places still read every continent: the app shows summits and searches places
# worldwide (peaks-global.pmtiles, places.sqlite), downloaded region or not. From
# region-osm-sources, which the build scripts use the same way when run by hand.
region_continents() {
  local urls url c
  urls="$(RATMAP_INFRA_DIR="$INFRA_DIR" "$CATALOG_DIR/region-osm-sources")" || return 1
  while IFS= read -r url; do
    [ -n "$url" ] || continue
    c="$(basename "$url")"
    c="${c%-latest.osm.pbf}"
    if ! printf '%s\n' "${CONTINENTS[@]}" | grep -qxF -- "$c"; then
      echo "regions.json: osmExtract $url is not one of this driver's continents" \
        "(${CONTINENTS[*]})" >&2
      return 1
    fi
    echo "$c"
  done <<< "$urls"
}

# load_region_continents — sets REGION_CONTINENTS for an overlay stage, and says which.
load_region_continents() {
  local text
  text="$(region_continents)" || return 1
  mapfile -t REGION_CONTINENTS <<< "$text"
  if [ -z "${REGION_CONTINENTS[0]:-}" ]; then
    echo "no region in regions.json names an osmExtract" >&2
    return 1
  fi
  log "$stage: from the continents the regions are cut from: ${REGION_CONTINENTS[*]}"
}

########################################################################
# stages
########################################################################
have_output() {  # have_output <glob...>
  local g
  for g in "$@"; do
    compgen -G "$g" > /dev/null && return 0
  done
  return 1
}

# Which snapshots an OSM-derived global file was built from, recorded beside it as
# dist/.<stage>.inputs: each continent's pin, "<continent>\t<snapshot>\t<md5>". A stage
# whose output exists is built only if it was built from the snapshots pinned now, so a
# --repin (or a continent added) rebuilds every OSM stage, where before an existing file
# was enough and a re-pinned run published the old snapshot's data as if it were new.
# An output with no record — built before 2026-11-27, when this began, or by a build
# script run on its own — is rebuilt too: nothing says which snapshot it is. Peaks also
# reads Mapterhorn's DEMs, which this does not cover: their pin (lib.sh) moves only by
# hand, and a re-pin there wants `global peaks --force`.
#
# Only the OSM stages. world and terrain are cut from planets pinned by ETag (lib.sh),
# and the app names their dated files itself, so a rebuild of either is a release of the
# app, not something a run should do because it can.
osm_inputs() {  # osm_inputs [continent...] — all of CONTINENTS when none are named
  local c pin
  local -a cs=("$@")
  [ "${#cs[@]}" -gt 0 ] || cs=("${CONTINENTS[@]}")
  for c in "${cs[@]}"; do
    if pin="$(pin_lookup "$c")"; then
      printf '%s\t%s\n' "$c" "$pin"
    else
      printf '%s\tunpinned\n' "$c"
    fi
  done
}

# up_to_date <stage> <output> [continent...] — whether <output> is built from the
# snapshots pinned now (of those continents, or all), saying why not when it exists. A
# continent added to or dropped from the list counts as a change. --force is never up to
# date.
up_to_date() {
  local stage="$1" out="$2" record="$DIST_DIR/.$1.inputs"
  shift 2
  [ -z "$FORCE" ] && [ -f "$out" ] || return 1
  if [ ! -s "$PIN_FILE" ]; then
    # RATMAP_NO_CACHE, or prefetch never run: the build scripts fetch -latest lazily, and
    # there is nothing to compare with. The file is kept, as it always was, but not
    # silently.
    log "$stage: already built; no pinned snapshots to check it against — --force to redo"
    return 0
  fi
  if [ ! -f "$record" ]; then
    log "$stage: built, but with no record of which snapshots — rebuilding"
    return 1
  fi
  if [ "$(cat "$record")" != "$(osm_inputs "$@")" ]; then
    log "$stage: built from other snapshots than the ones pinned now — rebuilding"
    diff <(cat "$record") <(osm_inputs "$@") | sed -n 's/^[<>] /    /p' | head -n 16 || true
    return 1
  fi
  log "$stage: already built from the pinned snapshots — --force to redo"
  return 0
}

# record_inputs <stage> [continent...] — after a stage has built, note what from.
record_inputs() {
  local stage="$1"
  shift
  osm_inputs "$@" > "$DIST_DIR/.$stage.inputs"
}

stage_world() {
  if [ -z "$FORCE" ] && have_output "$DIST_DIR/world-catalog-*.pmtiles"; then
    log "world: already built ($(ls -1 "$DIST_DIR"/world-catalog-*.pmtiles | tail -1)) — --force to redo"
    result "already built"
    return 0
  fi
  "$SCRIPTS_DIR/build-world-catalog.sh"
}

stage_terrain() {
  if [ -z "$FORCE" ] && have_output "$DIST_DIR/terrain-global-*.pmtiles"; then
    log "terrain: already built — --force to redo"
    result "already built"
    return 0
  fi
  "$SCRIPTS_DIR/build-terrain.sh"
}

stage_peaks() {
  if up_to_date peaks "$DIST_DIR/peaks-global.pmtiles"; then
    result "already built"
    return 0
  fi
  # A genuinely global peaks build: the whole point of this image. With every continent
  # present, build-peaks.sh's Ben Nevis *and* Mont Blanc assertions both run, so a
  # silent `ele` regression fails the build instead of shipping.
  PEAKS_SOURCE_URLS="$(osm_source_urls)" "$SCRIPTS_DIR/build-peaks.sh" || return 1
  record_inputs peaks
}

stage_sac() {
  load_region_continents || return 1
  if up_to_date sac "$DIST_DIR/sac-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # **Before `regions`, not after.** build-region.sh cuts each region's `<id>-sac.pmtiles`
  # out of this file; run the other way round and every region in the catalogue ships
  # without grades, and says so once each in a log nobody reads to the end.
  #
  # In ALL_STAGES order this sits between peaks and places, so `global all` gets it right
  # on its own — this note is for anyone naming stages by hand.
  SAC_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-sac.sh" || return 1
  record_inputs sac "${REGION_CONTINENTS[@]}"
}

stage_paths() {
  load_region_continents || return 1
  if up_to_date paths "$DIST_DIR/paths-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # The walkable network at z12-13, which the basemap does not carry: Protomaps tags paths
  # min_zoom 14 and thins them below it. Before `regions`, for the same reason as `sac`.
  #
  # The script tiles each continent separately, caches those tilesets under /work keyed by
  # the pinned source name, and tile-joins them — so an interrupted run resumes at the
  # continent it died on instead of at the first byte.
  #
  # Up to three at a time, because each continent has serial stretches (the osmium
  # export, the single-threaded reduce) during which one continent leaves the rest of the
  # cores idle, and a worker only costs 2-3 GB — see the measurements in build-paths.sh.
  # Sized here rather than passed as a fixed 3, so the number the preflight printed is
  # the number the stage runs with; build-paths.sh works it out the same way when it is
  # run directly, and caps an explicit one either way.
  PATHS_PARALLEL="${RATMAP_PATHS_PARALLEL:-$(workers_for_budget 3 3)}" \
    PATHS_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-paths.sh" || return 1
  record_inputs paths "${REGION_CONTINENTS[@]}"
}

stage_terrain-features() {
  load_region_continents || return 1
  if up_to_date terrain-features "$DIST_DIR/terrain-features-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # Scree, shingle, rock and boulders — natural= values Protomaps' OSM ingestion drops
  # outright (see build-terrain-features.sh's own header). Before `regions`, same reason
  # as `sac` and `paths`: build-region.sh cuts each region's own cutout from this file.
  TERRAIN_FEATURES_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-terrain-features.sh" || return 1
  record_inputs terrain-features "${REGION_CONTINENTS[@]}"
}

stage_landmarks() {
  load_region_continents || return 1
  if up_to_date landmarks "$DIST_DIR/landmarks-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # Masts, towers, trig pillars and cairns — man_made= POIs Protomaps does not keep (see
  # build-landmarks.sh's own header). Before `regions`, same reason as `terrain-features`.
  LANDMARKS_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-landmarks.sh" || return 1
  record_inputs landmarks "${REGION_CONTINENTS[@]}"
}

stage_detail() {
  load_region_continents || return 1
  if up_to_date detail "$DIST_DIR/detail-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # Walls, fences, power lines, gates, stiles and fords — none of it in the basemap (see
  # build-detail.sh's own header). Before `regions`, same reason as `terrain-features`.
  DETAIL_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-detail.sh" || return 1
  record_inputs detail "${REGION_CONTINENTS[@]}"
}

stage_parking() {
  load_region_continents || return 1
  if up_to_date parking "$DIST_DIR/parking-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # Car parks, the small unnamed ones included — the basemap drops most of those (see
  # build-parking.sh's own header). Before `regions`, same reason as `terrain-features`.
  PARKING_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-parking.sh" || return 1
  record_inputs parking "${REGION_CONTINENTS[@]}"
}

stage_huts() {
  load_region_continents || return 1
  if up_to_date huts "$DIST_DIR/huts-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # Huts, shelters, campsites and water, told apart where the basemap cannot (see
  # build-huts.sh's own header). Before `regions`, same reason as `terrain-features`.
  HUTS_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-huts.sh" || return 1
  record_inputs huts "${REGION_CONTINENTS[@]}"
}

stage_routes() {
  load_region_continents || return 1
  if up_to_date routes "$DIST_DIR/routes-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # Named walking routes, joined from their relations — the basemap carries none (see
  # build-routes.sh's own header). Before `regions`, same reason as `terrain-features`.
  ROUTES_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-routes.sh" || return 1
  record_inputs routes "${REGION_CONTINENTS[@]}"
}

stage_access() {
  load_region_continents || return 1
  if up_to_date access "$DIST_DIR/access-global.pmtiles" "${REGION_CONTINENTS[@]}"; then
    result "already built"
    return 0
  fi
  # Ways tagged private that are open on foot, which the router needs because the basemap
  # carries `access` but not `foot` (see build-access.sh's own header). Before `regions`,
  # same reason as `terrain-features`.
  ACCESS_SOURCE_URLS="$(osm_source_urls "${REGION_CONTINENTS[@]}")" "$SCRIPTS_DIR/build-access.sh" || return 1
  record_inputs access "${REGION_CONTINENTS[@]}"
}

stage_places() {
  # Built means both outputs: a places.sqlite from before the region indexes existed is
  # not a finished stage, and skipping it would leave every region without its index.
  if compgen -G "$DIST_DIR/regions/*/*-places-1.sqlite" >/dev/null \
     && up_to_date places "$DIST_DIR/places.sqlite"; then
    result "already built"
    return 0
  fi
  PLACES_SOURCE_URLS="$(osm_source_urls)" "$SCRIPTS_DIR/build-places.sh" || return 1
  record_inputs places
  # Two kinds of output. The region indexes (regions/<id>/<id>-places-1.sqlite) are
  # bucket artifacts like the archives beside them: the manifest stage lists them and
  # upload.sh publishes them. places.sqlite, the global fallback, is app shell.
  log "places: region indexes are under dist/regions/ and publish with the manifest;"
  log "  places.sqlite is the app's fallback — copy it into public/data/ (upload.sh skips it)"
}

# Region ids from the catalogue. With an argument, only those opting into that key —
# used by the contours stage, which must not run over the whole catalogue.
#
# RATMAP_REGION_FILTER is an extended-regexp over ids, so a global build can be done a
# continent at a time (`RATMAP_REGION_FILTER='^(fr|de|ch|at|it)' ratmap global regions`)
# rather than as one multi-day block that has to succeed all at once.
region_ids() {
  catalog ids "$INFRA_DIR/regions.json" "${1:-}" "${RATMAP_REGION_FILTER:-}"
}

# One bad region must not end a run of several hundred. A malformed bbox failed on
# Antarctica after Africa had finished, and took every continent not yet reached with it —
# hours of downloads abandoned over one region that could have been skipped. Failures are
# collected and reported at the end; the stage still fails, so the run ends FAILED and
# says which regions (the stages after it still run: see the driver loop).
stage_regions() {
  # Artifact kinds that are cut from a global archive rather than from upstream, as
  # "<kind>:<global file>[:<file suffix>]". All additive (C16), so a missing one is a
  # region built before that kind existed, not a broken region. The suffix is the
  # region file's name after "<id>-" when it is not simply the kind — peaks is versioned
  # (`<id>-peaks-2.pmtiles`, see build-region.sh), and without it this would look for a
  # file that never exists and re-cut peaks on every run.
  local -a cut_from_global=(
    sac:sac-global.pmtiles
    paths:paths-global.pmtiles
    terrain-features:terrain-features-global.pmtiles
    landmarks:landmarks-global.pmtiles:landmarks-1
    detail:detail-global.pmtiles:detail-1
    parking:parking-global.pmtiles:parking-1
    huts:huts-global.pmtiles:huts-1
    routes:routes-global.pmtiles:routes-1
    access:access-global.pmtiles:access-1
    peaks:peaks-global.pmtiles:peaks-2
  )

  # Not a failure — but worth one line up front rather than a "skipped" per region,
  # several hundred times over.
  local pair kind global suffix rest
  for pair in "${cut_from_global[@]}"; do
    kind="${pair%%:*}"
    rest="${pair#*:}"
    global="${rest%%:*}"
    if [ ! -f "$DIST_DIR/$global" ]; then
      log "regions: no $global — regions will be built without $kind"
      log "         (run the '$kind' stage first, or point at a published copy)"
    fi
  done

  # Regions whose basemap stops short of the zoom the router reads, which carry the network
  # as a file of its own (build-region.sh). Cut from upstream like the basemap, not from a
  # global archive, so it is looked for by hand below.
  local capped
  capped=" $(catalog capped "$INFRA_DIR/regions.json" 15 | tr '\n' ' ')"

  local id wants_terrain only already=0 recut=0
  local -a jobs=() failed=()
  while read -r id wants_terrain; do
    only=""
    if [ -z "$FORCE" ] && [ -z "$DRY_RUN" ] \
       && [ -f "$DIST_DIR/regions/$id/$id-basemap.pmtiles" ] \
       && { [ "$wants_terrain" = 0 ] || [ -f "$DIST_DIR/regions/$id/$id-terrain.pmtiles" ]; }; then
      # Built — unless an artifact kind has been *added* since, or its global archive
      # rebuilt since it was cut (a re-pinned snapshot: see up_to_date). Then cut only
      # those: re-extracting a region to pick up a 1.8 MB grade file would mean
      # re-fetching its basemap and terrain over range requests, which for a global
      # catalogue is days of transfer for bytes that have not changed. Newer by mtime:
      # move_into_dist keeps a global's from when its build finished, and a cutout's is
      # from when it was cut, so a cutout older than its global was cut from an older one.
      local -a missing=() stale=()
      for pair in "${cut_from_global[@]}"; do
        kind="${pair%%:*}"
        rest="${pair#*:}"
        global="${rest%%:*}"
        suffix="$kind"
        [ "$rest" != "$global" ] && suffix="${rest#*:}"
        [ -f "$DIST_DIR/$global" ] || continue
        if [ ! -f "$DIST_DIR/regions/$id/$id-$suffix.pmtiles" ]; then
          missing+=("$kind")
        elif [ "$DIST_DIR/$global" -nt "$DIST_DIR/regions/$id/$id-$suffix.pmtiles" ]; then
          missing+=("$kind")
          stale+=("$kind")
        fi
      done

      case "$capped" in
        *" $id "*) [ -f "$DIST_DIR/regions/$id/$id-network-1.pmtiles" ] || missing+=(network) ;;
      esac

      if [ "${#missing[@]}" -gt 0 ]; then
        only="--only=$(IFS=,; echo "${missing[*]}")"
        [ "${#stale[@]}" -gt 0 ] && recut=$((recut + 1))
      else
        log "regions/$id: already built — --force to redo"
        already=$((already + 1))
        continue
      fi
    fi
    # A region with no graded ways publishes no sac artifact at all (Egypt), so this
    # re-checks it on every run. Measured at ~20 ms per region against a local
    # sac-global.pmtiles — 22 s for the whole catalogue (2026-09-06) — and it is what
    # makes the check self-correcting when the tagging does eventually arrive.
    jobs+=("$id${only:+ $only}")
  done < <(region_ids)

  if [ "$recut" -gt 0 ]; then
    log "regions: $recut region(s) to re-cut: their global archives were rebuilt since"
  fi
  if [ "${#jobs[@]}" -eq 0 ]; then
    log "regions: nothing to build"
    region_result 0 "$already"
    return 0
  fi

  # Regions at once. A region is already two downloads overlapping (build-region.sh runs
  # terrain beside everything else) at REGION_DOWNLOAD_THREADS range requests each, so
  # what more buys depends on the link rather than the box — which is why this is capped
  # at 4 however large the host is, instead of scaling with cores. Memory is not the
  # binding constraint (a region's tippecanoe sorts on disk and stayed under 300 MB even
  # at 4x the features, docker/README.md's table), so 1.5 GB a worker is generous and the
  # cap is what actually decides. Each worker's output goes to its own log with one
  # OK/FAILED line per region crossing back, the contours stage's idiom.
  local parallel="${RATMAP_REGIONS_PARALLEL:-$(overlapping_io_parallel 1.5 4)}"

  # Progress by the catalogue's estimate of each region's download rather than by count:
  # this stage is almost all fetching, and andorra is 16 MB where some regions are tens of
  # GB, so a count would race through the small ones and then sit. The count goes beside
  # it. Regions with no estimate weigh nothing; none at all, and it is the count alone.
  local -A est=()
  local rid b n=0 total_bytes=0 done_bytes=0
  while read -r rid b; do
    est[$rid]=$b
    total_bytes=$((total_bytes + b))
  done < <(catalog bytes "$INFRA_DIR/regions.json" "${jobs[@]%% *}")
  region_done() {  # region_done <id>
    n=$((n + 1))
    done_bytes=$((done_bytes + ${est[$1]:-0}))
    if [ "$total_bytes" -gt 0 ]; then
      progress "$done_bytes" "$total_bytes" bytes
      echo "==> $n/${#jobs[@]} regions built"
    else
      progress "$n" "${#jobs[@]}" regions
    fi
  }
  if [ "$total_bytes" -gt 0 ]; then
    progress 0 "$total_bytes" bytes
    echo "==> 0/${#jobs[@]} regions built"
  else
    progress 0 "${#jobs[@]}" regions
  fi
  if [ "$parallel" -le 1 ]; then
    local job
    for job in "${jobs[@]}"; do
      read -r id only <<<"$job"
      echo "==> $id${only:+ ($only)}"
      if ! "$SCRIPTS_DIR/build-region.sh" "$id" $DRY_RUN $only; then
        log "regions/$id FAILED — continuing with the rest"
        failed+=("$id")
      fi
      region_done "$id"
    done
  else
    log "regions: building ${#jobs[@]} region(s), $parallel at a time"
    build_one_region() {
      local id="$1" only="${2:-}"
      if "$SCRIPTS_DIR/build-region.sh" "$id" $DRY_RUN $only \
           > "$LOG_DIR/${RUN_ID}-regions-$id.log" 2>&1; then
        printf 'OK\t%s\n' "$id"
      else
        printf 'FAIL\t%s\n' "$id"
      fi
    }
    export -f build_one_region
    export SCRIPTS_DIR LOG_DIR RUN_ID DRY_RUN

    local status rid
    while IFS=$'\t' read -r status rid; do
      if [ "$status" = OK ]; then
        note "regions/$rid: done"
      else
        log "regions/$rid FAILED — see $LOG_DIR/${RUN_ID}-regions-$rid.log — continuing with the rest"
        failed+=("$rid")
      fi
      region_done "$rid"
    done < <(printf '%s\n' "${jobs[@]}" | xargs -P "$parallel" -L 1 bash -c 'build_one_region "$@"' _)
  fi

  region_result $((${#jobs[@]} - ${#failed[@]})) "$already" ${failed[@]+"${failed[@]}"}
  if [ "${#failed[@]}" -gt 0 ]; then
    log "regions: ${#failed[@]} of the catalogue failed: ${failed[*]}"
    return 1
  fi
}

stage_contours() {
  # Deliberately per-region, not global. Contours are traced from the Copernicus DEM at
  # roughly 300 MB of intermediate GeoJSON per square degree; the planet's land surface
  # is ~15,000 square degrees. That is the C14 scratch-space problem, and it is why
  # contours ship per downloaded region rather than as a global artifact.
  [ -n "$DRY_RUN" ] && { log "contours: no dry-run mode, skipping"; result "skipped: no dry-run mode"; return 0; }

  # Only regions that opt in with "contours": true. Contours are the most expensive
  # artifact by a wide margin — roughly 300 MB of intermediate GeoJSON per square degree
  # — and the catalogue now covers the globe. Running this over every region is the
  # planet-contour build the spec says never to attempt (C14, §4 Phase 2), reached by
  # accident rather than by decision.
  local id already=0
  local -a ids=()
  while read -r id _; do
    if [ -z "$FORCE" ] && [ -f "$DIST_DIR/regions/$id/$id-contours-2.pmtiles" ]; then
      log "contours/$id: already built — --force to redo"
      already=$((already + 1))
      continue
    fi
    ids+=("$id")
  done < <(region_ids contours)

  if [ "${#ids[@]}" -eq 0 ]; then
    log "contours: nothing to build"
    region_result 0 "$already"
    return 0
  fi

  # Regions at once, and cells each: see contours_workers. build-contours.sh traces a
  # region in cells, CONTOUR_WORKERS at a time, so the parallelism is inside a region now
  # and a region's memory is its cells', whatever its size.
  local parallel cell_workers
  read -r parallel cell_workers < <(contours_workers)
  export CONTOUR_WORKERS="$cell_workers" CONTOUR_CELL_GB="$CONTOURS_CELL_GB"
  log "contours: building ${#ids[@]} region(s), $parallel at a time, $cell_workers cells each (~$CONTOURS_CELL_GB GB a cell)"

  # Fetch ahead. A region's build is a DEM fetch — network-bound, ~1.25 GB at most — and
  # then gdal_contour, which is cpu-bound and is what holds this stage to one region at a
  # time. In sequence, every region waits for both. So a background fetcher walks the same
  # list, RATMAP_CONTOURS_FETCH_AHEAD at a time (default 2), filling the DEM cache
  # (fetch-dem.sh with `-` for its output) while earlier regions trace; each build's own
  # fetch-dem.sh then finds its DEM cached. A build whose DEM is still on its way waits for
  # it rather than fetching it again: on a link short of bandwidth — this one measured
  # ~1.5 MB/s to the Copernicus bucket, 2026-09-23 — a duplicate download costs more than
  # the wait. If the fetch-ahead fails, the build fetches for itself, exactly as before.
  #
  # Needs the cache: with DEM_CACHE_DIR set empty there is nowhere to fetch into. This is
  # lib.sh's default restated, since this driver deliberately does not source lib.sh.
  local ahead="${RATMAP_CONTOURS_FETCH_AHEAD:-2}"
  local dem_cache="${DEM_CACHE_DIR-$CACHE_DIR/dem}"
  DEM_READY=""
  DEM_FETCHER=""
  if [ "$ahead" -gt 0 ] && [ -n "$dem_cache" ]; then
    DEM_READY="$LOG_DIR/${RUN_ID}-contours-dems-ready"
    : > "$DEM_READY"
    # At the zoom the build will ask for — the region's contourDemZoom, or fetch-dem.sh's
    # own rule ("-") — or the build would find nothing cached and fetch again.
    fetch_one_dem() {  # fetch_one_dem <id> <zoom|-> <w> <s> <e> <n>
      local id="$1" zoom="$2"
      shift 2
      [ "$zoom" = - ] && zoom=""
      if ! DEM_ZOOM="$zoom" bash "$SCRIPTS_DIR/fetch-dem.sh" "$@" - \
           > "$LOG_DIR/${RUN_ID}-contours-$id-dem.log" 2>&1; then
        printf '[%s] contours/%s: fetch-ahead failed — its build will fetch for itself\n' \
          "$(date -u +%H:%M:%S)" "$id"
      fi
      printf '%s\n' "$id" >> "$DEM_READY"
      # Beside the stage's progress bar (stage-console): how far ahead the DEMs are.
      printf '@@fetch %s %s DEMs\n' "$(grep -cvxF __done__ "$DEM_READY")" "$DEM_TOTAL"
    }
    export -f fetch_one_dem
    export SCRIPTS_DIR LOG_DIR RUN_ID DEM_READY
    export DEM_TOTAL="${#ids[@]}"
    printf '@@fetch 0 %s DEMs\n' "$DEM_TOTAL"
    (
      catalog contour-dems "$INFRA_DIR/regions.json" "${ids[@]}" \
        | xargs -P "$ahead" -L 1 bash -c 'fetch_one_dem "$@"' _
      echo "__done__" >> "$DEM_READY"
    ) &
    DEM_FETCHER=$!
    log "contours: fetching DEMs ahead of the builds, $ahead at a time"
  elif [ "$ahead" -gt 0 ]; then
    log "contours: DEM_CACHE_DIR is empty — no fetch-ahead; each build fetches its own DEM"
  fi
  export DEM_READY DEM_FETCHER

  # Each worker's full build-contours.sh output goes to its own log rather than straight
  # to stdout — with several running at once, unredirected output would interleave line
  # by line into the shared stage log ($LOG_DIR/${RUN_ID}-contours.log, via the `tee` in
  # the run loop below) and be unreadable. Only a one-line OK/FAIL per region crosses
  # back, same idiom as fetch-dem.sh's check_one.
  build_one_contour() {
    local id="$1"
    # This region's DEM from the fetch-ahead: wait for it rather than fetch it twice. The
    # fetcher's closing "__done__", or the fetcher no longer running, ends the wait too.
    if [ -n "$DEM_READY" ]; then
      until grep -qxF -e "$id" -e "__done__" "$DEM_READY" \
            || ! kill -0 "$DEM_FETCHER" 2>/dev/null; do
        sleep 2
      done
    fi
    if "$SCRIPTS_DIR/build-contours.sh" "$id" > "$LOG_DIR/${RUN_ID}-contours-$id.log" 2>&1; then
      printf 'OK\t%s\n' "$id"
    else
      printf 'FAIL\t%s\n' "$id"
    fi
  }
  export -f build_one_contour
  export SCRIPTS_DIR LOG_DIR RUN_ID

  local -a failed=()
  local status rid n=0
  progress 0 "${#ids[@]}" regions
  while IFS=$'\t' read -r status rid; do
    if [ "$status" = OK ]; then
      note "contours/$rid: done"
    else
      log "contours/$rid FAILED — see $LOG_DIR/${RUN_ID}-contours-$rid.log — continuing with the rest"
      failed+=("$rid")
    fi
    n=$((n + 1))
    progress "$n" "${#ids[@]}" regions
  done < <(printf '%s\n' "${ids[@]}" | xargs -P "$parallel" -I{} bash -c 'build_one_contour "$@"' _ {})

  # Every build waited for its own DEM, so the fetcher has nothing left; this only reaps it.
  if [ -n "$DEM_FETCHER" ]; then
    wait "$DEM_FETCHER" 2>/dev/null || true
  fi

  region_result $((${#ids[@]} - ${#failed[@]})) "$already" ${failed[@]+"${failed[@]}"}
  if [ "${#failed[@]}" -gt 0 ]; then
    log "contours: ${#failed[@]} failed: ${failed[*]}"
    return 1
  fi
}

stage_avalanche() {
  # Per-region and opt-in, exactly like contours and for the same reason: this is derived
  # from the Copernicus DEM per bbox, and the catalogue covers the globe. Running it
  # everywhere would spend days computing slope for terrain nobody skis or walks.
  #
  # Far cheaper than contours, though — no line tracing, no large GeoJSON intermediate.
  # The whole working set is a few byte rasters the size of the region, so this is
  # parallel by default where contours is not.
  [ -n "$DRY_RUN" ] && { log "avalanche: no dry-run mode, skipping"; result "skipped: no dry-run mode"; return 0; }

  local id already=0
  local -a ids=()
  while read -r id _; do
    if [ -z "$FORCE" ] && [ -f "$DIST_DIR/regions/$id/$id-avalanche-3.pmtiles" ]; then
      log "avalanche/$id: already built — --force to redo"
      already=$((already + 1))
      continue
    fi
    ids+=("$id")
  done < <(region_ids avalanche)

  if [ "${#ids[@]}" -eq 0 ]; then
    log "avalanche: nothing to build"
    region_result 0 "$already"
    return 0
  fi

  # Four. A region's phases run in sequence, so its peak is the largest of them rather
  # than their sum. Measured under the image's GDAL settings with build-avalanche.sh's
  # 512 MB block cache (2026-09-27, Aragón and Switzerland, ~118 Mpx each): the DEM fetch
  # at most ~1.25 GB (fetch-dem.sh's own cap), gdalwarp 1.04-1.08 GB, the tiling pass
  # 0.83 GB, the Go encoder 15 MB. So a region peaks at ~1.1-1.25 GB whatever its size,
  # and 1.5 GB a worker leaves room; four regions is ~6 GB on a 32 GB host, and the fetch
  # and warp are network-bound with the cpu idle, so overlapping several is close to free.
  # Without the cache cap the warp alone grew with the region (1.46 GB for Switzerland).
  #
  # The cpu is shared out separately: build-avalanche.sh divides the cores by this number
  # for assemble-avalanche's WebP pass, so regions reaching it together do not
  # oversubscribe. overlapping_io_parallel keeps the count at 4 and at half the cores.
  local parallel="${RATMAP_AVALANCHE_PARALLEL:-$(overlapping_io_parallel 1.5 4)}"
  # Exported, and with the default resolved rather than left unset: build-avalanche.sh
  # divides the machine's cores by this to size the WebP pass, and a child that cannot
  # see the number would take every core while three siblings did the same.
  export RATMAP_AVALANCHE_PARALLEL="$parallel"
  log "avalanche: building ${#ids[@]} region(s), $parallel at a time"

  build_one_avalanche() {
    local id="$1"
    if "$SCRIPTS_DIR/build-avalanche.sh" "$id" > "$LOG_DIR/${RUN_ID}-avalanche-$id.log" 2>&1; then
      printf 'OK\t%s\n' "$id"
    else
      printf 'FAIL\t%s\n' "$id"
    fi
  }
  export -f build_one_avalanche
  export SCRIPTS_DIR LOG_DIR RUN_ID

  local -a failed=()
  local status rid n=0
  progress 0 "${#ids[@]}" regions
  while IFS=$'\t' read -r status rid; do
    if [ "$status" = OK ]; then
      note "avalanche/$rid: done"
    else
      log "avalanche/$rid FAILED — see $LOG_DIR/${RUN_ID}-avalanche-$rid.log — continuing with the rest"
      failed+=("$rid")
    fi
    n=$((n + 1))
    progress "$n" "${#ids[@]}" regions
  done < <(printf '%s\n' "${ids[@]}" | xargs -P "$parallel" -I{} bash -c 'build_one_avalanche "$@"' _ {})

  region_result $((${#ids[@]} - ${#failed[@]})) "$already" ${failed[@]+"${failed[@]}"}
  if [ "${#failed[@]}" -gt 0 ]; then
    log "avalanche: ${#failed[@]} failed: ${failed[*]}"
    return 1
  fi
}

stage_manifest() {
  # Always regenerated: it records sizes, zoom ranges and sha256s of whatever is in
  # dist/ right now, so it has to run last and it has to run every time.
  local -a args=()

  # Merge onto the live catalogue rather than replacing it, whenever we know where the
  # live one is. A bare rebuild publishes *only* what this disk holds, so any region the
  # catalogue lists and this machine has not built would be silently unpublished — which
  # is exactly what build-region.sh's own "Next:" hint warns against. That was safe while
  # this image only ever ran the whole planet from scratch; it stopped being safe the
  # moment a run existed that adds one artifact kind to an already-published catalogue.
  #
  # For a genuine full-planet run the two modes agree: every region is present locally
  # and overwrites its base entry, kind by kind.
  if [ -n "${PUBLIC_BASE_URL:-}" ]; then
    args+=(--base-live)
    log "manifest: merging onto the live catalogue at $PUBLIC_BASE_URL"
  else
    log "manifest: no PUBLIC_BASE_URL — full rebuild from dist/ only."
    log "          Anything the catalogue lists that is not on this disk will be dropped."
  fi

  # Scope the scan when dist/ holds more than this run's business. The manifest build
  # fails closed on an unreadable archive — correctly, since publishing one would put a
  # broken download in the catalogue — but an incrementally-built dist/ accumulates
  # scratch from unrelated regions, and one stray corrupt file there blocks every
  # region's publish. Note what this trades away: a region excluded here is *not*
  # recomputed, so artifacts built for it in this run stay unpublished until it is.
  if [ -n "${RATMAP_MANIFEST_ONLY:-}" ]; then
    args+=(--only "$RATMAP_MANIFEST_ONLY")
    log "manifest: scoped to region ids matching $RATMAP_MANIFEST_ONLY"
  fi

  "$SCRIPTS_DIR/build-manifest.sh" "${args[@]}"
}

stage_upload() {
  # Publishes what the run built: upload.sh, as by hand, and last, so that `global all`
  # ends with the catalogue live rather than waiting for someone to notice it finished.
  # upload.sh puts new files up first and the ones replacing a published file just
  # before the manifest (see upload-check changed), keeps the manifest it replaces, and
  # ends with prune-bucket.sh's report; it deletes nothing.
  if [ -n "$DRY_RUN" ]; then
    log "upload: dry run — nothing uploaded"
    result "skipped: dry run"
    return 0
  fi
  if [ -z "${S3_BUCKET:-}" ] || [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then
    log "upload: no object storage credentials (infra/.env) — nothing uploaded"
    result "skipped: no credentials in infra/.env"
    return 0
  fi
  # What it publishes is the manifest this run built. Without one, dist/ holds whatever
  # manifest an earlier run left, which could list less than the live one does.
  if [ "${stage_status[manifest]:-}" != ok ]; then
    log "upload: the manifest stage did not run in this run, or failed: nothing uploaded"
    log "  (\`global manifest upload\` builds one from dist/ and publishes it)"
    result "refused: no manifest built in this run"
    return 1
  fi
  # A failed stage keeps what is published for what failed (the manifest merges onto
  # the live catalogue), so publishing the rest is sound — but a person reads why it
  # failed first, unless they said beforehand not to wait.
  if [ "${#failures[@]}" -gt 0 ] && [ -z "$UPLOAD_ANYWAY" ]; then
    log "upload: ${failures[*]} failed, so nothing is uploaded: what did build is in dist/"
    log "  with its manifest. Publish it with upload.sh, or run with --upload-anyway."
    result "skipped: ${failures[*]} failed (--upload-anyway to publish regardless)"
    return 0
  fi
  local out status=0
  out="$(mktemp)"
  "$SCRIPTS_DIR/upload.sh" 2>&1 | tee "$out" || status=$?
  # Its own count, and the prune report's waiting line, for the summary.
  grep -E '^[0-9]+ uploaded, ' "$out" | tail -n 1 | while IFS= read -r line; do result "$line"; done
  grep -E '^ *Waiting: ' "$out" | sed 's/^ *Waiting: */unlisted in the bucket, waiting: /' \
    | while IFS= read -r line; do result "$line"; done
  rm -f "$out"
  return "$status"
}

########################################################################
# run
########################################################################

# One run at a time, and what the runs before it left behind. Nothing in the pipeline
# removes what it has stopped needing: a killed run leaves its scratch, a key bump or a
# re-pin leaves the DEM clips and OSM subsets of the old key, and a filename bump leaves
# the old region file beside the new one. On 2026-11-19 a run filled its disk that way.
#
# Clearing any of it is safe only when no other run is using it, so a run holds this lock
# for its whole life (fd 9, inherited by every stage; the kernel drops it when the last
# holder exits, killed or not). The volume is shared by every container of the compose
# project, and flock holds across them: they share the VM's kernel.
#
# Holding it, a run's scratch goes in a directory of its own, and a previous run's there
# is necessarily dead: removed whole. Scratch outside it — a one-off `docker compose run`
# of a single build script — could still be live, so it is only reported. Then
# prune-caches.sh, which has the rest. Before the preflight, so its free-space check sees
# what was freed. --dry-run reports instead of removing; --preflight-only takes no lock.
if [ -z "$PREFLIGHT_ONLY" ] && [ "${#stages[@]}" -gt 0 ]; then
  exec 9>"$WORK_DIR/.global.lock"
  if flock -n 9; then
    RUN_TMP="$WORK_DIR/tmp/global"
    hr
    log "pruning what earlier runs left${DRY_RUN:+ (dry run: nothing removed)}"
    if [ -d "$RUN_TMP" ] && [ -n "$(ls -A "$RUN_TMP")" ]; then
      echo "  scratch     $(du -sh "$RUN_TMP" | cut -f1)  $RUN_TMP (a previous run's)"
      [ -n "$DRY_RUN" ] || rm -rf "$RUN_TMP"
    fi
    mkdir -p "$RUN_TMP"
    export TMPDIR="$RUN_TMP"
    others_kb="$(find "$WORK_DIR/tmp" -mindepth 1 -maxdepth 1 ! -path "$RUN_TMP" \
      -exec du -sk {} + | awk '{ s += $1 } END { print s + 0 }')"
    if [ "$others_kb" -gt 0 ]; then
      echo "  ~ $WORK_DIR/tmp also holds $((others_kb / 1024)) MB outside $RUN_TMP," \
        "from single-script runs (or runs from before 2026-11-19)."
      echo "    Left alone, since one may still be running; remove it by hand when none is."
    fi
    # Logs: a planet run's are a few hundred MB, and every run adds its own. Kept for
    # RATMAP_KEEP_LOGS_DAYS (default 30), long enough to look back at the runs that
    # matter; 0 keeps them all.
    keep_logs="${RATMAP_KEEP_LOGS_DAYS:-30}"
    if [ "$keep_logs" -gt 0 ] && [ -d "$LOG_DIR" ]; then
      old_logs="$(find "$LOG_DIR" -maxdepth 1 -type f -mtime +"$keep_logs")"
      if [ -n "$old_logs" ]; then
        printf '  %-11s %8s  %s logs over %s days old in %s\n' "old logs" \
          "$(printf '%s\n' "$old_logs" | xargs du -ch | tail -1 | cut -f1)" \
          "$(printf '%s\n' "$old_logs" | wc -l | tr -d ' ')" "$keep_logs" "$LOG_DIR"
        [ -n "$DRY_RUN" ] || printf '%s\n' "$old_logs" | xargs rm -f
      fi
    fi
    "$SCRIPTS_DIR/prune-caches.sh" ${DRY_RUN:+--dry-run} \
      || echo "  ! prune-caches.sh failed; carrying on without it" >&2
  elif [ -n "$DRY_RUN" ]; then
    log "another global run holds $WORK_DIR/.global.lock: dry run without pruning"
  else
    echo "Another global run is using $WORK_DIR (it holds $WORK_DIR/.global.lock)." >&2
    echo "Two at once would race on the same caches and dist/; wait for it, or stop it." >&2
    exit 1
  fi
fi

# The catalogue queries above (catalogue_dist_gb, peaks_mem_gb, region_ids, and the
# contours stage's contour-dems)
# are Go, scripts/tools/cmd/catalog, built here once from the working copy like every Go
# tool in the pipeline. This driver does not source lib.sh (see the note on the sizing
# helpers), so it does the build itself. stage-console, which every stage's output goes
# through, with it.
CATALOG_DIR="$(mktemp -d)"
trap 'rm -rf "$CATALOG_DIR"' EXIT
# Its output ("go: downloading ...") only if it fails.
if ! go_out="$(cd "$INFRA_DIR/scripts/tools" \
       && GOTOOLCHAIN=local go build -trimpath -buildvcs=false -o "$CATALOG_DIR/" \
            ./cmd/catalog ./cmd/stage-console ./cmd/region-osm-sources 2>&1)"; then
  printf '%s\n' "$go_out" >&2
  echo "could not build scripts/tools/cmd/catalog, stage-console and region-osm-sources" >&2
  exit 1
fi
catalog() { "$CATALOG_DIR/catalog" "$@"; }

if [ -n "$PREFLIGHT_ONLY" ]; then
  preflight
  exit $?
fi

if [ "${#stages[@]}" -eq 0 ]; then
  echo "Nothing to do. Pick stages: ${ALL_STAGES[*]} — or 'all'." >&2
  exit 2
fi

if [ -z "$SKIP_PREFLIGHT" ]; then
  preflight
fi

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
RESULTS="$CATALOG_DIR/results"
mkdir -p "$RESULTS"
declare -A stage_status=() stage_time=()
failures=()
running=""
overall_start=$SECONDS

# The summary that ends every run, however it ends: every stage asked for, with what it
# came to (a stage's `result` lines) or that it never ran, and the verdict on the first
# line. A run takes days and nobody reads its whole console, so this is the part to look
# at, and it is kept beside the logs as <run>-summary.txt — latest-summary.txt too, for a
# run that holds the lock — for a run whose console is gone.
run_summary() {
  local rc="$1" s st t line verdict pad
  local total=$((SECONDS - overall_start))
  pad="$(printf '%40s' '')"
  if [ -n "$running" ] && [ -z "${stage_status[$running]:-}" ]; then
    stage_status[$running]=stopped
    stage_time[$running]=$((SECONDS - start))
  fi
  if [ "$rc" -eq 0 ] && [ -z "$running" ]; then
    verdict="succeeded"
  else
    # Every stage that failed, since the run carries on past them; and a stop, first.
    local failed_list="" stopped_in=""
    for s in "${stages[@]}"; do
      case "${stage_status[$s]:-}" in
        FAILED)  failed_list="${failed_list:+$failed_list, }$s" ;;
        # Killed by a signal: bash's own status is no guide to that in the trap.
        stopped) stopped_in="$s" ;;
      esac
    done
    if [ -n "$stopped_in" ]; then
      verdict="STOPPED during $stopped_in${failed_list:+ (FAILED: $failed_list)}"
    elif [ -n "$failed_list" ]; then
      verdict="FAILED: $failed_list"
    else
      verdict="FAILED (exit $rc)"
    fi
  fi
  {
    echo "================================================================"
    echo "run $RUN_ID $verdict, after $(duration "$total")"
    echo
    for s in "${stages[@]}"; do
      st="${stage_status[$s]:-not run}"
      t=""
      [ -n "${stage_time[$s]:-}" ] && t="$(duration "${stage_time[$s]}")"
      line="$(printf '  %-18s %-8s %8s' "$s" "$st" "$t")"
      [ -s "$RESULTS/$s" ] && line="$line  $(head -n 1 "$RESULTS/$s")"
      printf '%s\n' "$line" | sed 's/ *$//'
      # Further lines (a region stage's failures) beneath the first, wrapped.
      tail -n +2 "$RESULTS/$s" 2>/dev/null | fold -s -w 50 | sed "s/^/$pad/"
    done
    echo
    if [ "$verdict" != succeeded ]; then
      for s in "${stages[@]}"; do
        case "${stage_status[$s]:-}" in
          FAILED|stopped)
            echo "  see $LOG_DIR/${RUN_ID}-$s.log"
            # Per-region logs only when regions were built side by side; one at a time,
            # their output is in the stage's log.
            if grep -q '^failed: ' "$RESULTS/$s" 2>/dev/null \
               && compgen -G "$LOG_DIR/${RUN_ID}-$s-*.log" > /dev/null; then
              echo "  and $LOG_DIR/${RUN_ID}-$s-<region>.log for each failed region"
            fi
            ;;
        esac
      done
    fi
    echo "  logs:  $LOG_DIR/${RUN_ID}-*.log"
    [ -d "$DIST_DIR" ] && echo "  dist/: $(du -sh "$DIST_DIR" 2>/dev/null | cut -f1)," \
      "$(find "$DIST_DIR/regions" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ') region(s)"
    echo "================================================================"
  } | tee "$LOG_DIR/${RUN_ID}-summary.txt"
  if [ -n "${RUN_TMP:-}" ]; then
    cp "$LOG_DIR/${RUN_ID}-summary.txt" "$LOG_DIR/latest-summary.txt"
  fi
}
# Not INT or TERM traps: bash defers a trap until the stage's pipeline has finished, so
# ctrl-C or `docker stop` would wait out the stage. Untrapped, the signal kills bash at
# once, and bash runs the EXIT trap on the way out all the same.
trap 'rc=$?; run_summary "$rc" || true; rm -rf "$CATALOG_DIR"' EXIT

hr
log "run $RUN_ID: ${stages[*]}"
log "full output per stage: $LOG_DIR/${RUN_ID}-<stage>.log (console: $LOG_LEVEL)"
for stage in "${stages[@]}"; do
  logfile="$LOG_DIR/${RUN_ID}-${stage}.log"
  # The OSM stages read every continent in turn, announcing each with a Source: line;
  # stage-console counts them against this.
  case "$stage" in
    peaks|places)
      sources=${#CONTINENTS[@]} ;;
    sac|paths|terrain-features|landmarks|detail|parking|huts|routes|access)
      sources="$(region_continents 2>/dev/null | grep -c . || true)" ;;
    *) sources=0 ;;
  esac
  hr
  log "▶ $stage"
  running="$stage"
  start=$SECONDS
  if "stage_$stage" 2>&1 \
       | "$CATALOG_DIR/stage-console" --stage "$stage" --log "$logfile" \
           --level "$LOG_LEVEL" --sources "$sources"; then
    stage_time[$stage]=$((SECONDS - start))
    stage_status[$stage]=ok
    log "✓ $stage  $(duration "${stage_time[$stage]}")"
  else
    stage_time[$stage]=$((SECONDS - start))
    stage_status[$stage]=FAILED
    log "✗ $stage FAILED after $(duration "${stage_time[$stage]}")"
    # At info the console held back most of what led up to it: the end of the log is
    # what anyone would look at first.
    if [ "$LOG_LEVEL" = info ]; then
      echo "  the end of $logfile:"
      tail -c 200000 "$logfile" | tr '\r' '\n' | grep -v '^\s*$' | tail -n 25 | sed 's/^/  | /'
    fi
    # Carry on with the rest: one failed region fails its stage, and on 2026-11-23 a
    # stage's failure ended the run there, so avalanche never ran and what had built
    # stayed unpublished until the manifest was run by hand the next day. The stages after this
    # one either do not read its output or read what is there (regions builds without a
    # global it lacks, and re-cuts only from one rebuilt), and the manifest merges onto
    # the live catalogue, so what failed keeps what is published. The upload stage then
    # holds back (unless --upload-anyway): the summary says FAILED, the run exits 1, and
    # publishing what built is upload.sh, by hand, once someone has read why.
    #
    # Except prefetch. Every later stage reads the snapshots it pins and downloads; run
    # without them, they would fetch -latest themselves, unverified, 85 GB of it.
    failures+=("$stage")
    if [ "$stage" = prefetch ]; then
      log "  every later stage reads what prefetch pins and downloads: stopping here"
      running=""
      exit 1
    fi
    log "  carrying on with the rest; the run will end FAILED"
  fi
  running=""
done
# The summary comes on the way out (the EXIT trap).
[ "${#failures[@]}" -eq 0 ] || exit 1
