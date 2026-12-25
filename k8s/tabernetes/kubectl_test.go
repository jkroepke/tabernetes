package main

import (
	"io"
	"runtime"
	"testing"
)

// Each kubectl is a call in the process of the control plane: what it leaves
// behind stays until the tab closes.
func TestKubectlLeavesNoMemory(t *testing.T) {
	kubectl := func() {
		if code := runKubectl(t.Context(), []string{"options"}, nil, io.Discard, io.Discard); code != 0 {
			t.Fatalf("kubectl options: exit code %d", code)
		}
	}
	live := func() int64 {
		runtime.GC()
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	kubectl()
	before := live()
	for range 10 {
		kubectl()
	}
	if grown := live() - before; grown > 1<<20 {
		t.Errorf("10 kubectl left %d KiB", grown>>10)
	}
}
