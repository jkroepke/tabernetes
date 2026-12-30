# Pod network

Pods reach each other, Services and the cluster DNS with TCP and UDP, like in
a cluster with kube-proxy and CoreDNS (`k8s/tabernetes/clusternet.go`). A pod
has a network card, `eth0` with an MTU of 1500, and its worker is the other
end of it. The worker asks Go about the first packet of each TCP connection
and UDP flow to a pod IP or the address of a Service. Go picks a ready endpoint
of the Service at random and checks the NetworkPolicies. From then on the packets go
straight from the worker of one pod to the worker of the other, in the same
tab or in another one, and the kernels of the two pods talk to each other.

```mermaid
sequenceDiagram
  participant A as Client pod (VM)
  participant WA as Its pod worker
  participant G as Go (shared worker)
  participant WB as Server pod worker
  participant B as Server pod (VM)

  A->>WA: first packet to a ClusterIP (held)
  WA->>G: dial
  G->>G: pick a ready endpoint, check NetworkPolicies
  G->>WB: link (a MessagePort, once per pair of pods)
  G-->>WA: forward to the endpoint
  WA->>WB: the packet, to the pod IP of the endpoint
  WB->>B: from the IP of the client pod
  B-->>WB: answer
  WB-->>WA: answer
  WA-->>A: from the ClusterIP
```

The worker of the client does what conntrack does on a node
(`vm/host/flows.ts`):

- The server sees the IP and port of the client, the client sees the address
  that it asked. A pod that reaches itself through its Service sees the
  gateway.
- A flow keeps its endpoint. A UDP flow ends after 30 seconds without a
  packet, or 120 seconds when it had answers. When its endpoint goes away, the
  next datagram goes to another one.
- A closed port, and a Service without a ready endpoint, give "connection
  refused": a reset for TCP, an ICMP "port unreachable" for UDP. An IP without
  a pod gives "no route to host".
- `ping` works between pods. A ClusterIP does not answer it, as with
  kube-proxy.

## Pods on other nodes

| From a tab pod to | Way |
| --- | --- |
| a pod in another tab, or in another browser (`join --remote`) | worker to worker, over WebRTC to another browser |
| a pod on a node from `join --here` | the packets go to the worker of the node, and back the same way |
| a pod on a node with Docker (`join --docker`) | IP packets over WebRTC, through a router in the shared worker |

A node from `join --here` is a complete node with flannel, and flannel sends
what it does not know to the gateway of the node: the worker of its VM. That
worker asks Go like the worker of a pod does and forwards the packets
(`vm/host/router.ts`). So the pods there reach the tab pods with TCP,
UDP and `ping` too, and each side sees the pod IP of the other one.

```mermaid
flowchart LR
  subgraph here["join --here"]
    p["Pod"] --- f["flannel,<br/>kube-proxy"] --- r["Worker of the node<br/>(router)"]
  end
  subgraph tab["tab-1"]
    w1["Pod worker"] --- p1["Pod"]
  end
  subgraph remote["browser-1 (join --remote)"]
    w2["Pod worker"] --- p2["Pod"]
  end
  r <-- "MessagePort" --> w1
  r <-- "WebRTC" --> w2
  w1 <-- "WebRTC" --> w2
```

### A node with Docker

The pods of such a node reach the ones in browsers too, with TCP, UDP and `ping`, and each side sees
the pod IP of the other one:

```mermaid
flowchart LR
  subgraph docker["join --docker"]
    p["Pod"] --- k["routes,<br/>kube-proxy"] --- t["tabernetes0<br/>(TUN device of the agent)"]
  end
  subgraph browser["Your browser"]
    r["Shared worker<br/>(router)"] --- w["Pod worker"] --- q["Pod"]
  end
  t <-- "IP packets over WebRTC" --> r
```

- flannel connects the nodes with Docker to each other, with VXLAN. The agent of the node routes only
  what is for a pod in a browser to its own device.
