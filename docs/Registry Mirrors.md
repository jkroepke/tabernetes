# Registry Mirrors

Pods in the tab pull their images with `fetch()`, so the rules of the browser
apply: a registry must send CORS headers, or the page cannot read its answer.
Docker Hub and ghcr.io send none. A mirror under your control solves this. It
is a pull-through cache: it gets an image from the original registry on the
first pull, keeps it, and answers with the CORS headers.

```mermaid
flowchart LR
  tab["Pod worker in the tab"] -- "fetch() with Origin,<br/>Sec-Fetch-* and login" --> proxy["Traefik<br/>(TLS, CORS, checks)"]
  proxy --> hub["registry:3<br/>cache of docker.io"]
  proxy --> ghcr["registry:3<br/>cache of ghcr.io"]
  hub --> dockerio["registry-1.docker.io"]
  ghcr --> ghcrio["ghcr.io"]
```

One `registry:3` is a mirror of exactly one registry, so every registry needs
a container, a volume and a hostname of its own.

Some registries have copies of the images of another one. They need no mirror:
the mirror of `docker.io` also serves `public.ecr.aws/docker/...` and
`mirror.gcr.io/...`, and the one of `ghcr.io` serves `reg.kyverno.io/...`.

## Set it up

You need a server with Docker and port 443 open, and a DNS name per mirror that
points to it. The example uses `docker-io.mirror.example.com` and
`ghcr-io.mirror.example.com` for a page at `https://www.example.com`. Put two
files into one directory. Only `.env` needs your values:

```shell
MIRROR_DOMAIN=mirror.example.com
PAGE_ORIGIN=https://www.example.com
ACME_EMAIL=you@example.com
# The login. Create it with: openssl passwd -apr1 '<password>'
# Keep the single quotes, the hash contains $.
MIRROR_LOGIN='tabernetes:<hash>'
```

`compose.yaml`:

```yaml
x-environment: &environment
  # The cache drops an image a week after its pull. That needs delete.
  REGISTRY_PROXY_TTL: 168h
  REGISTRY_STORAGE_DELETE_ENABLED: "true"
  OTEL_TRACES_EXPORTER: none

services:
  traefik:
    image: traefik:3
    restart: unless-stopped
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --entrypoints.websecure.address=:443
      - --certificatesresolvers.letsencrypt.acme.email=${ACME_EMAIL}
      - --certificatesresolvers.letsencrypt.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.letsencrypt.acme.tlschallenge=true
    ports:
      - "443:443"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - letsencrypt:/letsencrypt

  docker-io:
    image: registry:3
    restart: unless-stopped
    environment:
      <<: *environment
      REGISTRY_PROXY_REMOTEURL: https://registry-1.docker.io
      # Optional, see "Limits of Docker Hub".
      REGISTRY_PROXY_USERNAME: ${DOCKERHUB_USERNAME:-}
      REGISTRY_PROXY_PASSWORD: ${DOCKERHUB_TOKEN:-}
    volumes:
      - docker-io:/var/lib/registry
    labels:
      traefik.enable: "true"
      # Traefik answers 404 to everything that this rule does not match.
      # OPTIONS never has the login, the CORS middleware answers it.
      traefik.http.routers.docker-io.rule: >-
        Host(`docker-io.${MIRROR_DOMAIN}`) && PathPrefix(`/v2/`) && Header(`Origin`, `${PAGE_ORIGIN}`)
        && (Method(`OPTIONS`) || ((Method(`GET`) || Method(`HEAD`))
        && Header(`Sec-Fetch-Mode`, `cors`) && Header(`Sec-Fetch-Dest`, `empty`)))
      traefik.http.routers.docker-io.entrypoints: websecure
      traefik.http.routers.docker-io.tls.certresolver: letsencrypt
      traefik.http.routers.docker-io.middlewares: mirror-cors,mirror-auth,mirror-ratelimit
      traefik.http.services.docker-io.loadbalancer.server.port: "5000"

      # The middlewares, for all mirrors. CORS comes first, so that the page
      # can read a 401, too.
      traefik.http.middlewares.mirror-cors.headers.accesscontrolalloworiginlist: ${PAGE_ORIGIN}
      traefik.http.middlewares.mirror-cors.headers.accesscontrolallowmethods: GET,HEAD,OPTIONS
      traefik.http.middlewares.mirror-cors.headers.accesscontrolallowheaders: Authorization,Accept,Range
      traefik.http.middlewares.mirror-cors.headers.accesscontrolexposeheaders: Docker-Content-Digest,Content-Length,Content-Type
      traefik.http.middlewares.mirror-cors.headers.accesscontrolmaxage: "86400"
      traefik.http.middlewares.mirror-cors.headers.addvaryheader: "true"
      traefik.http.middlewares.mirror-auth.basicauth.users: ${MIRROR_LOGIN}
      traefik.http.middlewares.mirror-auth.basicauth.removeheader: "true"
      # Requests per second and address.
      traefik.http.middlewares.mirror-ratelimit.ratelimit.average: "20"
      traefik.http.middlewares.mirror-ratelimit.ratelimit.burst: "100"

  ghcr-io:
    image: registry:3
    restart: unless-stopped
    environment:
      <<: *environment
      REGISTRY_PROXY_REMOTEURL: https://ghcr.io
    volumes:
      - ghcr-io:/var/lib/registry
    labels:
      traefik.enable: "true"
      traefik.http.routers.ghcr-io.rule: >-
        Host(`ghcr-io.${MIRROR_DOMAIN}`) && PathPrefix(`/v2/`) && Header(`Origin`, `${PAGE_ORIGIN}`)
        && (Method(`OPTIONS`) || ((Method(`GET`) || Method(`HEAD`))
        && Header(`Sec-Fetch-Mode`, `cors`) && Header(`Sec-Fetch-Dest`, `empty`)))
      traefik.http.routers.ghcr-io.entrypoints: websecure
      traefik.http.routers.ghcr-io.tls.certresolver: letsencrypt
      traefik.http.routers.ghcr-io.middlewares: mirror-cors,mirror-auth,mirror-ratelimit
      traefik.http.services.ghcr-io.loadbalancer.server.port: "5000"

volumes:
  letsencrypt:
  docker-io:
  ghcr-io:
```

