import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MessageChannel } from "node:worker_threads";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./proxy-sw.js", import.meta.url), "utf8");
const origin = "https://example.test";
const scope = "/tabernetes-proxy/";

function worker(clients) {
  const handlers = new Map();
  vm.runInNewContext(source, {
    URL, Headers, Response, MessageChannel, ReadableStream, Blob, TextDecoder, Uint8Array, crypto, setTimeout, clearTimeout,
    fetch() { throw new Error("unexpected network request"); },
    self: {
      location: { origin, host: new URL(origin).host },
      navigator: { userAgent: "test" },
      registration: { scope: origin + scope, unregister() {} },
      clients: { get: async (id) => clients.get(id) },
      addEventListener(type, fn) { handlers.set(type, fn); },
    },
  });
  return {
    hello(id) {
      let reply;
      handlers.get("message")({ source: { id }, data: { type: "tabernetes-host" }, ports: [{ postMessage(data) { reply = data; } }] });
      assert.equal(reply.id, id);
    },
    async socket(source, url, port) {
      let done;
      handlers.get("message")({ source, data: { type: "tabernetes-socket", url, protocols: ["a"] }, ports: [port], waitUntil(p) { done = p; } });
      await done;
    },
    async fetch(path, clientId = "", destination = "", { method, headers, referrer = "" } = {}) {
      let response;
      const request = Object.defineProperties(new Request(origin + path, { method }), { destination: { value: destination }, referrer: { value: referrer } });
      for (const [k, v] of Object.entries(headers ?? {})) request.headers.set(k, v);
      handlers.get("fetch")({ request, clientId, respondWith(value) { response = value; } });
      assert.ok(response, "the worker must handle the request");
      return response;
    },
  };
}

function terminal(id, headers = []) {
  return {
    id, url: origin + "/tabernetes/",
    postMessage(message, [reply]) {
      reply.postMessage({ status: 200, statusText: "OK", headers, body: new TextEncoder().encode(id + ":" + message.path) });
      reply.close();
    },
  };
}

test("terminals can proxy the same port without changing each other's routes", async () => {
  const clients = new Map([["first", terminal("first")], ["second", terminal("second")]]);
  const sw = worker(clients);
  sw.hello("first");
  sw.hello("second");
  assert.equal(await (await sw.fetch(scope + "first/8080/")).text(), "first:/");
  assert.equal(await (await sw.fetch(scope + "second/8080/")).text(), "second:/");
  assert.equal(await (await sw.fetch(scope + "first/8080/api")).text(), "first:/api");
});

test("routes and absolute assets survive a worker restart", async () => {
  const clients = new Map([
    ["first", terminal("first")],
    ["page", { url: origin + scope + "first/8080/" }],
  ]);
  const sw = worker(clients);
  assert.equal(await (await sw.fetch(scope + "first/8080/")).text(), "first:/");
  assert.equal(await (await sw.fetch("/style.css", "page")).text(), "first:/style.css");
});

test("an application sees its own origin and referrer", async () => {
  let got;
  const { postMessage, ...tab } = terminal("first");
  const first = { ...tab, postMessage(message, ports) { got = new Headers(message.headers); postMessage(message, ports); } };
  const sw = worker(new Map([["first", first]]));
  const ask = async (options) => {
    await sw.fetch(scope + "first/10.0.2.1:3000/login?a=1", "", "", options);
    return [got.get("origin"), got.get("referer")];
  };
  const page = `${origin}${scope}first/10.0.2.1:3000/form?b=2`;
  assert.deepEqual(await ask({}), [null, null]);
  assert.deepEqual(await ask({ referrer: page }), [null, "http://10.0.2.1:3000/form?b=2"]);
  assert.deepEqual(await ask({ referrer: page, method: "POST" }), ["http://10.0.2.1:3000", "http://10.0.2.1:3000/form?b=2"]);
  // a page that shows its own address, a script with crossorigin, a page of another Service
  assert.deepEqual(await ask({ referrer: `${origin}/form`, method: "POST" }), ["http://10.0.2.1:3000", "http://10.0.2.1:3000/form"]);
  assert.deepEqual(await ask({ headers: { origin } }), ["http://10.0.2.1:3000", null]);
  assert.deepEqual(await ask({ referrer: `${origin}${scope}first/https:web.example.com:443/`, method: "POST" }), ["https://web.example.com", "https://web.example.com/"]);
  // another site
  assert.deepEqual(await ask({ referrer: "https://other.test/", headers: { origin: "https://other.test" }, method: "POST" }), ["https://other.test", null]);
});

test("a closed terminal does not fall through to another terminal", async () => {
  const sw = worker(new Map([["second", terminal("second")]]));
  const response = await sw.fetch(scope + "first/8080/");
  assert.equal(response.status, 502);
  assert.match(await response.text(), /terminal tab is closed/);
});

test("redirects retain the terminal and the trailing slash", async () => {
  const sw = worker(new Map([["first", terminal("first", [["location", "http://localhost:8080/login"]])]]));
  const response = await sw.fetch(scope + "first/8080/");
  assert.equal(response.headers.get("location"), scope + "first/8080/login");
  const slash = await sw.fetch(scope + "first/8080?q=1");
  assert.equal(slash.headers.get("location"), origin + scope + "first/8080/?q=1");
});

