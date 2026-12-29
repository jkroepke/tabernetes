# Backend

A page with Tabernetes needs only static files. But a browser cannot read from Docker Hub, and it
has no sockets. The backend is one small server for that. You run it yourself, and there is no public one:

| Path | What it does | Needs |
| --- | --- | --- |
| `/mirror/<registry>/` | passes on the images of a [registry](Registry%20Mirrors), with the headers that a browser asks for | |
| `/index/<registry>/` | lets a pod start [before its whole image is there](Registry%20Mirrors#start-a-pod-before-its-whole-image-is-there) | Chrome or Edge |
| `/github/` | gets [the files of GitHub releases](#files-of-github) for `kubectl apply -f`, kustomize, `curl` and `helm` | |
| `/relay/` | helps [other browsers and paired nodes](Joining%20Nodes#paired-nodes) to find the cluster, in place of `ntfy.sh` | |
| `/gateway` | gives the pods [the internet](Internet%20for%20Pods): TCP, UDP, ping and DNS | a token |
| `/turn` | [connects two browsers](#turn-server) that find no direct way to each other | to be turned on |

```mermaid
flowchart LR
  subgraph browser["Browser"]
    page["Page"]
    pod["Pods"]
  end
  phone["Phone, Docker node"]
  subgraph backend["Backend"]
    mirror["/mirror, /index"]
    github["/github"]
    relay["/relay"]
    gateway["/gateway"]
    turn["TURN server"]
  end
  page -- "images" --> mirror
  page -- "manifests" --> github
  page <-- "how to connect" --> relay
  phone <-- "how to connect" --> relay
  pod -- "WebSocket" --> gateway
  mirror --> registries["docker.io, ghcr.io, ..."]
  github --> gh["github.com"]
  gateway --> internet["Internet"]
  page <== "WebRTC, the direct way" ==> phone
  page <-. "WebRTC, if there is no direct way" .-> turn <-.-> phone
```

## Try it on your computer

You need Go and a checkout of the repository:

```bash
cd backend
go run .
```

It listens on `127.0.0.1:8090` for pages on `localhost`. The page gets one option:

```js
import { createCluster } from "@jkroepke/tabernetes";

createCluster({
  terminal: document.getElementById("terminal"),
  assets: "/tabernetes/",
  backend: "http://localhost:8090",
});
```

Now `kubectl run web --image=nginx` pulls through it.

## On a server

You need a server with Docker, the ports 80 and 443 open, and a DNS name that points to it. Take
[compose.yaml](https://github.com/jkroepke/tabernetes/blob/main/backend/compose.yaml) and put a file
`.env` beside it:

```shell
BACKEND_HOST=backend.example.com
ORIGIN=https://www.example.com
```

`ORIGIN` is the page that may use the backend. Then start it:

```bash
docker compose up -d --build
```

Docker builds the backend from the source, there is no image to pull yet. Caddy stands in front of it and
gets the certificate. To stay on one version, replace `main` in `compose.yaml` with the tag of a release
that has the directory `backend`. In the page:

```js
backend: "https://backend.example.com",
```

If the page has a Content Security Policy, its `connect-src` needs `https://backend.example.com`, and
`wss://backend.example.com` for the gateway.

Check it with the headers that a browser sends:

```console
$ curl -i -H 'Origin: https://www.example.com' https://backend.example.com/mirror/docker.io/v2/library/nginx/manifests/alpine
HTTP/2 200
```

| Answer | What it means |
| --- | --- |
| `200` | It works. |
| `403` `the origin of the page is not allowed` | The page is not in `ORIGIN`. |
| `403` `... is not in the list of the mirror` | The registry is not in `REGISTRY_MIRROR`. |
| `401`, `404` | The registry does not know the image, or it needs a login. |
| `429` | The registry got too many requests from your server, see [Limits of Docker Hub](Registry%20Mirrors#limits-of-docker-hub). |
| `502` | The registry does not answer. The log of the backend says more. |

## Turn parts on and off

`FEATURES` is the list of the parts that run. The default is all but the TURN server:

```shell
FEATURES=mirror,index,github,relay,gateway
```

Leave out what you do not want, or add `turn`. The gateway also needs its token. If you turn off a part that is
in the default, tell the page, or it asks for it in vain:

```js
backend: { url: "https://backend.example.com", features: ["mirror", "index"] },
```

## Files of GitHub

Many projects have their manifest in a GitHub release, and GitHub does not let a page read it from there. With the option
`backend`, this works in the terminal:

```sh
kubectl apply --server-side -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.1/standard-install.yaml
```

So do such links in the `resources` of a `kustomization.yaml`, and `helm` with charts that are in a release.

`git clone` and `kubectl apply -k github.com/...` ask the API of GitHub for the list of the files. It answers 60 requests per hour
to an address, which all visitors in one office or school share, and each clone takes two. After that, the page
asks the backend, and the limit of your server counts. A token raises it to 5000:

```shell
GITHUB_API_TOKEN=github_pat_...
```

Make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with "Public repositories" and no
permissions. **Do not take one that can read private repositories**: every visitor could list their files.

The backend passes on only files of releases, up to 32 MiB each, and these lists. The content of the files of a repository comes
from GitHub directly.

## TURN server

[`join`](Joining%20Nodes) connects browsers and nodes directly, with WebRTC. Some networks do not allow that: mobile
networks, companies, or routers that change the port for each connection. Then `join` fails, unless a TURN
server stands in the middle and passes the data on. The backend can be one:

```shell
FEATURES=mirror,index,github,relay,gateway,turn
TURN_IP=203.0.113.7
```

`TURN_IP` is the public IPv4 address of your server. The TURN server does not go through HTTPS, so
it needs ports of its own. Open them in the firewall, and remove the `#` before `ports` of the backend in
`compose.yaml`:

| Port | For |
| --- | --- |
| 3478, UDP and TCP | the browsers |
| 49160 to 49259, UDP | the connections, one or more for each |

If the name of the backend does not lead to your server itself, for example with Cloudflare in front, set
`TURN_HOST` to a name or an address that does.

The page needs no change: with the option `backend`, `join` asks for the TURN server before each connection.
The browser takes the direct way if there is one, and the TURN server only if not.

- **It costs traffic.** Everything between the two sides goes through your server, so it is off by default. A connection gets
  20 Mbit/s in each direction (`TURN_MAX_RATE`).
- **It cannot read the data**, which is encrypted from one side to the other.
- **It is no open relay.** The pages get a login that is good for ten minutes. The server passes on only WebRTC, only to
  somebody who takes part in the connection, and not into private networks. `TURN_ALLOW` opens
  one, if the other side is in the same network as the server.
- **It is of little use for an attack.** An address that has not asked for the connection gets at most 8 kB per second
  from a client.
- A network that allows nothing but HTTPS on port 443 blocks it too.

## Settings

Each is a variable of the environment, or a flag: `REGISTRY_MIRROR` is `-registry-mirror`. Lists have commas
in between.

| Variable | What | Default |
| --- | --- | --- |
| `FEATURES` | [the parts that run](#turn-parts-on-and-off): `mirror`, `index`, `github`, `relay`, `gateway`, `turn` | `mirror,index,github,relay,gateway` |
| `ORIGIN` | the pages that may use the backend, such as `https://www.example.com`; `*` is every page | pages on `localhost` |
| `LISTEN` | the address of the server | `127.0.0.1:8090`, in the container `:8090` |
| `REGISTRY_MIRROR` | the registries that pages may pull from. `name=URL` asks another server, such as [a cache](Registry%20Mirrors#a-cache) | `docker.io,ghcr.io,quay.io,registry.k8s.io` |
| `DOCKER_AUTH_CONFIG` | logins for the registries, as the text of a `config.json` of Docker | none |
| `INDEX_DIR` | the directory for the index files | `tabernetes-index` in the cache directory of the user, in the container the volume `/index` |
| `INDEX_KEEP` | when an index that nobody asked for goes; `0` keeps all | `168h` |
| `GITHUB_API_TOKEN` | a token for [the API of GitHub](#files-of-github), for more requests | none |
| `GATEWAY_TOKEN` | the token of the gateway. Without it there is no gateway | none |
| `GATEWAY_TOKEN_FILE` | a file with the token instead | none |
| `GATEWAY_ALLOW`, `GATEWAY_DENY` | `CIDR[:port]` that the pods reach, or not | see [Who can reach what](Internet%20for%20Pods#who-can-reach-what) |
| `GATEWAY_DNS` | the name server of the pods, `IP[:port]` | the one of the server |
| `GATEWAY_MAX_CLIENTS`, `GATEWAY_MAX_STREAMS` | how many pods can be connected, and how many connections each can have | `100`, `256` |
| `TURN_IP` | the public IPv4 address of the server, for the TURN server | none |
| `TURN_HOST` | the name of the TURN server for the pages | the one of the backend |
| `TURN_LISTEN`, `TURN_PORTS` | its address for UDP and TCP, and the UDP ports of the connections | `:3478`, `49160-49259` |
| `TURN_MAX_RATE` | Mbit/s for a connection, in each direction | `20` |
| `TURN_ALLOW` | `CIDR[:port]` that it reaches although it is private | none |
| `TLS_CERT`, `TLS_KEY` | the files of a certificate, without a reverse proxy | none |
| `VERBOSE` | `true` logs every connection of the pods and the requests of other pages | `false` |

If you change `REGISTRY_MIRROR`, tell the page the names too:

```js
backend: { url: "https://backend.example.com", registries: ["docker.io", "public.ecr.aws"] },
```

The options `registry`, `gateway`, `relay` and `turn` of the page win over the backend, so you can have one of them
elsewhere.

## Who can use it

A backend that is open to everybody is a free proxy on your traffic. So it answers only the pages in
`ORIGIN`: a browser adds this header by itself, and a page cannot change it. Other pages and `docker pull`
get `403`.

This is no login. A program can send any header, and everyone who can open your page can use the backend. So:

- **Do not give it a login that can read private images, or a token for private repositories.** It would hand them to every visitor.
- **Think twice about the gateway on a public page.** Its token is in the page, and with it a visitor acts from the network of your server.
  [Internet for pods](Internet%20for%20Pods#who-can-reach-what) says what limits that.
- **It has no rate limit.** If you need one, set it in the reverse proxy in front of it. A pod makes up to
  about 80 requests for a large image, so do not set it too low.
- **A login in front of it** keeps out programs that do not know it. Set it in the reverse proxy (Basic auth) and give it to the page:
  `backend: "https://user:password@backend.example.com"`. Everyone who can open the page can read it there.
  - It works for `/mirror/`, `/index/`, `/github/` and `/turn`. Let `/relay/` and `/gateway` through without one, because a
    browser cannot send it there. The gateway has its token.
  - Let requests with the method `OPTIONS` through without one. A browser asks with them first whether it may send
    the login.
- The relay carries only small, sealed messages, keeps them for a minute, and cannot read them. It also answers
  programs without an `Origin`, because nodes in Docker have none.
