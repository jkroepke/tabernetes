package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// The snapshotter of containerd for a node in a tab (vm.go). With the one for
// overlayfs, every image is in the memory of the VM twice, packed and
// unpacked, because /var/lib/containerd is a tmpfs there. But the page has a
// store for the layers of images, the one of the pods in tabs, and the kernel
// of the VM reads files from it (tabfs).
//
// So before containerd downloads a layer, this snapshotter asks the page for
// it. The page pulls the image into its store, and containerd hears that the
// layer is there already, as with other remote snapshotters (stargz, nydus).
// The root of a container is an overlay: below, all the layers of the image as
// one mount of tabfs, above a directory for what the container writes. When the
// page cannot get a layer, containerd downloads and unpacks it as always.
//
// The page checks the digest of a layer, but nobody checks the one of its
// unpacked tar (rootfs.diff_ids in the configuration of the image), which is the
// name of the snapshot. So an image can lie about it, and another image of this
// node with the layer that it names gets the wrong files. To check it, the
// page would have to hash every layer twice.
//
// containerd calls it over a socket as a proxy plugin
// (services/snapshots/v1/snapshots.proto).

const (
	snapshotter = "tabernetes"
	// where containerd looks for the files of a snapshotter of this name
	snapshotterRoot   = "/var/lib/containerd/io.containerd.snapshotter.v1." + snapshotter
	snapshotterSocket = "/run/tabernetes/snapshotter.sock"
)

// What containerd says about the layer that it is going to unpack into a new
// snapshot: the name that the snapshot will get, and from
// pkg/snapshotters/annotations.go the layer and its image.
const (
	labelTarget   = "containerd.io/snapshot.ref"
	labelLayer    = "containerd.io/snapshot/cri.layer-digest"
	labelImage    = "containerd.io/snapshot/cri.image-ref"
	labelManifest = "containerd.io/snapshot/cri.manifest-digest"
	// of a container in a user namespace: <ID in it>:<ID on the node>:<count>,...
	labelUIDs = "containerd.io/snapshot/uidmapping"
	labelGIDs = "containerd.io/snapshot/gidmapping"
)

// kinds of a snapshot, as in snapshots.proto
const (
	kindView = iota + 1
	kindActive
	kindCommitted
)

type snapshot struct {
	name             string
	parent           *snapshot
	children         int
	kind             int
	labels           map[string]string
	created, updated time.Time
	size, inodes     int64 // of a committed one

	// A directory with the files of this snapshot (fs) and one that overlayfs
	// needs (work), or the digest of a layer that the page has.
	dir, layer string
	// For the latter: where this layer and the ones below it are mounted, once
	// a container needs them.
	mounted string
}

type fsMount struct {
	kind, source string
	options      []string
}

type snapshots struct {
	root    string
	layers  layerSource
	mount   func(number, dir string) error // the layers with this number of the page
	unmount func(dir string) error
	chown   func(name string, uid, gid int) error
	// containerd can mount the files with the owners of a user namespace, else
	// it makes a copy of the image for each one
	idmap bool

	mu    sync.Mutex
	names map[string]*snapshot
	dirs  int
}

// layerSource is the page.
type layerSource interface {
	// get returns once the page has the layer of the image.
	get(ctx context.Context, layer, image, manifest string) error
	// number returns the number of a mount with these layers, the lowest one first.
	number(ctx context.Context, layers []string) (string, error)
}

func mountTabfs(number, dir string) error {
	return syscall.Mount("tabfs", dir, "tabfs", syscall.MS_RDONLY, "index="+number)
}

func newSnapshots(root string, layers layerSource) (*snapshots, error) {
	// what a former containerd left, nobody knows anymore
	if err := os.RemoveAll(root); err != nil {
		return nil, err
	}
	return &snapshots{
		root: root, layers: layers, names: map[string]*snapshot{},
		mount: mountTabfs,
		// a container that still runs has a mount of its own
		unmount: func(dir string) error { return syscall.Unmount(dir, syscall.MNT_DETACH) },
		chown:   os.Lchown,
	}, os.MkdirAll(root, 0o711)
}

