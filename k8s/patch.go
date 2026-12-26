// Command patch prepares a Kubernetes checkout for GOOS=js GOARCH=wasm:
//
//	go run . <kubernetes checkout>
//
// kube-apiserver, kube-controller-manager, kube-scheduler and kubectl then
// build and run in the browser. The command
//
//   - excludes unix-only files from js with build tags,
//   - copies _overlay/ (js stubs and helpers) into the tree,
//   - applies a few content patches,
//   - vendors mvdan.cc/sh (the terminal's shell), its awk and its jq at the
//     versions of mise.toml and
//   - copies tabernetes/ (the main package) to cmd/tabernetes.
//
// Every patch fails when its target is gone. A Kubernetes update shows exactly
// what needs attention.
package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	pathpkg "path"
	"path/filepath"
	"regexp"
	"strings"
)

//go:embed all:_overlay all:_runtime all:tabernetes
var files embed.FS

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: go run . <kubernetes checkout>")
		os.Exit(2)
	}
	if err := os.Chdir(os.Args[1]); err != nil {
		fail("%v", err)
	}

	// Exclude unix-only files from js. The js variant comes from _overlay/ or
	// is a copy of the windows variant.
	for _, f := range []string{
		"vendor/github.com/coreos/go-systemd/v22/journal/journal_unix.go",
		"vendor/go.etcd.io/etcd/client/pkg/v3/fileutil/lock_flock.go",
		"vendor/go.etcd.io/etcd/client/pkg/v3/fileutil/lock_unix.go",
		"vendor/github.com/moby/term/term_unix.go",
		"vendor/github.com/moby/term/termios_unix.go",
		"vendor/github.com/moby/term/termios_nonbsd.go",
		"pkg/probe/dialer_others.go",
	} {
		buildTag(f, "(%s) && !js")
	}
	for unix, windows := range map[string]string{
		"vendor/github.com/coreos/go-systemd/v22/journal/journal_unix.go": "vendor/github.com/coreos/go-systemd/v22/journal/journal_windows.go",
		"staging/src/k8s.io/apiserver/pkg/server/options/serving_unix.go": "staging/src/k8s.io/apiserver/pkg/server/options/serving_windows.go",
		"staging/src/k8s.io/kubectl/pkg/util/umask.go":                    "staging/src/k8s.io/kubectl/pkg/util/umask_windows.go",
		"pkg/scheduler/backend/cache/debugger/signal.go":                  "pkg/scheduler/backend/cache/debugger/signal_windows.go",
		"staging/src/k8s.io/kubectl/pkg/util/term/resizeevents.go":        "staging/src/k8s.io/kubectl/pkg/util/term/resizeevents_windows.go",
	} {
		jsFromWindows(unix, windows)
	}
	// kubectl edit: no editor process in js. _overlay/ has a launcher that
	// runs the editor in-process (the vi of cmd/tabernetes).
	buildTag("staging/src/k8s.io/kubectl/pkg/cmd/util/editor/launcher_others.go", "(%s) && !js")

	// The plain file system helpers work in js as well.
	buildTag("pkg/util/filesystem/util_unix.go", "%s || js")

	copyTree("_overlay", ".")

	// kube-apiserver talks to the etcd shim in the same process, without
	// gRPC (factory/inprocess.go in _overlay/).
	edit("staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go",
		"var newETCD3Client = func(c storagebackend.TransportConfig) (*kubernetes.Client, error) {\n",
		"var newETCD3Client = func(c storagebackend.TransportConfig) (*kubernetes.Client, error) {\n\tif InProcessClient != nil {\n\t\treturn InProcessClient(c)\n\t}\n",
	)

	// The clients of the process call the handler of kube-apiserver, without
	// TLS and HTTP/2 (transport/inprocess.go in _overlay/), and connect to it
	// and to the kubelet of the tab without TLS for exec and port-forward
	// (streaming/pkg/inprocess).
	edit("staging/src/k8s.io/client-go/transport/cache.go",
		"\tif !canCache && cancel == nil {\n",
		"\ttransport = newInProcessTransport(config, transport)\n\n\tif !canCache && cancel == nil {\n",
	)
	addImport("staging/src/k8s.io/apiserver/pkg/server/secure_serving.go", "k8s.io/client-go/transport")
	edit("staging/src/k8s.io/apiserver/pkg/server/secure_serving.go",
		"\treturn RunServer(secureServer, s.Listener, shutdownTimeout, stopCh)\n",
		"\tif err := transport.ServeInProcess(secureServer.Addr, handler, true, stopCh); err != nil {\n\t\treturn nil, nil, err\n\t}\n\treturn RunServer(secureServer, s.Listener, shutdownTimeout, stopCh)\n",
	)

	for _, dial := range []string{"staging/src/k8s.io/apimachinery/pkg/util/proxy/dial.go", "staging/src/k8s.io/streaming/pkg/httpstream/spdy/roundtripper.go"} {
		addImport(dial, "k8s.io/streaming/pkg/inprocess")
		edit(dial, "\n\n\t\tif dialer != nil {\n",
			"\n\n\t\tif dial := inprocess.Dialer(dialAddr, tlsConfig); dial != nil {\n\t\t\treturn dial(ctx, \"tcp\", dialAddr)\n\t\t}\n\t\tif dialer != nil {\n")
	}
	const websocket = "staging/src/k8s.io/client-go/transport/websocket/roundtripper.go"
	addImport(websocket, "k8s.io/streaming/pkg/inprocess")
	edit(websocket, "\tswitch request.URL.Scheme {\n\tcase \"https\":\n",
		"\tif request.URL.Scheme == \"https\" {\n\t\tdialer.NetDialTLSContext = inprocess.Dialer(request.URL.Host, rt.TLSConfig)\n\t}\n\tswitch request.URL.Scheme {\n\tcase \"https\":\n")

	// kube-apiserver connects to pods and Services: admission webhooks, API
	// services and the proxy subresources (podnet.go). Without a dialer, the
	// HTTP client of Go sends a request with fetch() of the browser.
	const controlplane = "pkg/controlplane/apiserver/config.go"
	edit(controlplane,
		"// CreateProxyTransport creates", "// ProxyDialer connects to pods and Services.\nvar ProxyDialer utilnet.DialFunc\n\n// CreateProxyTransport creates",
		"\tvar proxyDialerFn utilnet.DialFunc\n", "\tproxyDialerFn := ProxyDialer\n",
	)

	// Each of the ~150 work queues of the controllers updates its metrics twice
	// per second, also when it is empty.
	edit("staging/src/k8s.io/client-go/util/workqueue/queue.go",
		"const defaultUnfinishedWorkUpdatePeriod = 500 * time.Millisecond",
		"const defaultUnfinishedWorkUpdatePeriod = 30 * time.Second",
	)

	// mount-utils: move the unix syscalls into mount_helper_sys_{unix,js}.go.
	edit("staging/src/k8s.io/mount-utils/mount_helper_unix.go",
		"\t\terr = syscall.Access(path, syscall.F_OK)\n\t\tif err == nil {",
		"\t\tif accessExists(path) {",
		"\t\tuname := unix.Utsname{}\n\t\terr := unix.Uname(&uname)\n\t\tif err != nil {\n\t\t\treturn\n\t\t}\n\n\t\tend := bytes.IndexByte(uname.Release[:], 0)\n\t\tv := bytes.SplitN(uname.Release[:end]",
		"\t\trelease, ok := unameRelease()\n\t\tif !ok {\n\t\t\treturn\n\t\t}\n\n\t\tv := bytes.SplitN(release",
		"\t\"golang.org/x/sys/unix\"\n", "",
	)

	// kubectl: no SIGHUP/SIGQUIT in js, and no syscall.Exec for plugins.
	edit("staging/src/k8s.io/kubectl/pkg/util/interrupt/interrupt.go",
		"syscall.SIGHUP, syscall.SIGINT, syscall.SIGTERM, syscall.SIGQUIT",
		"syscall.SIGINT, syscall.SIGTERM",
	)
	edit("staging/src/k8s.io/kubectl/pkg/cmd/plugin.go",
		"return syscall.Exec(executablePath,",
		"return syscallExec(executablePath,",
	)
	dropUnusedImport("staging/src/k8s.io/kubectl/pkg/cmd/plugin.go", "syscall")
	// kubectl translations: the first i18n.T() call, in the package init of
	// kubectl/pkg/cmd/options, zips the .po and .mo files and parses them
	// (~0.1 s in Wasm). The terminal sets no LANG, so kubectl always speaks
	// English anyway. Without a loaded locale, i18n.T returns the English text.
	edit("staging/src/k8s.io/kubectl/pkg/util/i18n/i18n.go",
		"\t\treturn LoadTranslations(\"kubectl\", nil)\n",
		"\t\treturn nil\n",
	)

	// kube-controller-manager builds all its ~40 controllers, then starts the
	// informers and all controllers at once. In Wasm they share one thread
	// without preemption: the node IPAM controller gave the tab node its pod
	// CIDR only ~2.3 s after the start, and the tab node runs no pod before
	// it has one. Build and run that controller first, the others follow as
	// before.
	edit("cmd/kube-controller-manager/app/controllermanager.go",
		"\t\t// Prepare all controllers in advance.\n",
		`		// tabernetes: the node IPAM controller first (k8s/patch.go).
		if d := controllerDescriptors[names.NodeIpamController]; d != nil {
			first, err := BuildControllers(ctx, controllerContext, map[string]*ControllerDescriptor{d.Name(): d}, unsecuredMux, healthzHandler)
			if err != nil {
				return err
			}
			controllerContext.InformerFactory.Start(ctx.Done())
			for _, c := range first {
				go c.Run(ctx)
			}
			rest := make(map[string]*ControllerDescriptor, len(controllerDescriptors))
			for name, desc := range controllerDescriptors {
				if desc != d {
					rest[name] = desc
				}
			}
			controllerDescriptors = rest
		}

		// Prepare all controllers in advance.
`,
	)

	// RSA key generation is painfully slow in single-threaded wasm: use ECDSA
	// for self-signed certificates.
	edit("staging/src/k8s.io/client-go/util/cert/cert.go",
		"rsa.GenerateKey(cryptorand.Reader, 2048)",
		"ecdsa.GenerateKey(elliptic.P256(), cryptorand.Reader)",
	)
	addImport("staging/src/k8s.io/client-go/util/cert/cert.go", "crypto/ecdsa")
	addImport("staging/src/k8s.io/client-go/util/cert/cert.go", "crypto/elliptic")

	// wasm has no preemption: give the informer a chance to catch up instead of
	// busy-looping.
	edit("pkg/registry/flowcontrol/ensurer/strategy.go",
		"\t\tklog.V(5).InfoS(fmt.Sprintf(\"Something created the %T concurrently\", bootstrap), \"type\", configurationType, \"name\", name)\n\t}",
		"\t\tklog.V(5).InfoS(fmt.Sprintf(\"Something created the %T concurrently\", bootstrap), \"type\", configurationType, \"name\", name)\n\t\ttime.Sleep(100 * time.Millisecond)\n\t}",
	)
	addImport("pkg/registry/flowcontrol/ensurer/strategy.go", "time")

	// All components run in one process: make the signal handler setup
	// idempotent.
	edit("staging/src/k8s.io/apiserver/pkg/server/signals/signal.go",
		"func SetupSignalContext() context.Context {\n\tclose(onlyOneSignalHandler) // panics when called twice\n",
		"func SetupSignalContext() context.Context {\n\tsignalOnce.Do(func() { signalCtx = setupSignalContext() })\n\treturn signalCtx\n}\n\nvar (\n\tsignalOnce sync.Once\n\tsignalCtx  context.Context\n)\n\nfunc setupSignalContext() context.Context {\n\tclose(onlyOneSignalHandler) // panics when called twice\n",
		"\t\"os/signal\"\n",
		"\t\"os/signal\"\n\t\"sync\"\n",
	)

	// js has no fsnotify. The certificate and CA file watchers retry every
	// minute and log an error each time. The periodic check before the watch
	// still reloads the files, so skip the watch quietly.
	for _, f := range []string{
		"staging/src/k8s.io/apiserver/pkg/server/dynamiccertificates/dynamic_cafile_content.go",
		"staging/src/k8s.io/apiserver/pkg/server/dynamiccertificates/dynamic_serving_content.go",
	} {
		edit(f,
			"\tw, err := fsnotify.NewWatcher()\n\tif err != nil {\n\t\treturn fmt.Errorf(\"error creating fsnotify watcher: %v\", err)\n\t}",
			"\tw, err := fsnotify.NewWatcher()\n\tif err != nil {\n\t\treturn nil // tabernetes: no fsnotify in js\n\t}",
		)
	}

	// GetOpenAPIDefinitions was one function with a map literal of 1500
	// entries: V8 compiled it on its first call at every boot (~0.12 s).
	// As tables that package init fills (so the heap snapshot holds them),
	// it is a small loop.
	for _, f := range []string{
		"pkg/generated/openapi/zz_generated.openapi.go",
		"staging/src/k8s.io/apiextensions-apiserver/pkg/generated/openapi/zz_generated.openapi.go",
		"staging/src/k8s.io/kube-aggregator/pkg/generated/openapi/zz_generated.openapi.go",
	} {
		openAPITable(f)
	}

	// registerResourceHandlers is 130 KB of Wasm that only runs at the start,
	// once per resource. V8 counts the bytes that a function runs through, so
	// it took this one for hot and optimised it, often twice (0.35 s of CPU
	// each). With a function per verb none of them gets there.
	splitVerbs("staging/src/k8s.io/apiserver/pkg/endpoints/installer.go")

	// The schemas of all types, which the controller-manager needs for the
	// type check of a ValidatingAdmissionPolicy: 7 MiB of the 64 MiB that the
	// control plane holds. Build them when there is one.
	const resolver = "staging/src/k8s.io/apiserver/pkg/cel/openapi/resolver/definitions.go"
	addImport(resolver, "sync")
	edit(resolver, "\tgvkToRef map[schema.GroupVersionKind]string\n}\n",
		"\tgvkToRef map[schema.GroupVersionKind]string\n\tbuild    func()\n}\n")
	edit(resolver, "\tgvkToRef := make(map[schema.GroupVersionKind]string)\n",
		"\td := &DefinitionsSchemaResolver{}\n\td.build = sync.OnceFunc(func() { d.gvkToRef, d.defs = readDefinitions(getDefinitions, schemes) })\n\treturn d\n}\n\n"+
			"func readDefinitions(getDefinitions common.GetOpenAPIDefinitions, schemes []*runtime.Scheme) (map[schema.GroupVersionKind]string, map[string]common.OpenAPIDefinition) {\n"+
			"\tgvkToRef := make(map[schema.GroupVersionKind]string)\n")
	edit(resolver, "\treturn &DefinitionsSchemaResolver{\n\t\tgvkToRef: gvkToRef,\n\t\tdefs:     defs,\n\t}\n", "\treturn gvkToRef, defs\n")
	edit(resolver, "\tref, ok := d.gvkToRef[gvk]\n", "\td.build()\n\tref, ok := d.gvkToRef[gvk]\n")

	// OpenAPI: kube-apiserver built its OpenAPI v2 spec and the v3 spec of
	// every group version before it served, and the aggregator marshalled
	// all v3 specs to hash them for /openapi/v3 (~1.3 s of the boot). Only
	// kubectl explain, client-side validation and the like read them. Build
	// each spec on the first request for it instead; the content is the
	// same. Since 1.38 upstream builds the v2 specs on the first request
	// (feature gate OpenAPIV2LazyBuild, on by default); the v3 specs are
	// still built at boot.
	addImport("staging/src/k8s.io/apiserver/pkg/server/routes/openapi.go", "sync")
	addImport("staging/src/k8s.io/apiserver/pkg/server/routes/openapi.go", "k8s.io/component-base/version")
	edit("staging/src/k8s.io/apiserver/pkg/server/routes/openapi.go",
		`	for gv, ws := range grouped {
		spec, err := builder3.BuildOpenAPISpecFromRoutes(restfuladapter.AdaptWebServices(ws), oa.V3Config)
		if err != nil {
			klog.Errorf("Failed to build OpenAPI v3 for group %s, %q", gv, err)
			continue
		}
		if group, version, ok := groupVersionFromPath(gv); ok {
			filterScopedGVKs(spec, group, version)
		}
		openAPIVersionedService.UpdateGroupVersion(gv, spec)
	}
`,
		`	// tabernetes: each spec is built on the first request (k8s/patch.go).
	// The specs share maps.
	var building sync.Mutex
	for gv, ws := range grouped {
		openAPIVersionedService.UpdateGroupVersionBuiltin(gv, version.Get().GitVersion, cached.Once(cached.Func(func() (*spec3.OpenAPI, string, error) {
			building.Lock()
			defer building.Unlock()
			spec, err := builder3.BuildOpenAPISpecFromRoutes(restfuladapter.AdaptWebServices(ws), oa.V3Config)
			if err != nil {
				klog.Errorf("Failed to build OpenAPI v3 for group %s, %q", gv, err)
				return nil, "", err
			}
			if group, version, ok := groupVersionFromPath(gv); ok {
				filterScopedGVKs(spec, group, version)
			}
			return spec, gv, nil
		})))
	}
`,
	)
	// /openapi/v3 names those specs by the version of the binary, not by
	// their hash, and kubectl takes them from memory (handler3/builtin.go in
	// _overlay/).
	const handler3 = "vendor/k8s.io/kube-openapi/pkg/handler3/handler.go"
	edit(handler3,
		"type openAPIV3Group struct {\n",
		"type openAPIV3Group struct {\n\tversion   string // of a built-in spec (builtin.go)\n",
		"\t\tcaches[gvName] = group.jsonCache\n",
		"\t\tif group.version != \"\" {\n\t\t\tcaches[gvName] = cached.Static(timedSpec{}, group.version)\n\t\t\tcontinue\n\t\t}\n\t\tcaches[gvName] = group.jsonCache\n",
		"\tif _, ok := o.v3Schema[group]; !ok {\n",
		"\tif g, ok := o.v3Schema[group]; !ok || g.version != \"\" {\n",
		"\t\t\tif hash := r.URL.Query().Get(\"hash\"); hash != \"\" {\n",
		"\t\t\tif hash := r.URL.Query().Get(\"hash\"); hash != \"\" && hash != o.versionOf(group) {\n",
	)
	edit("staging/src/k8s.io/client-go/openapi3/resources.go",
		"\topenAPISchemaBytes, err := fetchGVBytes(gv, gvOpenAPI)\n",
		"\tif entry := sharedEntry(gv, url); entry != nil {\n\t\treturn entry, nil\n\t}\n\topenAPISchemaBytes, err := fetchGVBytes(gv, gvOpenAPI)\n",
		"\t\tr.cache[gv] = entry\n",
		"\t\tr.cache[gv] = entry\n\t\tshareEntry(gv, entry)\n",
	)
	// The aggregator asks the local servers for their /openapi/v3 discovery
	// at once, and again every second.
	// Until someone asks the aggregator for /openapi/v3, skip them.
	const v3aggregator = "staging/src/k8s.io/kube-aggregator/pkg/controllers/openapiv3/aggregator/aggregator.go"
	edit(v3aggregator,
		`	apiService, exists := s.apiServiceInfo[apiServiceName]
	if !exists {
		return ErrAPIServiceNotFound
	}
`,
		`	apiService, exists := s.apiServiceInfo[apiServiceName]
	if !exists {
		return ErrAPIServiceNotFound
	}
	// tabernetes: not before the first request (k8s/patch.go)
	if IsLocalAPIService(apiServiceName) && !s.wanted.Load() {
		return nil
	}
`,
		"\topenAPIV2ConverterHandler *handler3.OpenAPIService\n}\n",
		`	openAPIV2ConverterHandler *handler3.OpenAPIService

	// wanted: someone asked for /openapi/v3 (tabernetes, k8s/patch.go)
	wanted atomic.Bool
}

// want reads the discovery of the local servers on the first request.
func (s *specProxier) want() {
	if s.wanted.Load() {
		return
	}
	s.rwMutex.Lock()
	defer s.rwMutex.Unlock()
	if s.wanted.Swap(true) {
		return
	}
	for name := range s.apiServiceInfo {
		if IsLocalAPIService(name) {
			if err := s.updateAPIServiceSpecLocked(name); err != nil {
				klog.Errorf("OpenAPI v3 of %s: %v", name, err)
			}
		}
	}
}
`,
		"func (s *specProxier) handleDiscovery(w http.ResponseWriter, r *http.Request) {\n",
		"func (s *specProxier) handleDiscovery(w http.ResponseWriter, r *http.Request) {\n\ts.want()\n",
		"func (s *specProxier) handleGroupVersion(w http.ResponseWriter, r *http.Request) {\n",
		"func (s *specProxier) handleGroupVersion(w http.ResponseWriter, r *http.Request) {\n\ts.want()\n",
	)
	addImport(v3aggregator, "sync/atomic")
	// MutatingAdmissionPolicy fetches the /openapi/v3 paths right at the
	// start and every 5 s, for the type converters of its patches. Start
	// that with the first patch that needs one.
	const typeConverter = "staging/src/k8s.io/apiserver/pkg/admission/plugin/policy/mutating/patch/typeconverter.go"
	edit(typeConverter,
		"\t\tlastFetchedPaths:    make(map[schema.GroupVersion]openapi.GroupVersion),\n\t}\n}\n",
		"\t\tlastFetchedPaths:    make(map[schema.GroupVersion]openapi.GroupVersion),\n\t\tused:                make(chan struct{}),\n\t}\n}\n",
		"\tlastFetchedPaths map[schema.GroupVersion]openapi.GroupVersion\n}\n",
		`	lastFetchedPaths map[schema.GroupVersion]openapi.GroupVersion

	// tabernetes: closed on the first use (k8s/patch.go)
	used     chan struct{}
	usedOnce sync.Once
}
`,
		`func (t *typeConverterManager) Run(ctx context.Context) {
	// Loop every 5s refershing the OpenAPI schema list to know which
	// schemas have been invalidated. This should use e-tags under the hood
	_ = wait.PollUntilContextCancel(ctx, 5*time.Second, true, func(_ context.Context) (done bool, err error) {
		paths, err := t.openapiClient.Paths()
`,
		`func (t *typeConverterManager) Run(ctx context.Context) {
	select {
	case <-t.used:
	case <-ctx.Done():
		return
	}
	// Loop every 5s refershing the OpenAPI schema list to know which
	// schemas have been invalidated. This should use e-tags under the hood
	_ = wait.PollUntilContextCancel(ctx, 5*time.Second, true, func(_ context.Context) (done bool, err error) {
		return t.fetchPaths()
	})
}

func (t *typeConverterManager) fetchPaths() (done bool, err error) {
	{
		paths, err := t.openapiClient.Paths()
`,
		"\t\tt.lastFetchedPaths = parsedPaths\n\t\treturn false, nil\n\t})\n}\n",
		"\t\tt.lastFetchedPaths = parsedPaths\n\t\treturn false, nil\n\t}\n}\n",
		"\tgv := gvk.GroupVersion()\n\n\texisting, entry, err := func()",
		"\tt.usedOnce.Do(func() {\n\t\t_, _ = t.fetchPaths()\n\t\tclose(t.used)\n\t})\n\n\tgv := gvk.GroupVersion()\n\n\texisting, entry, err := func()",
	)
	// The shell of the terminal. Its only other dependencies, golang.org/x/sys
	// and golang.org/x/term, are vendored by Kubernetes already.
	vendorModule("mvdan.cc/sh/v3", os.Getenv("MVDAN_SH_VERSION"),
		"expand", "fileutil", "internal", "internal/arithm", "interp", "pattern", "syntax")
	// awk and jq of the terminal, and the strftime of jq and date.
	vendorModule("github.com/benhoyt/goawk", os.Getenv("GOAWK_VERSION"),
		"internal/ast", "internal/compiler", "internal/resolver", "interp", "lexer", "parser")
	vendorModule("github.com/itchyny/gojq", os.Getenv("GOJQ_VERSION"), "")
	vendorModule("github.com/itchyny/timefmt-go", os.Getenv("TIMEFMT_VERSION"), "")

	// A background job ("k port-forward ... &") runs with the context of its
	// command line, which ends with the line. The hook lets tabernetes give each
	// job its own context (tabernetes/jobs.go).
	edit("vendor/mvdan.cc/sh/v3/interp/runner.go",
		"\t\tr.bgJobs.Go(func() {\n\t\t\tr2.Run(bgCtx, &st2)\n",
		"\t\tjobCtx, done := TabernetesJobContext(bgCtx, &st2) // tabernetes\n\t\tr.bgJobs.Go(func() {\n\t\t\tdefer done()\n\t\t\tr2.Run(jobCtx, &st2)\n",
	)
	write("vendor/mvdan.cc/sh/v3/interp/tabernetes.go", `package interp

import (
	"context"

	"mvdan.cc/sh/v3/syntax"
)

// TabernetesJobContext returns the context of a background job and the func
// called when the job ends. Added by tabernetes (k8s/patch.go).
var TabernetesJobContext = func(ctx context.Context, stmt *syntax.Stmt) (context.Context, func()) {
	return ctx, func() {}
}

// TabernetesLookPath returns the path of a command that is no file, or "".
// Added by tabernetes (k8s/patch.go).
var TabernetesLookPath = func(name string) string { return "" }
`)

	// "command -v" and "type" ask the PATH. The commands of the terminal are
	// functions, without files (tabernetes/script.go).
	edit("vendor/mvdan.cc/sh/v3/interp/handler.go",
		"func LookPathDir(cwd string, env expand.Environ, file string) (string, error) {\n",
		"func LookPathDir(cwd string, env expand.Environ, file string) (string, error) {\n\tif p := TabernetesLookPath(file); p != \"\" {\n\t\treturn p, nil\n\t}\n",
	)

	// port-forward and proxy serve until the process ends. Here the process is
	// the browser tab, so stop them with the command's context (Ctrl-C,
	// kill %1). port-forward has RunPortForwardContext, the command does not
	// use it.
	edit("staging/src/k8s.io/kubectl/pkg/cmd/portforward/portforward.go",
		"cmdutil.CheckErr(opts.RunPortForward())", "cmdutil.CheckErr(opts.RunPortForwardContext(cmd.Context()))",
	)
	// "kubectl auth can-i" ends the process when the answer is no, and so do a
	// broken kuberc file and --sort-by with a field that has no order. The
	// process is the control plane too, so they take the way of the other errors
	// (kubectl.go).
	edit("staging/src/k8s.io/kubectl/pkg/cmd/auth/cani.go", "os.Exit(1)", "cmdutil.CheckErr(cmdutil.ErrExit)")
	dropUnusedImport("staging/src/k8s.io/kubectl/pkg/cmd/auth/cani.go", "os")
	edit("staging/src/k8s.io/kubectl/pkg/cmd/cmd.go", "os.Exit(1)", "cmdutil.CheckErr(cmdutil.ErrExit)")
	edit("staging/src/k8s.io/kubectl/pkg/cmd/get/sorter.go",
		"klog.Fatalf(", "fatalf(", "klog.Exitf(", "fatalf(", "\t\"k8s.io/klog/v2\"\n\n", "")
	write("staging/src/k8s.io/kubectl/pkg/cmd/get/tabernetes.go", `package get

import (
	"fmt"

	cmdutil "k8s.io/kubectl/pkg/cmd/util"
)

// fatalf ends kubectl, not the process. Added by tabernetes (k8s/patch.go).
func fatalf(format string, args ...any) { cmdutil.CheckErr(fmt.Errorf(format, args...)) }
`)
	// kubectl diff runs the program diff, and there are no processes. The diff
	// of the terminal is a function (tabernetes/diff.go).
	edit("staging/src/k8s.io/kubectl/pkg/cmd/diff/diff.go",
		"\tdiff, cmd := d.getCommand(from, to)\n\tif err := cmd.Run(); err != nil {\n",
		"\tdiff := \"diff\"\n\tif err := RunDiff([]string{\"-u\", \"-N\", from, to}, d.Out, d.ErrOut); err != nil {\n",
	)
	write("staging/src/k8s.io/kubectl/pkg/cmd/diff/tabernetes.go", `package diff

import (
	"errors"
	"io"
)

// RunDiff runs diff with args. Added by tabernetes (k8s/patch.go).
var RunDiff = func(args []string, stdout, stderr io.Writer) error { return errors.New("no diff") }
`)
	// The status line under the terminal links every forwarded port
	// (tabernetes/forwards.go).
	edit("staging/src/k8s.io/kubectl/pkg/cmd/portforward/portforward.go",
		"\treturn fw.ForwardPorts()\n}",
		`	stopped := make(chan struct{}) // tabernetes: report the ports while they listen
	defer close(stopped)
	go func() {
		select {
		case <-opts.ReadyChannel:
		case <-stopped:
			return
		}
		ports, err := fw.GetPorts()
		if err != nil {
			return
		}
		done := OnForward(opts.Namespace, opts.PodName, ports)
		<-stopped
		done()
	}()
	return fw.ForwardPorts()
}`,
	)
	write("staging/src/k8s.io/kubectl/pkg/cmd/portforward/tabernetes.go", `package portforward

import "k8s.io/client-go/tools/portforward"

// OnForward is called when the local ports listen and returns the func called
// when they stop. Added by tabernetes (k8s/patch.go).
var OnForward = func(namespace, pod string, ports []portforward.ForwardedPort) func() {
	return func() {}
}
`)
	edit("staging/src/k8s.io/kubectl/pkg/cmd/proxy/proxy.go",
		"import (\n", "import (\n\t\"context\"\n",
		"cmdutil.CheckErr(o.RunProxy())", "cmdutil.CheckErr(o.runProxyContext(cmd.Context()))",
		"func (o ProxyOptions) RunProxy() error {\n",
		"func (o ProxyOptions) RunProxy() error { return o.runProxyContext(context.Background()) }\n\nfunc (o ProxyOptions) runProxyContext(ctx context.Context) error {\n",
		"\treturn server.ServeOnListener(l)\n",
		"\tstop := context.AfterFunc(ctx, func() { l.Close() })\n\tdefer stop()\n\tif err := server.ServeOnListener(l); ctx.Err() == nil {\n\t\treturn err\n\t}\n\treturn nil\n",
	)

	// The tabernetes main package.
	if err := os.RemoveAll("cmd/tabernetes"); err != nil {
		fail("%v", err)
	}
	copyTree("tabernetes", "cmd/tabernetes")

	patchGo()
}

