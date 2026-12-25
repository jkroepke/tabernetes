# Registry Mirrors

Pods in the tab pull their images with `fetch()`, so the rules of the browser
apply: a registry must send CORS headers, or the page cannot read its answer.
Docker Hub and ghcr.io send none. A mirror under your control solves this. It
is a pull-through cache: it gets an image from the original registry on the
first pull, keeps it, and answers with the CORS headers.

```mermaid
flowchart LR
  tab["Pod worker in the tab"] -- "fetch() with Origin,<br/>Sec-Fetch-* and login" --> proxy["Caddy<br/>(TLS, CORS, checks)"]
  proxy --> hub["registry:3<br/>cache of docker.io"]
  proxy --> ghcr["registry:3<br/>cache of ghcr.io"]
  hub --> dockerio["registry-1.docker.io"]
  ghcr --> ghcrio["ghcr.io"]
```

One `registry:3` is a mirror of exactly one registry, so every registry needs
a container, a volume and a host name of its own.

## Set it up

You need a server with Docker, ports 80 and 443 open, and a DNS name per
mirror that points to it. The example uses `docker-io.mirror.example.com` and
`ghcr-io.mirror.example.com` for a page at `https://www.example.com`. Put both
files into one directory.

`compose.yaml`:

```yaml
x-environment: &environment
  # The cache drops an image a week after its pull. That needs delete.
  REGISTRY_PROXY_TTL: 168h
  REGISTRY_STORAGE_DELETE_ENABLED: "true"
  OTEL_TRACES_EXPORTER: none

services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy:/data # the certificates

  docker-io:
    image: registry:3
    restart: unless-stopped
    environment:
      <<: *environment
      REGISTRY_PROXY_REMOTEURL: https://registry-1.docker.io
      # Optional, see "Limits of Docker Hub". Set them in a file .env.
      REGISTRY_PROXY_USERNAME: ${DOCKERHUB_USERNAME:-}
      REGISTRY_PROXY_PASSWORD: ${DOCKERHUB_TOKEN:-}
    volumes:
      - docker-io:/var/lib/registry

  ghcr-io:
    image: registry:3
    restart: unless-stopped
    environment:
      <<: *environment
      REGISTRY_PROXY_REMOTEURL: https://ghcr.io
    volumes:
      - ghcr-io:/var/lib/registry

volumes:
  caddy:
  docker-io:
  ghcr-io:
```

`Caddyfile`:

```caddyfile
(mirror) {
  # The browser asks with OPTIONS first, and never sends the login there.
  @preflight {
    method OPTIONS
    path /v2/*
    header Origin https://www.example.com
    header Access-Control-Request-Method *
  }
  # What every browser sends with a fetch() of the page.
  @page {
    method GET HEAD
    path /v2/*
    header Origin https://www.example.com
    header Sec-Fetch-Mode cors
    header Sec-Fetch-Dest empty
  }

  header Vary Origin

  handle @preflight {
    header {
      Access-Control-Allow-Origin https://www.example.com
      Access-Control-Allow-Methods "GET, HEAD, OPTIONS"
      Access-Control-Allow-Headers "Authorization, Accept, Range"
      Access-Control-Max-Age 86400
    }
    respond 204
  }
  handle @page {
    header {
      Access-Control-Allow-Origin https://www.example.com
      Access-Control-Expose-Headers "Docker-Content-Digest, Content-Length, Content-Type"
    }
    basic_auth {
      # docker run --rm caddy:2 caddy hash-password --plaintext <password>
      tabernetes HASH
    }
    reverse_proxy {args[0]} {
      header_up -Authorization
    }
  }
  handle {
    respond 404
  }
}

docker-io.mirror.example.com {
  import mirror docker-io:5000
}

ghcr-io.mirror.example.com {
  import mirror ghcr-io:5000
}
```

Replace the names, and `HASH` with the output of the command in the comment.
Then start it with `docker compose up -d`. Caddy gets the certificates from
Let's Encrypt.

For another registry, add a service with its `REGISTRY_PROXY_REMOTEURL`, a
volume, and a block with a host name in the `Caddyfile`.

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

`data-registry` takes the same map as JSON, see [Embedding](Embedding). If the
page has a Content Security Policy, its `connect-src` needs both hosts,
without the login.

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
`basic_auth`, and the login from the page. The browser headers cost nothing.

## Limits of Docker Hub

Docker Hub allows only a limited number of pulls per hour and IP address
without an account, and all visitors of your page share the address of the
mirror. An account gives a higher limit: create an access token that can only
read public repositories, and put it into `.env` next to the `compose.yaml`:

```shell
DOCKERHUB_USERNAME=<user>
DOCKERHUB_TOKEN=<token>
```

Do not use a token that can read private repositories: the mirror would hand
their images to every visitor.
