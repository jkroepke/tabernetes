package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// A token of the kind "vm" is for a node that is not a container: a VM in a
// tab of the browser itself (Linux as WebAssembly, wasmkernel/ in the
// repository), with this image as its root file system. There is no WebRTC:
// the network of the VM ends in the page, and the page takes the connections
// to the kube-apiserver (10.0.0.1:6443) and opens those to the kubelet.

// lateImages is the page: it starts the VM before it has the last layers of the
// node image, and answers with their files (lateFile in web/src/vmworker.js).
const lateImages = "http://node-image.tabernetes"

// pullFlannel pulls the images of flannel before the kubelet asks for them: a
// node is Ready once flannel runs, and the kubelet pulls the second image
// only when the container of the first one is done.
func pullFlannel(ctx context.Context) {
	m, err := loadImageMirror(imageLayoutDir)
	if err != nil {
		return // startImageMirror has logged it
	}
	for ref := range m.tags {
		if strings.Contains(ref, "/flannel") {
			go func() {
				if out, err := exec.CommandContext(ctx, "crictl", "pull", ref).CombinedOutput(); err != nil {
					log.Printf("pull %s: %v: %s", ref, err, out) // the kubelet tries again
				}
			}()
		}
	}
}

// runVM is the node in a VM: root on a kernel of its own, so it needs no
// user namespace, but nobody has mounted anything for it.
func runVM(ctx context.Context, tok offerToken) error {
	if err := vmMounts(); err != nil {
		return err
	}
	log.Printf("joining as %s (%s)", tok.Name, tok.IP)
	if err := runNode(ctx, tok); err != nil {
		return err
	}
	go reportReady(ctx, tok)
	return nil
}

// reportReady logs that the node is Ready: join --here waits for that line
// (web/src/vmnode.js). It asks with the client certificate of the kubelet.
func reportReady(ctx context.Context, tok offerToken) {
	for ctx.Err() == nil {
		if ready, err := nodeReady(ctx, tok); err == nil && ready {
			log.Printf("%s is Ready", tok.Name)
			return
		}
		time.Sleep(time.Second)
	}
}

func nodeReady(ctx context.Context, tok offerToken) (bool, error) {
	const pem = "/var/lib/kubelet/pki/kubelet-client-current.pem"
	cert, err := tls.LoadX509KeyPair(pem, pem)
	if err != nil {
		return false, err // the kubelet has no certificate yet
	}
	cas := x509.NewCertPool()
	cas.AppendCertsFromPEM([]byte(tok.CA))
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		DisableKeepAlives: true,
		TLSClientConfig:   &tls.Config{Certificates: []tls.Certificate{cert}, RootCAs: cas},
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://10.0.0.1:6443/api/v1/nodes/"+tok.Name, nil)
	if err != nil {
		return false, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	var node struct {
		Status struct {
			Conditions []struct{ Type, Status string }
		}
	}
	if err := json.NewDecoder(resp.Body).Decode(&node); err != nil {
		return false, err
	}
	for _, c := range node.Status.Conditions {
		if c.Type == "Ready" {
			return c.Status == "True", nil
		}
	}
	return false, nil
}

func vmMounts() error {
	// The kubelet wants its mounts to propagate to the containers
	// (mountPropagation), which runc makes from the root.
	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_SHARED, ""); err != nil {
		return fmt.Errorf("make / shared: %w", err)
	}
	for _, m := range []struct{ fs, dir, data string }{
		{"cgroup2", "/sys/fs/cgroup", ""},
		{"bpf", "/sys/fs/bpf", ""},
		{"tmpfs", "/run", "mode=755"},
		{"tmpfs", "/tmp", "mode=1777"},
		// The upper layers of overlayfs need extended attributes and
		// device nodes. The root file system of the VM has neither.
		{"tmpfs", "/var/lib/containerd", "mode=711,size=75%"},
		{"tmpfs", "/var/lib/kubelet", "mode=755"},
	} {
		if err := os.MkdirAll(m.dir, 0o755); err != nil {
			return err
		}
		if err := syscall.Mount(m.fs, m.dir, m.fs, 0, m.data); err != nil {
			return fmt.Errorf("mount %s: %w", m.dir, err)
		}
	}
	return nil
}

// writeMirrors sends containerd to the page for the images of the registries
// that have a mirror there. The page makes a fetch() of every request on port
// 80 (host/http.mjs), and one to such a registry goes to its mirror
// (nodeNetwork in web/src/vmworker.js). So containerd asks the registry itself,
// without TLS.
func writeMirrors(dir, preloaded string, registries []string) error {
	for _, r := range registries {
		if r == "" || strings.HasPrefix(r, ".") || strings.ContainsAny(r, "/\\") {
			return fmt.Errorf("%q is not the name of a registry", r)
		}
		if err := writeFile(filepath.Join(dir, r, "hosts.toml"),
			hostsEntry(preloaded)+hostsEntry("http://"+r), 0o644); err != nil {
			return err
		}
	}
	return nil
}
