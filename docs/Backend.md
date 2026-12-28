# Backend

A page with Tabernetes needs only static files. But a browser cannot read from Docker Hub, and it
has no sockets. The backend is one small server for that. You run it yourself, and there is no public one:

| Path | What it does | Needs |
| --- | --- | --- |
| `/mirror/<registry>/` | passes on the images of a [registry](Registry%20Mirrors), with the headers that a browser asks for | |
| `/index/<registry>/` | lets a pod start [before its whole image is there](Registry%20Mirrors#start-a-pod-before-its-whole-image-is-there) | Chrome or Edge |
| `/relay/` | helps [other browsers and paired nodes](Joining%20Nodes#paired-nodes) to find the cluster, in place of `ntfy.sh` | |
| `/gateway` | gives the pods [the internet](Internet%20for%20Pods): TCP, UDP, ping and DNS | a token |

```mermaid
flowchart LR
  subgraph browser["Browser"]
    page["Page"]
    pod["Pods"]
  end
  phone["Phone, Docker node"]
  subgraph backend["Backend"]
    mirror["/mirror, /index"]
    relay["/relay"]
    gateway["/gateway"]
  end
  page -- "images" --> mirror
  page <-- "how to connect" --> relay
  phone <-- "how to connect" --> relay
  pod -- "WebSocket" --> gateway
  mirror --> registries["docker.io, ghcr.io, ..."]
  gateway --> internet["Internet"]
  page <== "WebRTC, not through the backend" ==> phone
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

createCluster(document.getElementById("terminal"), {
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

## Settings

Each is a variable of the environment, or a flag: `REGISTRY_MIRROR` is `-registry-mirror`. Lists have commas
in between.

| Variable | What | Default |
| --- | --- | --- |
| `ORIGIN` | the pages that may use the backend, such as `https://www.example.com`; `*` is every page | pages on `localhost` |
| `LISTEN` | the address of the server | `127.0.0.1:8090`, in the container `:8090` |
| `REGISTRY_MIRROR` | the registries that pages may pull from. `name=URL` asks another server, such as [a cache](Registry%20Mirrors#a-cache) | `docker.io,ghcr.io,quay.io,registry.k8s.io` |
| `DOCKER_AUTH_CONFIG` | logins for the registries, as the text of a `config.json` of Docker | none |
| `INDEX_DIR` | the directory for the index files | `tabernetes-index` in the cache directory of the user, in the container the volume `/index` |
| `INDEX_KEEP` | when an index that nobody asked for goes; `0` keeps all | `168h` |
| `GATEWAY_TOKEN` | the token of the gateway. Without it there is no gateway | none |
| `GATEWAY_TOKEN_FILE` | a file with the token instead | none |
| `GATEWAY_ALLOW`, `GATEWAY_DENY` | `CIDR[:port]` that the pods reach, or not | see [Who can reach what](Internet%20for%20Pods#who-can-reach-what) |
| `GATEWAY_DNS` | the name server of the pods, `IP[:port]` | the one of the server |
| `GATEWAY_MAX_CLIENTS`, `GATEWAY_MAX_STREAMS` | how many pods can be connected, and how many connections each can have | `100`, `256` |
| `TLS_CERT`, `TLS_KEY` | the files of a certificate, without a reverse proxy | none |
| `VERBOSE` | `true` logs every connection of the pods and the requests of other pages | `false` |

If you change `REGISTRY_MIRROR`, tell the page the names too:

```js
backend: { url: "https://backend.example.com", registries: ["docker.io", "public.ecr.aws"] },
```

The options `registry`, `gateway` and `relay` of the page win over the backend, so you can have one of them
elsewhere.

## Who can use it

A backend that is open to everybody is a free proxy on your traffic. So it answers only the pages in
`ORIGIN`: a browser adds this header by itself, and a page cannot change it. Other pages and `docker pull`
get `403`.

This is no login. A program can send any header, and everyone who can open your page can use the backend. So:

- **Do not give it a login that can read private images.** It would hand them to every visitor.
- **Think twice about the gateway on a public page.** Its token is in the page, and with it a visitor acts from the network of your server.
  [Internet for pods](Internet%20for%20Pods#who-can-reach-what) says what limits that.
- **It has no rate limit.** If you need one, set it in the reverse proxy in front of it. A pod makes up to
  about 80 requests for a large image, so do not set it too low.
- The relay carries only small, sealed messages, keeps them for a minute, and cannot read them. It also answers
  programs without an `Origin`, because nodes in Docker have none.
