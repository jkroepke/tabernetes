// indexer makes an index for the layers of a pull-through registry mirror, so
// that a page can start a pod with only the needed parts of its image (see
// index.go).
//
//	GET /v2/<repository>/index/<digest>            the head of the index
//	GET /v2/<repository>/index/<digest>/preludes   the preludes, for range requests
//	GET /v2/<repository>/index/<digest>/first      the parts that a pod reads first (first.go)
//	POST /v2/<repository>/index/<digest>/first     a page tells them after the start of a pod
//
// A layer without an index gives 404, and the page pulls the layer as a whole.
// The indexer then makes the index in the background, for the next visitor. It
// deletes an index that nobody asked for in a while (-keep).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

type server struct {
	upstream, dir string
	span          int64
	keep          time.Duration // 0: for good
	slots         chan struct{}
	mu            sync.Mutex
	making        map[string]bool // or deleting
}

var route = regexp.MustCompile(`^/v2/([a-z0-9][a-z0-9._/-]*)/index/sha256:([0-9a-f]{64})(/preludes|/first)?$`)

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Headers", "Authorization, Range")
	h.Set("Access-Control-Max-Age", "7200")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	m := route.FindStringSubmatch(r.URL.Path)
	if m == nil || strings.Contains(m[1], "..") || (r.Method != http.MethodGet && r.Method != http.MethodHead && (r.Method != http.MethodPost || m[3] != "/first")) {
		http.NotFound(w, r)
		return
	}
	if m[3] == "/first" {
		s.first(w, r, m[1], m[2])
		return
	}
	repo, digest, ext := m[1], m[2], ".head"
	if m[3] != "" {
		ext = ".preludes"
	}
	f, err := os.Open(filepath.Join(s.dir, digest+ext))
	if err != nil {
		if s.wanted(digest) {
			go s.make(repo, digest)
		}
		h.Set("Cache-Control", "no-store")
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	s.used(digest)
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Cache-Control", "public, max-age=31536000, immutable")
	http.ServeContent(w, r, "", time.Time{}, f)
}

// wanted reports whether somebody has to make the index: nobody does, and it
// is not known that there cannot be one.
func (s *server) wanted(digest string) bool {
	if _, err := os.Stat(filepath.Join(s.dir, digest+".none")); err == nil {
		return false
	}
	return s.claim(digest)
}

// claim takes the files of a layer, to make or to delete them.
func (s *server) claim(digest string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.making[digest] {
		return false
	}
	s.making[digest] = true
	return true
}

func (s *server) release(digest string) {
	s.mu.Lock()
	delete(s.making, digest)
	s.mu.Unlock()
}

func (s *server) make(repo, digest string) {
	defer s.release(digest)
	s.slots <- struct{}{}
	defer func() { <-s.slots }()
	start := time.Now()
	size, err := s.index(repo, digest)
	if errors.Is(err, errNoIndex) || errors.Is(err, errCorrupt) {
		if e := os.WriteFile(filepath.Join(s.dir, digest+".none"), []byte(err.Error()+"\n"), 0o644); e != nil {
			log.Print(e)
		}
	}
	if err != nil {
		log.Printf("%s sha256:%s: %v", repo, digest, err)
		return
	}
	log.Printf("%s sha256:%s: %d bytes in %s", repo, digest, size, time.Since(start).Round(time.Millisecond))
}

func (s *server) index(repo, digest string) (int64, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("%s/v2/%s/blobs/sha256:%s", s.upstream, repo, digest), nil)
	if err != nil {
		return 0, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("the registry says %s", res.Status)
	}
	return s.write(res.Body, digest)
}

