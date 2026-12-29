# Images for the pods, without a server

Pods in a browser tab cannot read from Docker Hub. This small Cloudflare Worker helps with that: it passes on the
images of Docker Hub, ghcr.io, quay.io and registry.k8s.io to your page. The free plan of Cloudflare is
enough for a small lab.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/jkroepke/tabernetes/tree/main/contrib/cloudflare)

Set `ORIGIN` to the address of your page. Then tell the page about the Worker:

```js
createCluster({ terminal: element, assets: "/tabernetes/", outgoing: { images: [new URL("https://tabernetes.<you>.workers.dev"), "extension", "node"] } });
```

## Try it on your computer

You need Node.js and a page with Tabernetes on `localhost`:

```sh
npm ci
npm run dev   # listens on http://localhost:8787
```

## More to read

[Cloudflare Worker](https://github.com/jkroepke/tabernetes/wiki/Cloudflare-Worker): the settings, a login for Docker Hub,
the limits, and how to use it together with the backend.
