// node --test web/src/api.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { API_SERVER, apiFetch } from "./api.js";

const bytes = (s) => new TextEncoder().encode(s);

// an API server that runs answer(request, port), and keeps the requests and what
// the page sends on the port
function server(answer) {
  const seen = [], sent = [];
  const api = (r, port) => {
    seen.push({ ...r, headers: Object.fromEntries(r.headers), body: r.body && new TextDecoder().decode(r.body) });
    port.onmessage = ({ data }) => { sent.push(data); if (data === null) port.close(); };
    answer(r, port);
  };
  return { seen, sent, fetch: (...a) => apiFetch(api, ...a) };
}
const head = (status = 200, headers = []) => ({ status, statusText: "", headers, stream: true });
const until = async (ok) => { for (let i = 0; !ok(); i++) { assert.ok(i < 200, "nothing happened"); await new Promise((r) => setTimeout(r, 5)); } };

test("a request and its answer", async () => {
  const s = server((r, port) => {
    port.postMessage(head(201, [["content-type", "application/json"]]));
    port.postMessage(bytes("{\"a\":"));
    port.postMessage(bytes("1}"));
    port.postMessage(null);
    port.close();
  });
  const r = await s.fetch("/api/v1/namespaces?x=a%2Fb", { method: "POST", body: "{}", headers: { "x-test": "1" } });
  assert.deepEqual([r.status, r.url, r.headers.get("content-type"), await r.json()], [201, `${API_SERVER}/api/v1/namespaces?x=a%2Fb`, "application/json", { a: 1 }]);
  const [{ method, path, headers, body }] = s.seen;
  assert.deepEqual([method, path, headers["x-test"], headers.accept, body], ["POST", "/api/v1/namespaces?x=a%2Fb", "1", "application/json", "{}"]);
  await s.fetch(new Request(`${API_SERVER}/version`));
  await s.fetch(new URL(`${API_SERVER}/livez`));
  assert.deepEqual(s.seen.slice(1).map((r) => r.path), ["/version", "/livez"]);
});

test("answers without a body", async () => {
  const s = server((r, port) => { port.postMessage(head(r.method === "HEAD" ? 200 : 204)); port.postMessage(null); port.close(); });
  assert.equal((await s.fetch("/x")).body, null);
  assert.equal(await (await s.fetch("/x", { method: "HEAD" })).text(), "");
});

test("the body comes while the request runs, and an abort ends it", async () => {
  let port;
  const s = server((_, p) => { port = p; p.postMessage(head()); p.postMessage(bytes("one\n")); });
  const control = new AbortController();
  const reader = (await s.fetch("/api/v1/pods?watch=1", { signal: control.signal })).body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "one\n");
  const next = reader.read();
  port.postMessage(bytes("two\n"));
  assert.equal(new TextDecoder().decode((await next).value), "two\n");
  await until(() => s.sent.length === 2);
  assert.deepEqual(s.sent, ["more", "more"]);
  const last = reader.read();
  control.abort();
  await assert.rejects(last, { name: "AbortError" });
  await until(() => s.sent.at(-1) === null);
});

test("cancel of the body ends the request", async () => {
  const s = server((_, port) => port.postMessage(head()));
  await (await s.fetch("/api")).body.cancel();
  await until(() => s.sent.at(-1) === null);
});

test("errors", async () => {
  const s = server((r, port) => {
    if (r.path === "/cut") { port.postMessage(head()); port.postMessage(bytes("x")); }
    port.postMessage({ error: "broken" });
  });
  for (const bad of ["https://example.com/api", "http://kubernetes.default.svc/", "https://["]) await assert.rejects(s.fetch(bad), TypeError, bad);
  await assert.rejects(s.fetch("/api", { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(s.seen.length, 0);
  await assert.rejects(s.fetch("/api"), { name: "TypeError", message: `fetch ${API_SERVER}/api: broken` });
  await assert.rejects((await s.fetch("/cut")).text(), /broken/);
});

test("the end of the control plane", async () => {
  const running = new Set();
  const api = (r, port, gone) => {
    running.add(gone);
    if (r.path !== "/none") port.postMessage(head());
    if (r.path === "/over") port.postMessage(null);
    return () => running.delete(gone);
  };
  const stop = () => { for (const gone of running) gone(); };
  await (await apiFetch(api, "/over")).text();
  assert.equal(running.size, 0);
  const none = apiFetch(api, "/none");
  const body = (await apiFetch(api, "/body")).text();
  stop();
  await assert.rejects(none, /the control plane is gone/);
  await assert.rejects(body, /the control plane is gone/);
});
