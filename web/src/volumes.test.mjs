// node --test web/src/volumes.test.mjs
// A volume of before v2.3 becomes one of the new format, also when the tab closes in between.
import assert from "node:assert/strict";
import test from "node:test";
import { openVolume as open } from "../../vm/api/volume.mjs";
import { MemFile } from "../../vm/test/memfile.mjs";
import { openVolume } from "./volumes.js";

const INDEX = 0x4c4f5654; // how an index of the new format begins

// the directory of the volume in the origin private file system
function storage(t, files) {
  const store = new Map(Object.entries(files).map(([name, text]) => {
    const f = new MemFile();
    f.write(new TextEncoder().encode(text), { at: 0 });
    return [name, f];
  }));
  const dir = {
    async getDirectoryHandle() { return this; },
    async getFileHandle(name, o) {
      if (!store.has(name)) {
        if (!o?.create) throw new Error("NotFoundError");
        store.set(name, new MemFile());
      }
      return {
        async getFile() { const f = store.get(name); return new Blob([f.bytes.slice(0, f.size)]); },
        async createSyncAccessHandle() { return store.get(name); },
      };
    },
    async *keys() { yield* [...store.keys()]; },
    async removeEntry(name) { store.delete(name); },
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", before));
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage: { getDirectory: async () => dir } } });
  return store;
}

const old = { "index-0.json": JSON.stringify({ gen: 1, files: { db: { type: "file", mode: 0o644, uid: 0, gid: 0, mtime: 1, blob: "b1" } } }), b1: "the data" };

async function check(store) {
  const { files, blob } = open(await openVolume("pv")), data = new Uint8Array(files.get("db").size);
  blob.readInto(files.get("db").offset, data);
  assert.equal(new TextDecoder().decode(data), "the data");
  assert.deepEqual([...store.keys()].sort(), ["data", "index-0", "index-1"]);
}

test("a volume of the format before", async (t) => check(storage(t, old)));

test("the tab closes while it writes the first index", async (t) => {
  for (const part of [0, 0.5]) {
    const store = storage(t, old), write = MemFile.prototype.write;
    t.mock.method(MemFile.prototype, "write", function (b, o) {
      if (b.length < 32 || new DataView(b.buffer, b.byteOffset).getUint32(0, true) !== INDEX) return write.call(this, b, o);
      write.call(this, b.subarray(0, b.length * part), o);
      throw new Error("the tab closed");
    });
    await assert.rejects(openVolume("pv"), /the tab closed/);
    t.mock.restoreAll();
    assert.ok(store.has("b1"));
    await check(store);
  }
});
