package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"ratmap/infra/tools/internal/golden"
)

func TestMain(m *testing.M) { golden.Main(m, main) }

// testdata/cases.tsv runs every subcommand, as build-region.sh, build-contours.sh,
// build-avalanche.sh and docker/build-global.sh call it, on a catalogue of real regions
// and crafted ones: an ampersand and a quote in a name, integer and -0.0 coordinates
// (printed as written), an inverted bbox, flags set to 1 and 0 (neither is true or
// false, so neither opts in or out), a null zoom cap, the southern hemisphere, near the
// Mercator limit. -update rewrites the goldens.
func TestGolden(t *testing.T) { golden.Run(t) }

func TestCappedListsRegionsBelowAZoom(t *testing.T) {
	path := filepath.Join(t.TempDir(), "regions.json")
	doc := `{"regions": [
		{"id": "whole", "bbox": [0, 0, 1, 1]},
		{"id": "fourteen", "bbox": [0, 0, 1, 1], "basemapMaxzoom": 14},
		{"id": "fifteen", "bbox": [0, 0, 1, 1], "basemapMaxzoom": 15},
		{"id": "thirteen", "bbox": [0, 0, 1, 1], "basemapMaxzoom": 13}
	]}`
	if err := os.WriteFile(path, []byte(doc), 0o644); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := run([]string{"capped", path, "15"}, &out); err != nil {
		t.Fatal(err)
	}
	if out.String() != "fourteen\nthirteen\n" {
		t.Errorf("got %q", out.String())
	}
}
