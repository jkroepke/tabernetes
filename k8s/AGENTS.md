# AGENTS.md of k8s

Notes for agents and humans who change the Go side of Tabernetes: the control plane, the kubelet
of a tab, the network of the pods, the terminal, and how the binary is built and starts. They
hold the design in detail, and what was tried and dropped. How to measure, and the results, are in
[BENCH.md](BENCH.md); here is only the number that decided something. The
rules of the repository and the decisions that concern all of it are in the
[AGENTS.md](../AGENTS.md) at its root, the page is in [web/AGENTS.md](../web/AGENTS.md), and the
kernel of the pods in [vm/AGENTS.md](../vm/AGENTS.md). Read the part that you
are about to change or measure before you start, and add what you learn to it in the same pull
request. Paths start at the root of the repository, or are names of files in `k8s/tabernetes`.

## The kubelet of a tab

- **The node of a tab for its pods** (`hostpath.go`, `hostPod` in `podnet.go`,
  2026-12-26): found by running the example manifests of the Kubernetes
  documentation (`kubernetes/website`, `content/en/examples`) in a tab. A pod
  with `hostNetwork` had the address of the node with the gateway of the pod
  CIDR and did not start; it now has a gateway of its own in the /24 of the
  tabs (`nodeGateway`). Pods cannot share a network or files, because each is
  a VM: a port of the node goes to the pod with this `hostPort`, else to the
  one in the host network that listens, and a `hostPath` is an empty directory
  of the pod with a warning event, not one volume in OPFS that all pods
  wait for (one pod at a time). Only a PersistentVolume with a `hostPath` keeps
  its files, under the name of the PersistentVolume: `sweep` deletes what has
  none. `/proc`, `/sys` and `/dev` are a symlink in the volume, which init
  follows before it goes into the root of the container.
- **Image volumes** (`imagevol.go`, 2026-12-26): the page pulls them beside the
  images of the containers (`imageVolumes` of the start message, with an index
  from -2 down), and the machine mounts their layers like the root of a
  container (`image` of a volume in `vm/api`). As upstream, the events
  of the pull are the ones of the pod, a container that mounts the volume tells
  `ErrImagePull`, and no container is created before the volumes are there
  (`imagePull.hold`). An image that is not an index may be of any platform
  (`anyPlatform`): the example of the Kubernetes documentation is one for
  amd64, which CRI-O takes on arm64 and containerd does not.
- **The image of a pod can change** (`reimage.go`, 2026-12-26): `kubectl set
  image pod/web web=nginx` is what people do after a typo. The VM goes on and
  gets the image as one more container, as for `kubectl debug`; only a pod that
  still pulls its first images gets a new VM. A container is what `tabCtr`
  is, its index in the VM changes with the image.
  The API server refuses to let a container leave the state Terminated when
  its restart policy would not start it again, so with a new image it counts
  as running until that starts, as with the kubelet.
- **A container waits only for itself** (`vm.go`, `podconfig.go`, 2026-12-26):
  the VM of a pod started when all images were there and all environments could
  be read. The manifests of Argo CD, Argo Workflows and most webhooks have an
  init container that makes the Secret for the next one, and one wrong image
  kept the others from running. The machine now starts with the containers that
  are ready, and the others come as they do for `kubectl debug` (`several` of
  `vm/api`). A pod with one container starts as before. The images still
  pull at the same time: that is faster than one after the other as on a node,
  only the events come at their turn.
- **Restart rules and pod conditions** (`restart.go`, `apply` in `tabpod.go`,
  2026-12-26): both use the functions of the kubelet
  (`podutil.ContainerShouldRestart`, `podstatus.GeneratePodReadyCondition`,
  ...), so reasons and messages are the ones of a node. A pod with the
  action `RestartAllContainers` stays Pending unless the node declares the
  feature (`DeclaredFeatures`): the scheduler compares them. During such a
  restart the loop of the pod ignores probes and hooks until all containers
  ended. The conditions that others set stay.
- **Memory of a pod** (`resize.go`, 2026-12-26): a pod without a limit had
  256 MiB, and the MySQL of the WordPress tutorial was killed for it. Now it has
  1 GiB, because the kernel hands out RAM only when the pod needs it
  (`RAM_ON_DEMAND`, see `vm/AGENTS.md`): the size of the VM costs
  neither time nor memory, one VM that waits at the prompt fits every limit up
  to 1 GiB, and a limit changes while the pod runs. `vmOverhead` is what the
  kernel and the emulator take, which a node does not count either. A container
  without a limit beside one with a limit keeps the 1 GiB. The kernel has no
  memory cgroups, so the limit is the one of the pod. The kernel ends the
  container of the victim as a whole (the kubelet sets `memory.oom.group`), and
  init tells it from another SIGKILL by `oom_kill` in `/proc/vmstat`.
- **Resize of a running pod** (`resize.go`, 2026-12-26): a Wasm memory reserves
  its size at the start (1 GiB, on a phone 512 MiB, or the limit if that is more), so a limit above
  that is a new VM (`driveAgain`),
  and only once every container that runs restarts for it: a container without
  `resizePolicy: RestartContainer` must not end. `tp.spec` is what the kubelet
  calls the allocated pod; the informer has the wanted one. In a new VM the
  init containers run again, but the API server refuses to let one that
  ended with 0 leave the state Terminated, so its status stays.
- **Metrics** (`stats.go`, 2026-12-25): `/metrics/resource` of the tab kubelet,
  written by hand with the names and texts of the upstream collector. Go asks
  init over the port of `exec` (`{"stats": true}`), only when somebody scrapes.
  init finds the processes of a container by their root file system and adds
  up `/proc/<pid>/stat` and the PSS; the time of an exec that ended comes from
  `wait4`. Pods get to a second listener of the kubelet (port 10251 in Go,
  10250 for them): the first one trusts its callers, because only the
  apiserver gets there. It takes a token (TokenReview, SubjectAccessReview),
  and no client certificate. `kubeletmetrics.go` (2026-12-26) has the other
  endpoints that monitoring reads (`/metrics`, `/metrics/cadvisor`,
  `/metrics/probes`, `/stats/summary`, `/pods`), with what a tab knows: the rules
  and dashboards of kube-prometheus-stack work with its own values, except the
  ones about the inside of a kubelet.
- **Eviction** (`eviction.go`, `session_disk` in `init.c`, 2026-12-26): only
  the limits for ephemeral storage, which nothing else enforces, and only for
  pods that have one. The size of a root file system counts the files of the
  image too, so init remembers it from the start of the container. Before,
  `df` showed the limit as the size of `/`, but then a file system that is
  full says nothing about how much more was written.
  The node offers 4 GiB (`nodeStorage`): without a capacity, a pod that asks
  for ephemeral storage found no node.
- **The VM is the pod sandbox** (2026-11-18): one VM per pod, and init
  (`vm/init/init.c`) starts and stops its containers on command of the
  kubelet side (`start <n>`, `kill <n> <sig>`, `add <n> <file>` on `/dev/hvc1`; it
  answers `user <n> <uid> <gid> <groups>` (who the program runs as, for the
  status of the pod), `started <n>`, `error <n> <msg>`, `exit <n> <code>`,
  `log <n> <base64>`, `fail <msg>`). `k8s/tabernetes/vm.go` (`drive`) runs init
  containers in order (a sidecar, restartPolicy Always, goes on once it
  started or its startup probe passed), then the containers, with a
  back-off per container; `probes.go` runs the probes. A pod with one
  container keeps its image at `/` and starts as before (no fork for
  mounts, same first-pod time); with more containers each image is under
  `/.tabernetes/c/<n>` and init forks a child that mounts and `chroot`s
  (mounts and user and PATH lookups happen inside the chroot, because images
  have absolute symlinks). Volumes are files of the root mount under
  `/.tabernetes/v/<name>` in the layout of the kubelet's AtomicWriter
  (`..<stamp>`, `..data`, one link per key); init binds them in. The
  console (`/dev/hvc0`) is the log of the first container, the others go base64
  over `/dev/hvc1`, so kernel messages stay in the first log. init takes the output
  processing off the console: until 2026-12-26 each line of the first log
  ended with `\r\n`, and `kubectl logs ... | grep 'x$'` found nothing. ConfigMaps,
  Secrets and the token are read while the images pull (`resolveConfig`,
  the worker waits for the `config` message). kubectl debug adds two mounts
  to the running kernel (`add` in `podworker.ts`).
