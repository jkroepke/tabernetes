# AGENTS.md of the Cloudflare Worker

Notes for agents and humans who change the Worker. The rules of the repository are in the
[AGENTS.md](../../AGENTS.md) at its root.

- **What it is for** (Joe, 2026-12-29): the mirror of the blog, and a template for people who build labs and have no
  server. It is a CORS proxy: the images, and the archives of GitHub for `git clone`. The index stays in `backend/`. A free Worker has 10 ms of CPU time for a request, too little to
  unpack a layer.
- **This directory stands alone.** The "Deploy to Cloudflare" button copies it into a new repository, so it must not import
  from the rest of this one. The paths are the ones of `backend/mirror`, and a change of the rules there
  (`ROUTE`, headers, tokens) probably belongs here too.
- **Archives** (`/git`, rules of `backend/archive`): only codeload.github.com, no login, no redirect. A 404 of GitHub is a 422, because
  a 404 tells the page that this server has no archives. A branch moves, so Cloudflare keeps an archive for five minutes.
- **Workers Caching** is in front of the Worker, and does the work: it strips `Range`, asks for the whole layer and
  cuts out the part, keeps layers in two tiers and joins requests for the same one. So the Worker must answer `200`
  with the whole layer. It passes a `Range` on only where the cache is off (`wrangler dev`).
  - The key has the path, the query and the headers in `Vary`, not the host. So `Vary: Origin` is part of the check of
    the origin: without it, another page would get what the cache has. It has to be in every answer.
  - What else a client varies makes a new pull at Docker Hub. So a query is refused, `Origin` has to match exactly, and
    `Accept` is always the same, not the one of the page. A program can still use up the limit, with many images.
  - An answer without `Cache-Control` is kept too, also a `404`. Errors say `no-store`.
  - No `cross_version_cache`: a page or registry that leaves the settings would still get what is in the cache, layers for
    a year. The price is an empty cache after each deployment, so deploy only when this directory changed.
- **The bytes stay as they are**: `encodeResponseBody: "manual"`, `Accept-Encoding: identity` and `no-transform`. Checked on
  2026-12-29 in `wrangler dev` with images of all four registries: digest, `Content-Length` and a range.
- **Redirects by hand**: the servers of the layers must not get the token of the registry, nor ask for one, and a
  token server that redirects must not take the login along. The login goes to `auth.docker.io` only.
- **The `User-Agent` is the one of the visitor** (Joe, 2026-12-29). It is not in the key of the cache, so a registry sees only
  the browser that asked first.
- **Helm charts** are OCI manifests, which the fixed `Accept` covers. Checked with charts from ghcr.io, docker.io and quay.io.
- **Requests** (Chromium, 2026-12-29, first nginx pod): 2 manifests and 8 blobs, and with the index of a backend 2 and 59 to 78.
  Each manifest has one `OPTIONS` more, because its `Accept` is longer than the 128 bytes that need none.
- **At Cloudflare** (free plan, 2026-12-29): digest, length and a range of every layer are right for images of all four
  registries, and the cache answers the second request, ranges too. CPU time of 19 requests that the cache could not answer:
  half of them under 4.0 ms, the slowest 9.3 ms of the 10 ms of the plan. A layer of 20 MB from a data center in the US, three rounds: 0.24 to 0.40 s from the cache.
- **No logs**: Workers Logs keep the address and the place of each visitor. The metrics have CPU time and errors without them.

Tests: `npm test` runs `test/` with stand-ins for the registries, `npm run check` is tsc. The workflow
`.github/workflows/cloudflare.yaml` runs both and bundles the Worker, only when something in this directory changes. It
deploys nothing. In a browser: `npm run dev -- --var ORIGIN:http://127.0.0.1:8079`, and `MIRROR=http://127.0.0.1:8787` for
`e2e/page.mjs`.
