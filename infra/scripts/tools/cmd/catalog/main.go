// Command catalog answers the build scripts' questions about regions.json.
//
//	catalog region-vars region    REGIONS_JSON ID           # build-region.sh
//	catalog region-vars contours  REGIONS_JSON ID           # build-contours.sh
//	catalog region-vars avalanche REGIONS_JSON ID ZMIN      # build-avalanche.sh
//	catalog ids       REGIONS_JSON [FLAG [REGEX]]           # build-global.sh region_ids
//	catalog capped    REGIONS_JSON ZOOM                     # build-global.sh stage_regions
//	catalog bboxes    REGIONS_JSON ID...                    # build-global.sh region_bboxes
//	catalog contour-dems REGIONS_JSON ID...                 # build-global.sh stage_contours
//	catalog bytes     REGIONS_JSON ID...                    # build-global.sh stage_regions
//	catalog dist-gb   REGIONS_JSON DIST_DIR                 # build-global.sh catalogue_dist_gb
//	catalog peaks-mem REGIONS_JSON RES WORKERS PER_FETCH_GB BYTES_PER_PX  # peaks_mem_gb
//
// `region-vars` output is eval'd, so it is shell assignments, quoted. Every catalogue
// number is written exactly as regions.json writes it — the bbox strings in particular,
// because fetch-dem.sh builds its DEM cache key from them and a different spelling would
// miss every cached DEM.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"ratmap/infra/tools/internal/shell"
)

const usage = `usage: catalog region-vars region|contours|avalanche REGIONS_JSON ID [ZMIN]
       catalog ids REGIONS_JSON [FLAG [REGEX]]
       catalog capped REGIONS_JSON ZOOM
       catalog bboxes REGIONS_JSON ID...
       catalog contour-dems REGIONS_JSON ID...
       catalog bytes REGIONS_JSON ID...
       catalog dist-gb REGIONS_JSON DIST_DIR
       catalog peaks-mem REGIONS_JSON RES WORKERS PER_FETCH_GB BYTES_PER_PX`

// exitMsg is a message for the person running the script: printed on its own, status 1.
type exitMsg string

func (e exitMsg) Error() string { return string(e) }

func main() {
	err := run(os.Args[1:], os.Stdout)
	var m exitMsg
	switch {
	case err == nil:
	case errors.As(err, &m):
		fmt.Fprintln(os.Stderr, string(m))
		os.Exit(1)
	case err == errUsage:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	default:
		fmt.Fprintln(os.Stderr, "catalog:", err)
		os.Exit(1)
	}
}

var errUsage = errors.New("usage")

func run(args []string, out io.Writer) error {
	if len(args) < 2 {
		return errUsage
	}
	switch args[0] {
	case "region-vars":
		if len(args) < 4 {
			return errUsage
		}
		regions, err := load(args[2])
		if err != nil {
			return err
		}
		switch args[1] {
		case "region":
			return regionVars(out, regions, args[3])
		case "contours":
			return contoursVars(out, regions, args[3])
		case "avalanche":
			if len(args) < 5 {
				return errUsage
			}
			return avalancheVars(out, regions, args[3], args[4])
		}
		return errUsage
	case "ids":
		regions, err := load(args[1])
		if err != nil {
			return err
		}
		flag, pattern := "", ""
		if len(args) > 2 {
			flag = args[2]
		}
		if len(args) > 3 {
			pattern = args[3]
		}
		return ids(out, regions, flag, pattern)
	case "capped":
		if len(args) != 3 {
			return errUsage
		}
		regions, err := load(args[1])
		if err != nil {
			return err
		}
		return capped(out, regions, args[2])
	case "bboxes":
		regions, err := load(args[1])
		if err != nil {
			return err
		}
		return bboxes(out, regions, args[2:])
	case "contour-dems":
		regions, err := load(args[1])
		if err != nil {
			return err
		}
		return contourDEMs(out, regions, args[2:])
	case "bytes":
		regions, err := load(args[1])
		if err != nil {
			return err
		}
		return estimatedBytes(out, regions, args[2:])
	case "dist-gb":
		if len(args) != 3 {
			return errUsage
		}
		regions, err := load(args[1])
		if err != nil {
			return err
		}
		return distGB(out, regions, args[2])
	case "peaks-mem":
		if len(args) != 6 {
			return errUsage
		}
		regions, err := load(args[1])
		if err != nil {
			return err
		}
		return peaksMem(out, regions, args[2:])
	}
	return errUsage
}

