// The mirror with stand-ins for the registries: node --test test/*.test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import worker from "../src/index.ts";

const page = "https://www.example.com", digest = `sha256:${"a".repeat(64)}`;
let asked, hub, login;

beforeEach((t) => {
  asked = [];
  hub = {};
  login = undefined;
  // a repository of its own for each test: the Worker keeps the tokens
  hub.repo = `test/${t.name.replace(/[^a-z]+/g, "-").replace(/^-|-$/g, "")}`;
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url, { method = "GET", headers, redirect }) => {
    url = new URL(url);
    headers = new Headers(headers);
    asked.push({ url: url.href, method, headers });
    assert.equal(redirect, "manual");
    switch (url.host) {
      case "auth.docker.io":
        if (hub.auth) return hub.auth();
        login = headers.get("Authorization");
        return Response.json({ token: url.searchParams.get("scope"), expires_in: 300 });
      case "registry-1.docker.io":
        if (hub.answer) return hub.answer(url);
        if (headers.get("Authorization") !== `Bearer repository:${hub.repo}:pull`) {
          return new Response("", { status: 401, headers: { "WWW-Authenticate": `Bearer realm="${hub.realm ?? "https://auth.docker.io/token"}",service="registry.docker.io",scope="repository:${hub.repo}:pull"` } });
        }
        if (url.pathname.includes("/blobs/")) return new Response(null, { status: 307, headers: { Location: hub.location ?? "https://cdn.example.net/layer?signed" } });
        if (url.pathname.endsWith("/none")) return new Response("{}", { status: 404 });
        return new Response("manifest", { headers: { "Content-Type": "application/vnd.oci.image.index.v1+json", "Docker-Content-Digest": digest, "Set-Cookie": "a=b" } });
      case "cdn.example.net": {
        if (hub.cdn) return hub.cdn();
        const range = headers.get("Range")?.match(/(\d+)-(\d+)/);
        return range ? new Response("0123456789".slice(+range[1], +range[2] + 1), { status: 206, headers: { "Content-Range": `bytes ${range[1]}-${range[2]}/10` } })
          : new Response("0123456789", { headers: { "Content-Type": "text/html" } });
      }
      case "mirror.gcr.io":
        return url.pathname.includes("rare") ? new Response("", { status: 404 }) : new Response("copy");
      case "codeload.github.com":
        if (url.pathname.endsWith("/none")) return new Response("404: Not Found", { status: 404 });
        if (url.pathname.endsWith("/moved")) return new Response(null, { status: 302, headers: { Location: "https://example.net/" } });
        return new Response("archive", { headers: { "Set-Cookie": "a=b", "Access-Control-Allow-Origin": "https://render.githubusercontent.com" } });
      case "ghcr.io":
        return new Response("ghcr");
    }
    throw new TypeError("fetch failed");
  });
});
afterEach(() => { for (const { headers } of asked) assert.equal(headers.get("Cookie"), null); });

const ask = (path, { env, ...init } = {}) => worker.fetch(new Request(`https://mirror.example.workers.dev${path}`, { ...init, headers: { Origin: page, ...init.headers } }), { ORIGIN: page, ...env });
const image = (path) => `/mirror/docker.io/v2/${hub.repo}/${path}`;

test("a manifest", async () => {
  const r = await ask(image("manifests/latest"), { headers: { Accept: "text/html", Cookie: "c=d", Authorization: "Basic x" } });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "manifest");
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), page);
  assert.equal(r.headers.get("Docker-Content-Digest"), digest);
  assert.equal(r.headers.get("Set-Cookie"), null);
  assert.equal(r.headers.get("Vary"), "Origin");
  assert.equal(r.headers.get("Cache-Control"), "no-cache");
  assert.match(r.headers.get("Cloudflare-CDN-Cache-Control"), /max-age=3600/);
  assert.equal(login, null);
  assert.match(asked.at(-1).headers.get("Accept"), /oci\.image\.index/);
  // the next one has the token already
  await ask(image("manifests/latest"));
  assert.equal(asked.length, 4);
});

