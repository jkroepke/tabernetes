# Internet for pods

A web page has no sockets. So a pod in the tab reaches other pods and Services,
but outside the cluster only HTTP servers on port 80 that allow the page
([Pod network](Pod%20Network#outside-the-cluster)). With a gateway, the pods in
the tab have a real way out: any TCP connection (HTTPS, databases, SSH), UDP,
ping, and DNS with the real addresses.

There are two kinds of gateway:

- **A node with Docker** ([`join --docker`](Joining%20Nodes#join---docker)) is one as
  soon as it is connected. You do not set up anything.
- **The [backend](Backend)**, a small server that you run yourself, for a page that has
  the internet for its pods without a node. It is off without a token, and there
  is no public one.

## Through a Docker node

```mermaid
flowchart LR
  subgraph browser["Browser tab"]
    dpod["Pod"] --> dworker["Worker of the pod"]
  end
  dworker -- "WebRTC connection of the node" --> agent["Agent in the node container"]
  agent -- "TCP, UDP, ping, DNS" --> net["Internet"]
```

Type `join`, start the node, and the pods in the tab reach the internet, also
those that ran before. The names have their real addresses then. When the node
leaves, open connections end, and it is as before: only HTTP through the
browser.

With several nodes, a pod uses one of them at a time, normally the one that came
first. When that node stops, its open connections end, and new ones go through
another node at once. When a node crashes or loses its network, the browser needs
about 15 to 20 seconds to notice, and until then new connections of the pod fail. A
node that comes back takes no pods away from the other one.

The connections come from the computer of the node, with its address. There is no
token: only the tabs of your cluster have a connection to the node. The pods in
the tab reach less than the pods on the node. [Private networks](#who-can-reach-what),
such as the one of your home, are closed for them. To open one, start the
node with `-gateway-allow`, in front of the token:

```bash
docker run ... ghcr.io/jkroepke/tabernetes:latest -gateway-allow 192.168.1.0/24 join <token>
```

A page turns this off with the option [`outgoing: { pods: [] }`](Outgoing%20Connections#pods). A page that has a
server as its gateway uses that one, not the node, unless the list says `["node", "backend"]`. A node with an image from before this
feature is no gateway, and nothing else of it changes.

## Through the backend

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

### Turn it on

Give the backend a token, on your computer:

```bash
cd backend
GATEWAY_TOKEN=a-long-random-token go run .
```

On [a server](Backend#on-a-server), the token goes into the file `.env`. The page gets the same token:

```js
import { createCluster } from "@jkroepke/tabernetes";

createCluster({
  terminal: document.getElementById("terminal"),
  assets: "/tabernetes/",
  backend: { url: "http://localhost:8090", token: "a-long-random-token" },
});
```

Then a pod reaches the internet:

```bash
kubectl run -it --rm test --image=alpine -- sh
apk add curl
curl https://example.com
ping -c 3 example.com
```

A page that has its images from elsewhere can use the gateway alone:
`outgoing: { pods: [{ url: "wss://backend.example.com/gateway", token: "..." }] }`.

## Who can reach what

This is about the backend. Points 3 and 5 hold for a Docker node too, but it has no limit
of 100 pods.

The connections of the pods come from the gateway. So whoever may use it acts
with the address of your server and from its network. Five things limit that:

1. **The token.** The gateway refuses a client without it. It has at least 16
   characters. The page needs the token too, so **everyone who can open the page
   can read it**. For a public page it is no secret, and the gateway is an open
   proxy for its visitors. Put a login in front of the page, or let the server of the page make
   the page with the token only for people that you know.
2. **The origin of the page** (`ORIGIN`). A browser tells the gateway which
   page connects, and only the pages of the list may. Without the option, these
   are pages on `localhost`. This stops other web pages, but not a program that
   is no browser: for that there is the token.
3. **Private networks are closed.** The pods do not reach `10.0.0.0/8`,
   `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`, multicast,
   the other reserved networks, and the metadata service of a cloud
   (`169.254.169.254`). They do not reach the addresses of the server itself
   (in a container, it knows only those of the container: deny a public address of the computer with `GATEWAY_DENY`)
   and, against spam, port 25. The gateway checks the address of each connection, so a name that
   points to a private address is no way around it.
4. **Your rules.** `GATEWAY_ALLOW` opens a private network or one port in it, and
   `GATEWAY_DENY` closes something, also what the other one opens. For example
   `GATEWAY_ALLOW=192.168.1.0/24,10.0.0.5:5432` and `GATEWAY_DENY=192.168.1.1`.
5. **Limits.** At most 100 pods at the same time (`GATEWAY_MAX_CLIENTS`), and 256 open connections and
   flows for each (`GATEWAY_MAX_STREAMS`).

Everyone with the token has the same rights: there are no users. The
gateway does not limit the bandwidth. A name server
inside your network (`GATEWAY_DNS`) tells the pods the names that it knows, also when they do
not reach the addresses. A firewall of the server, or a network of its own for the container, is
a good second line.

In the cluster, [NetworkPolicies](Pod%20Network#networkpolicies) limit the way out
of a pod, with the real addresses. They are for the user of the cluster and no
protection for your server, because the user can change them.

If a public page uses a gateway on the computer or in the local network of the
visitor, Chrome asks the visitor for permission (since Chrome 147).

## What goes through it

- The pods of the tabs, and the node of [`join --here`](Joining%20Nodes#a-node-in-the-tab)
  with its pods.
- The pods of [another browser](Joining%20Nodes#another-browser)
  (`join --remote`), also of a real node there (`--kubelet real`). That browser gets the address and the token of the gateway and connects
  itself, so a backend on `localhost` does not work for a phone.
- Through a Docker node: only the pods of the tabs, the node of `join --here` in a tab, and the
  pods of another browser without a real node.
- Not the pods on nodes with Docker: they have the network of their computer.
- Not the commands of the terminal (`curl`, `git clone`, `helm`): they use the
  `fetch()` of the browser as before, and [servers of their own](Outgoing%20Connections#git) after a limit.
- Not the images of the pods in the tab: the browser loads them, from the
  [registry mirrors](Registry%20Mirrors). A Docker node also gets images for it, but
  [in another way](Registry%20Mirrors#through-a-docker-node) with [a list of its own](Outgoing%20Connections#images).

The way goes out only: nobody on the internet can open a connection to a pod.
There is no IPv6. A pod gets no IPv6 addresses for a name, so programs use IPv4.

## When it does not work

| What you see | Why |
| --- | --- |
| `bad address`, `SERVFAIL` for a name | the gateway does not run or refuses the page, or its name server does not answer. The log of the gateway and the console of the browser say more |
| `refused: the origin is not allowed` in its log | add the page to `ORIGIN` |
| `refused: wrong token` | the token of the page is another one |
| `No route to host` | the rules of the gateway deny the address, or nothing is there. `VERBOSE=true` shows which |
| ping has no answer, TCP works | the server allows no ping sockets to the gateway, and the gateway says so at its start. On Linux, set the sysctl `net.ipv4.ping_group_range` to `0 2147483647`. Docker does that for its containers |
