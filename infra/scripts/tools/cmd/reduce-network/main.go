// Command reduce-network cuts a basemap archive down to the lines the router reads.
//
//	reduce-network IN.pmtiles OUT.mbtiles NAME W,S,E,N
//
// IN is a `pmtiles extract` of the Protomaps basemap at the zooms a region's own basemap
// stops short of; OUT holds the same tiles with only their walkable `roads` lines, and is
// turned back into PMTiles by `pmtiles convert` (build-region.sh, which says why).
//
// What is kept is what src/routes/path-tiles.ts reads, and has to stay the same as it:
// lines of a kind in ROUTABLE_KINDS, with `kind`, `kind_detail`, `access` and `name`.
// `access` most of all — without it a private road reads as an open one.
//
// Geometry is copied byte for byte, never decoded. A leg routed over this has to be the leg
// the full basemap would have given, and it has to join a neighbouring region's full
// basemap at the border, where both have a line's end at the same point only because both
// came from the same tile.
package main

import (
	"bytes"
	"compress/gzip"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"

	_ "modernc.org/sqlite"

	"ratmap/infra/tools/internal/pmtiles"
)

const layerName = "roads"

// Protomaps `roads` kinds the router travels: ROUTABLE_KINDS in src/routes/path-tiles.ts.
var routable = map[string]bool{"path": true, "minor_road": true, "medium_road": true, "major_road": true}

// The properties it reads.
var kept = map[string]bool{"kind": true, "kind_detail": true, "access": true, "name": true}

const geomLineString = 2

func main() {
	if len(os.Args) != 5 {
		fmt.Fprintln(os.Stderr, "usage: reduce-network IN.pmtiles OUT.mbtiles NAME W,S,E,N")
		os.Exit(2)
	}
	if err := run(os.Args[1], os.Args[2], os.Args[3], os.Args[4], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "reduce-network:", err)
		os.Exit(1)
	}
}

func run(in, out, name, bounds string, report io.Writer) error {
	a, err := pmtiles.Open(in)
	if err != nil {
		return err
	}
	defer a.Close()
	if a.Header.TileType != pmtiles.TileTypeMVT {
		return fmt.Errorf("%s: not vector tiles", in)
	}
	if c := a.Header.TileCompression; c != 1 && c != 2 {
		return fmt.Errorf("%s: unsupported tile compression %d", in, c)
	}

	if err := os.Remove(out); err != nil && !os.IsNotExist(err) {
		return err
	}
	db, err := sql.Open("sqlite", out)
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, s := range []string{
		"CREATE TABLE metadata (name text, value text)",
		"CREATE TABLE tiles (zoom_level integer, tile_column integer, tile_row integer, tile_data blob)",
		"CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row)",
	} {
		if _, err := tx.Exec(s); err != nil {
			return err
		}
	}
	insert, err := tx.Prepare("INSERT INTO tiles VALUES (?,?,?,?)")
	if err != nil {
		return err
	}

	minZ, maxZ := int(a.Header.MinZoom), int(a.Header.MaxZoom)
	var tiles, lines int
	for z := minZ; z <= maxZ; z++ {
		// A run of identical tiles comes as the same slice each time.
		var last, lastOut []byte
		var lastLines int
		err := a.Each(z, func(x, y uint32, data []byte) error {
			if len(data) == 0 {
				return nil
			}
			if last == nil || &data[0] != &last[0] {
				reduced, n, err := reduceTile(data, a.Header.TileCompression == 2)
				if err != nil {
					return fmt.Errorf("tile %d/%d/%d: %w", z, x, y, err)
				}
				last, lastOut, lastLines = data, reduced, n
			}
			if lastLines == 0 {
				return nil // The router reads a missing tile as one with no ways in it.
			}
			tiles++
			lines += lastLines
			_, err := insert.Exec(z, x, (1<<z)-1-int(y), lastOut)
			return err
		})
		if err != nil {
			return err
		}
	}
	// Every region has roads. None means the source changed its layer or its kinds, and
	// publishing that would bring back the silence this file exists to end.
	if lines == 0 {
		return fmt.Errorf("%s: no walkable lines found in its %q layer", in, layerName)
	}

	for _, kv := range [][2]string{
		{"name", name},
		{"format", "pbf"},
		{"type", "overlay"},
		{"version", "1"},
		{"description", "ratmap walkable network, cut from the Protomaps basemap"},
		{"attribution", "© OpenStreetMap contributors"},
		{"bounds", bounds},
		{"minzoom", strconv.Itoa(minZ)},
		{"maxzoom", strconv.Itoa(maxZ)},
		{"json", `{"vector_layers":[{"id":"roads","fields":{"kind":"String","kind_detail":"String","access":"String","name":"String"}}]}`},
	} {
		if _, err := tx.Exec("INSERT INTO metadata VALUES (?,?)", kv[0], kv[1]); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	fmt.Fprintf(report, "  %d tiles, %d lines at z%d-%d\n", tiles, lines, minZ, maxZ)
	return nil
}

// reduceTile returns the tile with only its walkable lines, gzipped, and how many it kept.
func reduceTile(data []byte, zipped bool) ([]byte, int, error) {
	if zipped {
		zr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, 0, err
		}
		if data, err = io.ReadAll(zr); err != nil {
			return nil, 0, err
		}
	}
	var out []byte
	lines := 0
	err := fields(data, func(num int, _ uint64, layer []byte) error {
		if num != 3 || layer == nil {
			return nil
		}
		reduced, n, err := reduceLayer(layer)
		if err != nil || n == 0 {
			return err
		}
		lines += n
		out = appendBytes(out, 3, reduced)
		return nil
	})
	if err != nil || lines == 0 {
		return nil, 0, err
	}
	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if _, err := zw.Write(out); err != nil {
		return nil, 0, err
	}
	if err := zw.Close(); err != nil {
		return nil, 0, err
	}
	return buf.Bytes(), lines, nil
}

