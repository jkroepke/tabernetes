// node --test ntab/nodevolumes.test.mjs
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { nodeVolumes } from "./nodevolumes.ts";

function node(key = "secret") {
  const log = [], counts = [];
  let next = 7, number = 0, remove;
  const machine = {
    async attach(name, store, { container, path }) {
      log.push(`open ${name} ${container} ${path}`);
      await store.open(name);
      return next++;
    },
    detach(id, discard) { log.push(`${discard ? "discard" : "close"} ${id}`); },
  };
  const used = new Set(), store = { async open(name) { await new Promise((r) => { setTimeout(r, 5); }); if (used.has(name)) throw new Error("the volume is in use"); } };
  const ask = nodeVolumes({ machine, store, key, opened: (n) => counts.push(n), onRemove: (f) => { remove = f; } });
  const sign = (n, method, path, by = "secret") => `${n} ${createHmac("sha256", by).update(`${n} ${method} ${path}`).digest("hex")}`;
  const request = async (method, path, auth = sign(++number, method, path)) => {
    const r = await ask(new URL(`http://node-image.tabernetes${path}`), { method, headers: new Headers(auth ? { authorization: auth } : {}) });
    return r && [r.status, await r.text()];
  };
  return { log, counts, used, request, sign, remove: (name) => remove(name) };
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

test("a volume whose claim is gone closes without a save", async () => {
  const { log, counts, request, remove } = node();
  await request("POST", "/volumes/a?path=/a");
  remove("b");
  remove("a");
  assert.deepEqual(await request("DELETE", "/volumes/a"), [200, ""]);
  assert.deepEqual(log, ["open a 0 /a", "discard 7"]);
  assert.deepEqual(counts, [1, 0]);
});

test("only the agent gets volumes, and other paths are not for them", async () => {
  const { log, request, sign } = node(), path = "/volumes/a";
  const others = ["", "1", "Bearer secret", sign(1, "DELETE", path, "other"), sign(1, "POST", path), sign(1, "DELETE", "/volumes/b"), sign(1, "DELETE", `${path}?x`)];
  for (const auth of others) assert.equal((await request("DELETE", path, auth))[0], 403, auth);
  const once = sign(1, "DELETE", path);
  assert.deepEqual([(await request("DELETE", path, once))[0], (await request("DELETE", path, once))[0]], [200, 403]);
  // the same as in node/agent/csi_test.go
  const from = "/volumes/pvc-1?path=%2Fvar%2Flib%2Fx";
  assert.equal(sign(1, "POST", from), "1 77ef2e79402746c65dcbbafb284759209168f7ae09253637b94ecd8b0750ff19");
  assert.equal((await node().request("POST", from, "1 77ef2e79402746c65dcbbafb284759209168f7ae09253637b94ecd8b0750ff19"))[0], 200);
  assert.equal((await node("").request("POST", "/volumes/a?path=/a"))[0], 403);
  log.length = 0;
  assert.equal(await request("GET", "/layers/a"), null);
  assert.equal(await request("POST", "/volumes/.."), null);
  assert.deepEqual(log, []);
});
