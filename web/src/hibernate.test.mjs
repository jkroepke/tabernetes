import assert from "node:assert/strict";
import test from "node:test";
import { pack, unpack } from "./hibernate.ts";

test("the memory of an image, packed and unpacked", async () => {
  const data = new Uint8Array(300000).map((_, i) => i >> 4);
  const blob = await pack(data, new AbortController().signal);
  assert.ok(blob.size < data.length / 2);
  assert.deepEqual(await unpack(blob), data);
});

test("an image that nobody needs anymore is not packed", async () => {
  await assert.rejects(pack(new Uint8Array(1 << 24), AbortSignal.abort()));
});
