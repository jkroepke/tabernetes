package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// The persistent volumes of the browser (the StorageClass standard,
// k8s/tabernetes/provision.go) on a node in a tab. For the kubelet they come
// from a CSI driver, as in other clusters, and the agent is its node plugin: it
// asks the page to open a volume (ntab/nodevolumes.ts), and mounts it with
// tabfs, whose option export hands the files back to the page at every sync.
//
// The page syncs a volume every few seconds. Here it is synced once more before
// it is unmounted, and the page closes it after that: then a pod of a tab or of
// another node can open it. Two at once cannot, the browser has a lock for it.
//
// The label of the topology tells the scheduler which nodes have the volumes.

const (
	csiDriver   = "opfs.tabernetes.dev"              // csiDriverName in provision.go
	csiTopology = "topology.opfs.tabernetes.dev/tab" // volumeLabel there
	csiSocket   = kubeletDir + "/plugins/" + csiDriver + "/csi.sock"
	// the kubelet finds a plugin by its socket in this directory
	csiRegistration = kubeletDir + "/plugins_registry/" + csiDriver + "-reg.sock"

	csiStageVolume = 1 // NodeServiceCapability.RPC.STAGE_UNSTAGE_VOLUME

	tabfsMagic = 0x54414246

	// the page gives the agent of a node that may have volumes this key
	volumeKeyEnv = "TABERNETES_VOLUMES"
)

type volumeDriver struct {
	node string
	page volumeSource

	mount   func(source, dir, kind string, flags uintptr, data string) error
	unmount func(dir string) error
	sync    func(dir string) error
	mounted func(dir string) (bool, error) // a volume, not the directory for it

	// The kubelet does one thing at a time with a volume, but a request that it gave up on
	// may still run here.
	busy sync.Map // volume -> *sync.Mutex
}

