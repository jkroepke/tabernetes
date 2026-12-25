package openapi3

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/rest"
	"k8s.io/kube-openapi/pkg/cached"
	"k8s.io/kube-openapi/pkg/handler3"
	"k8s.io/kube-openapi/pkg/spec3"
	"k8s.io/kube-openapi/pkg/validation/spec"
)

type mux struct{ *http.ServeMux }

func (m mux) HandlePrefix(path string, handler http.Handler) { m.Handle(path, handler) }

func testSpec(gv schema.GroupVersion, param string) *spec3.OpenAPI {
	gvk := map[string]any{"group": gv.Group, "version": gv.Version, "kind": "Thing"}
	return &spec3.OpenAPI{
		Version: "3.0.0",
		Info:    &spec.Info{InfoProps: spec.InfoProps{Title: "test", Version: "v1"}},
		Paths: &spec3.Paths{Paths: map[string]*spec3.Path{"/things/{name}": {PathProps: spec3.PathProps{Patch: &spec3.Operation{
			OperationProps:   spec3.OperationProps{Parameters: []*spec3.Parameter{{ParameterProps: spec3.ParameterProps{Name: param, In: "query"}}}},
			VendorExtensible: spec.VendorExtensible{Extensions: spec.Extensions{groupVersionKindExtensionKey: gvk}},
		}}}}},
		Components: &spec3.Components{Schemas: map[string]*spec.Schema{"thing": {
			SchemaProps:      spec.SchemaProps{Type: []string{"object"}},
			VendorExtensible: spec.VendorExtensible{Extensions: spec.Extensions{groupVersionKindExtensionKey: []any{gvk}}},
		}}},
	}
}

func TestSharedBuiltin(t *testing.T) {
	builtin, other := schema.GroupVersion{Group: "a.example", Version: "v1"}, schema.GroupVersion{Group: "b.example", Version: "v1"}
	built := 0
	service := handler3.NewOpenAPIService()
	service.UpdateGroupVersionBuiltin("apis/a.example/v1", "v0.0.0-test", cached.Once(cached.Func(func() (*spec3.OpenAPI, string, error) {
		built++
		return testSpec(builtin, "one"), "", nil
	})))
	service.UpdateGroupVersion("apis/b.example/v1", testSpec(other, "one"))
	var requests []string
	m := http.NewServeMux()
	if err := service.RegisterOpenAPIV3VersionedService("/openapi/v3", mux{m}); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/openapi/v3/") {
			requests = append(requests, r.URL.Path)
		}
		m.ServeHTTP(w, r)
	}))
	defer server.Close()
	// a new root for each check, like a new kubectl
	newRoot := func() RootAndResources {
		return NewRootAndResources(discovery.NewDiscoveryClientForConfigOrDie(&rest.Config{Host: server.URL}).OpenAPIV3())
	}
	check := func(gv schema.GroupVersion, param string, want bool) {
		t.Helper()
		got, err := newRoot().SupportsQueryParam(gv.WithKind("Thing"), "PATCH", param)
		if err != nil || got != want {
			t.Fatalf("%s %s: %v, %v, want %v", gv, param, got, err, want)
		}
	}

	check(other, "one", true)
	if built != 0 {
		t.Error("/openapi/v3 built the spec of a built-in group")
	}
	check(other, "one", true)
	check(builtin, "one", true)
	check(builtin, "two", false)
	if built != 1 || len(requests) != 1 || requests[0] != "/openapi/v3/apis/b.example/v1" {
		t.Errorf("built %d times, requests %v", built, requests)
	}

	// the document of a built-in group is still there for everybody else
	doc, err := newRoot().GVSpec(builtin)
	if err != nil || doc.Paths.Paths["/things/{name}"] == nil {
		t.Errorf("GVSpec: %v, %v", doc, err)
	}

	// a CRD that changes has a new URL, also if it had been a built-in group
	service.UpdateGroupVersion("apis/b.example/v1", testSpec(other, "two"))
	service.UpdateGroupVersion("apis/a.example/v1", testSpec(builtin, "two"))
	check(other, "two", true)
	check(builtin, "two", true)
	check(builtin, "one", false)
}
