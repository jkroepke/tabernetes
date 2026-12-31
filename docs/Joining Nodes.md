# Joining nodes

A real machine joins the cluster with Docker, and [another browser](#another-browser), such as the one of a phone, with a link or its QR code. The node container runs a
kubelet, containerd, kube-proxy and the tabernetes agent, and it talks to the
browser over WebRTC. The node images it needs (pause, kube-proxy, flannel,
CoreDNS, kube-network-policies) are in the node image. See [Node container](Node%20Container) for
the flags of `docker run`.

## `join --docker`

`join --docker`, or only `join`, creates a bootstrap token and a WebRTC offer. Signaling is copy and
paste: the offer goes into the `docker run` command, and `join` then asks for
the answer of the node (`accept <answer>` works later, too).

```mermaid
sequenceDiagram
  actor U as You
  participant T as Tab
  participant A as Node agent (docker run)
  participant W as Shared worker

  U->>T: join --docker
  T->>W: create a bootstrap token
  T-->>U: docker run ... <token and offer>
  U->>A: run the command
  A-->>U: answer
  U->>T: paste the answer
  T<<->>A: WebRTC (STUN for NAT traversal)
  A->>W: kubelet TLS bootstrap through a data channel
  W-->>A: node Ready
```

A status line under the terminal shows every node and the state of its WebRTC
connection. Every TCP stream (the kubelet to the apiserver at
`127.0.0.1:6443`, the apiserver to the kubelet at `:10250`) is a data channel
of its own.

The node agent also advertises `127.0.0.1` for the
`-p 127.0.0.1:<port>:<port>/udp` mapping. That way it works on Docker Desktop,
where the browser cannot reach container IPs.

Only the first connection needs copy and paste. Every further tab sends its
offer through the worker and a tab that is already connected (a data channel
`signal`), and the node agent answers on a new peer connection on the same UDP
port. The node lives as long as one of these tabs is open; once none is left,
the worker deletes the node, and the agent exits 30 seconds later.

While the node is connected, the pods in the tab reach the internet through it:
[Internet for pods](Internet%20for%20Pods#through-a-docker-node).

A node of `join` leaves the cluster with its pods when its agent stops
(Ctrl-C, `docker stop`): before it ends, it opens a data channel `bye` to
every tab, and the tab drops the node.

### Volumes on the node

The StorageClass `standard` keeps its data in the browser, for the [pods of the tabs](Pods#persistentvolumeclaims).
For pods on nodes of `join --docker` there is a second one, `local-path`, with the
[local-path-provisioner](https://github.com/rancher/local-path-provisioner) that kind and k3s use, too:

```bash
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data
spec:
  storageClassName: local-path
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Gi}}
---
apiVersion: v1
kind: Pod
metadata:
  name: web
spec:
  containers:
  - name: web
    image: nginx
    volumeMounts: [{name: data, mountPath: /usr/share/nginx/html}]
  volumes:
  - name: data
    persistentVolumeClaim: {claimName: data}
EOF
```

- The scheduler puts a pod with such a claim on a Docker node, without a `nodeName`. While there is
  none, the pod stays `Pending`.
- **The data stays on that node**, in `/opt/local-path-provisioner` of its container. Every later pod with the claim
  runs there. No other node can read it.
- **The data ends with the container.** With [`join --keep`](#paired-nodes) it survives a reload of the page and a
  restart of the container. Without it, the node and its volumes are gone when you close the page, but the claim is
  not: if a new node gets the same name, also one of `join --here`, its pod starts there with an empty volume. Delete such
  claims. Their PersistentVolumes go once a Docker node is there again.
- Deleting the claim deletes the data. The size is not enforced.
- The provisioner is the DaemonSet `local-path-provisioner` in the namespace `local-path-storage`. It runs only on
  nodes with the label `tabernetes.dev/node-type=docker`, which the node agent sets. A paired node that joined
  with an older release does not have it, also not after an update of its image:
  `kubectl label node node-1 tabernetes.dev/node-type=docker` adds it.
- With several Docker nodes, one provisioner works for all of them, and the others wait.
  `kubectl get lease -n local-path-storage` shows which one. When its node goes away, another one takes over, after about 40 seconds at most.
- The provisioner needs a node image newer than v3.3.0. On a paired node of that release, its pod is in
  `CrashLoopBackOff`: the volumes that are there still work, but the node makes no new ones until its container runs the
  new image.
- Its ServiceAccount can start pods on every node and delete every PersistentVolume, and its token is on each Docker
  node. So join only machines whose administrators you trust.

## A node in the tab

`join --here` needs no other machine: the same node image runs in a Linux VM
in the tab. The kubelet, containerd, crun, kube-proxy and flannel are the
unmodified `linux/arm64` programs. Only the kernel is ours (Linux compiled to
WebAssembly, as for the [pods of a tab](Pods), with cgroups, overlayfs,
VXLAN and netfilter in addition), and the programs run on an emulated CPU.
We call this engine `ntab`, node in a tab, as the one for the pods of a tab is
[`ctab`](Pods): `ctab` gives each pod a small VM, `ntab` boots one larger VM
for the whole node. It is only a name: `kubectl get nodes -o wide` shows
containerd as the runtime of such a node, because that runs its pods.
[crun](https://github.com/containers/crun) starts the containers there, the
default of CRI-O, and runc does on a node in Docker: on an emulated CPU, crun
takes a third of the time. Some of its error messages read differently.

A pod there can use a [PersistentVolumeClaim](Pods#persistentvolumeclaims) of the class
`standard`. The data is in the storage of your browser, so it is still there after
`unjoin`, and a pod of a tab or of another such node can go on with it. When the tab of
the node closes, up to the last 3 seconds of writes are lost.

It is there to look at how a real node works, and it is much slower than the
kubelet of a tab: the node is Ready 1 to 5 seconds after `join --here`, plus the
download of the first 45 MB of its image, and CoreDNS a few seconds later. It
takes about 1.5 GB of memory, up to 4 GB. `unjoin <node>` or closing the tab
ends it.

The node has as many CPU cores as your computer, at most four, or with
`join --here --cpus 8` at most eight: each one more takes about 70 MB of memory
and some CPU time also while the node is idle. Several cores need
Chrome or Edge, and a page whose policy allows it (the `frame-src` in
[Embedding](Embedding#files-of-a-release)). In other browsers it has one core
and takes about twice as long. So it does on Arm computers that are neither a
Mac nor run Windows: some of them lack instructions that several cores need, and
the browser does not tell.

When the node does not start, `join --here --verbose` shows all that its kubelet and containerd
log, not only the errors.

The node starts before all of its image is there: kube-proxy, flannel,
CoreDNS and kube-network-policies are the last layers of the node image and two thirds of it. They
download while the kubelet starts. The agent does some of the work of the
kubelet and of flannel ahead: it gets the client certificate, and it writes the
network configuration of the node. Otherwise the node would wait for that most
of the time.

```mermaid
flowchart LR
  subgraph w["Shared worker"]
    api["kube-apiserver"]
  end
  subgraph t1["Tab 1: worker with a VM"]
    n1["node-1<br/>kubelet, containerd,<br/>kube-proxy, flannel"]
  end
  subgraph t2["Tab 2: worker with a VM"]
    n2["node-2"]
  end
  n1 -- "100.80.0.1:6443" --> api
  api -- "kubelet :10250" --> n1
  n2 --> api
  n1 <-- "IP packets (VXLAN)<br/>BroadcastChannel" --> n2
```

- There is no WebRTC. The worker of the VM ends its TCP connections
  (`vm/host/tcpip.ts`): one to `100.80.0.1:6443` goes to the
  kube-apiserver, and the kube-apiserver reaches the kubelet on port 10250.
- Nodes in several tabs form one network: packets to another node go from
  worker to worker, so flannel builds its VXLAN between them. Nodes with Docker
  get their packets through the page, over WebRTC ([Pod network](Pod%20Network#a-node-with-docker)).
- The pods of the node and those of `tab-N` and `browser-N` reach each other
  directly, with TCP and UDP ([Pod network](Pod%20Network#pods-on-other-nodes)).
- The images come through the registry mirrors of the page, like those of tab
  pods. If one mirror fails, the node asks the next one of the list
  ([Outgoing connections](Outgoing%20Connections#images)), but not the browser extension or a Docker node.
  Images of a registry without a mirror do not pull, except the ones that the node image brings. While a Docker node is connected, the node image needs no mirror
  ([Registry mirrors](Registry%20Mirrors#through-a-docker-node)).
- The images are not in the memory of the VM. Before containerd downloads a
  layer, a snapshotter (`node/agent/snapshots.go`) asks the page for it, and the
  node reads the files from the [image store](Pods#the-image-store) that the tab
  pods use. So an image that was there once does not download again, also after a
  reload. When the page has no room for it, containerd downloads it into the
  memory of the VM.

To see a pod on it, pin the pod to the node:

```bash
kubectl run web --image nginx:alpine --overrides '{"spec":{"nodeName":"node-1"}}'
```

### A shell on the node

`kubectl debug` opens a shell on the node, as in every cluster:

```bash
kubectl debug node/node-1 -it --image=busybox --profile=sysadmin
chroot /host    # now the shell is on the node, an Alpine Linux
```

Some commands to look around there:

| Command | Shows |
| --- | --- |
| `ps` | all processes of the node |
| `crictl ps`, `crictl images` | the containers and images of containerd (`crictl` comes with the end of the node image, a few seconds after the node is Ready) |
| `tail /var/log/kubelet.log` | the log of the kubelet; `containerd.log` is beside it |
| `ip -br addr` | `eth0`, `flannel.1` (VXLAN) and a veth per pod |
| `cat /run/flannel/subnet.env` | the pod network that flannel has for this node |
| `iptables -t nat -L KUBE-SERVICES -n` | the rules of kube-proxy for the Services |
| `dmesg` | the log of the kernel |

## Another browser

`join --remote` shows a link and its QR code. Open the link in any other browser, on a
phone, a tablet or another computer, and press "Join with this browser". It is the node
`browser-1` then:

```console
$ kubectl get nodes
NAME        STATUS   ROLES     AGE   VERSION
browser-1   Ready    browser   5s    v1.38.0
tab-1       Ready    browser   2m    v1.38.0
```

It has to be a browser that runs pods: Chrome 137, Firefox 153 or Safari 27 (iOS 27).
It is a node like a [tab](Tabs%20and%20the%20Shared%20Worker): its kubelet runs in
the control plane, in the browser of the cluster, and only the Linux VMs of its pods run
in the other one, which also pulls their images. It runs up to eight pods, a phone or a
tablet up to four.

```mermaid
sequenceDiagram
  participant W as Shared worker
  participant T as Tab of the cluster
  participant R as Relay
  participant B as Page in the other browser

  T->>R: wait on a topic made from the key in the link
  B->>R: offer, sealed with the key
  R-->>T: offer
  T->>R: answer, sealed
  R-->>B: answer
  T<<->>B: WebRTC
  T->>W: open a session for browser-1
  W->>B: start the VM of a pod (through the tab)
```

- **The link is for one browser.** Its key is in the part of the link that no server
  sees. Once a browser has joined, the link is worthless, and that browser gets a new
  key, with which it comes back after a reload or a lost connection.
- **A lost connection ends nothing for five minutes.** The pods run on, the node becomes `NotReady`
  as every node without network, and once the two browsers find each other again, even open connections go
  on where they were ([details](Pod%20Network#when-a-connection-breaks)). After a reload the pods are gone.
- **The other browser gets no access to the cluster**, only its pods with their Secrets
  and ServiceAccount tokens, like every node.
- **Keep the page open**, on a phone also the screen. The page keeps the screen on where
  the browser allows it. iOS stops a page in the background: the node becomes `NotReady`, and goes on
  when you come back to the page within five minutes. Later, the node is gone, a Deployment starts its pods elsewhere, and the
  phone joins again without them.
- **The tab with the link stays open.** The connection ends in that tab.
- **Volumes stay in the browser of the cluster.** A PersistentVolumeClaim of the class
  `standard` is in its storage, so the pod does not run in the other browser.
- Two devices in the same network find each other directly. Between a mobile
  network and a home network it may fail. A [TURN server](Backend#turn-server) helps then.
- The public ntfy server limits the messages per day of an internet address, and blocks
  some networks. A page with a [backend](Backend) uses the relay of that instead, and
  `join --remote --relay <URL>` or the option `relay` takes another one.
- The other browser opens the page that you have open. A page on `localhost` works only for
  a browser on the same computer.

`unjoin browser-1` removes it.

### A real node in another browser

`join --remote --kubelet real` makes a link for a whole node: the other browser runs the VM of
[`join --here`](#a-node-in-the-tab), with the unmodified kubelet, containerd, kube-proxy and
flannel.

| | `--kubelet virtual` (default) | `--kubelet real` |
| --- | --- | --- |
| Name of the node | `browser-1` | `node-1` |
| Kubelet | in the browser of the cluster | in the other browser |
| Runtime | [`ctab`](Pods), a VM for each pod | containerd and crun, one VM for the node |
| First download | the images of its pods | also the node image |
| Memory there | per pod | about 1.5 GB, up to 4 GB |
| Phones and tablets | yes | no, they are refused |

```mermaid
flowchart LR
  subgraph a["Browser of the cluster"]
    api["kube-apiserver"]
    pods["pods of the tabs"]
  end
  subgraph b["Other browser"]
    n1["node-1 (VM)<br/>kubelet, containerd,<br/>kube-proxy, flannel"]
  end
  n1 <== "WebRTC: a data channel<br/>for each connection" ==> api
  n1 <-- "WebRTC: IP packets" --> pods
```

- The node has a token to join, as a Docker node has: its kubelet talks to the kube-apiserver itself.
- Its pods reach those of the tabs, of other browsers, of the nodes from `join --here` and of nodes with Docker
  ([Pod network](Pod%20Network#pods-on-other-nodes)).
- After a reload the VM starts again, and the browser joins as a new node. A lost connection is like one of any
  other browser, but `kubectl exec`, `logs -f` and `port-forward` to its pods end.

## Paired nodes

`join --keep` pairs the node instead (`k8s/tabernetes/paired.go`,
`web/src/relay.ts`, `node/agent/relay.go`). The node stays in the cluster when
its tabs close and when the page reloads, and nothing is pasted back.

Signaling goes through a relay that both sides reach with outgoing HTTPS: the relay of the [backend](Backend), or an
[ntfy](https://ntfy.sh) server, by default `https://ntfy.sh`
(`join --relay <URL>` or the option `relay` for another one).

```mermaid
sequenceDiagram
  participant T as Tab
  participant R as Relay
  participant A as Node agent

  A->>R: subscribe to the node topic (offers of the last 30 s too)
  T->>R: offer, sealed with AES-GCM, to the node topic
  R-->>A: offer
  A->>R: answer, sealed, to the reply topic of the tab
  R-->>T: answer
  T<<->>A: WebRTC
```

The token has no offer, but a random topic of the node and an AES-256 key. A
tab posts its offer to the topic and waits on a reply topic of its own; the
agent answers there. Both are sealed with AES-GCM, so the relay sees neither
the SDP nor the addresses in it, and an offer older than two minutes is
ignored. The agent reads the offers of the last 30 seconds too, so the tab that
ran `join` connects as soon as the container is up.

The pairing is a Secret `kube-system/tabernetes-pairing-<node>`: it lives in
the etcd snapshot, and `forget` removes it. On boot, the control plane keeps
the paired nodes (the other nodes of the last visit go), and every tab dials
them, every 5 s while the node is unreachable, then less often (up to once a
minute). A node with no tab is `NotReady`, its pods stay.

After an outage, the tab offers the connection that it had once more, with the addresses that both sides have now (an
ICE restart). So the TCP connections between the pods of the browser and those of the node go on, if it was no longer than
five minutes. A node image older than the page, and Firefox after about 20 seconds, make a new connection instead,
and only the pods go on.

The container runs with `--restart unless-stopped` and without `--rm`, so
after a restart the kubelet keeps its certificate; the tabs see the connection
drop and dial again (about 15 s). A paired node sends no goodbye, because a
`docker stop` or a reboot of the host is no reason to leave. `unjoin <node>`
removes the pairing, the node and its pods.

## kubectl outside the browser

`join --kubectl` pairs a kubectl outside the browser the same way. The node
image runs as `<image> kubectl <token>`: no kubelet and no namespaces, it only
forwards port 6443 (`-p 127.0.0.1:6443:6443`) to the kube-apiserver in the
browser and prints a kubeconfig on stdout, the logs go to stderr. So
`docker logs tabernetes-kubectl-1 2>/dev/null` is the kubeconfig.

Its user is the ServiceAccount `kube-system/tabernetes-kubectl-<n>`, bound to
`cluster-admin`, with a token for a year. The certificate of the
kube-apiserver is valid for `127.0.0.1`. `unjoin kubectl-<n>` deletes the
ServiceAccount, which voids the token. Everything runs on the one thread of
the control plane, so a busy kubectl slows the cluster down.

## Where the node runs

- **Same machine as the browser.** The printed `docker run` works as it is.
- **Another machine in the LAN.** Publish the port on all interfaces
  (`-p 50001:50001/udp` for the first node) and pass `--advertise <LAN IP>`
  before the token. The browser hides its own addresses behind mDNS names, and
  the container cannot resolve them, so the browser has to reach the
  container.
- **A server with a public IP (a cloud VM).** No `--advertise` and no firewall
  rule needed: publish the port on all interfaces (`-p 50001:50001/udp`).
  STUN tells both sides their public address, and both send UDP to each other
  during the ICE checks. The packet of the node opens the stateful firewall of
  the server (tested with an Oracle Cloud VM, whose public IP is a 1:1 NAT),
  so the packets of the browser get in. With `-p 127.0.0.1:...`, Docker drops
  them.
- **Both sides behind NAT.** WebRTC needs a port forward or TURN. A browser
  behind a symmetric NAT (mobile networks, some company networks) cannot reach
  a node without TURN. The [backend](Backend#turn-server) can be the TURN server,
  or any other one with the option `turn` of the [page](Embedding#npm-package).