- **Files of ConfigMaps in running pods** (`volumes.go`, 2026-12-25): the
  kubelet looks at every pod about once a minute, here an informer says when
  something changed (its objects are dropped down to the names; it starts
  2 s after the first pod that has files of a ConfigMap or Secret, so most
  pods never pay for it). Go reads the volumes of the pod again and sends
  only those with other files. The page cannot change a tabfs mount that the
  kernel has read, so the new files come as one more mount, and init copies
  them into the volume and swaps the link `..data` (`update_volume`), like
  the AtomicWriter: a program that watches the directory sees the same events
  as on a node. Tokens are renewed after 80 % of their time.
- **What a pod waits for wakes it** (2026-12-31): a missing ConfigMap or Secret was read again
  every 2 s. The informers of `volumes.go` start at the first miss, too, and wake the pods that name the
  object; the 2 s stay for a lost event. From `kubectl create secret` to a running pod:
  0.6-2.1 s -> 0.1 s (headless Chromium, 3 rounds).
- **Probes have the times of the kubelet** (`probes.go`, 2026-12-31): `initialDelaySeconds` counts from the
  start of the container, not from the end of the startup probe, and `periodSeconds` from the start of the
  probe before. A pod with a startup probe of 5 s and a readiness delay of 8 s was ready after 13 s, now after 8.
  A startup probe that runs into its timeout has less time in all than before, the same as on a node.
- **Dropped on 2026-12-31**, Node.js: `kubectl apply -f -` without a temporary file (1 MiB: at most
  25 ms, 10 KiB: 1.5 ms); `kubectl logs --tail` that copies only the tail (0.5 ms with 5000 lines); the
  namespace index for the variables of the Services (72 -> 6 us with 1000 Services); several events in one
  millisecond (100 at once take 128 ms, a tab has 8 pods, and no pod waits for them). Not measured: reading
  only the changed volume again (about 1 ms per ConfigMap or Secret, once per change).
- **The fields of a pod that a container feels** (`security.go`,
  2026-12-25): the tab left many out without a word: a pod with
  `runAsNonRoot` ran as root, and a client in the cluster found no
  `KUBERNETES_SERVICE_HOST`. Now Go works out what the kubelet and containerd
  hand to runc (user, groups, the capabilities of containerd, no new
  privileges, read-only root, sysctls), and init applies it in the child
  before the exec. runAsNonRoot of an image without a `runAsUser` needs the
  user in the config of the image: only then the start of the container waits
  for its pull. The variables of the Services need a list of the Services, a
  request that runs while the kernel boots and the image comes; the informer
  answers it once the cluster network runs. Still without effect: seccomp,
  AppArmor, SELinux, `imagePullSecrets`.
- **What a container finds in its mounts** (`nodeFiles`, `nestedDirs` in
  `podconfig.go`, 2026-12-25): `/etc/hosts`, `/etc/hostname` and
  `/etc/resolv.conf` are bind mounts that the containers of a pod share, from
  a volume `.node` with paths that end as on a node
  (`.../pods/<uid>/etc-hosts`, `.../sandboxes/<64 hex digits>/hostname`).
  Agents read the ID of their sandbox from `/proc/self/mountinfo`, and some
  never connect without it. Mounts are sorted by depth like in containerd, and
  a read-only volume gets the directories for the volumes below it up front, as
  the kubelet does.
- **A PID namespace per container** (2026-12-25): init unshares it before the
  fork of the entrypoint and goes back to its own, and the entrypoint makes a
  mount namespace with its root as `/` and a new `/proc`. exec joins both
  (`setns`), `kubectl debug --target` only the PID namespace, and
  `shareProcessNamespace` and `hostPID` keep all in the one of init, as
  before. `kill` signals only PID 1, like containerd: SIGTERM without a
  handler does nothing, SIGKILL ends the namespace. The first pod did not get
  slower (Node.js, nginx, start to HTTP, 5 alternating runs, medians 391 ->
  365 ms, noise). The tests on the host have no rights for namespaces
  (`init.test.mjs`); `containers.test.mjs` runs init on the real kernel.
- **The end of a pod is the one of the kubelet** (`lifecycle.go`,
  2026-12-25): preStop, the stop signal of the pod or the image, SIGKILL after the
  grace period, sidecars last, and the messages of
  `kuberuntime_container.go`. Until then a deleted pod lost its VM at once: a
  database never shut down cleanly. The price is that `kubectl delete pod` of
  a `sleep` takes 30 s, as everywhere. A closed tab and `poweroff` still end
  the VMs at once. The worker starts the first containers itself (`start` of
  the start message), up to the first one with a postStart hook; Go starts the
  ones behind it (`startFrom`).
- **PersistentVolumes in OPFS** (`provision.go`, `ctab/volumes.ts`,
  2026-11-27): the StorageClass `standard` (addons/storage.yaml, default,
  `WaitForFirstConsumer`) belongs to a provisioner in the control plane,
  like an external provisioner: it creates a `csi` PV (since 2026-12-31, for the nodes of
  `join --here`; `local` before) with a node
  affinity to the role `browser` without guests, or to the label that the CSI driver of a
  node sets (nodes come and go, OPFS is the
  same for all of them), and deletes a released one with its data. A volume
  is a mount of tabfs with the option `export`: the worker writes the changes
  back every 3 s and on `flush` (vm.ts `stop` waits for it, at most 9 s; a
  flush that comes while a write-back runs starts one more after it). For
  that, init answers `sync` with `synced` after sync(2), and the kernel hands
  over the tree of the volume. Only the control plane in the SharedWorker
  deletes data without a PV at its start: without one, every tab is a
  cluster of its own on the same OPFS. A pod that cannot get all of
  its volumes lets go of the ones it got, else two pods that wait for
  each other would wait forever. Since 2026-12-25 a volume is a file of
  pages (`data`) and two index files that are written in turn
  (`vm/api/volume.ts`): the kernel reads a page when the pod needs
  it and writes changed pages at the sync, to slots that the index on disk
  does not name, and the new index comes last, so a sync that breaks off
  keeps the one before. Before, the worker read the whole volume into memory
  at the start of a pod and wrote a changed file back whole. Headless
  Chromium, a file of 400 MiB: memory of the browser +1055 -> +250 MiB,
  longest pause of the pod 260 -> 30 ms, start of the next pod 2.7 -> 0.2 s.
  A volume of the old format (`index-N.json`, a file per file) is taken over
  at its first use, and the PV of an older build is rewritten in the etcd snapshot (`currentVolume`),
  because the API lets nobody change its affinity: test that with a volume that the release before wrote,
  the first version deleted the old files after a failed conversion. The
  sync access handles are exclusive, a second pod or tab gets "the volume is
  in use". Go allows one pod per volume at a
  time (`volumeUsers`) and keeps it until the worker wrote back, so a
  StatefulSet pod that comes back reads the newest data. The provisioner
  starts 8 s after the controllers, and the cluster network informers
  2 s after the first pod started: earlier, they made `kubectl run` ->
  Ready of the first pod ~20 ms slower (10 rounds, noise-level but
  consistent). With the delays, 8 alternating rounds (headless Chromium,
  nginx:alpine 3 s after the prompt, against v1.25.1): median 772 -> 755
  ms. A claim before that starts the provisioner at once (`FirstPut` of the etcd shim: no watch,
  and a claim of the last visit does not count). `kubectl apply` of a claim and its pod right at the
  prompt until Ready (2026-12-31, headless Chromium, cloud, 5 rounds): first visit 8.8 -> 1.9 s,
  return visit 8.7 -> 1.3 s.
- **A pod with a volume starts as soon as it can** (2026-12-31, headless Chromium, cloud). A pod
  that replaces another one on the same volume (a StatefulSet, `kubectl replace --force`) starts while the
  worker of that one still writes back. It got a `Multi-Attach` event and tried again after 2 s: now
  it waits until the volume is free (`waitVolume` in `vm.go`), and says so only after 0.5 s. A
  StatefulSet pod that was deleted runs again after 2.2 -> 0.2 s. The scheduler looked
  once per second whether a new claim is bound, now 10 times (`patch.go`): `kubectl apply` of a claim and its pod
  until Running 1.2-1.4 -> 0.35-0.6 s. The handles in OPFS are free by then (0.5 to 3 ms to open each, no
  retry), so the worker need not close them before it says that it wrote back.
  A sandbox that ended takes no volume (`endVolumes`): before, one whose image did not come took it for itself
  during the back-off, nobody released it, and the pod never started.
- **An attach gets the output that it missed** (`unseen` in
  `tabkubelet.go`, 2026-12-26): `kubectl run -it` prints the log of the pod
  and attaches then. A container starts and ends within milliseconds here, so
  the output of a short command was lost, or came twice (attach fails, kubectl
  falls back to the log). init answers an attach with the number of bytes that
  the container wrote before (`OUT_OFFSET`), and the kubelet knows how much of
  the log its last reader has: the attach starts with the bytes between the
  two. A container that has just ended is served from its log.

