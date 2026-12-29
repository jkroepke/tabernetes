// Package mirror passes the requests for images on to their registries, which send no CORS headers. It keeps
// nothing. Only the registries of its list are there: it is no open proxy. The agent of the node image has one for
// all registries (Open), because only the tabs of its cluster can ask it.
//
//	GET /<registry>/v2/<repository>/manifests/<tag or digest>
//	GET /<registry>/v2/<repository>/blobs/<digest>
//	GET /<registry>/v2/<repository>/tags/list
package mirror

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// Mirror is the handler of the paths above.
type Mirror struct {
	registries map[string]*registry

	client *http.Client // of Open, else nil
	mu     sync.Mutex   // for registries of Open
}

const digests = `sha256:[0-9a-f]{64}|sha512:[0-9a-f]{128}`

var (
	host       = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]*(:[0-9]+)?$`)
	route      = regexp.MustCompile(`^/([^/]+)/v2/(?:([a-z0-9._/-]+)/(manifests/(?:` + digests + `|[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})|blobs/(?:` + digests + `)|tags/list))?$`)
	repository = regexp.MustCompile(`^[a-z0-9]+(?:(?:\.|_|__|-+|/)[a-z0-9]+)*$`)
)

// what a registry has to know of a request, and a page of the answer
var (
	requestHeaders = []string{"Accept", "Range", "If-None-Match", "If-Range"}
	answerHeaders  = []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Docker-Content-Digest", "Etag", "Link", "Retry-After"}
)

// New makes the mirror. list has the names of the registries, with commas in between. name=URL asks another
// server for the images of name, such as a cache. dockerConfig is the text of a config.json of Docker with
// logins, or empty.
func New(list, dockerConfig string) (*Mirror, error) {
	logins, err := parseLogins(dockerConfig)
	if err != nil {
		return nil, err
	}
	m := &Mirror{registries: map[string]*registry{}}
	for entry := range strings.SplitSeq(list, ",") {
		name, base, other := strings.Cut(strings.TrimSpace(entry), "=")
		if name == "" && !other {
			continue
		}
		if !host.MatchString(name) {
			return nil, fmt.Errorf("%q is no name of a registry, such as docker.io", name)
		}
		if name = canonical(name); !other {
			base = baseOf(name)
		}
		u, err := url.Parse(base)
		if err != nil || u.Scheme != "https" && u.Scheme != "http" || u.Host == "" || u.User != nil || u.RawQuery != "" {
			return nil, fmt.Errorf("%s=%q: want http(s)://host", name, base)
		}
		login, ok := logins[name]
		if ok && login == "" {
			return nil, fmt.Errorf("the Docker config has no user and password for %s, maybe because they are in a credential helper", name)
		}
		m.registries[name] = newRegistry(strings.TrimRight(base, "/"), login, newClient(nil))
	}
	return m, nil
}

// Open makes a mirror of every registry with TLS, without logins. dial opens its connections, also those to the
// token servers and to where the layers are, so it decides what is out of reach.
func Open(dial func(ctx context.Context, network, addr string) (net.Conn, error)) *Mirror {
	return &Mirror{registries: map[string]*registry{}, client: newClient(dial)}
}

// maxOpen is how many registries a mirror of Open remembers.
const maxOpen = 100

func (m *Mirror) registry(name string) *registry {
	if m.client == nil {
		return m.registries[name]
	}
	if !host.MatchString(name) {
		return nil
	}
	name = canonical(name)
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.registries[name]
	if r == nil {
		if len(m.registries) >= maxOpen {
			clear(m.registries) // only their tokens are lost
		}
		r = newRegistry(baseOf(name), "", m.client)
		m.registries[name] = r
	}
	return r
}

// baseOf is where the registry name answers.
func baseOf(name string) string {
	if name == dockerHub {
		return "https://registry-1.docker.io"
	}
	return "https://" + name
}

// Names returns the registries of the mirror.
func (m *Mirror) Names() []string {
	var names []string
	for name := range m.registries {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

// Has tells whether the mirror has a registry.
func (m *Mirror) Has(registry string) bool { return m.registries[registry] != nil }

// Blob gets a layer of an image.
func (m *Mirror) Blob(ctx context.Context, registry, repo, digest string) (io.ReadCloser, error) {
	r := m.registries[registry]
	if r == nil || !repository.MatchString(repo) {
		return nil, errors.New("not a registry or image of the mirror")
	}
	res, err := r.do(ctx, http.MethodGet, repo, "blobs/"+digest, nil)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		return nil, statusError{"the registry", res.StatusCode}
	}
	return res.Body, nil
}

func (m *Mirror) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	match := route.FindStringSubmatch(r.URL.Path)
	if match == nil || match[2] != "" && !repository.MatchString(match[2]) {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD, OPTIONS")
		http.Error(w, "the mirror only reads", http.StatusMethodNotAllowed)
		return
	}
	name, repo, path := match[1], match[2], match[3]
	reg := m.registry(name)
	if reg == nil {
		http.Error(w, name+" is not in the list of the mirror (REGISTRY_MIRROR)", http.StatusForbidden)
		return
	}
	if repo == "" { // containerd asks whether this is a registry
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, "{}")
		return
	}
	header := http.Header{}
	for _, h := range requestHeaders {
		if v := r.Header.Values(h); len(v) > 0 {
			header[h] = v
		}
	}
	if path == "tags/list" && r.URL.RawQuery != "" {
		path += "?" + r.URL.Query().Encode()
	}
	res, err := reg.do(r.Context(), r.Method, repo, path, header)
	if err != nil {
		if r.Context().Err() != nil {
			return // the page is gone
		}
		slog.Warn("no answer", "registry", name, "repository", repo, "error", err)
		status := http.StatusBadGateway
		var s statusError
		if errors.As(err, &s) && slices.Contains([]int{401, 403, 404, 429}, s.status) {
			status = s.status
		}
		http.Error(w, "the registry "+name+" does not give the image", status)
		return
	}
	defer res.Body.Close()
	h := w.Header()
	for _, k := range answerHeaders {
		if v := res.Header.Values(k); len(v) > 0 {
			h[k] = v
		}
	}
	switch ok := res.StatusCode < 300; {
	case ok && strings.Contains(path, ":"): // a digest never changes
		h.Set("Cache-Control", "max-age=31536000, immutable")
	case ok:
		h.Set("Cache-Control", "no-cache")
	case res.StatusCode != http.StatusNotModified:
		h.Set("Cache-Control", "no-store")
		if res.StatusCode != http.StatusNotFound {
			slog.Warn("refused", "registry", name, "repository", repo, "status", res.StatusCode)
		}
	}
	w.WriteHeader(res.StatusCode)
	if _, err := io.Copy(w, res.Body); err != nil && r.Context().Err() == nil {
		slog.Warn("the registry broke off", "registry", name, "repository", repo, "error", err)
		panic(http.ErrAbortHandler) // the page must not take it for all of the file
	}
}

type statusError struct {
	who    string
	status int
}

func (e statusError) Error() string {
	return fmt.Sprintf("%s says %d %s", e.who, e.status, http.StatusText(e.status))
}

// dialTimeout bounds what comes before the first byte of an answer; a large layer may take as long as it needs.
const dialTimeout = 30 * time.Second
