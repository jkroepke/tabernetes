package main

import (
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
)

// origins are the pages that may use the server, "scheme://host:port". None: the ones on localhost.
type origins []string

func parseOrigins(l []string) (origins, error) {
	var out origins
	for _, o := range l {
		if o != "*" {
			u, err := url.Parse(o)
			if err != nil || u.Scheme == "" || u.Host == "" || strings.Trim(u.Path, "/") != "" {
				return nil, fmt.Errorf("-origin %q: want scheme://host[:port]", o)
			}
			o = strings.ToLower(u.Scheme + "://" + u.Host)
		}
		out = append(out, o)
	}
	return out, nil
}

func (o origins) String() string {
	if len(o) == 0 {
		return "localhost"
	}
	return strings.Join(o, ",")
}

func (o origins) all() bool { return slices.Contains(o, "*") }

// has tells whether the page of the header Origin is one of them.
func (o origins) has(origin string) bool {
	if o.all() {
		return true
	}
	if len(o) > 0 {
		return slices.Contains(o, strings.ToLower(origin))
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	ip, err := netip.ParseAddr(u.Hostname())
	return u.Hostname() == "localhost" || strings.HasSuffix(u.Hostname(), ".localhost") || err == nil && ip.IsLoopback()
}

// cors lets these pages read the answers of next, and nobody else: the server would be a free proxy for the
// images. A browser sends no Origin when the page is on this server itself, but says so in Sec-Fetch-Site.
// Both headers are no secret. They keep out other pages and "docker pull", not somebody who writes
// a program for it. With programs, a request without an origin is fine.
func (o origins) cors(programs bool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Vary", "Origin")
		// an image can have any bytes, which must be no page on the origin of this server
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Content-Security-Policy", "sandbox")
		origin := r.Header.Get("Origin")
		if !o.has(origin) && (origin != "" || !programs && r.Header.Get("Sec-Fetch-Site") != "same-origin") {
			slog.Debug("refused: the origin is not allowed (-origin)", "origin", origin, "client", r.RemoteAddr, "path", r.URL.Path)
			http.Error(w, "the origin of the page is not allowed", http.StatusForbidden)
			return
		}
		if origin != "" {
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Docker-Content-Digest, Link, Retry-After")
		}
		if r.Method == http.MethodOptions {
			h.Set("Access-Control-Allow-Methods", "GET, HEAD, POST")
			h.Set("Access-Control-Allow-Headers", "Accept, Authorization, Content-Type, Range")
			h.Set("Access-Control-Max-Age", "7200")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
