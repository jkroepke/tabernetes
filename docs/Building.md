# Building

The tasks live in `mise.toml`. mise installs Go and Node.js. The kernel and
the CPU of the pods need Docker.

```bash
mise run build       # everything into dist/
mise run test        # etcd shim tests, shell tests, go vet of the agent
mise run wasmkernel  # the kernel, the CPU and init of the pods (Docker)
mise run test-wasmkernel  # their tests in Node.js, also with the kernel of a node on several CPUs
mise run test-indexer     # the index service for registry mirrors (indexer/)
mise run lint        # ESLint, Oxlint for forgotten awaits, and tsc for the types of the npm package
mise run dist        # dist/ packed into .build/tabernetes.tar.gz, the asset of a release
mise run npm         # the npm package with dist/ as its assets, .build/jkroepke-tabernetes-<version>.tgz
mise run node-image  # ghcr.io/jkroepke/tabernetes:latest for the local platform
```

The first build clones Kubernetes into `.build/kubernetes` and takes a few
minutes; later builds only redo what changed.

```mermaid
flowchart LR
  k8s["Kubernetes checkout"] --> patch["k8s/patch.go"]
  sh["mvdan.cc/sh"] --> patch
  patch --> go["go build GOOS=js GOARCH=wasm"]
  go --> snap["k8s/snapshot.mjs:<br/>heap snapshot + seed"]
  snap --> split["k8s/split.mjs:<br/>rarely used code in modules of its own"]
  split --> zst["tabernetes.wasm.zst"]
  web["web/ (esbuild)"] --> js["tabernetes.js, workers"]
  linux["jkroepke/linux:<br/>release of the kernel"] --> wkd
  cpu["wasmkernel/cpu (Rust),<br/>wasmkernel/init (C),<br/>wasmkernel/smp.mjs"] --> wkd["wasmkernel/Dockerfile"]
  wkd --> wk["vm/: vmlinux.wasm,<br/>a64-cpu.wasm, init,<br/>node/vmlinux.wasm"]
  zst --> dist[("dist/")]
  js --> dist
  wk --> dist
```

## Patches

`k8s/patch.go` patches a Kubernetes checkout. It is plain Go, so it works the
same on macOS and Linux:

- Build-tag stubs for unix-only syscalls (journal, flock, termios, mount
  helpers, SO_LINGER, `syscall.Exec` for kubectl plugins, signals).
- ECDSA instead of RSA for self-signed certificates. RSA key generation takes
  ages in single-threaded Wasm.
- A sleep in the APF bootstrap ensurer. It busy-loops until the informer
  catches up, and Wasm has no preemption, so the informer never gets the CPU.
- An idempotent `SetupSignalContext`, because all components share one
  process.
- mvdan.cc/sh is vendored into the checkout at `MVDAN_SH_VERSION` from
  `mise.toml`. Kubernetes already vendors its only dependencies. A hook in its
  interpreter finds the tools of the terminal as commands, and Ctrl-C ends a
  `<(command)`, too. GoAWK, gojq and its timefmt-go get there the same way
  (`GOAWK_VERSION`, `GOJQ_VERSION`, `TIMEFMT_VERSION`).
- Helm (`HELM_VERSION`) and the modules that it needs are vendored too, in the
  versions of Kubernetes where both have one. A run of `helm` is a call in the
  process of the control plane, so its streams, its environment, its signals
  and its exit go through a package of ours instead of `os`
  (`internal/stdio` in `k8s/_overlay`).
- A goroutine that calls a function of a module that is not loaded yet waits
  for it (`k8s/_runtime`, see
  [Loading the binary](Loading%20the%20Binary#code-that-comes-later)).
- `kubectl diff` calls the `diff` of the terminal, because there are no
  processes.
- `kubectl port-forward` and `kubectl proxy` stop with their command context.
  Otherwise their listeners would stay until the tab closes.
- The clients in the page call the handler of kube-apiserver directly. TLS and
  HTTP/2 inside one process only cost CPU. The first request of each client
  still goes over TLS, so a wrong CA in a kubeconfig fails as usual. `exec` and
  `port-forward` get a connection without TLS.

Every content patch fails when its target is gone. A Kubernetes update shows
exactly what needs attention.

## Update Kubernetes

1. Bump `KUBERNETES_VERSION` in `mise.toml`.
2. Run `mise run build`. When `patch.go` stops with "patch target not found",
   adapt that patch.
3. Run `mise run train` after a new minor version, and commit `k8s/hot.txt`. It
   lists the functions that [the page loads first](Loading%20the%20Binary#code-that-comes-later).
   With an old list everything works, but some commands take longer at their
   first use.
4. Run `mise run test` (etcd shim tests), then boot the page and run `join`.
5. Run the [conformance tests](#conformance-tests).

CI builds the node image with the same version. A release pushes it as
`<version>` and `latest`. The printed `docker run` uses `--pull always`, so a
join always runs the image of its page.

## Checks before a release

CI tests every pull request in a few minutes. What takes longer, or needs a real
browser and a registry, is the workflow
[Release checks](https://github.com/jkroepke/tabernetes/actions/workflows/release-checks.yaml).
It starts only by hand ("Run workflow") or through the API:

```bash
gh workflow run release-checks.yaml --ref main -f conformance=false
```

It takes the bundle that CI built for the commit, so CI has to finish first. In
Chromium and Firefox it checks pods, real nodes in the tab, the network between
all nodes, browsers that join and the npm API. In Chromium only, it also checks
the Kubernetes API of the page, images that start in parts, the update of a saved
cluster from the last release and the [conformance tests](#conformance-tests).

`wasmkernel/test/browser/ci.sh` runs one of these checks on your computer. Not
covered are Safari, real phones and the page of the blog with its mirrors.

## Smaller files in a release

The Wasm files of the pods go through `wasm-opt` in a release, and lose the names
of their functions. That takes 1-2 minutes, so other builds skip it. On your
computer:

```bash
OPTIMIZE=1 mise run build
```

CI does it for the run that creates a release (the input `release`, or a push to
`main` while `RELEASES_ENABLED` is `true`) and for the run of the tag. To check
exactly these files before a release, start CI on `main` with the input
`optimize`, then the release checks: they take the newest bundle of the commit.

```bash
gh workflow run ci.yaml --ref main -f optimize=true
```

## Conformance tests

Kubernetes has a list of tests that a cluster has to pass to call itself
conformant. `wasmkernel/test/browser/conformance.cjs` runs them against the
page: a browser with four tabs, so four nodes, and `e2e.test` of the Kubernetes
release, which comes in through `join --kubectl`. The first lines of the script
say what it needs.

462 of the 467 tests of Kubernetes 1.38 pass. The others need something that a
tab does not have:

- `HostPort validates that there is no conflict ...`: a pod with `hostNetwork`
  asks for the `hostPort` of another pod on `127.0.0.1`. Each pod is a VM with
  a loopback of its own.
- `Job should allow to use a pod failure policy to ignore failure matching on
  DisruptionTarget condition`: several pods share a `hostPath` directory while
  they run.
- Three tests of `Pod InPlace Resize Container` look for a mount of the type
  `cgroup2`. The resize works, but `/sys/fs/cgroup` is a directory with the
  limits here, because the kernel of a pod has no cgroups.

A test that fails now and then is `EmptyDir wrapper volumes should not cause race
condition ...`. It starts three times five pods, each time on a node that it picks
at random, and a tab takes 8 pods. Run it again with a part of its name as the
second argument of the script.
