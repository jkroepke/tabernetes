// node --test ntab/nodevolumes.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeVolumes } from "./nodevolumes.ts";

function node(key = "secret") {
  const log = [], counts = [];
  let next = 7;
  const machine = {
    async attach(name, store, { container, path }) {
      log.push(`open ${name} ${container} ${path}`);
      await store.open(name);
      return next++;
    },
    detach(id) { log.push(`close ${id}`); },
  };
  const used = new Set(), store = { async open(name) { await new Promise((r) => { setTimeout(r, 5); }); if (used.has(name)) throw new Error("the volume is in use"); } };
  const ask = nodeVolumes({ machine, store, key, opened: (n) => counts.push(n) });
  const request = async (method, path, auth = "Bearer secret") => {
    const r = await ask(new URL(`http://node-image.tabernetes${path}`), { method, headers: new Headers(auth ? { authorization: auth } : {}) });
    return r && [r.status, await r.text()];
  };
  return { log, counts, used, request };
}

test("a volume opens and closes", async () => {
  const { log, counts, request } = node();
  assert.deepEqual(await request("POST", "/volumes/pvc-1?path=/var/lib/x"), [200, "7"]);
  assert.deepEqual(await request("POST", "/volumes/pvc-2?path=/var/lib/y"), [200, "8"]);
  assert.deepEqual(await request("DELETE", "/volumes/pvc-1"), [200, ""]);
  assert.deepEqual(await request("DELETE", "/volumes/pvc-1"), [200, ""]);
  assert.deepEqual(log, ["open pvc-1 0 /var/lib/x", "open pvc-2 0 /var/lib/y", "close 7"]);
  assert.deepEqual(counts, [1, 2, 1]);
});

test("requests for one volume run one after the other, and a second open gets a new mount", async () => {
  const { log, request } = node();
  const all = await Promise.all([request("POST", "/volumes/a?path=/a"), request("POST", "/volumes/a?path=/a"), request("DELETE", "/volumes/a")]);
  assert.deepEqual(all, [[200, "7"], [200, "8"], [200, ""]]);
  assert.deepEqual(log, ["open a 0 /a", "close 7", "open a 0 /a", "close 8"]);
});

test("a volume that another pod uses is an error, and the next request tries again", async () => {
  const { used, request } = node();
  used.add("a");
  assert.deepEqual(await request("POST", "/volumes/a?path=/a"), [502, "the volume is in use\n"]);
  used.clear();
  assert.deepEqual(await request("POST", "/volumes/a?path=/a"), [200, "7"]);
});

test("only the agent gets volumes, and other paths are not for them", async () => {
  const { log, request } = node();
  for (const auth of ["", "Bearer x", "Bearer undefined"]) assert.equal((await request("DELETE", "/volumes/a", auth))[0], 403);
  assert.equal((await node("").request("POST", "/volumes/a?path=/a", "Bearer "))[0], 403);
  assert.equal(await request("GET", "/layers/a"), null);
  assert.equal(await request("POST", "/volumes/.."), null);
  assert.deepEqual(log, []);
});
