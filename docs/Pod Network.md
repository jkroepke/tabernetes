# Pod network

Pods reach each other, Services and the cluster DNS like in a cluster with
kube-proxy and CoreDNS (`k8s/tabernetes/clusternet.go`). The other end of the
network card of a pod is a small TCP/IP stack in JavaScript
(`wasmkernel/host/tcpip.mjs`), so there is no network between the VMs: the
worker of the pod hands each connection to a pod IP or a ClusterIP to Go,
which picks a ready endpoint of the Service at random and opens a connection
into that VM, in any tab (or through the port-forward of the apiserver for a
pod on a joined node). The pod on the other side sees the IP of the client
pod.

```mermaid
sequenceDiagram
  participant A as Client pod (VM)
  participant WA as Its pod worker
  participant G as Go (shared worker)
  participant WB as Server pod worker
  participant B as Server pod (VM)

  A->>WA: SYN to a ClusterIP
  WA->>G: dial (SYN held)
  G->>G: pick a ready endpoint, check NetworkPolicies
  G->>WB: connect from the client pod IP
  WB->>B: SYN
  B-->>WB: SYN-ACK
  WB-->>G: connected
  G-->>WA: accept
  WA-->>A: SYN-ACK
  A->>B: data both ways through Go
```

A closed port gives "connection refused" as it should, because the SYN of the
client is answered only after the dial.

## DNS

Go also answers the DNS queries of the pods:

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
port 80 only.

Only TCP and DNS work between pods: UDP between pods, NodePorts and
`sessionAffinity` are not there.

## NetworkPolicies

NetworkPolicies work for the tab pods, as with a network plugin that enforces
them (`k8s/tabernetes/netpol.go`): Go checks the egress policies of the client
pod and the ingress policies of the server pod before it opens a connection
(pod selectors, namespace selectors, ipBlock, ports, named ports and port
ranges). A connection that no rule allows gets no answer, so the client sees a
timeout, as with Calico or Cilium.

- DNS is UDP 53 to the pods of `kube-system/kube-dns`, so a default-deny
  egress policy needs a rule for it, as in any cluster.
- A name outside the cluster stands for the internet, because the page does
  not know its address: only an ipBlock of `0.0.0.0/0` (with or without
  `except`) allows it.
- Traffic from the node (probes, `exec`, `port-forward`, `wget` in the
  terminal) is not checked, and the pods of a node from `join` are not either
  (flannel has no policies).