// lock waits for the request that has the volume, and fails if the kubelet gave up meanwhile.
func (d *volumeDriver) lock(ctx context.Context, volume string) (unlock func(), err error) {
	mu, _ := d.busy.LoadOrStore(volume, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	if err := ctx.Err(); err != nil {
		mu.(*sync.Mutex).Unlock()
		return nil, err
	}
	return mu.(*sync.Mutex).Unlock, nil
}

// giveBack closes the volume in the page, also when the kubelet does not wait any more.
func (d *volumeDriver) giveBack(ctx context.Context, volume string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	return d.page.close(ctx, volume)
}

// volumeSource is the page.
type volumeSource interface {
	// open returns the number of the mount for the volume.
	open(ctx context.Context, volume, dir string) (string, error)
	close(ctx context.Context, volume string) error
}

// startVolumes serves the driver for the kubelet.
func startVolumes(node, key string) error {
	d := &volumeDriver{
		node: node, page: &pageVolumes{url: lateImages, key: key},
		mount:   syscall.Mount,
		unmount: func(dir string) error { return syscall.Unmount(dir, 0) },
		sync:    syncVolume, mounted: isVolume,
	}
	if err := serveGRPC(csiSocket, "csi.v1.Node", d.call); err != nil {
		return err
	}
	return serveGRPC(csiRegistration, "pluginregistration.Registration", registerCSI)
}

func serveGRPC(socket, service string, call func(ctx context.Context, method string, req pbMessage) ([]byte, error)) error {
	if err := os.MkdirAll(filepath.Dir(socket), 0o750); err != nil {
		return err
	}
	l, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	protocols := &http.Protocols{}
	protocols.SetUnencryptedHTTP2(true)
	server := &http.Server{Handler: grpcHandler(service, call), Protocols: protocols, ReadHeaderTimeout: 10 * time.Second}
	go func() { log.Printf("%s: %v", service, server.Serve(l)) }()
	return nil
}

// registerCSI answers the kubelet, which found the socket
// (k8s.io/kubelet/pkg/apis/pluginregistration/v1/api.proto).
func registerCSI(_ context.Context, method string, req pbMessage) ([]byte, error) {
	switch method {
	case "GetInfo":
		var info []byte
		for i, s := range []string{"CSIPlugin", csiDriver, csiSocket, "1.0.0"} {
			info = appendPB(info, i+1, []byte(s))
		}
		return info, nil
	case "NotifyRegistrationStatus":
		if msg := req.str(2); msg != "" {
			log.Printf("the kubelet does not take the driver of the volumes: %s", msg)
		}
		return nil, nil
	}
	return nil, grpcErrorf(grpcUnimplemented, "unknown method %s", method)
}

// call answers csi.v1.Node of the container storage interface (csi.proto).
func (d *volumeDriver) call(ctx context.Context, method string, req pbMessage) ([]byte, error) {
	volume := req.str(1)
	switch method {
	case "NodeGetInfo":
		topology := appendPBMap(nil, 1, map[string]string{csiTopology: "true"})
		return appendPB(appendPB(nil, 1, []byte(d.node)), 3, topology), nil
	case "NodeGetCapabilities":
		return appendPB(nil, 1, appendPB(nil, 1, appendPBInt(nil, 1, csiStageVolume))), nil
	case "NodeStageVolume":
		return nil, d.stage(ctx, volume, req.str(3))
	case "NodeUnstageVolume":
		return nil, d.unstage(ctx, volume, req.str(2))
	case "NodePublishVolume":
		readOnly := false
		for _, f := range req {
			readOnly = readOnly || f.num == 6 && f.n != 0
		}
		return nil, d.publish(req.str(3), req.str(4), readOnly)
	case "NodeUnpublishVolume":
		return nil, d.unpublish(req.str(2))
	}
	return nil, grpcErrorf(grpcUnimplemented, "unknown method %s", method)
}

// stage mounts the volume for all pods of the node. The kubelet repeats what failed.
func (d *volumeDriver) stage(ctx context.Context, volume, dir string) error {
	if volume == "" || dir == "" {
		return grpcErrorf(grpcInvalidArgument, "no volume or no directory")
	}
	unlock, err := d.lock(ctx, volume)
	if err != nil {
		return err
	}
	defer unlock()
	if there, err := d.mounted(dir); err != nil || there {
		return err
	}
	number, err := d.page.open(ctx, volume, dir)
	if err != nil {
		_ = d.giveBack(ctx, volume) // the page may have it open, and only the answer is lost
		return err
	}
	if err := d.mount("tabfs", dir, "tabfs", 0, "index="+number+",export"); err != nil {
		_ = d.giveBack(ctx, volume)
		return fmt.Errorf("mount the volume: %w", err)
	}
	return nil
}

// unstage saves the volume and gives it back. While the browser cannot save it
// (its storage is full), the node keeps it: what is not saved is only here.
func (d *volumeDriver) unstage(ctx context.Context, volume, dir string) error {
	unlock, err := d.lock(ctx, volume)
	if err != nil {
		return err
	}
	defer unlock()
	there, err := d.mounted(dir)
	if err != nil {
		return err
	}
	if there {
		if err := d.sync(dir); err != nil {
			return fmt.Errorf("the browser did not save the volume: %w", err)
		}
		// that took too long: the kubelet may want the volume for a new pod by now
		if err := ctx.Err(); err != nil {
			return err
		}
		// the init of the VM may look at it at this moment (sync_mount in vm/init/init.c)
		for i := 0; ; i++ {
			if err = d.unmount(dir); !errors.Is(err, syscall.EBUSY) || i == 20 {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err != nil {
			return fmt.Errorf("unmount the volume: %w", err)
		}
	}
	return d.giveBack(ctx, volume)
}

func (d *volumeDriver) publish(from, to string, readOnly bool) error {
	if there, err := d.mounted(from); err != nil {
		return err
	} else if !there {
		return grpcErrorf(grpcFailedPrecondition, "the volume is not mounted at %s", from)
	}
	if there, err := d.mounted(to); err != nil || there {
		return err
	}
	if err := os.MkdirAll(to, 0o750); err != nil {
		return err
	}
	err := d.mount(from, to, "", syscall.MS_BIND, "")
	if err == nil && readOnly {
		if err = d.mount("", to, "", syscall.MS_BIND|syscall.MS_REMOUNT|syscall.MS_RDONLY, ""); err != nil {
			_ = d.unmount(to)
		}
	}
	return err
}

func (d *volumeDriver) unpublish(dir string) error {
	there, err := d.mounted(dir)
	if err == nil && there {
		err = d.unmount(dir)
	}
	if err != nil {
		return err
	}
	if err := os.Remove(dir); !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func isVolume(dir string) (bool, error) {
	var st syscall.Statfs_t
	err := syscall.Statfs(dir, &st)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil && st.Type == tabfsMagic, err
}

func syncVolume(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return unix.Syncfs(int(f.Fd()))
}

// pageVolumes asks the page (ntab/nodevolumes.ts).
type pageVolumes struct {
	url, key string
	asked    atomic.Uint64
}

// sign makes the header of a request. A pod with the network of the node could read it, so it
// has the key only in a signature, and holds for one request: the page takes a number once.
func (p *pageVolumes) sign(n uint64, method, path string) string {
	mac := hmac.New(sha256.New, []byte(p.key))
	fmt.Fprintf(mac, "%d %s %s", n, method, path)
	return fmt.Sprintf("%d %x", n, mac.Sum(nil))
}

func (p *pageVolumes) open(ctx context.Context, volume, dir string) (string, error) {
	number, err := p.ask(ctx, http.MethodPost, volume, "?path="+url.QueryEscape(dir))
	if err == nil {
		_, err = strconv.ParseUint(number, 10, 32)
	}
	return number, err
}

func (p *pageVolumes) close(ctx context.Context, volume string) error {
	_, err := p.ask(ctx, http.MethodDelete, volume, "")
	return err
}

func (p *pageVolumes) ask(ctx context.Context, method, volume, query string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, method, p.url+"/volumes/"+url.PathEscape(volume)+query, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", p.sign(p.asked.Add(1), method, req.URL.RequestURI()))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return pageAnswer(resp, b, err)
}
