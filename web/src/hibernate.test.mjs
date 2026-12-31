import assert from "node:assert/strict";
import test from "node:test";
import { pack, unpack } from "./hibernate.ts";

test("the memory of an image, packed and unpacked", async () => {
  const data = new Uint8Array((24 << 20) + 65536).map((_, i) => i >> 16);
  const blobs = await pack(data, new AbortController().signal);
  assert.equal(blobs.length, 2);
  assert.ok(blobs[0].size < data.length / 2);
  assert.ok(Buffer.concat(await Promise.all(blobs.map(unpack))).equals(data));
});

test("an image that nobody needs anymore is not packed", async () => {
  await assert.rejects(pack(new Uint8Array(1 << 24), AbortSignal.abort()));
});
