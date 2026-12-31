package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

// fakeVolumes is the page and the kernel: it writes down what happens.
type fakeVolumes struct {
	log              []string
	mounts           map[string]bool
	openErr, syncErr error
	busy             int
	mountErr         error
}

func (f *fakeVolumes) open(_ context.Context, volume, _ string) (string, error) {
	f.log = append(f.log, "open "+volume)
	return "7", f.openErr
}

func (f *fakeVolumes) close(_ context.Context, volume string) error {
	f.log = append(f.log, "close "+volume)
	return nil
}

func (f *fakeVolumes) driver() *volumeDriver {
	f.mounts = map[string]bool{}
	return &volumeDriver{
		node: "node-1", page: f,
		mount: func(source, dir, kind string, flags uintptr, data string) error {
			f.log = append(f.log, strings.TrimSpace("mount "+filepath.Base(source)+" "+filepath.Base(dir)+" "+data))
			if f.mountErr == nil {
				f.mounts[dir] = true
			}
			return f.mountErr
		},
		unmount: func(dir string) error {
			if f.busy > 0 {
				f.busy--
				return syscall.EBUSY
			}
			f.log = append(f.log, "unmount "+filepath.Base(dir))
			delete(f.mounts, dir)
			return nil
		},
		sync:    func(string) error { f.log = append(f.log, "sync"); return f.syncErr },
		mounted: func(dir string) (bool, error) { return f.mounts[dir], nil },
	}
}

func TestVolumeDriver(t *testing.T) {
	f := &fakeVolumes{}
	d, root := f.driver(), t.TempDir()
	stage, pod := filepath.Join(root, "stage"), filepath.Join(root, "pod")
	call := func(method string, args ...string) error { // args: the fields from 1 on
		var b []byte
		for i, a := range args {
			if a != "" {
				b = appendPB(b, i+1, []byte(a))
			}
		}
		req, err := parsePB(b)
		if err == nil {
			_, err = d.call(t.Context(), method, req)
		}
		return err
	}
	expect := func(what string, want ...string) {
		t.Helper()
		if !slices.Equal(f.log, want) {
			t.Errorf("%s: %q, want %q", what, f.log, want)
		}
		f.log = nil
	}
	ok := func(err error) {
		t.Helper()
		if err != nil {
			t.Error(err)
		}
	}

	if call("NodePublishVolume", "pvc-1", "", stage, pod) == nil {
		t.Error("a volume that is not staged was published")
	}
	f.openErr = errors.New("the volume is in use")
	if err := call("NodeStageVolume", "pvc-1", "", stage); err != f.openErr {
		t.Errorf("stage: %v", err)
	}
	expect("in use", "open pvc-1", "close pvc-1")
	f.openErr, f.mountErr = nil, syscall.EINVAL
	if call("NodeStageVolume", "pvc-1", "", stage) == nil {
		t.Error("no error of the mount")
	}
	expect("a failed mount", "open pvc-1", "mount tabfs stage index=7,export", "close pvc-1")

	f.mountErr = nil
	ok(call("NodeStageVolume", "pvc-1", "", stage))
	ok(call("NodeStageVolume", "pvc-1", "", stage)) // again: it is there
	expect("stage", "open pvc-1", "mount tabfs stage index=7,export")
	ok(call("NodePublishVolume", "pvc-1", "", stage, pod))
	ok(call("NodePublishVolume", "pvc-1", "", stage, pod))
	expect("publish", "mount stage pod")
	ok(call("NodeUnpublishVolume", "pvc-1", pod))
	ok(call("NodeUnpublishVolume", "pvc-1", pod))
	expect("unpublish", "unmount pod")
	if _, err := os.Stat(pod); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the directory of the pod is still there: %v", err)
	}

	f.syncErr = syscall.EIO
	if call("NodeUnstageVolume", "pvc-1", stage) == nil {
		t.Error("a volume that was not saved went away")
	}
	expect("not saved", "sync")
	f.syncErr, f.busy = nil, 2
	ok(call("NodeUnstageVolume", "pvc-1", stage))
	expect("unstage", "sync", "unmount stage", "close pvc-1")
	ok(call("NodeUnstageVolume", "pvc-1", stage)) // the answer got lost
	expect("unstage again", "close pvc-1")
}

// The kubelet gives up on a slow save, and a new pod gets the volume.
func TestUnstageTooLate(t *testing.T) {
	f := &fakeVolumes{}
	d := f.driver()
	stage := filepath.Join(t.TempDir(), "stage")
	f.mounts[stage] = true
	ctx, cancel := context.WithCancel(t.Context())
	d.sync = func(string) error { cancel(); return nil }
	if d.unstage(ctx, "pvc-1", stage) == nil || !f.mounts[stage] || len(f.log) != 0 {
		t.Errorf("the volume went away: %q", f.log)
	}
	if err := d.stage(t.Context(), "pvc-1", stage); err != nil {
		t.Error(err)
	}
}

func TestSign(t *testing.T) {
	// the same as in ntab/nodevolumes.test.mjs
	const want = "1 77ef2e79402746c65dcbbafb284759209168f7ae09253637b94ecd8b0750ff19"
	if got := (&pageVolumes{key: "secret"}).sign(1, "POST", "/volumes/pvc-1?path=%2Fvar%2Flib%2Fx"); got != want {
		t.Errorf("%s, want %s", got, want)
	}
}

func TestVolumeDriverInfo(t *testing.T) {
	d := (&fakeVolumes{}).driver()
	b, err := d.call(t.Context(), "NodeGetInfo", nil)
	if err != nil {
		t.Fatal(err)
	}
	info, _ := parsePB(b)
	topology, _ := parsePB([]byte(info.str(3)))
	if info.str(1) != "node-1" || topology.strMap(1)[csiTopology] != "true" {
		t.Errorf("NodeGetInfo: %q", b)
	}
	b, err = registerCSI(t.Context(), "GetInfo", nil)
	if info, _ = parsePB(b); err != nil || info.str(1) != "CSIPlugin" || info.str(2) != csiDriver || info.str(3) != csiSocket || info.str(4) != "1.0.0" {
		t.Errorf("GetInfo: %q, %v", b, err)
	}
}
