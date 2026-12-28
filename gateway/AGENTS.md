# AGENTS.md of gateway

Notes for agents and humans who change the gateway of the pods, or how the page uses it. The rules
of the repository and the decisions that concern all of it are in the [AGENTS.md](../AGENTS.md) at
its root. Read this before you change something here, and add what you learn to it in the same pull
request. Paths start at the root of the repository.

## Design

- **What it is for** (Joe, 2026-12-28): an optional server that opens TCP, UDP and ping for the pods. It is
  off unless `createCluster` has `gateway`, the blog does not have it, and we run none. Without the option,
  nothing of the network of the pods changes.
- **Streams, no IP packets.** TCP of the pod ends in its worker (`TCPConnection` of `tcpip.mjs`), and the
  server opens a socket of its own. So it needs no root, no TUN device and no NAT, runs in an empty container
  on every OS, and the pod gets its acknowledgements without a round trip to the server. The
  price: ICMP other than ping, and protocols other than TCP and UDP, do not work.
- **One WebSocket per worker** (`web/src/gateway.js`), opened by the first packet that goes outside, so the data
  passes no other thread. The session has one more, for DNS. The messages are in
  `gateway/session.go`. Each TCP stream has a window of 1 MiB per direction, so a slow reader does not stop
  the other streams.
- **Go decides, as for the other ways** (`k8s/tabernetes/internet.go`): the first packet of a flow goes to
  `outbound`, which checks the NetworkPolicies with the real address and answers `outside`. Names outside the
  cluster go to the name server of the gateway instead of `192.168.87.1`. AAAA is answered empty, because there is
  no IPv6 in the pods.
- **`join --here`** sends what is not for the cluster from its worker without Go
  (kube-network-policies checks it in the node). Registries with a mirror and `node-image.tabernetes` stay with
  `fetch()`.

## Access

Whoever may use it acts from the network of the server, so everything is closed by default.

- The token travels as a subprotocol: a browser sets no headers for a WebSocket, and a URL ends up in the
  logs of proxies. A page gives its token to everyone who opens it, so do not write that it protects a
  public page.
- The rules see the address, never the name, so DNS rebinding does not get around them. The addresses of the
  interfaces of the server are denied too: a public one would be a way around its firewall.
- `-deny` is stronger than `-allow`, and that stronger than the list of private networks (`rules.go`).
- Chrome asks for a permission before a public page may connect to a private address (Local Network Access,
  for WebSockets since 147). A shared worker cannot ask, and DNS comes from there, so the tab opens a
  connection at the start (`askForLocal`).

## Tests

`mise run test-gateway`, `web/src/gateway.test.mjs`, and in a browser
`wasmkernel/test/browser/gateway.cjs` (its first lines say what it needs; `ci.sh gateway` runs all of it).
