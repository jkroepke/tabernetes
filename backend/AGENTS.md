# AGENTS.md of the backend

Notes for agents and humans who change the backend, or how the page uses it. The rules of the repository and
the decisions that concern all of it are in the [AGENTS.md](../AGENTS.md) at its root. Read this before you
change or measure something here, and add what you learn to it in the same pull request. Paths start at the
root of the repository. How to measure, and all results, are in [BENCH.md](BENCH.md); here is only the number
that decided something.

## One server

- **One program and one address** (Joe, 2026-12-28) for the mirror, the index, the relay, the gateway and the archives for `git clone`. Before, a page
  needed a `registry:3` with a hostname and an index service for each registry, a proxy with the rules, and
  the gateway. The page has one option, `backend`. `web/src/outgoing.ts` makes mirrors, a gateway, a
  relay and a TURN server of it: nothing behind them knows of a backend.
- **Paths**: `/mirror/<registry>/v2/...` and `/index/<registry>/v2/...`. The page appends `/v2/...` to the URL of any
  mirror, so a page of an older release works with them as `url` and `parts`.
- **The origin of the page decides, there is no login.** The one of the old mirrors was in the source of the page, and cost
  a request (`OPTIONS`) for each layer. `Origin` and `Sec-Fetch-Site` keep out other pages and `docker pull`.
- **A flag is a variable of the environment too**, in capitals. The secrets are variables only.
- **`backend/gateway` is a package for others**: the agent of the node image imports it. It must not import the
  rest of `backend/` or the WebSocket library; `Conn` is what it needs of a connection.

## Archives for `git clone`

- **`/git/github.com/...`** (`backend/archive`, Joe, 2026-12-29) is for `git clone` when the API of GitHub has no more answers for the
  visitor. Only archives of codeload.github.com, which needs no login. Nothing else of GitHub:
  release files were built and dropped the same day (Joe).
- **A 404 of GitHub is a 422**, as in its API. A 404 tells the page that this backend is older than the path.
- An archive over 128 MB ends in the middle, with an error for the page. The page uses 64 MB unpacked.

## Mirror

- **It keeps nothing** (Joe, 2026-12-28): a layer goes from the registry to the page. So each pull counts for the
  limits of Docker Hub. `REGISTRY_MIRROR=docker.io=http://registry:5000` puts a cache behind it.
- **Only registries of the list**, or it would be an open proxy. (The agent of a Docker node has no list, see `node/AGENTS.md`.) The token server that a registry names in its 401 has to
  have TLS, and a redirect to another host gets no login: Go would send it to subdomains
  (`cdn.quay.io`).
- **A login makes private images public.** The mirror cannot tell which ones are: the docs say to use a token that
  reads public repositories only.

## Index

