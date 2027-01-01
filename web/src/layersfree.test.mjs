// layersFree and removeLayer of vm/api/layers.ts: a reset waits for the locks and the files of the
// layers, and not longer.
import test from "node:test";
import assert from "node:assert/strict";
import { layersFree, removeLayer, unpackLock, useLock } from "../../vm/api/layers.ts";

const hold = (name, options = {}) => new Promise((held) => { void navigator.locks.request(name, options, () => new Promise((free) => { held(free); })); });
const time = async (ms) => { const t0 = performance.now(); await layersFree("t", ms); return performance.now() - t0; };

test("no wait without a lock, or with one of somebody else", async () => {
  const free = await hold("other-image-sha256:1");
  assert.ok(await time(2000) < 500);
  free();
});
for (const [who, name, options] of [["a pod", useLock("t", "sha256:1"), { mode: "shared" }], ["a pull", unpackLock("t", "sha256:1"), {}]]) {
  test(`waits for ${who}`, async () => {
    const free = await hold(name, options);
    setTimeout(free, 100);
    const ms = await time(5000);
    assert.ok(ms > 80 && ms < 2000, `${ms} ms`);
  });
}
test("gives up", async () => {
  const free = await hold(useLock("t", "sha256:1"));
  assert.ok(await time(100) >= 90);
  free();
});

// a directory of OPFS whose file is open for ms
const dirWith = (ms) => {
  const files = new Set(["sha256-1.tabfs", "sha256-1.tar"]), end = performance.now() + ms;
  const error = (name) => Object.assign(new Error(name), { name });
  return { files, async removeEntry(name) {
    if (!files.has(name)) throw error("NotFoundError");
    if (name.endsWith(".tar") && performance.now() < end) throw error("NoModificationAllowedError");
    files.delete(name);
  } };
};
test("a layer whose file is open a moment longer goes", async () => {
  const dir = dirWith(100);
  assert.equal(await removeLayer("t", dir, "sha256-1"), true);
  assert.equal(dir.files.size, 0);
});
test("a layer whose file stays open is not gone", async () => {
  assert.equal(await removeLayer("t", dirWith(60000), "sha256-1"), false);
});
