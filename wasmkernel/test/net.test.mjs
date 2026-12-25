// host/tcpip.mjs and host/http.mjs against a stand-in for the network code of a Linux pod.
import assert from "node:assert/strict";
import test from "node:test";
import { Network } from "../host/tcpip.mjs";

const FIN = 1, SYN = 2, RST = 4, ACK = 16;
const POD = [10, 244, 0, 5], GATEWAY = [10, 244, 0, 1];

// Pod is the other side: it takes the frames of the network, one after the other.
class Pod {
  constructor(answer, opts = {}) {
    this.frames = [];
    this.segments = [];
    this.answer = answer;
    this.net = new Network({ ip: POD.join("."), gateway: GATEWAY.join("."), deliver: (f) => this.frames.push(f), ...opts });
  }

  run() {
    for (let f; (f = this.frames.shift());) {
      const v = new DataView(f.buffer, f.byteOffset, f.length);
      assert.equal(v.getUint16(12), 0x800);
      assert.equal(v.getUint16(16), f.length - 14);
      const s = { from: [...f.subarray(26, 30)].join("."), proto: f[23] };
      if (s.proto === 6) Object.assign(s, { port: v.getUint16(34), podPort: v.getUint16(36), seq: v.getUint32(38), ack: v.getUint32(42), flags: f[47], window: v.getUint16(48), data: f.slice(34 + (f[46] >> 4) * 4) });
      else if (s.proto === 17) Object.assign(s, { port: v.getUint16(34), podPort: v.getUint16(36), data: f.slice(42) });
      this.segments.push(s);
      this.answer?.(s, this);
    }
  }

  ip(to, proto, payload) {
    const f = new Uint8Array(34 + payload.length), v = new DataView(f.buffer);
    v.setUint16(12, 0x800);
    f[14] = 0x45;
    v.setUint16(16, 20 + payload.length);
    f[23] = proto;
    f.set(POD, 26);
    f.set(to.split(".").map(Number), 30);
    f.set(payload, 34);
    this.net.receive(f);
  }

  tcp(to, podPort, port, { seq, ack = 0, flags, data = [], window = 64240, options = [] }) {
    const p = new Uint8Array(20 + options.length + data.length), v = new DataView(p.buffer);
    v.setUint16(0, podPort);
    v.setUint16(2, port);
    v.setUint32(4, seq);
    v.setUint32(8, ack);
    p[12] = (20 + options.length) << 2;
    p[13] = flags;
    v.setUint16(14, window);
    p.set(options, 20);
    p.set(data, 20 + options.length);
    this.ip(to, 6, p);
  }

  udp(to, podPort, port, data) {
    const p = new Uint8Array(8 + data.length), v = new DataView(p.buffer);
    v.setUint16(0, podPort);
    v.setUint16(2, port);
    v.setUint16(4, p.length);
    p.set(data, 8);
    this.ip(to, 17, p);
  }
}

// a pod that accepts every connection and closes it at once: the connection stays in TIME-WAIT
function timeWait() {
  const old = new Map(), open = new Set();
  const pod = new Pod((s, p) => {
    const reply = (seq, ack, flags) => p.tcp(s.from, s.podPort, s.port, { seq, ack, flags });
    const o = old.get(s.port);
    if (o) {
      if (s.flags & RST) { if (s.seq === o.ack) old.delete(s.port); return; }
      if (s.flags & FIN) o.ack = s.seq + 1;
      if (s.flags & (FIN | SYN)) reply(o.seq, o.ack, ACK);
    } else if (s.flags & SYN) {
      open.add(s.port);
      reply(5000, s.seq + 1, SYN | ACK);
    } else if (open.delete(s.port)) {
      reply(5001, s.seq, FIN | ACK);
      old.set(s.port, { seq: 5002, ack: s.seq + 1 });
    }
  });
  pod.old = old;
  pod.connect = () => {
    let connected = false;
    const c = pod.net.connect(80);
    c.on("connect", () => { connected = true; });
    c.on("shutdown", () => c.close());
    pod.run();
    return connected;
  };
  return pod;
}

test("every connection to the pod comes from another port", () => {
  const pod = timeWait();
  for (let i = 0; i < 2000; i++) assert.ok(pod.connect(), `connection ${i}`);
  const ports = pod.segments.filter((s) => s.flags & SYN).map((s) => s.port);
  assert.equal(ports.length, 2000);
  assert.equal(new Set(ports).size, 2000);
  assert.ok(ports.every((p) => p >= 49152 && p <= 65535));
  assert.equal(pod.net.connections.size, 0);
});