// patchGo changes files of the Go distribution. They are not in the checkout,
// so the changed ones go to .tabernetes, and build.sh passes them with
// -overlay.
func patchGo() {
	out, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		fail("go env GOROOT: %v", err)
	}
	goroot := filepath.Join(strings.TrimSpace(string(out)), "src")
	dir, err := filepath.Abs(".tabernetes")
	must(err)
	must(os.MkdirAll(dir, 0o755))
	replace := map[string]string{}
	// file copies a file of the distribution, or adds one, and returns the copy.
	file := func(name, content string) string {
		dst := filepath.Join(dir, strings.ReplaceAll(name, "/", "_"))
		write(dst, content)
		replace[filepath.Join(goroot, name)] = dst
		return dst
	}

	dropMethodsByName(file("text/template/exec.go", read(filepath.Join(goroot, "text/template/exec.go"))))
	coldCode(file("runtime/lock_js.go", read(filepath.Join(goroot, "runtime/lock_js.go"))),
		file("runtime/mgcmark.go", read(filepath.Join(goroot, "runtime/mgcmark.go"))))
	coldTables(file("runtime/symtab.go", read(filepath.Join(goroot, "runtime/symtab.go"))),
		file("runtime/traceback.go", read(filepath.Join(goroot, "runtime/traceback.go"))))
	for _, name := range []string{"cold_js.go", "cold_js_wasm.s"} {
		b, err := files.ReadFile("_runtime/" + name)
		must(err)
		file("runtime/"+name, string(b))
	}

	overlay, err := json.Marshal(map[string]any{"Replace": replace})
	must(err)
	write(filepath.Join(dir, "overlay.json"), string(overlay))
}

