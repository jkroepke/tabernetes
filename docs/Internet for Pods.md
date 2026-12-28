# Internet for pods

A web page has no sockets. So a pod in the tab reaches other pods and Services,
but outside the cluster only HTTP servers on port 80 that allow the page
([Pod network](Pod%20Network#outside-the-cluster)). With a gateway, the pods in
the tab have a real way out: any TCP connection (HTTPS, databases, SSH), UDP,
ping, and DNS with the real addresses.

The gateway is a small server that you run yourself. It is optional, off by
default, and there is no public one.

```mermaid
flowchart LR
  subgraph browser["Browser tab"]
    pod["Pod"] --> worker["Worker of the pod"]
    node["Node of join --here"] --> nworker["Worker of the node"]
  end
  worker -- "WebSocket with the token" --> gw["Gateway"]
  nworker -- "WebSocket with the token" --> gw
  gw -- "TCP, UDP, ping, DNS" --> net["Internet"]
```

## Try it on your computer

You need Go and a checkout of the repository:

```bash
cd backend/gateway
TABERNETES_GATEWAY_TOKEN=a-long-random-token go run .
```

Without the variable, the gateway makes a new token at every start and prints
it. It listens on `127.0.0.1:8090`, for pages on `localhost`. The page gets
the option `gateway`:

```js
import { createCluster } from "@jkroepke/tabernetes";

createCluster(document.getElementById("terminal"), {
  assets: "/tabernetes/",
  registry: "https://registry-mirror.example.com",
  gateway: { url: "ws://localhost:8090", token: "a-long-random-token" },
});
```

Then a pod reaches the internet:

```bash
kubectl run -it --rm test --image=alpine -- sh
apk add curl
curl https://example.com
ping -c 3 example.com
```

## Who can reach what

The connections of the pods come from the gateway. So whoever may use it acts
with the address of your server and from its network. Five things limit that:

1. **The token.** The gateway refuses a client without it. It has at least 16
   characters. The page needs the token too, so **everyone who can open the page
   can read it**. For a public page it is no secret, and the gateway is an open
   proxy for its visitors. Put a login in front of the page, or let the server of the page make
   the page with the token only for people that you know.
2. **The origin of the page** (`-origin`). A browser tells the gateway which
   page connects, and only the pages of the list may. Without the option, these
   are pages on `localhost`. This stops other web pages, but not a program that
   is no browser: for that there is the token.
3. **Private networks are closed.** The pods do not reach `10.0.0.0/8`,
   `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`, multicast,
   the other reserved networks, and the metadata service of a cloud
   (`169.254.169.254`). They do not reach the addresses of the server itself
   and, against spam, port 25. The gateway checks the address of each connection, so a name that
   points to a private address is no way around it.
4. **Your rules.** `-allow` opens a private network or one port in it, and
   `-deny` closes something, also what `-allow` opens:
   `-allow 192.168.1.0/24 -deny 192.168.1.1`, `-allow 10.0.0.5:5432`.
5. **Limits.** At most 100 pods at the same time (`-max-clients`), and 256 open connections and
   flows for each (`-max-streams`).

Everyone with the token has the same rights: there are no users. The
gateway does not limit the bandwidth. A name server
inside your network (`-dns`) tells the pods the names that it knows, also when they do
not reach the addresses. A firewall of the server, or a network of its own for the container, is
a good second line.

In the cluster, [NetworkPolicies](Pod%20Network#networkpolicies) limit the way out
of a pod, with the real addresses. They are for the user of the cluster and no
protection for your server, because the user can change them.

## On a server

A page with `https:` needs `wss:`, so a reverse proxy with a certificate stands
in front of the gateway. There is no image of it to pull yet. Compose builds it:

```yaml
services:
  gateway:
    build: https://github.com/jkroepke/tabernetes.git#main:backend/gateway
    command:
      - -origin=https://lab.example.com
    environment:
      TABERNETES_GATEWAY_TOKEN: ${TABERNETES_GATEWAY_TOKEN:?}
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]

  caddy:
    image: caddy:2
    command: caddy reverse-proxy --from gateway.example.com --to gateway:8090
    ports: ["80:80", "443:443"]
    volumes: ["caddy:/data"]
    restart: unless-stopped

volumes:
  caddy:
```

The page then uses `gateway: { url: "wss://gateway.example.com", token: "..." }`.
Without a reverse proxy, the gateway takes a certificate itself (`-tls-cert`,
`-tls-key`).

A Content Security Policy of the page needs the address in `connect-src`:
`connect-src 'self' wss://gateway.example.com`.

If a public page uses a gateway on the computer or in the local network of the
visitor, Chrome asks the visitor for permission (since Chrome 147).

| Option | What |
| --- | --- |
| `-listen` | the address of the server, `127.0.0.1:8090`; in the container `:8090` |
| `TABERNETES_GATEWAY_TOKEN`, `-token-file` | the token |
| `-origin` | a page that may connect, such as `https://lab.example.com`. Can be repeated; `*` is every page |
| `-allow`, `-deny` | `CIDR[:port]`, can be repeated |
| `-dns` | the name server of the pods, `IP[:port]`. Default: the one of the server |
| `-max-clients`, `-max-streams` | the limits |
| `-tls-cert`, `-tls-key` | the files of a certificate |
| `-verbose` | logs every connection of the pods |

## What goes through it

- The pods of the tabs, and the node of [`join --here`](Joining%20Nodes#a-node-in-the-tab)
  with its pods.
- The pods of [another browser](Joining%20Nodes#another-browser)
  (`join --remote`), also of a real node there (`--kubelet real`). That browser gets the address and the token of the gateway and connects
  itself, so `ws://localhost:8090` does not work for a phone.
- Not the nodes with Docker: they have the network of their computer.
- Not the commands of the terminal (`curl`, `git clone`, `helm`): they use the
  `fetch()` of the browser as before.
- Not the images of the pods in the tab: the browser loads them, from the
  [registry mirrors](Registry%20Mirrors).

The way goes out only: nobody on the internet can open a connection to a pod.
There is no IPv6. A pod gets no IPv6 addresses for a name, so programs use IPv4.

## When it does not work

| What you see | Why |
| --- | --- |
| `bad address`, `SERVFAIL` for a name | the gateway does not run or refuses the page, or its name server does not answer. The log of the gateway and the console of the browser say more |
| `refused: the origin is not allowed` in its log | add the page with `-origin` |
| `refused: wrong token` | the token of the page is another one |
| `No route to host` | the rules of the gateway deny the address, or nothing is there. `-verbose` shows which |
| ping has no answer, TCP works | the server allows no ping sockets to the gateway, and the gateway says so at its start. On Linux, set the sysctl `net.ipv4.ping_group_range` to `0 2147483647`. Docker does that for its containers |
