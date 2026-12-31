# Pods in the tab

Every image except a language model (see [Language models](Language%20Models))
runs as a container on the tab node, in a virtual machine of its own
(`k8s/tabernetes/vm.go`). It is not an emulated PC: the kernel of the pod is
Linux, compiled to WebAssembly, and runs at full speed. Only the programs of
the image are emulated, by an AArch64 CPU with a JIT compiler that makes
WebAssembly from the hot code. A worker of the tab compiles it for all pods, and
the programs go on meanwhile. It keeps the compiled code, so a later pod that
runs the same program starts sooner. Images run unmodified, in their
`linux/arm64` variant.

Each pod gets a worker (`ctab/vm.ts`, `ctab/podworker.ts`) and a VM
(`vm/api/machine.ts`). The kernel, the CPU, the devices and the
runtime API are in
[`vm/`](https://github.com/jkroepke/tabernetes/tree/main/vm);
its readme has the design and the measurements.

```mermaid
flowchart TB
  subgraph tab["Tab"]
    pull["Image pull<br/>(layer workers)"]
    jit["Compile worker<br/>(one for all pods)"]
    subgraph pw["Pod worker"]
      host["Devices in JavaScript<br/>(files, network, console)"]
      subgraph vm["VM"]
        kernel["Linux in Wasm<br/>(vmlinux.wasm)"]
        subgraph cpu["AArch64 CPU (a64-cpu.wasm)"]
          init["init (PID 1)"]
          c0["container 0"]
          c1["container 1"]
        end
      end
    end
  end
  reg["Registry mirror (CORS)"] --> pull
  pull --> opfs[("OPFS: layers as tar + index")]
  opfs -- "names at the start,<br/>data on demand" --> host
  host <-- "function calls" --> kernel
  kernel <-- "system calls" --> cpu
  cpu <-- "hot code, its WebAssembly" --> jit
  init --> c0
  init --> c1
  kubelet["Tab kubelet (Go)"] -- "start, kill, add" --> init
  init -- "started, exit, log" --> kubelet
```

## Images

The worker pulls the `linux/arm64` variant of the image and verifies the blobs.
Docker Hub and the other large registries send no CORS headers, so the page
uses something else: a [mirror](Registry%20Mirrors) that does, the
[browser extension](Browser%20Extension) of the visitor, or a connected
[Docker node](Registry%20Mirrors#through-a-docker-node). [Outgoing connections](Outgoing%20Connections) has
their order. The last one is the registry itself, which works only if it sends CORS headers and needs no login.
Up to 3 layers download and unpack at once, each in a worker of its own. An
image without a `linux/arm64` variant fails with `ErrImagePull`.

As on every node, a container waits only for its own image: while one cannot be
pulled, the others of the pod run. The environment is read when a container
starts, so an init container can make the Secret that the next one takes its
variables from, or write them into a file of an `emptyDir` volume
(`valueFrom.fileKeyRef`).

Like the kubelet, the worker follows `imagePullPolicy`: with `IfNotPresent`
(the default for a tag other than `latest`) and `Never`, an image that is
complete in the browser starts without a request to the mirror, and `Never`
without the image is `ErrImageNeverPull`.

The image of a pod can change while the pod exists, for example with `kubectl
set image pod/web web=nginx` after a typo. As on every node, only the container
with the new image starts again.

## The image store

The image store is the origin private file system (OPFS) of the browser
(`vm/api/layers.ts`): each layer is unpacked once, as the uncompressed tar
plus an index with the path, metadata and offset of every entry. All pods and
tabs share it, and it survives a reload. Without OPFS the layers stay in the
memory of the worker.

Its garbage collection works like the one of the kubelet: above 85 % of 4 GiB
(or of half the quota of the origin), the least recently used layers go until
80 % are left. Layers of a running pod in any tab (a shared Web Lock per
layer) and layers used in the last two minutes stay. When the browser has less
room than that and a pull gets `no space left on device`, all layers go that no
pod uses, as on a node with disk pressure, and the pull tries once more.

The files of the image come from `tabfs`, a file system of this kernel. It
gets the index of each layer once and merges them with their whiteouts, so all
names and metadata are in the kernel and a path lookup never leaves it. Only
file data comes from the image store, when a program reads it. What the
container writes stays in the memory of the worker, outside the RAM of the
VM.

## The VM

The VM has one CPU core. With a CPU limit of 2 or more the pod gets that many
whole cores, at most eight, and not more than your computer has:

```sh
kubectl set resources deployment web --limits=cpu=4 --requests=cpu=100m
```

Without the request, the scheduler reserves as much as the limit. More cores pay
for programs with several busy threads or processes: on an Apple M4, a Node.js
program with four busy workers needs 2.4 seconds with four cores and 7.5 with one.
Cores beyond the fast ones of the computer (the M4 has four) help less: eight workers
need 3.1 seconds with eight cores and 4.3 with four.
Everything else starts sooner with one, so a pod without a limit has one. Several cores need what they
need for [a node in the tab](Joining%20Nodes#a-node-in-the-tab): Chrome or Edge,
and a page that allows it. Otherwise the pod has one.

The VM has as much RAM as the memory limit of the pod says: 1 GiB without a
limit (512 MiB on a phone or tablet), at most 3.5 GiB. The kernel takes RAM from the browser only when a program
needs it: an nginx pod costs the tab about 40 MiB. What the browser gave stays
with the pod until the pod ends, so above 256 MiB the kernel drops cached files
before it takes more. The compiled code that the tab keeps for later pods takes
up to about 100 MiB on top, and goes when no pod needed any for 5 minutes.

A container that needs more than the limit ends with the reason `OOMKilled`, as
on a node. Unlike there, the containers of a pod share one limit, the sum of
theirs.

Nothing stops a container that writes more than its `ephemeral-storage` limit,
or more into an `emptyDir` than its `sizeLimit`. As on a node, the kubelet looks
every 10 seconds and evicts such a pod (`k8s/tabernetes/eviction.go`): it is
`Evicted`, and `kubectl describe pod` says which limit it was. An `emptyDir` with
`medium: Memory` is full at its `sizeLimit` instead, or at the memory limit of
the pod.

The resources of a running pod can change, with the messages of the kubelet
(`k8s/tabernetes/resize.go`):

```sh
kubectl patch pod web --subresource resize -p \
  '{"spec":{"containers":[{"name":"web","resources":{"limits":{"memory":"512Mi"}}}]}}'
```

CPU changes at once, for the scheduler: a tab does not throttle a container, and
the VM keeps the cores that it started with. Another memory limit applies while
the pod runs, up to 1 GiB (512 MiB on a phone or tablet), or to the limit with which the pod started if that was
more. Beyond that the pod needs a new VM. It gets one when its containers restart:
at once with the `resizePolicy` `RestartContainer`, else the resize is `Deferred`
until they end on their own. For a pod with an `emptyDir` volume it is
`Infeasible`, because a new VM would lose the files.

A program that reads its limits finds them where a node has them, in
`/sys/fs/cgroup` (`cpu.max`, `cpu.weight`, `memory.max`, ...;
`k8s/tabernetes/cgroup.go`). They are files with the values of the pod: the
kernel has no cgroups, so there is nothing about the usage.

A pod with a `nodeName` does not go through the scheduler. As the kubelet does,
the tab then checks by itself whether it has room for the pod, whether its
`hostPort` is free and whether the labels of the node fit
(`k8s/tabernetes/admission.go`), and rejects it with `OutOfcpu`, `NodePorts` or
`NodeAffinity` otherwise.

The kernel is an upstream Linux of a longterm series (7.3, with fixes until
October 2028) with an architecture of its own, `arch/wasm`. It has no PCI bus,
no interrupt controller and no virtio: it calls functions of the page for the
console, the network and the files. Its options are what a container needs and
little else.
[`jkroepke/linux`](https://github.com/jkroepke/linux) builds and releases it:
its branch `tabernetes/7.3-wasm` holds the changes and the configuration, and
`vm/Dockerfile` pins one release by its checksum.

A system call can wait for the page in the middle of the kernel. That needs
JavaScript Promise Integration (JSPI): Chrome 137, Firefox 153, Safari 27. In
an older browser the cluster works, but a pod does not start
(`CreatePodSandboxError`): its `FailedCreatePodSandBox` event says which
browser it needs, and so does the terminal at the start.

The container runtime of a tab is called `ctab`, containers in a tab: what crun is
on a server. A real node in the tab runs on
[`ntab`](Joining%20Nodes#a-node-in-the-tab) instead.
`kubectl get node -o wide` shows the kernel of a tab node (`7.3.11-jkroepke`)
and its runtime with the version of Tabernetes (`ctab://2.3.0`). `lscpu` in a
pod shows the emulated CPU: the vendor `jkroepke`, the model name `tabernetes`
and, as the model, the version of Tabernetes. Programs that ask for the computer,
such as Geekbench, find its names in `/sys/class/dmi/id`, with your browser and system:
`tabernetes in Chrome 159 on macOS`.

## Start of a pod

The kernel boots while the image is pulled (~30 ms). init starts in an
initramfs and waits there for the pod.

```mermaid
sequenceDiagram
  participant K as Tab kubelet
  participant W as Pod worker
  participant I as init (stage 0)

  par image pull
    W->>W: pull layers into OPFS
  and VM
    W->>I: boot the kernel
    I-->>W: ready
  end
  W->>I: go (time, random bytes)
  I->>I: set the clock, seed the RNG
  I->>I: mount the image, set up eth0
  K->>I: start 0
  I-->>K: started 0
```

The worker of the first pod is made at the prompt, before there is a pod. It
runs a few programs in a second VM that is thrown away: the browser compiles
the hot code of the kernel and the CPU with its optimizing compiler only after
it ran for a while, and the first pod would run on slow code.

## init: the pod sandbox

The VM is the sandbox of the pod. PID 1 (`vm/init/init.c`, a static C
program with musl) does what containerd and runc do: it mounts `/proc`, `/sys` and
`/dev`, sets the hostname, and starts and stops the containers when the
kubelet asks (`start <n>`, `kill <n> <signal>`). Each container gets the
environment, working directory and user of its image and the pod, and the
variables of the Services (`KUBERNETES_SERVICE_HOST` and so on), so a program
that talks to the API server finds it.

A pod with one container has its image as `/`. With more (init containers,
sidecars, `kubectl debug`), each image is a root of its own under
`/.tabernetes/c/<n>`, and init starts the processes there.

Each container has its own PID namespace, as on a node: its program is PID 1, `ps`
shows only its own processes, and when it ends, all of them end. A signal that
PID 1 has no handler for does nothing, except `SIGKILL`. With
`shareProcessNamespace: true` the containers see each other, and
`kubectl debug --target=<container>` starts in the PID namespace of that
container.

The console (`/dev/hvc0`) is the log of the first container. On a second line
(`/dev/hvc1`), init tells the kubelet `started <n>`, `exit <n> <code>`, the log
lines of the other containers, or why a container did not start (`StartError`,
exit code 128).
The exit code goes through the restart policy (`Completed`, `Error`,
`CrashLoopBackOff`). As on a node, the first restart comes at once, the next
ones after 10 seconds, 20 seconds and so on. The next run has the files of the
image again: what the container wrote is gone, except in its volumes (init
mounts the image once more). A container can have a `restartPolicy` and
`restartPolicyRules` of its own, and with the action `RestartAllContainers` the
whole pod starts again in its VM, from the first init container on. It keeps its
address and its volumes.

The kubelet side (`k8s/tabernetes/vm.go`) runs the init containers in order,
then the containers, and the probes (`k8s/tabernetes/probes.go`: startup,
liveness, readiness with exec, httpGet, tcpSocket and gRPC).
The conditions in the status of the pod come from the code of the kubelet, with
its reasons (`ContainersNotReady`, `PodCompleted`, ...), and a pod with
`readinessGates` is ready once somebody set their conditions, too.

### securityContext

init applies the security context like containerd and runc:

- `runAsUser`, `runAsGroup`, `supplementalGroups`, `supplementalGroupsPolicy`
  and `fsGroup`. The emptyDir volumes belong to the `fsGroup`, and it can read
  ConfigMaps and Secrets.
- `runAsNonRoot`: a container that would run as root does not start
  (`CreateContainerConfigError`), with the message of the kubelet.
- `capabilities`: a container gets the default set of containerd, changed by
  `add` and `drop`. With `privileged: true` it gets all of them.
- `readOnlyRootFilesystem` and `allowPrivilegeEscalation: false`.
- `sysctls`, the ones that the kubelet calls safe. A pod with another one fails
  with `SysctlForbidden`. As with containerd, a program needs no root to listen
  on a port below 1024.

`seccompProfile`, `appArmorProfile` and `seLinuxOptions` have no effect. A pod
has a kernel of its own, so its programs share none with other pods. That kernel
does not randomize addresses (`kernel.randomize_va_space` is 0): a program has
the same ones at every start.

A `RuntimeClass` with another handler than `ctab` or `runc`, such as gVisor,
does not start pods, as on a node without that runtime: `kubectl describe pod`
shows `FailedCreatePodSandBox`.

## The end of a pod

A deleted pod stops as on a node (`k8s/tabernetes/lifecycle.go`):

1. Each container gets its `Killing` event, and its `preStop` hook runs (exec,
   httpGet or sleep).
2. Then PID 1 gets the stop signal: `lifecycle.stopSignal` of the container,
   the `STOPSIGNAL` of the image (nginx: `SIGQUIT`), or `SIGTERM`. The sidecars
   get theirs after the containers ended, the last one first.
3. What still runs at the end of the grace period
   (`terminationGracePeriodSeconds`, 30 seconds by default) gets `SIGKILL`.
4. The VM ends once the persistent volumes are written back, and the pod is gone.

So a pod whose PID 1 has no handler for `SIGTERM`, such as `sleep` or a shell,
takes 30 seconds to go. `kubectl delete pod --now` gives it 2 seconds, also when
the pod is stopping already, and `--grace-period=0 --force` none.

A container with a `postStart` hook counts as running once the hook is done, and
the containers behind it in the pod start only then. A hook that fails ends the
container (`FailedPostStartHook`), and its restart policy starts it again.

What a container writes to `/dev/termination-log` (`terminationMessagePath`) is
the message in its status, and with
`terminationMessagePolicy: FallbackToLogsOnError` the end of its log is. A pod
that runs longer than its `activeDeadlineSeconds` fails with
`DeadlineExceeded`.

## exec, attach and port-forward

`kubectl port-forward` reaches the pod through the network card of the VM. So does the kubelet for `kubectl exec` and `attach`: init listens on port
60250 and starts the command in the container, with a pty for `-t`
(`vm/init/init.c`, `k8s/tabernetes/vmexec.go`). With `stdin` and `tty` in the
pod (`kubectl run -it`), the entrypoint gets a pty, too, and `kubectl attach`
connects to it. An attach right after the start begins with the output that
`kubectl` has not seen yet, so `kubectl run --rm -it --restart=Never web --image=busybox -- date` shows it once,
also when the container has already ended.

## kubectl top and autoscaling

The kubelet of a tab has the endpoint `/metrics/resource` with the CPU time
and the memory of each container (`k8s/tabernetes/stats.go`), so
[metrics-server](https://github.com/kubernetes-sigs/metrics-server) works as
in every cluster, and with it `kubectl top` and the HorizontalPodAutoscaler:

```sh
kubectl apply -f https://raw.githubusercontent.com/jkroepke/tabernetes/main/examples/metrics-server.yaml
kubectl top pods -A
kubectl autoscale deployment web --min=1 --max=3 --cpu=50%
```

[examples/metrics-server.yaml](https://github.com/jkroepke/tabernetes/blob/main/examples/metrics-server.yaml)
is the manifest of the project with an image from Docker Hub, and it prefers a
tab, from where it reaches every node. It takes about half a minute until the
first numbers are there. The autoscaler needs a CPU request in the pods
(`kubectl set resources deployment web --requests=cpu=100m`).

A CPU second of a pod is a second of a thread of your computer, and the memory
is what the processes of the container use, without the page cache and the VM
around them. Nothing is measured while nobody asks.

## Metrics for Prometheus

The kubelet of a tab also has `/metrics`, `/metrics/cadvisor`,
`/metrics/probes` and `/stats/summary` (`k8s/tabernetes/kubeletmetrics.go`), with
the names of the real one: CPU, memory and network of the pods, the size and
use of their volumes, and the pods on the node. The dashboards of the
[kube-prometheus-stack](Add-ons#prometheus-and-grafana) show them.

```sh
kubectl get --raw /api/v1/nodes/tab-1/proxy/metrics/cadvisor
```

## Volumes

The volumes (ConfigMap, Secret, downward API, projected with the token of the
service account, emptyDir, ephemeral, PersistentVolumeClaim, hostPath, image) are files in
`/.tabernetes/v/<name>`, laid out like the kubelet writes them, and init binds
them into the containers. A pod that asks for another volume gets an
`Unsupported` warning event and starts without it.

A changed ConfigMap or Secret reaches a running pod, and so do new labels and
annotations (downward API) and a new token before the old one ends
(`k8s/tabernetes/volumes.go`). As on a node, all files of a volume change at
once, and environment variables and mounts with a `subPath` keep the old
values. It takes well under a second, not up to a minute or two as with the
kubelet:

```sh
kubectl create configmap demo --from-literal=greeting=hello
kubectl patch configmap demo -p '{"data":{"greeting":"hi"}}'
```

### Images as volumes

A volume with an `image` holds the files of that image, read-only
(`k8s/tabernetes/imagevol.go`), so data can come from a registry without a copy
in the image of the program:

```yaml
spec:
  containers:
  - name: web
    image: busybox
    command: [httpd, -f, -h, /site]
    volumeMounts:
    - {name: site, mountPath: /site, subPath: usr/share/nginx/html}
  volumes:
  - name: site
    image: {reference: nginx}
```

The tab pulls it like the image of a container, and the containers wait for it.
No program of it runs, so an image for one platform may be of any platform.

### PersistentVolumeClaims

A PersistentVolumeClaim of the default StorageClass `standard` gets a volume
in the storage of the browser (OPFS, `k8s/tabernetes/provision.go`,
`ctab/volumes.ts`).

```mermaid
flowchart LR
  pvc["PVC (standard)"] -- "first pod has a node<br/>(WaitForFirstConsumer)" --> prov["Provisioner<br/>in the control plane"]
  prov --> pv["PV type csi<br/>for the nodes of this browser"]
  pv --> pod["Pod worker, or<br/>node of join --here"]
  files[("OPFS volume")] -- "pages, when the pod reads them" --> pod
  pod -- "every 3 s and at stop:<br/>changed pages, then the index" --> files
```

Like the local-path provisioner of kind, the volume is made when the first pod
of the claim has a node (`WaitForFirstConsumer`), as a PersistentVolume of the
type `csi` with a node affinity to the tabs of your browser and to its nodes of
[`join --here`](Joining%20Nodes#a-node-in-the-tab), and the PV
controller binds it. All of them share the storage, so the data
survives a pod that is deleted, a closed tab and a reload: a StatefulSet finds
its files again on a new tab node.

On a node of `join --here`, the real kubelet mounts the volume with a CSI driver,
`opfs.tabernetes.dev`, as in other clusters. The agent of the node is that driver
(`node/agent/csi.go`): it gets the volume from the page. Several pods of such a node
can use the same volume.

One tab or node has a volume at a time. A pod elsewhere waits with a `FailedMount` event
("the volume is in use") and tries again, until the first one has saved the volume.

A private window of Safari gives a page no such storage. A pod with a claim then
waits in `ContainerCreating`, and `kubectl describe pod` shows a `FailedMount`
event with the reason.

The volume is a file of pages and an index. The kernel of the pod reads a
page when the pod first needs it, so a large volume does not slow the start
of a pod and is not held in the memory of the tab. Every 3 seconds and when
the pod stops (on a node of `join --here`: when its last pod with the volume stops,
or the node ends with `unjoin`), init syncs the volume: the kernel writes the changed pages,
then the worker writes a new index, and only then the volume shows the new
state. So a tab that closes loses up to the last 3 seconds of writes, and
never has half of a sync. A volume that an older release wrote is taken over
at its first use.

- In the tabs, one pod at a time uses a volume (a second one waits with
  `Multi-Attach error`).
- The size is not enforced. When the storage of the browser is full, the pod
  goes on, and what it writes is saved once there is room again. Until then
  it has the event `VolumeSaveFailed` (`kubectl describe pod`), which comes
  again every minute: what the pod wrote since the last save is lost if it
  ends.
- Nodes outside of your browser cannot use these volumes. Those with Docker have
  [volumes of their own](Joining%20Nodes#volumes-on-the-node), and `join --remote` has none.
- Deleting the claim deletes the volume and its data (reclaim policy
  `Delete`). With `Retain`, a new PersistentVolume of the type `csi` with the same
  `volumeHandle` gets the data back. Create it before you delete the old one: data without
  a PersistentVolume is deleted at the next start of the cluster.

A PersistentVolume that you make yourself works too when it has a `hostPath`
or is `local`, as in the
[tutorial of the Kubernetes documentation](https://kubernetes.io/docs/tasks/configure-pod-container/configure-persistent-volume-storage/).
Its files are in the storage of the browser as well, under the name of the
PersistentVolume and not under the path. They stay while the PersistentVolume
exists.

### The node of a tab

On a real node, the pods share the kernel, the network and the files of the
host. In a tab, each pod has a VM of its own, so a pod that wants the host gets
what is there (`k8s/tabernetes/hostpath.go`, `hostPod` in
`k8s/tabernetes/podnet.go`):

| The pod asks for | What it gets |
| --- | --- |
| `hostPath` below `/proc`, `/sys` or `/dev` | that of its VM |
| `hostPath` `/etc/hostname`, `/etc/hosts`, `/etc/machine-id`, `/etc/resolv.conf` | a file with the values of the node |
| `hostPath`, any other path | an empty directory of this pod alone, with an `Unsupported` warning event. A `type` is checked as on a node: there is no `/var/run/docker.sock` |
| `hostPort` | the port on the address of the node |
| `hostNetwork` | the address and the name of the node. Its ports answer there, but `localhost` is the pod alone |
| `hostPID` | the processes of its VM: those of the pod and init |

So an agent such as node_exporter runs and measures its own VM. The address of
the node belongs to the cluster: pods and the terminal reach it, and the
browser with [`proxy`](Terminal#proxy-and-vnc).

## Network

See [Pod network](Pod%20Network).