- **A pod starts with parts of its image** (`backend/index/`, `vm/api/parts.ts`,
  2026-12-26): off unless the page has `backend`. The index is by the digest of a layer, so it serves
  the images of every mirror in `outgoing.images` (2026-12-29), with a login of its own (`partsHeaders`). A first visitor waited for the download (nginx: 62 MB, 10 s at
  50 Mbit/s), and a start reads a small part of it. Images stay unmodified, and
  the index is made from the layer at its first pull, so nobody maintains
  profiles.
  - The index has the tar without the data of its files, and a place every 256
    KiB from which the gzip file unpacks: `DecompressionStream` gets the 32 KiB
    before the place as a small deflate stream (the prelude), the bytes of a
    range request and an empty last block. 2-7 % of the layer.
  - One loader worker per pod fetches what a read of tabfs waits for (the kernel
    could already wait for a read), plus one part ahead, and the rest once
    nobody asked for 100 ms. It ends with its pod, and the next pod with the
    layer goes on. The pages share the file by `readwrite-unsafe` handles, which only
    Chromium has: Firefox pulls whole layers, as without the index.
  - The digest of the whole tar is checked at the end (`rootfs.diff_ids`), so a
    pod runs on unchecked data until then. If it is wrong, the layer is not
    kept, and the next pull takes the whole one.
  - The server deletes what nobody asked for in a week (`-index-keep`). A page may have
    kept the head of an index that is gone: the 404 for the preludes makes the
    server make it again, and after the third one the page takes the layer from
    its start.
  - The index service learns the parts that a start reads first
    (`backend/index/first.go`, 2026-12-26). A start reads ~25 places of nginx one after
    the other, and each waited for a round trip. The reader tells the order once
    its program read no new part of any layer for 3 s or ended (a layer alone is
    quiet while the program waits for another one, so on a slow link the list of
    it was one part long), if that differs from the list of the service, and the
    loader of the next visitor gets these parts at once. The service keeps the
    last 5 reports per image, because images share their base layer and read
    other parts of it, and nobody maintains them.
  - Range requests need `cache: "no-store"`: the HTTP cache of Chromium does
    one request after the other for the same URL, whatever range each has.
  - Without a list and with answers that take over 60 ms to begin, the background
    goes on while a reader waits, behind the parts that were asked for last.
  - All pods share the link, also those of other tabs (2026-12-27). A loader whose
    program waits says so on a BroadcastChannel, and the others stop their background
    (`#yield` in `parts.ts`). A request of the background that is larger than what
    comes in one round trip ends then, and the rest of it comes later. Before, a pod
    waited for the rest of the image of the one before: HTTPD right behind nginx
    takes 1650 instead of 2994 ms (M4, 50 Mbit/s and 30 ms). The price: both
    images are whole a little later.
  - A `registry:3` answers a range request with the whole layer (200) while the
    layer is not in its cache, and keeps it only if somebody reads it to the
    end: then the loader does that.
  - What it brings: nginx starts in 3.7 instead of 10.5 s on a link of 50 Mbit/s,
    and not sooner on an unlimited one. The whole image comes a little later and
    costs more CPU time. Before the learned parts and `no-store`, parts were slower
    than the whole image for a visitor far away (200 Mbit/s and 100 ms).
  - No gain beyond the noise: places every 64 or 128 KiB, none or two parts
    ahead, a read-ahead that grows (on a near link).
  - The small layers of an image do not wait for the index of the large ones (2026-12-31): with 60 ms and
    12 MB/s, postgres (14 layers) runs after 1650 -> 1545 ms, nginx as before (headless Chromium, 5 and 6 rounds).
  - Looked at and dropped (2026-12-31): the index before the list of `/first` (one round trip, at the same time), a cache of
    the number of parts in the service (0.25 ms per request for a layer of 300 parts, 3 ms for one of
    4000), an answer to each new reader alone (a copy of an index costs 1.2 ms per MiB).
  - The first visitor of an image makes the server load each layer twice, for the index and for the page. One download for both
    was looked at and dropped (2026-12-31): it happens once per layer and week, and the page of the blog
    takes its layers from the Cloudflare Worker, so its index has nothing to share.
  - Test: `e2e/parts.cjs`, with the backend.
- **All registries share the files**, named by the digest of the layer. So the server checks the digest while it
  makes an index: no registry can bring one for a layer of another.

## Relay

- **The part of ntfy that `join` uses**, in memory: two messages of ~700 bytes for each connection, sealed by the page. ntfy.sh
  allows 250 messages a day for an address and blocks some networks. Only topics of
  tabernetes, or it would be a free message service.
- The nodes in Docker send no `Origin`, so the relay takes requests without one.
- A backend on `localhost` is not the relay of its page: a phone does not reach it.

## Gateway

- **What it is for** (Joe, 2026-12-28): an optional server that opens TCP, UDP and ping for the pods. It is
  off unless the server and the page (`backend` or `outgoing.pods`) have a token, the blog does not have it, and we run none. Without the option,
  nothing of the network of the pods changes.
- **Streams, no IP packets.** TCP of the pod ends in its worker (`TCPConnection` of `tcpip.ts`), and the
  server opens a socket of its own. So it needs no root, no TUN device and no NAT, runs in an empty container
  on every OS, and the pod gets its acknowledgements without a round trip to the server. The
  price: ICMP other than ping, and protocols other than TCP and UDP, do not work.