// region is one catalogue entry. Numbers stay as written (json.Number): the bbox text is
// what the scripts pass on to fetch-dem.sh, which builds its DEM cache key from it, so
// re-spelling a number would miss every cached DEM. Flags stay raw, so that any one can
// be asked for by name.
type region struct {
	ID             string        `json:"id"`
	Name           string        `json:"name"`
	BBox           []json.Number `json:"bbox"`
	BasemapMaxzoom *json.Number  `json:"basemapMaxzoom"`
	TerrainMaxzoom *json.Number  `json:"terrainMaxzoom"`
	EstimatedBytes json.Number   `json:"estimatedBytes"`
	fields         map[string]json.RawMessage
}

// flag reports whether the region sets key to true.
func (r *region) flag(key string) bool {
	return string(bytes.TrimSpace(r.fields[key])) == "true"
}

// wantsTerrain is true unless the region opts out with "terrain": false.
func (r *region) wantsTerrain() bool {
	return string(bytes.TrimSpace(r.fields["terrain"])) != "false"
}

func load(path string) ([]*region, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Regions []json.RawMessage `json:"regions"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if doc.Regions == nil {
		return nil, fmt.Errorf(`%s: no "regions" list`, path)
	}
	out := make([]*region, len(doc.Regions))
	for i, raw := range doc.Regions {
		r := &region{}
		if err := json.Unmarshal(raw, r); err != nil {
			return nil, fmt.Errorf("%s: region %d: %w", path, i, err)
		}
		if err := json.Unmarshal(raw, &r.fields); err != nil {
			return nil, fmt.Errorf("%s: region %d: %w", path, i, err)
		}
		out[i] = r
	}
	return out, nil
}

// find is the region with this id, or the message the scripts print when there is none.
func find(regions []*region, id string) (*region, error) {
	for _, r := range regions {
		if r.ID == id {
			return r, nil
		}
	}
	known := make([]string, len(regions))
	for i, r := range regions {
		known[i] = r.ID
	}
	return nil, exitMsg(fmt.Sprintf("Unknown region '%s'. Known: %s", id, strings.Join(known, ", ")))
}

// bbox is the region's west, south, east, north, as written and as floats.
func bbox(r *region) ([]string, [4]float64, error) {
	var f [4]float64
	if len(r.BBox) != 4 {
		return nil, f, fmt.Errorf("region %s: bbox is not four numbers", r.ID)
	}
	text := make([]string, 4)
	for i, n := range r.BBox {
		v, err := n.Float64()
		if err != nil {
			return nil, f, fmt.Errorf("region %s: bbox is not four numbers", r.ID)
		}
		f[i], text[i] = v, n.String()
	}
	return text, f, nil
}

// avalancheBoxes is what the avalanche build covers: the region's "avalancheBbox" where
// it sets one, else its bbox. "avalancheBbox" is a box [west, south, east, north] or a list
// of them, for a region whose bbox is mostly ground that never holds snow: Morocco's is
// its mountains rather than the Sahara as well, Ukraine's its Carpathians and Crimea's
// mountains rather than the steppe between (regions.json says how each was chosen).
// Each must lie inside the bbox: the app looks tiles up in a region's copy by the
// region's bbox, so a tile outside it would never be asked for, and inside it a tile the
// clipped artifact lacks is simply nothing drawn.
func avalancheBoxes(r *region) ([][]string, [][4]float64, error) {
	text, b, err := bbox(r)
	if err != nil {
		return nil, nil, err
	}
	raw := bytes.TrimSpace(r.fields["avalancheBbox"])
	if len(raw) == 0 {
		return [][]string{text}, [][4]float64{b}, nil
	}
	bad := exitMsg(fmt.Sprintf("Region '%s': \"avalancheBbox\" must be a box [west, south, east, north], "+
		"or a list of them, each with west<east and south<north, inside its bbox [%s].", r.ID, strings.Join(text, ", ")))
	var list [][]json.Number
	if raw[0] == '[' && len(bytes.TrimSpace(raw[1:])) > 0 && bytes.TrimSpace(raw[1:])[0] == '[' {
		if err := json.Unmarshal(raw, &list); err != nil || len(list) == 0 {
			return nil, nil, bad
		}
	} else {
		var one []json.Number
		if err := json.Unmarshal(raw, &one); err != nil {
			return nil, nil, bad
		}
		list = [][]json.Number{one}
	}
	var texts [][]string
	var boxes [][4]float64
	for _, nums := range list {
		if len(nums) != 4 {
			return nil, nil, bad
		}
		var a [4]float64
		at := make([]string, 4)
		for i, n := range nums {
			v, err := n.Float64()
			if err != nil {
				return nil, nil, bad
			}
			a[i], at[i] = v, n.String()
		}
		if !(a[0] < a[2] && a[1] < a[3]) || a[0] < b[0] || a[1] < b[1] || a[2] > b[2] || a[3] > b[3] {
			return nil, nil, bad
		}
		texts, boxes = append(texts, at), append(boxes, a)
	}
	return texts, boxes, nil
}

func regionVars(out io.Writer, regions []*region, id string) error {
	r, err := find(regions, id)
	if err != nil {
		return err
	}
	text, b, err := bbox(r)
	if err != nil {
		return err
	}
	if !(b[0] < b[2] && b[1] < b[3]) {
		return exitMsg(fmt.Sprintf("Region '%s' has an invalid bbox [%s] (need west<east, south<north). Fix regions.json before building.",
			r.ID, strings.Join(text, ", ")))
	}
	fmt.Fprintf(out, "REGION_NAME=%s\n", shell.Quote(r.Name))
	// Opt-out, not opt-in: every region gets terrain unless it says otherwise.
	want := "1"
	if !r.wantsTerrain() {
		want = "0"
	}
	fmt.Fprintf(out, "WANT_TERRAIN=%s\n", want)
	fmt.Fprintf(out, "BBOX=%s\n", shell.Quote(strings.Join(text, ",")))
	// Empty unless the catalogue caps this region below the defaults.
	for _, kv := range []struct {
		name string
		v    *json.Number
	}{{"REGION_BASEMAP_Z", r.BasemapMaxzoom}, {"REGION_TERRAIN_Z", r.TerrainMaxzoom}} {
		val := ""
		if kv.v != nil {
			val = kv.v.String()
		}
		fmt.Fprintf(out, "%s=%s\n", kv.name, val)
	}
	return nil
}

func contoursVars(out io.Writer, regions []*region, id string) error {
	r, err := find(regions, id)
	if err != nil {
		return err
	}
	text, _, err := bbox(r)
	if err != nil {
		return err
	}
	zoom, err := contourDEMZoom(r)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "REGION_NAME=%s\n", shell.Quote(r.Name))
	for i, k := range []string{"WEST", "SOUTH", "EAST", "NORTH"} {
		fmt.Fprintf(out, "%s=%s\n", k, text[i])
	}
	fmt.Fprintf(out, "DEM_ZOOM=%s\n", zoom)
	return nil
}

// contourDEMZoom is the region's "contourDemZoom": the Mapterhorn zoom its contours are
// traced at, when it is not fetch-dem.sh's own rule (the coarsest zoom no coarser than
// 30 m). Set where lidar or a fine national model lies under most of the region's land,
// which z12 carries at about twice the detail of the rule's zoom; see build-contours.sh.
// Empty when unset.
func contourDEMZoom(r *region) (string, error) {
	raw := bytes.TrimSpace(r.fields["contourDemZoom"])
	if len(raw) == 0 || string(raw) == "null" {
		return "", nil
	}
	z, err := strconv.Atoi(string(raw))
	if err != nil || z < 0 || z > 12 {
		return "", exitMsg(fmt.Sprintf("Region '%s': \"contourDemZoom\" must be a whole zoom from 0 to 12 "+
			"(Mapterhorn's planet.pmtiles stops at 12), not %s.", r.ID, raw))
	}
	return strconv.Itoa(z), nil
}

// contourDEMs prints "<id> <zoom> <w> <s> <e> <n>" for each id given: the contourDemZoom,
// or "-" for fetch-dem.sh's own rule, and the bbox as bboxes prints it. What the contours
// stage fetches each region's DEM ahead with, and how it tells a region whose contours are
// traced at the rule's zoom from one whose are not.
func contourDEMs(out io.Writer, regions []*region, idList []string) error {
	by := map[string]*region{}
	for _, r := range regions {
		by[r.ID] = r
	}
	for _, id := range idList {
		r, ok := by[id]
		if !ok {
			return fmt.Errorf("no region %q in regions.json", id)
		}
		text, _, err := bbox(r)
		if err != nil {
			return err
		}
		zoom, err := contourDEMZoom(r)
		if err != nil {
			return err
		}
		if zoom == "" {
			zoom = "-"
		}
		fmt.Fprintln(out, id+" "+zoom+" "+strings.Join(text, " "))
	}
	return nil
}

const (
	demMetres = 30.0
	equator   = 40075016.685578488
	half      = equator / 2
)

// avalancheVars is build-avalanche.sh's region maths: the zoom range the DEM supports and,
// for each box the build covers (avalancheBoxes), its extent snapped to the tile grid at
// the finest zoom. See build-avalanche.sh for why each number is what it is. The float64()
// conversions stop Go fusing a multiply into the following add or subtract (FMA, which it
// may do on arm64), so each operation is rounded on its own and the grid comes out the
// same on every machine.
//
// One zoom range for all the boxes: ZMAX is the finest any of them needs, because the app
// draws an archive up to its header's maxzoom and a box that stopped short would show
// nothing there rather than overzoom; ZMIN is from the span of all of them together, the
// region-wide view. BBOX is their union, the archive's bounds.
func avalancheVars(out io.Writer, regions []*region, id, zminArg string) error {
	r, err := find(regions, id)
	if err != nil {
		return err
	}
	if !r.flag("avalanche") {
		return exitMsg(fmt.Sprintf("Region '%s' does not set \"avalanche\": true in regions.json. "+
			"This artifact is opt-in per region (A8) — add the flag if it is wanted here.", r.ID))
	}
	texts, boxes, err := avalancheBoxes(r)
	if err != nil {
		return err
	}
	for i, b := range boxes {
		if !(b[0] < b[2] && b[1] < b[3]) {
			return exitMsg(fmt.Sprintf("Region '%s' has an invalid bbox [%s].", r.ID, strings.Join(texts[i], ", ")))
		}
	}
	zminIn, err := strconv.Atoi(strings.TrimSpace(zminArg))
	if err != nil {
		return fmt.Errorf("ZMIN %q is not an integer", zminArg)
	}

	pi := math.Pi
	degToRad := pi / 180

	zmax := 0
	union := boxes[0]
	unionText := append([]string(nil), texts[0]...)
	for i, b := range boxes {
		lat := float64((b[1]+b[3])/2) * degToRad
		z := int(math.Ceil(math.Log2(float64(equator*math.Cos(lat)) / (512 * demMetres))))
		zmax = max(zmax, max(9, min(12, z)))
		for k := range 4 {
			if (k < 2 && b[k] < union[k]) || (k >= 2 && b[k] > union[k]) {
				union[k], unionText[k] = b[k], texts[i][k]
			}
		}
	}

	span := math.Max(union[2]-union[0], union[3]-union[1])
	zmin := max(zminIn, int(math.Ceil(math.Log2(360/span))))
	zmin = min(zmin, zmax)

	toMerc := func(lon, latitude float64) (float64, float64, error) {
		x := float64(lon*half) / 180.0
		t := math.Tan(pi/4 + float64(latitude*degToRad)/2)
		// At the pole tan is 0 and the log -Inf: no grid to snap to.
		if !(t > 0) {
			return 0, 0, fmt.Errorf("region %s: latitude %v has no Mercator y", r.ID, latitude)
		}
		y := float64(math.Log(t)*half) / pi
		return x, y, nil
	}
	tile := 2 * half / math.Pow(2, float64(zmax))
	snap := func(v float64, round func(float64) float64) float64 {
		return float64(round((v+half)/tile)*tile) - half
	}
	grids := make([][4]float64, len(boxes))
	for i, b := range boxes {
		x0, y0, err := toMerc(b[0], b[1])
		if err != nil {
			return err
		}
		x1, y1, err := toMerc(b[2], b[3])
		if err != nil {
			return err
		}
		grids[i] = [4]float64{snap(x0, math.Floor), snap(y0, math.Floor), snap(x1, math.Ceil), snap(y1, math.Ceil)}
	}

	// Each box is built and pyramided on its own, so two boxes must never make the same
	// tile: at the coarsest zoom, where tiles are biggest, their tiles must not meet.
	// Boxes that close are one box.
	coarse := 2 * half / math.Pow(2, float64(zmin))
	tiles := func(g [4]float64) [4]int {
		return [4]int{int(math.Floor((g[0] + half) / coarse)), int(math.Floor((g[1] + half) / coarse)),
			int(math.Ceil((g[2]+half)/coarse)) - 1, int(math.Ceil((g[3]+half)/coarse)) - 1}
	}
	for i := range grids {
		for j := i + 1; j < len(grids); j++ {
			a, b := tiles(grids[i]), tiles(grids[j])
			if a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3] {
				return exitMsg(fmt.Sprintf("Region '%s': avalancheBbox boxes %d and %d share a z%d tile. "+
					"Boxes that close must be one box.", r.ID, i+1, j+1, zmin))
			}
		}
	}

	fmt.Fprintf(out, "REGION_NAME=%s\n", shell.Quote(r.Name))
	fmt.Fprintf(out, "BBOX=%s\n", shell.Quote(strings.Join(unionText, ",")))
	fmt.Fprintf(out, "ZMAX=%d\nZMIN=%d\n", zmax, zmin)
	fmt.Fprintf(out, "RES=%s\n", metres(2*half/math.Pow(2, float64(zmax))/512))
	fmt.Fprintf(out, "BOXES=%d\n", len(boxes))
	for i, g := range grids {
		n := i + 1
		fmt.Fprintf(out, "BOX_%d_BBOX=%s\n", n, shell.Quote(strings.Join(texts[i], ",")))
		for k, name := range []string{"WEST", "SOUTH", "EAST", "NORTH"} {
			fmt.Fprintf(out, "BOX_%d_%s=%s\n", n, name, texts[i][k])
		}
		// Quoted so `eval` assigns all four numbers to TE; the caller then leaves it
		// unquoted so it word-splits back into gdalwarp's four -te arguments.
		fmt.Fprintf(out, "BOX_%d_TE=%s\n", n, shell.Quote(strings.Join([]string{
			metres(g[0]), metres(g[1]), metres(g[2]), metres(g[3])}, " ")))
	}
	return nil
}

// metres writes a Web Mercator coordinate or resolution for gdalwarp: the shortest digits
// that read back as the same double, never in exponent notation.
func metres(v float64) string { return strconv.FormatFloat(v, 'f', -1, 64) }

// ids prints "<id> <wants-terrain>" for each region, optionally only those setting FLAG
// to true and whose id matches REGEX (RE2 syntax).
func ids(out io.Writer, regions []*region, flag, pattern string) error {
	var re *regexp.Regexp
	if pattern != "" {
		var err error
		if re, err = regexp.Compile(pattern); err != nil {
			return fmt.Errorf("RATMAP_REGION_FILTER %q: %w", pattern, err)
		}
	}
	for _, r := range regions {
		if flag != "" && !r.flag(flag) {
			continue
		}
		if re != nil && !re.MatchString(r.ID) {
			continue
		}
		terrain := 1
		if !r.wantsTerrain() {
			terrain = 0
		}
		fmt.Fprintf(out, "%s %d\n", r.ID, terrain)
	}
	return nil
}

// capped prints the ids of the regions whose basemap stops short of a zoom.
func capped(out io.Writer, regions []*region, zoomArg string) error {
	zoom, err := strconv.Atoi(zoomArg)
	if err != nil {
		return fmt.Errorf("zoom %q is not an integer", zoomArg)
	}
	for _, r := range regions {
		if r.BasemapMaxzoom == nil {
			continue
		}
		ceiling, err := strconv.Atoi(r.BasemapMaxzoom.String())
		if err != nil {
			return fmt.Errorf("%s: basemapMaxzoom %s is not an integer", r.ID, r.BasemapMaxzoom)
		}
		if ceiling < zoom {
			fmt.Fprintln(out, r.ID)
		}
	}
	return nil
}

// bboxes prints "<id> <w> <s> <e> <n>" for each id given, the numbers as regions.json
// writes them — exactly as build-contours.sh and build-avalanche.sh hand them to
// fetch-dem.sh, which is what makes a DEM fetched from here the cache entry those scripts
// look for.
func bboxes(out io.Writer, regions []*region, idList []string) error {
	by := map[string]*region{}
	for _, r := range regions {
		by[r.ID] = r
	}
	for _, id := range idList {
		r, ok := by[id]
		if !ok {
			return fmt.Errorf("no region %q in regions.json", id)
		}
		text, _, err := bbox(r)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, id+" "+strings.Join(text, " "))
	}
	return nil
}

// estimatedBytes: "ID BYTES" for each region, from the catalogue's estimate (0 where it
// has none) — what the regions stage weights its progress bar by, since one region can be
// a thousand times another's download.
func estimatedBytes(out io.Writer, regions []*region, idList []string) error {
	by := map[string]*region{}
	for _, r := range regions {
		by[r.ID] = r
	}
	for _, id := range idList {
		r, ok := by[id]
		if !ok {
			return fmt.Errorf("no region %q in regions.json", id)
		}
		var n float64
		if r.EstimatedBytes != "" {
			var err error
			if n, err = r.EstimatedBytes.Float64(); err != nil {
				return fmt.Errorf("region %s: estimatedBytes %q", r.ID, r.EstimatedBytes)
			}
		}
		fmt.Fprintf(out, "%s %d\n", id, int64(n))
	}
	return nil
}

// distGB is the GB the regions stage still has to write, from the catalogue's own
// estimates, counting only regions whose basemap is not already built, with 10% headroom.
func distGB(out io.Writer, regions []*region, dist string) error {
	var total float64
	for _, r := range regions {
		if _, err := os.Stat(filepath.Join(dist, "regions", r.ID, r.ID+"-basemap.pmtiles")); err == nil {
			continue
		}
		if r.EstimatedBytes != "" {
			n, err := r.EstimatedBytes.Float64()
			if err != nil {
				return fmt.Errorf("region %s: estimatedBytes %q", r.ID, r.EstimatedBytes)
			}
			total += n
		}
	}
	fmt.Fprintln(out, int64(total*1.1/1e9))
	return nil
}

// peaksMem is the memory the peaks stage's prominence pass needs, as
// "<GB> <largest region> <its Mpx>" — see build-global.sh's peaks_mem_gb.
func peaksMem(out io.Writer, regions []*region, args []string) error {
	nums := make([]float64, 4)
	for i, a := range args {
		f, err := strconv.ParseFloat(strings.TrimSpace(a), 64)
		if err != nil {
			return fmt.Errorf("%q is not a number", a)
		}
		nums[i] = f
	}
	res, perFetch, perPx := nums[0], nums[2], nums[3]
	workers, err := strconv.Atoi(strings.TrimSpace(args[1]))
	if err != nil {
		return fmt.Errorf("WORKERS %q is not an integer", args[1])
	}
	if len(regions) == 0 {
		return errors.New("no regions")
	}
	type entry struct {
		id   string
		area float64
	}
	order := make([]entry, len(regions))
	for i, r := range regions {
		_, b, err := bbox(r)
		if err != nil {
			return err
		}
		order[i] = entry{r.ID, (b[2] - b[0]) * (b[3] - b[1])}
	}
	sort.SliceStable(order, func(i, j int) bool { return order[i].area < order[j].area })
	n := len(order)
	need := math.Inf(-1)
	var last float64
	for k, e := range order {
		px := e.area / (res * res)
		last = px
		v := float64(px*perPx)/(1<<30) + float64(perFetch*float64(min(workers, n-1-k)))
		need = math.Max(need, v)
	}
	fmt.Fprintf(out, "%d %s %d\n", int64(math.Ceil(need)), order[n-1].id, int64(math.RoundToEven(last/1e6)))
	return nil
}
