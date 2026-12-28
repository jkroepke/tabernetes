# How it works

```mermaid
flowchart LR
  subgraph tab["Browser tab"]
    term["Terminal (xterm.js)"]
    pods["Pod workers<br/>(Linux in Wasm)"]
    rtc["WebRTC"]
  end

  subgraph worker["Shared worker: one Wasm binary"]
    shell["Shell and kubectl"]
    api["kube-apiserver :6443"]
    cm["controller-manager"]
    sched["scheduler"]
    etcd[("etcd shim :2379<br/>in memory")]
    kubelet["Tab kubelet<br/>100.80.1.1:10250"]
  end

  subgraph node["docker run tabernetes"]
    agent["tabernetes agent"]
    nk["kubelet :10250"]
    proxy["kube-proxy"]
    npods["Pods (containerd)"]
  end

  term <-- MessagePort --> shell
  shell --> api
  cm --> api
  sched --> api
  api --> etcd
  kubelet --> api
  kubelet <-- MessagePort --> pods
  worker <-- MessagePort --> rtc
  rtc <== "data channels,<br/>one per TCP stream" ==> agent
  agent --> nk
  nk -- "API at 127.0.0.1:6443" --> agent
  nk --> npods
  proxy --> npods
```

All components of the control plane are one Go program for `js/wasm`. It runs
in a shared worker that all tabs of the page share (see
[Tabs and the shared worker](Tabs%20and%20the%20Shared%20Worker)). A tab
shows the terminal, runs the workers of its pods and holds the WebRTC
connections to real nodes.

## Building blocks

- **In-process network.** Go's `js/wasm` port has a fake network.
  `net.Listen` and `net.Dial` work between goroutines of the same binary. All
  components talk to each other over it, without any change to their code.
  They bind to `127.0.0.1`.
- **etcd shim.** etcd is replaced by `k8s/tabernetes/etcdshim`, a small
  in-memory implementation of the etcd v3 gRPC API (KV, Txn, Watch, Lease).
  It implements only what kube-apiserver uses. kube-apiserver calls it
  in-process, without gRPC.
- **File system.** The browser has no file system. `web/src/fs.ts` is an
  in-memory file system with the Node.js callback API that Go's `syscall/js`
  expects.
- **Shell.** The terminal runs [mvdan.cc/sh](https://github.com/mvdan/sh), a
  POSIX shell interpreter in Go, compiled into the same binary. See
  [Terminal](Terminal).
- **Tab nodes.** Every tab is a node with a small kubelet in the Wasm, like a
  [Virtual Kubelet](https://virtual-kubelet.io/). Pods run on a Linux kernel
  that is compiled to WebAssembly, in the container runtime `ctab` (see
  [Pods in the tab](Pods)), or, for
  language models, on WebGPU (see [Language models](Language%20Models)).
- **Real nodes.** A Docker container with kubelet, containerd and kube-proxy
  joins over WebRTC (see [Joining nodes](Joining%20Nodes)). `ntab` runs the same
  node in a VM in the tab ([`join --here`](Joining%20Nodes#a-node-in-the-tab)).
- **Persistence.** The cluster is saved to IndexedDB and survives a reload
  (see [Persistence](Persistence)).

## From `kubectl run` to a running pod

```mermaid
sequenceDiagram
  participant T as Tab
  participant W as Shared worker (Go)
  participant P as Pod worker (Linux)
  participant R as Registry mirror

  T->>W: command line
  W->>W: kubectl creates the pod, scheduler binds it to tab-N
  W->>T: start a pod worker
  T->>P: start message (kernel and CPU as compiled modules)
  P->>P: boot the kernel (the first pod: it waits already)
  P->>R: pull the linux/arm64 image (layers to OPFS)
  P->>P: init mounts the image (tabfs)
  W->>P: start 0 (through the tab)
  P-->>W: started 0
  W->>W: pod status Running
```

## Patches of Kubernetes

Kubernetes needs a few changes to run in Wasm. `k8s/patch.go` makes them on a
checkout; see [Building](Building#patches).
