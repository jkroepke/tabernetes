package handler3

import (
	"sync"

	"k8s.io/kube-openapi/pkg/cached"
	"k8s.io/kube-openapi/pkg/spec3"
)

// kubectl apply and create read /openapi/v3 to learn what the API server
// supports. That document names every group version by the hash of its spec,
// so the first kubectl apply of a cluster built and hashed the specs of all
// groups (~1 s), and every kubectl parsed the ones that it needed again
// (~0.3 s). The specs of the built-in types depend on nothing but the
// binary: they are named by its version, so /openapi/v3 builds none of them,
// and a client in the same process takes the spec as it is.

// builtin has the specs of the built-in types by their URL.
var builtin sync.Map

// UpdateGroupVersionBuiltin adds a group version with a spec that is the same
// in every process of this version.
func (o *OpenAPIService) UpdateGroupVersionBuiltin(group, version string, openapi cached.Value[*spec3.OpenAPI]) {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	g := newOpenAPIV3Group()
	g.version = version
	g.UpdateSpec(openapi)
	o.v3Schema[group] = g
	o.discoveryCache.Store(o.buildDiscoveryCacheLocked())
	builtin.Store(constructServerRelativeURL(group, version), openapi)
}

// Builtin returns the spec behind a URL of /openapi/v3 if it is a built-in one
// of this process, and nil for all others. Callers must not change it.
func Builtin(serverRelativeURL string) *spec3.OpenAPI {
	v, ok := builtin.Load(serverRelativeURL)
	if !ok {
		return nil
	}
	spec, _, err := v.(cached.Value[*spec3.OpenAPI]).Get()
	if err != nil {
		return nil
	}
	return spec
}

// versionOf returns the name of the spec of a built-in group version, or "".
func (o *OpenAPIService) versionOf(group string) string {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	if g, ok := o.v3Schema[group]; ok {
		return g.version
	}
	return ""
}
