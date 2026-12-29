// Package github passes on what a page cannot read from GitHub itself: the files of releases, which have no
// CORS headers, and the lists of files for git clone and kustomize, when the visitor has used up the requests
// that GitHub allows an address. It keeps nothing. Only these paths are there: it is no open proxy.
//
//	GET /<owner>/<repository>/releases/download/<tag>/<file>
//	GET /<owner>/<repository>/releases/latest/download/<file>
//	GET /repos/<owner>/<repository>/commits/<branch, tag or commit>
//	GET /repos/<owner>/<repository>/git/trees/<digest>
package github

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

// MaxSize is the size of the largest file. Manifests and charts are far smaller, and the terminal has no use for
// the programs and images that releases have too.
const MaxSize = 32 << 20

const timeout = 30 * time.Second // until an answer begins

var (
	release = regexp.MustCompile(`^/[\w.-]+/[\w.-]+/releases/(?:download/.+|latest/download)/[^/]+$`)
	commit  = regexp.MustCompile(`^/repos/[\w.-]+/[\w.-]+/commits/[^/]+$`) // a / in the name of a branch is %2F: more parts are other requests
	tree    = regexp.MustCompile(`^/repos/[\w.-]+/[\w.-]+/git/trees/[0-9a-f]{40,64}$`)
)

var answerHeaders = []string{"Content-Type", "Content-Encoding", "Content-Length", "Etag", "Last-Modified"}

// GitHub is the handler of the paths above.
type GitHub struct {
	token  string
	client *http.Client
}

// New makes the handler. token is one of GitHub for its API, or empty: without one, it answers 60 requests per hour
// to this server.
func New(token string) *GitHub {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.DisableCompression = true // the bytes as they are
	t.ResponseHeaderTimeout = timeout
	return &GitHub{token: token, client: &http.Client{Transport: t, CheckRedirect: redirect}}
}

// redirect follows GitHub to its storage and to the new name of a repository, and nowhere else.
func redirect(r *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("too many redirects")
	}
	host := r.URL.Host
	if r.URL.Scheme != "https" || host != "github.com" && host != "api.github.com" && !strings.HasSuffix(host, ".githubusercontent.com") {
		return fmt.Errorf("a redirect to %s://%s", r.URL.Scheme, host)
	}
	return nil
}

// upstream returns the place on GitHub of a path of this server, or nil.
func upstream(u *url.URL) *url.URL {
	if slices.ContainsFunc(strings.Split(u.Path, "/"), func(s string) bool { return s == "." || s == ".." }) {
		return nil
	}
	to := &url.URL{Scheme: "https", Host: "api.github.com", Path: u.Path, RawPath: u.RawPath}
	switch {
	case release.MatchString(u.Path):
		to.Host = "github.com"
	case commit.MatchString(u.EscapedPath()):
	case tree.MatchString(u.Path):
		to.RawQuery = "recursive=1"
	default:
		return nil
	}
	return to
}

func (g *GitHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	u := upstream(r.URL)
	if u == nil {
		http.Error(w, "only the files of releases, commits and trees", http.StatusNotFound)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD, OPTIONS")
		http.Error(w, "the backend only reads from GitHub", http.StatusMethodNotAllowed)
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), r.Method, u.String(), nil)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	req.Header.Set("User-Agent", "tabernetes-backend")
	if u.Host == "api.github.com" {
		if g.token != "" {
			req.Header.Set("Authorization", "Bearer "+g.token)
		}
		// a list of files is large, and GitHub packs it
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			req.Header.Set("Accept-Encoding", "gzip")
		}
		w.Header().Add("Vary", "Accept-Encoding")
	}
	res, err := g.client.Do(req)
	if err != nil {
		if r.Context().Err() == nil {
			slog.Warn("no answer from GitHub", "path", u.Path, "error", err)
			http.Error(w, "GitHub does not answer", http.StatusBadGateway)
		}
		return
	}
	defer res.Body.Close()
	h := w.Header()
	if res.StatusCode != http.StatusOK {
		h.Set("Cache-Control", "no-store")
		status := res.StatusCode
		if !slices.Contains([]int{403, 404, 409, 422, 429}, status) {
			status = http.StatusBadGateway
		}
		if status != http.StatusNotFound && status != http.StatusUnprocessableEntity {
			slog.Warn("GitHub refused", "path", u.Path, "status", res.StatusCode)
		}
		// not the text of GitHub, which has the address of this server
		http.Error(w, "GitHub says "+res.Status, status)
		return
	}
	if res.ContentLength > MaxSize {
		h.Set("Cache-Control", "no-store")
		http.Error(w, fmt.Sprintf("the file is larger than %d MiB", MaxSize>>20), http.StatusRequestEntityTooLarge)
		return
	}
	for _, k := range answerHeaders {
		if v := res.Header.Values(k); len(v) > 0 {
			h[k] = v
		}
	}
	h.Set("Cache-Control", "max-age=60") // as the API of GitHub: a release and a branch can change
	n, err := io.Copy(w, io.LimitReader(res.Body, MaxSize+1))
	if (err != nil || n > MaxSize) && r.Context().Err() == nil {
		slog.Warn("GitHub broke off, or the file is too large", "path", u.Path, "bytes", n, "error", err)
		panic(http.ErrAbortHandler) // the page must not take it for all of the file
	}
}