## Network of the pods

- **The API server reaches pods** (2026-12-25): Go in the browser sends HTTP
  through `fetch()`, unless the transport has a dialer. `patch.go` gives the
  proxy transport of kube-apiserver one (`ProxyDialer`, `dialFromAPIServer` in
  `podnet.go`), with the way of the pods: webhooks, aggregated APIs, and the
  proxy of pods and Services. NetworkPolicies do not apply to it, as to a node.
- **LoadBalancer Services and NodePorts** (`loadbalancer.go`, 2026-12-25): the
  service controller of `k8s.io/cloud-provider`, unchanged, with a cloud that
  only hands out addresses of `lbCIDR` (10.0.2.0/24, IP mode VIP). It keeps
  nothing: the addresses in use are the ones in the status of the Services, so
  it survives hibernation and a restart from the etcd snapshot. No own data
  path: `route` in `clusternet.go` maps such an address or
  `<node IP>:<node port>` to the endpoints like a ClusterIP, for the pods and
  for Go (terminal, `proxy`, API server) alike. It starts 8 s after the
  controllers, like the provisioner, to stay out of the first pod.
- **Pod network** (2026-11-15): the other end of the network card of a pod is
  a TCP/IP stack in JavaScript (`vm/host/tcpip.ts`, made from the
  fetch adapter of v86; its link loses nothing, but the kernel may drop a
  packet, so since 2026-12-27 it sends again what the pod does not
  acknowledge). `kubectl
  port-forward`, `wget <pod IP>` and the kubelet (`exec`, port 60250) open
  TCP connections into the VM (`dial` in `vm.go`, `connect` in
  `podworker.ts`). Pods reach each other directly and Services and the cluster
  DNS with the help of Go ("Pod to pod, Services, cluster DNS"); anything else goes out only as HTTP
  on port 80, through `fetch()`. What cost:
  the pod worker posted one message per TCP segment (1460 bytes) through
  the tab to the shared worker, and `wget <pod IP>` went through the
  port-forward of the apiserver (two TLS connections in Go, SPDY, a
  WebSocket, a list of pods per connection): the shared worker was busy
  ~90 % of a download (CPU profile: TLS 29 %, SPDY and WebSocket ~30 %),
  the pod worker idle 79 %. Now a run of the emulator is one message, and a
  connection to a pod of a tab node goes straight to its VM (`podnet.go`;
  pods on nodes with Docker keep the port-forward). In the adapter
  (2026-11-15): the SYN carries an MSS (Linux sent 536-byte segments), the
  guest offloads checksums and TCP segmentation (TSO, 64 KiB per segment),
  and the adapter sends a window instead of one segment per ACK. `wget <pod IP>` went from ~3 to 59-72 MB/s.
  Not measured: nodes over WebRTC (`tunnel.go`). Since 2026-12-25 the kubelet side collects stdin
  while init works on the frame before (`stdinPipe` in `vmexec.go`): one
  frame of 32 KiB per round trip of ~2.4 ms left the shared worker idle for a
  third of the time. Now exec, attach and port-forward (10-17 MB/s) are limited by Go
  in the shared worker: ChaCha20-Poly1305 of the two TLS connections (kubectl
  to the apiserver, the apiserver to the kubelet of the tab) is ~40 % of it,
  WebSocket, SPDY and the garbage collector are the rest.
- **Large segments, but an MTU of 1500** (2026-12-25): the kernel takes a TCP
  packet of 64 KiB on `eth0` with any MTU, so `tcpip.ts` puts 44 segments
  into one packet, like GRO. Host to pod in headless Chromium 328 -> 619
  MB/s, an MTU of 65000 gives 650 MB/s. Joe decided for the MTU of 1500: `ip
  addr` shows what a real network plugin has.
  Numbers in `vm/BENCH.md`.
- **Pod to pod, Services, cluster DNS** (`clusternet.go`, 2026-11-15; from
  worker to worker and with UDP since 2026-12-25): Go plays kube-proxy and
  CoreDNS for the tab pods. The worker of a pod holds the first packet of a
  TCP connection, a UDP flow or a ping to a pod IP or a ClusterIP
  (`clusterCIDRs` of the start message; the hooks `claimTCP` and `claimFlow`
  of the TCP/IP stack) and posts `dial`; Go picks a ready endpoint at random
  and checks the policies (`route`). When that is another tab pod, it answers
  `forward`: `vm.ts` gives the two workers a MessagePort to each other
  (`link`, once per pair of pods, also between two tabs), and the IP packets
  go from kernel to kernel. `vm/host/flows.ts` in the worker of the
  client is the conntrack of a node: NAT of the Service address, one endpoint
  per flow, UDP timeouts of 30 and 120 s, ICMP errors with the address that
  the client knows. Until then Go carried the bytes of every connection: two
  TCP connections that ended in JavaScript, four messages per piece, and all
  of it waited while the shared worker was busy. Anything that is no tab pod
  still goes that way, TCP only: a pod on a node with Docker (the port-forward of
  the apiserver), and `100.80.0.1`, the endpoint of the Service kubernetes: the
  apiserver in the worker. There Go dials first and accepts the SYN then, so
  a closed port gives "connection refused" as it should, and both directions
  close on their own (`vmConn.CloseWrite`, FIN), else `nc` with a request on
  stdin lost the answer. As kube-proxy in iptables mode: a Service without a
  ready endpoint is an ICMP "port unreachable", a ping of a ClusterIP gets no
  answer; as nftables mode: so is a port that the Service does not have. When a
  Service with UDP or its endpoints change, Go sends `recheck`, and each flow
  asks again; it stays with an endpoint that still serves, as kube-proxy
  deletes only the conntrack entries of the others. Several pods of the host
  network share the IP of the node, so a flow belongs to a link, not to an IP.
  A pod that reaches itself through its Service comes from the
  gateway (Linux drops packets from its own address, kube-proxy
  masquerades hairpin traffic). DNS: every query of a pod goes to Go, from
  informers of Services and EndpointSlices that start on the first use (a
  cluster without pod traffic does not pay). There is no upstream server:
  names outside the cluster get `192.168.87.1`, which `host/http.ts`
  takes for HTTP by the Host header; names that
  are meant relative to the search domains (`db-0.db`, `web.default`, a
  single label) get NXDOMAIN like from a real upstream, else busybox
  nslookup showed `192.168.87.1` for them. The answer must come from the
  address that was asked (`10.96.0.10`): glibc and musl drop others.
  Busybox `nslookup kubernetes.default` fails as in every cluster (busybox
  does not use the search list for names with a dot); `wget` and other
  programs do. A DNS query to the IP of another pod or Service is plain UDP,
  so a CoreDNS pod works. From worker to worker is about six times as
  fast as through Go in one tab, and the first pod starts as before. The traffic policies, source
  ranges and the session affinity of a Service follow the rules of kube-proxy
  (`backends`). A client without a node (the API server, the browser) is not
  bound by `internalTrafficPolicy: Local`: on a real control plane node the
  webhooks of such a Service would fail. An address that comes later (an
  external IP, a ServiceCIDR that somebody adds) is not in `clusterCIDRs`: Go
  sends all of them to the pods when one changes (`serviceIPs`, 2026-12-26). The
  `healthCheckNodePort` is a small HTTP server in Go (`healthcheck.go`) behind
  the same `route`. Not there: UDP to pods on nodes with Docker, and
  those pods reaching tab pods. For both, the agent would need a TUN device for the pod
  networks of the tabs and a data channel that carries IP packets: the link
  of a pod worker to a node. The tunnel of today is one byte stream per
  connection, for the API and the kubelet (`tunnel.go`). The rest is there: `Router`
  (`vm/host/router.ts`) and `nodeNet` (`nodenet.go`), see the next entry.
- **Tab pods and the pods of `join --here`** (`nodenet.go`, `ctab/links.ts`, 2026-12-27): before,
  a tab pod reached them with TCP only, through the port-forward, and they reached no tab pod.
  The node needs no route and no TUN device: a pod IP that flannel does not know goes to the
  default gateway, which is the worker of its VM, and with the pod IP as the source, because
  flannel masquerades nothing inside of 10.244.0.0/16. There the `Router` has the `Network` of a
  pod for each address of the node that sends or gets something, so that conntrack, links and
  `dial` are those of a tab pod. It cuts packets for the node to 1450 bytes (the MTU of flannel)
  with full checksums. Go refuses what would end in Go itself, such as the kubelets of the tabs, and
  a source that is not of the node. The policies of the tab pods hold for both directions.
  Two nodes from `join --here` use this way too until flannel has its routes, so their pods reach each
  other sooner. A packet is lost while one of them has its route and the other one has no VXLAN device yet
  (about 0.4 s, as in every cluster with flannel).
  A flow of ICMP has the ID of the ping in place of a port. flannel masquerades with `--random-fully`, so a pod there that
  pings a node address has a random one, and 4 % of them are in the range of the node ports: `route` looked for
  a Service and dropped the ping (22 of 600, none after the fix; the lost ping of `e2e/nodes.cjs`, 2026-12-29).
  Killing kube-proxy, flanneld, containerd, the kubelet or the policy agent of a node breaks no connection, new ones neither.
  Each new connection to a pod on a node with Docker looks for the pod. That was a request with the limit of client-go (5 per
  second), so a ping took 2 s. Now the informer answers (`knownPod`), because a UDP flow without a way asks once per packet.
  Test: `e2e/nodes.cjs`.