// dropMethodsByName takes the call of a method by its name out of
// text/template. It is the only one in the binary, and while there is one, the
// linker must keep every exported method of every type (a quarter of the
// memory of the binary). No template needs it: kubectl gives its templates
// functions, and "-o go-template" gets plain maps. build.sh fails when another
// such call comes in.
func dropMethodsByName(exec string) {
	edit(exec, `	if method := ptr.MethodByName(fieldName); method.IsValid() {
		return s.evalCall(dot, method, false, node, fieldName, args, final)
	}
`, "")
}

// coldCode lets a goroutine wait for code that the page loads later
// (split.mjs, _runtime/cold_js.go). An event of the page wakes the ones that
// wait. A function that JavaScript calls returns to it once every goroutine is
// idle. When it waits for cold code itself, or for a lock of a goroutine that
// does, it must return before it is done, else the code never comes: it goes on
// as a goroutine of its own.
func coldCode(lockJS, mgcmark string) {
	edit(mgcmark, `	state.stack = gp.stack
`, `	state.stack = gp.stack
	state.conservative = gp.asyncSafePoint // see coldpark
`)
	edit(lockJS, `	returned bool
}
`, `	returned bool
	// detached: JavaScript goes on already, see beforeIdle.
	detached bool
}
`, `		return e.gp, false
	}
	return nil, false
`, `		return e.gp, false
	}
	if coldWaiting != 0 && len(events) == 1 {
		e.detached = true
		events = events[:0]
		go handleAsyncEvent()
		return nil, true
	}
	return nil, false
`, `	events = append(events, e)

`, `	events = append(events, e)
	if coldWaiting != 0 {
		coldwake()
	}

`, `		clearIdleTimeout()
	}

	// wait until all goroutines are idle
`, `		clearIdleTimeout()
	}
	if e.detached {
		goexit1()
	}

	// wait until all goroutines are idle
`)
}