- The page checks the NetworkPolicies of both pods for each new connection, as between two tab pods.
- The node takes packets for its own pods and for itself, and drops all others. So a pod in a browser does not get from
  there to your computer or your network. That is what the [gateway](Internet%20for%20Pods) is for, with its own rules.
- A second tab takes over when the one that carries the packets closes. Open connections go on.
- One connection moves about 45 MB/s in each direction, and a `ping` takes about 1.5 ms (headless Chromium
  and the agent on the same computer).
- A node image from before this way existed has none: pods in browsers reach its pods with TCP only, through the
  API server and the kubelet, and those do not reach the browser.

## When a connection breaks

The pods of your own browser (tabs and `join --here`) talk inside of the browser. No network is
involved, so nothing of it can fail. Only a connection to another browser or to Docker can break:

| What happens | Pods in another browser (`join --remote`) | Pods on a node with Docker |
| --- | --- | --- |
| 2 % of the packets get lost | nothing breaks, answers take up to half a second longer | the same |
| No network for up to five minutes, or another Wi-Fi | open connections go on, and nothing is lost (up to 64 MiB). After about 50 seconds the node is `NotReady`, as every node without network, and its pods run on. | the same with `join --keep`. In Firefox, open connections from the browser break after about 20 seconds. With `join --docker`, the node leaves after about 15 seconds. |
| No network for longer | the node leaves the cluster with its pods. A Deployment starts its pods on other nodes, a pod without a controller is gone. The other browser joins again when you press "Try again" or come back to its page. | `join --keep`: the pods go on, and the node is back when the network is, but open connections from the browser are gone |
| The other browser closes without a word (a crash, a phone that stops the page) | like no network: the node is `NotReady` and leaves after five minutes | |
| The page of the other browser reloads, or the container restarts | the node comes back after about 3 seconds, without pods | `join --keep`: back after about 15 seconds, the pods start again |
| The tab with the link closes or reloads | the node is gone. The other browser needs a new link. | `join --keep`: back about 3 seconds after a reload, its pods go on. `join --docker`: the node is gone. |
| The computer of the cluster sleeps | like no network. The tabs and the node of `join --here` go on where they were, with their open connections. | like no network |
| The relay is away | nothing, it only matters when a browser joins or comes back after an outage | the same |

The pods of two Docker nodes on the same Docker network talk without the browser, so they do not
notice when it is away.

## LoadBalancer Services and NodePorts

The page plays the cloud provider: the service controller of the upstream
cloud-controller-manager gives every Service of the type `LoadBalancer` an
address of `10.0.2.0/24` (`k8s/tabernetes/loadbalancer.go`), or the one in
`spec.loadBalancerIP`.

```console
$ kubectl expose deployment web --port=80 --type=LoadBalancer
service/web exposed
$ kubectl get service web
NAME   TYPE           CLUSTER-IP     EXTERNAL-IP   PORT(S)        AGE
web    LoadBalancer   10.96.143.12   10.0.2.1      80:31342/TCP   2s
```

