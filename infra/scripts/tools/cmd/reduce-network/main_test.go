package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"reflect"
	"strings"
	"testing"
)

func text(s string) []byte { return appendBytes(nil, 1, []byte(s)) }

func feature(geomType uint64, geometry string, tags ...byte) []byte {
	f := appendUint(nil, 1, 99) // an id, which nothing reads
	f = appendBytes(f, 2, tags)
	f = appendUint(f, 3, geomType)
	return appendBytes(f, 4, []byte(geometry))
}

func layer(name string, keys []string, values []string, features ...[]byte) []byte {
	l := appendUint(nil, 15, 2)
	l = appendBytes(l, 1, []byte(name))
	for _, f := range features {
		l = appendBytes(l, 2, f)
	}
	for _, k := range keys {
		l = appendBytes(l, 3, []byte(k))
	}
	for _, v := range values {
		l = appendBytes(l, 4, text(v))
	}
	return appendUint(l, 5, 8192)
}

type line struct {
	geometry string
	tags     map[string]string
}

func decode(t *testing.T, tile []byte) (lines []line, keys []string, extent uint64) {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(tile))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(fields(raw, func(_ int, _ uint64, l []byte) error {
		var values []string
		var features [][]byte
		must(fields(l, func(num int, v uint64, b []byte) error {
			switch num {
			case 1:
				if string(b) != "roads" {
					t.Errorf("kept layer %q", b)
				}
			case 2:
				features = append(features, b)
			case 3:
				keys = append(keys, string(b))
			case 4:
				values = append(values, stringValue(b))
			case 5:
				extent = v
			}
			return nil
		}))
		for _, f := range features {
			got := line{tags: map[string]string{}}
			must(fields(f, func(num int, _ uint64, b []byte) error {
				if num == 2 {
					for i := 0; i < len(b); i += 2 {
						got.tags[keys[b[i]]] = values[b[i+1]]
					}
				}
				if num == 4 {
					got.geometry = string(b)
				}
				return nil
			}))
			lines = append(lines, got)
		}
		return nil
	}))
	return lines, keys, extent
}

func TestReduceTileKeepsWhatTheRouterReads(t *testing.T) {
	keys := []string{"kind", "sort_rank", "access", "name", "kind_detail"}
	values := []string{"rail", "path", "private", "Pony Track", "track", "minor_road", "highway"}
	tile := appendBytes(nil, 3, layer("water", []string{"kind"}, []string{"path"}, feature(2, "river", 0, 0)))
	tile = appendBytes(tile, 3, layer("roads", keys, values,
		feature(2, "rails", 0, 0),
		feature(2, "track", 0, 1, 1, 4, 2, 2, 3, 3, 4, 4),
		feature(3, "square", 0, 1),
		feature(2, "motorway", 0, 6),
		feature(2, "lane", 0, 5),
	))

	for _, zipped := range []bool{false, true} {
		in := tile
		if zipped {
			var buf bytes.Buffer
			zw := gzip.NewWriter(&buf)
			zw.Write(tile)
			zw.Close()
			in = buf.Bytes()
		}
		out, n, err := reduceTile(in, zipped)
		if err != nil {
			t.Fatal(err)
		}
		lines, outKeys, extent := decode(t, out)
		want := []line{
			{"track", map[string]string{"kind": "path", "access": "private", "name": "Pony Track", "kind_detail": "track"}},
			{"lane", map[string]string{"kind": "minor_road"}},
		}
		if n != 2 || !reflect.DeepEqual(lines, want) {
			t.Errorf("kept %d: %+v, want %+v", n, lines, want)
		}
		if extent != 8192 {
			t.Errorf("extent %d, want the layer's own", extent)
		}
		for _, k := range outKeys {
			if !kept[k] {
				t.Errorf("key %q left in the table", k)
			}
		}
	}
}

func TestReduceTileWithNothingToWalk(t *testing.T) {
	tile := appendBytes(nil, 3, layer("roads", []string{"kind"}, []string{"rail"}, feature(2, "rails", 0, 0)))
	if out, n, err := reduceTile(tile, false); out != nil || n != 0 || err != nil {
		t.Errorf("got %d bytes, %d lines, %v", len(out), n, err)
	}
}

func TestReduceTileRefusesADamagedOne(t *testing.T) {
	good := appendBytes(nil, 3, layer("roads", []string{"kind"}, []string{"path"}, feature(2, "way", 0, 0)))
	if _, _, err := reduceTile(good[:len(good)-3], false); err == nil {
		t.Error("a cut-short tile was accepted")
	}
	bad := appendBytes(nil, 3, layer("roads", []string{"kind"}, []string{"path"}, feature(2, "way", 0, 7)))
	if _, _, err := reduceTile(bad, false); err == nil || !strings.Contains(err.Error(), "outside its layer") {
		t.Errorf("a tag pointing nowhere gave %v", err)
	}
}