// coldTables lets the runtime do without the tables of cold functions until
// the page has loaded them (split.mjs, _runtime/cold_js.go), and without
// findfunctab (snapshot.mjs).
func coldTables(symtab, traceback string) {
	edit(symtab, `	x := uintptr(pcOff) + datap.text - datap.minpc // TODO`, `	if GOARCH == "wasm" {
		funcoff := datap.ftab[pcOff].funcoff
		if funcoff == 0 {
			return funcInfo{} // see noTables
		}
		return funcInfo{(*_func)(unsafe.Pointer(&datap.pclntable[funcoff])), datap}
	}
	x := uintptr(pcOff) + datap.text - datap.minpc // TODO`, `func FuncForPC(pc uintptr) *Func {
	f := findfunc(pc)
`, `func FuncForPC(pc uintptr) *Func {
	waitTables(pc)
	f := findfunc(pc)
`)
	edit(traceback, `	// Start in the caller's frame.
	if frame.pc == 0 {
`, `	// Start in the caller's frame.
	if frame.pc == 0 || noTables(frame.pc) {
`)
}

// vendorModule adds packages of a module that Kubernetes does not use to the
// vendor directory, the way "go mod vendor" would: go.mod, go.sum,
// vendor/modules.txt and the sources without tests. The package "" is the root
// of the module.
func vendorModule(path, version string, pkgs ...string) {
	if version == "" {
		fail("vendor %s: no version set", path)
	}
	cmd := exec.Command("go", "mod", "download", "-json", path+"@"+version)
	cmd.Dir = os.TempDir()
	cmd.Env = append(os.Environ(), "GOWORK=off", "GOFLAGS=")
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		fail("vendor %s: go mod download: %v", path, err)
	}
	var mod struct{ Dir, GoMod, Sum, GoModSum string }
	if err := json.Unmarshal(out, &mod); err != nil {
		fail("vendor %s: %v", path, err)
	}
	goVersion := regexp.MustCompile(`(?m)^go (\S+)`).FindStringSubmatch(read(mod.GoMod))
	if goVersion == nil {
		fail("vendor %s: no go directive in go.mod", path)
	}

	modules := read("vendor/modules.txt")
	if strings.Contains(modules, "\n# "+path+" ") {
		fail("vendor %s: Kubernetes vendors it already, drop vendorModule", path)
	}
	entry := fmt.Sprintf("# %s %s\n## explicit; go %s\n", path, version, goVersion[1])
	for _, p := range pkgs {
		entry += pathpkg.Join(path, p) + "\n"
	}
	// modules.txt is sorted by module path.
	at := len(modules)
	for _, m := range regexp.MustCompile(`(?m)^# (\S+) `).FindAllStringSubmatchIndex(modules, -1) {
		if modules[m[2]:m[3]] > path {
			at = m[0]
			break
		}
	}
	write("vendor/modules.txt", modules[:at]+entry+modules[at:])
	gomod := read("go.mod")
	if !strings.Contains(gomod, "\nrequire (\n") {
		fail("go.mod: patch target not found: require block")
	}
	write("go.mod", strings.Replace(gomod, "\nrequire (\n", "\nrequire (\n\t"+path+" "+version+"\n", 1))
	write("go.sum", read("go.sum")+fmt.Sprintf("%s %s %s\n%s %s/go.mod %s\n", path, version, mod.Sum, path, version, mod.GoModSum))

	dst := filepath.Join("vendor", path)
	for _, p := range pkgs {
		entries, err := os.ReadDir(filepath.Join(mod.Dir, p))
		if err != nil {
			fail("vendor %s: %v", path, err)
		}
		must(os.MkdirAll(filepath.Join(dst, p), 0o755))
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
				continue
			}
			b, err := os.ReadFile(filepath.Join(mod.Dir, p, e.Name()))
			must(err)
			// "go mod vendor" drops files with an ignore build tag as well.
			if bytes.Contains(b, []byte("//go:build ignore")) {
				continue
			}
			must(os.WriteFile(filepath.Join(dst, p, e.Name()), b, 0o644))
		}
	}
	licenses, err := filepath.Glob(filepath.Join(mod.Dir, "LICENSE*"))
	must(err)
	if len(licenses) != 1 {
		fail("vendor %s: %d license files", path, len(licenses))
	}
	must(os.WriteFile(filepath.Join(dst, "LICENSE"), []byte(read(licenses[0])), 0o644))
}

