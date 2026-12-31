// The parts of host/ without a kernel: what they do when something is short or late.
import assert from "node:assert/strict";
import test from "node:test";
import { aheadHost, library } from "../host/ahead.ts";
import { net } from "../host/net.ts";
import { tabfs } from "../host/tabfs.ts";

// segs writes n segments of the kernel ({u64 address, u32 length, u32 pad}) to address at
function segs(memory, at, list) {
  const v = new DataView(memory.buffer, at);
  list.forEach(([addr, len], i) => { v.setBigUint64(i * 16, BigInt(addr), true); v.setUint32(i * 16 + 8, len, true); });
  return at;
}

test("a frame that the kernel has no memory for comes again", async () => {
  const memory = new WebAssembly.Memory({ initial: 1 }), irqs = [];
  const card = net({ ip: "10.0.0.2", gateway: "10.0.0.1" });
  const io = card({ memory, raise: (irq) => irqs.push(irq) });
  card.network.deliver(Uint8Array.of(1, 2, 3));
  card.network.deliver(Uint8Array.of(4));
  assert.equal(io.net_rx_len(), 3);
  io.net_rx(0, 0);
  assert.equal(io.net_rx_len(), 0); // the kernel stops asking
  const before = irqs.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(irqs.length, before + 1);
  assert.equal(io.net_rx(segs(memory, 64, [[256, 2], [512, 1]]), 2), 3);
  const u8 = new Uint8Array(memory.buffer);
  assert.deepEqual([...u8.subarray(256, 258), u8[512]], [1, 2, 3]);
  assert.equal(io.net_rx_len(), 1);
});

test("the buffer of a large frame is used again once the kernel has read it", () => {
  const memory = new WebAssembly.Memory({ initial: 3 });
  const card = net({ ip: "10.0.0.2", gateway: "10.0.0.1" });
  const io = card({ memory, raise() {} });
  const first = card.network.frame(40000).fill(7);
  card.network.deliver(first);
  // a frame that is on its way keeps its buffer
  assert.notEqual(card.network.frame(40000).buffer, first.buffer);
  assert.equal(io.net_rx(segs(memory, 64, [[65536, 40000]]), 1), 40000);
  assert.ok(new Uint8Array(memory.buffer, 65536, 40000).every((b) => b === 7));
  const second = card.network.frame(20000);
  assert.equal(second.buffer, first.buffer);
  assert.equal(second.length, 20000);
  // a small frame has a buffer of its own, with zeroes
  const small = card.network.frame(100);
  assert.equal(small.buffer.byteLength, 100);
  assert.ok(small.every((b) => b === 0));
});

test("a layer that is shorter than its index says is an I/O error", async () => {
  const memory = new WebAssembly.Memory({ initial: 1 }), at = segs(memory, 64, [[4096, 100]]), two = segs(memory, 128, [[4096, 60], [8192, 40]]);
  const data = new Uint8Array(1000).fill(9), index = () => new Uint8Array(64);
  const layers = [
    { readInto: (o, dest) => { const p = data.subarray(o, o + dest.length); dest.set(p); return p.length; } },
    { read: async (o, n) => data.slice(o, o + n) },
    { data },
  ];
  const irqs = [];
  const io = tabfs({ mounts: [layers.map((blob) => ({ index: index(), blob }))] })({ memory, raise: (irq) => irqs.push(irq) });
  // the number that the kernel knows a blob by is in its index
  const blobs = layers.map((_, i) => { io.tabfs_index(0, i, 1024, 64); return new DataView(memory.buffer).getUint32(1024 + 32, true); });
  const status = () => { const token = io.tabfs_done(32); return [token, new DataView(memory.buffer).getInt32(32, true)]; };
  const errors = console.error;
  console.error = () => {};
  try {
    for (const [i, later] of [[0, false], [1, true], [2, false]]) {
      for (const [list, n] of [[at, 1], [two, 2]]) {
        const r = io.tabfs_read(blobs[i], 900, 0, list, n, 5), short = io.tabfs_read(blobs[i], 950, 0, list, n, 6);
        if (!later) { assert.ok(r > 0 && short < 0, `layer ${i}: ${r} ${short}`); continue; }
        assert.deepEqual([r, short], [0, 0]);
        await new Promise(setImmediate);
        const [a, b] = [status(), status()];
        assert.deepEqual([a, b[0], b[1] > 0], [[5, 0], 6, true]);
      }
    }
  } finally {
    console.error = errors;
  }
});

