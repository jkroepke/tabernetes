package index

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// The parts of a layer that a pod reads first, in their order. A page fetches
// them at once, instead of one after the other when the program in the pod asks
// for it. The pages tell the order after a start (POST), so nobody maintains it:
// the service keeps the last reports, and the answer (GET) is what at least half
// of them have. A wrong report makes a start slower, not wrong.
//
// Many images have the same base layer and read other parts of it, so the reports
// belong to a repository. For one without a report, the ones of the others tell
// what all of them read.
//
// A list is one line: parts or ranges of them, "0,3-5,2". The file has a line per
// report, the oldest first: the repository, a space, and the list.
const (
	reports    = 5 // of a repository
	maxReport  = 16 << 10
	maxFile    = 256 << 10
	firstFiles = ".first"
)

var errReport = errors.New("not a list of parts")

func parseParts(line string, parts int) ([]int, error) {
	var out []int
	seen := make([]bool, parts)
	for _, f := range strings.Split(line, ",") {
		from, to, isRange := strings.Cut(f, "-")
		a, err := strconv.Atoi(from)
		if err != nil {
			return nil, errReport
		}
		b := a
		if isRange {
			if b, err = strconv.Atoi(to); err != nil {
				return nil, errReport
			}
		}
		if a < 0 || b < a || b >= parts {
			return nil, errReport
		}
		for i := a; i <= b; i++ {
			if seen[i] {
				return nil, errReport
			}
			seen[i] = true
			out = append(out, i)
		}
	}
	return out, nil
}

func formatParts(list []int) string {
	var b strings.Builder
	for i := 0; i < len(list); {
		j := i
		for j+1 < len(list) && list[j+1] == list[j]+1 {
			j++
		}
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.Itoa(list[i]))
		if j > i {
			b.WriteString("-" + strconv.Itoa(list[j]))
		}
		i = j + 1
	}
	return b.String()
}

// merge returns the parts that at least half of the lists have, in the order of
// their middle place in them.
func merge(lists [][]int) []int {
	places := map[int][]int{}
	for _, l := range lists {
		for at, part := range l {
			places[part] = append(places[part], at)
		}
	}
	var out []int
	for part, at := range places {
		if 2*len(at) >= len(lists) {
			slices.Sort(at)
			out = append(out, part)
		}
	}
	slices.SortFunc(out, func(a, b int) int {
		if d := places[a][len(places[a])/2] - places[b][len(places[b])/2]; d != 0 {
			return d
		}
		return a - b
	})
	return out
}

// parts returns the number of parts of a layer with an index.
func (s *Server) parts(digest string) (int, error) {
	f, err := os.Open(filepath.Join(s.dir, digest+".head"))
	if err != nil {
		return 0, err
	}
	defer f.Close()
	z, err := gzip.NewReader(f)
	if err != nil {
		return 0, err
	}
	line, err := bufio.NewReader(z).ReadBytes('\n')
	if err != nil {
		return 0, err
	}
	var h struct {
		Places []json.RawMessage `json:"places"`
	}
	if err := json.Unmarshal(line, &h); err != nil {
		return 0, err
	}
	return len(h.Places) - 1, nil
}

func (s *Server) reports(digest string) []string {
	b, err := os.ReadFile(filepath.Join(s.dir, digest+firstFiles))
	if err != nil || len(b) == 0 {
		return nil
	}
	return strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
}

// lists returns the last reports of a repository, or of all if it has none.
func lists(lines []string, repo string, parts int) [][]int {
	var own, all [][]int
	for _, line := range slices.Backward(lines) {
		of, text, _ := strings.Cut(line, " ")
		l, err := parseParts(text, parts)
		if err != nil {
			continue
		}
		if of == repo && len(own) < reports {
			own = append(own, l)
		}
		if len(all) < reports {
			all = append(all, l)
		}
	}
	if len(own) > 0 {
		return own
	}
	return all
}

func (s *Server) first(w http.ResponseWriter, r *http.Request, repo, digest string) {
	w.Header().Set("Cache-Control", "no-store")
	parts, err := s.parts(digest)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, formatParts(merge(lists(s.reports(digest), repo, parts))))
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxReport))
	if err != nil {
		http.Error(w, "the report is too long", http.StatusRequestEntityTooLarge)
		return
	}
	report, err := parseParts(string(bytes.TrimSpace(body)), parts)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	// one after the other for a layer; a report that comes at the same time as another one is lost
	if s.claim(digest) {
		defer s.release(digest)
		if err := s.report(digest, repo, formatParts(report)); err != nil {
			http.Error(w, "the report is not kept", http.StatusInternalServerError)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) report(digest, repo, list string) error {
	lines := append(s.reports(digest), repo+" "+list)
	own, size := 0, 0
	keep := len(lines)
	for i, line := range slices.Backward(lines) {
		if strings.HasPrefix(line, repo+" ") {
			if own++; own > reports {
				continue
			}
		}
		if size += len(line) + 1; size > maxFile {
			break
		}
		keep--
		lines[keep] = lines[i]
	}
	f, err := os.CreateTemp(s.dir, "part-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = io.WriteString(f, strings.Join(lines[keep:], "\n")+"\n")
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(s.dir, digest+firstFiles))
}