// openAPITable turns the map literal of a generated GetOpenAPIDefinitions
// into a table of names and functions and a loop over them.
func openAPITable(path string) {
	const head = "func GetOpenAPIDefinitions(ref common.ReferenceCallback) map[string]common.OpenAPIDefinition {\n\treturn map[string]common.OpenAPIDefinition{\n"
	const tail = "\n\t}\n}\n"
	s := read(path)
	i := strings.Index(s, head)
	if i < 0 {
		fail("%s: GetOpenAPIDefinitions not found", path)
	}
	body := s[i+len(head):]
	j := strings.Index(body, tail)
	if j < 0 {
		fail("%s: end of GetOpenAPIDefinitions not found", path)
	}
	var names, funcs strings.Builder
	n := 0
	for _, line := range strings.Split(body[:j], "\n") {
		k := strings.LastIndex(line, ": ")
		if k < 0 {
			fail("%s: unexpected line %q", path, line)
		}
		key, fn := strings.TrimSpace(line[:k]), strings.TrimSpace(line[k+2:])
		if !strings.HasSuffix(fn, "(ref),") || strings.ContainsAny(strings.TrimSuffix(fn, "(ref),"), " ()") {
			fail("%s: unexpected line %q", path, line)
		}
		names.WriteString("\t" + key + ",\n")
		funcs.WriteString("\t" + strings.TrimSuffix(fn, "(ref),") + ",\n")
		n++
	}
	if n < 10 {
		fail("%s: only %d definitions", path, n)
	}
	repl := "// tabernetes: tables instead of one large map literal, see patch.go.\n" +
		"var openAPINames = [...]string{\n" + names.String() + "}\n\n" +
		"var openAPIFuncs = [...]func(common.ReferenceCallback) common.OpenAPIDefinition{\n" + funcs.String() + "}\n\n" +
		"func GetOpenAPIDefinitions(ref common.ReferenceCallback) map[string]common.OpenAPIDefinition {\n" +
		"\tm := make(map[string]common.OpenAPIDefinition, len(openAPIFuncs))\n" +
		"\tfor i, f := range openAPIFuncs {\n\t\tm[openAPINames[i]] = f(ref)\n\t}\n\treturn m\n}\n"
	write(path, s[:i]+repl+body[j+len(tail):])
}