// startSnapshotter serves the snapshotter and returns the configuration of
// containerd that uses it.
func startSnapshotter() (string, error) {
	m, err := loadImageMirror(imageLayoutDir)
	if err != nil {
		m = &imageMirror{} // startImageMirror logs it
	}
	s, err := newSnapshots(snapshotterRoot, &pageLayers{url: lateImages, mirror: m})
	if err != nil {
		return "", err
	}
	config := "[proxy_plugins." + snapshotter + "]\n" +
		"  type = 'snapshot'\n" +
		"  address = '" + snapshotterSocket + "'\n"
	// The kernel of an older page cannot do that with tabfs, the root of this
	// node. It has no extended attributes there either, which is easy to ask.
	if _, err := syscall.Getxattr("/", "user.none", nil); errors.Is(err, syscall.ENODATA) {
		s.idmap = true
		config += "  capabilities = ['remap-ids']\n"
	}
	if _, err := serveSnapshots(s, snapshotterSocket); err != nil {
		return "", err
	}
	return config, nil
}

func serveSnapshots(s *snapshots, socket string) (*http.Server, error) {
	if err := os.MkdirAll(filepath.Dir(socket), 0o711); err != nil {
		return nil, err
	}
	l, err := net.Listen("unix", socket)
	if err != nil {
		return nil, err
	}
	protocols := &http.Protocols{}
	protocols.SetUnencryptedHTTP2(true)
	server := &http.Server{
		Handler:   grpcHandler("containerd.services.snapshots.v1.Snapshots", s.call),
		Protocols: protocols, ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		if err := server.Serve(l); !errors.Is(err, http.ErrServerClosed) {
			log.Printf("snapshotter: %v", err)
		}
	}()
	return server, nil
}

func (s *snapshots) call(ctx context.Context, method string, req pbMessage) ([]byte, error) {
	switch method { // field 1 of each request is the name of the snapshotter
	case "Prepare":
		return mountsPB(s.create(ctx, kindActive, req.str(2), req.str(3), req.strMap(4)))
	case "View":
		return mountsPB(s.create(ctx, kindView, req.str(2), req.str(3), req.strMap(4)))
	case "Mounts":
		s.mu.Lock()
		defer s.mu.Unlock()
		sn, err := s.get(req.str(2))
		if err != nil {
			return nil, err
		}
		return mountsPB(s.mounts(ctx, sn))
	case "Commit":
		return nil, s.commit(req.str(2), req.str(3), req.strMap(4))
	case "Remove":
		return nil, s.remove(req.str(2))
	case "Stat":
		s.mu.Lock()
		defer s.mu.Unlock()
		sn, err := s.get(req.str(2))
		if err != nil {
			return nil, err
		}
		return appendPB(nil, 1, sn.info()), nil
	case "Update":
		info, err := parsePB([]byte(req.str(2)))
		if err != nil {
			return nil, err
		}
		mask, err := parsePB([]byte(req.str(3)))
		if err != nil {
			return nil, err
		}
		return s.update(info.str(1), info.strMap(6), mask.all(1))
	case "List": // a stream, one answer may have all of them
		s.mu.Lock()
		defer s.mu.Unlock()
		var all []byte
		for _, sn := range s.names {
			all = appendPB(all, 1, sn.info())
		}
		return all, nil
	case "Usage":
		size, inodes, err := s.usage(req.str(2))
		return appendPBInt(appendPBInt(nil, 1, size), 2, inodes), err
	case "Cleanup": // remove has deleted everything
		return nil, nil
	}
	return nil, grpcErrorf(grpcUnimplemented, "unknown method %s", method)
}

func mountsPB(mounts []fsMount, err error) ([]byte, error) {
	var out []byte
	for _, m := range mounts {
		b := appendPB(appendPB(nil, 1, []byte(m.kind)), 2, []byte(m.source))
		for _, o := range m.options {
			b = appendPB(b, 4, []byte(o))
		}
		out = appendPB(out, 1, b)
	}
	return out, err
}

func (sn *snapshot) info() []byte {
	b := appendPB(nil, 1, []byte(sn.name))
	if sn.parent != nil {
		b = appendPB(b, 2, []byte(sn.parent.name))
	}
	b = appendPBInt(b, 3, int64(sn.kind))
	for i, t := range []time.Time{sn.created, sn.updated} {
		b = appendPB(b, 4+i, appendPBInt(appendPBInt(nil, 1, t.Unix()), 2, int64(t.Nanosecond())))
	}
	return appendPBMap(b, 6, sn.labels)
}