test("a port in TIME-WAIT is reset and used again", () => {
  const pod = timeWait();
  assert.ok(pod.connect());
  const { port } = pod.segments[0];
  assert.ok(pod.old.has(port));
  pod.segments.length = 0;
  pod.net.nextPort = port - 49152; // all ports went by
  assert.ok(pod.connect());
  assert.deepEqual(pod.segments.slice(0, 3).map((s) => [s.port, s.flags]), [[port, SYN], [port, RST], [port, SYN]]);
});

test("a pod that keeps the old connection gets two SYNs at most", () => {
  const pod = timeWait();
  pod.old.set(50000, { seq: 1, ack: 1 });
  pod.old.delete = () => false;
  pod.net.nextPort = 50000 - 49152;
  assert.ok(!pod.connect());
  assert.equal(pod.segments.filter((s) => s.flags & SYN).length, 2);
});

// a claimed connection of the pod to 10.96.0.20:7, answered; seq is the first number of the pod
function claimed(seq, window) {
  const pod = new Pod();
  let c;
  pod.net.claimTCP = (conn) => { c = conn; return true; };
  pod.tcp("10.96.0.20", 40000, 7, { seq, flags: SYN, window });
  pod.tcp("10.96.0.20", 40000, 7, { seq, flags: SYN, window }); // again: still one connection
  assert.equal(c.ip.join("."), "10.96.0.20");
  assert.equal(c.port, 7);
  const send = (o) => { pod.tcp("10.96.0.20", 40000, 7, { window, ...o }); pod.run(); };
  const last = () => pod.segments.at(-1);
  return { pod, c, send, last };
}

test("sequence numbers of the pod wrap around", () => {
  const { pod, c, send, last } = claimed(0xfffffff0, 64240);
  let got = 0;
  c.on("data", (d) => { got += d.length; });
  c.accept();
  pod.run();
  assert.deepEqual([last().flags, last().ack], [SYN | ACK, 0xfffffff1]);
  send({ seq: 0xfffffff1, ack: 1338, flags: ACK, data: new Uint8Array(100) });
  assert.equal(last().ack, 0xfffffff1 + 100 - 2 ** 32);
  send({ seq: 0xfffffff1 + 100 - 2 ** 32, ack: 1338, flags: ACK, data: new Uint8Array(50) });
  assert.equal(got, 150);
  assert.equal(last().ack, 0xfffffff1 + 150 - 2 ** 32);
});

test("data waits for the window of the pod, and the FIN for the data", () => {
  const { pod, c, send, last } = claimed(100, 3000);
  const data = Uint8Array.from({ length: 10000 }, (_, i) => i * 7);
  c.accept();
  c.write(data);
  c.close();
  c.write(data); // after close(): nothing
  const got = [];
  let ack = 1338, fin = false;
  for (let i = 0; i < 20 && !fin; i++) {
    pod.run();
    const sent = pod.segments.splice(0).filter((s) => !(s.flags & SYN));
    const bytes = sent.reduce((n, s) => n + s.data.length, 0);
    assert.ok(bytes <= 3000);
    for (const s of sent) { assert.equal(s.seq, ack); got.push(...s.data); ack += s.data.length; if (s.flags & FIN) { fin = true; ack++; } }
    send({ seq: 101, ack, flags: ACK });
  }
  assert.ok(fin);
  assert.deepEqual(Uint8Array.from(got), data);
  let shutdown = false;
  c.on("shutdown", () => { shutdown = true; });
  send({ seq: 101, ack, flags: FIN | ACK, data: [1] }); // the last data can come with the FIN
  assert.deepEqual([last().ack, last().seq, last().flags], [103, ack, ACK]);
  assert.ok(shutdown);
  assert.equal(pod.net.connections.size, 0);
});