- **Tab pods and the pods of a node in Docker** (`nodenet.go`, `web/src/nodepods.ts`, `node/agent/podnet.go`, 2026-12-29): the same
  `Router`, but in the shared worker, because no worker belongs to such a node. It shares the thread with Go, and the
  port-forward that it replaces went through Go too. So its flows outlive the tab that carries the packets. The
  numbers and the side of the node: "The pods of a node in Docker" in `node/AGENTS.md`.
- **The other end of a link is not trusted** (2026-12-29): it may be the browser of somebody else. `podLinks` drops packets from an address that Go did not
  name for that peer (`from`), and one side opens at most 65536 flows (`MAX_FROM` in `vm/host/flows.ts`).
- **Large transfers, and the way to Go** (2026-12-25). Details and dead ends of the first three points:
  `vm/AGENTS.md`, "Network: large transfers".
  - Pod to pod: the packets of one run of a kernel go to the other worker
    as one message, but only while a large transfer runs (`link` in
    `podworker.ts`); the buffer of a large frame is used again and comes back
    over the link; and a pod has the TCP buffer limits of a node with a few
    GiB. That doubled the speed at the same CPU time. Two tabs gain little:
    two renderer processes, and the browser copies the bytes between them.
  - Terminal to pod (`wget <pod IP>`, `vmconn.go`): what the pod sent was
    one new slice per message, garbage of the size of the transfer, and the
    collector took 40 % of the time. Now one buffer per connection is used
    again, Go writes take the bytes without a copy in `vm.ts`, and the
    reader says how much it has read (`read`): with 2 MiB on their way the
    worker closes the TCP window of the pod until 1 MiB is left (`wire` in
    `podworker.ts`). Before, what kubectl had not taken yet waited in the
    memory of Go without a limit.
  - The worker of a pod talks to the shared worker through a port of its
    own (`remoteWorker` in `bridge.ts`, `port` in `podworker.ts`). Before,
    the tab passed on every message: two hops and a task of the main
    thread, 0.3 ms each way for the question about a new connection, of
    which Go takes 0.2 ms. Only `start` and `warm` still go through the
    tab, which adds the Modules; a number keeps the order of the two paths.
  - `wc` of the terminal kept its whole input in memory: 1 GiB through
    `kubectl exec ... | wc -c` grew the Go heap to 3.8 GiB for good (Wasm
    memory does not shrink). It counts piece by piece now.
  - Unchanged, because Go limits them (SPDY, WebSocket and two TLS
    connections, which are gone since, see "exec, attach and port-forward"
    below): port-forward 28-29 MB/s, exec stdout 24 MB/s (measure it
    with `cat` of a file: `head -c` of busybox makes 8 MB/s by itself),
    stdin 5.5 MB/s, `kubectl exec ... true` 45 ms. A new connection from a
    pod with a name is now ~3.6 ms: 1.6 ms DNS (two queries, A and AAAA,
    each one a round trip to Go), 0.9 ms connect, 1.1 ms request.
  - Not done: a DNS cache in the worker of the pod for the TTL of 5 s
    would save ~1 ms of a repeated lookup, but a name would stay for 5 s
    after its Service is gone and a new NetworkPolicy would not see the
    queries; CoreDNS caches the same way, so it is a choice, not a bug.
