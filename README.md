# Tabernetes

A real Kubernetes control plane in a browser tab. kube-apiserver,
kube-controller-manager, kube-scheduler and kubectl are compiled with
`GOOS=js GOARCH=wasm` into a single binary. The page at
[jkroepke.de/tabernetes](https://jkroepke.de/tabernetes/) boots it in a terminal.
A real node can join with Docker. The node talks to the browser over WebRTC.

Tabernetes started as a part of [my blog](https://github.com/jkroepke/blog)
(the history up to `jkroepke/blog#154` comes from there). This repository
builds it and publishes every version as a GitHub release; the blog downloads
a pinned release when it builds.

New to it? Type `tour` in the terminal: it walks through the cluster step by
step (nodes, a Deployment from Docker Hub, a Service with cluster DNS,
`kubectl exec` and `logs`, self-healing). Each step puts a plain `kubectl`
command on the prompt, and Enter runs it. At the end it offers to join a
real node with Docker.

## How it works

```text
browser tab (single wasm binary)                     docker run tabernetes
+---------------------------------------------+      +---------------------------+
| kubectl  --->  kube-apiserver :6443         |      | kubelet, kube-proxy, pods |
|                   |                         |      |        |                  |
| controller-manager, scheduler               |      |   127.0.0.1:6443          |
|                   |                         |      |   10.0.0.1:6443           |
|          etcd shim :2379 (in memory)       |      |        |                  |
|                                             |      |   tabernetes agent        |
| <ip>:10250 ---------- WebRTC data channels -------------> kubelet :10250    |
| 127.0.0.1:6443 <----- (one per TCP stream) <------------- 127.0.0.1:6443    |
+---------------------------------------------+      +---------------------------+
```

- Go's `js/wasm` port has an in-process fake network. `net.Listen` and
  `net.Dial` work between goroutines of the same binary. All components
  talk to each other over it, without any change to their code.
- etcd is replaced by `k8s/tabernetes/etcdshim`. It is a small in-memory
  implementation of the etcd v3 gRPC API (KV, Txn, Watch, Lease). It
  implements only what kube-apiserver uses.
- The browser has no file system. `web/src/fs.js` is an in-memory file
  system with the Node.js callback API that Go's `syscall/js` expects.
- The cluster survives a reload (`k8s/tabernetes/state.go`,
  `web/src/state.js`). Once the boot is complete, and then every second in
  which something other than a heartbeat lease changed, the control plane
  saves a snapshot of the shim (the newest revision of every key and the
  leases, `etcdshim/snapshot.go`) together with the PKI, the tokens and the
  kubeconfigs to IndexedDB. The next boot starts from it: the store is
  compacted at the saved revision, so the informers list again, and every
  lease gets its full TTL. The nodes of the last visit are gone with their
  tabs, so the control plane deletes them with their pods before the
  controllers start; Deployments and DaemonSets start their pods again on the
  new nodes. The addons are applied again only when the build brings other
  ones. A snapshot of another Kubernetes minor version or a broken one is
  ignored, and a snapshot that does not boot is deleted. The files below
  `/root` of the terminal (not `~/.kube`) go to IndexedDB, too, one record per
  file, a moment after each change. `forget` deletes the cluster, the files,
  the images and the models of `llm`. The layers of a pod that still runs
  stay until the pod is gone, the next visit deletes them. `poweroff` (or
  `shutdown`) stops the control plane for every tab and deletes what `forget`
  deletes; `reboot` does the same, then the tab boots a new cluster, like on
  the first visit, and the other tabs join it on Enter.
- The terminal runs a real POSIX shell: [mvdan.cc/sh](https://github.com/mvdan/sh),
  a shell interpreter in Go, compiled into the same binary. Pipes, variables,
  loops, `$(...)`, redirects and here-documents work. There are no processes,
  so every command is a function: kubectl runs in-process, a few coreutils
  (`grep`, `head`, `wc`, `xargs`, ...) live in `k8s/tabernetes/coreutils.go`, and
  `join`, `logs` and `clear` are JavaScript. Files land in the in-memory file
  system, so `kubectl get cm x -o yaml > cm.yaml` works.
  Tab completes commands and files, and kubectl through its own `__complete`
  command, so resource types and names come from the cluster.
  `wget` downloads through the `fetch()` of the browser, so it only works for
  servers that allow CORS, for example `raw.githubusercontent.com`.
  `localhost` and `127.0.0.1` stay in the in-process network of the Wasm, so
  `k port-forward deploy/web 8080:80 &` and `wget -qO- localhost:8080` work.
  The terminal is not in the pod network, but `wget 10.244.0.2` still
  reaches a pod: a pod IP or a ClusterIP goes through the port-forward of the
  apiserver to the pod, or to a ready endpoint of the Service
  (`k8s/tabernetes/podnet.go`).
- `history` lists the command lines of the tab, and Ctrl-R searches them
  backwards like Bash. The history ends with the tab.
- `cmd &` runs in the background, `jobs` lists the jobs, `kill %1` stops one.
  Ctrl-C stops the foreground command, `kubectl port-forward` and
  `kubectl proxy` included. On Windows and Linux, Ctrl-C copies instead while
  text is selected, and Ctrl-V pastes.
- `proxy 8080` opens `localhost:8080` of the Wasm in a new browser tab. A
  service worker under `/tabernetes-proxy/` (`web/proxy-sw.js`) hands
  every request of that tab to the terminal tab, which sends it to the
  in-process network. The tab works as long as the terminal tab is open.
  With the control plane in a SharedWorker, all terminal tabs share one
  `localhost` (the one of the worker); without it, every tab has its own.
  The service worker remembers which tab answers for a port, and it
  unregisters when the last terminal tab that used it is gone. While
  `kubectl port-forward` runs, the status line under the terminal links each
  of its local ports the same way (`k8s/tabernetes/forwards.go`).
- `vnc <port>` shows a VNC server on `localhost` of the Wasm (a
  `kubectl port-forward`) on top of the terminal. [noVNC](https://github.com/novnc/noVNC)
  speaks RFB, and `tabernetes.dial` (`k8s/tabernetes/dial.go`) gives it a TCP
  connection into the in-process network. `doom` uses it: it starts
  [KubeDoom](https://github.com/storax/kubedoom) on the node with a Deployment
  of five pause pods (`k8s/tabernetes/doom/kubedoom.yaml`), and every pod of
  the default namespace is a monster. Shoot one, and KubeDoom deletes the pod.
- Every tab is a node. The control plane runs in a SharedWorker
  (`web/src/cluster.js`, `k8s/tabernetes/tabs.go`) that all tabs of the page
  share, and it lives as long as one of them is open: open a second tab, and
  it joins as `tab-2`; close the first one, and the cluster keeps running. The
  first tab downloads and unpacks the binary and hands it to the worker chunk
  by chunk (Safari cannot transfer a stream; a shared worker cannot start the
  workers that unpack it), and the worker compiles it. When the control plane
  fails or exits, the worker ends, so a reload boots a new one even while
  other tabs are open. `logs` reads the log of the worker, and its last lines
  once it has ended. The tabs run no Go: the shell, kubectl and the kubelet of
  every tab run in the worker too, in a session of the tab
  (`k8s/tabernetes/session.go`, `web/src/bridge.js`). A tab only shows the
  terminal and does the line editing; the command lines, the keys of `vi`
  and the output go over one MessagePort per tab, and so do the built-ins
  of the terminal (`join`, `proxy`, `vnc`, ...), which the shell calls in the
  tab. So a tab that finds the worker running is at the prompt at once, and
  it does not hold a Go heap of its own. The files of `/root` are the same in
  all tabs; the working directory, the jobs and the history are per tab. A
  shared worker cannot start workers, so the VMs and the language models of
  the pods of a tab run in workers of that tab: the worker asks the tab to
  start one and talks to it through the tab. Only one `kubectl exec -t`,
  `attach -t` or `edit` runs at a time; another tab waits for it (the
  terminal hooks of kubectl are process wide). A tab holds a Web Lock while
  it is open; the worker waits for that lock, so it learns when a tab closes,
  ends its session (with its jobs, a `kubectl port-forward &` too) and deletes
  its node. The worker renews the node leases (timers of a hidden tab may
  fire only once a minute, those of the worker do not slow down). WebRTC does
  not exist in workers, so the tabs hold the
  connections to a node from `join`: every tab connects to every such node,
  and the data channels go on to the worker over MessagePorts. Only the first
  connection needs copy and paste. Every further tab sends its offer through
  the worker and a tab that is already connected (a data channel `signal`),
  and the node agent answers on a new peer connection on the same UDP port.
  The node lives as long as one of these tabs is open; once none is left, the
  worker deletes the node, and the agent exits 30 seconds later. Without
  SharedWorker or Web Locks, the tab runs the control plane and its session
  itself.
- `llm [model]` deploys a language model to the GPU of a tab: it applies the
  Deployment `llm` and returns, as `kubectl create deployment` would. The
  scheduler prefers the tab that ran `llm`; when that tab closes, the pod
  moves to another tab with WebGPU. The tab node (`k8s/tabernetes/tabnode.go`)
  is not the upstream kubelet. It is a small one in the Wasm, like a
  [Virtual Kubelet](https://virtual-kubelet.io/): for the control plane it is
  a node, but there is no container runtime behind it. It registers the node `tab-1` (lease,
  status, taint `tabernetes.dev/tab` with `PreferNoSchedule`, so a node from
  `join` comes first, `kubernetes.io/os=browser`, so the DaemonSets stay away,
  and the extended resource `tabernetes.dev/webgpu`), runs the pods bound to it and serves
  logs, exec and port-forward on `10.0.1.1:10250` with the streaming code of
  the upstream kubelet (`k8s.io/cri-streaming`). An image
  `huggingface.co/mlc-ai/<model>` is a [WebLLM](https://webllm.mlc.ai) model
  ID (`k8s/tabernetes/webllm.go`): a worker (`web/src/gpuworker.js`) loads the
  weights from that repository on Hugging Face, which
  allows CORS, and keeps them in the Cache Storage. The download of the
  weights is the image pull, with the events of the kubelet (`Pulling`,
  `Pulled` with the size, or `already present on machine` from the cache, then
  `Created` and `Started`); a failed download is `ErrImagePull` and
  `ImagePullBackOff`. The pod serves the OpenAI chat API on port 8000, and
  `kubectl exec deploy/llm -- chat [question]` answers on the terminal. `llm` needs WebGPU (Chrome or Edge); without
  `shader-f16` it takes the `q4f32` variant of the default model, Qwen2.5
  1.5B.
- Every other image runs as a container on the tab node, in
  [v86](https://github.com/copy/v86), an x86 emulator that compiles x86 code
  to WebAssembly (`k8s/tabernetes/v86.go`). Each pod gets a worker
  (`web/src/vm.js`, `web/src/vmworker.js`) that pulls the `linux/386` variant
  of the image and verifies the blobs. Docker
  Hub sends no CORS headers, so the page pulls through a pull-through mirror
  of Docker Hub that does (`data-registry` in the shortcode; a `registry:3`
  with `REGISTRY_PROXY_REMOTEURL` and a CORS middleware in front). Like the
  kubelet, the worker follows `imagePullPolicy`: with `IfNotPresent` (the
  default for a tag other than `latest`) and `Never`, an image that is
  complete in the browser starts without a request to the mirror, and
  `Never` without the image is `ErrImageNeverPull`. The image
  store is the origin private file system (OPFS) of the browser
  (`web/src/layers.js`): each layer is unpacked once, as the uncompressed tar
  plus an index with the path, metadata and offset of every entry. All pods
  and tabs share it, and it survives a reload (without OPFS the layers stay in
  the memory of the worker). Its garbage collection works like the one of the
  kubelet: above 85 % of 4 GiB (or of half the quota of the origin), the
  least recently used layers go until 80 % are left. Layers of a running pod
  in any tab (a shared Web Lock per layer) and layers used in the last two
  minutes stay. The worker merges the indices of the layers with
  their whiteouts into the file system JSON of v86 (`web/src/rootfs.js`), with
  the container as `/.tabernetes/config.json` on top.
  v86 serves it over virtio 9p and reads a file from the tar only when the
  guest reads it; what the container writes stays in the memory of the
  worker. init mounts it as root, so the image is not in the RAM of the VM (256 MiB, or the memory limit of the pod,
  at most 2 GiB: more is not possible in v86).
  The kernel is an upstream stable Linux (7.4) for i386, `tinyconfig` plus
  `vm/kernel.config` (serial console, virtio-net, virtio-9p, highmem, so that
  it uses more than 896 MiB), built with clang
  in `vm/Dockerfile` (`mise run vm`, needs Docker). There is no BIOS: like
  Firecracker, the worker puts the unpacked kernel (`vmlinux`), the
  initramfs and the boot parameters into the memory of the VM and starts the
  kernel in protected mode (`web/src/kernelboot.js`). The VM is the sandbox
  of the pod. PID 1 (`vm/init/init.c`, a static C program with musl) does
  what containerd and runc do: it mounts `/proc`, `/sys` and `/dev`, sets the
  hostname, and starts and stops the containers when the kubelet asks
  (`start <n>`, `kill <n> <signal>`). Each container gets the environment,
  working directory and user of its image and the pod. A pod with one
  container has its image as `/`; with more (init containers, sidecars,
  `kubectl debug`), each image is a root of its own under
  `/.tabernetes/c/<n>`, and init starts the processes there with `chroot`.
  The volumes (ConfigMap, Secret, downward API, projected with the token of
  the service account, emptyDir, PersistentVolumeClaim) are files in
  `/.tabernetes/v/<name>`, laid out like the kubelet writes them, and init
  binds them into the containers.
  A PersistentVolumeClaim of the default StorageClass `standard` gets a
  volume in the storage of the browser (OPFS, `k8s/tabernetes/provision.go`,
  `web/src/volumes.js`). Like the local-path provisioner of kind, the
  volume is made when the first pod of the claim has a node
  (`WaitForFirstConsumer`), as a PersistentVolume of the type `local` with
  the node affinity `kubernetes.io/os=browser`, and the PV controller binds
  it. All tabs of the browser share the storage, so the data survives a
  pod that is deleted, a closed tab and a reload: a StatefulSet finds its
  files again on a new tab node. The worker of the pod loads the files at
  the start, and every 3 seconds and when the pod stops, init writes the
  page cache back (`sync`) and the worker saves what changed. So a tab that
  closes loses up to the last 3 seconds of writes. One pod at a time uses a
  volume (a second one waits with `Multi-Attach error`), the size is not
  enforced, and the nodes from `join` cannot use these volumes. Deleting
  the claim deletes the volume and its data (reclaim policy `Delete`).
  The first serial port is the log of the first container; the second one
  tells the kubelet `started <n>`, `exit <n> <code>`, the log lines of the
  other containers, or why a container did not start (`StartError`, exit
  code 128). The exit code goes through the restart policy (`Completed`,
  `Error`, `CrashLoopBackOff`). The kubelet side (`k8s/tabernetes/v86.go`)
  runs the init containers in order, then the containers, and the probes
  (`k8s/tabernetes/probes.go`: startup, liveness, readiness with exec,
  httpGet, tcpSocket and gRPC).
  `kubectl port-forward` reaches the pod through the virtio network card of
  the VM. So does the kubelet for `kubectl exec` and `attach`: init listens
  on port 60250 and starts the command in the container, with a pty for
  `-t` (`vm/init/init.c`, `k8s/tabernetes/v86exec.go`). With `stdin` and
  `tty` in the pod (`kubectl run -it`), the entrypoint gets a pty, too, and
  `kubectl attach` connects to it.
  Pods reach each other, Services and the cluster DNS like in a cluster
  with kube-proxy and CoreDNS (`k8s/tabernetes/clusternet.go`). The network
  adapter of v86 ends TCP in JavaScript, so there is no network between the
  VMs: the worker of the pod hands each connection to a pod IP or a
  ClusterIP to Go, which picks a ready endpoint of the Service at random and
  opens a connection into that VM, in any tab (or through the port-forward
  of the apiserver for a pod on a joined node). The pod on the other side
  sees the IP of the client pod. Go also answers the DNS queries of the
  pods: Services (`web`, `web.default.svc.cluster.local`), the pods behind
  a headless Service and StatefulSet replicas (`db-0.db`), SRV records of
  named ports, ExternalName, `1-2-3-4.default.pod.cluster.local` and reverse
  lookups. `/etc/resolv.conf` and `/etc/hosts` are what the kubelet writes
  (`dnsPolicy`, `dnsConfig`, `hostname`, `subdomain`, `hostAliases`). Only
  TCP and DNS: UDP between pods, NodePorts and `sessionAffinity` are not
  there. Other names resolve to an address that goes out through `fetch()`,
  HTTP on port 80 only.
  NetworkPolicies work for the tab pods, as with a network plugin that
  enforces them (`k8s/tabernetes/netpol.go`): Go checks the egress policies
  of the client pod and the ingress policies of the server pod before it
  opens a connection (pod selectors, namespace selectors, ipBlock, ports,
  named ports and port ranges). A connection that no rule allows gets no
  answer, so the client sees a timeout, as with Calico or Cilium. DNS is UDP
  53 to the pods of `kube-system/kube-dns`, so a default-deny egress policy
  needs a rule for it, as in any cluster. A name outside the cluster stands
  for the internet, because the page does not know its address: only an
  ipBlock of `0.0.0.0/0` (with or without `except`) allows it. Traffic from
  the node (probes, `exec`, `port-forward`, `wget` in the terminal) is not
  checked, and the pods of a node from `join` are not either (flannel has
  no policies).
  The VM boots while the image is pulled. init starts in an initramfs and
  waits there for the pod; the first VM of each memory size saves its state
  at that point (`web/src/vmstate.js`, OPFS), and later pods restore it
  instead of booting the kernel. init then sets the clock, seeds the random
  number generator, mounts the 9p root and sets up eth0
  (stage 0 in `vm/init/init.c`). With the image present, the container of
  nginx:alpine starts about 0.5 s after the kubelet asks for it.
- The terminal has no tty device, but kubectl gets one: the js variant of
  `github.com/moby/term` (`k8s/_overlay/`) reports the terminal of the page
  as a tty, so `kubectl exec -it`, `attach -it` and `run -it --rm` go to raw
  mode and send every key to the container (`k8s/tabernetes/ttyexec.go`). A
  workload without a tty of its own (llm) gets the line editing of a tty in
  canonical mode from the kubelet. `kubectl exec -i` without `-t` edits the
  lines on the terminal and sends Ctrl-C as `\x03` (`k8s/tabernetes/exec.go`).
- `free` shows the WebAssembly memory (wasm32 ends at 4 GiB, and the linear
  memory never shrinks), the Go heap and the number of goroutines.
- `vi` (`k8s/tabernetes/vi.go`) is a small vi for manifests. It runs in raw mode:
  while it runs, the terminal sends every key to it. `kubectl edit` opens it
  in-process, because js/Wasm cannot start an editor process.
- `join` creates a bootstrap token and a WebRTC offer. Signaling is copy and
  paste: the offer goes into the `docker run` command, and `join` then asks
  for the answer of the node (`accept <answer>` works later, too). A status
  line under the terminal shows every node and the state of its WebRTC
  connection. STUN is used for NAT traversal. The node agent
  also advertises `127.0.0.1` for the `-p 127.0.0.1:<port>:<port>/udp`
  mapping. That way it works on Docker Desktop, where the browser cannot
  reach container IPs.
- A node of `join` leaves the cluster with its pods when its agent stops
  (Ctrl-C, `docker stop`): before it ends, it opens a data channel `bye`
  to every tab, and the tab drops the node. Without it, the node stayed
  `NotReady` until the last tab closed. A node of `join --keep` sends no
  goodbye, because a `docker stop` or a reboot of the host is no reason to
  leave.
- `join --keep` pairs the node instead (`k8s/tabernetes/paired.go`,
  `web/src/relay.js`, `node/agent/relay.go`). The node stays in the cluster
  when its tabs close and when the page reloads, and nothing is pasted back.
  Signaling goes through a relay that both sides reach with outgoing HTTPS:
  an [ntfy](https://ntfy.sh) server, `https://ntfy.sh` by default
  (`join --relay <URL>` or `data-relay` for another one). The token has no
  offer, but a random topic of the node and an AES-256 key. A tab posts its
  offer to the topic and waits on a reply topic of its own; the agent
  answers there. Both are sealed with AES-GCM, so the relay sees neither the
  SDP nor the addresses in it, and an offer older than two minutes is
  ignored. The agent reads the offers of the last 30 seconds too, so the
  tab that ran `join` connects as soon as the container is up.
  The pairing is a Secret `kube-system/tabernetes-pairing-<node>`: it lives
  in the etcd snapshot, and `forget` removes it. On boot, the control plane
  keeps the paired nodes (the other nodes of the last visit go), and every
  tab dials them, every 5 s while the node is unreachable, then less often
  (up to once a minute). A node with no tab is `NotReady`, its pods stay.
  The container runs with `--restart unless-stopped` and without `--rm`, so
  after a restart the kubelet keeps its certificate; the tabs see the
  connection drop and dial again (about 12 s). `unjoin <node>` removes the
  pairing, the node and its pods.
- `join --kubectl` pairs a kubectl outside the browser the same way. The
  node image runs as `<image> kubectl <token>`: no kubelet and no
  namespaces, it only forwards port 6443 (`-p 127.0.0.1:6443:6443`) to the
  kube-apiserver in the browser and prints a kubeconfig on stdout, the logs
  go to stderr. So `docker logs tabernetes-kubectl-1 2>/dev/null` is the
  kubeconfig. Its user is the ServiceAccount
  `kube-system/tabernetes-kubectl-<n>`, bound to `cluster-admin`, with a
  token for a year. The certificate of the kube-apiserver is valid for
  `127.0.0.1`. `unjoin kubectl-<n>` deletes the ServiceAccount, which voids
  the token. Everything runs on the one thread of the control plane, so a
  busy kubectl slows the cluster down.

## Patches

`k8s/patch.go` patches a Kubernetes checkout. It is plain Go, so it works the
same on macOS and Linux:

- Build-tag stubs for unix-only syscalls (journal, flock, termios, mount
  helpers, SO_LINGER, `syscall.Exec` for kubectl plugins, signals).
- ECDSA instead of RSA for self-signed certificates. RSA key generation takes
  ages in single-threaded Wasm.
- A sleep in the APF bootstrap ensurer. It busy-loops until the informer
  catches up, and Wasm has no preemption, so the informer never gets the CPU.
- An idempotent `SetupSignalContext`, because all components share one process.
- mvdan.cc/sh is vendored into the checkout at `MVDAN_SH_VERSION` from
  `mise.toml`. Kubernetes already vendors its only dependencies. A hook in
  its interpreter gives background jobs their own context, so they outlive
  their command line.
- `kubectl port-forward` and `kubectl proxy` stop with their command
  context. Otherwise their listeners would stay until the tab closes.

Every content patch fails when its target is gone. A Kubernetes update shows
exactly what needs attention.

## Build

The tasks live in `mise.toml`. mise installs Go and Node.js. The VM for
container images needs Docker.

```bash
mise run build       # everything into dist/
mise run test        # etcd shim tests, shell tests, VM init tests, go vet of the agent
mise run dist        # dist/ packed into .build/tabernetes.tar.gz, the asset of a release
mise run npm         # the npm package with dist/ as its assets, .build/jkroepke-tabernetes-<version>.tgz
mise run node-image  # ghcr.io/jkroepke/tabernetes:latest for the local platform
```

The first build clones Kubernetes into `.build/kubernetes` and takes a few
minutes; later builds only redo what changed.

To try a local build on the blog, unpack `.build/tabernetes.tar.gz` into
`assets/tabernetes/` of the blog, copy `proxy-sw.js` to
`static/tabernetes-proxy/sw.js` and run `hugo server`.

## Release

`dist/` is everything a page needs:

| File | What |
| --- | --- |
| `tabernetes.wasm.zst` | the binary, concatenated zstd frames of 32 MiB |
| `tabernetes.js` | the terminal, an ES module |
| `unzstd.js`, `cluster.js`, `gpuworker.js`, `vmworker.js` | the workers |
| `v86.wasm`, `vm/{vmlinux,init}` | v86 and the VM that it boots for a pod |
| `xterm.css` | the style of the terminal |
| `proxy-sw.js` | the service worker of `proxy <port>`, served as `/tabernetes-proxy/sw.js` |

The page passes their URLs to the terminal as `data-*` attributes of
`<div id="tabernetes">` (`web/src/index.js`); the shortcode
`layouts/_shortcodes/tabernetes.html` of the blog is the reference. It also
needs `'wasm-unsafe-eval'` in the `script-src` of its CSP.

Releases are automatic. Pull request titles follow
[Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`,
`chore:`, `docs:`), and on every push to `main`
[semantic-release](https://semantic-release.gitbook.io/) creates the next
tag from them and starts CI on it (a tag pushed with `GITHUB_TOKEN` does not
start workflows by itself, a `workflow_dispatch` does). The tag run builds `dist/`, pushes the node image
as `ghcr.io/jkroepke/tabernetes:<version>` and `:latest`, and publishes the
GitHub release with `tabernetes.tar.gz` and a build provenance attestation.
The bundle of a release prints `docker run` with the node image of the same
version. `Create Tag` (`.github/workflows/tag.yaml`) tags by hand.

The repository variable `RELEASES_ENABLED` (Settings, Secrets and variables,
Actions, Variables) switches the automatic releases on. Only the value `true`
creates releases; without it, changes on `main` wait for the next release.

The tag run also packs the npm package
[`@jkroepke/tabernetes`](https://www.npmjs.com/package/@jkroepke/tabernetes)
(`web/npm`, `mise run npm`) and publishes it with npm trusted publishing
when the repository variable `NPM_PUBLISH` is `true`; npm must name
`ci.yaml` of this repository as the trusted publisher of the package.

Check a download with:

```bash
gh attestation verify tabernetes.tar.gz --repo jkroepke/tabernetes
```

The binary is around 290 MB, or 28 MB with zstd (gzip: 45 MB). GitHub Pages
does not send `Content-Encoding` for it, and `DecompressionStream` has no
zstd. The page fetches the `.zst` file and unpacks it with
[zstddec](https://github.com/donmccurdy/zstddec) (zstd compiled to
WebAssembly) in Web Workers, frame by frame while it downloads. The browser compiles the WebAssembly while the bytes
arrive, so download, unpacking and compiling overlap. The first tab hands
the unpacked bytes on to the shared worker of the control plane: a shared
worker cannot start workers of its own and would unpack the frames one after
the other, about 1.5 s longer.

The binary holds a snapshot of its own heap after the init of all Go
packages (`k8s/snapshot.mjs`, at build time). That init takes about 0.9 s in
the browser. The page starts the program from the snapshot instead, in the
tab and in the shared worker, so `main` runs after a few milliseconds.

The shared worker takes the same kind of snapshot of the running control
plane when the last tab closes (`web/src/hibernate.js`): the linear memory,
the Wasm globals, the in-memory file system and the JavaScript values that Go
holds, the memory gzipped to about 40 MB in IndexedDB. Go is paused between
two JavaScript tasks, so a copy taken in a task of its own is consistent;
it pauses the control plane for about 0.25 s. The next visit compiles the
binary as always, but resumes the image instead of booting kube-apiserver:
the prompt comes after ~3.4 s instead of ~9 s. Callbacks of `js.FuncOf` are
made again by their Go ID, objects that Go built are rebuilt from their
parts, and objects of the closed tabs (MessagePorts, data channels) become
stand-ins that are closed at once, so the goroutines that used them end. The
image is good for one start: the next visit deletes it as it reads it, and
a tab that joins the running worker deletes it too. Only Chrome 148+ keeps
the worker alive after the last tab (`extendedLifetime`), long enough to
write the image; other browsers boot as before.

The blog fingerprints the files with Hugo, so the name of the binary
changes with its content. The page keeps the binary in the Cache Storage of
the browser and the next visit downloads nothing. GitHub Pages itself sends
only `max-age=600`.

## npm package

The package `@jkroepke/tabernetes` puts the terminal with its cluster into any page,
with an API and TypeScript types (`web/src/lib.js`, `web/npm/index.d.ts`;
the readme of the package is `web/npm/README.md`). The API is experimental.

```js
import { createCluster } from "@jkroepke/tabernetes";

const cluster = createCluster(document.getElementById("terminal"), {
  assets: "/tabernetes/", // npx tabernetes-assets public/tabernetes
  registry: "https://registry-mirror.example.com", // no default
});
await cluster.ready;
await cluster.apply(yaml);
const { output, exitCode } = await cluster.kubectl("get", "pods", "-o", "json");
```

The package holds `dist/` without `tabernetes.js` as `assets/`; the page
serves them from its own origin (the control plane runs in a shared
worker). The bundle knows a hash of its assets and appends it to their URLs
(`?v=`), like the fingerprints of the blog. There is no default registry
mirror: the mirror of the blog sends CORS headers only to the blog.

## Update Kubernetes

1. Bump `KUBERNETES_VERSION` in `mise.toml`.
2. Run `mise run build`. When `patch.go` stops with "patch target not found",
   adapt that patch.
3. Run `mise run test` (etcd shim tests), then boot the page and run
   `join`.

CI builds the node image with the same version. A release pushes it as
`<version>` and `latest`. The printed `docker run` uses `--pull always`, so a
join always runs the image of its page.

The node image also brings the images that every join needs: pause,
kube-proxy, flannel and CoreDNS. The `images` stage of `node/Dockerfile` takes
the list from the addon manifests in `k8s/tabernetes/addons/` and the pause
image from containerd, so an update needs no extra step. The agent serves them
to containerd from a read-only registry on 127.0.0.1
(`node/agent/imagemirror.go`); every other image comes from its registry as
before. Downloads from the registries stalled now and then on Docker Desktop,
and the join waited for the retries.

## Node without --privileged

The node container runs a kubelet, containerd and runc, but it needs neither
`--privileged` nor extra capabilities. The printed `docker run` uses:

| Flag | Why |
| --- | --- |
| `--pull always` | `latest` of a local build changes; this fetches the current one instead of a cached old one |
| `--memory 2g --pids-limit 4096` | the node evicts and garbage collects almost never, so the limits keep a runaway pod from taking down the host |
| `--security-opt seccomp=unconfined` | Docker's profile allows a new user namespace only with `CAP_SYS_ADMIN` |
| `--security-opt systempaths=unconfined` | the kernel refuses a new `sysfs` and `cgroup2` mount while Docker masks parts of `/proc` and `/sys` |
| `--device /dev/net/tun` | pasta connects the node's network namespace through a tap device |
| `--security-opt apparmor=unconfined` | the `docker-default` AppArmor profile denies `mount` (Linux hosts with AppArmor, untested) |

Without `CAP_SYS_ADMIN`, the agent starts itself again in new user, mount,
network, cgroup, UTS and IPC namespaces (`agent/userns.go`). There it is root
with all capabilities, but only over these namespaces:

- uid and gid 0-65535 map to themselves, so files keep their owners.
- pasta copies the container's address into the new network namespace, NATs
  outgoing traffic and forwards the WebRTC UDP port. WebRTC, flannel and
  kube-proxy work as before.
- A new `cgroup2` mount gives the kubelet a writable cgroup tree.
- The kubelet runs with the feature gate `KubeletInUserNamespace`.
  containerd runs with `restrict_oom_score_adj` and without AppArmor.
- Docker's `/sys` is read-only, and in a user namespace the kernel allows only
  read-only `sysfs` mounts. containerd calls runc through the agent
  (`agent/runc.go`), which marks the `sysfs` mounts of containers read-only.
- `/dev/kmsg` links to `/dev/null`, so the kubelet's OOM watcher starts. OOM
  kills still show up as `OOMKilled` in the pod status.

Alternative that keeps Docker's seccomp profile: capabilities instead of a user
namespace.

```text
--cap-add SYS_ADMIN --cap-add NET_ADMIN --cap-add SYS_RESOURCE --cap-add SYS_PTRACE --security-opt apparmor=unconfined
```

Then the agent remounts `/sys/fs/cgroup` and `/proc/sys` read-write and calls
runc with `--no-new-keyring --no-pivot`, because the profile blocks `keyctl`
and `pivot_root`. `CAP_SYS_ADMIN` is close to root, though. `--privileged`
still works, too. Real isolation from the host needs rootless Docker or Podman.

## Limits

- Wasm runs on one thread. The boot takes about 15 seconds. Everything shares
  one CPU core.
- A reload keeps the cluster, but not the nodes and pods of the last visit
  (except the nodes of `join --keep`),
  and not what a pod wrote. Another tab sees a new file in `~` after its next
  reload.
- The kubelet of a tab is not the real one. It runs at most 8 pods per tab.
  Of the resources only the limits count: the memory and ephemeral storage
  of the VM. Its volumes are ConfigMap, Secret, downwardAPI, projected,
  emptyDir and PersistentVolumeClaim (of the StorageClass `standard`); the
  files of the first ones are read once when the pod starts, so a change of a
  ConfigMap does not reach a running pod. A pod that asks for another volume
  gets an `Unsupported` warning event and starts without it. `kubectl logs
  --previous` keeps the last run of each container.
- `kubectl exec`, `logs` and `port-forward` go through the WebRTC tunnel to
  the kubelet. The apiserver cannot reach pod or service IPs, so service
  proxy URLs do not work.
- The printed `docker run` works when Docker runs on the same machine as the
  browser. For Docker on another machine in the LAN, publish the port on all
  interfaces (`-p 50001:50001/udp` for the first node) and pass
  `--advertise <LAN IP>` before the token. The browser hides its own addresses
  behind mDNS names, and the container cannot resolve them, so the browser has
  to reach the container.
- A server with a public IP (a cloud VM) works without `--advertise` and
  without a firewall rule: publish the port on all interfaces
  (`-p 50001:50001/udp`). STUN tells both sides their public address, and
  both send UDP to each other during the ICE checks. The packet of the node
  opens the stateful firewall of the server (tested with an Oracle Cloud VM,
  whose public IP is a 1:1 NAT), so the packets of the browser get in. With
  `-p 127.0.0.1:...`, Docker drops them.
- When both sides sit behind NAT, WebRTC needs a port forward or TURN. A
  browser behind a symmetric NAT (mobile networks, some company networks)
  cannot reach a node without TURN. There is no TURN server.