// splitVerbs makes a function of each case of the switch in
// registerResourceHandlers that adds the routes of a verb.
func splitVerbs(path string) {
	const head = "\t\tswitch action.Verb {\n\t\tcase request.MethodGet: "
	const tail = "\t\tdefault:\n\t\t\treturn nil, nil, fmt.Errorf(\"unrecognized action verb"
	s := read(path)
	i, j := strings.Index(s, head), strings.Index(s, tail)
	if i < 0 || j < i {
		fail("%s: switch action.Verb not found", path)
	}
	const end = "\t\t\treturn nil\n\t\t\t}(); err != nil {\n\t\t\t\treturn nil, nil, err\n\t\t\t}\n"
	body := strings.ReplaceAll(s[i:j], "return nil, nil, err\n", "return err\n")
	verb := regexp.MustCompile(`(?m)^\t\tcase request\.Method.*\n`)
	if n := len(verb.FindAllString(body, -1)); n < 8 || strings.Contains(body, "return nil,") {
		fail("%s: the switch of the verbs has changed (%d cases)", path, n)
	}
	body = verb.ReplaceAllString(body, end+"${0}\t\t\tif err := func() error {\n")
	body = strings.Replace(body, end, "", 1) // the first case has none before it
	write(path, s[:i]+body+end+s[j:])
}

