# AGENTS.md of node

Notes for agents and humans who change the node image, its agent, or how a node joins. The rules of the repository and the decisions that concern
all of it are in the [AGENTS.md](../AGENTS.md) at its root. Read this before you change or measure
something here, and add what you learn to it in the same pull request. Paths start at the root of
the repository. How to measure, and the results, are in [BENCH.md](BENCH.md); here is only the number that
decided something.

## Join over WebRTC

- **Node join over WebRTC** with copy and paste signaling and STUN, one UDP mux per
  node. The node runs without `--privileged`: the agent re-execs into
  user/mount/net/cgroup namespaces, pasta (built from passt.top at the fixed
  commit `6aa4f88`, no Renovate on purpose) for the network,
  `KubeletInUserNamespace`. Keep `VOLUME /var/lib/containerd`.
  A `--tmpfs` variant for containerd was discussed and not wanted.
- **Paired nodes** (`join --keep`, 2026-11-12): signaling through an ntfy
  relay (`https://ntfy.sh` by default, it sends CORS), sealed with AES-GCM
  and a key per node, so a node on a server needs no open port and comes
  back after a reload. Chosen over an HTTPS endpoint in the agent (every
  visitor would need a reachable URL with TLS). The pairing is a Secret in
  kube-system; `dropNode` and `dropOldNodes` skip paired nodes. After a
  hibernation the worker calls `restoreNode` again: the old `open`
  functions are dead stand-ins. Tested with a fake ntfy (POST, `/json`,
  `/sse`, `since=`) and the agent with `--no-kubelet`; a sealed offer is
  ~700 bytes (ntfy.sh takes 4096). `join --kubectl` uses the same pairing
  (kind `kubectl`, no node, no IP) for a kubectl outside the browser; the
  agent prints the kubeconfig on stdout and logs on stderr, on Joe's wish.
  Tested with a real kubectl v1.37.2 (get, create, auth whoami, after a
  reload). The agent opens a data channel per TCP connection
  (`node/agent/apiconn.go`, 2026-12-26). In Chrome, one of ~8000 channels that
  the other side opened stays in the state "connecting" for good and cannot
  send: the tab closes it, and the agent sends the start of the connection
  again on a new one. And pion never uses the ID of a closed channel again, so
  after 32767 connections there was none: the agent picks the IDs in turn.

## A node in Docker

- **A node in Docker has a test**: `e2e/docker.cjs`, which the CI runs. It
  needs a host with cgroup v2. In a cloud sandbox with v1 the node joins, but no pod starts.
- **`hostPID` in the user namespace** (`kubectl debug node`, 2026-12-29): `runc.go` binds the `/proc` of the node and
  drops the PID namespace from the spec, because the one of Docker belongs to another user namespace: `mount` of a new
  proc and `setns` both end with EPERM. A PID namespace for the whole node would allow both, but the agent in it cannot move
  the outer agent and pasta out of the root cgroup (`setupCgroups`), since it does not see their PIDs. What runc does in
  such a namespace can be tried without Docker: `unshare -r -m -n -C -u -i runc run` with a spec without cgroups.
- **The nodes have 100.80.0.x, not 10.0.0.x** (Joe, 2026-12-27): a node has its IP and that of the
  kube-apiserver on `lo`. 10.0.0.2 is the DNS server of many VPCs of AWS (also of some runners of
  GitHub) and 10.0.0.1 the router of many homes, so a node there asked itself for DNS and every
  pull failed. The event says `not found`, because containerd prefers the 404 of our image mirror
  to the error of DNS; the real one is in `/var/log/containerd.log`. A DNS server on loopback
  (Docker networks that the user created) goes through pasta (`forwardDNS`).

- **No bridge between the pods** (`ptp` in `addons/flannel.yaml`, 2026-12-29): with the default of flannel, a
  Service whose pod is on the same node needs `br_netfilter`, or the answer goes past the rules of kube-proxy.
  Linux removes that module in 2027, and 7.4, 7.3.11 and 6.18.71 already have none in a user namespace, so in
  this node. flannel v0.28.10 ended there (tried in a user namespace on our 7.3.11 kernel), v0.29.0 only warns.
  With `ptp`, the kernel routes between the pods. `docker.cjs` runs without the module in the CI.
  - A saved cluster gets the new addons, but its paired nodes keep their old image, which has no `ptp`. So the init
    container `install-cni` writes a configuration with the bridge there.
  - An address of the node's subnet that no pod has goes to the default gateway now. In a tab, the page refuses it
    (`outbound` in `nodenet.go`). Traced in the code, not measured.