- **NetworkPolicies on real nodes** (`addons/kube-network-policies.yaml`, 2026-12-27): Joe chose
  kube-network-policies of SIG Network, not the controller of kube-router that k3s has (it needs ipset). It is
  on every real node, because it costs little: 21 MB of the node image, in the late layers. `join --here`,
  headless Chromium in the cloud, 2 alternating rounds, means without / with it: node Ready 4.6 / 4.5 s, all
  pods of the node Ready 10.8 / 12.5 s, CPU time until then 28.9 / 31.6 s, idle 218 / 235 ms per second.
  - It needs `NFT_QUEUE`, `NETFILTER_NETLINK_QUEUE`, `NETFILTER_NETLINK_GLUE_CT` and `NF_CONNTRACK_LABELS`
    of the kernel. Without them its pod runs, tries again every second and says so in its log, and the node
    works without policies. The queue belongs to the network namespace, so it works in the user
    namespace of a node in Docker, and pasta sees nothing of it.
  - Not as in its `install.yaml`: no `privileged` (`NET_ADMIN` is enough), and no mount propagation of
    `/var/run/netns`: containerd wants a shared or slave mount for it, and `/` is private in a node in Docker
    (from the source, not tried). The program only looks whether the files there exist.
  - It asks the kube-apiserver at its address, not at the Service. In the CI, a node in Docker had no policies
    after 35 s: the log ended before the first list, most likely because the first connection came before the rules
    of kube-proxy and waited for its timeout of 30 s, as CoreDNS once did in a tab ("The start of a node" in
    `vm/AGENTS.md`).
  - Its variant `iptracker` with our etcd shim as the `kube-ip-tracker` (Joe's idea): not done, from
    its source. The image has 36 instead of 21 MB, it sends the first packet of every connection to the program, also
    without a policy, and it ends when the tracker is away. It saves a watch on the pods, and we have few.
- **NetworkPolicy** (`netpol.go`, 2026-11-27): Go decides about every TCP
  connection, UDP flow and ping of a tab pod and sees its DNS queries, so it
  checks the policies there, at the dial
  (after the Service picked an endpoint, like after the DNAT of kube-proxy).
  A denied packet is dropped (`drop` in `podworker.ts` forgets the held
  one, so the retransmission is checked again and a new policy works on the
  next try), not refused: the client times out as with Calico or Cilium. An
  open connection or flow stays, as with conntrack. DNS
  is checked as UDP 53 to the pods of kube-dns, or, without them (CoreDNS
  runs on joined nodes only), to a pod with the labels of the selector of
  the Service. HTTP to names outside the cluster goes through
  `fetch()` in the pod worker without Go, so Go sends each VM `egress(true|false)` when a
  policy, a pod or a namespace changes; only an ipBlock of `0.0.0.0/0`
  matches "outside", because the address is unknown. The informers
  (policies, pods, namespaces) start with the others of `clusterNet`, 2 s
  after the first pod of the session started (or at the first connection
  or DNS query of a pod), so the first pod does not wait for them; until
  they synced the pods may reach out. First pod unchanged
  (headless Chromium, nginx:alpine `kubectl run` -> Ready 3 s after the
  prompt, 5 alternating rounds, medians 784 -> 788 ms).

## Terminal, helm and Git

- **`curl`** (`curl.go`, 2026-12-25) is our own, on `net/http`, with the exit
  codes and messages of cURL: most guides use it. Inside the cluster it does
  TLS in Go, outside `fetch()` does all of it (no `-k`, no `--resolve`, only
  servers with CORS).
- **Terminal**: the shell is mvdan.cc/sh with Go built-ins (coreutils, `wget`,
  `vi`, `kubectl edit` in raw mode). busybox-wasm and vigo were tried and
  rejected. The tools (2026-12-26) print what the GNU tools print:
  `coreutils_gnu_test.go` holds ~370 commands whose output was compared with
  GNU coreutils, findutils, sed, grep, diffutils, mawk and jq 1.7 on a host.
  Compare a new option the same way. There are no processes: a command that
  runs others (`sh`, `xargs`, `watch`, `find -exec`, `awk`) gets the exec
  handler of the shell, and a closed pipe takes the place of SIGPIPE (exit
  141; `pipeEnd` ends kubectl then). `opts` takes options behind the operands
  like GNU; `optsFirst` is for the tools whose operands are a command.
  `openssl` (`openssl.go`) is `crypto/x509` with the options and the output of
  OpenSSL 3: `-text` was compared with OpenSSL 3.0.13 byte by byte (names have
  the format of 3.2), and that OpenSSL accepted the keys, requests,
  certificates and signatures. RSA keys come from WebCrypto (`rsaKey`).
  Jobs, `kill` and `wait` are the ones of mvdan.cc/sh. `<(command)` is a file
  that the reader gets when the command has ended (no pipes in the file
  system). A command line runs statement by statement, because the end of a
  file would run the EXIT trap. `/dev/null`, `zero` and `urandom` are nodes of
  `web/src/fs.ts`; a read of an endless one goes through the event loop now
  and then, else Ctrl-C would never arrive. A loop that never waits (`while :;
  do :; done`, or `until` around a kubectl) did the same, and no container
  started meanwhile: the interpreter gives JavaScript a turn before a statement
  now, at most every 10 ms (`turn.go`, 2026-12-27). Commands in JavaScript
  (`history`, `join`) only exist in the terminal: `capture` and the npm
  package pass no functions, and calling one anyway ended the Go process with
  the whole cluster.
- **`git clone` without Git** (`git.go`, `placeRemote` in `web/src/fs.ts`,
  2026-12-26): GitHub sends no CORS headers for the protocol of Git and for
  its archives (codeload.github.com), but for its API and its raw files. So a
  clone is the list of the files of a commit (two requests of the API, which
  allows 60 per hour and address), and the content of a file comes when
  something opens it: `open` waits for it, `stat` knows the size. GitHub
  limits the raw files too (since May 2025), without a number: 454 files in
  2 s were fine. kustomize clones through the same code (`filesys.CloneGit`,
  patch.go).
- **After the limit of the API**, `git clone` takes an archive (`archive` in `git.go`, Joe, 2026-12-29) from the
  servers of `outgoing.git`: `/git` of the backend or of the Cloudflare Worker, which get it from
  codeload.github.com. The API stays first: it needs no server, and the files come one by one.
  - The commit is the comment of the pax header, and the SHA of each file is computed, so `git pull` works between
    the two. `.gitattributes` can change that: `export-ignore` files are not in the archive
    (composer/composer: README.md, tests), so `keepIgnored` does not take them for deleted.
  - The servers say 422 for a missing repository or ref, as the API does. A 404 is a server
    without the path (before 3.0), and the next one is asked.
  - All files are in memory and then in IndexedDB, so 64 MB is the limit.
  - The list is one for the process, not for the session: kustomize has none.
- **helm in the terminal** (`vendorHelm` in `k8s/patch.go`,
  `k8s/tabernetes/helm.go`, 2026-12-26): the real Helm 4, vendored next to
  kubectl, a call in the process of the control plane.
  - `internal/stdio` (in `k8s/_overlay`) is the process that helm does not
    have: patch.go replaces `os.Stdout`, `os.Getenv`, `log.Fatal`,
    `signal.Notify`, `context.Background` and so on by it, in every file. One
    helm runs at a time. Ctrl-C reaches `install` and `upgrade` as a signal and
    cancels the requests of the other commands.
  - Templates call methods by their name (`.Files.Get`), and one
    `reflect.MethodByName` would keep every exported method of the binary (+3
    MB). `engine/methods.go` lists the ones a chart can reach, and
    `text/template` asks it. A new object in the values of a template needs its
    methods there.
  - Chart repositories need CORS, OCI registries go through the mirrors of the
    page. Of 21 popular repositories (2026-12-26), the charts of 7 can be read;
    the others keep them in GitHub releases or send no CORS headers.
  - Everything that package init allocates is in the heap snapshot, which a
    first visit loads. The JSON schema library compiled all metaschemas there,
    and govalidator 57 regular expressions: they do it on the first use now.
    The first module grew from 161.6 to 164.9 MB (+0.5 MB of the download);
    the code of helm is in the parts that come later.
  - Left out: plugins, signatures of charts (OpenPGP) and the SQL driver.
- **kubectl translations are off** (patch.go): loading them zipped and parsed
  the `.po` files during init (~0.1 s), and the terminal sets no `LANG`.

## Start of the control plane and its CPU time

- **Go heap snapshot** (`k8s/snapshot.mjs`, run by `k8s/build.sh`): Node.js
  runs the binary until `main` sleeps (`tabernetesSnapshot`), and the memory
  and Wasm globals become the data and globals of the shipped binary.
  `runGo` in `web/src/wasm.ts` rebuilds the JavaScript values that Go holds
  (8, all found by name: `Object`, `fs`, ...) and resumes. Saves ~0.9 s of
  package init per Go start (0.4 s init, 0.5 s lazy compile of init code),
  +0.6 MB zst. The build fails if init leaves a value that cannot be found
  by name or an open file. The env and `fs.constants` of the page must
  match the build (checked at start). All starts share the random state of
  the build: `main` reseeds `util/rand`; map order and `math/rand` repeat,
  `crypto/rand` does not. The sleep must be long (100 ms): with 1 ms, work
  left over from init lets the timer expire and Go never pauses. In-process
  reloads gain less, Chrome reuses the compiled code of the same bytes.
- **Go 1.28** (2026-12-25, a release candidate until February 2027): Go up
  to 1.27 compiles every jump inside a function to a branch back to the
  loop at its top, and V8 charges its tier-up budget at loop back edges: a
  function that ran a few times looked hot, and TurboFan compiled it on
  other threads. 1.28 branches forward where the code does. The prompt of a first visit came after
  5.7 instead of 7.1 s. Heap snapshot, seed and
  hibernation work as before.
- **From `kubectl run` to the start message** (2026-11-14): measured with
  marks in the Go code (apiserver requests, scheduler, etcd writes, tab
  node), read from the shared worker over CDP. 3 s after the prompt it was
  ~120 ms: kubectl ~55 ms (the first run of a tab ~30 ms more: first use of
  the code), scheduling and binding ~20 ms, then the tab node wrote the pod
  status (GET + PUT, ~25 ms) before it started the VM. At the very prompt
  it was ~3 s: the scheduler was ready only ~2.6 s after its start and the
  node got its pod CIDR from the IPAM controller after ~2.4 s, because the
  controller-manager starts ~40 controllers at once beside them; then the
  status update waited ~0.5 s more for the client rate limit of the tab
  node (client-go 5/s, burst 10, used up by the poll for the pod CIDR).
  Now the tab node has the limits of the kubelet (50/s, burst 100), writes
  the first status while the VM starts (like the status manager of the
  kubelet), the scheduler starts first and the controller-manager waits
  for its `/readyz` (~0.3 s), and the controller-manager builds and runs
  the node IPAM controller before the others (patch.go): the pod CIDR comes
  ~0.1 s after its start. At the prompt, a pod starts after ~0.9
  instead of ~3 s.
  What is left: Go in Wasm returns to the JavaScript event loop only when
  no goroutine can run, so while the controller-manager starts (~2.2 s of
  CPU, ~0.3-2.4 s after the prompt) no message of a tab reaches the worker,
  and a command typed then waits. `--controller-start-interval=1s` (each
  controller starts 1-2 s after the informers) only moved that window:
  1.5 s after the prompt 1.25 -> 0.28 s, but 3 s after it 0.09 -> 0.80 s.
  Not kept. `--controller-start-interval=20ms` is kept: the controller
  manager sleeps 20-40 ms between two controllers, Go goes idle and the
  messages of the tabs get through, and all controllers still run ~1.2 s
  after the start: a first pod in the 1.5 s after the prompt came 0.4 to 0.5 s sooner.
- **The code of the first kubectl is compiled before it is typed**
  (`warm.go`, 2026-12-25): V8 compiles a Wasm function at its first call,
  and the first kubectl of a visit took ~100 ms longer than the
  second one (kubectl itself, validation and admission of a pod, the token
  of the service account). At the first key in a terminal, or when the pointer comes into it, the control
  plane runs `kubectl run` as a dry run on the server, asks for a
  token that nobody gets, and runs `kubectl get pods` and an `apply` as a dry run.
  Before each of the four it waits until Go is quiet, and it
  stops when a command line runs. What did not work: the same steps without the wait
  made a first visit slower (2341 -> 2523 ms), because the controllers
  still start then and Go has one thread.
  Until 2026-12-31 only a key started it, and without the `apply` the first
  `kubectl create -f` still took longer than the next.
  A warm-up by itself, once Go was idle for a second, was dropped (M4, 6 rounds): `create -f`
  82 -> 34 ms, first nginx pod 156 -> 132 ms, but each visit cost 0.2-0.4 s more CPU time (4-10 %), also for
  who only reads the page. Half of that is V8 compiling on other threads. A command 1.2 s after the prompt gained nothing.
  V8 has compilation hints for Wasm (which functions to compile early, on
  other threads), but Chrome 159 has them behind a flag.
- **The provisioner and the service controller start late** (`runControllers`), 8 s after the other
  controllers, or at the first write of a claim or of a Service of the type LoadBalancer (`FirstPut` of the etcd shim,
  2026-12-31). A LoadBalancer made at the prompt got its address after 8.5 s, now after 1.7 s (headless
  Chromium, 3 rounds).
- **Time to the prompt** (2026-11-14): the shared worker is busy all the
  time from the first chunk of the binary to the prompt; nothing waits on
  the network or a timer except the one-second `wait.Poll` of two hooks.
  Split of a first visit: BENCH.md. Now: OpenAPI specs are
  built on the first request (patch.go), those two hooks try at once,
  the addons skip client-side validation, the data segments of the
  binary (the heap snapshot) bypass the streaming compiler (`splitData` in
  `wasm.ts`, ~0.3 s), and GOGC is 400 during the boot (~0.1-0.25 s, +35
  MiB of memory). The prompt of a first visit came after 5.8 instead of 8.0 s. The cost moved: the
  first `kubectl apply` of a session takes ~1.15 s instead of ~0.15 s
  (it builds the v3 specs; not since 2026-12-25, see "kubectl apply does
  not read the OpenAPI documents"), the first `kubectl explain` ~0.33
  instead of ~0.13 s. Since Kubernetes 1.38 upstream builds the v2 specs on the
  first request itself (feature gate `OpenAPIV2LazyBuild`, on by default)
  and tries the two hooks at once, so patch.go keeps only the v3 part.
  What is left: `CreateServerChain`
  (storage and handlers of every resource), `NewConfig` (admission
  plugins, authorizers), the creation of the RBAC roles on a first
  visit (~1.4 s) and ~0.6-0.9 s of lazy compilation of the Wasm functions
  that the boot runs (`--no-wasm-lazy-compilation` made the apiserver
  part 0.6-0.9 s shorter, but the compile 2.9 s longer). Tried without
  gain: holding the first etcd snapshot back for 2 s (its encode is
  ~0.1 s before the prompt; a return visit then often found no
  snapshot). Not tried: a code cache of the compiled Wasm (needs the unpacked
  binary in Cache Storage, ~300 MB), shorter `/readyz` polling (each
  poll costs a request of the apiserver).
- **A first visit starts from a seed** (`k8s/tabernetes/seed.go`, since
  2026-11-14): the build (`k8s/snapshot.mjs`, after the heap snapshot)
  lets the binary go on in Node.js and boot the control plane (~5 s), and
  keeps the etcd data right after the addons, before the controllers ran,
  as the custom section `tabernetes.seed` of the binary (~165 KiB).
  `wasm.ts` hands it to Go as `globalThis.tabernetesSeed`; a visit without
  a saved cluster starts etcd from it, like a return visit, and skips the
  addons. It holds the bootstrap objects of kube-apiserver (RBAC,
  priority classes, flow control, namespaces, the kubernetes Service) and
  the addons, nothing of a visitor and no app. The PKI, tokens and
  kubeconfigs are not in it: every cluster makes its own. The ConfigMap
  `extension-apiserver-authentication` is left out (`etcdshim.Without`):
  kube-apiserver adds its CAs to the ones that are there, so the CA of the
  build would stay trusted. `loadSeed` sets the creation time and the
  times of the managed fields of every object to the time of the boot
  (`freshTimes`, ~10 ms for 220 objects): with the time of the build,
  `kubectl get ds -A` showed the age of the binary in a new cluster, also
  after `reboot`, and looked like a cluster that `forget` had not wiped.
  The seed must come from the same build (version and addons), else Go
  ignores it and boots as before. The prompt of a first visit came after 4.3 instead of 5.9 s. The pods are a bit slower because the command comes
  sooner after the start of the controller-manager (next point).
- **The controller-manager after the prompt**: the shared worker is busy
  for ~3 s after the prompt while the controllers start (CPU profile of the
  worker, 1 s buckets), and a command typed then waits for it. Go in Wasm
  returns to the event loop only when no goroutine can run. Tried
  (2026-11-14): a patched runtime (`go build -overlay`) that hands control
  back to JavaScript every 20 ms while goroutines still run (a pause with
  a timeout of 0 ms through a MessageChannel). The messages of the tab then
  reach Go at once, but kubectl still waits behind the goroutines of the
  controllers (no preemption): run -> start message 1.5 s after the prompt
  1023 -> 1007 ms, at the prompt 2690 -> 2403 ms, the prompt +100-300 ms
  (5 rounds). Not kept. What paid: the controllers share the client of
  the controller-manager (`--use-service-account-credentials=false`, the
  binding `tabernetes:kube-controller-manager` to `cluster-admin` in
  `addons/bootstrap.yaml`) instead of a service account, a token and a
  client with its own TLS connection each (~40): 1.5 s after the prompt, the first pod came 0.8 to
  1.3 s sooner. `kubectl get sa -n kube-system` no longer lists a service
  account per controller. Profiles of the worker over CDP overstate the
  console: with DevTools attached, `console.debug` of each log line looked
  like ~1 s; without it, no gain from dropping it (6 rounds).
- **An idle page** (2026-12-25): the shared worker woke up 215 times per
  second with nothing to do. Two causes: `WatchCacheStallResume`, on since
  Kubernetes 1.38, looks at the watches of every resource 10 times per
  second (a new watch also waits for that before its first event), and each
  work queue updates its metrics twice per second. The feature gate is off
  now, which is what 1.37 did (a watch that falls too far behind ends and
  the client starts again), and the metrics come every 30 s (patch.go).
  The shared worker takes 32 instead of 81 ms of CPU per second.
  Again on 2026-12-30, 79 -> 22 wake-ups per second, and ~25 -> ~11 ms
  (headless Chromium of the shared worker (headless Chromium on a cloud machine). patch.go lets the ~60 watch caches
  send their bookmarks together at the start of each second (each had its own
  timer; watches that start with a list wait for a bookmark, so not less often), and two
  controllers look for work once instead of 10 times per second (nodes to
  taint with NoExecute, volumes to attach). The leases of the etcd shim have one
  timer, for the next one that ends. Measured and dropped:
  - Only the watch streams of the shim that a write is for wake up. Each write
    wakes 63 streams for nothing, but with 900 writes in a minute the CPU time
    stayed within the noise (4 runs, ~60 of 8500 ms expected), and a watch that misses an
    event is worse.
  - A NetworkPolicy check of the pods only after relevant changes of a pod: one costs 45 µs,
    and 5 pods that start need 11.
  - An index of the pod IPs, endpoints without sorting, the newest etcd record
    without a search: 0.01 to 1 µs each (13 µs to sort 24 endpoints).
  - Fewer questions to the VMs for metrics and limits (2026-12-31). `/metrics` without them for pods without a claim: 12 -> 9 ms
    per scrape. An `emptyDir` without a limit left out of the check every 10 s: no difference with 5000 files.
- **The log of a second container goes to Go piece by piece on purpose** (2026-12-31): collected
  for 20 ms or 4 KiB, as the console is, 15 MB took 3.5 instead of 2.9 s and 4.7 instead of 4.0 s of CPU.
- **Half of the small pods started up to 0.1 s later than the others** (2026-12-27).
  Since 1.38 (`ConsistentGetFromCache`), kube-apiserver answers a Get, and the
  read before an update, from its watch cache, as lists before. It asks etcd for
  the revision and waits until the cache of the resource has seen it. When the
  last write was one of another resource, the cache needs a progress
  notification for that, and kube-apiserver asks for one every 100 ms at most.
  A pod that starts reads its ServiceAccount, node and ConfigMaps right after an
  event or a status was written. Our etcd sends the notification with its answer
  now (`tellCaches` in `etcdshim/store.go`). kube-apiserver counts these waits
  (`apiserver_watch_cache_read_wait_seconds` in `kubectl get --raw /metrics`).
  On an M4, 6 pods at once took 750 instead of 1263 ms.
  The first pod of a new visitor, the prompt, single kubectl commands, the CPU
  time and an idle cluster stay as they are. Tried and dropped:
  - The feature gate off gives the same times, but lists still wait. With 1
    instead of 100 ms in kube-apiserver the cluster does not start: all caches
    ask at once.
  - A turn for JavaScript every 5 ms while the garbage collector marks. When no
    goroutine can run, Go marks until all is done, and the messages of a pod wait
    for that. On a cloud machine the few pods that were still late were those that
    met a collection (3 of 18, by 0.1 to 0.2 s), and none was with this change.
    On the M4 it made no difference (a small pod 153 ms, 3 of 48 over 200 ms
    instead of 2), so it is not worth a change of the scheduler of Go.
- **Less CPU for kubectl and the controllers** (2026-12-25): sustained work
  (apply, get, describe and delete of 200 ConfigMaps, a shell loop) in
  headless Chromium costs 15-24 % less CPU and wall time than before (4
  series), and the browser has ~965 instead of 1020-1110 MiB after it. The
  parts:
  - The clients in the process call the handler of kube-apiserver without
    TLS and HTTP/2 (`transport/inprocess.go` in `k8s/_overlay`): these were
    20 % of the CPU of a boot and 11 % of the work (profile of a Linux
    build), now 1 %. The first request of a transport still goes over the
    network, which checks the certificate. Clients with a certificate stay
    there when the server asks for it (the kubelet of a tab does not).
  - exec, attach and port-forward need a connection, and had TLS twice for
    each byte: kubectl to kube-apiserver, and that to the kubelet of the tab.
    Both dial a listener without TLS now (`streaming/pkg/inprocess`). There is
    no check of the certificate on that way: kubectl asked for the pod before.
    A port-forward went from 18 to 122 MB/s. The input of exec (~5 MB/s) and the time of a short
    exec (~60 ms) are something else.
  - Every kubectl left ~0.7 MiB behind: cobra keeps the completion functions
    of the flags in a global map, and they point to the whole command
    (`ForgetCompletions`, tested by `TestKubectlLeavesNoMemory`). 40 kubectl
    left 29 MiB, now 1 MiB, and each collection had to scan them.
  - One garbage collection costs 0.3-0.5 s of CPU, and nothing else runs
    meanwhile. GOGC is 200 after the boot (400 during it), so there are half
    as many. With GOGC 100, two of the series gave 9 and 13 % instead of 19
    and 20 %. The old collector (`GOEXPERIMENT=nogreenteagc`) was not faster
    than Green Tea.
    The first one after the boot came after 10-30 MiB of commands, in some
    builds in the middle of the first `kubectl run`. Now it runs once the
    controllers have started and the worker is idle (`collectWhenIdle`), if
    there is no pod yet: the first pod came ~90 ms sooner. A command typed in
    that moment (~1.4 s after the prompt) waits ~80 ms.
  - `registerResourceHandlers` was one function of 130 KB of Wasm that only
    runs at the start. V8 took it for hot and spent 0.3-0.7 s of CPU on it.
    patch.go makes a function per verb of it (`splitVerbs`).
  - The schemas of all types for the type check of a
    ValidatingAdmissionPolicy are built when there is one (7 MiB).
  - Not kept: no inlining (`-gcflags=all=-l`, 2 MB less to download, but
    `get -o yaml` 27-33 % slower), and PGO with a CPU profile of a Linux
    build (there is no profiler for Go in Wasm). With the default budget the
    prompt came 0.3 s later (larger functions, 1.1 s more of TurboFan); with
    `-d=pgoinlinecdfthreshold=80` it did not, but three series of kubectl
    work gave +7, -9 and +1 % CPU.

- **What a start of a pod waited for in Go** (2026-12-30), from timestamps in kubectl, the control plane and the
  workers, on the M4 (numbers in [BENCH.md](BENCH.md)):
  - Code that was not in `hot.txt`: 12-26 ms for each part, twice in the first `kubectl create -f`, and once for a
    pod whose command has a `$`. `FIRST` in `train.mjs` has such a pod now, and `LATER` one with most fields.
  - Each kubectl read and parsed the ~25 files of its discovery cache, half of the Go time of a `kubectl get`. The
    commands share one process, so `disk/parsed.go` in `k8s/_overlay` keeps what they say until a file changes
    (time or size). Nobody may change these lists, as with the memory cache of client-go. Kubectl also
    looked through the PATH for plugins each time, which cannot run here.
  - One garbage collection, 65-90 ms, almost all of it idle marking: Go returns to JavaScript only when it is
    done, so the messages of the pod wait. The slow Redis starts of `mise run bench` were that. Less garbage
    of kubectl moves it to another pod of the suite (Python), it does not go away.
    Tried and dropped: later collections in a quiet moment too, once half of the garbage is there (headless Chromium
    in the cloud, 2.5 s between the pods, 4 rounds). With cheaper kubectls the collection hit only 1 of 12 short
    starts anyway, and there were 17 instead of 12 collections.

- **Waits and requests that the tab node and the proxy did not need** (2027-01-01, headless Chromium on a cloud
  machine, numbers in [BENCH.md](BENCH.md)):
  - A connection of `proxy` or `cluster.fetch` to a name read all Ingresses, HTTPRoutes and Gateways. The three
    requests take 1.4 ms, but the client may send 50 per second: after the first ~100 connections each one waited 60 ms.
    Now they are kept until one of them is written (`routeCache` in `proxy.go`). The etcd shim tells that
    (`Written`; the CRDs count too), so a new Ingress counts at once, without a watch and without a time to live.
    Not done: connections that stay open (`DisableKeepAlives`). A whole request takes 1.6 ms, so they can save less than that,
    and they would have to end with their pod or port-forward.
  - The tab node looked every 100 ms whether it has a pod CIDR, and always waited once: it asked about the node as it was
    before the status went out. A watch from that version on tells it (`waitPodCIDR`). The informer of the node IPAM
    controller is in sync before the controller asks (0.2 ms), so there is nothing to patch.
  - `cache.WaitForCacheSync` looks every 100 ms, `WaitForCacheSyncWithContext` of an informer factory does not wait
    longer than needed. The informers of the pod network take ~10 ms. Mostly they start 2 s after the first pod, before anybody
    asks, so the first DNS query gains only when it comes sooner.
  - A status of a pod was a read and a write. Now it starts from the newest pod that the node has seen, from its
    informer or from the last answer (`newest` in `tabpod.go`), and reads the pod only after a conflict. So the resource version
    must go along: a write without one would undo what others wrote. After the last init container the same
    status went out twice, and the containers waited for it.
- **Waits of Kubernetes that one process does not need** (2027-01-01, ideas of Codex, headless Chromium, cloud,
  3 rounds, ms; `k8s/patch.go`, `kubectl.go`, `main.go`):

  | | Before | Now |
  | --- | --- | --- |
  | `kubectl delete -f` of 60 objects | 10170 | 190 |
  | `kubectl delete namespace`, empty | 5090 | 600 |
  | The same with an nginx Deployment | 10150 | 860 |
  | The same with a pod that needs 3 s to end | 10190 | 4460 |
  | The same with a pod that ignores SIGTERM (30 s) | 42140 | 32440 |
  | A Job, from the end of its pod to Complete | 890 | 30 |
  | `kubectl wait` for 5 pods that are Ready | 530 | 30 |
  | `kubectl logs -f` right after `kubectl run` | 1060 | 150 |

  - The dynamic client of kubectl had the 5 requests per second of client-go, and `delete` asks once per object.
  - The namespace controller waits 5 s before it empties a namespace, for the other API servers and etcd members of
    a cluster. 500 ms are left for requests that are under way: admission asks the storage as soon as a namespace
    is deleted. 12 deletes while six clients created ConfigMaps without a break left nothing behind.
    **Do not shorten only this wait**: while pods end, the controller looks again after half of their grace
    period, and with a shorter first look a pod that needs 3 s to end took 17.2 s instead of 10.2 s. So it
    also looks after 250 ms, 500 ms, 1 s and so on.
  - `SyncJobBatchPeriod` of the Job controller is 100 ms for all pod events. Nothing depends on the larger one but the
    number of syncs of large Jobs, and a tab has 8 pods. The backoff of failed pods stays.
  - `UntilWithSync` of client-go polled its informer every 100 ms, per object.
  - `kubectl logs -f` asks a container that still starts every 100 ms and not every second, and prints the error
    once per second as before. 15 to 20 ms of CPU per second meanwhile, for at most the 20 s of
    `--pod-running-timeout`. Not done: a message from the kubelet of the tab, which would not help with real nodes.

- **No method is called by its name** (2026-12-25): while one reachable
  function does that, the linker keeps every exported method of every type.
  The only one was in text/template (`{{.Method}}`), which none of our
  templates uses: kubectl gives its templates functions, and
  `-o go-template` gets plain maps. `dropMethodsByName` in patch.go takes
  the call out with a build overlay of the standard library, and build.sh
  fails when a new one comes in (`-dumpdep` marks it `<ReflectMethod>`).
  With Go 1.28rc1 the binary is 278 -> 228 MB before the heap snapshot, and
  `tabernetes.wasm.zst` 28.2 -> 25.2 MB. Headless Chromium, files from the
  same machine, 6-7 alternating rounds: prompt, pods and CPU time do not
  change beyond the noise (first visit 5.6 s, return visit 4.7 s), so the
  gain is the download.
  The output of `--help` of all kubectl commands, `explain`, `describe` and
  the templates was the same before and after.
- **The page starts with a third of the code** (`k8s/train.mjs`, `k8s/split.mjs`,
  `k8s/pack.mjs`, `k8s/_runtime`, `web/src/coldparts.ts`, 2026-12-26): of
  131750 functions, 23500 run on a first visit with the usual commands. Their
  names are in `k8s/hot.txt`, and the build moves the others into nine Wasm
  modules at the end of `tabernetes.wasm.zst`. The page starts after 18 of 27
  MB, and compiles 162 instead of 247 MB.
  `mise run train` writes `hot.txt`: it runs the binary in Node.js with a
  stand-in for the pod runtime, and asks V8 which functions it has compiled
  (`%IsUncompiledWasmFunction`; V8 compiles a function when it first runs). That
  takes 76 s, so it is no step of the build (Joe: 75 s of every build for 2 s of
  the start is a bad trade). Run it after an update of Kubernetes, the build
  says how many of the names are gone. A function that is missing in the list
  costs time at its first use, nothing breaks.
  Before the prompt it costs most: a part is 10 MB of code, and a slow link
  waits for nearly the whole download. 17 commits after the first list, four
  functions out of 34 new ones did that. So every build runs up to the first pod
  (5 s, `QUICK` in `train.mjs`) and adds what is not in the list. It also fails
  when the control plane cannot start a pod.
  It does not start from a saved cluster, so new code for a return visit (`dropOldNodes`) needs its names by hand:
  two missing ones cost 0.6 s of each such start (2026-12-29).
  How it works: Go keeps the stack of a goroutine in the linear memory, and
  calls through one table, so a function can live in another module that
  imports the memory, the table and the globals. A stub stands in for a
  function that was moved. Until its module is there, the stub parks the
  goroutine (`coldpark`), and once Go is idle, `coldCode` in `wasm.ts` loads
  the module that `want` names. An event of the page wakes the goroutines,
  which call again.
  Part 1 has what the second list of `train.mjs` ran (less usual commands), the
  others have the rest in the order of the linker, 10 MB each. One module for
  all took ~1 s and 3 s of CPU to load, and one per package would be hundreds.
  Rules: what the runtime calls while it cannot park must be in the first
  module (`ALWAYS` in `hot.mjs`; else "cold function called while the
  goroutine cannot wait"). After a hibernation, a goroutine may return into
  the middle of a function that is not loaded: its results are on the stack
  without a map for the garbage collector, so such a stack is scanned
  conservatively. A function that JavaScript calls (`js.FuncOf`) and that waits for a part returns
  `undefined`: the first `help` of a visit failed (2026-12-27). What may call cold code
  returns a `promise`. A command that many visitors type belongs into `FIRST` of
  `train.mjs`: the console says which function loads a part
  (`tabernetes: function N loads part P`, debug level; `functionNames` of
  `wasmbin.mjs` has its name, from the binary before `split.mjs`).
  The stand-in for the pods answers `exec`, `attach` and port 80 since
  2026-12-27. Before, the first `kubectl exec -it` of a visit loaded five parts
  one after the other: 625 instead of 160 ms to the prompt of the container, and
  1.3 instead of 0.35 s of CPU (headless Chromium, 4 cloud cores, 4 rounds). In
  Firefox, the size of the terminal came too late because of that. What runs
  depends on the order of events, for example in the queue of the scheduler, so a
  training keeps what was in the lists, and a name can be added by hand. The
  first nginx pod does not start sooner with the new list: it loaded a part too,
  but only for the `wget` that waited for it.
- **The tables of Go about cold code come after the prompt** (`k8s/gotables.mjs`,
  `coldTables` in `k8s/patch.go`, part 0 of `split.mjs`, 2026-12-26): once the
  cold code was out of the first module, half of its 162 MB were the tables about
  all functions: names, lines and pointer maps (38 MB) and `findfunctab` (43 MB).
  Now it has them only for the functions in it, and for the names that the start
  looks up (`named` in `train.mjs`: client-go and go-restful ask `FuncForPC` for
  the names of handlers; without them the prompt waited for part 0). `wasm.ts`
  loads part 0 as soon as it is there, and before any other part, so a cold
  function never runs without its tables. Until then its frame can only be the
  one on top of a parked goroutine: the unwinder skips it, and the stack is
  scanned conservatively. `FuncForPC` waits. `findfunctab` (nearly all of it
  padding, because a PC on Wasm has the number of the function in its high bits)
  is gone from the memory: the number is the index into `ftab`. The page starts
  after 14.0 instead of 17.9 MB, and the first module has 111 instead of 162 MB;
  the whole file is 27.6 MB.
  At 50 Mbit/s, the prompt came after 4.9 instead of 6.1 s (M4, both changes).
- **kube-apiserver calls the etcd shim without gRPC**
  (`etcdshim/client.go`, `factory/inprocess.go` in `k8s/_overlay`,
  2026-11-14): the storage of kube-apiserver made one etcd client with its
  own gRPC connection per resource, and every request went through HTTP/2
  framing and protobuf both ways over the in-memory network: ~0.5 s of the
  ~4.4 s of CPU of the shared worker to the prompt (CPU profile of the
  worker from its start; under `syscall.Write` the profile shows nested
  resumes of Go, not the console). Now `factory.InProcessClient` gives it
  clients that call the shim like `v3client` of an embedded etcd (the
  adapters of `grpcproxy/adapter`). Writes are copied (`copyWrites`),
  answers hold the records of the store, which never change. The gRPC
  server still listens on 2379. The prompt came ~0.5 s sooner.
- **More of the OpenAPI work on the first request** (patch.go,
  2026-11-14): apiextensions-apiserver and the kube-aggregator still built
  their OpenAPI v2 spec at boot (~0.15 s); patch.go made them lazy until
  Kubernetes 1.38 did the same upstream (`OpenAPIV2LazyBuild`). `GetOpenAPIDefinitions` of the generated files was one
  function with a map literal of 1500 entries; it is now a loop over two
  tables that package init fills (so the heap snapshot holds them). Most
  of what is left of it (~0.1 s) is V8 compiling the 1500 `schema_*`
  functions on their first call, which kube-apiserver needs at boot for
  the type converter of managed fields. The prompt came 0.1 to 0.2 s sooner.
  Tested: `kubectl explain`, `/openapi/v2` and `/openapi/v3`, and a CRD
  that appears in `/openapi/v2` and in `kubectl explain`.
- **kubectl apply does not read the OpenAPI documents** (2026-12-25,
  `handler3/builtin.go` and `openapi3/shared.go` in `k8s/_overlay`):
  `kubectl apply` and `create` ask `/openapi/v3` whether the server knows
  field validation, and `apply` takes the merge keys from there. That
  document names every group version by the hash of its spec, so the first
  apply built, marshalled and hashed all 24 of them, and every kubectl then
  parsed the ones it needed (core/v1 is 1.6 MB of JSON): all of its CPU time in
  a native profile. The specs of the built-in types depend on the binary only,
  so they are named by its version (`?hash=v1.38.0`, without the headers that
  let a client cache them for good), and kubectl takes the spec from the
  memory of kube-apiserver, one index per group version for the process.
  Custom resources keep their hashes, and what they need is parsed once.
  Compared for all group versions: the index and the merge keys from memory
  and from the JSON are the same. The first apply of a tab took 445 instead of 1436 ms.
  `kubectl explain` still reads the JSON.
- **JSON strings eight bytes at a time: dropped** (Joe, 2027-01-01: not worth a patch of our own). A `kubectl apply` of
  large CRDs spends 15 % of its CPU time on the text of JSON strings. The decoder of Kubernetes (`sigs.k8s.io/json`)
  calls a function of its scanner for each byte and reads a string three times, and the `encoding/json` of Go goes byte
  by byte as well. With the arithmetic of 64-bit words in both (11 places in 4 files), the CRDs of the Gateway API
  (470 KB) took on the M4 in Chrome: first apply 580 -> 544 ms, the same once more 216 -> 176, `get -o yaml`
  307 -> 278, `get -o json` 40 -> 27, `delete` 694 -> 625 (8 rounds, two builds per side). Small commands and the
  prompt stayed the same. About three quarters of it come from the decoder of Kubernetes (CPU profile). The places were
  the same in all versions since 2021, those of Go since 1.25, so a change for upstream would be the way to get it.
  Also dropped: SIMD. The package `simd/archsimd` of Go works on Wasm, in 1.28 without a GOEXPERIMENT, but the strings
  have only 4 % of the time left by then, and it saved less than 1 % more. The string functions of Go with SIMD in its
  assembler were 2 to 9 times as fast, but they have 1 % of the CPU time of `kubectl` work and 0.2 % of the start.