test("tabfs: addresses above 2 GiB, which come from the kernel as negative numbers", async () => {
  const high = 2 ** 31 + 65536, memory = { buffer: new ArrayBuffer(high + 65536) }, at = (n) => (high + n) | 0;
  const u8 = new Uint8Array(memory.buffer), v = new DataView(memory.buffer), index = () => new Uint8Array(64);
  const data = Uint8Array.from({ length: 1000 }, (_, i) => i);
  const layers = [{ data }, { read: async (o, n) => data.slice(o, o + n) }, { readInto: (o, dest) => { dest.set(data.subarray(o, o + dest.length)); return dest.length; } }];
  const exported = [];
  const io = tabfs({ mounts: [layers.map((blob) => ({ index: index(), blob }))], onExport: (id, entries) => exported.push(entries) })({ memory, raise: () => {} });
  const list = (n, address, a, b) => { v.setBigUint64(high + n, BigInt(address), true); v.setUint32(high + n + 8, a, true); v.setUint32(high + n + 12, b, true); };
  for (let i = 0; i < layers.length; i++) {
    assert.equal(io.tabfs_index(0, i, at(1024), 64), 0);
    list(64, high + 4096, 100, 0);
    u8.fill(0, high + 4096, high + 4196);
    const r = io.tabfs_read(v.getUint32(high + 1024 + 32, true), 200, 0, at(64), 1, 5);
    if (!r) {
      await new Promise(setImmediate);
      assert.deepEqual([io.tabfs_done(at(32)), v.getInt32(high + 32, true)], [5, 0]);
    }
    assert.deepEqual(u8.slice(high + 4096, high + 4196), data.slice(200, 300), `layer ${i}`);
  }
  // a page that the kernel writes back, and reads again
  u8.fill(7, high + 8192, high + 12288);
  list(64, high + 8192, 3, 0);
  io.tabfs_put(0, 1, at(64), 1);
  list(64, high + 16384, 3, 0);
  io.tabfs_get(0, 1, at(64), 1);
  assert.equal(v.getUint32(high + 64 + 12, true), 1);
  assert.ok(u8.subarray(high + 16384, high + 20480).every((b) => b === 7));
  v.setUint32(high + 2048, 0xffffffff, true);
  io.tabfs_export(0, at(2048), 64, 1);
  assert.equal(exported[0].length, 1);
});

test("a module of the thread that compiles: the machine takes a turn for it only when it is due", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const memory = new WebAssembly.Memory({ initial: 1 }), u8 = new Uint8Array(memory.buffer), jit = {}, sent = [];
  const port = { postMessage: (m) => sent.push(m) };
  const { ahead, ready, known } = aheadHost(memory, "the CPU", port, jit);
  const answer = (ms, made, ...known) => port.onmessage({ data: { made: Uint8Array.of(made), module: `module ${made}`, ms, known } });
  u8.set([1, 2, 3], 16);
  ahead(16, 3);
  u8.set([4], 16);
  ahead(16, 1);
  assert.deepEqual(sent, [{ cpu: "the CPU" }, Uint8Array.of(1, 2, 3), Uint8Array.of(4)]);

  // it counts on 0.5 ms at first
  assert.equal(ready(64), 0);
  now = 0.7;
  assert.equal(ready(64), 2);
  assert.equal(ready(64), 0); // not all the time
  answer(0.2, 7);
  assert.equal(ready(64), 1);
  assert.deepEqual([u8[64], jit.module], [7, "module 7"]);

  // the second page: the other thread began with it when it was done with the first one
  assert.equal(ready(64), 0);
  let turns = 0;
  for (; now < 100; now += 0.1) turns += ready(64) === 2;
  assert.equal(turns, 30); // the CPU has compiled the page itself by then
  assert.equal(known(0), 0);
  answer(50, 8, 0xfffffff0);
  assert.equal(ready(64), 1);
  assert.equal(jit.module, "module 8");

  // a module that is there takes only the way
  assert.deepEqual([known(0), known(0xfffffff0 | 0), known(5)], [1, 1, 0]);
  new Uint32Array(memory.buffer)[2] = 1;
  ahead(0, 16);
  now += 0.2;
  assert.equal(ready(64), 2);
  answer(0, 9);
  assert.equal(ready(64), 1);

  // the module of many pages takes long: it looks for it now and then, and pages come before it
  const u32 = new Uint32Array(memory.buffer);
  u32[2] = 4;
  ahead(0, 16);
  turns = 0;
  for (const end = now + 1000; now < end; now += 0.1) turns += ready(64) === 2;
  assert(turns > 40 && turns <= 50, `${turns} turns`);
  u32[2] = 0;
  ahead(0, 16);
  now += 10;
  assert.equal(ready(64), 2);
  answer(0.2, 10);
  assert.deepEqual([ready(64), jit.module, ready(64)], [1, "module 10", 0]);
  const made = new Uint32Array(72);
  made[39] = 3;
  port.onmessage({ data: { made: new Uint8Array(made.buffer), module: "all", ms: 9 } });
  assert.deepEqual([ready(1024), jit.module], [1, "all"]);
  now += 1000;
  turns = 0;
  for (const end = now + 1000; now < end; now += 0.1) turns += ready(64) === 2;
  assert.equal(turns, 30);
});