- **iptables until Kubernetes 1.40** (2026-12-29): kube-proxy and flannel on nftables work with `join --here`, but
  gain nothing. Kubernetes 1.40 makes nftables the default of kube-proxy; until then nodes show the rules that people
  know from other clusters. Headless Chromium in the cloud, 4 alternating rounds, means of iptables / nftables: node
  Ready 4.4 / 4.3 s, a Service answers after 13.0 / 12.3 s, CPU time until then 34.3 / 33.4 s, idle 194 / 200 ms per
  second. Not tried in Docker, where the kernel of the host needs nftables.
  - The switch: `mode: nftables` in `addons/kube-proxy.yaml` and `"EnableNFTables": true` in `addons/flannel.yaml`.
    kube-proxy also needs `nodePortAddresses: ["0.0.0.0/0"]`, or a pod gets no NodePort at the address of its gateway.
    `node.cjs` passes with all three. The feature gate `NFTablesProxyMode` of older guides is gone.
  - flannel v0.29.0 calls it experimental, and does not put back rules that somebody deleted: the check of
    `--iptables-resync` is only in its iptables code.
  - NetworkPolicies are the same in both. `nft list ruleset`: kube-proxy translates the address of a Service at
    `dstnat` (-100), kube-network-policies looks at `srcnat - 5` (95), masquerading is at `srcnat` (100). So a policy
    sees the pod behind the Service, and the client before it is hidden. Only the NodePort of another node hides the
    client, as in every cluster: a policy blocks also a pod that it allows.

- **Volumes of a node in Docker** (`addons/local-path-storage.yaml`, 2026-12-31): Joe wanted the local-path-provisioner of
  Rancher, as a DaemonSet for these nodes only. A Deployment would have a Pending pod in every cluster without one.
  - **One copy works at a time** (`leader.go`, Joe, 2026-12-31): upstream has the leader election off in its code, and its image has no shell. So the
    agent of the node is the entry of the container (a `hostPath`): it waits for a Lease and runs the provisioner while its pod has it.
    Before, every copy worked on every claim: 2 of 4 claims in the CI had a `ProvisioningFailed` event although they were bound.
  - The provisioner deletes a directory when it cannot create the PV for 40 seconds, without a look whether another copy made the PV. So a copy
    without a connection ends after 18 seconds, and the next one starts after 30. The Lease of a pod that is deleted is free at once: its token
    ends with it, at most 10 seconds later. So nobody waits after a reload.
    A watch of the Lease would save up to these 10 seconds for a claim made just when the node of the leader leaves. Not built:
    each waiting copy would keep a watch open, and it needs one more permission.
  - The images of v3.3.0 set the label, but have no `tabernetes leader`: the pod ends again and again on a paired node of that release.
  - The token of the provisioner may create pods on every node, and it is on each Docker node, not on one as upstream.
  - The PV has only the name of its node. After a reload, the names start again at node-1, also for `join --here`.
  - The label `tabernetes.dev/node-type=docker` comes from the kubelet (`main.go`). `allowedTopologies` of the StorageClass has it too:
    without that, the scheduler may give a claim to a tab, where a `hostPath` is an empty directory.
  - No probes: a copy that waits does not answer, and `/ready` lists five kinds of objects each time, on the one thread of the control plane.
  - Its images are not in the node image, because `join --here` would download them too.

## The pods of a node in Docker and those in browsers

- **Plain IP packets over a data channel** (`podnet.go`, `web/src/nodepods.ts`; Joe, 2026-12-29). Not VXLAN: the tabs have no flannel, so the page
  would have to pack and unpack it for them. Not IPIP: pasta does not pass it, so the nodes in Docker would lose each other.
- The agent has a TUN device with the routes `10.244.0.0/16` and `100.80.0.0/23`. flannel has a longer prefix for each node that it knows,
  so the nodes in Docker keep their VXLAN.
- **flannel also has routes for the nodes of `join --here`**, whose VXLAN address (100.80.0.x) exists in the browser only. The kernel sends
  VXLAN out of `eth0` whatever the routes say. So the agent looks into the FDB of `flannel.1` and takes the network of such a node with two /25
  routes, which win over the /24. In the other direction, the worker of the node in the tab unpacks the VXLAN packets for
  a node in Docker (`unpacked` in `ntab/nodenet.ts`).
- Node to node (`100.80.0.x`) uses the BroadcastChannel of the nodes in the tab. Their kernels leave the checksums and the cutting of large TCP segments
  to the host, and between two of them nobody misses that. So `#sendWhole` in `nodepods.ts` does it for the kernel here. Ping works without it, which hid the bug.
