package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// testPage has the layers that start with "page".
type testPage struct{ asked, mounts []string }

func (p *testPage) get(_ context.Context, layer, image, manifest string) error {
	p.asked = append(p.asked, layer)
	if !strings.HasPrefix(layer, "page") {
		return errors.New("no such layer")
	}
	return nil
}

func (p *testPage) number(_ context.Context, layers []string) (string, error) {
	p.mounts = append(p.mounts, strings.Join(layers, ","))
	return "7", nil
}

func testSnapshots(t *testing.T) (*snapshots, *testPage, *[]string) {
	page, log := &testPage{}, &[]string{}
	s, err := newSnapshots(filepath.Join(t.TempDir(), "s"), page)
	if err != nil {
		t.Fatal(err)
	}
	s.mount = func(number, dir string) error { *log = append(*log, "mount "+number); return nil }
	s.unmount = func(dir string) error { *log = append(*log, "unmount "+filepath.Base(filepath.Dir(dir))); return nil }
	s.chown = func(name string, uid, gid int) error {
		*log = append(*log, fmt.Sprintf("chown %s %d:%d", strings.TrimPrefix(name, s.root), uid, gid))
		return nil
	}
	return s, page, log
}

// unpack does what containerd does for a layer of an image, and says who had it.
func unpack(t *testing.T, s *snapshots, chain, parent, layer string) string {
	t.Helper()
	labels := map[string]string{labelTarget: chain, labelLayer: layer, labelImage: "docker.io/library/a:1", labelManifest: "sha256:aa"}
	mounts, err := s.create(t.Context(), kindActive, "extract-"+chain, parent, labels)
	if codeOf(err) == grpcAlreadyExists {
		sn := s.names[chain]
		if sn == nil || sn.kind != kindCommitted || sn.labels[labelTarget] != chain {
			t.Fatalf("containerd does not find %s: %+v", chain, sn)
		}
		return "page"
	}
	if err != nil {
		t.Fatal(err)
	}
	dir := mounts[0].source
	if i := slices.IndexFunc(mounts[0].options, func(o string) bool { return strings.HasPrefix(o, "upperdir=") }); i >= 0 {
		dir = strings.TrimPrefix(mounts[0].options[i], "upperdir=")
	}
	if err := os.WriteFile(filepath.Join(dir, "file"), make([]byte, 5000), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.commit(chain, "extract-"+chain, labels); err != nil {
		t.Fatal(err)
	}
	return "node"
}

func codeOf(err error) int {
	if e, ok := errors.AsType[*grpcError](err); ok {
		return e.code
	}
	return 0
}

func TestLayersOfThePage(t *testing.T) {
	s, page, log := testSnapshots(t)
	if a, b := unpack(t, s, "one", "", "page-1"), unpack(t, s, "two", "one", "page-2"); a != "page" || b != "page" {
		t.Fatal(a, b)
	}
	// two containers share the mount of the image
	for _, name := range []string{"c1", "c2"} {
		mounts, err := s.create(t.Context(), kindActive, name, "two", nil)
		if err != nil {
			t.Fatal(err)
		}
		dir := s.names[name].dir
		want := []string{"workdir=" + dir + "/work", "upperdir=" + dir + "/fs", "lowerdir=" + s.root + "/tabfs-7/fs", "index=off"}
		if len(mounts) != 1 || mounts[0].kind != "overlay" || !slices.Equal(mounts[0].options, want) {
			t.Fatalf("got %v, want %v", mounts, want)
		}
	}
	if view, err := s.create(t.Context(), kindView, "v", "two", nil); err != nil || view[0].kind != "bind" || view[0].source != s.root+"/tabfs-7/fs" || view[0].options[0] != "ro" {
		t.Fatal(view, err)
	}
	if !slices.Equal(page.mounts, []string{"page-1,page-2"}) || !slices.Equal(*log, []string{"mount 7"}) {
		t.Fatal(page.mounts, *log)
	}
	if err := s.remove("two"); codeOf(err) != grpcFailedPrecondition {
		t.Fatal(err)
	}
	for _, name := range []string{"c1", "c2", "v", "two", "one"} {
		if err := s.remove(name); err != nil {
			t.Fatal(err)
		}
	}
	if !slices.Equal(*log, []string{"mount 7", "unmount tabfs-7"}) || codeOf(s.remove("one")) != grpcNotFound {
		t.Fatal(*log)
	}
	if left, err := os.ReadDir(s.root); err != nil || len(left) != 0 {
		t.Fatal(left, err)
	}
}

func TestLayersOfTheNode(t *testing.T) {
	s, page, _ := testSnapshots(t)
	// The third layer has one of the node below it, and the kernel cannot put it there.
	for _, l := range [][4]string{{"one", "", "page-1", "page"}, {"two", "one", "gone", "node"}, {"three", "two", "page-3", "node"}} {
		if by := unpack(t, s, l[0], l[1], l[2]); by != l[3] {
			t.Fatalf("%s: got it from the %s", l[0], by)
		}
	}
	if !slices.Equal(page.asked, []string{"page-1", "gone"}) {
		t.Fatal(page.asked)
	}
	mounts, err := s.create(t.Context(), kindActive, "c", "three", nil)
	if err != nil {
		t.Fatal(err)
	}
	want := "lowerdir=" + s.names["three"].dir + "/fs:" + s.names["two"].dir + "/fs:" + s.root + "/tabfs-7/fs"
	if !slices.Contains(mounts[0].options, want) {
		t.Fatalf("got %v, want %s", mounts[0].options, want)
	}
	if size, inodes, err := s.usage("two"); size < 5000 || inodes != 2 || err != nil {
		t.Fatal(size, inodes, err)
	}
	if size, inodes, err := s.usage("one"); size != 0 || inodes != 0 || err != nil {
		t.Fatal(size, inodes, err)
	}
	// a parent that nobody committed
	if _, err := s.create(t.Context(), kindActive, "d", "c", nil); codeOf(err) != grpcFailedPrecondition {
		t.Fatal(err)
	}
	if _, err := s.create(t.Context(), kindActive, "c", "", nil); codeOf(err) != grpcAlreadyExists {
		t.Fatal(err)
	}
}

func TestSnapshotOfAUserNamespace(t *testing.T) {
	s, _, log := testSnapshots(t)
	unpack(t, s, "one", "", "page-1")
	labels := map[string]string{labelUIDs: "5:9:1,0:100000:65536", labelGIDs: "0:200000:65536"}
	// containerd made a copy of the image with other owners
	if mounts, err := s.create(t.Context(), kindActive, "copy", "one", labels); err != nil || len(mounts[0].options) != 4 || !slices.Equal(*log, []string{"mount 7"}) {
		t.Fatal(mounts, *log, err)
	}
	s.idmap = true
	mounts, err := s.create(t.Context(), kindActive, "c", "one", labels)
	if err != nil || !slices.Equal(mounts[0].options[:2], []string{"uidmap=5:9:1,0:100000:65536", "gidmap=0:200000:65536"}) || !slices.Equal(*log, []string{"mount 7", "chown /2/fs 100000:200000"}) {
		t.Fatal(mounts, *log, err)
	}
	labels[labelUIDs] = "1:100000:65536"
	if _, err := s.create(t.Context(), kindActive, "d", "one", labels); codeOf(err) != grpcInvalidArgument || s.names["d"] != nil {
		t.Fatal(err)
	}
}

func TestSnapshotsOverGRPC(t *testing.T) {
	s, _, _ := testSnapshots(t)
	socket := filepath.Join(t.TempDir(), "s.sock")
	server, err := serveSnapshots(s, socket)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	h2 := &http.Protocols{}
	h2.SetUnencryptedHTTP2(true)
	client := &http.Client{Transport: &http.Transport{Protocols: h2, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	call := func(method string, req []byte) (pbMessage, string) {
		t.Helper()
		body := append(binary.BigEndian.AppendUint32([]byte{0}, uint32(len(req))), req...)
		r, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://x/containerd.services.snapshots.v1.Snapshots/"+method, strings.NewReader(string(body)))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Content-Type", "application/grpc")
		resp, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		message, err := url.PathUnescape(resp.Trailer.Get("Grpc-Message"))
		if err != nil {
			t.Fatal(err)
		}
		status := resp.Trailer.Get("Grpc-Status") + " " + message
		if len(b) == 0 {
			return pbMessage{}, status
		}
		m, err := parsePB(b[5:])
		if err != nil || int(binary.BigEndian.Uint32(b[1:])) != len(b)-5 {
			t.Fatal(b, err)
		}
		return m, status
	}
	text := func(kv ...string) []byte {
		b := appendPB(nil, 1, []byte(snapshotter))
		for i, v := range kv {
			b = appendPB(b, i+2, []byte(v))
		}
		return b
	}
	m, status := call("Prepare", appendPBMap(text("a", ""), 4, map[string]string{"k": "v"}))
	mount, err := parsePB([]byte(m.str(1)))
	if err != nil || status != "0 " || mount.str(1) != "bind" || mount.str(2) != s.names["a"].dir+"/fs" || len(mount.all(4)) != 2 {
		t.Fatal(mount, status, err)
	}
	if _, status := call("Commit", text("b", "a")); status != "0 " {
		t.Fatal(status)
	}
	if _, status := call("Stat", text("a")); status != "5 snapshot a does not exist" {
		t.Fatal(status)
	}
	update := appendPB(appendPB(nil, 1, []byte(snapshotter)), 2, appendPBMap(appendPB(nil, 1, []byte("b")), 6, map[string]string{"x": "y", "z": "not in the mask"}))
	if _, status := call("Update", appendPB(update, 3, appendPB(nil, 1, []byte("labels.x")))); status != "0 " {
		t.Fatal(status)
	}
	m, status = call("List", text())
	info, err := parsePB([]byte(m.str(1)))
	if err != nil || status != "0 " || info.str(1) != "b" || len(info.strMap(6)) != 1 || info.strMap(6)["x"] != "y" {
		t.Fatal(info.strMap(6), status, err)
	}
	if _, status := call("Nothing", text()); !strings.HasPrefix(status, "12 ") {
		t.Fatal(status)
	}
}

func TestPageLayers(t *testing.T) {
	dir, small, large := t.TempDir(), "sha256:"+strings.Repeat("1", 64), "sha256:"+strings.Repeat("2", 64)
	mirror := &imageMirror{dir: dir, blobs: map[string]bool{small: true, large: true}}
	if err := writeFile(mirror.blobPath(small), "small", 0o644); err != nil {
		t.Fatal(err)
	}
	var got []string
	mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, r.Method+" "+r.URL.String()+" "+string(b))
		if strings.HasPrefix(r.URL.Path, "/layers/broken") {
			http.Error(w, "the registry says no", http.StatusBadGateway)
		} else if strings.HasPrefix(r.URL.Path, "/mounts/") {
			_, _ = io.WriteString(w, "12")
		}
	})
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: mux}
	defer server.Close()
	go func() { _ = server.Serve(l) }()
	p := &pageLayers{url: "http://" + l.Addr().String(), mirror: mirror}
	for _, layer := range []string{small, large, "sha256:3"} {
		if err := p.get(t.Context(), layer, "registry:5000/a/b:1@sha256:ff", "sha256:aa"); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.get(t.Context(), "broken", "a", "sha256:aa"); err == nil || !strings.Contains(err.Error(), "the registry says no") {
		t.Fatal(err)
	}
	if n, err := p.number(t.Context(), []string{"a", "b"}); n != "12" || err != nil {
		t.Fatal(n, err)
	}
	want := []string{
		"POST /layers/" + small + " small",
		"GET /layers/" + large + "?file=" + strings.ReplaceAll(strings.ReplaceAll(strings.TrimPrefix(mirror.blobPath(large), "/"), "/", "%2F"), ":", "%3A") + " ",
		"GET /layers/sha256:3?image=registry%3A5000%2Fa%2Fb%40sha256%3Aaa ",
		"GET /layers/broken?image=a%40sha256%3Aaa ",
		"GET /mounts/a,b ",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}