test("segments are not larger than the MSS of the other side", () => {
  // no-op, SACK permitted, no-op, no-op, MSS 1410: a pod behind the bridge of flannel
  const options = [1, 4, 2, 1, 2, 4, 1410 >> 8, 1410 & 255];
  let c;
  const pod = new Pod((s, p) => { if (s.flags & SYN && !(s.flags & ACK)) p.tcp(s.from, s.podPort, s.port, { seq: 5000, ack: s.seq + 1, flags: SYN | ACK, options }); });
  const sizes = () => { pod.run(); return pod.segments.splice(0).map((s) => s.data.length).filter(Boolean); };
  pod.net.claimTCP = (x) => { c = x; return true; };
  pod.tcp("10.0.0.1", 40000, 6443, { seq: 7, flags: SYN, options });
  c.accept();
  c.write(new Uint8Array(3000));
  assert.deepEqual(sizes(), [1410, 1410, 180]);
  pod.net.connect(80).write(new Uint8Array(3000));
  assert.deepEqual(sizes(), [1410, 1410, 180]);
});

test("IP packets for another kernel", () => {
  const a = new Pod(), b = new Pod();
  a.net.claimIP = (packet, to) => to[3] === 9 && (b.net.inject(packet.slice()), true);
  a.udp("10.0.0.9", 1234, 8472, [1, 2, 3]);
  b.run();
  assert.deepEqual(b.segments.map((s) => [s.from, s.port, s.podPort, [...s.data]]), [[POD.join("."), 1234, 8472, [1, 2, 3]]]);
  a.udp(GATEWAY.join("."), 1234, 8, [4]); // an echo of the gateway: never for claimIP
  a.run();
  assert.deepEqual([...a.segments[0].data], [4]);
});

test("the pod closes first, while data still waits", () => {
  const { pod, c, send, last } = claimed(100, 1000);
  c.accept();
  c.write(new Uint8Array(1500));
  c.close();
  pod.run();
  send({ seq: 101, ack: 1338, flags: FIN | ACK });
  send({ seq: 102, ack: 2338, flags: ACK });
  assert.equal(last().data.length, 500);
  send({ seq: 102, ack: 2838, flags: ACK });
  assert.equal(last().flags, FIN | ACK);
  send({ seq: 102, ack: 2839, flags: ACK });
  assert.equal(pod.net.connections.size, 0);
});

test("connections that nobody takes are reset, forgotten ones ask again", () => {
  const pod = new Pod();
  pod.tcp("93.184.216.34", 40000, 443, { seq: 7, flags: SYN });
  pod.run();
  assert.deepEqual([pod.segments[0].flags, pod.segments[0].ack], [RST | ACK, 8]);
  pod.tcp("93.184.216.34", 40000, 443, { seq: 8, ack: 99, flags: ACK, data: [1] }); // of a connection that is gone
  pod.run();
  assert.deepEqual([pod.segments[1].flags, pod.segments[1].seq], [RST, 99]);
  let asked = 0;
  pod.net.claimTCP = (c) => { asked++; queueMicrotask(() => pod.net.forget(c)); return true; };
  pod.tcp("93.184.216.34", 40001, 443, { seq: 7, flags: SYN });
  pod.tcp("93.184.216.34", 40001, 443, { seq: 7, flags: SYN });
  return Promise.resolve().then(() => {
    pod.tcp("93.184.216.34", 40001, 443, { seq: 7, flags: SYN });
    assert.equal(asked, 2);
    pod.run();
    assert.equal(pod.segments.length, 2);
  });
});

