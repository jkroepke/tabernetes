// indexer makes an index for the layers of a pull-through registry mirror, so
// that a page can start a pod with only the needed parts of its image (see
// index.go).
//
//	GET /v2/<repository>/index/<digest>            the head of the index
//	GET /v2/<repository>/index/<digest>/preludes   the preludes, for range requests
//
// A layer without an index gives 404, and the page pulls the layer as a whole.
// The indexer then makes the index in the background, for the next visitor.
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
	slots         chan struct{}
	mu            sync.Mutex
	making        map[string]bool
}

var route = regexp.MustCompile(`^/v2/([a-z0-9][a-z0-9._/-]*)/index/sha256:([0-9a-f]{64})(/preludes)?$`)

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
	if m == nil || strings.Contains(m[1], "..") || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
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
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.making[digest] {
		return false
	}
	s.making[digest] = true
	return true
}

func (s *server) make(repo, digest string) {
	s.slots <- struct{}{}
	defer func() {
		<-s.slots
		s.mu.Lock()
		delete(s.making, digest)
		s.mu.Unlock()
	}()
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

func main() {
	listen := flag.String("listen", "127.0.0.1:5001", "address")
	upstream := flag.String("upstream", "http://127.0.0.1:5000", "the registry mirror, without a login")
	dir := flag.String("dir", "index", "directory of the indexes")
	span := flag.Int64("span", 256<<10, "bytes of a layer between two places to start")
	parallel := flag.Int("parallel", 2, "layers at once")
	flag.Parse()
	if err := os.MkdirAll(*dir, 0o755); err != nil {
		log.Fatal(err)
	}
	s := &server{upstream: strings.TrimRight(*upstream, "/"), dir: *dir, span: *span, slots: make(chan struct{}, *parallel), making: map[string]bool{}}
	log.Printf("listening on %s", *listen)
	log.Fatal((&http.Server{Addr: *listen, Handler: s, ReadHeaderTimeout: 10 * time.Second}).ListenAndServe())
}
