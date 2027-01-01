import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { coldParts } from "./coldparts.ts";
import { instantiate, splitData, stopGo, zstdFrames } from "./wasm.ts";

// A module like the ones Go writes: one exported memory "mem", a function
// that reads a byte of it, a data count section and active data segments.
const leb = (n) => { const o = []; do { let b = n & 127; n >>>= 7; if (n) b |= 128; o.push(b); } while (n); return o; };
const sleb = (n) => { const o = []; for (;;) { const b = n & 127; n >>= 7; if ((n === 0 && !(b & 64)) || (n === -1 && b & 64)) { o.push(b); return o; } o.push(b | 128); } };
const sec = (id, body) => [id, ...leb(body.length), ...body];
const vec = (items) => [...leb(items.length), ...items.flat()];
const name = (s) => [...leb(s.length), ...new TextEncoder().encode(s)];
const segments = [
  { offset: 16, bytes: [1, 2, 3, 4, 5] },
  { offset: 100000, bytes: Array.from({ length: 300 }, (_, i) => i & 255) },
];
const module = Uint8Array.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...sec(1, vec([[0x60, 1, 0x7f, 1, 0x7f]])), // (i32) -> i32
  ...sec(3, vec([[0]])),
  ...sec(5, vec([[0, 2]])), // memory of 2 pages
  ...sec(7, vec([[...name("mem"), 2, 0], [...name("peek"), 0, 0]])),
  ...sec(12, leb(segments.length)),
  ...sec(10, vec([(() => { const code = [0, 0x20, 0, 0x2d, 0, 0, 0x0b]; return [...leb(code.length), ...code]; })()])),
  ...sec(11, vec(segments.map(({ offset, bytes }) => [0, 0x41, ...sleb(offset), 0x0b, ...leb(bytes.length), ...bytes]))),
  ...sec(0, name("custom")),
]);

// stream hands the bytes over in chunks of the given size
const stream = (bytes, size) => new ReadableStream({
  start(ctl) {
    for (let i = 0; i < bytes.length; i += size) ctl.enqueue(bytes.slice(i, i + size));
    ctl.close();
  },
});

test("splitData: the segments come out, the rest compiles", async () => {
  for (const size of [1, 3, 7, 64, module.length]) {
    const { code, segments: got } = splitData(stream(module, size));
    const bytes = new Uint8Array(await new Response(code).arrayBuffer());
    assert.ok(WebAssembly.validate(bytes), `chunks of ${size}`);
    const list = await got;
    assert.deepEqual(list.map((s) => s.offset), segments.map((s) => s.offset));
    for (let i = 0; i < list.length; i++) {
      assert.deepEqual([...list[i].parts.flatMap((p) => [...p])], segments[i].bytes);
    }
  }
});

test("instantiate: the memory holds the data segments", async () => {
  for (const size of [5, module.length]) {
    const go = { importObject: {} };
    const instance = await instantiate(stream(module, size), go);
    const mem = new Uint8Array(instance.exports.mem.buffer);
    for (const { offset, bytes } of segments) assert.deepEqual([...mem.subarray(offset, offset + bytes.length)], bytes);
    assert.equal(instance.exports.peek(17), 2);
    assert.equal(go.snapshot, undefined);
  }
});

test("instantiate: the memory stays empty for a hibernated control plane", async () => {
  const go = { importObject: {} };
  const { exports } = await instantiate(stream(module, 64), go, null, async () => true);
  assert.ok(new Uint8Array(exports.mem.buffer).every((b) => !b));
});

test("splitData: a truncated binary fails", async () => {
  const { code, segments: got } = splitData(stream(module.subarray(0, module.length - 20), 16));
  await assert.rejects(new Response(code).arrayBuffer());
  await assert.rejects(got);
});

// Modules like the ones of split.mjs: the first one has the table and says in
// "want" what is missing, a cold part puts a function into the table. Part 0
// has the tables of Go: "tables" is the address where they begin.
const text = (s) => new TextEncoder().encode(s);
const start = Uint8Array.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...sec(4, vec([[0x70, 0, 40]])), // a table of 40 functions
  ...sec(5, vec([[0, 1]])),
  ...sec(6, vec([[0x7f, 1, 0x41, 0, 0x0b], [0x7f, 1, 0x41, 0x7f, 0x0b], // cold = 0, want = -1
    [0x7f, 0, 0x41, 8, 0x0b]])), // tables = 8
  ...sec(7, vec([[...name("mem"), 2, 0], [...name("table"), 1, 0], [...name("cold"), 3, 0], [...name("want"), 3, 1],
    [...name("tables"), 3, 2]])),
]);
const tablesPart = Uint8Array.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...sec(2, vec([[...name("tabernetes"), ...name("mem"), 2, 0, 1]])),
  ...sec(11, vec([[0, 0x41, 8, 0x0b, ...vec([[42]])]])),
]);
// slot of the table = a function that returns n
const coldPart = (slot, n) => Uint8Array.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...sec(1, vec([[0x60, 0, 1, 0x7f]])),
  ...sec(2, vec([[...name("tabernetes"), ...name("table"), 1, 0x70, 0, 40]])),
  ...sec(3, vec([[0]])),
  ...sec(9, vec([[0, 0x41, ...sleb(slot), 0x0b, 1, 0]])),
  ...sec(10, vec([[4, 0, 0x41, ...sleb(n), 0x0b]])),
]);