// get needs the lock, like all methods that take or return a *snapshot.
func (s *snapshots) get(name string) (*snapshot, error) {
	if sn := s.names[name]; sn != nil {
		return sn, nil
	}
	return nil, grpcErrorf(grpcNotFound, "snapshot %s does not exist", name)
}

// add keeps a new snapshot.
func (s *snapshots) add(sn *snapshot) error {
	if s.names[sn.name] != nil {
		return grpcErrorf(grpcAlreadyExists, "snapshot %s", sn.name)
	}
	sn.created = time.Now()
	sn.updated = sn.created
	if sn.parent != nil {
		sn.parent.children++
	}
	s.names[sn.name] = sn
	return nil
}

func (s *snapshots) parentOf(name string) (*snapshot, error) {
	if name == "" {
		return nil, nil
	}
	sn, err := s.get(name)
	if err == nil && sn.kind != kindCommitted {
		err = grpcErrorf(grpcFailedPrecondition, "parent %s is not committed", name)
	}
	return sn, err
}

func (s *snapshots) create(ctx context.Context, kind int, key, parent string, labels map[string]string) ([]fsMount, error) {
	if target := labels[labelTarget]; target != "" && kind == kindActive {
		if there, err := s.fromPage(ctx, target, parent, labels); err != nil {
			return nil, err
		} else if there {
			return nil, grpcErrorf(grpcAlreadyExists, "the browser has the layers of %s", target)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	p, err := s.parentOf(parent)
	if err != nil {
		return nil, err
	}
	s.dirs++
	sn := &snapshot{name: key, parent: p, kind: kind, labels: labels, dir: filepath.Join(s.root, strconv.Itoa(s.dirs))}
	if err := s.add(sn); err != nil {
		return nil, err
	}
	mounts, err := s.newDirs(ctx, sn)
	if err != nil {
		s.drop(sn)
		_ = os.RemoveAll(sn.dir)
	}
	return mounts, err
}

func (s *snapshots) newDirs(ctx context.Context, sn *snapshot) ([]fsMount, error) {
	if err := os.MkdirAll(filepath.Join(sn.dir, "fs"), 0o755); err != nil {
		return nil, err
	}
	if err := os.Mkdir(filepath.Join(sn.dir, "work"), 0o711); err != nil {
		return nil, err
	}
	mounts, err := s.mounts(ctx, sn)
	if err != nil {
		return nil, err
	}
	// The root directory belongs to the one that the image says, or to root of
	// the user namespace.
	var uid, gid int
	if uids, gids := sn.labels[labelUIDs], sn.labels[labelGIDs]; s.idmap && uids != "" && gids != "" {
		if uid, err = rootOf(uids); err == nil {
			gid, err = rootOf(gids)
		}
	} else if sn.parent != nil {
		var below []string
		if below, err = s.below(ctx, sn); err == nil {
			uid, gid, err = ownerOf(below[0])
		}
	}
	if err == nil && (uid != 0 || gid != 0) {
		err = s.chown(filepath.Join(sn.dir, "fs"), uid, gid)
	}
	return mounts, err
}

func ownerOf(name string) (uid, gid int, err error) {
	fi, err := os.Stat(name)
	if err != nil {
		return 0, 0, err
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return int(st.Uid), int(st.Gid), nil
	}
	return 0, 0, nil
}

// rootOf returns the ID that root of a user namespace has on the node.
func rootOf(ids string) (int, error) {
	for m := range strings.SplitSeq(ids, ",") {
		if m, ok := strings.CutPrefix(m, "0:"); ok {
			id, _, _ := strings.Cut(m, ":")
			return strconv.Atoi(id)
		}
	}
	return 0, grpcErrorf(grpcInvalidArgument, "the user namespace %s has no root", ids)
}

// fromPage asks the page for the layer of the snapshot target. It says false
// when containerd has to download it: the page has none of it, or a layer below
// is in the memory of the VM (a mount of tabfs has all of the layers below).
func (s *snapshots) fromPage(ctx context.Context, target, parent string, labels map[string]string) (bool, error) {
	s.mu.Lock()
	p, err := s.parentOf(parent)
	usable := err == nil && (p == nil || p.layer != "") && labels[labelLayer] != ""
	s.mu.Unlock()
	if !usable {
		return false, err
	}
	if err := s.layers.get(ctx, labels[labelLayer], labels[labelImage], labels[labelManifest]); err != nil {
		if ctx.Err() == nil {
			log.Printf("%s goes into the memory of the node: %v", labels[labelImage], err)
		}
		return false, ctx.Err()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// The parent may be gone by now, and another pull may have been faster.
	if p, err = s.parentOf(parent); err != nil {
		return false, err
	}
	err = s.add(&snapshot{name: target, parent: p, kind: kindCommitted, labels: labels, layer: labels[labelLayer]})
	if e, ok := errors.AsType[*grpcError](err); ok && e.code == grpcAlreadyExists {
		err = nil
	}
	return err == nil, err
}

// below returns the directories with the files below a snapshot, the highest
// one first. The layers of the page are one of them, the last.
func (s *snapshots) below(ctx context.Context, sn *snapshot) ([]string, error) {
	var dirs []string
	for p := sn.parent; p != nil; p = p.parent {
		if p.layer == "" {
			dirs = append(dirs, filepath.Join(p.dir, "fs"))
			continue
		}
		if p.mounted == "" {
			if err := s.mountPage(ctx, p); err != nil {
				return nil, fmt.Errorf("the layers of %s from the browser: %w", p.name, err)
			}
		}
		return append(dirs, p.mounted), nil
	}
	return dirs, nil
}

func (s *snapshots) mountPage(ctx context.Context, sn *snapshot) error {
	var layers []string
	for p := sn; p != nil; p = p.parent {
		layers = append(layers, p.layer)
	}
	slices.Reverse(layers)
	number, err := s.layers.number(ctx, layers)
	if err != nil {
		return err
	}
	// In a directory of its own: containerd takes all that is mounted beside
	// it along when it mounts it with other owners.
	dir := filepath.Join(s.root, "tabfs-"+number, "fs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := s.mount(number, dir); err != nil {
		return err
	}
	sn.mounted = dir
	return nil
}

// mounts says what containerd has to mount for a snapshot, as the overlayfs
// snapshotter does.
func (s *snapshots) mounts(ctx context.Context, sn *snapshot) ([]fsMount, error) {
	below, err := s.below(ctx, sn)
	if err != nil {
		return nil, err
	}
	files := filepath.Join(sn.dir, "fs")
	var options []string
	if uids, gids := sn.labels[labelUIDs], sn.labels[labelGIDs]; s.idmap && uids != "" && gids != "" {
		options = []string{"uidmap=" + uids, "gidmap=" + gids}
	}
	switch {
	case sn.kind == kindView && len(below) == 1:
		return []fsMount{{"bind", below[0], append(options, "ro", "rbind")}}, nil
	case sn.kind == kindView && len(below) == 0:
		return []fsMount{{"bind", files, append(options, "ro", "rbind")}}, nil
	case len(below) == 0:
		return []fsMount{{"bind", files, append(options, "rw", "rbind")}}, nil
	}
	if sn.kind == kindActive {
		options = append(options, "workdir="+filepath.Join(sn.dir, "work"), "upperdir="+files)
	}
	options = append(options, "lowerdir="+strings.Join(below, ":"), "index=off")
	return []fsMount{{"overlay", "overlay", options}}, nil
}

func (s *snapshots) commit(name, key string, labels map[string]string) error {
	size, inodes, err := s.usage(key)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sn, err := s.get(key)
	if err != nil {
		return err
	}
	if sn.kind != kindActive {
		return grpcErrorf(grpcFailedPrecondition, "snapshot %s is not active", key)
	}
	if s.names[name] != nil {
		return grpcErrorf(grpcAlreadyExists, "snapshot %s", name)
	}
	delete(s.names, key)
	s.names[name] = sn
	sn.name, sn.kind, sn.labels, sn.updated = name, kindCommitted, labels, time.Now()
	sn.size, sn.inodes = size, inodes
	return nil
}

func (s *snapshots) remove(name string) error {
	s.mu.Lock()
	sn, err := s.get(name)
	if err == nil && sn.children > 0 {
		err = grpcErrorf(grpcFailedPrecondition, "snapshot %s has children", name)
	}
	if err == nil {
		s.drop(sn)
	}
	s.mu.Unlock()
	if err == nil && sn.dir != "" {
		err = os.RemoveAll(sn.dir)
	}
	return err
}

// drop forgets a snapshot without children.
func (s *snapshots) drop(sn *snapshot) {
	delete(s.names, sn.name)
	if sn.parent != nil {
		sn.parent.children--
	}
	if sn.mounted != "" {
		if err := s.unmount(sn.mounted); err != nil {
			log.Printf("unmount %s: %v", sn.mounted, err)
		}
		_ = os.Remove(sn.mounted)
		_ = os.Remove(filepath.Dir(sn.mounted))
	}
}

func (s *snapshots) update(name string, labels map[string]string, paths [][]byte) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sn, err := s.get(name)
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		paths = [][]byte{[]byte("labels")}
	}
	for _, p := range paths {
		if key, one := strings.CutPrefix(string(p), "labels."); one {
			sn.labels = maps.Clone(sn.labels)
			sn.labels[key] = labels[key]
		} else {
			sn.labels = labels
		}
	}
	sn.updated = time.Now()
	return appendPB(nil, 1, sn.info()), nil
}

// usage returns the bytes and the inodes that a snapshot takes in the VM.
func (s *snapshots) usage(name string) (size, inodes int64, err error) {
	s.mu.Lock()
	sn, err := s.get(name)
	if err != nil || sn.kind != kindActive {
		if err == nil {
			size, inodes = sn.size, sn.inodes
		}
		s.mu.Unlock()
		return size, inodes, err
	}
	dir := filepath.Join(sn.dir, "fs")
	s.mu.Unlock()
	seen := map[uint64]bool{}
	err = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil {
			var fi fs.FileInfo
			if fi, err = d.Info(); err == nil {
				if st, ok := fi.Sys().(*syscall.Stat_t); ok && !seen[st.Ino] {
					seen[st.Ino] = true
					size += st.Blocks * 512
					inodes++
				}
			}
		}
		if errors.Is(err, fs.ErrNotExist) { // gone since
			return nil
		}
		return err
	})
	return size, inodes, err
}