func must(err error) {
	if err != nil {
		fail("%v", err)
	}
}

func fail(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	fmt.Fprintln(os.Stderr, "patch: "+msg)
	if os.Getenv("GITHUB_ACTIONS") == "true" {
		// An annotation puts the failing patch at the top of the run and the PR.
		fmt.Printf("::error file=tabernetes/k8s/patch.go,title=Kubernetes patch failed::%s\n", msg)
	}
	os.Exit(1)
}

func read(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		fail("%v", err)
	}
	return string(b)
}

func write(path, s string) {
	if err := os.WriteFile(path, []byte(s), 0o644); err != nil {
		fail("%v", err)
	}
}

// edit replaces each old with its new in path. pairs is old, new, old, new, ...
func edit(path string, pairs ...string) {
	s := read(path)
	for i := 0; i < len(pairs); i += 2 {
		if !strings.Contains(s, pairs[i]) {
			fail("%s: patch target not found: %q", path, pairs[i])
		}
		s = strings.ReplaceAll(s, pairs[i], pairs[i+1])
	}
	write(path, s)
}

var (
	goBuild   = regexp.MustCompile(`(?m)^//go:build (.+)$`)
	plusBuild = regexp.MustCompile(`(?m)^// \+build .*\n`)
)

// buildTag rewrites the //go:build line of path with format, where %s is the
// old expression. Legacy // +build lines are dropped.
func buildTag(path, format string) {
	s := read(path)
	m := goBuild.FindStringSubmatchIndex(s)
	if m == nil {
		fail("%s: patch target not found: //go:build line", path)
	}
	expr := s[m[2]:m[3]]
	if strings.Contains(expr, "js") {
		fail("%s: already patched: %s", path, expr)
	}
	s = s[:m[2]] + fmt.Sprintf(format, expr) + s[m[3]:]
	write(path, plusBuild.ReplaceAllString(s, ""))
}

