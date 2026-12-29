// node --test web/src/outgoing.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { REGISTRIES, connections } from "./outgoing.ts";
import { mirrorEndpoint } from "../../vm/api/images.ts";

const backend = "https://backend.example.com", worker = "https://lab.workers.dev";
const basic = { Authorization: `Basic ${btoa("me:p@ss")}` };

test("without options, the extension and a Docker node are the connections", () => {
  assert.deepEqual(connections({}), { images: ["extension", "node"], git: [], internet: { server: undefined, node: true }, relay: undefined, turn: undefined });
});

test("a backend has the mirror, the index, the relay and the TURN server", () => {
  const { images, internet, relay, turn } = connections({ backend: `${backend}/k8s/` });
  assert.deepEqual(Object.keys(images[0]), REGISTRIES);
  assert.deepEqual(mirrorEndpoint(images[0]["ghcr.io"]), { url: `${backend}/k8s/mirror/ghcr.io`, headers: undefined, parts: `${backend}/k8s/index/ghcr.io`, partsHeaders: {} });
  assert.deepEqual(images.slice(1), ["extension", "node"]);
  assert.deepEqual(internet, { server: undefined, node: true });
  assert.equal(relay, `${backend}/k8s/relay`);
  assert.equal(turn, `${backend}/k8s/turn`);
});

test("a login goes to the mirror, the index and the TURN server only", () => {
  const { images, internet, relay, turn } = connections({ backend: { url: "https://me:p%40ss@backend.example.com", token: "secret" } });
  const e = mirrorEndpoint(images[0]["quay.io"]);
  assert.deepEqual([e.url, e.headers, e.parts, e.partsHeaders], [`${backend}/mirror/quay.io`, basic, `${backend}/index/quay.io`, basic]);
  assert.equal(turn, "https://me:p%40ss@backend.example.com/turn");
  assert.equal(relay, `${backend}/relay`);
  assert.equal(internet.server.url, "wss://backend.example.com/gateway");
});

test("only some features", () => {
  const of = (...features) => connections({ backend: { url: backend, token: "secret", features } });
  assert.deepEqual(of("relay"), { images: ["extension", "node"], git: [], internet: { server: undefined, node: true }, relay: `${backend}/relay`, turn: undefined });
  assert.equal(of("mirror").images[0]["docker.io"].parts, undefined);
  assert.throws(() => of("cache"), /no feature cache/);
  assert.equal(connections({ backend, turn: false }).turn, false);
  assert.equal(connections({ backend, relay: "https://ntfy.sh" }).relay, "https://ntfy.sh");
});

test("another computer does not reach a relay on this one", () => {
  for (const url of ["http://localhost:8090", "http://127.0.0.1:8090", "http://[::1]:8090", "http://lab.localhost"]) assert.equal(connections({ backend: url }).relay, undefined);
});

test("the images come in the order of the list, with the index of the backend", () => {
  const { images } = connections({ backend: "https://me:p%40ss@backend.example.com", outgoing: { images: [new URL(worker), "node", "backend"] } });
  const e = mirrorEndpoint(images[0]["docker.io"]);
  assert.deepEqual([e.url, e.headers, e.parts, e.partsHeaders], [`${worker}/mirror/docker.io`, undefined, `${backend}/index/docker.io`, basic]);
  assert.equal(images[1], "node");
  assert.equal(images[2]["docker.io"].url, "https://me:p%40ss@backend.example.com/mirror/docker.io");
  // the login of a mirror is not for the index
  const other = connections({ backend, outgoing: { images: [new URL("https://me:p%40ss@a.example.com")] } }).images;
  assert.deepEqual([mirrorEndpoint(other[0]["docker.io"]).headers, mirrorEndpoint(other[0]["docker.io"]).partsHeaders], [basic, {}]);
});

test("servers and mirrors of other registries", () => {
  assert.deepEqual(connections({ outgoing: { images: [{ url: worker, registries: ["gcr.io"] }] } }).images, [{ "gcr.io": { url: `${worker}/mirror/gcr.io` } }]);
  const { images } = connections({ backend, outgoing: { images: [{ "docker.io": "https://hub.example.com", "gcr.io": { url: "https://gcr.example.com", headers: { A: "b" } } }] } });
  assert.deepEqual(images, [{
    "docker.io": { url: "https://hub.example.com", parts: `${backend}/index/docker.io`, partsHeaders: {} },
    "gcr.io": { url: "https://gcr.example.com", headers: { A: "b" } }, // the backend does not have it
  }]);
  assert.deepEqual(connections({ backend, outgoing: { images: [] } }).images, []);
});

test("the connection of the pods", () => {
  const of = (...pods) => connections({ backend: { url: backend, token: "secret" }, outgoing: { pods } }).internet;
  const server = { url: "wss://backend.example.com/gateway", token: "secret" };
  assert.deepEqual(connections({ backend: { url: backend, token: "secret" } }).internet, { server, node: false });
  assert.deepEqual(of("node", "backend"), { server, node: true });
  assert.deepEqual(of("node"), { server: undefined, node: true });
  assert.deepEqual(of(), { server: undefined, node: false });
  assert.deepEqual(of(new URL("wss://gateway.example.com"), "backend"), { server: { url: "wss://gateway.example.com/", token: "" }, node: false });
});

test("archives for git clone", () => {
  assert.deepEqual(connections({}).git, []);
  assert.deepEqual(connections({ backend: "https://user:pw@backend.example.com/" }).git, ["https://user:pw@backend.example.com/git"]);
  assert.deepEqual(connections({ backend: { url: "https://backend.example.com", features: ["mirror"] } }).git, []);
  assert.deepEqual(connections({ backend: "https://backend.example.com", outgoing: { git: [] } }).git, []);
  assert.deepEqual(connections({ backend: "https://backend.example.com", outgoing: { git: [new URL("https://proxy.example.com"), { url: "http://localhost:8787/" }, "backend"] } }).git,
    ["https://proxy.example.com/git", "http://localhost:8787/git", "https://backend.example.com/git"]);
  for (const item of ["node", "https://proxy.example.com", null, {}]) assert.throws(() => connections({ outgoing: { git: [item] } }), /outgoing.git: .* is not "backend"/);
});

test("a wrong option throws", () => {
  assert.throws(() => connections({ backend: { token: "x" } }), /url is required/);
  assert.throws(() => connections({ backend: "wss://backend.example.com" }), /https:/);
  for (const way of ["backed", worker, null]) {
    assert.throws(() => connections({ outgoing: { images: [way] } }), /outgoing.images: .* is not "backend"/);
    assert.throws(() => connections({ outgoing: { pods: [way] } }), /outgoing.pods: .* is not "backend"/);
  }
  assert.throws(() => connections({ outgoing: { images: "backend" } }), /a list/);
  assert.throws(() => connections({ outgoing: { images: [{ "docker.io": {} }] } }), /docker.io has no URL/);
  assert.throws(() => connections({ registry: "https://hub.example.com" }), /outgoing: \{ images/);
  assert.throws(() => connections({ gateway: false }), /outgoing: \{ pods/);
});