- The status line under the terminal links the address. The link opens the
  Service in a new browser tab ([`proxy`](Terminal#proxy-and-vnc)).
- The terminal and the pods reach the address, and so do the pods of a joined
  node, whose kube-proxy knows it.
- A Service with a `loadBalancerClass` is left to the controller of that class.
- A node port answers on the IP of every tab node (`100.80.1.<n>`), from the
  terminal and from the pods. On a joined node its kube-proxy opens it.
- The `healthCheckNodePort` of a Service with `externalTrafficPolicy: Local`
  tells whether a tab node has an endpoint, as kube-proxy does for a load
  balancer.
- `spec.externalIPs` works, with an address outside of the cluster or the one
  of a node, and so do the addresses of a `ServiceCIDR` that you add.
- As kube-proxy, the page leaves a Service with the label
  `service.kubernetes.io/service-proxy-name` to another proxy.

## Which endpoint a client gets

A Service sends a connection to one of its ready endpoints at random. These
fields change that, as with kube-proxy:

| Field of the Service | Effect |
| --- | --- |
| `sessionAffinity: ClientIP` | the connections of a client go to the same endpoint, until none came for 3 hours (`timeoutSeconds`) |
| `internalTrafficPolicy: Local` | only endpoints on the node of the client. Without one there is no answer. |
| `externalTrafficPolicy: Local` | a node port reaches only the endpoints on that node, except for the pods of the node itself |
| `loadBalancerSourceRanges` | the address of the load balancer answers only these clients |
| `trafficDistribution: PreferSameNode` | endpoints on the node of the client, if there are any |

The terminal counts as a client with the IP of the node of its tab. For
`externalTrafficPolicy` it is outside of the cluster.

## The API server and the nodes

The API server reaches pods and Services, so admission webhooks, conversion
webhooks, aggregated APIs (`APIService`) and
`kubectl get --raw /api/v1/namespaces/default/services/web/proxy/` work.

A pod reaches the kubelet of every node on port 10250 of the node IP. The
kubelet of a tab asks for a token there and checks that its user may read
`nodes/metrics` or `nodes/proxy`, as a kubelet does. That is how
metrics-server and Prometheus get their numbers. Besides that, only the node
ports of the Services are open.

## Speed

`eth0` of a pod has an MTU of 1500, but a TCP packet between two pods carries
up to 64 KiB, as with segmentation offload on a real network card, and the
packets of a large transfer travel in batches from worker to worker. In
headless Chromium on four cores:

| Path | Speed |
| --- | --- |
| Pod to pod, large transfer | about 1 GB/s (350 MB/s between two tabs) |
| Pod to pod, request on an open connection | about 1 ms |
| Pod to pod, new connection with a DNS lookup | 3 to 4 ms |
| `wget <pod IP>` in the terminal | about 400 MB/s |
| `kubectl port-forward` | about 120 MB/s |
| `kubectl exec`, output and input | about 34 and 5 MB/s |

`kubectl port-forward` and `kubectl exec` go through the apiserver and the
kubelet of the tab, as in every cluster. Both connections stay inside the
page, so they are not encrypted. A pod that writes faster than its reader
takes the data waits, as with every TCP connection.

## Faster HTTPS

The programs of a pod run on an emulated CPU, and so does their encryption.
But the kernel of the pod can encrypt a TLS connection, too
([kernel TLS](https://docs.kernel.org/networking/tls.html)), and it lets the
browser do that with the
[Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API),
which uses the AES instructions of your computer:

```mermaid
flowchart LR
  nginx["nginx with OpenSSL"] -- "handshake, then plain data" --> kernel["kernel of the pod"]
  kernel -- "records of 2 KiB and more" --> crypto["Web Crypto of the browser"]
  crypto -- "encrypted" --> kernel
  kernel --> network["pod network"]
```

nginx does this in every pod in the tab and on the nodes of `join --here`,
without a change of its image or its manifest. When a program of an image with
nginx reads the `openssl.cnf` of the image, it finds one more option there:

```ini
tabernetes.Options = KTLS
```

nginx over HTTPS with AES-128-GCM in Chrome on a Mac with an M4:

| Answer | without | with kernel TLS |
| --- | --- | --- |
| a file of 128 MiB | 300 MB/s | 1,500 MB/s |
| 128 KiB | 2,100 requests/s | 6,900 |
| 16 KiB | 10,300 requests/s | 19,500 |
| 4 KiB | 20,000 requests/s | 23,600 |
| 1 KiB | 26,000 requests/s | 24,900 |

- The file keeps its size: some of the `####` lines in its comments are
  shorter. The package manager sees a changed configuration file, for example
  `dpkg --verify`.
- To turn it off, set the variable `OPENSSL_CONF` of the container to
  `/dev/null`, or mount an `openssl.cnf` of your own. Yours always wins.
- It needs OpenSSL 3 with kernel TLS, as the images of Debian and Alpine have
  it, and an `openssl.cnf` in the image. After an update of the package in a
  running pod it is off if the package replaces that file.
- It is only for images with nginx, because kernel TLS breaks some other
  programs. PostgreSQL 16 and 17 lose their TLS connections with it, on the
  server and in every program with their library `libpq`. An image with nginx
  that has a file with `libpq` in its name stays as it is. But do not install
  `psql` in a pod of nginx to connect with TLS, unless you set
  `OPENSSL_CONF=/dev/null` for it.
- Other programs can use it when they let OpenSSL send and receive, such as
  Python with the sockets of its module `ssl` (not with `asyncio`). Point the
  variable `OPENSSL_CONF` to a file that turns it on. It takes the place of the
  `openssl.cnf` of the image, so copy the settings that you need from there:

  ```ini
  openssl_conf = init
  [init]
  ssl_conf = ssl
  [ssl]
  system_default = tls
  [tls]
  Options = KTLS
  ```

  Do not set it for PostgreSQL 17 and older or programs with their `libpq`.
  PostgreSQL 18 works.

- Node.js and `curl` have OpenSSL, but send and receive the encrypted data
  themselves, and Go programs have TLS of their own. They gain nothing.
- It is for AES-GCM with TLS 1.2 and 1.3, which most clients choose. Other ciphers
  stay in the program.

## DNS

Go also answers the DNS queries that the pods send to the cluster DNS
(`10.96.0.10`), over UDP and TCP:

- Services (`web`, `web.default.svc.cluster.local`)
- the pods behind a headless Service and StatefulSet replicas (`db-0.db`)
- SRV records of named ports
- ExternalName
- `1-2-3-4.default.pod.cluster.local`
- reverse lookups

`/etc/resolv.conf` and `/etc/hosts` are what the kubelet writes (`dnsPolicy`,
`dnsConfig`, `hostname`, `subdomain`, `hostAliases`).

## Outside the cluster

Other names resolve to an address that goes out through `fetch()`, HTTP on
port 80 only, and the server must allow other pages to read its answer (CORS).

A page can have a gateway, a part of the [backend](Backend) that opens TCP connections, UDP and
pings for the pods. A connected Docker node is one, too: [Internet for pods](Internet%20for%20Pods).

## NetworkPolicies

NetworkPolicies work for the tab pods, as with a network plugin that enforces
them (`k8s/tabernetes/netpol.go`): Go checks the egress policies of the client
pod and the ingress policies of the server pod for the first packet of a TCP
connection, a UDP flow or a ping (pod selectors, namespace selectors, ipBlock,
ports, named ports and port ranges). What no rule allows is dropped, so the
client sees a timeout, as with Calico or Cilium. A connection or a UDP flow
that is open stays open when a policy changes.

- DNS is UDP and TCP 53 to the pods of `kube-system/kube-dns`, so a default-deny
  egress policy needs a rule for it, as in any cluster.
- A name outside the cluster stands for the internet, because the page does
  not know its address: only an ipBlock of `0.0.0.0/0` (with or without
  `except`) allows it. With a [gateway](Internet%20for%20Pods) the names have
  their real addresses, and the policies check those.
- Traffic from the node is not checked: probes, `exec`, `port-forward`, the
  terminal, `proxy`, and the API server that calls a webhook.

On a real node (`join --here`, `join --docker`),
[kube-network-policies](https://github.com/kubernetes-sigs/kube-network-policies)
of SIG Network checks the policies, as a DaemonSet in `kube-system`: flannel has
none. The kernel gives it the first packet of a connection of each pod that a
policy selects. Two things differ from the tab:

- A change of a policy also ends open connections that it forbids, within 30
  seconds.
- `kubectl logs -n kube-system ds/kube-network-policies` shows what it dropped.

It lets everything through while it does not run, for example in the first
seconds of a node, and on a computer whose kernel
[has no queue](Node%20Container#linux-hosts).