- The channel is reliable and ordered: an outage then costs open connections nothing but time, as with other browsers. When it is full, packets get lost,
  which is how TCP in the pods learns the speed. At most 1 MiB waits in the page: more only makes every packet late.
  TCP leaves room in the queues for UDP and ping (five downloads at once: 1 of 180 large pings lost -> 0 of 180).
- **The MTU of the TUN device is 32000**, not the 1450 of flannel: the pods here have 65470, from pasta. With 1450, a pod had to learn the smaller MTU for each address,
  and its first datagram of 4000 bytes got lost each time (`nodes.cjs`). TCP keeps to the MSS of the other side anyway.
- **What the page may send** (`incoming`): only to the pods of the node and to the node, never something that the kernel would route on, to the
  internet or the LAN. No IP options (source routes). With the network of the host (`--network host` and `--privileged`) not to the node either, because its
  addresses are those of the host there. The browsers of other people (`join --remote`) send packets this way, too.
- **The VXLAN port of the node is closed to the page** (`forNode`): the kernel unpacks what comes there and routes the packet inside anywhere, so
  a pod in a browser got UDP to the LAN with it (found in the review, 2026-12-29).
- **`rp_filter` of `flannel.1` is 1**, and `all` is 0: another container on the Docker network could send a packet with VXLAN as a pod
  of this node, and the page trusts that address. With 2, the value of Ubuntu that a new network namespace takes over, it got through. With
  the network of the host, `all` stays as it is.
- **Who sends a packet** is checked in the page: each end of a link knows the addresses of the other one (`from` of a peer, set by Go, `sentBy` in
  `ctab/links.ts`), as Go sees the first packet of a flow only. The NetworkPolicies of the node trust the address.
- The routes stay without a tab, so that open connections wait for it. An address of the own subnet without a pod is `unreachable`.
- Headless Chromium in the cloud, the agent beside it without a kubelet: 45 MB/s in each direction, ping 1.4 to 1.8 ms, a new HTTP connection
  2 to 3.5 ms. A transfer went on when the tab that carried it closed.
- Test: `e2e/docker.cjs` (CI), and with all kinds of nodes `e2e/nodes.cjs` with `DOCKER_IMAGE`.

## A node in the tab

- **A real node in the tab** (`join --here`, `vmnode.ts`, `nodeNetwork` in
  `podworker.ts`, `node/agent/vm.go`, 2026-12-25): Joe wants the full stack in
  a browser for educational purposes, slow is fine. The unmodified node image
  runs like a pod (same worker, init and host code) on a second, larger
  kernel (`arch/wasm/configs/node.config` in `jkroepke/linux`, 9.3 instead of
  4.7 MB), so that the first pod does not pay for it. No WebRTC: the worker
  claims 100.80.0.1:6443, connects to port 10250, and IP packets between nodes
  go over a BroadcastChannel per cluster. Packets to tab pods go through the `Router` of the
  worker (`nodenet.go` in `k8s/AGENTS.md`). Numbers and what does not fit:
  `vm/AGENTS.md`, "A real node". Test:
  `e2e/node.cjs`, with tab pods `nodes.cjs`. The page cannot pull from ghcr.io (no
  CORS), so the node image needs a mirror (the entry `ghcr.io` of `data-registry`). A
  built-in of the terminal cannot run a command line with `exec` while it runs
  in the shell of the shared worker (it waits forever), so the agent logs
  "is Ready" and `join --here` waits for that. The images that the node image
  brings, `crictl` and `runc` are its last layers, and the node starts before the page has them
  (label `io.tabernetes.late-layers`): keep them last in `node/Dockerfile`. All files that the build downloads get the same
  time (`touch` there): v3.3.0 had the add-ons of v3.2.0 with new times, so who had the image loaded 109 MB again. crun starts the containers, because runc
  is a large Go program and takes three times as long on the emulated CPU (2026-12-27). containerd takes
  every layer from the image store of the page (`node/agent/snapshots.go`, 2026-12-27): before, all images
  were in the memory of the VM. The agent does ahead what the kubelet and flannel would wait for
  ("The start of a node" in `vm/AGENTS.md`, 2026-12-27).
