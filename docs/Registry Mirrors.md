# Registry Mirrors

Pods in the tab pull their images with `fetch()`, so the rules of the browser
apply: a registry must send CORS headers, or the page cannot read its answer.
Docker Hub and ghcr.io send none. A mirror under your control solves this. It
is a pull-through cache: it gets an image from the original registry on the
first pull, keeps it, and answers with the CORS headers.

```mermaid
flowchart LR
  tab["Pod worker in the tab"] -- "fetch() with Origin,<br/>Sec-Fetch-* and login" --> proxy["nginx<br/>(TLS, CORS, checks)"]
  proxy --> hub["registry:3<br/>cache of docker.io"]
  proxy --> ghcr["registry:3<br/>cache of ghcr.io"]
  hub --> dockerio["registry-1.docker.io"]
  ghcr --> ghcrio["ghcr.io"]
```

One `registry:3` is a mirror of exactly one registry, so every registry needs
a container, a volume and a hostname of its own.

## Set it up

You need a server with Docker and port 443 open, a DNS name per mirror that
points to it, and a TLS certificate for these names, for example from Let's
Encrypt. The example uses `docker-io.mirror.example.com` and
`ghcr-io.mirror.example.com` for a page at `https://www.example.com`. Put these
files into one directory:

| File | What |
| --- | --- |
| `compose.yaml`, `nginx.conf` | see below |
| `certs/fullchain.pem`, `certs/privkey.pem` | the certificate with its chain, and its key |
| `htpasswd` | the login, see below |

`compose.yaml`:

```yaml
x-environment: &environment
  # The cache drops an image a week after its pull. That needs delete.
  REGISTRY_PROXY_TTL: 168h
  REGISTRY_STORAGE_DELETE_ENABLED: "true"
  OTEL_TRACES_EXPORTER: none

services:
  nginx:
    image: nginx:1
    restart: unless-stopped
    ports:
      - "443:443"
    volumes:
      - ./nginx.conf:/etc/nginx/conf.d/default.conf:ro
      - ./htpasswd:/etc/nginx/htpasswd:ro
      - ./certs:/etc/nginx/certs:ro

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
  docker-io:
  ghcr-io:
```

`nginx.conf`:

```nginx
# The registry behind each hostname.
map $host $registry {
  docker-io.mirror.example.com docker-io:5000;
  ghcr-io.mirror.example.com   ghcr-io:5000;
}

# What every browser sends with a fetch() of the page.
map "$http_origin $http_sec_fetch_mode $http_sec_fetch_dest" $from_page {
  default                              0;
  "https://www.example.com cors empty" 1;
}

# The browser asks with OPTIONS first, and never sends the login there.
map "$request_method $http_origin" $preflight {
  default                           0;
  "OPTIONS https://www.example.com" 1;
}

limit_req_zone $binary_remote_addr zone=mirror:10m rate=20r/s;

server {
  listen 443 ssl;
  http2 on;
  server_name docker-io.mirror.example.com ghcr-io.mirror.example.com;

  ssl_certificate     /etc/nginx/certs/fullchain.pem;
  ssl_certificate_key /etc/nginx/certs/privkey.pem;

  # The DNS server of Docker, for the names in $registry.
  resolver 127.0.0.11;

  location / {
    return 404;
  }

  location /v2/ {
    if ($preflight) {
      add_header Access-Control-Allow-Origin  https://www.example.com;
      add_header Access-Control-Allow-Methods "GET, HEAD, OPTIONS";
      add_header Access-Control-Allow-Headers "Authorization, Accept, Range";
      add_header Access-Control-Max-Age       86400;
      add_header Vary                         Origin;
      return 204;
    }
    if ($from_page = 0) {
      return 404;
    }
    if ($request_method !~ ^(GET|HEAD)$) {
      return 404;
    }

    limit_req zone=mirror burst=100 nodelay;
    limit_req_status 429;

    auth_basic           "registry mirror";
    auth_basic_user_file /etc/nginx/htpasswd;

    # "always": the page can read a 401, too.
    add_header Access-Control-Allow-Origin   https://www.example.com always;
    add_header Access-Control-Expose-Headers "Docker-Content-Digest, Content-Length, Content-Type" always;
    add_header Vary                          Origin always;

    proxy_pass http://$registry;
    proxy_set_header Host              $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Authorization     "";
    # Do not write large layers to the disk a second time.
    proxy_max_temp_file_size 0;
  }
}
```

Replace the names, create the login, and start it:

```bash
echo "tabernetes:$(openssl passwd -apr1 '<password>')" > htpasswd
docker compose up -d
```

nginx reads the certificate only at its start. After a renewal, run
`docker compose exec nginx nginx -s reload`.

For another registry, add a service with its `REGISTRY_PROXY_REMOTEURL` and a
volume to `compose.yaml`, and its hostname to the first `map` and to
`server_name` in `nginx.conf`. The certificate must cover that name, too.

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
| `429` | Too many requests from one address, see `limit_req` in `nginx.conf`. |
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
the two `auth_basic` lines, and the login from the page. The browser headers cost nothing.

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