test("the module of many pages has their last modules, or there is none", () => {
  const question = (id, slot) => {
    const words = new Uint32Array(4 + 1024 + 32 + 32 + 1024 + 1);
    words.set([id, slot, 2, id]);
    return new Uint8Array(words.buffer);
  };
  // the pages: [slot, question, targets]
  const all = (...pages) => new Uint8Array(Uint32Array.of(0, 0, 4, pages.length, ...pages.flatMap(([slot, id, to]) => [slot, id, to.length, ...to])).buffer);
  const joined = [], ran = [];
  const { machine, forget } = library({
    compile: (sent) => ({ made: sent.slice(0, 160), module: "one", code: `code ${sent[0]}`, ms: 1 }),
    join(pages) { joined.push(pages); return { module: "all", run: (i) => ran.push(i) }; },
  }), a = machine();
  const say = ({ made, module, steps = [] }) => { const words = new Uint32Array(made.buffer); steps.forEach((step) => step()); return [words[39], words[3], module]; };
  assert.equal(a.get(question(1, 5)).code, undefined);
  a.get(question(2, 6));
  a.get(question(3, 5));
  // slot 9 is no page of it
  assert.deepEqual(say(a.get(all([5, 3, [6, 9]], [6, 2, [6, 5]]))), [3, 2, "all"]);
  assert.deepEqual([joined, ran], [[[{ code: "code 3", targets: [1] }, { code: "code 2", targets: [1, 0] }]], [0, 1]]);
  // the machine may still have the module before the last one, but none before that
  assert.deepEqual(say(a.get(all([5, 1, []], [6, 2, []]))), [3, 2, "all"]);
  a.get(question(4, 5));
  assert.deepEqual(say(a.get(all([5, 1, []], [6, 2, []]))), [3, 0, undefined]);
  assert.deepEqual(say(machine().get(all([5, 3, []]))), [3, 0, undefined]);
  forget();
  assert.deepEqual(say(a.get(all([5, 3, []]))), [3, 1, "all"]);
});

