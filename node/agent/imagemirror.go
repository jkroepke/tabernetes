package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// The node image brings pause and the images of the addons (kube-proxy, flannel,
// CoreDNS and kube-network-policies) as an OCI image
// layout, see the Dockerfile. Every join needs them, and their downloads from
// the registries sometimes stall on Docker Desktop. A small read-only registry
// on 127.0.0.1 serves them, and containerd asks it first for every image
// (hosts.toml in _default). For all other images it answers 404, and
// containerd goes on to the real registry.
//
// A mirror instead of an import before the kubelet starts: no ctr in the image,
// nothing to wait for, and containerd unpacks only what a pod needs.
//
// The large blobs are the last layers of the node image (Dockerfile). In a tab
// of the browser the node starts without them, and lateImages has them.
const imageLayoutDir = "/usr/share/tabernetes/images"

const registryConfigDir = "/etc/tabernetes/registry"

var digestRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

type ociDescriptor struct {
	MediaType   string            `json:"mediaType"`
	Digest      string            `json:"digest"`
	Size        int64             `json:"size"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

type imageMirror struct {
	dir string
	// full reference with tag, as crane --annotate-ref writes it:
	// registry.k8s.io/pause:3.10.2
	tags map[string]ociDescriptor
	// late is the URL that has the files of dir that are not there, or ""
	late string
	// the blobs of the images above
	blobs map[string]bool
}

// nodeImages are the images of the node image. The snapshotter, the mirror and pullAhead need
// them, and the start of a node waits for the first two.
var nodeImages = sync.OnceValues(func() (*imageMirror, error) { return loadImageMirror(imageLayoutDir) })

func loadImageMirror(dir string) (*imageMirror, error) {
	b, err := os.ReadFile(filepath.Join(dir, "index.json"))
	if err != nil {
		return nil, err
	}
	var index struct {
		Manifests []ociDescriptor `json:"manifests"`
	}
	if err := json.Unmarshal(b, &index); err != nil {
		return nil, fmt.Errorf("%s/index.json: %w", dir, err)
	}
	m := &imageMirror{dir: dir, tags: map[string]ociDescriptor{}, blobs: map[string]bool{}}
	for _, d := range index.Manifests {
		if ref := d.Annotations["org.opencontainers.image.ref.name"]; ref != "" && digestRe.MatchString(d.Digest) {
			m.tags[ref] = d
			var manifest struct {
				Config ociDescriptor   `json:"config"`
				Layers []ociDescriptor `json:"layers"`
			}
			b, err := os.ReadFile(m.blobPath(d.Digest))
			if err != nil {
				return nil, err
			}
			if err := json.Unmarshal(b, &manifest); err != nil {
				return nil, fmt.Errorf("%s: %w", ref, err)
			}
			for _, b := range append(manifest.Layers, manifest.Config) {
				m.blobs[b.Digest] = true
			}
		}
	}
	return m, nil
}

func (m *imageMirror) blobPath(digest string) string {
	return filepath.Join(m.dir, "blobs", "sha256", strings.TrimPrefix(digest, "sha256:"))
}

// ServeHTTP answers the pull part of the registry API:
//
//	/v2/
//	/v2/<name>/manifests/<tag or digest>?ns=<registry>
//	/v2/<name>/blobs/<digest>
//
// containerd adds ns, the registry of the image, when it asks a mirror.
func (m *imageMirror) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "read-only", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Docker-Distribution-API-Version", "registry/2.0")
	p, ok := strings.CutPrefix(r.URL.Path, "/v2/")
	if !ok {
		http.NotFound(w, r)
		return
	}
	if p == "" {
		return
	}

	var (
		name, ref string
		manifest  bool
	)
	if i := strings.LastIndex(p, "/manifests/"); i > 0 {
		name, ref, manifest = p[:i], p[i+len("/manifests/"):], true
	} else if i := strings.LastIndex(p, "/blobs/"); i > 0 {
		name, ref = p[:i], p[i+len("/blobs/"):]
	} else {
		http.NotFound(w, r)
		return
	}

	desc := ociDescriptor{Digest: ref, MediaType: "application/octet-stream"}
	if manifest {
		if !digestRe.MatchString(ref) {
			d, ok := m.tags[r.URL.Query().Get("ns")+"/"+name+":"+ref]
			if !ok {
				http.NotFound(w, r)
				return
			}
			desc = d
		} else {
			// A manifest by digest: the media type is in the manifest itself.
			b, err := os.ReadFile(m.blobPath(ref))
			if err != nil {
				http.NotFound(w, r)
				return
			}
			var mt struct {
				MediaType string `json:"mediaType"`
			}
			if json.Unmarshal(b, &mt) != nil || mt.MediaType == "" {
				http.NotFound(w, r)
				return
			}
			desc.MediaType = mt.MediaType
		}
	}
	if !digestRe.MatchString(desc.Digest) {
		http.NotFound(w, r)
		return
	}

	f, err := os.Open(m.blobPath(desc.Digest))
	if err != nil {
		if m.late != "" && m.blobs[ref] {
			m.serveLate(w, r, ref)
			return
		}
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", desc.MediaType)
	w.Header().Set("Docker-Content-Digest", desc.Digest)
	// ServeContent sets Content-Length, answers HEAD and range requests.
	http.ServeContent(w, r, "", time.Time{}, f)
}

// serveLate answers with a blob that is still on its way to the browser. The
// page answers once it is there.
func (m *imageMirror) serveLate(w http.ResponseWriter, r *http.Request, digest string) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, m.late+m.blobPath(digest), nil)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Docker-Content-Digest", digest)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body) // containerd checks the digest
}

// startImageMirror serves the image layout of the node image on 127.0.0.1 and
// writes the hosts.toml that points containerd to it. It returns the URL, or ""
// when the image has no layout.
func startImageMirror(late string) string {
	m, err := nodeImages()
	if err != nil {
		log.Printf("no preloaded images, every image comes from its registry: %v", err)
		return ""
	}
	m.late = late
	// containerd runs in this network namespace, so loopback reaches it.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Printf("image mirror: %v", err)
		return ""
	}
	go func() {
		err := (&http.Server{Handler: m, ReadHeaderTimeout: 10 * time.Second}).Serve(l)
		log.Printf("image mirror: %v", err)
	}()
	url := "http://" + l.Addr().String()
	hosts := "# The images of the node image, served by the agent (imagemirror.go).\n" +
		"# Everything else falls through to the registry itself.\n" +
		hostsEntry(url)
	if err := writeFile(filepath.Join(registryConfigDir, "_default", "hosts.toml"), hosts, 0o644); err != nil {
		log.Printf("image mirror: %v", err)
		l.Close()
		return ""
	}
	return url
}

func hostsEntry(url string) string {
	return fmt.Sprintf("[host.%q]\n  capabilities = [\"pull\", \"resolve\"]\n", url)
}
