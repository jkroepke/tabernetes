// node --test ctab/connections.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { allMirrorsIn, mirrorsIn, connectionsFor } from "./connections.ts";

const A = { "docker.io": "https://a.example.com" }, B = { "docker.io": "https://b.example.com", "ghcr.io": "https://ghcr.example.com" };
const to = (connections, domain, repository = "library/nginx") => connectionsFor(connections, { domain, repository }, { node: () => `node:${domain}`, extension: () => `extension:${domain}` });

test("the connections keep their order, and the registry itself is the last one", () => {
  assert.deepEqual(to([A, "node", B], "docker.io"), ["https://a.example.com", "node:docker.io", "https://b.example.com", undefined]);
  assert.deepEqual(to([A, "node", B], "ghcr.io"), ["node:ghcr.io", "https://ghcr.example.com", undefined]);
  assert.deepEqual(to([A, "extension", "node"], "ghcr.io"), ["extension:ghcr.io", "node:ghcr.io", undefined]);
  assert.deepEqual(to([], "quay.io"), [undefined]);
});

test("a node gets nothing from the computer of the browser", () => {
  assert.deepEqual(to(["node"], "localhost:5000"), [undefined]);
  assert.deepEqual(to(["node"], "127.0.0.1:5000"), [undefined]);
});

test("a registry with the images of another one", () => {
  assert.deepEqual(to([A, "node"], "mirror.gcr.io"), [{ url: "https://a.example.com", repository: "library/nginx" }, "node:mirror.gcr.io", undefined]);
});

test("one mirror for each registry", () => {
  assert.deepEqual(mirrorsIn(["extension", "node", A, B]), { "docker.io": "https://a.example.com", "ghcr.io": "https://ghcr.example.com" });
  assert.deepEqual(mirrorsIn(), {});
  assert.deepEqual(allMirrorsIn(["extension", "node", A, B]), { "docker.io": [A["docker.io"], B["docker.io"]], "ghcr.io": [B["ghcr.io"]] });
  assert.deepEqual(allMirrorsIn(), {});
});
