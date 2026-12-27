// The parts of host/ without a kernel: what they do when something is short or late.
import assert from "node:assert/strict";
import test from "node:test";
import { aheadHost } from "../host/ahead.mjs";
import { net } from "../host/net.mjs";
import { tabfs } from "../host/tabfs.mjs";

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

test("a module of the thread that compiles: the machine takes a turn for it only when it is due", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const memory = new WebAssembly.Memory({ initial: 1 }), u8 = new Uint8Array(memory.buffer), jit = {}, sent = [];
  const port = { postMessage: (m) => sent.push(m) };
  const { ahead, ready } = aheadHost(memory, "the CPU", port, jit);
  const answer = (ms, made) => port.onmessage({ data: { made: Uint8Array.of(made), module: `module ${made}`, ms } });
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
  answer(50, 8);
  assert.equal(ready(64), 1);
  assert.equal(jit.module, "module 8");
});
