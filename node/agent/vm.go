package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// A token of the kind "vm" is for a node that is not a container: a VM in a
// tab of the browser itself (Linux as WebAssembly, vm/ in the
// repository), with this image as its root file system. There is no WebRTC:
// the network of the VM ends in the page, and the page takes the connections
// to the kube-apiserver (100.80.0.1:6443) and opens those to the kubelet.

// lateImages is the page: it starts the VM before it has the last layers of the
// node image, and answers with their files (lateFile in ntab/nodenet.ts).
const lateImages = "http://node-image.tabernetes"

// pullAhead pulls images before the kubelet asks for them: pause, which every
// pod needs, and the ones of flannel. The kubelet pulls the image of a container
// only when the one before it has ended, and flannel has two init containers.
func pullAhead(ctx context.Context) {
	m, err := loadImageMirror(imageLayoutDir)
	if err != nil {
		return // startImageMirror has logged it
	}
	client := grpcClient(containerdSocket)
	for ref := range m.tags {
		if !strings.Contains(ref, "/flannel") && !strings.Contains(ref, "/pause:") {
			continue
		}
		go func() {
			req := appendPB(nil, 1, appendPB(nil, 1, []byte(ref))) // the image of an ImageSpec
			if _, err := grpcCall(ctx, client, "/runtime.v1.ImageService/PullImage", req); err != nil {
				log.Printf("pull %s: %v", ref, err) // the kubelet tries again
			}
		}()
	}
}

// runVM is the node in a VM: root on a kernel of its own, so it needs no
// user namespace, but nobody has mounted anything for it.
func runVM(ctx context.Context, tok offerToken) error {
	if err := vmMounts(); err != nil {
		return err
	}
	log.Printf("joining as %s (%s)", tok.Name, tok.IP)
	reapOrphans(ctx)
	if err := runNode(ctx, tok); err != nil {
		return err
	}
	go func() {
		reportReady(ctx, tok)
		linkLate(ctx, &pageLayers{url: lateImages}, mountTabfs, "/")
	}()
	return nil
}

// linkLate puts crictl and runc in their place. They are for the user of the
// node only (crun starts the containers), so they are in the last of the late
// layers, and the files of the root cannot change anymore: the late layers are a
// mount of their own. If the browser had the whole image before the start, there are
// no late layers, and the programs are in the root already.
func linkLate(ctx context.Context, page layerSource, mount func(number, dir string) error, root string) {
	const dir = "/run/tabernetes/image"
	// a link of a former agent leads nowhere: its mount is gone
	if _, err := os.Stat(filepath.Join(root, "usr/local/bin/runc")); err == nil {
		return
	}
	for ; ctx.Err() == nil; time.Sleep(10 * time.Second) {
		number, err := page.number(ctx, []string{"late"})
		if err == nil {
			err = os.MkdirAll(filepath.Join(root, dir), 0o755)
		}
		if err == nil {
			err = mount(number, filepath.Join(root, dir))
		}
		for _, program := range []string{"crictl", "runc"} {
			if err == nil || errors.Is(err, fs.ErrExist) {
				file := filepath.Join("usr/local/bin", program)
				err = os.Symlink(filepath.Join(dir, file), filepath.Join(root, file))
			}
		}
		if err == nil || errors.Is(err, fs.ErrExist) {
			return
		}
		log.Printf("crictl: %v", err)
	}
}

// reportReady logs that the node is Ready: join --here waits for that line
// (ntab/vmnode.ts). It asks with the client certificate of the kubelet, and
// writes the files of flannel once the node has a pod CIDR.
func reportReady(ctx context.Context, tok offerToken) {
	var flannel sync.Once
	hasCIDR := func(cidr string) {
		flannel.Do(func() {
			if tok.Flannel.CNI == "" {
				return // the cluster has another network plugin
			}
			if err := tok.Flannel.write("/", cidr); err != nil {
				log.Printf("the node waits for the pod of flannel: %v", err)
				return
			}
			cniWritten <- struct{}{}
		})
	}
	for ctx.Err() == nil {
		if client, err := kubeletClient(tok); err == nil { // else the kubelet has no certificate yet
			query := url.Values{"watch": {"true"}, "fieldSelector": {"metadata.name=" + tok.Name}}
			if err := waitReady(ctx, client, "https://"+apiserverIP+":6443/api/v1/nodes?"+query.Encode(), hasCIDR); err == nil {
				log.Printf("%s is Ready", tok.Name)
				return
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func kubeletClient(tok offerToken) (*http.Client, error) {
	const pem = kubeletDir + "/pki/kubelet-client-current.pem"
	cert, err := tls.LoadX509KeyPair(pem, pem)
	if err != nil {
		return nil, err
	}
	return apiClient(tok, []tls.Certificate{cert}, ""), nil
}

// waitReady returns nil once an event of the watch has a node that is Ready. It
// tells the pod CIDR of each event before that.
func waitReady(ctx context.Context, client *http.Client, watch string, hasCIDR func(string)) error {
	return apiRequest(ctx, client, http.MethodGet, watch, nil, func(events *json.Decoder) error {
		for {
			var event struct {
				Object struct {
					Spec   struct{ PodCIDR string }
					Status struct {
						Conditions []struct{ Type, Status string }
					}
				}
			}
			if err := events.Decode(&event); err != nil {
				return err
			}
			if cidr := event.Object.Spec.PodCIDR; cidr != "" {
				hasCIDR(cidr)
			}
			for _, c := range event.Object.Status.Conditions {
				if c.Type == "Ready" && c.Status == "True" {
					return nil
				}
			}
		}
	})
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
// 80 (host/http.ts), and one to such a registry goes to its mirror
// (nodeNetwork in ntab/nodenet.ts). So containerd asks the registry itself,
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
