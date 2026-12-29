import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { after } from "node:test";
import { gzipSync } from "node:zlib";
import { Images, unpackLayerFor } from "../api/images.ts";
import { NoPort, fetchOver } from "../api/overport.ts";

const HEAD = 1, DATA = 2, END = 3;
const sha = (b) => "sha256:" + createHash("sha256").update(b).digest("hex");

const nodes = [];
after(() => { for (const n of nodes) for (const p of n.ports) p.close(); }); // an open port keeps the process

// node is the other side: answer(url, headers) returns [status, body, broken]
function node(answer) {
  const o = { asked: [], read: 0, closed: 0, ports: [] };
  o.connect = async () => {
    const { port1, port2 } = new MessageChannel();
    const send = (type, b) => port1.postMessage(Uint8Array.of(type, ...b).buffer);
    let first = true;
    o.ports.push(port1);
    port1.onmessage = ({ data }) => {
      if (data === null) { o.closed++; port1.close(); return; }
      if (!first) { o.read += new DataView(data).getUint32(0); return; }
      first = false;
      const { url, headers } = JSON.parse(new TextDecoder().decode(data));
      o.asked.push(url);
      const [status, body = "", broken] = answer(url, headers);
      send(HEAD, new TextEncoder().encode(JSON.stringify({ status, headers: { "X-Type": "a" } })));
      for (let i = 0; i < body.length; i += 60000) send(DATA, Buffer.from(body.slice(i, i + 60000)));
      if (broken) port1.postMessage(null);
      else send(END, []);
    };
    return port2;
  };
  nodes.push(o);
  return o;
}

test("a request over a port", async () => {
  const big = Buffer.alloc(1 << 20, "x");
  const n = node((url, headers) => (url.endsWith("/big") ? [200, big] : url.endsWith("/broken") ? [200, "ab", true] : url.endsWith("/busy") ? [429, "no"] : [200, headers.Accept]));
  let r = await fetchOver(n.connect, "https://a/x", { Accept: "b" });
  assert.equal(r.url, "https://a/x");
  assert.equal(r.headers.get("x-type"), "a");
  assert.equal(await r.text(), "b");
  r = await fetchOver(n.connect, "https://a/big", {});
  assert.ok(big.equals(Buffer.from(await r.arrayBuffer())));
  await assert.rejects(fetchOver(n.connect, "https://a/broken", {}).then((x) => x.text()), /broke off/);
  r = await fetchOver(n.connect, "https://a/busy", {});
  assert.equal(r.status, 429);
  r = await fetchOver(n.connect, "https://a/big", {});
  await r.body.cancel();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(n.closed, 5, "each request closes its port");
  assert.ok(n.read >= 512 << 10, "the other side learns how much was read");
  await assert.rejects(fetchOver(async () => null, "https://a/x", {}), NoPort);
});

const file = gzipSync(Buffer.alloc(1024)), config = Buffer.from(JSON.stringify({ os: "linux", architecture: "arm64", config: {} }));
const manifest = JSON.stringify({ config: { digest: sha(config), size: config.length }, layers: [{ digest: sha(file), size: file.length }] });
const registry = (url) => (url.includes("/manifests/") ? [200, manifest] : [200, url.endsWith(sha(file)) ? file : config]);

test("of several mirrors, the next one when one does not give the image", async (t) => {
  const page = t.mock.method(globalThis, "fetch", async (url) => { const [status, body] = registry(url); return new Response(body, { status }); });
  const by = (answer) => { const n = node(answer); return { n, mirror: { url: "https://docker.io", connect: n.connect } }; };
  const pull = (...mirrors) => new Images({ registry: () => mirrors }).pull("app");

  const { n, mirror } = by(registry);
  assert.equal((await pull(mirror, "https://hub.example.com")).layers.length, 1);
  assert.deepEqual(n.asked.map((u) => u.replace(/sha256:.*/, "")), ["https://docker.io/v2/library/app/manifests/latest", "https://docker.io/v2/library/app/blobs/", "https://docker.io/v2/library/app/blobs/"]);
  assert.equal(page.mock.callCount(), 0);

  for (const answer of [() => [429], () => [502], () => [401]]) await pull(by(answer).mirror, "https://hub.example.com");
  await pull({ url: "https://docker.io", connect: async () => null }, "https://hub.example.com");
  assert.equal(page.mock.callCount(), 12);

  await assert.rejects(pull(by(() => [404]).mirror, "https://hub.example.com"), { code: "image-not-found" });
  await assert.rejects(pull(by(() => [429]).mirror, undefined), /https:\/\/docker\.io.*: 429/, "what the node says, not that there is no mirror");
  await assert.rejects(pull({ url: "https://docker.io", connect: async () => null }, undefined), /the page has no registry mirror for docker\.io/);
  assert.equal(page.mock.callCount(), 12);
});

test("a node that gives the manifest, but not the blobs", async (t) => {
  const page = t.mock.method(globalThis, "fetch", async (url) => new Response(registry(url)[1]));
  const n = node((url) => (url.includes("/manifests/") ? [200, manifest] : [502]));
  const mirror = { url: "https://docker.io", connect: n.connect };
  assert.equal((await new Images({ registry: () => [mirror, "https://hub.example.com"] }).pull("app")).layers.length, 1);
  assert.equal(page.mock.callCount(), 2);
  await assert.rejects(new Images({ registry: () => [mirror, undefined] }).pull("app"), /https:\/\/docker\.io.*blobs.*: 502/);
});

// the worker of a layer, in this thread
function unpacker() {
  const w = { onmessage: null, onerror: null, terminate() {} }, port = { postMessage: (data) => queueMicrotask(() => w.onmessage({ data })) };
  w.postMessage = (m) => { void unpackLayerFor(port, m, {}); };
  return w;
}

test("the worker of a layer gets a port for each request", async () => {
  const n = node(registry), images = new Images({ registry: () => ({ url: "https://quay.io", connect: n.connect }), spawnUnpacker: unpacker });
  await images.open();
  Object.defineProperty(images.store, "persistent", { value: true });
  // the layer goes to the store of the worker, which is another one in Node.js
  await assert.rejects(images.pull("quay.io/a/b"), /is gone/);
  assert.equal(n.asked.filter((u) => u.endsWith(sha(file))).length, 1);
  assert.equal(n.ports.length, n.asked.length, "no port without a request");
});

test("a node after a mirror that gives only the manifest", async (t) => {
  const list = JSON.stringify({ manifests: [{ digest: sha(manifest), platform: { os: "linux", architecture: "arm64" } }] });
  const n = node(registry);
  // an index, so the layer and the config come at the same time
  t.mock.method(globalThis, "fetch", async (url) => (url.endsWith("/latest") ? new Response(list) : url.includes("/manifests/") ? new Response(manifest) : new Response("", { status: 502 })));
  // the worker begins after the config came through the node
  const late = () => { const w = unpacker(), send = w.postMessage; w.postMessage = (m) => { if (m.layer) setTimeout(send, 50, m); else send(m); }; return w; };
  const images = new Images({ registry: () => ["https://hub.example.com", { url: "https://docker.io", connect: n.connect }, undefined], spawnUnpacker: late });
  await images.open();
  Object.defineProperty(images.store, "persistent", { value: true });
  await assert.rejects(images.pull("app"), /is gone/); // as above: the layer is in another store
  assert.equal(n.asked.filter((u) => u.endsWith(sha(file))).length, 1);
});