test("the tables come first, then the part of each function that is missing, once", async () => {
  const taken = [], got = [];
  let calls, tries = 0;
  // Two goroutines call functions of parts 1 and 31, and wait until they are there.
  const go = {
    importObject: {},
    _resume() {
      calls = calls.filter(({ slot, part }) => {
        if (exports.cold.value >>> part & 1) { got.push(exports.table.get(slot)()); return false; }
        exports.want.value = slot << 5 | part;
        return true;
      });
      if (!calls.length) done();
    },
  };
  let done;
  const end = new Promise((resolve) => { done = resolve; });
  const parts = {
    async take(n) {
      if (!tries++) throw new Error("no network");
      taken.push(n);
      return n === 0 ? tablesPart : n === 1 ? coldPart(5, 7) : coldPart(33, 31);
    },
  };
  const { exports } = await instantiate(stream(start, 64), go, parts);
  calls = [{ slot: 5, part: 1 }, { slot: 33, part: 31 }];
  const warn = console.warn;
  console.warn = () => {};
  go._resume();
  await new Promise((resolve) => setTimeout(resolve, 10));
  console.warn = warn;
  assert.deepEqual([taken, got], [[], []]);
  await new Promise((resolve) => setTimeout(resolve, 1000)); // it tries again after a second
  go._resume();
  await end;
  assert.equal(new Uint8Array(exports.mem.buffer)[8], 42);
  assert.deepEqual(got.sort(), [31, 7]);
  assert.equal(taken[0], 0);
  assert.deepEqual(taken.sort((a, b) => a - b), [0, 1, 31]);
});

test("a memory that has the tables does not load them again", async () => {
  const taken = [];
  const go = { importObject: {}, _resume() {} };
  const { exports } = await instantiate(stream(start, 64), go, { async take(n) { taken.push(n); return tablesPart; } });
  new Uint8Array(exports.mem.buffer)[8] = 1; // the memory of a hibernated control plane
  go._resume();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(taken, []);
  assert.equal(exports.cold.value, 1);
});

// ---- the file of pack.mjs ----
const frame = (b) => zlib.zstdCompressSync(b, { pledgedSrcSize: b.length });
const file = (first, cold, build = "") => {
  const start = Buffer.concat(first.map(frame)), index = Buffer.alloc(12 + build.length);
  index.writeUInt32LE(0x184d2a50, 0);
  index.writeUInt32LE(4 + build.length, 4);
  index.writeUInt32LE(index.length + start.length, 8);
  index.write(build, 12);
  return Buffer.concat([index, start, ...cold.map(frame)]);
};
const zst = file([text("one"), text("two")], [text("part 0"), text("part 1"), text("part 2")]);

test("zstdFrames: the frames, and where the first binary ends", async () => {
  for (const size of [1, 7, zst.length]) {
    const got = [], at = [];
    for await (const { frame, last } of zstdFrames(stream(zst, size), 0, (n) => at.push(n))) got.push(`${zlib.zstdDecompressSync(frame)}${last ? "." : ""}`);
    assert.deepEqual(got, ["one", "two.", "part 0", "part 1", "part 2"]);
    assert.deepEqual(at, [12 + frame(text("one")).length + frame(text("two")).length]);
  }
  await assert.rejects(async () => { for await (const f of zstdFrames(stream(zst.subarray(0, zst.length - 1), 64))) void f; }, /truncated/);
});

test("zstdFrames: the build of the binary comes before its first frame", async () => {
  for (const build of ["", "3baf1ba87219e1c0"]) {
    let got = null;
    for await (const { last } of zstdFrames(stream(file([text("one")], [], build), 5), 0, (_, id) => { got = id; })) assert.ok(last && got === build);
  }
});

test("coldParts: from the tab, and from the file when the tab is gone", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(zst));
  const parts = coldParts("http://localhost/x.zst", async (b) => zlib.zstdDecompressSync(b));
  const read = async (n) => `${await parts.take(n)}`;
  const first = read(0); // before it is there
  setTimeout(() => parts.add(0, new Uint8Array(frame(text("from the tab")))), 5);
  assert.equal(await first, "from the tab");
  const second = read(1);
  setTimeout(() => parts.end(), 5);
  assert.equal(await second, "part 1");
  assert.equal(await read(2), "part 2");
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(read(3), /does not have it/);
  assert.equal(await read(0), "part 0"); // again, after an error
});

test("stopGo: timers and events do nothing anymore", async () => {
  let runs = 0;
  const go = { _scheduledTimeouts: new Map(), _values: [1], _resume() { runs++; } };
  go._scheduledTimeouts.set(1, setTimeout(() => { go._resume(); runs++; }, 1));
  const event = () => go._resume(); // like a function of js.FuncOf
  event();
  stopGo(go);
  event();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(runs, 1);
  assert.deepEqual([go.exited, go._scheduledTimeouts.size, go._values], [true, 0, []]);
});
