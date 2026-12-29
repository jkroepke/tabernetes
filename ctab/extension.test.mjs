// node --test ctab/extension.test.mjs: what the browser extension asks the registries (contrib/extension/registries.js), and how a
// pod gets the answer. e2e/extension.cjs has the real extension in a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { get } from "../contrib/extension/registries.js";
import { patternOf } from "../contrib/extension/sites.js";
import { fetchFromExtension } from "../vm/api/fromextension.ts";
import { NoPort } from "../vm/api/overport.ts";
import { extensionOption } from "./extension.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const image = { registry: "docker.io", repository: "library/nginx", kind: "manifests", reference: "alpine" };

test("the extension asks for images only", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    asked.push([url, options]);
    return url.includes("/token?") ? Response.json({ token: "T", expires_in: 300 }) : new Response("ok");
  });
  await get(image);
  await get({ ...image, kind: "blobs", reference: DIGEST });
  await get({ ...image, registry: "registry.k8s.io", repository: "pause", reference: "3.10" });
  assert.deepEqual(asked.map(([url]) => url), [
    "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/nginx:pull",
    "https://registry-1.docker.io/v2/library/nginx/manifests/alpine",
    `https://registry-1.docker.io/v2/library/nginx/blobs/${DIGEST}`, // with the same token
    "https://registry.k8s.io/v2/pause/manifests/3.10",
  ]);
  for (const [, options] of asked) assert.equal(options.credentials, "omit");
  assert.deepEqual(asked.map(([, { headers }]) => headers?.Authorization), [undefined, "Bearer T", "Bearer T", undefined]);

  asked.length = 0;
  for (const bad of [
    { registry: "example.com" }, { registry: "__proto__" }, { registry: ["docker.io"] },
    { repository: "../../token" }, { repository: "library/nginx?x" }, { repository: "library//nginx" }, { repository: "library/nginx\n" }, { repository: "a".repeat(256) }, { repository: ["library/nginx"] },
    { kind: "tags" }, { kind: "blobs" }, { reference: "../tags/list" }, { reference: "a".repeat(129) }, { reference: undefined },
  ]) await assert.rejects(get({ ...image, ...bad }), /missing|not supported|no valid/, JSON.stringify(bad));
  await assert.rejects(get(null));
  assert.equal(asked.length, 0);
});

test("Docker Hub has a limit", async (t) => {
  const asked = [];
  let hub, tokens, copy;
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    const { host } = new URL(url);
    asked.push(host);
    if (host === "auth.docker.io") return tokens === 200 ? Response.json({ token: "T" }) : new Response("", { status: tokens });
    if (host === "mirror.gcr.io") { assert.equal(headers.Authorization, undefined); return new Response("copy", { status: copy }); }
    return new Response("hub", { status: hub });
  });
  const ask = async (repository, how) => {
    ({ hub = 200, tokens = 200, copy = 200 } = how);
    asked.length = 0;
    const r = await get({ ...image, repository });
    return [r.status, await r.text(), ...asked];
  };
  assert.deepEqual(await ask("a/a", { hub: 429 }), [200, "copy", "auth.docker.io", "registry-1.docker.io", "mirror.gcr.io"]);
  assert.deepEqual(await ask("a/b", { hub: 429, copy: 404 }), [429, "hub", "auth.docker.io", "registry-1.docker.io", "mirror.gcr.io"]);
  assert.deepEqual(await ask("a/c", { tokens: 429 }), [200, "copy", "auth.docker.io", "mirror.gcr.io"]);
  assert.deepEqual(await ask("a/c", {}), [200, "hub", "auth.docker.io", "registry-1.docker.io"]); // the next time
  assert.deepEqual(await ask("a/d", { hub: 404 }), [404, "hub", "auth.docker.io", "registry-1.docker.io"]);
});

test("only https and this computer", () => {
  assert.equal(patternOf("https://lab.example.com:8443"), "https://lab.example.com/*");
  assert.equal(patternOf("http://localhost:1313"), "http://localhost/*");
  for (const no of ["http://lab.example.com", "https://lab.example.com/path", "file://", "null", ""]) assert.equal(patternOf(no), null, no);
});

test("a pod gets an answer over the port", async () => {
  const requests = [];
  const connect = (answer) => async () => {
    const { port1, port2 } = new MessageChannel();
    if (answer === null) port1.postMessage(null);
    port1.onmessage = ({ data }) => { requests.push(data); if (answer) port1.postMessage({ accepted: true }); if (answer) port1.postMessage(answer, answer.body ? [answer.body] : []); port1.close(); };
    return port2;
  };
  const ask = (answer) => fetchFromExtension(connect(answer), "docker.io", "library/nginx", `blobs/${DIGEST}`);
  const r = await ask({ status: 200, headers: { "content-type": "a/b" }, body: new Blob(["layer"]).stream() });
  assert.deepEqual([r.status, r.headers.get("content-type"), await r.text()], [200, "a/b", "layer"]);
  assert.deepEqual(requests[0], { registry: "docker.io", repository: "library/nginx", kind: "blobs", reference: DIGEST });
  await assert.rejects(ask({ error: "no valid reference" }), /no valid reference/);
  // so the next mirror gets the request
  await assert.rejects(ask(null), NoPort);
  await assert.rejects(ask(undefined), NoPort); // the user removed the extension
});

test("the option", () => {
  assert.equal(extensionOption(undefined), "fallback");
  assert.throws(() => extensionOption(true), TypeError);
});