- **A Docker node is a gateway too** (`node/agent/gateway.go`), with the same sessions over data channels. The page
  sends an unknown message type (8) first there, so a session has to ignore those.
- **One WebSocket per worker** (`ctab/gateway.ts`), opened by the first packet that goes outside, so the data
  passes no other thread. The session has one more, for DNS. The messages are in
  `backend/gateway/session.go`. Each TCP stream has a window of 1 MiB per direction, so a slow reader does not stop
  the other streams.
- **Go decides, as for the other ways** (`k8s/tabernetes/internet.go`): the first packet of a flow goes to
  `outbound`, which checks the NetworkPolicies with the real address and answers `outside`. Names outside the
  cluster go to the name server of the gateway instead of `192.168.87.1`. AAAA is answered empty, because there is
  no IPv6 in the pods.
- **`join --here`** sends what is not for the cluster from its worker without Go
  (kube-network-policies checks it in the node). Registries with a mirror and `node-image.tabernetes` stay with
  `fetch()`.

### Access

Whoever may use it acts from the network of the server, so everything is closed by default.

- The token travels as a subprotocol: a browser sets no headers for a WebSocket, and a URL ends up in the
  logs of proxies. A page gives its token to everyone who opens it, so do not write that it protects a
  public page.
- The rules see the address, never the name, so DNS rebinding does not get around them. The addresses of the
  interfaces of the server are denied too: a public one would be a way around its firewall.
- `-gateway-deny` is stronger than `-gateway-allow`, and that stronger than the list of private networks (`rules.go`).
- Chrome asks for a permission before a public page may connect to a private address (Local Network Access,
  for WebSockets since 147). A shared worker cannot ask, and DNS comes from there, so the tab opens a
  connection at the start (`askForLocal`).

## TURN server

- **What it is for** (Joe, 2026-12-28): two sides of `join` without a direct way. A part of the backend like the others, off
  by default, because it carries all the traffic. `FEATURES` has the list of what runs.
- **pion/turn, with filters around it** (`backend/turn/`). Its ports cannot go through HTTPS or a reverse proxy.
- **A login keeps nobody out**: `/turn` answers whoever sends the right `Origin`. So `conn.go` makes the server useless for other things. It
  passes on only STUN and DTLS, which is all that a data channel sends, and DTLS only to an address that has sent
  a request of STUN itself in the last 30 s. A name server, a game server or a public STUN server never does. Media
  (SRTP) would need a change there.
- **Nobody can flood a stranger** (2026-12-28): an address that has not asked gets only checks of up to 300 bytes, 4 kB/s for an
  allocation and 8 kB/s for all of a client address. Before, anything with the magic number of STUN went out at the full rate.
  What is left: who can fake the sender of a packet can also fake the request of a victim.
- **Both sides on the same server** is the usual case, as both get the logins. A packet to a relay port of `TURN_IP` goes over
  `127.0.0.1`, because many networks (Docker, clouds) do not lead back to the own public address.
- pion checks the login at each refresh, so a login of ten minutes would end a connection. `auth` lets an old one
  go on while it has an allocation.
- The page asks `/turn` before each connection. It always answers, with an empty list when it is off: the page need not know,
  and there is no error in its console.
- One side with TURN is enough if the other one can send UDP. So the agent of the Docker node does not know of it.
- **Open: the sixth join from one tab in Firefox** (162, 2026-12-28) fails when only TURN is allowed
  (`iceTransportPolicy: "relay"`): the tab gets no address from the server. The first five worked in each of 3 runs, also with a
  new server for every join and with the server from before the limits for strangers, so it is not a quota of ours. Not
  tried with a direct way.

## Tests

`mise run test-backend`, `web/src/backend.test.mjs` and `ctab/gateway.test.mjs`, and in a browser
`e2e/backend.cjs` (its first lines say what it needs; `ci.sh backend` runs all of it) and `e2e/parts.cjs`.
