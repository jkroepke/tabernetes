// node --test web/src/wire.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, encode, refuseResume, resumes, wire } from "./wire.ts";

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
        ends[1 - i].onmessage?.({ data: copy });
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

// ---- another channel ----

// sever ends a channel: what is on the way is lost, and nothing comes any more
const sever = (...dcs) => { for (const dc of dcs) { dc.readyState = "closed"; dc.onmessage = () => {}; } };
// resumed connects two wires with another channel, as guest.ts does. It resolves to what resume says
const resumed = (left, right, [a, b] = channel()) => {
  b.onmessage = ({ data }) => { if (!right.accept(b, resumes(data))) refuseResume(b); };
  return left.resume(a);
};
const tick = (ms = 0) => new Promise((r) => { setTimeout(r, ms); });

test("another channel goes on, and nothing gets lost or comes twice", async (t) => {
  let [a, b] = channel();
  const got = { left: [], right: [] }, wires = {};
  wires.left = wire(a, { first: true, onMessage: (m) => got.left.push(m) });
  wires.right = wire(b, { onMessage: (m) => got.right.push(m) });
  t.after(() => { wires.left.close(); wires.right.close(); });
  const { port1, port2 } = new MessageChannel(), sums = [];
  t.after(() => port1.close());
  wires.left.send({ port: port2 });
  await tick(5);
  got.right[0].port.onmessage = ({ data }) => sums.push(data);
  t.after(() => got.right[0].port.close());
  let n = 0;
  for (let round = 0; round < 20; round++) {
    // large ones are cut in the middle, in several frames
    for (let i = 0; i < 10; i++) {
      const big = new Uint8Array(round % 3 ? 10 : 300000).fill(n);
      wires.left.send({ n, big });
      wires.right.send({ n, big });
      port1.postMessage(n++);
    }
    for (let i = 0; i < round; i++) await new Promise((r) => { setImmediate(r); });
    sever(a, b);
    if (round % 2) wires.left.lost();
    wires.left.send({ n, big: new Uint8Array(1) }); // nobody has noticed, or it waits
    wires.right.send({ n: n++, big: new Uint8Array(1) });
    [a, b] = channel();
    if (round % 5 === 4) { // the answer to the first try gets lost
      const [c, d] = channel();
      d.onmessage = ({ data }) => { d.send = () => {}; wires.right.accept(d, resumes(data)); };
      void wires.left.resume(c);
      await tick(5);
      sever(c, d);
    }
    assert.equal(await resumed(wires.left, wires.right, [a, b]), true);
  }
  await tick(100);
  assert.deepEqual(got.left.map((m) => m.n), [...Array(n).keys()]);
  assert.deepEqual(got.right.slice(1).map((m) => m.n), [...Array(n).keys()]);
  for (const m of got.left) assert.ok(m.big.every((x) => x === m.big[0]));
  assert.equal(sums.length, 200);
  assert.deepEqual(sums, [...sums].sort((x, y) => x - y));
});

test("a side that has begun again does not go on", async (t) => {
  const [a, b] = channel(), left = wire(a, { first: true, onMessage() {} }), right = wire(b, { onMessage() {} });
  t.after(() => { left.close(); right.close(); });
  for (let i = 0; i < 3; i++) left.send(i);
  let settled = 0;
  void left.settled().then(() => settled++);
  await tick(5);
  assert.equal(settled, 0);
  await tick(300); // the confirmation
  assert.equal(settled, 1);
  const fresh = wire(channel()[1], { onMessage() {} });
  t.after(() => fresh.close());
  assert.equal(await resumed(left, fresh), false, "it has nothing of what the other one had");
  for (const n of [NaN, 1.5, -1, 99]) assert.equal(right.accept(channel()[0], n), false);
  right.close();
  assert.equal(await resumed(left, right), false);
});

test("reached and overflow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const [a, b] = channel(), seen = [];
  const left = wire(a, { first: true, onMessage() {}, reached: (there) => seen.push(there), overflow: () => seen.push("overflow") }), right = wire(b, { onMessage() {} });
  t.after(() => { left.close(); right.close(); });
  const turn = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => { setImmediate(r); }); };
  left.send(1);
  await turn();
  t.mock.timers.tick(250); // the confirmation of the second one waits for more
  await turn();
  t.mock.timers.tick(10000);
  assert.deepEqual(seen, []);
  sever(a, b);
  a.readyState = "open"; // it has not noticed
  left.send(2);
  t.mock.timers.tick(2900);
  assert.deepEqual(seen, []);
  t.mock.timers.tick(200);
  assert.deepEqual(seen, [false]);
  left.send(3); // waits for the next one
  const [c, d] = channel();
  assert.equal(await resumed(left, right, [c, d]), true);
  await turn();
  assert.deepEqual(seen, [false, true]);
  t.mock.timers.tick(250);
  await turn();
  // a slow connection: much comes, and the confirmation stands behind it
  d.send = (send => (f) => { if (f[0] !== 2) send.call(d, f); })(d.send);
  left.send(4);
  for (let i = 0; i < 5; i++) {
    right.send(i);
    await turn();
    t.mock.timers.tick(1000);
  }
  assert.deepEqual(seen, [false, true]);
  t.mock.timers.tick(2100);
  assert.deepEqual(seen, [false, true, false]);
  seen.length = 2;
  left.lost();
  left.send(new Uint8Array(40 << 20));
  left.send(new Uint8Array(40 << 20));
  assert.deepEqual(seen, [false, true, "overflow"]);
});