test("DNS: the page answers, else names stand for the outside", async () => {
  const query = [0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 3, 99, 111, 109, 0, 0, 1, 0, 1];
  const pod = new Pod();
  pod.net.resolveDNS = (q) => (q[1] === 1 ? undefined : Promise.resolve(q));
  pod.udp("10.96.0.10", 5000, 53, query);
  await new Promise(setImmediate);
  pod.run();
  const [a] = pod.segments;
  assert.deepEqual([a.from, a.port, a.podPort], ["10.96.0.10", 53, 5000]);
  assert.deepEqual([...a.data.slice(0, 12)], [0, 1, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual([...a.data.slice(-4)], [192, 168, 87, 1]);
  query[1] = 2;
  pod.udp("10.96.0.10", 5001, 53, query);
  await new Promise(setImmediate);
  pod.run();
  assert.deepEqual([...pod.segments[1].data], query);
});

test("HTTP to port 80 becomes a fetch()", async () => {
  const pod = new Pod(), enc = new TextEncoder(), dec = new TextDecoder(), asked = [];
  pod.net.fetch = async (url, o) => {
    asked.push([url, o.method, o.headers.get("x-a"), o.body && dec.decode(o.body)]);
    if (url.includes("down")) throw new TypeError("Failed to fetch");
    return new Response("hello", { status: 201, statusText: "Created", headers: { "content-encoding": "gzip", "x-b": "2" } });
  };
  const request = async (podPort, ...parts) => {
    pod.segments.length = 0;
    pod.tcp("192.168.87.1", podPort, 80, { seq: 0, flags: SYN });
    let seq = 1;
    for (const p of parts) { const data = enc.encode(p); pod.tcp("192.168.87.1", podPort, 80, { seq, ack: 1338, flags: ACK, data }); seq += data.length; }
    for (let i = 0; i < 5; i++) await new Promise(setImmediate);
    pod.run();
    return dec.decode(Uint8Array.from(pod.segments.flatMap((s) => [...s.data])));
  };
  assert.equal(await request(1, "GET /x?y HTTP/1.1\r\nHost: example.com\r\nX-A: 1\r", "\n\r\n"), "HTTP/1.1 201 Created\r\nconnection: close\r\ncontent-type: text/plain;charset=UTF-8\r\nx-b: 2\r\n\r\nhello");
  assert.match(await request(2, "POST http://example.com:8080/p HTTP/1.1\r\nContent-Length: 6\r\n\r\nab", "cdef"), /^HTTP\/1\.1 201 /);
  assert.match(await request(3, "GET / HTTP/1.0\r\nHost: down\r\n\r\n"), /^HTTP\/1\.1 502 [^]*Failed to fetch\n$/);
  assert.match(await request(4, "GET / HTTP/1.0\r\nbad header\r\n\r\n"), /^HTTP\/1\.1 400 /);
  assert.deepEqual(asked, [["http://example.com/x?y", "GET", "1", undefined], ["http://example.com:8080/p", "POST", null, "abcdef"], ["http://down/", "GET", null, undefined]]);
});

test("a large body of a request is not copied again for every segment", async () => {
  const pod = new Pod(), size = 64 << 20;
  let body;
  pod.net.fetch = async (url, o) => { body = o.body; return new Response(""); };
  pod.tcp("192.168.87.1", 1, 80, { seq: 0, flags: SYN });
  const head = new TextEncoder().encode(`PUT / HTTP/1.1\r\nHost: x\r\nContent-Length: ${size}\r\n\r\n`);
  const t0 = performance.now(), part = new Uint8Array(65000).fill(7);
  pod.tcp("192.168.87.1", 1, 80, { seq: 1, ack: 1338, flags: ACK, data: head });
  for (let at = 0; at < size; at += part.length) {
    pod.tcp("192.168.87.1", 1, 80, { seq: 1 + head.length + at, ack: 1338, flags: ACK, data: part.subarray(0, Math.min(part.length, size - at)) });
    pod.frames.length = 0;
  }
  assert.ok(performance.now() - t0 < 3000, "64 MiB took more than 3 s"); // 11 s with a copy per segment
  assert.equal(body.length, size);
  assert.equal(body[size - 1], 7);
});

test("a writer waits while the pod does not read", async () => {
  const { pod, c, send } = claimed(100, 64000);
  c.accept();
  await c.room();
  c.write(new Uint8Array(3 << 20));
  let room = false;
  c.room().then(() => { room = true; });
  let ack = 1338;
  for (let i = 0; !room; i++) {
    assert.ok(i < 60);
    pod.run();
    for (const s of pod.segments.splice(0)) ack += s.data.length;
    assert.ok((3 << 20) - (ack - 1338) > 900000);
    send({ seq: 101, ack, flags: ACK });
    await Promise.resolve();
  }
  c.write(new Uint8Array(3 << 20));
  const gone = c.room();
  c.reset();
  await gone; // nobody waits for a connection that is gone
});

test("pause closes the window of the pod, resume opens it", () => {
  const { pod, c, send } = claimed(100, 64000);
  c.accept();
  pod.run();
  send({ seq: 101, ack: 1338, flags: ACK });
  pod.segments.length = 0;
  let got = 0;
  c.on("data", (d) => { got += d.length; });
  c.pause();
  send({ seq: 101, ack: 1338, flags: ACK, data: [1, 2, 3] });
  pod.run();
  assert.equal(got, 3); // what was on its way still comes
  assert.equal(pod.segments.splice(0).at(-1).window, 0);
  c.resume();
  pod.run();
  assert.ok(pod.segments.at(-1).window > 0);
});
