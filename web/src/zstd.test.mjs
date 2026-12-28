import assert from "node:assert/strict";
import test from "node:test";
import zlib from "node:zlib";
import { loadZstd, unpackFrame, unpackStream } from "./zstd.ts";

const { fetch } = globalThis; // before the first test loads the decoder

// some that packs well and some that does not
const data = (n) => Uint8Array.from({ length: n }, (_, i) => (i % 5000 < 3000 ? i >> 7 : Math.imul(i, 0x9e3779b1) >>> 24));
const pack = (b, level = 3) => zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });

async function unpack(zst, size) {
  const out = [];
  await unpackStream((async function* () {
    for (let i = 0; i < zst.length; i += size) yield new Uint8Array(zst.subarray(i, i + size));
  })(), (chunk) => out.push(Buffer.from(chunk))); // a copy: the memory is used again
  return Buffer.concat(out);
}

test("unpackStream: chunks and pieces of any size", async () => {
  // 128 KiB is the size of the buffers and of a block
  for (const n of [0, 1, 131071, 131072, 131073, 3 * 131072, 1234567]) {
    const b = data(n);
    for (const size of [1000, 65536, 131072, 1 << 20]) assert.ok((await unpack(pack(b), size)).equals(b), `${n} bytes in chunks of ${size}`);
  }
  const small = data(5000);
  assert.ok((await unpack(pack(small), 1)).equals(small));
});

test("unpackStream: several frames, and one to skip, as in zstd:chunked", async () => {
  const skip = Buffer.alloc(8 + 300);
  skip.writeUInt32LE(0x184d2a50, 0);
  skip.writeUInt32LE(300, 4);
  const [a, b] = [data(200000), data(7)];
  const zst = Buffer.concat([pack(a), pack(b, 19), skip, pack(a, 19), skip]);
  for (const size of [100, 65536, zst.length]) assert.ok((await unpack(zst, size)).equals(Buffer.concat([a, b, a])));
});

test("unpackStream: data that ends too early or is corrupt", async () => {
  const zst = pack(data(300000));
  await assert.rejects(unpack(zst.subarray(0, zst.length - 1), 65536), /ends too early/);
  await assert.rejects(unpack(zst.subarray(0, 0), 65536), /ends too early/);
  await assert.rejects(unpack(Buffer.from("this is not zstd at all"), 65536), /corrupt/);
  assert.ok((await unpack(zst, 65536)).equals(data(300000))); // the next one is fine
});

test("loading the decoder does not touch the fetch() of the page", async () => {
  await loadZstd();
  assert.equal(globalThis.fetch, fetch);
  const b = data(100000);
  assert.ok(Buffer.from(await unpackFrame(new Uint8Array(pack(b)))).equals(b));
});
