package index

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSweep(t *testing.T) {
	const week = 7 * 24 * time.Hour
	s := &Server{dir: t.TempDir(), keep: week, slots: make(chan struct{}, 1), making: map[string]bool{}}
	name := func(c string) string { return strings.Repeat(c, 64) }
	add := func(file string, age time.Duration) {
		t.Helper()
		file = filepath.Join(s.dir, file)
		if err := os.WriteFile(file, []byte("data"), 0o644); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(-age)
		if err := os.Chtimes(file, at, at); err != nil {
			t.Fatal(err)
		}
	}
	old, fresh := week+time.Hour, week-time.Hour
	add(name("a")+".head", old) // nobody asked
	add(name("a")+".preludes", old)
	add(name("b")+".head", fresh) // the head has the time of the last request
	add(name("b")+".preludes", 2*old)
	add(name("c")+".none", old)
	add(name("d")+".none", fresh)
	add(name("e")+".preludes", old) // a crash before the head
	add(name("f")+".head", old)     // somebody asks for the head
	add(name("f")+".preludes", old)
	add(name("0")+".head", old) // somebody asks for the preludes
	add(name("0")+".preludes", old)
	add(name("a")+firstFiles, fresh) // somebody told the first parts, which is no request for the index
	add(name("b")+firstFiles, old)
	add(name("1")+".head", old) // on its way
	s.making[name("1")] = true
	add("part-1", 2*partAge)
	add("part-2", 0)

	for _, path := range []string{name("f"), name("0") + "/preludes"} {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/docker.io/v2/library/nginx/index/sha256:"+path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d", path, w.Code)
		}
	}
	s.sweep()

	entries, err := os.ReadDir(s.dir)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, e := range entries {
		got = append(got, e.Name())
	}
	want := []string{name("0") + ".head", name("0") + ".preludes", name("1") + ".head", name("b") + firstFiles, name("b") + ".head", name("b") + ".preludes",
		name("d") + ".none", name("f") + ".head", name("f") + ".preludes", "part-2"}
	if !slices.Equal(got, want) {
		t.Errorf("got  %q\nwant %q", got, want)
	}
	if len(s.making) != 1 {
		t.Errorf("making: %v", s.making)
	}
}
