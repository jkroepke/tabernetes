import assert from "node:assert/strict";
import test from "node:test";
import { batched, openStore } from "../api/layers.mjs";

async function collect(t, sizes) {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const oldHandle = Object.getOwnPropertyDescriptor(globalThis, "FileSystemFileHandle");
  t.after(() => {
    if (oldNavigator) Object.defineProperty(globalThis, "navigator", oldNavigator);
    else delete globalThis.navigator;
    if (oldHandle) Object.defineProperty(globalThis, "FileSystemFileHandle", oldHandle);
    else delete globalThis.FileSystemFileHandle;
  });
  const removed = [];
  // one clock for all layers: Date.now() may tick between two of them, and
  // then the older layer would not be the older one anymore
  const now = Date.now();
  const dir = {
    async getDirectoryHandle() { return this; },
    async *entries() {
      for (const [i, size] of sizes.entries()) {
        for (const ext of size.noIndex ? ["tar"] : ["tar", "tabfs"]) {
          yield [`sha256-layer${i}.${ext}`, { kind: "file", getFile: async () => ({ size: size.noIndex ?? size, lastModified: now - 180000 - i }) }];
        }
      }
    },
    async removeEntry(name) { removed.push(name); },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    storage: { getDirectory: async () => dir, estimate: async () => ({ quota: 16 * 2 ** 30 }) },
    locks: { request: async (_name, _options, fn) => fn({}) },
  } });
  class FileHandle { createSyncAccessHandle() {} }
  Object.defineProperty(globalThis, "FileSystemFileHandle", { configurable: true, value: FileHandle });
  const store = await openStore();
  assert.equal(store.persistent, true);
  return { freed: await store.gc(), removed };
}

test("image GC keeps unused layers below the 4 GiB budget", async (t) => {
  const result = await collect(t, [2 ** 20]);
  assert.equal(result.freed, 0);
  assert.deepEqual(result.removed, []);
});

test("image GC still frees old layers above the high threshold", async (t) => {
  const result = await collect(t, [2 * 2 ** 30, 2 * 2 ** 30]);
  assert.equal(result.freed, 2 * 2 ** 30);
  assert.ok(result.removed.includes("sha256-layer1.tar"));
});

test("image GC frees layers without an index", async (t) => {
  const result = await collect(t, [2 ** 20, { noIndex: 2 ** 20 }]);
  assert.ok(result.removed.includes("sha256-layer1.tar"));
  assert.ok(!result.removed.includes("sha256-layer0.tar"));
});

test("batched writes blocks of one size, whatever the chunks are", () => {
  const data = Uint8Array.from({ length: 1000 }, (_, i) => i * 7);
  const got = new Uint8Array(data.length);
  const sizes = [];
  const out = batched((bytes, at) => { got.set(bytes, at); sizes.push(bytes.length); }, 256);
  for (let at = 0, n = 1; at < data.length; at += n, n = (n * 5) % 601) out.push(data.subarray(at, at + n));
  out.flush();
  out.flush();
  assert.deepEqual(got, data);
  assert.deepEqual(sizes, [256, 256, 256, 232]);
});
