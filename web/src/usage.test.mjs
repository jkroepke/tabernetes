import { test } from "node:test";
import assert from "node:assert/strict";
import { controlPlane, machine, measure } from "./usage.js";

const frame = (type, text) => {
  const b = new TextEncoder().encode(text), f = new Uint8Array(5 + b.length);
  f[0] = type;
  new DataView(f.buffer).setUint32(1, b.length);
  f.set(b, 5);
  return f;
};

// a VM whose init answers with chunks
const vm = (...chunks) => {
  const h = { asked: "", closed: false };
  h.connect = (port, onConnect, onData, onEnd, onClose) => {
    assert.equal(port, 60250);
    queueMicrotask(onConnect);
    return {
      write(b) { h.asked += new TextDecoder().decode(b); for (const c of chunks) onData(c); if (!chunks.length) onClose(); },
      close() { h.closed = true; },
    };
  };
  return h;
};

test("the answer of init, in any pieces", async () => {
  const all = Buffer.concat([frame(1, "cpu 1500\nmem 2048\n"), frame(1, "net 10 1 0 0 20 2 0 0\n"), frame(3, "\0\0\0\0")]);
  const h = vm(...Array.from(all, (b) => Uint8Array.of(b)));
  assert.deepEqual(await machine(h, "web"), { name: "web", cpu: 1.5, memory: 2097152, received: 10, sent: 20 });
  assert.equal(h.asked, '{"usage":true}\n');
  assert.ok(h.closed);
});

test("a machine that does not answer", async () => {
  assert.equal(await machine(vm(), "gone"), null);
  assert.equal(await machine(vm(frame(4, "invalid request")), "old"), null);
});

test("the time in Go, once for a call in a call", () => {
  const spin = (ms) => { const t = performance.now(); while (performance.now() - t < ms); };
  const go = { depth: 0, _resume() { spin(10); if (!this.depth++) this._resume(); } };
  measure(go);
  const before = controlPlane().cpu;
  go._resume();
  const ms = (controlPlane().cpu - before) * 1000;
  assert.ok(ms >= 20 && ms < 30, `${ms} ms`);
});
