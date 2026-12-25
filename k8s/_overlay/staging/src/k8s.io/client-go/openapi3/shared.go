package openapi3

import (
	"strings"
	"sync"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/kube-openapi/pkg/handler3"
)

// Every kubectl of tabernetes runs in the same process. shared keeps the
// index of the last spec of each group version between them, so that only the
// first one has to parse it.
var shared struct {
	sync.Mutex
	entries map[schema.GroupVersion]*gvCacheEntry
}

// sharedEntry returns the index of the spec at url if this process has it: it
// was parsed before, or it is a spec of the kube-apiserver of this process.
func sharedEntry(gv schema.GroupVersion, url string) *gvCacheEntry {
	if !strings.Contains(url, "hash=") {
		return nil // the URL does not say which spec it is
	}
	shared.Lock()
	defer shared.Unlock()
	if entry, ok := shared.entries[gv]; ok && entry.serverRelativeURL == url {
		return entry
	}
	spec := handler3.Builtin(url)
	if spec == nil || spec.Paths == nil {
		return nil
	}
	entry := buildGVCacheEntry(gv, url, spec)
	shareLocked(gv, entry)
	return entry
}

func shareEntry(gv schema.GroupVersion, entry *gvCacheEntry) {
	if !strings.Contains(entry.serverRelativeURL, "hash=") {
		return
	}
	shared.Lock()
	defer shared.Unlock()
	shareLocked(gv, entry)
}

func shareLocked(gv schema.GroupVersion, entry *gvCacheEntry) {
	if shared.entries == nil {
		shared.entries = map[schema.GroupVersion]*gvCacheEntry{}
	}
	shared.entries[gv] = entry
}