Start it with `docker compose up -d`. Traefik gets the certificates from Let's
Encrypt. If you already run Traefik, leave out the service `traefik` and use
the names of your entry point and certificate resolver in the labels.

For another registry, copy the service `ghcr-io`, replace the name everywhere
in it, set its `REGISTRY_PROXY_REMOTEURL`, and add a volume.

## Check it

```bash
curl -s -o /dev/null -w '%{http_code}\n' -u tabernetes:<password> \
  -H 'Origin: https://www.example.com' \
  -H 'Sec-Fetch-Mode: cors' -H 'Sec-Fetch-Dest: empty' \
  https://docker-io.mirror.example.com/v2/library/nginx/manifests/alpine
```

| Answer | What it means |
| --- | --- |
| `200` | The mirror works. |
| `401` | The login is missing or wrong. |
| `429` | Too many requests from one address, see `mirror-ratelimit`. |
| `404` | The `Origin` or a `Sec-Fetch-*` header is missing or wrong, or the image does not exist. |

## Tell the page

The setting is a map from the name of the registry to its mirror. The login
goes into the URL, and the page sends it as `Authorization` header, only to
that mirror. In the npm package:

```js
createCluster(element, {
  registry: {
    "docker.io": "https://tabernetes:<password>@docker-io.mirror.example.com",
    "ghcr.io": "https://tabernetes:<password>@ghcr-io.mirror.example.com",
  },
});
```

The attribute `data-registry` takes the same map as JSON, see [Embedding](Embedding). If the
page has a Content Security Policy, its `connect-src` needs both hosts,
without the login.

## Start a pod before its whole image is there

A first visitor waits for the download of the image, and most programs read only
a small part of it to start. With an index service next to the mirror, the pod
starts as soon as the first parts are there, and the rest follows in the
background. The images stay as they are: the service reads a layer of the mirror
once and writes down where its files are and from where it can be unpacked.

The first pull of a layer works as before and makes the service create the index,
which takes a few seconds. The next visitors use it. The index has about 2 to 7 %
of the size of the layer. The service deletes an index that nobody asked for in a
week, and makes it again at the next pull. For another time, add for example
`"-keep", "72h"` to its `command`; `0` keeps all.

The service also learns which parts a program needs to start. When the program is
up, the page tells the service what it read, in the order of the reads. The pages
after it get these parts at once, instead of one after the other when the program
asks for them. This helps most on a fast connection or far away from the mirror.

```mermaid
flowchart LR
  tab["Pod worker in the tab"] --> proxy["Traefik<br/>(TLS, CORS, checks)"]
  proxy -- "/v2/&lt;image&gt;/index/..." --> index["index service"]
  proxy -- "everything else" --> hub["registry:3<br/>cache of docker.io"]
  index -- "reads each layer once" --> hub
```

It works in Chrome and Edge. Firefox and Safari pull whole layers, as does every
browser when the service has no index or does not answer.

### Add the service