- **PersistentVolumeClaims on such a node** (Joe, 2026-12-31): the agent is a CSI node plugin (`csi.go`,
  `opfs.tabernetes.dev`), so the unmodified kubelet mounts, shares and unmounts, sets the `fsGroup`, and its driver
  registration labels the node (`topology.opfs.tabernetes.dev/tab`), which the affinity of the PVs asks for. gRPC is
  written by hand. It asks the page for a volume over HTTP (`ntab/nodevolumes.ts`) and mounts the
  tabfs that it gets, `export` as in a ctab pod. The exclusive handles of OPFS are the fence between nodes and tabs.
  - The page takes such a request only with a signature by the key from the environment of the agent
    (`TABERNETES_VOLUMES`), because every pod can reach the address. The key itself is never sent, and a number counts once:
    a pod with `hostNetwork` can read eth0. Only `join --here` in the browser of the cluster gives a key: a Docker node or
    `join --remote` gets no driver and no label.
  - An unstage is syncfs, umount, then the last save of the page. If that fails, the volume stays and the
    kubelet asks again, until the claim is gone: then the provisioner tells the node to drop it (`onRemoveVolume`), else
    nobody could make room in a full storage. The pods get the event `VolumeSaveFailed` from the control plane. A mount of a pod is not in the mount namespace of init, so init syncs it
    through `/proc/<pid>/root` (`syncfs`).
  - fsync does not wait for OPFS, as in ctab pods: a closed tab loses up to 3 s.

- **Several CPUs for a real node, and for pods that ask for them** (2026-12-26,
  "Several CPUs" in `vm/AGENTS.md`): a node has one per core of the
  computer, at most 4, and 4 GiB; a pod has the whole cores of its CPU limit, at
  most 8 (`podCPUs`). `join --here --cpus 8` gives a node more: on an M4, 8
  instead of 4 make programs with 8 busy threads 1.2 to 1.4 times as fast, but
  cost every node 270 MiB of the browser and more CPU time while it is idle, so
  it is no default. Joe wants the most CPU and memory for arm64 containers and
  the real kubelet, but no slower first pods. With several CPUs the first pod of a
  tab takes 425 instead of 345 ms (M4), so a pod without such a limit keeps the
  kernel for one. Workers can share memory only in an isolated page, so these machines
  run in a frame with `Document-Isolation-Policy` that the service worker of
  `proxy` serves (`ctab/isolated.ts`): Chrome and Edge. The policy of the page
  has to allow the frame (`frame-src 'self'`), and on an Arm computer that is no
  Mac and has no Windows, the page cannot know whether several CPUs are safe: one
  CPU there, as in Firefox and Safari. The kernel of the fork,
  `vm/smp.mjs`, the emulator and the host code change together.

## A node as the gateway of the pods

- **A gateway for the pods in the tabs** (Joe, 2026-12-28: a node with Docker should be
  the gateway too, on by itself after the join): `gateway.go` runs the sessions of
  `backend/gateway/` over data channels `gateway`, one per pod. The page says hello first: Chromium lost a message that the
  agent sent right when the channel opened (2 of 24). The hello comes again every 30 s, because a tab that relays a
  channel can close without a word. Private networks stay closed, `-gateway-allow` opens them. The page side is
  `ctab/nodegateway.ts`. It has about half the speed of the WebSocket of `backend/`.
- With several nodes, a pod keeps the one it has until that is gone (`docker.cjs`, `nodegateway.cjs`). After a clean
  stop the next connection works at once. After `SIGKILL` it takes 17-18 s in Chromium (cloud, 2026-12-28): that is
  when WebRTC reports `failed`, and there is no faster sign that is also safe for a short loss of the network.

## A node as the mirror of the registries

- **A connected node gets images for the page** (Joe, 2026-12-29): by default after the mirrors of the
  page, `outgoing.images` of `createCluster` changes that. `mirror.go` runs `backend/mirror/` for all registries (`mirror.Open`), with the
  rules of the gateway in its dialer, which look at the address after DNS: a name, a redirect or a token server is no way into a private network.
- One data channel `mirror` per request (`vm/api/overport.ts`), so that the worker of a layer gets a port of its own, and the page
  reads each layer at its own speed: at most 4 MiB are ahead. TLS over the gateway was no option: a page would need TLS in JavaScript.
- The answer to the hello of the gateway has a byte behind it with what the agent can do. An older agent has none, and a page asks it for no image.
- When the node does not give a manifest or a blob, the next in the list gets the request: the mirror, or the registry itself. Not after a 404 for a manifest.
- A port is for one request. The worker of a layer asks for it when it needs it: one that is made ahead stays open when another pod unpacked the layer meanwhile.
- Debian nginx (62 MB) from a registry on the same machine: 2.3 to 3.0 s, over `fetch()` 1.1 to 1.2 s (headless Chromium, cloud,
  2 rounds, 2026-12-29). A real registry is mostly slower than both.