test("a layer comes from another host, which gets no token", async () => {
  const r = await ask(image(`blobs/${digest}`));
  assert.equal(await r.text(), "0123456789");
  assert.equal(r.headers.get("Content-Type"), "application/octet-stream");
  assert.match(r.headers.get("Cache-Control"), /immutable, no-transform/);
  assert.equal(asked.at(-1).url, "https://cdn.example.net/layer?signed");
  assert.equal(asked.at(-1).headers.get("Authorization"), null);
  const part = await ask(image(`blobs/${digest}`), { headers: { Range: "bytes=2-4" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("Content-Range"), "bytes 2-4/10");
  assert.equal(await part.text(), "234");
});

test("the registry sees the browser of the visitor", async () => {
  await ask(image(`blobs/${digest}`), { headers: { "User-Agent": "Chrome/159" } });
  assert.deepEqual(new Set(asked.map((a) => new URL(a.url).host)), new Set(["registry-1.docker.io", "auth.docker.io", "cdn.example.net"]));
  assert.ok(asked.every((a) => a.headers.get("User-Agent") === "Chrome/159"));
});

test("the login goes to the token server only", async () => {
  await ask(image(`blobs/${digest}`), { env: { DOCKERHUB_USERNAME: "joe", DOCKERHUB_TOKEN: "secret" } });
  const basic = `Basic ${btoa("joe:secret")}`;
  assert.equal(login, basic);
  assert.deepEqual(asked.filter((a) => a.headers.get("Authorization") === basic).map((a) => new URL(a.url).host), ["auth.docker.io"]);
});

test("the login does not go where a challenge leads", async () => {
  const env = { DOCKERHUB_USERNAME: "joe", DOCKERHUB_TOKEN: "secret" };
  const challenge = () => new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://evil.example/token"' } });
  hub.realm = "https://evil.example/token";
  assert.equal((await ask(image("manifests/latest"), { env })).status, 502);
  hub.realm = undefined;
  hub.cdn = challenge;
  assert.equal((await ask(image(`blobs/${digest}`), { env })).status, 502);
  assert.ok(asked.every((a) => !a.url.includes("evil")));
});

test("a packed answer is refused", async () => {
  hub.cdn = () => new Response("x", { headers: { "Content-Encoding": "gzip" } });
  const r = await ask(image(`blobs/${digest}`));
  assert.equal(r.status, 502);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
});

test("nothing without TLS", async () => {
  hub.location = "http://cdn.example.net/layer";
  assert.equal((await ask(image(`blobs/${digest}`))).status, 502);
  hub.repo += "/b";
  hub.realm = "http://auth.docker.io/token";
  assert.equal((await ask(image("manifests/latest"))).status, 502);
  assert.ok(asked.every((a) => a.url.startsWith("https:")));
});

test("the copy of docker hub when there were too many pulls", async () => {
  hub.answer = () => new Response("", { status: 429, headers: { "Retry-After": "60" } });
  const copy = await ask(image("manifests/latest"));
  assert.equal(await copy.text(), "copy");
  assert.match(copy.headers.get("Cloudflare-CDN-Cache-Control"), /max-age=300,/);
  assert.equal((await ask(image("tags/list"))).status, 429);
  const rare = await ask(`/mirror/docker.io/v2/me/rare/manifests/latest`);
  assert.equal(rare.status, 429);
  assert.equal(rare.headers.get("Retry-After"), "60");
  assert.equal(rare.headers.get("Cache-Control"), "no-store");
  hub.answer = undefined;
  hub.auth = () => new Response("", { status: 429 });
  assert.equal(await (await ask(image("manifests/latest"))).text(), "copy");
});

test("a wrong login is an error", async () => {
  hub.auth = () => new Response("", { status: 401 });
  const r = await ask(image("manifests/latest"), { env: { DOCKERHUB_USERNAME: "joe", DOCKERHUB_TOKEN: "wrong" } });
  assert.equal(r.status, 401);
  assert.doesNotMatch(await r.text(), /wrong/);
});

test("only the pages in ORIGIN", async () => {
  const path = `/mirror/ghcr.io/v2/a/b/manifests/latest`;
  for (const [origin, list, ok] of [
    [page, page, true], [page, `https://a.example, ${page}/`, true], [page, "", false], [page, "*", false],
    ["https://WWW.example.com", page, false], ["https://www.example.com.evil.example", page, false], ["http://www.example.com", page, false], ["null", page, false], ["null", "", false],
    ["http://localhost:1313", "", true], ["http://127.0.0.1:8080", "", true], ["http://lab.localhost", "", true],
    ["http://localhost.evil.example", "", false], ["http://localhost:1313", page, false],
  ]) {
    for (const method of ["GET", "OPTIONS"]) {
      asked = [];
      const r = await ask(path, { method, env: { ORIGIN: list }, headers: { Origin: origin } });
      assert.equal(r.status, !ok ? 403 : method === "GET" ? 200 : 204, `${method} ${origin} ${list}`);
      assert.equal(r.headers.get("Access-Control-Allow-Origin"), ok ? origin : null);
      assert.equal(r.headers.get("Vary"), "Origin");
      if (!ok) assert.equal(r.headers.get("Cache-Control"), "no-store");
      assert.equal(asked.length, ok && method === "GET" ? 1 : 0);
    }
  }
  const none = await worker.fetch(new Request(`https://mirror.example.workers.dev${path}`), { ORIGIN: page });
  assert.equal(none.status, 403);
});

test("no open proxy", async () => {
  for (const [path, status] of Object.entries({
    "/": 404, "/index/docker.io/v2/": 404, "/mirror/docker.io/v2/": 200, "/mirror/gcr.io/v2/": 403,
    "/mirror/gcr.io/v2/a/b/manifests/latest": 403, "/mirror/127.0.0.1:80/v2/a/b/manifests/latest": 403,
    "/mirror/https://ghcr.io/v2/a/b/manifests/latest": 404, "/mirror/ghcr.io@evil.example/v2/a/b/manifests/latest": 404,
    "/mirror/ghcr.io/v2/a//b/manifests/latest": 404,
    "/mirror/ghcr.io/v2/a/..%2fb/manifests/latest": 404, "/mirror/ghcr.io/token": 404,
    "/mirror/ghcr.io/v2/a/b/blobs/latest": 404, "/mirror/ghcr.io/v2/a/b/blobs/uploads/": 404, "/mirror/ghcr.io/v2/a/b/tags/other": 404,
    "/mirror/ghcr.io/v2/a/b/manifests/latest?1": 404, "/mirror/ghcr.io/v2/a/b/manifests/latest?": 404, "/mirror/ghcr.io/v2/a/b/tags/list?&": 404, "/mirror/ghcr.io/v2/a/b/tags/list?n=2&last=x": 200, "/mirror/ghcr.io/v2/a/b/tags/list?x=2": 404,
  })) assert.equal((await ask(path)).status, status, path);
  assert.deepEqual(asked.map((a) => a.url), ["https://ghcr.io/v2/a/b/tags/list?n=2&last=x"]);
  assert.equal((await ask("/mirror/ghcr.io/v2/a/b/manifests/latest", { method: "PUT", body: "x" })).status, 405);
  assert.equal((await ask("/mirror/docker.io/v2/", { env: { REGISTRY_MIRROR: "ghcr.io" } })).status, 403);
});

test("an archive of GitHub", async () => {
  const r = await ask("/git/github.com/o/.github/tar.gz/feat/a+b", { headers: { Authorization: "Basic x", Cookie: "c=d" } });
  assert.equal(await r.text(), "archive");
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), page);
  assert.equal(r.headers.get("Set-Cookie"), null);
  assert.match(r.headers.get("Cloudflare-CDN-Cache-Control"), /max-age=300/);
  assert.equal(asked[0].url, "https://codeload.github.com/o/.github/tar.gz/feat/a+b");
  assert.equal(asked[0].headers.get("Authorization"), null);
  for (const [ref, status] of [["none", 422], ["moved", 502]]) {
    const bad = await ask(`/git/github.com/o/r/tar.gz/${ref}`);
    assert.equal(bad.status, status);
    assert.equal(bad.headers.get("Cache-Control"), "no-store");
  }
  assert.equal((await ask("/git/github.com/o/r/tar.gz/HEAD", { headers: { Origin: "https://evil.example.com" } })).status, 403);
  assert.equal((await ask("/git/github.com/o/r/tar.gz/HEAD", { method: "POST" })).status, 405);
  asked = [];
  for (const path of ["o/r/zip/HEAD", "o/r/tar.gz/", "o/r/tar.gz/HEAD?1", "o/r/tar.gz/HEAD?", "o/%2e%2e/tar.gz/HEAD", "o/r/tar.gz/a%2fb", "o/r/tar.gz/.git", "o/r/tar.gz/a%0ab"]) {
    assert.equal((await ask(`/git/github.com/${path}`)).status, 404, path);
  }
  assert.equal(asked.length, 0);
});

test("errors are not kept", async () => {
  const r = await ask(image("manifests/none"));
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assert.equal((await ask("/mirror/quay.io/v2/a/b/manifests/latest")).status, 502);
});