// write makes the two files. The head comes last: with it, the index is there.
func (s *server) write(blob io.Reader, digest string) (int64, error) {
	var files [2]*os.File
	for i := range files {
		f, err := os.CreateTemp(s.dir, "part-*")
		if err != nil {
			return 0, err
		}
		defer os.Remove(f.Name())
		defer f.Close()
		files[i] = f
	}
	if err := build(blob, s.span, files[0], files[1]); err != nil {
		return 0, err
	}
	var size int64
	for _, f := range files {
		n, err := f.Seek(0, io.SeekCurrent)
		if err != nil {
			return 0, err
		}
		size += n
		if err := f.Close(); err != nil {
			return 0, err
		}
	}
	if err := os.Rename(files[1].Name(), filepath.Join(s.dir, digest+".preludes")); err != nil {
		return 0, err
	}
	return size, os.Rename(files[0].Name(), filepath.Join(s.dir, digest+".head"))
}

// used notes in the time of the head that somebody asked for the index, at most
// once an hour: a pod makes many requests.
func (s *server) used(digest string) {
	head := filepath.Join(s.dir, digest+".head")
	if fi, err := os.Stat(head); err != nil || time.Since(fi.ModTime()) < min(time.Hour, s.keep/8) {
		return
	}
	now := time.Now()
	if err := os.Chtimes(head, now, now); err != nil {
		log.Print(err)
	}
}

// partAge is more than it takes to make an index: such a file is of a process
// that ended before.
const partAge = time.Hour

// sweep deletes what nobody asked for in the time of keep, also the marks of
// layers without an index, and what a crash left behind.
func (s *server) sweep() {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		log.Print(err)
		return
	}
	digests := map[string]bool{}
	for _, e := range entries {
		if digest, _, ok := strings.Cut(e.Name(), "."); ok {
			digests[digest] = true
		} else if strings.HasPrefix(e.Name(), "part-") {
			if file := filepath.Join(s.dir, e.Name()); olderThan(file, partAge) {
				remove(file)
			}
		}
	}
	n := 0
	for digest := range digests {
		if s.expire(digest) {
			n++
		}
	}
	if n > 0 {
		log.Printf("deleted %d that nobody asked for in %s", n, s.keep)
	}
}

// expire deletes the files of a layer if all of them are old. A page that has
// the head already gets 404 for the preludes then, which makes the index again.
func (s *server) expire(digest string) bool {
	if !s.claim(digest) {
		return false
	}
	defer s.release(digest)
	var files []string
	for _, ext := range []string{".head", ".preludes", firstFiles, ".none"} { // without the head, there is no index
		file := filepath.Join(s.dir, digest+ext)
		if _, err := os.Stat(file); err != nil {
			continue
		}
		// the head has the time of the last request
		if (ext != ".preludes" && ext != firstFiles) || len(files) == 0 {
			if !olderThan(file, s.keep) {
				return false
			}
		}
		files = append(files, file)
	}
	for _, file := range files {
		remove(file)
	}
	return len(files) > 0
}

func olderThan(file string, age time.Duration) bool {
	fi, err := os.Stat(file)
	return err == nil && time.Since(fi.ModTime()) > age
}

func remove(file string) {
	if err := os.Remove(file); err != nil {
		log.Print(err)
	}
}

func main() {
	listen := flag.String("listen", "127.0.0.1:5001", "address")
	upstream := flag.String("upstream", "http://127.0.0.1:5000", "the registry mirror, without a login")
	dir := flag.String("dir", "index", "directory of the indexes")
	span := flag.Int64("span", 256<<10, "bytes of a layer between two places to start")
	parallel := flag.Int("parallel", 2, "layers at once")
	keep := flag.Duration("keep", 7*24*time.Hour, "delete an index that nobody asked for in this time, 0 keeps all")
	flag.Parse()
	if *keep < 0 {
		log.Fatal("-keep is negative")
	}
	if err := os.MkdirAll(*dir, 0o755); err != nil {
		log.Fatal(err)
	}
	s := &server{upstream: strings.TrimRight(*upstream, "/"), dir: *dir, span: *span, keep: *keep, slots: make(chan struct{}, *parallel), making: map[string]bool{}}
	if s.keep > 0 {
		go func() {
			for {
				s.sweep()
				time.Sleep(min(time.Hour, s.keep))
			}
		}()
	}
	log.Printf("listening on %s", *listen)
	log.Fatal((&http.Server{Addr: *listen, Handler: s, ReadHeaderTimeout: 10 * time.Second}).ListenAndServe())
}
