# Registry Mirrors

Pods in the tab pull their images with `fetch()`, so the rules of the browser
apply: a registry must send CORS headers, or the page cannot read its answer.
Docker Hub and ghcr.io send none. A mirror under your control solves this: it
gets an image from the original registry and answers with the CORS headers.
[Outgoing connections](Outgoing%20Connections) shows all connections and their order.
Without a server, a [Docker node](#through-a-docker-node) does it while it is connected, or the
[browser extension](Browser%20Extension) of the visitor.

The [backend](Backend) has a mirror for all registries of its list. Set it up as described there, and the page
needs one option:

```js
backend: "https://backend.example.com",
```

Without a server, a [Cloudflare Worker](Cloudflare%20Worker) can be the mirror.

```mermaid
flowchart LR
  tab["Pod worker in the tab"] -- "fetch() with Origin" --> backend["Backend<br/>/mirror/docker.io, /mirror/ghcr.io, ..."]
  backend --> hub["registry-1.docker.io"]
  backend --> ghcr["ghcr.io"]
  backend --> quay["quay.io"]
```

Some registries have copies of the images of another one. They need no mirror:
the mirror of `docker.io` also serves `public.ecr.aws/docker/...` and
`mirror.gcr.io/...`, and the one of `ghcr.io` serves `reg.kyverno.io/...`.

## Through a Docker node

A node with Docker ([`join --docker`](Joining%20Nodes#join---docker)) gets images for the pods in the
tab too, over the connection that it has with the page. You do not set up anything: type `join`, start the
node, and a pod in the tab can use an image of any public registry.

```mermaid
flowchart LR
  tab["Pod worker in the tab"] -- "WebRTC connection of the node" --> agent["Agent in the node container"]
  agent --> registries["docker.io, ghcr.io, quay.io, ..."]
```

By default, the node comes last: it gets the images that the backend and the [browser
extension](Browser%20Extension) do not have or cannot get. The
option [`outgoing`](Outgoing%20Connections#images) changes the order:

```js
createCluster({
  terminal: element,
  backend: "https://backend.example.com",
  outgoing: { images: ["node", "backend", "extension"] },
});
```

- It helps only after the join. A pod that waits with `ImagePullBackOff` gets its image at the next try of the
  kubelet.
- Large images can take longer than from a mirror, and a pod does not start [before its whole image is
  there](#start-a-pod-before-its-whole-image-is-there).
- The pulls count for the [limits of Docker Hub](#limits-of-docker-hub) of the address of the node.
- The node has no logins, so it gets only public images. It reaches no registry in a
  [private network](Internet%20for%20Pods#who-can-reach-what), unless it runs with `-gateway-allow`, and none
  without TLS.
- The image of `join --here` comes this way too, when no mirror of the page gives it.
- A node with an image from before this feature gets no images for the page.

## Limits of Docker Hub

Docker Hub allows only a limited number of pulls per hour and IP address
without an account, and all visitors of your page share the address of the
backend. A browser keeps the images that it has pulled, but the backend keeps
nothing, so every new visitor counts. Two things help.

### An account

An account gives a higher limit. Create an access token that can only read public
repositories, and add it to `.env` in one line:

```shell
DOCKER_AUTH_CONFIG='{"auths":{"docker.io":{"username":"<user>","password":"<token>"}}}'
```

It is the format of `~/.docker/config.json`, also with `auth`. The logins in a credential helper, as
Docker Desktop has them, are not in that file. Do not use a token that can read
private repositories: the mirror would hand their images to every visitor.

### A cache

A `registry:3` between the backend and Docker Hub gets each image once and keeps it for a week. Add it to
the services in `compose.yaml`:

```yaml
  docker-io:
    image: registry:3
    restart: unless-stopped
    environment:
      REGISTRY_PROXY_REMOTEURL: https://registry-1.docker.io
      REGISTRY_PROXY_TTL: 168h
      REGISTRY_STORAGE_DELETE_ENABLED: "true"
      OTEL_TRACES_EXPORTER: none
      # The account belongs here then.
      REGISTRY_PROXY_USERNAME: ${DOCKERHUB_USERNAME:-}
      REGISTRY_PROXY_PASSWORD: ${DOCKERHUB_TOKEN:-}
    volumes: ["docker-io:/var/lib/registry"]
```

Add `docker-io:` to `volumes` at the end of the file, and tell the backend to ask it, in `.env`:

```shell
REGISTRY_MIRROR=docker.io=http://docker-io:5000,ghcr.io,quay.io,registry.k8s.io
```

One `registry:3` is a cache of exactly one registry.

## Start a pod before its whole image is there

A first visitor waits for the download of the image, and most programs read only
a small part of it to start. With the index of the backend, the pod
starts as soon as the first parts are there, and the rest follows in the
background. The images stay as they are: the backend reads a layer
once and writes down where its files are and from where it can be unpacked.

The first pull of a layer works as before and makes the backend create the index,
which takes a few seconds. The next visitors use it. The index has about 2 to 7 %
of the size of the layer. The backend deletes an index that nobody asked for in a
week (`INDEX_KEEP`), and makes it again at the next pull.

The backend also learns which parts a program needs to start. When the program is
up, the page tells the backend what it read, in the order of the reads. The pages
after it get these parts at once, instead of one after the other when the program
asks for them. This helps most on a fast connection or far away from the mirror.

It works in Chrome and Edge. Firefox and Safari pull whole layers, as does every
browser when the backend has no index.

To see it, start a pod in the page, for example `kubectl run web --image=nginx`. The log of
the backend then has a line for each layer of 1 MiB or more:

```console
$ docker compose logs backend
docker.io/library/nginx sha256:fe837e60...: 1241190 bytes in 687ms
```

Now run `forget` in the terminal, which deletes the images of the browser, reload
the page and start the same pod in Chrome. The network panel of the developer tools shows requests to `/index/` with the status
`200`, and requests to `/blobs/` with `206`.

| What you see | What it means |
| --- | --- |
| `404` for `/index/` on the first pull | Normal, the backend makes the index now. |
| `404` for `/index/` on every pull | The log of the backend says why. A layer that is not a plain gzip file always comes as a whole. |
| No request to `/index/` | The image is already in the browser, or the browser is not Chrome or Edge. |

The page checks the digest of a layer once all of it is there. Until then, a pod
runs on data that only TLS protects, so use only a backend that you trust.

Everybody who may use the backend may also tell it which parts come
first. It keeps the last five lists per image and layer and uses the parts that at
least half of them have. A wrong list can make a start slower, but it cannot
change what a pod gets.

## CORS proxy

The list `images` of the option [`outgoing`](Outgoing%20Connections#images) takes any CORS proxy, by its registry. That is
a server that passes the requests on to the registry and adds the CORS headers. It can also keep the images, as
`registry:3` does:

```js
createCluster({
  terminal: element,
  backend: "https://backend.example.com",
  outgoing: {
    images: [
      { "docker.io": "https://user:password@docker-io.mirror.example.com" },
      "backend",
      "extension",
      "node",
    ],
  },
});
```

If the backend has an index, the pods use it for these images too.

A login in the URL (Basic auth) goes only to that proxy, as `Authorization` header. It keeps bots away but
is no secret, because everybody can read it in the source of the page.
[Embedding](Embedding#images-and-the-internet-for-the-pods) lists the headers that it must send. The attribute `data-registry` takes the
same map as JSON.

### From the setup with Traefik

This page used to show a Compose file with Traefik, a `registry:3` for each registry and an index
service (`indexer/`). Such a setup goes on working, but the index service is part of the backend now:
the build path `#main:indexer` is gone. Use the backend in its place, or stay on the tag of an older release.
