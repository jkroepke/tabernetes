// node --test web/src/backend.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { REGISTRIES, withBackend } from "./backend.ts";
import { gatewayOption } from "../../ctab/gateway.ts";
import { mirrorEndpoint } from "../../vm/api/images.ts";

test("without a backend, the options stay", () => {
  const options = { registry: "https://hub.example.com" };
  assert.equal(withBackend(options), options);
});

test("a URL has the mirror, the index and the relay", () => {
  const { registry, gateway, relay, turn } = withBackend({ backend: "https://backend.example.com/k8s/" });
  assert.deepEqual(Object.keys(registry), REGISTRIES);
  assert.deepEqual(registry["ghcr.io"], { url: "https://backend.example.com/k8s/mirror/ghcr.io", parts: "https://backend.example.com/k8s/index/ghcr.io" });
  assert.equal(gateway, undefined);
  assert.equal(relay, "https://backend.example.com/k8s/relay");
  assert.equal(turn, "https://backend.example.com/k8s/turn");
});

test("a login goes to the mirror and the TURN server only", () => {
  const { registry, gateway, relay, turn } = withBackend({ backend: { url: "https://me:p%40ss@backend.example.com/k8s", token: "secret" } });
  assert.deepEqual(registry["quay.io"], { url: "https://me:p%40ss@backend.example.com/k8s/mirror/quay.io", parts: "https://backend.example.com/k8s/index/quay.io" });
  assert.deepEqual(mirrorEndpoint(registry["quay.io"]).headers, { Authorization: `Basic ${btoa("me:p@ss")}` });
  assert.equal(turn, "https://me:p%40ss@backend.example.com/k8s/turn");
  assert.equal(relay, "https://backend.example.com/k8s/relay");
  assert.equal(gateway.url, "https://backend.example.com/k8s/gateway");
});

test("only some features", () => {
  const of = (...features) => withBackend({ backend: { url: "https://backend.example.com", token: "secret", features } });
  assert.deepEqual(of("relay"), { ...of("relay"), registry: {}, gateway: undefined, relay: "https://backend.example.com/relay", turn: undefined });
  assert.deepEqual(of("mirror").registry["docker.io"], { url: "https://backend.example.com/mirror/docker.io" });
  assert.equal(of("mirror").relay, undefined);
  assert.throws(() => of("cache"), /no feature cache/);
  assert.equal(withBackend({ backend: "https://backend.example.com", turn: false }).turn, false);
});

test("images and index from other servers", () => {
  // only a mirror, such as the Cloudflare Worker: the page asks it for nothing else
  const alone = withBackend({ backend: { mirror: "https://lab.workers.dev/" } });
  assert.deepEqual(alone.registry["ghcr.io"], { url: "https://lab.workers.dev/mirror/ghcr.io" });
  assert.deepEqual([alone.relay, alone.turn, alone.gateway], [undefined, undefined, undefined]);

  const { registry, relay } = withBackend({ backend: { url: "https://me:secret@backend.example.com", mirror: "https://lab.workers.dev" } });
  assert.equal(relay, "https://backend.example.com/relay");
  const e = mirrorEndpoint(registry["docker.io"]);
  assert.deepEqual([e.url, e.headers, e.parts, e.partsHeaders], ["https://lab.workers.dev/mirror/docker.io", undefined, "https://backend.example.com/index/docker.io", { Authorization: `Basic ${btoa("me:secret")}` }]);

  // the login of the mirror is not for the other server
  const other = mirrorEndpoint(withBackend({ backend: { mirror: "https://me:secret@a.example.com", index: "https://b.example.com" } }).registry["docker.io"]);
  assert.deepEqual([other.headers, other.parts, other.partsHeaders], [{ Authorization: `Basic ${btoa("me:secret")}` }, "https://b.example.com/index/docker.io", {}]);
  assert.equal(withBackend({ backend: { url: "https://backend.example.com", features: ["relay"], mirror: "https://lab.workers.dev" } }).registry["docker.io"].parts, undefined);
  assert.throws(() => withBackend({ backend: { index: "https://b.example.com" } }), /or mirror/);
});

test("a token brings the gateway", () => {
  const { gateway } = withBackend({ backend: { url: new URL("https://backend.example.com"), token: "secret" } });
  assert.deepEqual(gatewayOption(gateway), { url: "wss://backend.example.com/gateway", token: "secret" });
});

test("another computer does not reach a relay on this one", () => {
  for (const url of ["http://localhost:8090", "http://127.0.0.1:8090", "http://[::1]:8090", "http://lab.localhost"]) assert.equal(withBackend({ backend: url }).relay, undefined);
});

test("the options of the page win", () => {
  const { registry, gateway, relay } = withBackend({
    backend: { url: "https://backend.example.com", token: "secret", registries: ["docker.io", "quay.io"] },
    registry: "https://hub.example.com", gateway: "wss://gateway.example.com", relay: "https://ntfy.sh",
  });
  assert.deepEqual(registry, { "docker.io": "https://hub.example.com", "quay.io": { url: "https://backend.example.com/mirror/quay.io", parts: "https://backend.example.com/index/quay.io" } });
  assert.equal(gateway, "wss://gateway.example.com");
  assert.equal(relay, "https://ntfy.sh");
});

test("a wrong backend throws", () => {
  assert.throws(() => withBackend({ backend: { token: "x" } }), /url is required/);
  assert.throws(() => withBackend({ backend: "wss://backend.example.com" }), /https:/);
});
