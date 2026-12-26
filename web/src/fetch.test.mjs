// node --test web/src/fetch.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterFetch } from "./fetch.js";
import { addressOf, parse } from "./proxyhost.js";

// a cluster that answers from a table, and keeps what it was asked
function cluster(answers) {
  const seen = [];
  const serve = ({ target, method, path, headers, body }, port) => {
    seen.push({ at: `${method} ${target}${path}`, headers: Object.fromEntries(headers), body: body && new TextDecoder().decode(body) });
    const [status, h = {}, text = ""] = answers[target + path] ?? [404];
    port.postMessage({ status, statusText: "", headers: Object.entries(h), stream: true });
    if (text) port.postMessage(new TextEncoder().encode(text));
    port.postMessage(null);
    port.close();
  };
  return { seen, fetch: (...a) => clusterFetch(serve, ...a) };
}

test("the answer is the one of fetch", async () => {
  const c = cluster({ "web.example.com:80/a?b": [200, { "content-type": "application/json" }, "{\"x\":1}"], "8080/": [204] });
  const r = await c.fetch("http://web.example.com/a?b#c", { headers: { "x-test": "1" } });
  assert.deepEqual([r.status, r.ok, r.url, r.redirected, await r.json()], [200, true, "http://web.example.com/a?b", false, { x: 1 }]);
  assert.equal(c.seen[0].at, "GET web.example.com:80/a?b");
  assert.equal(c.seen[0].headers["x-test"], "1");
  assert.equal((await c.fetch(new URL("http://localhost:8080"))).body, null);
  assert.equal((await c.fetch("http://localhost:8080/nothing")).status, 404);
});

test("a Request with a body", async () => {
  const c = cluster({ "https:10.0.2.1:443/": [201] });
  await c.fetch(new Request("https://10.0.2.1/", { method: "PUT", body: "hi" }));
  assert.deepEqual([c.seen[0].at, c.seen[0].body], ["PUT https:10.0.2.1:443/", "hi"]);
  assert.match(c.seen[0].headers["content-type"], /^text\/plain/);
});

test("redirects", async () => {
  const c = cluster({
    "a.test:80/login": [302, { location: "/home" }], "a.test:80/home": [200],
    "a.test:80/keep": [307, { location: "https://b.test/" }], "https:b.test:443/": [200],
    "a.test:80/loop": [301, { location: "/loop" }],
  });
  const r = await c.fetch("http://a.test/login", { method: "POST", body: "user" });
  assert.deepEqual([r.url, r.redirected], ["http://a.test/home", true]);
  assert.deepEqual([c.seen[1].at, c.seen[1].body, c.seen[1].headers["content-type"]], ["GET a.test:80/home", null, undefined]);
  await c.fetch("http://a.test/keep", { method: "POST", body: "x", headers: { authorization: "secret" } });
  assert.deepEqual([c.seen[3].at, c.seen[3].body, c.seen[3].headers.authorization], ["POST https:b.test:443/", "x", undefined]);
  await assert.rejects(c.fetch("http://a.test/loop"), /too many redirects/);
  await assert.rejects(c.fetch("http://a.test/login", { redirect: "error" }), TypeError);
  assert.equal((await c.fetch("http://a.test/login", { redirect: "manual" })).status, 302);
});

test("errors", async () => {
  const c = cluster({});
  for (const bad of ["/api", "web", "ftp://a/", "http://[::1]/"]) await assert.rejects(c.fetch(bad), TypeError, bad);
  assert.equal(c.seen.length, 0);
  await assert.rejects(clusterFetch((_, port) => { port.postMessage({ error: "no Ingress" }); }, "http://a.test/"), { name: "TypeError", message: "fetch http://a.test/: no Ingress" });
  const ended = [];
  const never = (_, port) => { port.onmessage = ({ data }) => { ended.push(data); port.close(); }; };
  const control = new AbortController();
  setTimeout(() => control.abort(), 10);
  await assert.rejects(clusterFetch(never, "http://a.test/", { signal: control.signal }), { name: "AbortError" });
  await assert.rejects(clusterFetch(never, "http://a.test/", { signal: AbortSignal.abort() }), { name: "AbortError" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ended, [null]); // in the cluster too
});

test("a target and its address", () => {
  for (const url of ["http://localhost:8080/a?b#c", "https://localhost:8443/", "http://web.example.com/", "https://web.example.com/x", "http://10.0.2.1:8000/"]) {
    const { target, path } = parse(url);
    assert.equal(addressOf(target, path), url);
  }
});
