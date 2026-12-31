# Outgoing connections

A web page cannot open connections as a program can. It has only `fetch()`, which reads just the servers that
allow it (CORS), and Docker Hub and the other large registries do not. So the page has
several connections to the outside:

| Connection | What it is | You need |
| --- | --- | --- |
| the browser itself | `fetch()`, to servers that send CORS headers | nothing |
| `"backend"` | the [backend](Backend), the server of Tabernetes, for everything here | a server |
| `"extension"` | the [browser extension](Browser%20Extension), only for images | a visitor who installs it |
| `"node"` | a [node with Docker](Joining%20Nodes#join---docker), while it is connected | a computer with Docker |
| a CORS proxy | a [Cloudflare Worker](Cloudflare%20Worker), or [one of your own](Registry%20Mirrors#cors-proxy), for images and `git clone` | that server, or an account at Cloudflare |

The backend and a CORS proxy are not the same:

- The **backend** is the server of Tabernetes. It gets the images, has an index with which pods
  start before their whole image is there, and brings the internet for pods and the relay of `join`.
- A **CORS proxy** only passes requests on to a registry or to GitHub and adds the CORS headers to the answers, so that
  the page can read them. It knows nothing of Tabernetes.

```mermaid
flowchart LR
  subgraph browser["Browser tab"]
    images["Images of the pods"]
    pods["Pods"]
    terminal["Terminal"]
  end
  backend["Backend"]
  server["CORS proxy"]
  extension["Browser extension"]
  node["Docker node"]
  net["Registries and the internet"]
  images -- "HTTPS" --> backend
  images -- "HTTPS" --> server
  images -- "messages" --> extension
  images -- "WebRTC" --> node
  pods -- "WebSocket" --> backend
  pods -- "WebRTC" --> node
  terminal -- "fetch()" --> net
  terminal -. "git clone, after the limit of GitHub" .-> backend & server
  backend --> net
  server --> net
  extension --> net
  node --> net
```

## What uses which connection

| What goes out | Connections, in their default order | At the end |
| --- | --- | --- |
| [Images](Registry%20Mirrors) of the pods in the tab | `"backend"`, `"extension"`, `"node"` | the registry itself, if it sends CORS headers and needs no login |
| Images of the pods on a node of [`join --here`](Joining%20Nodes#a-node-in-the-tab) | the servers of the same list | |
| [TCP, UDP, ping and DNS](Internet%20for%20Pods) of these pods | `"backend"` with a token, `"node"` | only HTTP on port 80, to servers that send CORS headers |
| Charts of `helm` from OCI registries | the first mirror or CORS proxy of the registry in the list of the images | the registry itself |
| `git clone`, `git pull` and bases of kustomize on GitHub | the browser itself, and `"backend"` after the limit of GitHub | |
| `curl`, `wget`, `helm repo`, `kubectl apply -f https://...` | always the browser itself | |

Nodes with Docker and their pods use the network of their computer. How nodes and browsers find each other
is a topic of its own: [Joining nodes](Joining%20Nodes).

## Set it up

Most pages need one line, or none if the browser extension or a Docker node is enough:

```js
createCluster({
  terminal: element,
  assets: "/tabernetes/",
  backend: "https://backend.example.com",
});
```

The option `outgoing` changes which connections there are, and their order:

```js
import { createCluster, Outgoing } from "@jkroepke/tabernetes";

createCluster({
  terminal: element,
  assets: "/tabernetes/",
  backend: "https://backend.example.com",
  outgoing: {
    images: [new URL("https://mirror.example.com"), Outgoing.Backend, Outgoing.Extension, Outgoing.Node],
    pods: [Outgoing.Node],
    git: [new URL("https://mirror.example.com"), Outgoing.Backend],
  },
});
```

`Outgoing.Backend` is the string `"backend"`, `Outgoing.Extension` is `"extension"` and `Outgoing.Node` is `"node"`. You can write these too, for example in JSON.
A list replaces the default. A connection that is not there is left out, such as `"backend"` without the option `backend`.

### Images

| In the list | The images come from |
| --- | --- |
| `"backend"` | the server of the option `backend` |
| `"extension"` | the [browser extension](Browser%20Extension) of the visitor, which asks the registry itself. Without it, the page asks the next one |
| `"node"` | a connected Docker node, which asks the registry itself |
| `new URL("https://mirror.example.com")` | a server with the paths of the backend, `/mirror/<registry>/`, such as the [Cloudflare Worker](Cloudflare%20Worker) |
| `{ url: "https://mirror.example.com", registries: ["docker.io", "gcr.io"] }` | the same, with the registries that it has. Default: docker.io, ghcr.io, quay.io and registry.k8s.io |
| `{ "docker.io": "https://hub-mirror.example.com" }` | [any CORS proxy](Registry%20Mirrors#cors-proxy), by its registry |

- If one fails, the page asks the next one: the server is down, does not have the registry, or Docker Hub
  allows it no more pulls. If the registry says that there is no such image, that is the answer.
- With the index of a `backend`, a pod starts [before its whole image is
  there](Registry%20Mirrors#start-a-pod-before-its-whole-image-is-there), also when a CORS proxy of the
  list brings the image. It does not work for images through the extension or a Docker node, and a layer that has begun this way
  comes only from the servers of the list.
- `images: []` leaves only the registry itself.

### Pods

| In the list | The connections go through |
| --- | --- |
| `"backend"` | the gateway of the option `backend`, if that has a `token` |
| `"node"` | a connected Docker node |
| `{ url: "wss://gateway.example.com/gateway", token: "..." }`, or a `URL` | another gateway |

- The pods use the first connection that is there. A server always counts as there, so what stands behind it is
  never used. With `["node", "backend"]`, the pods use the node while one is connected, and the backend otherwise.
- `pods: []` leaves only HTTP through the browser.

### Git

The API of GitHub answers a web page itself, but only 60 requests per hour from one address, and a
[`git clone`](Terminal) takes two. In a company or a classroom, everyone may have the same address. After the
limit, `git clone` asks the servers of this list, which get the repository as one archive:

| In the list | The archive comes from |
| --- | --- |
| `"backend"` | the server of the option `backend` |
| `new URL("https://mirror.example.com")`, or `{ url: "..." }` | the [Cloudflare Worker](Cloudflare%20Worker), or another server with the path `/git` of the backend |

- Only public repositories on github.com, and up to 64 MB of files.
- An archive lacks the files that the repository marks with `export-ignore`, often tests and documents.
- `git: []` turns it off: `git clone` then says when GitHub answers again.

## Who sees what

- Everyone who can open the page can read its options, also a login or a token in them.
- A server or a node that brings images knows which ones. The page checks their digests, so it cannot change
  them. Only a pod that starts before its whole image is there runs on data that is not checked yet.
- A server that brings an archive knows the repository, and the page cannot check the files as it does with images.
- Docker Hub counts the pulls for the address that asks: the one of your server, of the visitor with the extension, or of the node.
- [Who can reach what](Internet%20for%20Pods#who-can-reach-what) has the rules for the connections of the pods.
- If the page has a Content Security Policy, its `connect-src` needs every server of the lists.
