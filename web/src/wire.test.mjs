// node --test web/src/wire.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, encode, wire } from "./wire.ts";

// two ends of a data channel, which keeps the order and copies what it sends
function channel() {
  const ends = [0, 1].map(() => ({ readyState: "open", bufferedAmount: 0, sent: 0, biggest: 0 }));
  ends.forEach((dc, i) => {
    dc.send = (b) => {
      dc.sent += b.byteLength;
      dc.biggest = Math.max(dc.biggest, b.byteLength);
      dc.bufferedAmount += b.byteLength;
      const copy = b.slice().buffer;
      setImmediate(() => {
        dc.bufferedAmount -= copy.byteLength;
        ends[1 - i].onmessage({ data: copy });
        dc.onbufferedamountlow?.();
      });
    };
  });
  return ends;
}
const message = (port) => new Promise((resolve) => { port.onmessage = ({ data }) => { port.onmessage = null; resolve(data); }; });
const ends = (t, filter) => {
  const [a, b] = channel(), got = [];
  let wake = () => {};
  const left = wire(a, { first: true, onMessage() {} }), right = wire(b, { onMessage(m) { got.push(m); wake(); }, filter });
  const opened = [];
  t.after(() => { left.close(); right.close(); opened.forEach((p) => p.close()); });
  const pair = () => { const c = new MessageChannel(); opened.push(c.port1, c.port2); return c; };
  return { a, b, left, pair, async next() { while (!got.length) await new Promise((r) => { wake = r; }); const m = got.shift(); Object.values(m).forEach((v) => v instanceof MessagePort && opened.push(v)); return m; } };
};

test("a message with everything that the workers send", () => {
  const value = {
    a: [1, null, undefined, "ü", true], b: undefined, n: [NaN, Infinity], $: "x", nested: { $: ["port", 1] },
    bytes: new Uint8Array([1, 2, 3, 4]).subarray(1, 3), buffer: new Uint8Array([5]).buffer, empty: new Uint8Array(0), f: new Float64Array([0.5]),
  };
  const { json, parts } = encode(value);
  const back = decode(json, new Uint8Array(Buffer.concat(parts)));
  assert.deepEqual(back, { ...value, bytes: new Uint8Array([2, 3]) });
  assert.throws(() => encode({ m: new Map() }), /Map/);
  assert.throws(() => decode(JSON.stringify({ $: ["Uint8Array", 9] }), new Uint8Array(2)), RangeError);
  assert.throws(() => decode(JSON.stringify({ $: ["Function", 0] }), new Uint8Array(2)), TypeError);
});

test("ports, in messages of ports too, and their end", async (t) => {
  const { a, left, pair, next } = ends(t);
  const p = pair(), d = pair(), link = pair();
  left.send({ t: "spawn", p: p.port2, d: d.port2 });
  const far = await next();
  // a message larger than a frame, and what it transfers
  const big = new Uint8Array(300000).map((_, i) => i);
  let got = message(far.p);
  p.port1.postMessage({ m: { type: "start", big }, x: [big.buffer] }, [big.buffer]);
  let m = await got;
  assert.equal(m.m.big.length, 300000);
  assert.equal(m.m.big[299999], 299999 % 256);
  assert.equal(m.x[0], m.m.big.buffer);
  assert.ok(a.biggest <= 64 << 10);
  // and back
  got = message(d.port1);
  far.d.postMessage({ m: { type: "started" } });
  assert.deepEqual(await got, { m: { type: "started" } });
  // the way to another pod
  got = message(far.d);
  d.port1.postMessage({ m: { type: "link", port: link.port2 } }, [link.port2]);
  m = await got;
  got = message(link.port1);
  m.m.port.postMessage({ f: [new ArrayBuffer(70000)], n: [3], s: [new ArrayBuffer(70000)] });
  const frames = await got;
  assert.equal(frames.f[0].byteLength, 3);
  assert.deepEqual(frames.s, []);
  // the end of the worker takes its ports along, the one to the other pod too
  got = message(far.p);
  p.port1.postMessage({ end: true });
  assert.deepEqual(await got, { end: true });
  const before = a.sent;
  d.port1.postMessage({ m: 1 });
  link.port1.postMessage({ m: 1 });
  await new Promise((r) => { setTimeout(r, 20); });
  assert.equal(a.sent, before);
});

test("packets get lost when the other side is slower, the rest does not", async (t) => {
  const { a, left, pair, next } = ends(t), wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const link = pair(), exec = pair();
  left.send({ link: link.port2, exec: exec.port2 });
  const far = await next();
  let packets = 0, bytes = 0, rest = 0;
  far.link.onmessage = ({ data }) => { packets++; bytes += data.n[0]; };
  far.exec.onmessage = () => { rest++; };
  // what arrives of count packets, while the connection takes nothing and other data waits as well
  const flood = async (size, count, others = 1) => {
    packets = bytes = rest = 0;
    a.bufferedAmount = 1 << 30;
    for (let i = 0; i < others; i++) exec.port1.postMessage({ m: new Uint8Array(1 << 20) });
    await wait(20);
    for (let i = 0; i < count; i++) link.port1.postMessage({ f: [new ArrayBuffer(size)], n: [size], s: [] });
    await wait(50);
    a.bufferedAmount = 0;
    for (let i = 0; i < 100 && (rest < others || !i); i++) { a.onbufferedamountlow(); await wait(5); }
    await wait(20);
    assert.equal(rest, others);
  };
  await flood(65000, 100);
  assert.ok(bytes > 2 << 20 && bytes < 2.2 * (1 << 20), `${bytes} bytes`);
  await flood(100, 1000);
  assert.equal(packets, 257);
  // the queue is empty again, and a download beside the packets does not push them out
  await flood(1400, 100, 8);
  assert.equal(packets, 100);
});

test("the filter sees what goes to a port", async (t) => {
  const { left, pair, next } = ends(t, (m) => ({ ...m, seen: true }));
  const p = pair();
  left.send({ p: p.port2 });
  const far = await next();
  const got = message(far.p);
  p.port1.postMessage({ a: 1 });
  assert.deepEqual(await got, { a: 1, seen: true });
});
