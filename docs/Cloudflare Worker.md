# Cloudflare Worker

Pods in the tab need a [mirror](Registry%20Mirrors) for their images, because registries do not let a web page
read from them. If you have no server, a Cloudflare Worker can be the CORS proxy. It is a small program
that Cloudflare runs for you, and the free plan is enough for a small lab.

```mermaid
flowchart LR
  tab["Pod in the tab"] -- "images" --> cache["Cache of Cloudflare"]
  cache -- "if it is not there" --> worker["Worker"]
  worker --> registries["docker.io, ghcr.io, quay.io, registry.k8s.io, github.com"]
```

## Which mirror to take

| | Worker | [Backend](Backend) |
| --- | --- | --- |
| You need | a Cloudflare account | a server with Docker |
| Images | yes | yes |
| [`git clone`](Outgoing%20Connections#git) after the limit of GitHub | yes | yes |
| Pods start [before their whole image is there](Registry%20Mirrors#start-a-pod-before-its-whole-image-is-there) | no | yes |
| Relay of `join`, internet for pods, TURN server | no | yes |

You can also use [both](#together-with-a-backend).

## Set it up

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/jkroepke/tabernetes/tree/main/contrib/cloudflare)

The button copies the directory
[`contrib/cloudflare/`](https://github.com/jkroepke/tabernetes/tree/main/contrib/cloudflare) into a repository of yours and deploys it.
Set `ORIGIN` to the address of your page, such as `https://www.example.com`.

Or do it from a checkout, with Node.js:

```bash
cd contrib/cloudflare
npm ci
npx wrangler deploy --var ORIGIN:https://www.example.com
```

Cloudflare shows the address of the Worker at the end. The page gets it as
a [connection for the images](Outgoing%20Connections#images):

```js
createCluster({
  terminal: document.getElementById("terminal"),
  assets: "/tabernetes/",
  outgoing: { images: [new URL("https://tabernetes.example.workers.dev"), "extension", "node"] },
});
```

For [`git clone`](Outgoing%20Connections#git) after the limit of GitHub, add
`git: [new URL("https://tabernetes.example.workers.dev")]` to `outgoing`. A Worker from before version 3.1 has to be
deployed again for it.

The [browser extension](Browser%20Extension) of the visitor or a connected
[Docker node](Registry%20Mirrors#through-a-docker-node) then brings the images that the Worker does not give, for example
when its requests of the day are used up.

If the page has a Content Security Policy, its `connect-src` needs this address too.

Check it with the header that a browser sends:

```console
$ curl -i -H 'Origin: https://www.example.com' https://tabernetes.example.workers.dev/mirror/docker.io/v2/library/nginx/manifests/alpine
HTTP/2 200
```

A `403` says that the page is not in `ORIGIN`, or the registry not in `REGISTRY_MIRROR`.

Helm charts from these registries (`oci://...`) come through the Worker too. A chart repository with an `index.yaml`
does not.

## Local development

Do not add `localhost` to the `ORIGIN` of a public Worker: every page on anyone's `localhost` could use it. Run the
Worker on your computer instead. Without `ORIGIN`, it lets in pages on `localhost`:

```bash
cd contrib/cloudflare
npm ci
npm run dev # http://localhost:8787
```

Put `http://localhost:8787` into `outgoing` in the development build of your page.

## Settings

| Variable | What | Default |
| --- | --- | --- |
| `ORIGIN` | the pages that may use the Worker, with commas in between | pages on `localhost` |
| `REGISTRY_MIRROR` | the registries that pods may pull from, with commas in between | `docker.io,ghcr.io,quay.io,registry.k8s.io` |
| `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN` | a login for Docker Hub, as secrets | none |

Set the first two in `wrangler.jsonc` or with `--var`: a deployment replaces what you change in the dashboard. Secrets
stay. If you change `REGISTRY_MIRROR`, tell the page the names too:
`{ url: "https://tabernetes.example.workers.dev", registries: ["docker.io", "gcr.io"] }`.

## Limits

- **100,000 requests per day** on the [free plan](https://developers.cloudflare.com/workers/platform/limits/). The
  first nginx pod of a visitor makes about 12, and up to 80 with the index of a backend. After that, the Worker
  answers with an error until midnight UTC, and costs nothing.
- **Docker Hub** counts pulls by address, and Workers share theirs with other customers of Cloudflare. Three
  things help:
  - Cloudflare keeps the images, so most visitors ask Docker Hub nothing. A tag such as `latest` can be up to
    about a day old.
  - If Docker Hub says that there were too many pulls, the Worker asks `mirror.gcr.io`, a copy of the popular
    images at Google.
  - With an account you have a limit of your own. Create an access token that can only read public repositories, and
    store it as a secret. Do not use one that can read private images: the Worker would hand them to every visitor.

    ```bash
    npx wrangler secret put DOCKERHUB_USERNAME
    npx wrangler secret put DOCKERHUB_TOKEN
    ```

- **Large files**: the [terms of Cloudflare](https://www.cloudflare.com/service-specific-terms-application-services)
  want its developer platform, which Workers are a part of, for large files. They also let Cloudflare limit an account
  that uses too much. Read them before you put a page with many visitors on it.
- A layer over 512 MB is not kept, and comes from the registry each time.

## Who can use it

The Worker only reads, only from the registries of its list and public repositories of GitHub, and only for the pages in `ORIGIN`. A browser adds
the address of the page by itself, and a page cannot change it. This is no login: a program can send any address, and
then use up your requests of the day.

The Worker keeps no logs of your visitors: `observability` is off in `wrangler.jsonc`, because the logs of Cloudflare
contain IP addresses. Requests, errors and CPU time are still in the dashboard.

Each deployment starts with an empty cache, so a change of `ORIGIN` or `REGISTRY_MIRROR` counts at once.

## Together with a backend

The Worker can bring the images, and a [backend](Backend) on your server the rest: the index, the relay and so on.
Your server then has less traffic, and pods still start before their whole image is there. Put the Worker
before the backend, which then brings the images only when the Worker does not:

```js
createCluster({
  terminal: element,
  assets: "/tabernetes/",
  backend: "https://backend.example.com",
  outgoing: { images: [new URL("https://tabernetes.example.workers.dev"), "backend", "extension", "node"] },
});
```

The backend reads each layer once itself to make the index, so its `REGISTRY_MIRROR` needs the same registries.
A login of the backend never goes to the Worker.
