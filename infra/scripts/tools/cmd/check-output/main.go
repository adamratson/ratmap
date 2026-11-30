// Command check-output runs the build scripts' regression checks on what they built: a
// parsing or schema change that silently breaks a property should fail the build here,
// not be discovered on a mountain.
//
//	check-output peaks FILE              # build-peaks.sh: known summit elevations
//	check-output munros FILE             # build-peaks.sh: the Munro count
//	check-output sac FILE                # build-sac.sh: known paths' hardest grades
//	check-output terrain-features FILE   # build-terrain-features.sh: every kind present
//	check-output landmarks FILE          # build-landmarks.sh: every kind present, all points
//	check-output detail FILE             # build-detail.sh: every kind present, right shapes
//	check-output parking FILE            # build-parking.sh: enough car parks, all sized points
//	check-output huts FILE               # build-huts.sh: every kind present, all points
//	check-output routes FILE             # build-routes.sh: every network present, lines, named
//	check-output access FILE             # build-access.sh: enough ways, all lines, all admitted
//
// Each prints a line per assertion and exits 1 with a FAIL line when one fails. The
// expected values and why each was chosen are documented beside the calls in the scripts.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"

	"ratmap/infra/tools/internal/rawjson"
)

// failure is a failed assertion: the message on stderr, status 1.
type failure string

func (f failure) Error() string { return string(f) }

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: check-output peaks|munros|sac|terrain-features|landmarks|detail|parking|huts|routes|access FILE")
		os.Exit(2)
	}
	checks := map[string]func(string, io.Writer) error{
		"peaks": peaks, "munros": munros, "sac": sac, "terrain-features": terrainFeatures,
		"landmarks": landmarks,
		"detail":    detail,
		"parking":   parking,
		"huts":      huts,
		"routes":    routes,
		"access":    access,
	}
	check, ok := checks[os.Args[1]]
	if !ok {
		fmt.Fprintln(os.Stderr, "usage: check-output peaks|munros|sac|terrain-features|landmarks|detail|parking|huts|routes|access FILE")
		os.Exit(2)
	}
	if err := check(os.Args[2], os.Stdout); err != nil {
		var f failure
		if errors.As(err, &f) {
			fmt.Fprintln(os.Stderr, string(f))
		} else {
			fmt.Fprintln(os.Stderr, "check-output:", err)
		}
		os.Exit(1)
	}
}

// eachProps calls fn with every feature's properties, a feature with none getting an
// empty set. Blank lines are skipped and a GeoJSONSeq record separator is stripped.
func eachProps(path string, fn func(map[string]json.RawMessage) error) error {
	return eachFeature(path, func(p map[string]json.RawMessage, _ string) error { return fn(p) })
}

// eachFeature is eachProps with the feature's geometry type as well ("" for none).
func eachFeature(path string, fn func(props map[string]json.RawMessage, geometry string) error) error {
	return eachGeometry(path, func(p map[string]json.RawMessage, g geometry) error { return fn(p, g.Type) })
}

// geometry is a feature's geometry, its coordinates left unparsed until asked for.
type geometry struct {
	Type        string          `json:"type"`
	Coordinates json.RawMessage `json:"coordinates"`
}

// point is a Point's position; ok=false for any other geometry, or none.
func (g geometry) point() (lon, lat float64, ok bool) {
	var c []float64
	if g.Type != "Point" || json.Unmarshal(g.Coordinates, &c) != nil || len(c) < 2 {
		return 0, 0, false
	}
	return c[0], c[1], true
}

// eachGeometry is eachProps with the feature's whole geometry (empty for none).
func eachGeometry(path string, fn func(props map[string]json.RawMessage, g geometry) error) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<20)
	for n := 1; ; n++ {
		line, rerr := r.ReadBytes('\n')
		if text := bytes.TrimSpace(bytes.TrimLeft(line, "\x1e")); len(text) > 0 {
			var feature struct {
				Properties map[string]json.RawMessage `json:"properties"`
				Geometry   *geometry                  `json:"geometry"`
			}
			if err := json.Unmarshal(text, &feature); err != nil {
				return fmt.Errorf("%s: line %d: %w", path, n, err)
			}
			var g geometry
			if feature.Geometry != nil {
				g = *feature.Geometry
			}
			if err := fn(feature.Properties, g); err != nil {
				return fmt.Errorf("%s: line %d: %w", path, n, err)
			}
		}
		if rerr == io.EOF {
			return nil
		}
		if rerr != nil {
			return rerr
		}
	}
}

