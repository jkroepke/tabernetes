// node --test ntab/nodenet.test.mjs: the VXLAN packets of flannel, and the mirrors that a node asks. e2e/nodes.cjs has the network of a node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askMirrors, unpacked } from "./nodenet.ts";

test("the IP packet in a VXLAN packet", () => {
  const inner = Uint8Array.from([0x45, 0, 0, 21, 0, 0, 0, 0, 64, 17, 0, 0, 10, 244, 1, 4, 10, 244, 2, 7, 42]);
  const p = new Uint8Array(20 + 8 + 8 + 14 + inner.length), v = new DataView(p.buffer);
  p[0] = 0x45;
  p[6] = 0x40; // do not fragment
  p[9] = 17;
  v.setUint16(22, 8472);
  p[28] = 8; // there is a VNI
  p[34] = 1;
  v.setUint16(48, 0x0800);
  p.set(inner, 50);
  assert.deepEqual(unpacked(p), inner);
  const other = (change) => { const b = p.slice(); change(b); return unpacked(b); };
  assert.equal(other((b) => { b[9] = 6; }), null, "TCP");
  assert.equal(other((b) => { b[23]++; }), null, "another port");
  assert.equal(other((b) => { b[6] = 0x20; }), null, "a fragment");
  assert.equal(other((b) => { b[7] = 1; }), null, "a later fragment");
  assert.equal(other((b) => { b[48] = 0x86; }), null, "no IPv4");
  assert.equal(other((b) => { b[28] = 0; }), null, "no VNI");
  assert.equal(other((b) => { b[34] = 2; }), null, "another VNI");
  assert.equal(unpacked(p.subarray(0, 60)), null, "too short");
});

test("a node asks the next mirror when one fails", async (t) => {
  const answers = {}, asked = [];
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    const { host } = new URL(url), answer = answers[host];
    asked.push([url, Object.fromEntries(headers)]);
    if (answer instanceof Error) throw answer;
    return new Response(host, { status: answer });
  });
  const mirrors = [{ url: "https://a.example.com/mirror/docker.io/" }, { url: "https://b.example.com/hub", headers: { Authorization: "Basic eDp5" } }];
  const manifest = "/v2/library/nginx/manifests/latest?ns=docker.io", blob = "/v2/library/nginx/blobs/sha256:1";
  const ask = async (path, a, b, signal) => {
    Object.assign(answers, { "a.example.com": a, "b.example.com": b });
    asked.length = 0;
    const r = await askMirrors(mirrors, path, { method: "GET", headers: new Headers({ accept: "x/y", range: "bytes=5-", "user-agent": "containerd" }), signal });
    return [await r.text(), r.status, asked.length];
  };
  const A = "a.example.com", B = "b.example.com", down = new TypeError("Failed to fetch");
  assert.deepEqual(await ask(manifest, 200, 200), [A, 200, 1]);
  for (const status of [429, 403, 500, down]) assert.deepEqual(await ask(manifest, status, 200), [B, 200, 2], String(status));
  assert.deepEqual(asked, [
    [`https://a.example.com/mirror/docker.io${manifest}`, { accept: "x/y", range: "bytes=5-" }],
    [`https://b.example.com/hub${manifest}`, { accept: "x/y", range: "bytes=5-", authorization: "Basic eDp5" }], // its login is for b only
  ]);
  assert.deepEqual(await ask(manifest, 404, 200), [A, 404, 1], "there is no such image");
  assert.deepEqual(await ask(blob, 404, 200), [B, 200, 2]);
  assert.deepEqual(await ask(blob, 429, 503), [B, 503, 2]);
  await assert.rejects(ask(blob, 429, down), down);
  await assert.rejects(ask(blob, down, 200, AbortSignal.abort()), down);
  assert.equal(asked.length, 1, "the node does not want the answer anymore");
});
