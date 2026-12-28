import assert from "node:assert/strict";
import test from "node:test";
import { batched, indexFile, layerFile, openIndex, openStore, TarIndex } from "../api/layers.mjs";

async function collect(t, sizes, gc = (store) => store.gc()) {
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
  return { freed: await gc(store), removed };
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

test("all unused layers go when the storage is full", async (t) => {
  const result = await collect(t, [2 ** 20, 2 ** 20], (store) => store.makeRoom());
  assert.equal(result.freed, true);
  assert.ok(result.removed.includes("sha256-layer0.tar") && result.removed.includes("sha256-layer1.tar"));
  assert.equal((await collect(t, [], (store) => store.makeRoom())).freed, false);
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

test("layerFile finds a file of a tar, also one with a long name", async () => {
  const header = (name, type, size) => {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000644\0", 100);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write(type, 156);
    h.write("ustar\0", 257);
    return h;
  };
  const padded = (text) => Buffer.concat([Buffer.from(text), Buffer.alloc((512 - (text.length % 512)) % 512)]);
  const long = `images/${"x".repeat(120)}`;
  const tar = new Blob([
    header("images/", "5", 0),
    header("./images/a", "0", 700), padded("a".repeat(700)),
    header("././@LongLink", "L", long.length + 1), padded(long + "\0"), header(long.slice(0, 99), "0", 4), padded("long"),
    Buffer.alloc(1024),
  ]);
  assert.equal(await (await layerFile(tar, "images/a")).text(), "a".repeat(700));
  assert.equal(await (await layerFile(tar, long)).text(), "long");
  assert.equal(await layerFile(tar, "images/b"), null);
  assert.equal(await layerFile(tar, "images/"), null);
});

test("an index of an older version is made again from the tar", async () => {
  const header = (name, type, size, link = "") => {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000644\0", 100);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write(type, 156);
    h.write(link, 157);
    h.write("ustar\0", 257);
    return h;
  };
  // larger than one piece of the scan, which leaves out the data
  const big = Buffer.alloc(5 << 20, header("wrong", "0", 0));
  const tar = Buffer.concat([header("a/", "5", 0), header("a/big", "0", big.length), big, header("b", "1", 0, "a/big"), Buffer.alloc(1024)]);
  const names = new TarIndex();
  names.push(tar);
  const now = indexFile({ entries: names.entries, size: tar.length });
  const of = (version, length = now.length) => { const b = now.slice(0, length); new DataView(b.buffer).setUint32(4, version, true); return b; };
  const read = async (source, t = new Blob([tar])) => { const i = await openIndex(source, t); if (!i) return null; const b = new Uint8Array(i.size); i.into(b); return Buffer.from(b); };
  const want = Buffer.from(now.subarray(16));

  // a file of the storage; open: a pod of another tab has it open
  const file = (bytes, open = false) => ({
    bytes,
    async getFile() { return new Blob([this.bytes]); },
    async createSyncAccessHandle(o) {
      if (o || open) throw new Error("NoModificationAllowedError");
      return {
        write: (b, { at }) => { if (at + b.length > this.bytes.length) { const more = new Uint8Array(at + b.length); more.set(this.bytes); this.bytes = more; } this.bytes.set(b, at); return b.length; },
        truncate: (n) => { this.bytes = this.bytes.slice(0, n); },
        close() {},
      };
    },
  });
  const wrong = of(2);
  wrong.fill(0xff, 48);
  const old = file(wrong);
  assert.deepEqual(await read(old), want);
  assert.deepEqual(Buffer.from(old.bytes), Buffer.from(now), "it is kept");
  const used = file(of(2), true);
  assert.deepEqual(await read(used), want);
  assert.equal(new DataView(used.bytes.buffer).getUint32(4, true), 2);
  assert.deepEqual(await read(of(2), tar), want);
  assert.deepEqual(await read(now, tar), want);
  // and what is no index of this tar
  assert.equal(await read(of(3, now.length - 10)), null, "written in part");
  assert.equal(await read(of(2, 20)), null);
  assert.equal(await read(now, tar.subarray(0, 4096)), null, "the tar is too short");
});
