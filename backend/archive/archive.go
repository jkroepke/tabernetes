// Package archive passes the archives of public repositories on GitHub on, which GitHub sends without CORS
// headers. It is for git clone in the terminal of a page, when the API of GitHub has no more answers for
// the address of the visitor. It keeps nothing, and reaches nothing but codeload.github.com.
//
//	GET /github.com/<owner>/<repository>/tar.gz/<branch, tag, commit or HEAD>
package archive

import (
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"time"
)

// maxSize is more than a page can use of an archive (maxGitArchive in k8s/tabernetes/git.go).
const maxSize = 128 << 20

// The same rules are in contrib/cloudflare/src/index.ts. No part of a ref starts with a dot.
var route = regexp.MustCompile(`^/github\.com(/[A-Za-z0-9-]+/([\w.-]+)/tar\.gz/[\w+@-][\w.+@-]*(?:/[\w+@-][\w.+@-]*)*)$`)

// Archives is the handler of the path above.
type Archives struct {
	base   string
	limit  int64
	client *http.Client
}

// New makes the handler.
func New() *Archives {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 30 * time.Second // GitHub packs the archive first
	transport.DisableCompression = true
	return &Archives{base: "https://codeload.github.com", limit: maxSize, client: &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (a *Archives) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	match := route.FindStringSubmatch(r.URL.Path)
	if match == nil || match[2] == "." || match[2] == ".." || r.URL.RawQuery != "" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD, OPTIONS")
		http.Error(w, "only reading is possible", http.StatusMethodNotAllowed)
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), r.Method, a.base+match[1], nil)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	res, err := a.client.Do(req)
	if err != nil {
		if r.Context().Err() == nil {
			slog.Warn("no answer from GitHub", "archive", match[1], "error", err)
			http.Error(w, "GitHub does not answer", http.StatusBadGateway)
		}
		return
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		// 422 as in the API of GitHub: a 404 is a server without this path
		http.Error(w, "no such repository, branch, tag or commit", http.StatusUnprocessableEntity)
		return
	case http.StatusTooManyRequests:
		http.Error(w, "GitHub had too many requests from this server", http.StatusTooManyRequests)
		return
	default:
		slog.Warn("no archive", "archive", match[1], "status", res.StatusCode)
		http.Error(w, "GitHub does not give the archive", http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Cache-Control", "no-cache, no-transform") // a branch moves
	n, err := io.Copy(w, io.LimitReader(res.Body, a.limit+1))
	if err != nil || n > a.limit {
		panic(http.ErrAbortHandler) // the page must not take a part for the whole
	}
}
