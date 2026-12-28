package index

import (
	"archive/tar"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"encoding/json"
	"io"
	"math/rand/v2"
	"os"
	"path"
	"strings"
	"testing"
)

// layer is a tar with files that compress well and ones that do not.
func layer(t *testing.T) []byte {
	t.Helper()
	rnd := rand.New(rand.NewPCG(1, 2))
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	for i := range 60 {
		data := make([]byte, rnd.IntN(300000))
		for j := range data {
			data[j] = byte(rnd.IntN(4 + i*4))
		}
		name := strings.Repeat("long/", i) + "file" // over 100 characters: pax
		if err := w.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(data))}); err != nil {
			t.Fatal(err)
		}
		w.Write(data)
	}
	w.WriteHeader(&tar.Header{Name: "link", Linkname: "file", Typeflag: tar.TypeSymlink})
	w.Close()
	return b.Bytes()
}

type wire struct {
	Size   int64     `json:"size"`
	Places [][]int64 `json:"places"`
}

// check unpacks every part of a blob, and all of it from every place.
func check(t *testing.T, blob, want []byte, span int64) {
	t.Helper()
	var hb, preludes bytes.Buffer
	if err := build(bytes.NewReader(blob), span, &hb, &preludes); err != nil {
		t.Fatal(err)
	}
	z, err := gzip.NewReader(&hb)
	if err != nil {
		t.Fatal(err)
	}
	all, _ := io.ReadAll(z)
	line, names, _ := bytes.Cut(all, []byte("\n"))
	var h wire
	if err := json.Unmarshal(line, &h); err != nil {
		t.Fatal(err)
	}
	if h.Size != int64(len(want)) {
		t.Fatalf("size %d, want %d", h.Size, len(want))
	}
	t.Logf("%d places, preludes of %d bytes, %d bytes of names", len(h.Places), preludes.Len(), len(names))
	part := func(i, j int) {
		a, b := h.Places[i], h.Places[j]
		s := append([]byte{}, preludes.Bytes()[a[3]:a[3]+a[4]]...)
		s = append(s, blob[a[1]:b[2]]...)
		for k := range b[7] {
			s = append(s, byte(b[6]>>(8*k)))
		}
		r := bytes.NewReader(s)
		got, err := io.ReadAll(flate.NewReader(r))
		if err != nil {
			t.Fatalf("part %d-%d: %v", i, j, err)
		}
		if r.Len() != 0 {
			t.Fatalf("part %d-%d: %d bytes behind the end", i, j, r.Len())
		}
		if !bytes.Equal(got[a[5]:], want[a[0]:b[0]]) {
			t.Fatalf("part %d-%d differs", i, j)
		}
	}
	n := len(h.Places) - 1
	for i := range n {
		part(i, i+1)
	}
	for i := 0; i < n; i += 1 + n/8 {
		part(i, n)
	}
	// the names give the same files as the whole tar
	pos, r := int64(0), tar.NewReader(bytes.NewReader(want))
	for {
		e, err := r.Next()
		if err != nil {
			break
		}
		if !bytes.Contains(names, []byte(path.Base(e.Name))) {
			t.Fatalf("%s is missing", e.Name)
		}
		pos++
	}
	if pos == 0 {
		t.Fatal("no files")
	}
}

func TestParts(t *testing.T) {
	want := layer(t)
	for _, level := range []int{gzip.NoCompression, gzip.BestSpeed, gzip.DefaultCompression, gzip.HuffmanOnly} {
		var b bytes.Buffer
		z, _ := gzip.NewWriterLevel(&b, level)
		z.Name = "layer"
		z.Write(want)
		z.Close()
		check(t, b.Bytes(), want, 64<<10)
		check(t, b.Bytes(), want, 1)
	}
}

// LAYER is the file of a real one.
func TestLayer(t *testing.T) {
	file := os.Getenv("LAYER")
	if file == "" {
		t.Skip("no LAYER")
	}
	blob, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	z, err := gzip.NewReader(bytes.NewReader(blob))
	if err != nil {
		t.Fatal(err)
	}
	want, err := io.ReadAll(z)
	if err != nil {
		t.Fatal(err)
	}
	check(t, blob, want, 256<<10)
}

func TestNoIndex(t *testing.T) {
	var b bytes.Buffer
	for range 2 {
		z := gzip.NewWriter(&b)
		z.Write([]byte("member"))
		z.Close()
	}
	for name, blob := range map[string][]byte{"members": b.Bytes(), "zstd": append([]byte{0x28, 0xb5, 0x2f, 0xfd}, make([]byte, 20)...)} {
		if err := build(bytes.NewReader(blob), 1, io.Discard, io.Discard); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	z := b.Bytes()[:20]
	if err := build(bytes.NewReader(z), 1, io.Discard, io.Discard); err == nil {
		t.Error("a blob that is cut off: no error")
	}
}
