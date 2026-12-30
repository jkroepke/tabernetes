// node --test ntab/nodeimages.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeImages } from "./nodeimages.ts";

function node(options) {
  const log = [], own = new Map([["blobs/a", new Blob(["late a"])]]), registry = { "a@sha256:1": ["l1", "l2"], "b@sha256:2": ["l2", "l3"] };
  const images = {
    get: async (image) => { log.push(`get ${image}`); return null; },
    pull: async (image, { anyPlatform, parts }) => {
      log.push(`pull ${image} ${anyPlatform} ${parts}`);
      if (!registry[image]) throw new Error(`${image}: not found`);
      return { layers: registry[image].map((id) => ({ id })) };
    },
    layer: async (digest, file) => { log.push(`file ${digest} ${await (await file()).text()}`); return { id: digest }; },
  };
  const machine = { mounts: [], share({ layers }) { return this.mounts.push(layers) - 1; } };
  const ask = nodeImages({
    images, machine, open: async ({ layers }) => ({ layers: layers.map(({ id }) => `open ${id}`) }),
    file: async (path) => { if (path === "blobs/broken") throw new Error("no connection"); return own.get(path) ?? null; },
    late: async () => ({ layers: [{ id: "late1" }, { id: "late2" }] }), ...options,
  });
  const get = async (path, options) => { const r = await ask(new URL(`http://node-image.tabernetes${path}`), options); return [r.status, await r.text()]; };
  return { log, machine, registry, get };
}

test("the layers of an image come with one pull, and a mount has them in their order", async () => {
  const { log, machine, get } = node();
  assert.deepEqual(await Promise.all([get("/layers/l1?image=a%40sha256:1"), get("/layers/l2?image=a%40sha256:1")]), [[200, ""], [200, ""]]);
  assert.deepEqual(await get("/layers/l3?image=b%40sha256:2"), [200, ""]);
  assert.deepEqual(await get("/layers/l2?image=c%40sha256:3"), [200, ""]); // of another image, but the same layer
  assert.deepEqual(log, ["get a@sha256:1", "pull a@sha256:1 true true", "get b@sha256:2", "pull b@sha256:2 true true"]);
  assert.deepEqual(await get("/mounts/l1,l2,l3"), [200, "0"]);
  assert.deepEqual(await get("/mounts/l1"), [200, "1"]);
  assert.deepEqual(machine.mounts, [["open l1", "open l2", "open l3"], ["open l1"]]);
});

test("containerd gets the error of a pull, and the next request tries again", async () => {
  const { registry, get } = node();
  assert.deepEqual(await get("/layers/l9?image=x%40sha256:9"), [502, "x@sha256:9: not found\n"]);
  registry["x@sha256:9"] = ["l8"];
  assert.deepEqual(await get("/layers/l9?image=x%40sha256:9"), [502, "x@sha256:9 has no layer l9\n"]);
  assert.equal((await get("/mounts/l9"))[0], 502);
  registry["x@sha256:9"] = ["l9"];
  assert.deepEqual(await get("/layers/l9?image=x%40sha256:9"), [200, ""]);
});

test("the layers of the node image are files of it, or in the request", async () => {
  const { log, machine, get } = node();
  assert.deepEqual(await get("/layers/a?file=blobs%2Fa"), [200, ""]);
  assert.deepEqual(await get("/layers/b", { body: new TextEncoder().encode("small b") }), [200, ""]);
  assert.deepEqual(log, ["file a late a", "file b small b"]);
  assert.deepEqual(await get("/layers/c?file=blobs%2Fc"), [502, "the node image has no blobs/c\n"]);
  assert.deepEqual(await get("/layers/d?file=blobs%2Fbroken"), [502, "no connection\n"]);
  // and any other path is such a file
  assert.deepEqual(await get("/blobs/a"), [200, "late a"]);
  assert.deepEqual(await get("/blobs/c"), [404, ""]);
  assert.deepEqual(await get("/blobs/broken"), [502, "no connection\n"]);
  assert.deepEqual(await get("/mounts/late"), [200, "0"]);
  assert.deepEqual(machine.mounts, [["open late1", "open late2"]]);
});

test("the layers below a container can be changed for each mount, those of the node cannot", async () => {
  const { machine, get } = node({ container: (layers) => layers.map((l) => `own ${l}`) });
  await get("/layers/l1?image=a%40sha256:1");
  for (const path of ["/mounts/l1", "/mounts/l1,l2", "/mounts/late"]) assert.equal((await get(path))[0], 200);
  assert.deepEqual(machine.mounts, [["own open l1"], ["own open l1", "own open l2"], ["open late1", "open late2"]]);
});
