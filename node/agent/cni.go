package main

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"log"
	"os"
	"path/filepath"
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
)

// syncCNI keeps cniReadyDir up to date.
func syncCNI(ctx context.Context) {
	wait := 200 * time.Millisecond
	for ctx.Err() == nil {
		switch n, err := copyCNI(cniConfigDir, cniReadyDir, flannelEnv); {
		case err != nil:
			log.Printf("CNI configuration: %v", err)
		case n > 0:
			wait = 5 * time.Second // another plugin may still come
		}
		time.Sleep(wait)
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
		// containerd reads the directory at every event: never half a file
		if err := os.WriteFile(to+".tmp", b, 0o644); err != nil {
			return 0, err
		}
		if err := os.Rename(to+".tmp", to); err != nil {
			return 0, err
		}
	}
	return len(files), nil
}