test("the thread that compiles keeps the modules for all machines", () => {
  // a call: [the instruction, the only word of the function]
  const page = (id, hash, code, ran, { ask = 0, calls = [] } = {}) => {
    const words = new Uint32Array(4 + 1024 + 32 + 32 + 1024 + 1 + 10 * calls.length);
    words.set([id, 5, ask, hash, code]);
    words[1028] = ran;
    words[2116] = calls.length;
    calls.forEach(([from, word], i) => words.set([from, 1, word], 2117 + 10 * i));
    return new Uint8Array(words.buffer);
  };
  const compiled = [];
  const compile = (sent) => {
    const words = new Uint32Array(sent.buffer, sent.byteOffset), made = new Uint32Array(40);
    made.set([words[0], words[1], 0, 1000]);
    compiled.push([words[1028], words[2116]]);
    return { made: new Uint8Array(made.buffer), module: `${words[4]}: ${words[1028]}`, ms: 1 };
  };
  const say = ({ made, module }) => { const words = new Uint32Array(made.buffer); return [words[0], ["its own", "for all", "none"][words[39]], module]; };
  const { machine } = library({ compile }), a = machine(), b = machine();

  assert.deepEqual(say(a.get(page(1, 77, 9, 1, { calls: [[3, 100]] }))), [1, "its own", "9: 1"]);
  assert.deepEqual([[...b.news()], [...b.news()], [...machine().news()]], [[77], [], [77]]);
  assert.deepEqual(say(b.get(page(8, 77, 9, 0, { ask: 1 }))), [8, "for all", "9: 1"]);
  // the same number, but other code
  assert.deepEqual(say(b.get(page(9, 77, 8, 0, { ask: 1 }))), [9, "none", undefined]);
  // more of the page ran there: the next module has the code and the calls of both
  assert.deepEqual(say(b.get(page(10, 77, 9, 2, { calls: [[3, 100], [4, 101], [5, 100]] }))), [10, "for all", "9: 3"]);
  assert.deepEqual(say(a.get(page(2, 77, 9, 3))), [2, "for all", "9: 3"]);
  assert.deepEqual(compiled, [[1, 1], [3, 3]]);
  // a call has one function, the one that it went to last
  a.get(page(3, 78, 7, 1, { calls: [[3, 100], [4, 101], [5, 102]] }));
  b.get(page(11, 78, 7, 2, { calls: [[3, 103], [6, 104]] }));
  assert.deepEqual(compiled.slice(2), [[1, 3], [3, 4]]);
  // a module for one machine alone
  assert.deepEqual(say(a.get(page(4, 77, 9, 1, { ask: 2 }))), [4, "its own", "9: 1"]);

  // room for 4 pages: what the oldest machine used last makes room, but nothing that the machine used itself
  const { machine: small, forget } = library({ compile }, 4 * 5656), old = small(), young = small();
  for (let i = 1; i < 6; i++) old.get(page(i, i, i, 1));
  assert.deepEqual([[...old.news()], [...small().news()]], [[1, 2, 3, 4], [1, 2, 3, 4]]);
  young.get(page(6, 4, 4, 1));
  young.get(page(7, 6, 6, 1));
  assert.deepEqual([[...old.news()], [...small().news()]], [[6], [1, 2, 4, 6]]);
  assert.equal(say(old.get(page(8, 3, 3, 0, { ask: 1 })))[1], "none");

  // all of them go, and the room is free again
  forget();
  assert.deepEqual([...small().news()], []);
  for (let i = 1; i < 5; i++) assert.deepEqual(say(old.get(page(i, i, i, 1))), [i, "its own", `${i}: 1`]);
  assert.deepEqual([...small().news()], [1, 2, 3, 4]);
});

test("tabfs: the tree of a volume in parts, and one that breaks off", () => {
  const memory = new WebAssembly.Memory({ initial: 1 }), trees = [], failed = [];
  const answer = [];
  const io = tabfs({ mounts: [], onExport: (id, entries) => { trees.push([id, entries.map((e) => [e.path, e.ino, e.target])]); return answer.pop(); }, onExportFailed: (...a) => failed.push(a) })({ memory, raise() {} });
  // records of the kernel at 64: [parent, inode, name, target]
  const part = (...records) => {
    const u8 = new Uint8Array(memory.buffer), v = new DataView(memory.buffer);
    let at = 64;
    for (const [parent, ino, name, target = ""] of records) {
      u8.fill(0, at, at + 64);
      v.setUint32(at, parent, true);
      v.setUint32(at + 4, ino, true);
      v.setUint32(at + 56, name.length, true);
      v.setUint32(at + 60, target.length, true);
      u8.set(new TextEncoder().encode(name + target), at + 64);
      at += 64 + ((name.length + target.length + 3) & ~3);
    }
    return [64, at - 64, records.length];
  };
  const root = [0xffffffff, 1, ""];
  assert.equal(io.tabfs_export_part(3, ...part(root, [0, 2, "dir"], [0, 3, "a"])), 0);
  assert.equal(io.tabfs_export_part(3, ...part([1, 4, "sub"])), 0);
  assert.equal(io.tabfs_export(3, ...part([3, 5, "link", "../a"])), 0);
  assert.deepEqual(trees.pop(), [3, [["", 1, undefined], ["dir", 2, undefined], ["a", 3, undefined], ["dir/sub", 4, undefined], ["dir/sub/link", 5, "../a"]]]);
  // no part of a tree that broke off is in the next one
  io.tabfs_export_part(3, ...part(root, [0, 2, "dir"]));
  io.tabfs_export_fail(3, -12);
  assert.deepEqual(failed, [[3, 12]]);
  answer.push(5);
  assert.equal(io.tabfs_export(3, ...part(root)), -5);
  assert.deepEqual(trees, [[3, [["", 1, undefined]]]]);
});