- Not there: charts of `helm` from OCI registries still need a mirror of the page.

## Gotchas

- **The agent is PID 1 and reaps orphans** (`reap.go`, 2026-12-30): the shim of containerd starts itself again and its parent
  ends, so each pod that ended left a zombie, 639 after 640 pods. They cost no CPU that could be measured. The reaper
  must not take the exit codes that `exec.Cmd` waits for: start every process of the agent with `startOwn`.
- containerd registry pulls are HTTP/1.1 only. Pulls stalled on Docker
  Desktop/WSL2 (bytes stop arriving in the netns; not pasta, not containerd).
  Mitigations in place: `use_local_image_pull = true`, pull progress timeout
  20 s, and preloaded system images in the node image (an OCI layout served by
  `node/agent/imagemirror.go`). To debug a hang: `kill -USR1` containerd via
  `/proc` (the image has no `kill`/procps) and read the goroutine dump in
  `/var/log/containerd.log`; the agent restarts a killed containerd.
- What the stall investigation (2026-11-08) proved, so nobody repeats it:
  the goroutine dump showed a fetch blocked in a TLS read for 13 min, so no
  bytes reached the netns. A newer pasta and a CONNECT proxy with a native
  socket (tried, then reverted) both still stalled, so pasta is not the cause.
  pasta answers TCP keepalives locally, so a dead upstream connection never
  dies; only the timeout helps. The CRI transfer service counts a layer as
  active only after its first progress, so the plain progress timeout did
  not fire; `use_local_image_pull` counts every HTTP request. 20 s, not 10 s,
  because of TCP retransmit backoff. `serializeImagePulls` stays `false`:
  serial pulls plus back-off made the start take ~3 min. Parked alternatives:
  Netavark (Podman only), RootlessKit (same as `userns.go`),
  gvisor-tap-vsock, bypass4netns.
- **pasta needs `-a`** (2026-12-29). Without it, pasta forwards new flows to the source address that it saw last from the
  node (`addr_seen`). A pod that sends to a tab pod has no route and is not masqueraded (flannel leaves 10.244.0.0/16
  alone), so its packet leaves `eth0` with the IP of the pod, and VXLAN flows of other nodes that start then go to
  that pod. TCP came through with a retry (a new hash, so another source port of VXLAN), a UDP flow never did: 5 and 9 of
  64 between two nodes, 0 of 256 with `-a`.
- **When the way to a Docker node breaks** (2026-12-29, GitHub runner, one node of `join`, one of `join --keep`, TCP, UDP
  and ping between all pods):
  - Pods of two Docker nodes do not notice that the browser is away. A paused node is back within 0.1 s, with its connections.
  - `join`: a cut of 8 s is over after 9 s and open connections go on. After 16.5 s the node is out for good.
  - `join --keep`: the tab offers the same connection again with an ICE restart (`restart` in `web/src/join.ts`, `peerOf` in
    `node/agent/main.go`), and both sides keep it for 5 minutes (Joe, 2026-12-29). Before, it dialed anew as soon as the connection was
    `disconnected`, and open connections from the browser broke after 7 to 11 s. Now all data of the open TCP connections
    arrived after cuts of 8, 40, 100 and 130 s and a pause of 40 s, 0.1 to 2.5 s after the end, or 13 s if the relay was away for 100 s too. A
    tab that was there before the node joined does the same. The node answers 13 s after `docker restart`, 4 s after a reload of the page.
  - Each side knows the connection by the fingerprint of the other certificate, which is new for each connection. So an older node image
    makes a new connection, and an older page gets one.
  - The offer of an ICE restart needs `gatheringComplete(…, again)`: the state is still `complete` in Chromium, and without waiting it had no
    addresses. The tests did not show it, because there the browser reaches the port of the node by itself.
  - Firefox closes the data channels when a connection fails, about 20 s after the cut. Then it dials anew.
  - SCTP waits up to 60 s between two tries (`SetSCTPRTOMax`: 5 s), and the stream of the relay may be dead after an outage without an
    error, because pasta answers for it: the agent subscribes again when a tab is lost, and when nothing came for 2 minutes (`renew`).
  - Once, after a reload of the page, a new node and the old one did not reach each other for about 30 s: probably flannel
    on the old node, whose watch waits longer after each failure, as in every cluster.
- LAN join: publish the UDP port on all interfaces and pass
  `--advertise <LAN IP>` (the browser hides its IPs behind mDNS).