// reduceLayer rewrites a layer (vector tile spec 2.1, 4.1) with the features and tags the
// router reads, and the keys and values those still use. Zero features for any layer but
// roads.
func reduceLayer(layer []byte) ([]byte, int, error) {
	var name string
	var keys []string
	var values, features [][]byte
	var version, extent uint64 = 1, 4096
	err := fields(layer, func(num int, v uint64, b []byte) error {
		switch num {
		case 1:
			name = string(b)
		case 2:
			features = append(features, b)
		case 3:
			keys = append(keys, string(b))
		case 4:
			values = append(values, b)
		case 5:
			extent = v
		case 15:
			version = v
		}
		return nil
	})
	if err != nil || name != layerName {
		return nil, 0, err
	}

	var outKeys, outValues table
	var outFeatures [][]byte
	for _, f := range features {
		var tags, geometry []byte
		var geomType uint64
		if err := fields(f, func(num int, v uint64, b []byte) error {
			switch num {
			case 2:
				tags = b
			case 3:
				geomType = v
			case 4:
				geometry = b
			}
			return nil
		}); err != nil {
			return nil, 0, err
		}
		if geomType != geomLineString {
			continue
		}

		type tag struct {
			key   string
			value []byte
		}
		var mine []tag
		kind := ""
		for len(tags) > 0 {
			k, n := binary.Uvarint(tags)
			if n <= 0 {
				return nil, 0, errors.New("a feature's tags end inside a number")
			}
			v, m := binary.Uvarint(tags[n:])
			if m <= 0 {
				return nil, 0, errors.New("a feature has a key with no value")
			}
			tags = tags[n+m:]
			if k >= uint64(len(keys)) || v >= uint64(len(values)) {
				return nil, 0, errors.New("a feature's tag is outside its layer's tables")
			}
			if !kept[keys[k]] {
				continue
			}
			mine = append(mine, tag{keys[k], values[v]})
			if keys[k] == "kind" {
				kind = stringValue(values[v])
			}
		}
		if !routable[kind] {
			continue
		}

		var outTags []byte
		for _, t := range mine {
			outTags = binary.AppendUvarint(outTags, outKeys.index([]byte(t.key)))
			outTags = binary.AppendUvarint(outTags, outValues.index(t.value))
		}
		feature := appendBytes(nil, 2, outTags)
		feature = appendUint(feature, 3, geomLineString)
		outFeatures = append(outFeatures, appendBytes(feature, 4, geometry))
	}
	if len(outFeatures) == 0 {
		return nil, 0, nil
	}

	out := appendUint(nil, 15, version)
	out = appendBytes(out, 1, []byte(layerName))
	for _, f := range outFeatures {
		out = appendBytes(out, 2, f)
	}
	for _, k := range outKeys.rows {
		out = appendBytes(out, 3, k)
	}
	for _, v := range outValues.rows {
		out = appendBytes(out, 4, v)
	}
	return appendUint(out, 5, extent), len(outFeatures), nil
}

// stringValue is a layer value's string, or "" for one of another type.
func stringValue(value []byte) string {
	s := ""
	_ = fields(value, func(num int, _ uint64, b []byte) error {
		if num == 1 {
			s = string(b)
		}
		return nil
	})
	return s
}

// table is a layer's keys or values: each distinct row once, in order of first use.
type table struct {
	rows [][]byte
	at   map[string]uint64
}

func (t *table) index(row []byte) uint64 {
	if i, ok := t.at[string(row)]; ok {
		return i
	}
	if t.at == nil {
		t.at = map[string]uint64{}
	}
	i := uint64(len(t.rows))
	t.rows = append(t.rows, row)
	t.at[string(row)] = i
	return i
}

// fields calls fn for each field of a protobuf message: with its number, and its value, or
// its bytes when it is length-delimited (nil otherwise, never nil when it is).
func fields(msg []byte, fn func(num int, v uint64, b []byte) error) error {
	for len(msg) > 0 {
		tag, n := binary.Uvarint(msg)
		if n <= 0 {
			return errors.New("message ends inside a field tag")
		}
		msg = msg[n:]
		var v uint64
		var b []byte
		size := 0
		switch tag & 7 {
		case 0:
			if v, size = binary.Uvarint(msg); size <= 0 {
				return errors.New("message ends inside a number")
			}
		case 1:
			size = 8
		case 5:
			size = 4
		case 2:
			length, n := binary.Uvarint(msg)
			if n <= 0 || length > uint64(len(msg)-n) {
				return errors.New("message ends inside a field")
			}
			size = n + int(length)
			b = msg[n:size:size]
		default:
			return fmt.Errorf("unknown wire type %d", tag&7)
		}
		if size > len(msg) {
			return errors.New("message ends inside a field")
		}
		if err := fn(int(tag>>3), v, b); err != nil {
			return err
		}
		msg = msg[size:]
	}
	return nil
}

func appendUint(out []byte, num int, v uint64) []byte {
	return binary.AppendUvarint(binary.AppendUvarint(out, uint64(num)<<3), v)
}

func appendBytes(out []byte, num int, b []byte) []byte {
	out = binary.AppendUvarint(binary.AppendUvarint(out, uint64(num)<<3|2), uint64(len(b)))
	return append(out, b...)
}