Start with a mirror that works, see [Set it up](#set-it-up). Then change its
`compose.yaml`:

1. Add this service. Docker builds it from the source, there is no image to pull.
   To stay on one version, replace `main` with the tag of a release that has the
   directory `indexer`.

   ```yaml
     docker-io-index:
       build: https://github.com/jkroepke/tabernetes.git#main:indexer
       restart: unless-stopped
       command: ["-upstream", "http://docker-io:5000"]
       volumes:
         - docker-io-index:/index
       labels:
         traefik.enable: "true"
         traefik.http.routers.docker-io-index.rule: >-
           Host(`docker-io.${MIRROR_DOMAIN}`) && PathRegexp(`^/v2/.+/index/sha256:`) && Header(`Origin`, `${PAGE_ORIGIN}`)
           && (Method(`OPTIONS`) || ((Method(`GET`) || Method(`HEAD`) || Method(`POST`))
           && Header(`Sec-Fetch-Mode`, `cors`) && Header(`Sec-Fetch-Dest`, `empty`)))
         # Before the rule of the mirror, which matches these paths too.
         traefik.http.routers.docker-io-index.priority: "1000"
         traefik.http.routers.docker-io-index.entrypoints: websecure
         traefik.http.routers.docker-io-index.tls.certresolver: letsencrypt
         traefik.http.routers.docker-io-index.middlewares: mirror-cors,mirror-auth,mirror-ratelimit
         traefik.http.services.docker-io-index.loadbalancer.server.port: "5001"
   ```

2. Add its volume to `volumes` at the end of the file:

   ```yaml
     docker-io-index:
   ```

3. Raise the rate limit in the labels of `docker-io`. A pod now makes many small
   requests, more than 80 for a large image:

   ```yaml
         traefik.http.middlewares.mirror-ratelimit.ratelimit.average: "200"
         traefik.http.middlewares.mirror-ratelimit.ratelimit.burst: "400"
   ```

Run `docker compose up -d --build`. One index service belongs to one mirror. For
`ghcr.io`, copy the service, replace `docker-io` everywhere in it with `ghcr-io`,
and add the volume `ghcr-io-index`.

With another proxy than Traefik, send the paths `/v2/<image>/index/...` to port
5001 of the service and everything else to the mirror. Both need the CORS
headers, with `Range` in `Access-Control-Allow-Headers`, and must pass on the
header `Range`. The service also gets `POST` requests, the mirror needs none.

### Tell the page about it

The mirror becomes an object with the URL of the service as `parts`. Here it is
the host of the mirror, because Traefik splits the paths. In the npm package:

```js
registry: {
  "docker.io": {
    url: "https://tabernetes:<password>@docker-io.mirror.example.com",
    parts: "https://docker-io.mirror.example.com",
  },
},
```

In `data-registry` it is the same as JSON:

```json
{"docker.io": {"url": "https://tabernetes:<password>@docker-io.mirror.example.com", "parts": "https://docker-io.mirror.example.com"}}
```

The page sends the login of the mirror to the service too. If the service has a
host of its own, add it to the `connect-src` of the Content Security Policy.

### Check the index

Start a pod in the page, for example `kubectl run web --image=nginx`. The log of
the service then has a line for each layer of 1 MiB or more:

```console
$ docker compose logs docker-io-index
library/nginx sha256:fe837e60...: 1241190 bytes in 687ms
```

Now run `forget` in the terminal, which deletes the images of the browser, reload
the page and start the same pod in Chrome. The network panel of the developer tools shows requests to `/index/` with the status
`200`, and requests to `/blobs/` with `206`.

| What you see | What it means |
| --- | --- |
| `404` for `/index/` on the first pull | Normal, the service makes the index now. |
| `404` for `/index/` on every pull, no line in the log | The requests reach the mirror instead of the service: check the rule and its priority. |
| `404` for `/index/` on every pull, an error in the log | The service cannot read the layer from the mirror (`-upstream`), or the layer is not a plain gzip file. Such a layer always comes as a whole. |
| `404` for `/index/.../first` | The service or the rule is older than the page: rebuild it with `docker compose build --pull`, and allow `POST` in the rule. Pods start with parts, but the service does not learn their order. |
| `429` | The rate limit is too low. |
| No request to `/index/` | `parts` is missing, the image is already in the browser, or the browser is not Chrome or Edge. |

### Security

The page checks the digest of a layer once all of it is there. Until then, a pod
runs on data that only TLS protects, so use a service that you trust as much as
the mirror.

Everybody who may pull from the mirror may also tell the service which parts come
first. The service keeps the last five lists per image and layer and uses the parts that at
least half of them have. A wrong list can make a start slower, but it cannot
change what a pod gets.

## What the checks are good for

An open mirror is a free proxy for everybody, on your traffic and your limit
of Docker Hub. Two checks keep others out:

- **Browser headers.** A browser adds `Origin` and `Sec-Fetch-*` by itself,
  and a page cannot change them. So other pages cannot use the mirror, and
  `docker pull` cannot either, because it does not send them. Browsers send
  `Sec-Fetch-*` only to HTTPS and to localhost, so the mirror needs a
  certificate.
- **Login.** It stops bots that try every host for an open registry.

Neither is a secret: everybody can read the login in the source of the page,
and `curl` can send any header. Do not mirror private images this way.

The login costs time: the browser sends an `OPTIONS` request before each
manifest and each layer. They run in parallel, so it is about one round trip
to the mirror per step. If that matters more to you than the bots, remove
`mirror-auth` from both routers, and the login from the page. The browser
headers cost nothing.

## Limits of Docker Hub

Docker Hub allows only a limited number of pulls per hour and IP address
without an account, and all visitors of your page share the address of the
mirror. An account gives a higher limit: create an access token that can only
read public repositories, and add it to `.env`:

```shell
DOCKERHUB_USERNAME=<user>
DOCKERHUB_TOKEN=<token>
```

Do not use a token that can read private repositories: the mirror would hand
their images to every visitor.