// pageLayers asks the page (ntab/nodeimages.ts).
type pageLayers struct {
	url    string
	mirror *imageMirror // the images that the node image brings
}

func (p *pageLayers) get(ctx context.Context, layer, image, manifest string) error {
	path := "/layers/" + layer
	if !p.mirror.blobs[layer] {
		// the name of the image has a tag or a digest, and the manifest is the one of that
		name := image
		if i := strings.IndexByte(name, '@'); i >= 0 {
			name = name[:i]
		}
		if i := strings.LastIndexByte(name, ':'); i > strings.LastIndexByte(name, '/') {
			name = name[:i]
		}
		_, err := p.ask(ctx, path+"?image="+url.QueryEscape(name+"@"+manifest), nil)
		return err
	}
	// The page has the large files of the node image, but not the small ones.
	b, err := os.ReadFile(p.mirror.blobPath(layer))
	if err != nil {
		_, err = p.ask(ctx, path+"?file="+url.QueryEscape(strings.TrimPrefix(p.mirror.blobPath(layer), "/")), nil)
		return err
	}
	_, err = p.ask(ctx, path, b)
	return err
}

func (p *pageLayers) number(ctx context.Context, layers []string) (string, error) {
	number, err := p.ask(ctx, "/mounts/"+strings.Join(layers, ","), nil)
	if err == nil {
		_, err = strconv.ParseUint(number, 10, 32)
	}
	return number, err
}

func (p *pageLayers) ask(ctx context.Context, path string, body []byte) (string, error) {
	method := http.MethodGet
	if body != nil {
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, p.url+path, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return pageAnswer(resp, b, err)
}

func pageAnswer(resp *http.Response, b []byte, err error) (string, error) {
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("%s: %s", resp.Status, bytes.TrimSpace(b))
	}
	return string(b), nil
}