test("an application that forbids frames shows in the iframe of the page", async () => {
  const forbid = [["x-frame-options", "DENY"], ["content-security-policy", "default-src 'self'; frame-ancestors 'none'"]];
  const sw = worker(new Map([["first", terminal("first", forbid)]]));
  const framed = await sw.fetch(scope + "first/8080/", "", "iframe");
  assert.equal(framed.headers.get("x-frame-options"), null);
  assert.equal(framed.headers.get("content-security-policy"), "default-src 'self'");
  const tab = await sw.fetch(scope + "first/8080/", "", "document");
  assert.equal(tab.headers.get("x-frame-options"), "DENY");
});

test("the pages of a route without scripts stay there", async () => {
  const sw = worker(new Map([["first", terminal("first", [["location", "/login"], ["content-security-policy", "default-src 'self'"]])]]));
  const r = await sw.fetch(scope + "~first/8080/");
  assert.equal(await r.text(), "first:/");
  assert.match(r.headers.get("content-security-policy"), /^default-src 'self', sandbox (?!.*allow-scripts)/);
  assert.equal(r.headers.get("location"), scope + "~first/8080/login");
  assert.equal((await sw.fetch(scope + "first/8080/")).headers.get("content-security-policy"), "default-src 'self'");
});

// the terminal tab that answers with these messages
const streaming = (headers, chunks, got = []) => ({
  url: origin + "/tabernetes/",
  postMessage(message, [reply]) {
    assert.equal(message.stream, true);
    reply.on("message", (m) => got.push(m));
    reply.postMessage({ status: 200, statusText: "OK", headers, stream: true });
    for (const c of chunks) reply.postMessage(typeof c === "string" ? new TextEncoder().encode(c) : c);
  },
});

test("a body comes in chunks, and one that is not wanted ends", async () => {
  const got = [];
  const sw = worker(new Map([["first", streaming([], ["one ", "two"], got)]]));
  const reader = (await sw.fetch(scope + "first/8080/events")).body.getReader();
  const text = async () => new TextDecoder().decode((await reader.read()).value);
  assert.equal(await text(), "one ");
  assert.equal(await text(), "two"); // before the end
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(got, ["more", "more", null]);

  const whole = worker(new Map([["first", streaming([], ["one ", "two", null])]]));
  assert.equal(await (await whole.fetch(scope + "first/8080/")).text(), "one two");
  const broken = worker(new Map([["first", streaming([], ["one", { error: "reset" }])]]));
  await assert.rejects((await broken.fetch(scope + "first/8080/")).text(), /reset/);
});

test("a page gets the script for its WebSockets, whatever its policy", async () => {
  const page = async (html, csp, path = "first/8080/", destination = "document") => {
    const headers = [["content-type", "text/html; charset=utf-8"], ...(csp ? [["content-security-policy", csp]] : [])];
    const r = await worker(new Map([["first", streaming(headers, [html, null])]])).fetch(scope + path, "", destination);
    const text = await r.text();
    const nonce = text.match(/<script nonce="([^"]+)">\(function inPage/)?.[1];
    return { text: text.replace(/<script nonce[^]*?<\/script>/, "[S]"), nonce, csp: r.headers.get("content-security-policy")?.replaceAll(nonce, "N") };
  };
  assert.equal((await page("<!doctype html><html><head lang=\"ä\"><title>ü</title></head>")).text, "<!doctype html><html><head lang=\"ä\">[S]<title>ü</title></head>");
  assert.equal((await page("<!DOCTYPE html><header>a</header>")).text, "<!DOCTYPE html>[S]<header>a</header>");
  assert.equal((await page("<p>a")).text, "[S]<p>a");
  assert.equal((await page("<p>a", null, "first/8080/", "")).nonce, undefined); // fetch
  assert.equal((await page("<p>a", null, "~first/8080/")).nonce, undefined); // no scripts
  for (const [policy, want] of [
    ["frame-ancestors 'self'", "frame-ancestors 'self'"],
    ["script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline'"],
    ["script-src 'self'; img-src *", "script-src 'self' 'nonce-N'; img-src *"],
    ["script-src 'unsafe-inline' 'nonce-a'", "script-src 'unsafe-inline' 'nonce-a' 'nonce-N'"],
    ["default-src 'none'; img-src *", "default-src 'none'; img-src *; script-src 'nonce-N'"],
  ]) assert.equal((await page("<p>a", policy)).csp, want);
});

test("a WebSocket goes to the terminal tab", async () => {
  const sent = [];
  const sw = worker(new Map([["first", { url: origin + "/", postMessage: (m) => sent.push(`${m.target} ${m.path} ${m.protocols}`) }]]));
  const page = (path) => ({ id: "page", url: origin + scope + path });
  const ws = "wss://example.test";
  await sw.socket(page("first/8080/a"), `${ws}/events?x=1`);
  await sw.socket(page("first/8080/a"), `${ws}${scope}first/https:10.0.2.1:443/events`);
  await sw.socket(page("first/web.example.com:80/a"), "ws://web.example.com/events");
  await sw.socket(page("first/web.example.com:80/a"), "wss://web.example.com:8443/events");
  await sw.socket(page("first/8080/a"), "ws://localhost:9090/events");
  assert.deepEqual(sent, ["8080 /events?x=1 a", "https:10.0.2.1:443 /events a", "web.example.com:80 /events a", "https:web.example.com:8443 /events a", "9090 /events a"]);
  const closed = [];
  await sw.socket(page("gone/8080/a"), `${ws}/events`, { postMessage: (m) => closed.push(m.code) });
  assert.deepEqual(closed, [1006]);
});
