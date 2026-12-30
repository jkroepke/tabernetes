package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// The network of a node is ready once containerd finds a CNI configuration: the
// node says Ready then, and its first pods come. The init container of flannel
// writes that file, but its plugin also needs subnet.env, which flanneld writes
// a second later. Until then every pod fails, and the kubelet waits 10 to 15
// seconds before it tries again: CoreDNS came that much later. So containerd
// reads a directory of the agent, and the file of flannel gets there with
// subnet.env.
const (
	cniConfigDir = "/etc/cni/net.d"      // network plugins write here
	cniReadyDir  = "/run/tabernetes/cni" // containerd reads this
	flannelEnv   = "/run/flannel/subnet.env"
	// The plugin of flannel in the node image (node/Dockerfile). The init
	// container writes the same one to /opt/cni/bin, and a pod that starts at
	// that moment would find half a program.
	flannelBinDir = "/usr/local/lib/tabernetes/cni"
)

// flannelFiles is the ConfigMap of flannel, for a node in a tab.
type flannelFiles struct {
	CNI string `json:"cni"` // cni-conf.json
	Net string `json:"net"` // net-conf.json
}

// write writes what the pod of flannel writes, for the pod CIDR of the node: the
// configuration of the network plugin and subnet.env. In a VM in a tab, a
// program takes a while to start. The node would be Ready after two init
// containers, and flanneld looks only once per second whether it has the list of the
// nodes. The pod writes the same files again.
func (f flannelFiles) write(root, podCIDR string) error {
	env, err := subnetEnv(f.Net, podCIDR, "eth0")
	if err != nil {
		return err
	}
	for _, file := range []struct{ path, text string }{
		{flannelEnv, env}, {filepath.Join(cniConfigDir, "10-flannel.conflist"), f.CNI},
	} {
		path := filepath.Join(root, file.path)
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o755), replaceFile(path, []byte(file.text))); err != nil {
			return err
		}
	}
	return nil
}

// subnetEnv is the subnet.env of flanneld with --ip-masq for a node with this pod
// CIDR. It knows the options of our addon (flannel.yaml), any other one is an error.
func subnetEnv(conf, podCIDR, iface string) (string, error) {
	var c struct {
		Network        netip.Prefix
		EnableNFTables bool
		Backend        struct{ Type string }
	}
	options := json.NewDecoder(strings.NewReader(conf))
	options.DisallowUnknownFields()
	if err := options.Decode(&c); err != nil {
		return "", err
	}
	if c.Backend.Type != "vxlan" {
		return "", fmt.Errorf("the backend is %q", c.Backend.Type)
	}
	subnet, err := netip.ParsePrefix(podCIDR)
	if err != nil {
		return "", err
	}
	i, err := net.InterfaceByName(iface)
	if err != nil {
		return "", err
	}
	// the first address of the subnet is the gateway of the pods, and VXLAN takes 50 bytes of a packet
	return fmt.Sprintf("FLANNEL_NETWORK=%s\nFLANNEL_SUBNET=%s/%d\nFLANNEL_MTU=%d\nFLANNEL_IPMASQ=true\n",
		c.Network, subnet.Masked().Addr().Next(), subnet.Bits(), i.MTU-50), nil
}

// cniWritten tells syncCNI that the agent has written a configuration.
var cniWritten = make(chan struct{}, 1)

// syncCNI keeps cniReadyDir up to date.
func syncCNI(ctx context.Context) {
	wait := 50 * time.Millisecond
	for ctx.Err() == nil {
		switch n, err := copyCNI(cniConfigDir, cniReadyDir, flannelEnv); {
		case err != nil:
			log.Printf("CNI configuration: %v", err)
		case n > 0:
			wait = 5 * time.Second // another plugin may still come
		}
		select {
		case <-cniWritten:
		case <-time.After(wait):
		case <-ctx.Done():
		}
	}
}

// copyCNI makes the files of dir those of ready, except the one of flannel
// before env is there. It returns how many files ready has.
func copyCNI(dir, ready, env string) (int, error) {
	if err := os.MkdirAll(ready, 0o755); err != nil {
		return 0, err
	}
	files := map[string][]byte{}
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return 0, err
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			return 0, err
		}
		if bytes.Contains(b, []byte(`"flannel"`)) {
			if _, err := os.Stat(env); err != nil {
				continue
			}
		}
		files[e.Name()] = b
	}
	old, err := os.ReadDir(ready)
	if err != nil {
		return 0, err
	}
	for _, e := range old {
		if _, ok := files[e.Name()]; !ok {
			if err := os.Remove(filepath.Join(ready, e.Name())); err != nil {
				return 0, err
			}
		}
	}
	for name, b := range files {
		to := filepath.Join(ready, name)
		if have, err := os.ReadFile(to); err == nil && bytes.Equal(have, b) {
			continue
		}
		// containerd reads the directory at every event
		if err := replaceFile(to, b); err != nil {
			return 0, err
		}
	}
	return len(files), nil
}

// replaceFile writes a file that others may read at any time: never half of it.
func replaceFile(path string, b []byte) error {
	if err := os.WriteFile(path+".tmp", b, 0o644); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}