// number is a JSON number's value and its text as written; ok=false for anything else,
// a numeric string included (which json.Number alone would accept).
func number(raw json.RawMessage) (float64, string, bool) {
	raw = bytes.TrimSpace(raw)
	var n json.Number
	if len(raw) == 0 || raw[0] == '"' || json.Unmarshal(raw, &n) != nil {
		return 0, "", false
	}
	f, err := n.Float64()
	return f, n.String(), err == nil
}

// peaks checks known summit elevations: the first peak whose name starts with the
// summit's (OSM often carries a multilingual name — Zla Kolata is tagged "Zla Kolata /
// Kollate e Keqe") and that stands within `near` of where the summit is.
//
// The position is what makes it that summit. On name alone, the planet holds others: the
// 2026-11-30 global run failed "Ben Nevis ele=2682" on a namesake outside Scotland, once
// build-peaks.sh began concatenating continents (africa first) where `osmium merge` had
// sorted the whole planet by node id, which had put Scotland's first by luck. "Mont Blanc
// de Cheilon" (3870 m, Valais) shares Mont Blanc's prefix the same way. Positions read from
// the summit nodes in Geofabrik's extracts (2026-11-30); Mont Blanc's is its published one,
// no cached extract holding it. Within `near`, the order is a continent's own, by node id.
func peaks(path string, out io.Writer) error {
	expected := []struct {
		name     string
		ele      float64
		lon, lat float64
	}{
		{"Ben Nevis", 1345, -5.0035, 56.7969},
		{"Mont Blanc", 4808, 6.8650, 45.8326},
		{"Bobotov Kuk", 2523, 19.0347, 43.1281},
		{"Zla Kolata", 2535, 19.8960, 42.4849},
	}
	const tolerance = 2
	const near = 0.1 // degrees, in latitude and in longitude

	type ele struct {
		v    float64
		text string
	}
	byName := map[string]ele{}
	err := eachGeometry(path, func(p map[string]json.RawMessage, g geometry) error {
		name, ok := rawjson.String(p["name"])
		v, text, isNum := number(p["ele"])
		lon, lat, isPoint := g.point()
		if !ok || !isNum || !isPoint {
			return nil
		}
		for _, e := range expected {
			if math.Abs(lon-e.lon) > near || math.Abs(lat-e.lat) > near {
				continue
			}
			if _, seen := byName[e.name]; !seen && strings.HasPrefix(name, e.name) {
				byName[e.name] = ele{v, text}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	checked := 0
	for _, e := range expected {
		actual, ok := byName[e.name]
		if !ok {
			fmt.Fprintf(out, "  (skip %s: not in this extract)\n", e.name)
			continue
		}
		if math.Abs(actual.v-e.ele) > tolerance {
			return failure(fmt.Sprintf("FAIL: %s ele=%s, expected ~%d", e.name, actual.text, int(e.ele)))
		}
		fmt.Fprintf(out, "  OK %s: %s m\n", e.name, actual.text)
		checked++
	}
	if checked == 0 {
		fmt.Fprintln(out, "  (no known summits in this extract — elevation assertions skipped)")
	}
	return nil
}

// munros checks the Munro count: 282, the SMC's current published count.
func munros(path string, out io.Writer) error {
	const want = 282
	count := 0
	err := eachProps(path, func(p map[string]json.RawMessage) error {
		lists := ""
		if v, ok := p["lists"]; ok {
			s, isStr := rawjson.String(v)
			if !isStr {
				return fmt.Errorf("lists is %s, not a string", v)
			}
			lists = s
		}
		for _, l := range strings.Split(lists, ";") {
			if l == "munro" {
				count++
				break
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	switch {
	case count == 0:
		fmt.Fprintln(out, "  (no munro=yes nodes in this extract — count assertion skipped)")
	case count != want:
		return failure(fmt.Sprintf("FAIL: %d munros, expected %d", count, want))
	default:
		fmt.Fprintf(out, "  OK %d munros\n", count)
	}
	return nil
}

// sac checks the hardest grade on known named paths, and that more than one grade
// survived — a build whose output is a single grade means the parser has collapsed the
// scale.
func sac(path string, out io.Writer) error {
	expected := []struct {
		name  string
		grade int64
	}{{"Ben Nevis Mountain Path", 2}, {"West Highland Way", 1}, {"Aonach Eagach", 5}}
	hardest := map[string]int64{}
	histogram := map[int64]int{}
	err := eachProps(path, func(p map[string]json.RawMessage) error {
		grade, err := strconv.ParseInt(string(bytes.TrimSpace(p["t"])), 10, 64)
		if err != nil {
			return fmt.Errorf("t is %s, not a grade", p["t"])
		}
		histogram[grade]++
		if name, ok := rawjson.String(p["name"]); ok {
			for _, e := range expected {
				if e.name == name {
					hardest[name] = max(hardest[name], grade)
				}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	checked := 0
	for _, e := range expected {
		actual, ok := hardest[e.name]
		if !ok {
			fmt.Fprintf(out, "  (skip %s: not in this extract)\n", e.name)
			continue
		}
		if actual != e.grade {
			return failure(fmt.Sprintf("FAIL: %s hardest grade %d, expected %d", e.name, actual, e.grade))
		}
		fmt.Fprintf(out, "  OK %s: T%d\n", e.name, e.grade)
		checked++
	}
	var present []int64
	for g := range histogram {
		present = append(present, g)
	}
	sort.Slice(present, func(i, j int) bool { return present[i] < present[j] })
	parts := make([]string, len(present))
	for i, g := range present {
		parts[i] = "T" + strconv.FormatInt(g, 10) + " x" + strconv.Itoa(histogram[g])
	}
	fmt.Fprintf(out, "  grades present: %s\n", strings.Join(parts, ", "))
	if len(present) < 2 {
		return failure("FAIL: fewer than two distinct grades in the whole build")
	}
	if checked == 0 {
		fmt.Fprintln(out, "  (no known paths in this extract — grade assertions skipped)")
	}
	return nil
}

// terrainFeatures checks that all four kinds are present in meaningful numbers, or the
// filter/normalize step has silently collapsed.
func terrainFeatures(path string, out io.Writer) error {
	minimum := []struct {
		kind string
		n    int
	}{{"scree", 20}, {"shingle", 5}, {"rock", 5}, {"stone", 5}}
	histogram := map[string]int{}
	err := eachProps(path, func(p map[string]json.RawMessage) error {
		kv, ok := p["kind"]
		if !ok {
			return errors.New(`no "kind"`)
		}
		histogram[rawjson.Text(kv)]++
		return nil
	})
	if err != nil {
		return err
	}
	sorted := []string{"rock", "scree", "shingle", "stone"}
	parts := make([]string, len(sorted))
	for i, k := range sorted {
		parts[i] = fmt.Sprintf("%s x%d", k, histogram[k])
	}
	fmt.Fprintf(out, "  by kind: %s\n", strings.Join(parts, ", "))
	var missing []string
	for _, m := range minimum {
		if histogram[m.kind] < m.n {
			missing = append(missing, fmt.Sprintf("%s (%d < %d)", m.kind, histogram[m.kind], m.n))
		}
	}
	if len(missing) > 0 {
		return failure("FAIL: implausibly few features for " + strings.Join(missing, ", ") +
			" — filter or normalize step likely broken")
	}
	if len(histogram) < 2 {
		return failure("FAIL: fewer than two distinct kinds in the whole build")
	}
	return nil
}

// landmarks checks that all six kinds are present in meaningful numbers, as
// terrainFeatures does, and that every feature is a Point: the app draws each as one
// symbol, and an area that slipped past normalize-landmarks' centroid step would repeat
// its icon in every tile it touches.
func landmarks(path string, out io.Writer) error {
	minimum := []struct {
		kind string
		n    int
	}{{"mast", 20}, {"tower", 10}, {"survey_point", 5}, {"cairn", 5}, {"lighthouse", 2}, {"wind_turbine", 50}}
	histogram := map[string]int{}
	notPoints := 0
	err := eachFeature(path, func(p map[string]json.RawMessage, geometry string) error {
		kv, ok := p["kind"]
		if !ok {
			return errors.New(`no "kind"`)
		}
		histogram[rawjson.Text(kv)]++
		if geometry != "Point" {
			notPoints++
		}
		return nil
	})
	if err != nil {
		return err
	}
	sorted := []string{"cairn", "lighthouse", "mast", "survey_point", "tower", "wind_turbine"}
	parts := make([]string, len(sorted))
	for i, k := range sorted {
		parts[i] = fmt.Sprintf("%s x%d", k, histogram[k])
	}
	fmt.Fprintf(out, "  by kind: %s\n", strings.Join(parts, ", "))
	if notPoints > 0 {
		return failure(fmt.Sprintf("FAIL: %d features are not points — normalize-landmarks' centroid step likely broken", notPoints))
	}
	var missing []string
	for _, m := range minimum {
		if histogram[m.kind] < m.n {
			missing = append(missing, fmt.Sprintf("%s (%d < %d)", m.kind, histogram[m.kind], m.n))
		}
	}
	if len(missing) > 0 {
		return failure("FAIL: implausibly few features for " + strings.Join(missing, ", ") +
			" — filter or normalize step likely broken")
	}
	return nil
}

// detail checks build-detail.sh's output the way landmarks does: every kind present in
// meaningful numbers, and each in the geometry it is drawn as — the field boundaries and
// power lines as lines, the rest as points. Thresholds are two orders of magnitude below
// Scotland alone (normalize-detail over scotland-latest.osm.pbf, 2026-10-27; the counts
// are beside each), loose enough for a narrow test extract, tight enough that a broken
// filter, which produces zero, still fails.
func detail(path string, out io.Writer) error {
	minimum := []struct {
		kind string
		n    int
	}{
		{"wall", 1000},            // 198,680
		{"fence", 1000},           // 199,849
		{"power_line", 20},        // 2,447
		{"minor_power_line", 300}, // 39,020
		{"pylon", 100},            // 16,405
		{"gate", 1000},            // 103,083
		{"stile", 10},             // 1,305
		{"cattle_grid", 50},       // 5,003
		{"ford", 80},              // 8,450
	}
	lines := map[string]bool{"wall": true, "fence": true, "power_line": true, "minor_power_line": true}
	histogram := map[string]int{}
	misshapen := 0
	err := eachFeature(path, func(p map[string]json.RawMessage, geometry string) error {
		kv, ok := p["kind"]
		if !ok {
			return errors.New(`no "kind"`)
		}
		kind := rawjson.Text(kv)
		histogram[kind]++
		want := "Point"
		if lines[kind] {
			want = "LineString"
		}
		if geometry != want {
			misshapen++
		}
		return nil
	})
	if err != nil {
		return err
	}
	parts := make([]string, len(minimum))
	for i, m := range minimum {
		parts[i] = fmt.Sprintf("%s x%d", m.kind, histogram[m.kind])
	}
	fmt.Fprintf(out, "  by kind: %s\n", strings.Join(parts, ", "))
	if misshapen > 0 {
		return failure(fmt.Sprintf("FAIL: %d features are not the shape their kind is drawn as — normalize-detail likely broken", misshapen))
	}
	var missing []string
	for _, m := range minimum {
		if histogram[m.kind] < m.n {
			missing = append(missing, fmt.Sprintf("%s (%d < %d)", m.kind, histogram[m.kind], m.n))
		}
	}
	if len(missing) > 0 {
		return failure("FAIL: implausibly few features for " + strings.Join(missing, ", ") +
			" — filter or normalize step likely broken")
	}
	return nil
}

// parking checks build-parking.sh's output: car parks in meaningful numbers, every one a
// Point — an area that slipped past normalize-parking's centroid step would repeat its
// sign in every tile it touches — and every one carrying the `size` the app ranks by.
//
// The floor is two orders of magnitude below Scotland's ~30,000 kept car parks (39,407
// amenity=parking less the private and restricted, measured against
// scotland-latest.osm.pbf, 2026-10-28): loose enough for a narrow test extract, tight
// enough that a broken filter, which produces zero, still fails.
func parking(path string, out io.Writer) error {
	const minimum = 100
	total, named, customers, notPoints, unsized := 0, 0, 0, 0, 0
	err := eachFeature(path, func(p map[string]json.RawMessage, geometry string) error {
		total++
		if _, ok := rawjson.String(p["name"]); ok {
			named++
		}
		if _, ok := p["customers"]; ok {
			customers++
		}
		if size, ok := p["size"]; !ok || len(size) == 0 || size[0] == '"' || string(size) == "null" {
			unsized++
		}
		if geometry != "Point" {
			notPoints++
		}
		return nil
	})
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "  car parks: %d (%d named, %d customers only)\n", total, named, customers)
	if notPoints > 0 {
		return failure(fmt.Sprintf("FAIL: %d features are not points — normalize-parking's centroid step likely broken", notPoints))
	}
	if unsized > 0 {
		return failure(fmt.Sprintf("FAIL: %d car parks have no numeric size — the app ranks by it", unsized))
	}
	if total < minimum {
		return failure(fmt.Sprintf("FAIL: implausibly few car parks (%d < %d) — filter or normalize step likely broken", total, minimum))
	}
	return nil
}

// huts checks build-huts.sh's output the way landmarks does: every kind present in
// meaningful numbers, every feature a Point. Thresholds are two orders of magnitude below
// Scotland alone (normalize-huts over scotland-latest.osm.pbf, 2026-11-18; the counts are
// beside each), loose enough for a narrow test extract, tight enough that a broken filter,
// which produces zero, still fails.
func huts(path string, out io.Writer) error {
	minimum := []struct {
		kind string
		n    int
	}{{"hut", 1}, {"shelter", 5}, {"campsite", 4}, {"water", 4}, {"spring", 3}}
	histogram := map[string]int{}
	notPoints := 0
	err := eachFeature(path, func(p map[string]json.RawMessage, geometry string) error {
		kv, ok := p["kind"]
		if !ok {
			return errors.New(`no "kind"`)
		}
		histogram[rawjson.Text(kv)]++
		if geometry != "Point" {
			notPoints++
		}
		return nil
	})
	if err != nil {
		return err
	}
	parts := make([]string, len(minimum))
	for i, m := range minimum {
		parts[i] = fmt.Sprintf("%s x%d", m.kind, histogram[m.kind])
	}
	fmt.Fprintf(out, "  by kind: %s\n", strings.Join(parts, ", "))
	if notPoints > 0 {
		return failure(fmt.Sprintf("FAIL: %d features are not points — normalize-huts' centroid step likely broken", notPoints))
	}
	var missing []string
	for _, m := range minimum {
		if histogram[m.kind] < m.n {
			missing = append(missing, fmt.Sprintf("%s (%d < %d)", m.kind, histogram[m.kind], m.n))
		}
	}
	if len(missing) > 0 {
		return failure("FAIL: implausibly few features for " + strings.Join(missing, ", ") +
			" — filter or normalize step likely broken")
	}
	return nil
}

// routes checks build-routes.sh's output: every feature a LineString on one of the three
// networks the app draws (iwn, nwn, rwn: ROUTE_NETWORKS in src/overlays/routes.ts),
// national and regional routes both present in meaningful numbers, and most of them named
// — a broken parent or label step leaves names off while every count still passes. No
// floor for international routes: Scotland has none of its own ways at that level (its
// E-path pieces are national stages). Local routes (lwn) are not kept since 2026-11-27
// (normalize-routes), so one in the output is a broken level step, like any network the
// app does not draw.
//
// Counted in lines, after normalize-routes has joined each route's ways. Floors are 30
// times below Scotland alone (normalize-routes over scotland-latest.osm.pbf, 2026-11-18:
// 195 national and 158 regional lines), loose enough for a narrow test extract, tight
// enough that a broken filter, which produces zero, still fails.
func routes(path string, out io.Writer) error {
	minimum := []struct {
		network string
		n       int
	}{{"nwn", 5}, {"rwn", 5}}
	histogram, named := map[string]int{}, map[string]int{}
	notLines, unknown := 0, map[string]int{}
	err := eachFeature(path, func(p map[string]json.RawMessage, geometry string) error {
		net, ok := rawjson.String(p["network"])
		if !ok {
			return errors.New(`no "network"`)
		}
		switch net {
		case "iwn", "nwn", "rwn":
		default:
			unknown[net]++
		}
		histogram[net]++
		if _, ok := rawjson.String(p["name"]); ok {
			named[net]++
		}
		if geometry != "LineString" {
			notLines++
		}
		return nil
	})
	if err != nil {
		return err
	}
	parts := []string{}
	for _, net := range []string{"iwn", "nwn", "rwn"} {
		parts = append(parts, fmt.Sprintf("%s x%d (%d named)", net, histogram[net], named[net]))
	}
	fmt.Fprintf(out, "  lines by network: %s\n", strings.Join(parts, ", "))
	if len(unknown) > 0 {
		var nets []string
		total := 0
		for net, n := range unknown {
			nets = append(nets, fmt.Sprintf("%s x%d", net, n))
			total += n
		}
		sort.Strings(nets)
		return failure(fmt.Sprintf("FAIL: %d features have a network the app does not draw (%s) — normalize-routes' level step likely broken", total, strings.Join(nets, ", ")))
	}
	if notLines > 0 {
		return failure(fmt.Sprintf("FAIL: %d features are not LineStrings — the way export likely changed", notLines))
	}
	var missing []string
	for _, m := range minimum {
		if histogram[m.network] < m.n {
			missing = append(missing, fmt.Sprintf("%s (%d < %d)", m.network, histogram[m.network], m.n))
		}
	}
	if len(missing) > 0 {
		return failure("FAIL: implausibly few lines for " + strings.Join(missing, ", ") +
			" — filter or join step likely broken")
	}
	major, majorNamed := 0, 0
	for _, net := range []string{"iwn", "nwn", "rwn"} {
		major += histogram[net]
		majorNamed += named[net]
	}
	if majorNamed*2 < major {
		return failure(fmt.Sprintf("FAIL: only %d of %d international, national and regional route lines are named — normalize-routes' label step likely broken", majorNamed, major))
	}
	return nil
}

// access checks build-access.sh's output: enough ways, every one a line, and every one
// admitted by a walkable `foot` or, with no `foot`, a right-of-way `designation` — the two
// properties normalize-access carries, so a filter or normalizer change that lets a bare
// private drive through fails here rather than routing someone up it. The floor is two
// orders of magnitude below Scotland alone (876 such ways in scotland-latest.osm.pbf,
// 2026-11-18): loose enough for a narrow test extract, and a broken filter produces zero.
func access(path string, out io.Writer) error {
	walkableFoot := map[string]bool{"yes": true, "designated": true, "permissive": true}
	publicDesignation := map[string]bool{
		"public_footpath": true, "public_bridleway": true, "restricted_byway": true,
		"byway_open_to_all_traffic": true, "core_path": true,
	}
	const minimum = 5
	total, byFoot, notLines, unadmitted := 0, 0, 0, 0
	err := eachFeature(path, func(p map[string]json.RawMessage, geometry string) error {
		total++
		if geometry != "LineString" && geometry != "MultiLineString" {
			notLines++
		}
		foot, hasFoot := rawjson.String(p["foot"])
		designation, _ := rawjson.String(p["designation"])
		switch {
		case hasFoot && walkableFoot[foot]:
			byFoot++
		case !hasFoot && publicDesignation[designation]:
		default:
			unadmitted++
		}
		return nil
	})
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "  %d ways open on foot (%d by foot, %d by designation alone)\n", total, byFoot, total-byFoot-unadmitted)
	if notLines > 0 {
		return failure(fmt.Sprintf("FAIL: %d features are not lines — the export's geometry filter likely broken", notLines))
	}
	if unadmitted > 0 {
		return failure(fmt.Sprintf("FAIL: %d ways neither foot nor designation opens to walkers — normalize-access likely broken", unadmitted))
	}
	if total < minimum {
		return failure(fmt.Sprintf("FAIL: implausibly few ways (%d < %d) — filter or normalize step likely broken", total, minimum))
	}
	return nil
}