// jsFromWindows excludes unix from js and copies windows to a _js.go file
// with a js build tag.
func jsFromWindows(unix, windows string) {
	if !strings.Contains(read(unix), "&& !js") {
		buildTag(unix, "(%s) && !js")
	}
	s := plusBuild.ReplaceAllString(goBuild.ReplaceAllString(read(windows), ""), "")
	write(strings.TrimSuffix(windows, "_windows.go")+"_js.go", "//go:build js\n\n"+strings.TrimLeft(s, "\n"))
}

func dropUnusedImport(path, pkg string) {
	if regexp.MustCompile(`\b` + pkg + `\.[A-Z]`).MatchString(read(path)) {
		fail("%s: %s is still used", path, pkg)
	}
	edit(path, "\t\""+pkg+"\"\n", "")
}

func addImport(path, pkg string) {
	if !strings.Contains(read(path), "\t\""+pkg+"\"\n") {
		edit(path, "import (\n", "import (\n\t\""+pkg+"\"\n")
	}
}

// copyTree copies the embedded directory src into dst.
func copyTree(src, dst string) {
	err := fs.WalkDir(files, src, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := files.ReadFile(path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, strings.TrimPrefix(path, src+"/"))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		return os.WriteFile(target, b, 0o644)
	})
	if err != nil {
		fail("%v", err)
	}
}
