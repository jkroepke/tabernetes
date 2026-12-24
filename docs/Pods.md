# Pods in v86

Every image except a language model (see [Language models](Language%20Models))
runs as a container on the tab node, in [v86](https://github.com/copy/v86),
an x86 emulator that compiles x86 code to WebAssembly
(`k8s/tabernetes/v86.go`). Tabernetes uses the fork
[jkroepke/v86](https://github.com/jkroepke/v86), which is tuned for pods.
Each pod gets a worker (`web/src/vm.js`, `web/src/vmworker.js`) and a VM of
its own.

```mermaid
flowchart TB
  subgraph tab["Tab"]
    subgraph pw["Pod worker"]
      pull["Image pull<br/>(layer workers)"]
      rootfs["rootfs.js: merged layer index"]
      subgraph vm["v86 VM"]
        kernel["Linux (i386)"]
        init["init (PID 1)"]
        c0["container 0"]
        c1["container 1"]
      end
      p9["9p server"]
    end
  end
  reg["Registry mirror (CORS)"] --> pull
  pull --> opfs[("OPFS: layers as tar + index")]
  opfs --> rootfs --> p9
  p9 -- "virtio 9p" --> init
  init --> c0
  init --> c1
  kubelet["Tab kubelet (Go)"] -- "ttyS1: start, kill, add" --> init
  init -- "ttyS1: started, exit, log" --> kubelet
```

## Images

The worker pulls the `linux/386` variant of the image and verifies the blobs.
Docker Hub sends no CORS headers, so the page pulls through a pull-through
mirror of Docker Hub that does (`data-registry` in the shortcode; a
`registry:3` with `REGISTRY_PROXY_REMOTEURL` and a CORS middleware in front).
Up to 3 layers download and unpack at once, each in a worker of its own.

Like the kubelet, the worker follows `imagePullPolicy`: with `IfNotPresent`
(the default for a tag other than `latest`) and `Never`, an image that is
complete in the browser starts without a request to the mirror, and `Never`
without the image is `ErrImageNeverPull`.

## The image store

The image store is the origin private file system (OPFS) of the browser
(`web/src/layers.js`): each layer is unpacked once, as the uncompressed tar
plus an index with the path, metadata and offset of every entry. All pods and
tabs share it, and it survives a reload. Without OPFS the layers stay in the
memory of the worker.

Its garbage collection works like the one of the kubelet: above 85 % of 4 GiB
(or of half the quota of the origin), the least recently used layers go until
80 % are left. Layers of a running pod in any tab (a shared Web Lock per
layer) and layers used in the last two minutes stay.

The worker merges the indices of the layers with their whiteouts into the
file system JSON of v86 (`web/src/rootfs.js`), with the container as
`/.tabernetes/config.json` on top. v86 serves it over virtio 9p and reads a
file from the tar only when the guest reads it; what the container writes
stays in the memory of the worker. init mounts it as root, so the image is not
in the RAM of the VM.

## The VM

The VM has 256 MiB of RAM, or the memory limit of the pod, at most 2 GiB (more
is not possible in v86).

The kernel is an upstream stable Linux (7.4) for i386 with a few changes for
pods: large folios and cheaper requests for the 9p file system, fewer context
switches, and the hot functions side by side. It has the options that a
container needs and little else (serial console, virtio-net, virtio-9p,
highmem, so that it uses more than 896 MiB).
[`jkroepke/linux`](https://github.com/jkroepke/linux) builds and releases it:
its branch `tabernetes/7.4-x86` holds the changes and the configuration, and
`vm/Dockerfile` pins one release by its checksum (`mise run vm`, needs
Docker).

There is no BIOS: like Firecracker, the worker puts the unpacked kernel
(`vmlinux`), the initramfs and the boot parameters into the memory of the VM
and starts the kernel in protected mode (`web/src/kernelboot.js`).

## Start of a pod

The VM boots while the image is pulled. init starts in an initramfs and waits
there for the pod. The first VM of each memory size saves its state at that
point (`web/src/vmstate.js`, OPFS), and later pods restore it instead of
booting the kernel. A release also ships such a state of 256 MiB.

```mermaid
sequenceDiagram
  participant K as Tab kubelet
  participant W as Pod worker
  participant I as init (stage 0)

  par image pull
    W->>W: pull layers into OPFS
  and VM
    W->>I: restore the saved state (or boot and save it)
  end
  K->>W: go (pod config)
  I->>I: set the clock, seed the RNG
  I->>I: mount the 9p root, set up eth0
  K->>I: start 0
  I-->>K: started 0
```

init then sets the clock, seeds the random number generator, mounts the 9p
root and sets up eth0 (stage 0 in `vm/init/init.c`). With the image present,
the container of nginx:alpine starts about 0.5 s after the kubelet asks for
it.

## init: the pod sandbox

The VM is the sandbox of the pod. PID 1 (`vm/init/init.c`, a static C program
with musl) does what containerd and runc do: it mounts `/proc`, `/sys` and
`/dev`, sets the hostname, and starts and stops the containers when the
kubelet asks (`start <n>`, `kill <n> <signal>`). Each container gets the
environment, working directory and user of its image and the pod.

A pod with one container has its image as `/`. With more (init containers,
sidecars, `kubectl debug`), each image is a root of its own under
`/.tabernetes/c/<n>`, and init starts the processes there with `chroot`.

The first serial port is the log of the first container. The second one tells
the kubelet `started <n>`, `exit <n> <code>`, the log lines of the other
containers, or why a container did not start (`StartError`, exit code 128).
The exit code goes through the restart policy (`Completed`, `Error`,
`CrashLoopBackOff`).

The kubelet side (`k8s/tabernetes/v86.go`) runs the init containers in order,
then the containers, and the probes (`k8s/tabernetes/probes.go`: startup,
liveness, readiness with exec, httpGet, tcpSocket and gRPC).

## exec, attach and port-forward

`kubectl port-forward` reaches the pod through the virtio network card of the
VM. So does the kubelet for `kubectl exec` and `attach`: init listens on port
60250 and starts the command in the container, with a pty for `-t`
(`vm/init/init.c`, `k8s/tabernetes/v86exec.go`). With `stdin` and `tty` in the
pod (`kubectl run -it`), the entrypoint gets a pty, too, and `kubectl attach`
connects to it.

## Volumes

The volumes (ConfigMap, Secret, downward API, projected with the token of the
service account, emptyDir, PersistentVolumeClaim) are files in
`/.tabernetes/v/<name>`, laid out like the kubelet writes them, and init binds
them into the containers. The files of the first ones are read once when the
pod starts, so a change of a ConfigMap does not reach a running pod. A pod
that asks for another volume gets an `Unsupported` warning event and starts
without it.

### PersistentVolumeClaims

A PersistentVolumeClaim of the default StorageClass `standard` gets a volume
in the storage of the browser (OPFS, `k8s/tabernetes/provision.go`,
`web/src/volumes.js`).

```mermaid
flowchart LR
  pvc["PVC (standard)"] -- "first pod has a node<br/>(WaitForFirstConsumer)" --> prov["Provisioner<br/>in the control plane"]
  prov --> pv["PV type local<br/>kubernetes.io/os=browser"]
  pv --> pod["Pod worker"]
  pod -- "load at start" --> files[("OPFS volume")]
  pod -- "every 3 s and at stop:<br/>sync, then write back" --> files
```

Like the local-path provisioner of kind, the volume is made when the first pod
of the claim has a node (`WaitForFirstConsumer`), as a PersistentVolume of the
type `local` with the node affinity `kubernetes.io/os=browser`, and the PV
controller binds it. All tabs of the browser share the storage, so the data
survives a pod that is deleted, a closed tab and a reload: a StatefulSet finds
its files again on a new tab node.

The worker of the pod loads the files at the start, and every 3 seconds and
when the pod stops, init writes the page cache back (`sync`) and the worker
saves what changed. So a tab that closes loses up to the last 3 seconds of
writes.

- One pod at a time uses a volume (a second one waits with
  `Multi-Attach error`).
- The size is not enforced.
- The nodes from `join` cannot use these volumes.
- Deleting the claim deletes the volume and its data (reclaim policy
  `Delete`).

## Network

See [Pod network](Pod%20Network).

## Experimental: arm64 pods on a WebAssembly kernel

A second pod runtime runs `linux/arm64` images: the kernel of the pod is Linux
compiled to WebAssembly (`wasmkernel/`), and only the programs of the image
are emulated (an AArch64 interpreter and JIT, `a64-cpu.wasm`). It is off by
default, not part of a release, and may change or go away.

To try it:

```sh
wasmkernel/build.sh && wasmkernel/cpu/build.sh   # vmlinux.wasm, a64-cpu.wasm
V86_DIR=<checkout of jkroepke/v86> mise run wasmkernel   # dist/wasm/
```

Then give the page `data-pod-runtime="wasm"` and the URLs of the four files
(`data-pod-vm` for `wasm/wasmvm.js`, `data-pod-kernel` for
`wasm/vmlinux.wasm`, `data-pod-cpu` for `wasm/a64-cpu.wasm`, `data-pod-init`
for `wasm/init`), or pass `podRuntime: "wasm"` to `createCluster` of the npm
package. The registry mirror must have the arm64 variants of the images.

What changes with it:

- The tab node says `arm64` (`kubernetes.io/arch`, `kubectl get node -o wide`
  shows the kernel version and `wasmkernel://<version>`), and an image without
  a `linux/arm64` variant fails with `ErrImagePull`.
- It needs JSPI (`WebAssembly.Suspending`). A browser without it runs the pods
  in v86, without a message.
- The files of the image come from `tabfs`, a file system of this kernel: it
  gets the index of each layer once and keeps all names and metadata, and only
  file data comes from the image store of the browser.
- Everything else is the same code: init, the image store, volumes, the
  network adapter, exec and port-forward. A pod boots its kernel
  (no saved state), and the first pod of a tab gets a worker with warm code at
  the prompt, as with v86.
- `wasmkernel/test/browser/check.cjs` runs the list of pod features in
  headless Chromium for either runtime, `firstpod.cjs` measures the first pod.
