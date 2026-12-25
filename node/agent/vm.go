package main

import (
	"context"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"syscall"
)

// A token of the kind "vm" is for a node that is not a container: a VM in a
// tab of the browser itself (Linux as WebAssembly, wasmkernel/ in the
// repository), with this image as its root file system. There is no WebRTC:
// the network of the VM ends in the page, and the page takes the connections
// to the kube-apiserver (10.0.0.1:6443) and opens those to the kubelet.

// runVM is the node in a VM: root on a kernel of its own, so it needs no
// user namespace, but nobody has mounted anything for it.
func runVM(ctx context.Context, tok offerToken) error {
	if err := vmMounts(); err != nil {
		return err
	}
	log.Printf("joining as %s (%s)", tok.Name, tok.IP)
	return runNode(ctx, tok)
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

// writeHubMirror sends containerd to the mirror of the page for the images of
// Docker Hub. The page makes a fetch() of every request on port 80 (host/http.mjs),
// with HTTPS where the page has it, so the VM asks without TLS.
func writeHubMirror(preloaded, mirror string) error {
	u, err := url.Parse(mirror)
	if err != nil || u.Host == "" {
		return fmt.Errorf("mirror %q is not a URL", mirror)
	}
	return writeFile(filepath.Join(registryConfigDir, "docker.io", "hosts.toml"),
		hostsEntry(preloaded)+hostsEntry("http://"+u.Host), 0o644)
}
