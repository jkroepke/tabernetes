package main

import (
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
)

// The files of a GitHub release have no CORS headers, and many projects have
// their install.yaml only there. And without a login, the API of GitHub answers
// 60 requests per hour and address, which a school or an office shares: git
// clone and a base of kustomize take two. The backend of the page (the option
// backend of createCluster, backend/github/) helps with both.

var githubBackend atomic.Pointer[url.URL] // one for all tabs: they have the same page

func setGitHubBackend(raw string) {
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		githubBackend.Store(u)
	}
}

// viaBackend is the request to the backend for what r asks of GitHub, or nil.
// It has no headers of r, which may be a login of GitHub.
func viaBackend(r *http.Request) *http.Request {
	b := githubBackend.Load()
	if b == nil || r.Method != http.MethodGet && r.Method != http.MethodHead {
		return nil
	}
	p := r.URL.EscapedPath()
	if !strings.HasPrefix(r.URL.String(), githubAPI+"/repos/") && !isRelease(r.URL) {
		return nil
	}
	u := b.JoinPath(p)
	u.User = nil
	req, err := http.NewRequestWithContext(r.Context(), r.Method, u.String(), nil)
	if err != nil {
		return nil
	}
	if b.User != nil {
		password, _ := b.User.Password()
		req.SetBasicAuth(b.User.Username(), password)
	}
	return req
}

// isRelease tells whether u is a file of a GitHub release.
func isRelease(u *url.URL) bool {
	p := strings.Split(strings.TrimPrefix(u.EscapedPath(), "/"), "/")
	return u.Hostname() == "github.com" && len(p) > 5 && p[2] == "releases" && (p[3] == "download" || p[3] == "latest" && p[4] == "download")
}

// githubFetch is browserFetch with the help of the backend: always for a file of
// a release, and for the API once GitHub refuses the address of the visitor.
func githubFetch(r *http.Request) (*http.Response, error) {
	b := viaBackend(r)
	if b != nil && isRelease(r.URL) {
		return browserFetch(b)
	}
	resp, err := browserFetch(r)
	if b == nil || err != nil || resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusTooManyRequests {
		return resp, err
	}
	other, err := browserFetch(b)
	if err != nil {
		return resp, nil // an older backend, or one without it
	}
	switch other.StatusCode {
	case http.StatusOK, http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity:
		resp.Body.Close()
		return other, nil
	}
	other.Body.Close()
	return resp, nil // it says when GitHub answers again
}
