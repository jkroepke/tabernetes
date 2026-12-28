// Package index makes an index for the layers of images, so that a page can start a pod with only
// the needed parts of its image (see index.go).
//
//	GET /<registry>/v2/<repository>/index/<digest>            the head of the index
//	GET /<registry>/v2/<repository>/index/<digest>/preludes   the preludes, for range requests
//	GET /<registry>/v2/<repository>/index/<digest>/first      the parts that a pod reads first (first.go)
//	POST /<registry>/v2/<repository>/index/<digest>/first     a page tells them after the start of a pod
//
// A layer without an index gives 404, and the page pulls the layer as a whole.
// The server then makes the index in the background, for the next visitor. It
// deletes an index that nobody asked for in a while.
package index

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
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

// span is how many bytes of a layer are between two places to start.
const span = 256 << 10

// Server has the indexes.
type Server struct {
	open   func(ctx context.Context, registry, repository, digest string) (io.ReadCloser, error)
	dir    string
	span   int64
	keep   time.Duration // 0: for good
	slots  chan struct{}
	mu     sync.Mutex
	making map[string]bool // or deleting
}

var route = regexp.MustCompile(`^/([a-z0-9][a-z0-9.:-]*/v2/[a-z0-9][a-z0-9._/-]*)/index/sha256:([0-9a-f]{64})(/preludes|/first)?$`)

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	m := route.FindStringSubmatch(r.URL.Path)
	if m == nil || strings.Contains(m[1], "..") || (r.Method != http.MethodGet && r.Method != http.MethodHead && (r.Method != http.MethodPost || m[3] != "/first")) {
		http.NotFound(w, r)
		return
	}
	registry, repository, _ := strings.Cut(m[1], "/v2/")
	image := registry + "/" + repository
	if m[3] == "/first" {
		s.first(w, r, image, m[2])
		return
	}
	h := w.Header()
	digest, ext := m[2], ".head"
	if m[3] != "" {
		ext = ".preludes"
	}
	f, err := os.Open(filepath.Join(s.dir, digest+ext))
	if err != nil {
		if s.wanted(digest) {
			go s.make(registry, repository, digest)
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
func (s *Server) wanted(digest string) bool {
	if _, err := os.Stat(filepath.Join(s.dir, digest+".none")); err == nil {
		return false
	}
	return s.claim(digest)
}

// claim takes the files of a layer, to make or to delete them.
func (s *Server) claim(digest string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.making[digest] {
		return false
	}
	s.making[digest] = true
	return true
}

func (s *Server) release(digest string) {
	s.mu.Lock()
	delete(s.making, digest)
	s.mu.Unlock()
}

func (s *Server) make(registry, repository, digest string) {
	defer s.release(digest)
	s.slots <- struct{}{}
	defer func() { <-s.slots }()
	start := time.Now()
	size, err := s.index(registry, repository, digest)
	if errors.Is(err, errNoIndex) || errors.Is(err, errCorrupt) {
		if e := os.WriteFile(filepath.Join(s.dir, digest+".none"), []byte(err.Error()+"\n"), 0o644); e != nil {
			log.Print(e)
		}
	}
	if err != nil {
		log.Printf("%s/%s sha256:%s: %v", registry, repository, digest, err)
		return
	}
	log.Printf("%s/%s sha256:%s: %d bytes in %s", registry, repository, digest, size, time.Since(start).Round(time.Millisecond))
}

func (s *Server) index(registry, repository, digest string) (int64, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	blob, err := s.open(ctx, registry, repository, "sha256:"+digest)
	if err != nil {
		return 0, err
	}
	defer blob.Close()
	return s.write(blob, digest)
}

// write makes the two files. The head comes last: with it, the index is there.
func (s *Server) write(blob io.Reader, digest string) (int64, error) {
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
	// All registries share the files, so none may bring an index for a layer of another one.
	sum := sha256.New()
	if err := build(io.TeeReader(blob, sum), s.span, files[0], files[1]); err != nil {
		return 0, err
	}
	if got := hex.EncodeToString(sum.Sum(nil)); got != digest {
		return 0, fmt.Errorf("the layer has the digest sha256:%s", got)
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
func (s *Server) used(digest string) {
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
func (s *Server) sweep() {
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
func (s *Server) expire(digest string) bool {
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

// Options of a Server.
type Options struct {
	Dir      string        // of the indexes
	Keep     time.Duration // delete an index that nobody asked for in this time, 0 keeps all
	Parallel int           // layers at once
	// Open gets a layer of an image from its registry.
	Open func(ctx context.Context, registry, repository, digest string) (io.ReadCloser, error)
}

// New returns the handler of the paths above.
func New(o Options) (*Server, error) {
	if o.Keep < 0 || o.Parallel < 1 {
		return nil, errors.New("the index needs a time to keep of 0 or more, and 1 or more layers at once")
	}
	if err := os.MkdirAll(o.Dir, 0o755); err != nil {
		return nil, err
	}
	s := &Server{open: o.Open, dir: o.Dir, span: span, keep: o.Keep, slots: make(chan struct{}, o.Parallel), making: map[string]bool{}}
	if s.keep > 0 {
		go func() {
			for {
				s.sweep()
				time.Sleep(min(time.Hour, s.keep))
			}
		}()
	}
	return s, nil
}
