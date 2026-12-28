// host/tcpip.mjs and host/http.mjs against a stand-in for the network code of a Linux pod.
import assert from "node:assert/strict";
import test from "node:test";
import { HOST, ICMP, UDP } from "../host/flows.mjs";
import { net } from "../host/net.mjs";
import { Network } from "../host/tcpip.mjs";

const FIN = 1, SYN = 2, RST = 4, ACK = 16;
const POD = [10, 244, 0, 5], GATEWAY = [10, 244, 0, 1];

// Pod is the other side: it takes the frames of the network, one after the other.
class Pod {
  constructor(answer, opts = {}) {
    this.frames = [];
    this.segments = [];
    this.answer = answer;
    this.address = opts.ip ?? POD.join(".");
    this.net = new Network({ ip: this.address, gateway: GATEWAY.join("."), deliver: (f) => this.frames.push(f), ...opts });
  }

  run() {
    for (let f; (f = this.frames.shift());) {
      const v = new DataView(f.buffer, f.byteOffset, f.length);
      assert.equal(v.getUint16(12), 0x800);
      assert.equal(v.getUint16(16), f.length - 14);
      const s = { from: [...f.subarray(26, 30)].join("."), to: [...f.subarray(30, 34)].join("."), proto: f[23] };
      if (s.proto === 6) Object.assign(s, { port: v.getUint16(34), podPort: v.getUint16(36), seq: v.getUint32(38), ack: v.getUint32(42), flags: f[47], window: v.getUint16(48), data: f.slice(34 + (f[46] >> 4) * 4) });
      else if (s.proto === 17) Object.assign(s, { port: v.getUint16(34), podPort: v.getUint16(36), data: f.slice(42) });
      else if (s.proto === 1) Object.assign(s, { type: f[34], code: f[35], data: f.slice(38) });
      this.segments.push(s);
      this.answer?.(s, this);
    }
  }

  ip(to, proto, payload, { id = 0, fragment = 0 } = {}) {
    const f = new Uint8Array(34 + payload.length), v = new DataView(f.buffer);
    v.setUint16(18, id);
    v.setUint16(20, fragment);
    v.setUint16(12, 0x800);
    f[14] = 0x45;
    v.setUint16(16, 20 + payload.length);
    f[23] = proto;
    f.set(this.address.split(".").map(Number), 26);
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

test("a connection to 127.0.0.1 of the pod", () => {
  const frames = [], net = new Network({ ip: "10.244.0.2", gateway: "10.244.0.1", deliver: (f) => frames.push(f.slice()) });
  net.connect(80);
  net.connect(80, undefined, "127.0.0.1");
  assert.deepEqual(frames.map((f) => [f.subarray(26, 30).join("."), f.subarray(30, 34).join(".")]), [["10.244.0.1", "10.244.0.2"], ["10.244.0.1", "127.0.0.1"]]);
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

// lets the time of the test pass; tick() alone runs a timer that a timer sets too late
const pass = (t, ms, step = 1) => { for (let i = 0; i < ms; i += step) t.mock.timers.tick(step); };

test("what the pod does not acknowledge goes out again, later each time", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { pod, c, send } = claimed(100, 3000);
  const sent = () => { pod.run(); return pod.segments.splice(0).map((s) => [s.seq, s.flags & ~8, s.data.length]); };
  const after = (ms) => { pass(t, ms); return sent(); };
  c.accept();
  sent();
  c.write(new Uint8Array(10));
  c.write(new Uint8Array(20)); // the pod loses this one
  assert.deepEqual(sent(), [[1338, ACK, 10], [1348, ACK, 20]]);
  send({ seq: 101, ack: 1348, flags: ACK });
  assert.deepEqual(after(499), []);
  assert.deepEqual(after(501), [[1348, ACK, 20]]);
  assert.deepEqual(after(999), []);
  assert.deepEqual(after(1), [[1348, ACK, 20]]);
  c.write(new Uint8Array(3000)); // up to the window
  assert.deepEqual(sent(), [[1368, ACK, 2980]]);
  assert.deepEqual(after(2000), [[1348, ACK, 3000]]);
  send({ seq: 101, ack: 4348, flags: ACK, window: 0 });
  assert.deepEqual(after(499), []);
  assert.deepEqual(after(1), [[4347, ACK, 0]]); // has the window opened?
  send({ seq: 101, ack: 4348, flags: ACK, window: 0 });
  assert.deepEqual(after(1000), [[4347, ACK, 0]]);
  send({ seq: 101, ack: 4348, flags: ACK });
  assert.deepEqual(sent(), [[4348, ACK, 20]]);
  c.close();
  send({ seq: 101, ack: 4368, flags: ACK });
  assert.deepEqual(sent(), [[4368, FIN | ACK, 0]]);
  assert.deepEqual(after(1000), [[4368, FIN | ACK, 0]]);
  send({ seq: 101, ack: 4369, flags: ACK });
  assert.deepEqual(after(5000), []); // nothing is open
  send({ seq: 101, ack: 4369, flags: FIN | ACK });
  assert.equal(pod.net.connections.size, 0);
});

test("a pod that never answers: the connection ends after two minutes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pod = new Pod(), c = pod.net.connect(80);
  let closed = 0;
  c.on("close", () => { closed++; });
  pass(t, 123000, 500);
  pod.run();
  assert.deepEqual(pod.segments.map((s) => s.flags), Array(8).fill(SYN));
  assert.equal(closed, 0);
  pass(t, 1000, 500);
  pod.run();
  assert.deepEqual([closed, pod.net.connections.size, pod.segments.at(-1).flags & RST], [1, 0, RST]);
});

test("a SYN again: the same one gets the same answer, a new one is a new connection", () => {
  const pod = new Pod(), claimed = [];
  let closed = 0;
  pod.net.claimTCP = (c) => { claimed.push(c); c.on("close", () => { closed++; }); return true; };
  const syn = (seq) => { pod.tcp("10.96.0.21", 40000, 9000, { seq, flags: SYN }); pod.run(); return pod.segments.splice(0).map((s) => [s.flags, s.seq, s.ack]); };
  assert.deepEqual(syn(100), []);
  assert.deepEqual(syn(100), []); // nobody has accepted it yet
  claimed[0].accept();
  pod.run();
  assert.deepEqual(pod.segments.splice(0).map((s) => [s.flags, s.seq, s.ack]), [[SYN | ACK, 1337, 101]]);
  assert.deepEqual(syn(100), [[SYN | ACK, 1337, 101]]);
  assert.deepEqual([claimed.length, closed], [1, 0]);
  assert.deepEqual(syn(7000), []);
  assert.deepEqual([claimed.length, closed, claimed[0].state, pod.net.connections.size], [2, 1, "closed", 1]);
});

test("a pod that sends its SYN | ACK again gets an answer again", () => {
  const pod = new Pod(), c = pod.net.connect(80);
  const syn = () => { pod.tcp(GATEWAY.join("."), 80, c.port, { seq: 5000, ack: 1338, flags: SYN | ACK }); pod.run(); };
  let connected = 0;
  c.on("connect", () => { connected++; });
  syn();
  syn();
  assert.deepEqual(pod.segments.map((s) => [s.flags, s.ack]), [[SYN, 0], [ACK, 5001], [ACK, 5001]]);
  assert.equal(connected, 1);
  c.reset();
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

test("pods behind a node: an answer goes to the address that asked", async () => {
  const node = new Pod(), taken = [];
  node.net.claimTCP = (c) => { if (c.port !== 443) return false; taken.push(c); return true; };
  const from = (ip, send) => { node.address = ip; send(); node.address = POD.join("."); };
  const pods = ["10.244.1.2", "10.244.1.3"];
  // the same ports, so only the address tells the connections apart
  for (const ip of [node.address, ...pods]) from(ip, () => node.tcp("10.96.0.1", 40000, 443, { seq: 7, flags: SYN }));
  for (const c of taken) c.accept();
  node.run();
  assert.deepEqual(node.segments.map((s) => [s.to, s.flags]), [node.address, ...pods].map((ip) => [ip, SYN | ACK]));
  const data = [];
  taken.forEach((c, i) => c.on("data", (d) => data.push([i, ...d])));
  from(pods[1], () => node.tcp("10.96.0.1", 40000, 443, { seq: 8, ack: node.segments[2].seq + 1, flags: ACK, data: [1, 2] }));
  taken[1].write(Uint8Array.of(3));
  assert.deepEqual(data, [[2, 1, 2]]);
  node.segments = [];
  // what nobody takes, UDP and pings
  from(pods[0], () => {
    node.tcp("10.0.0.1", 40001, 81, { seq: 7, flags: SYN });
    node.udp("10.0.0.1", 5000, 53, [0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 3, 99, 111, 109, 0, 0, 1, 0, 1]);
    node.udp("10.0.0.1", 5000, 54, [1]);
    node.ip("10.0.0.1", 1, [8, 0, 0, 0, 0, 1, 0, 1]);
  });
  await new Promise(setImmediate);
  node.run();
  assert.deepEqual(node.segments.map((s) => [s.to, s.proto]), [[pods[1], 6], [pods[0], 6], [pods[0], 6], [pods[0], 1], [pods[0], 1], [pods[0], 17]]);
  // a node opens connections to its pods as before
  const c = node.net.connect(80, undefined, pods[0]);
  node.run();
  from(pods[0], () => node.tcp(GATEWAY.join("."), 80, c.port, { seq: 9, ack: node.segments.at(-1).seq + 1, flags: SYN | ACK }));
  assert.equal(c.state, "established");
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
  pod.net.claimTCP = (c) => { asked++; queueMicrotask(() => c.drop()); return true; };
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

test("a download ends when the pod closes the connection", async () => {
  for (const knows of [true, false]) { // a fetch() that knows the signal, or one that does not
    const pod = new Pod();
    let read = 0, signal, ended = null;
    pod.net.fetch = async (url, o) => {
      ({ signal } = o);
      return new Response(new ReadableStream({
        start(body) { if (knows) signal.addEventListener("abort", () => { ended = "aborted"; body.error(signal.reason); }); },
        pull(body) { read += 65536; body.enqueue(new Uint8Array(65536)); },
        cancel() { ended = "canceled"; },
      }, { highWaterMark: 0 }));
    };
    const send = (o) => pod.tcp("192.168.87.1", 1, 80, o), turn = async () => { for (let i = 0; i < 100; i++) await new Promise(setImmediate); };
    send({ seq: 0, flags: SYN });
    send({ seq: 1, ack: 1338, flags: ACK, data: new TextEncoder().encode("GET / HTTP/1.1\r\nHost: x\r\n\r\n") });
    await turn();
    const before = read;
    assert.ok(before > 65536 && before < 8 << 20, `${before} bytes wait for the pod`);
    send({ seq: 100, flags: RST });
    await turn();
    assert.equal(ended, knows ? "aborted" : "canceled");
    assert.ok(read <= before + 65536, `${read - before} bytes more`);
  }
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

test("our own sequence numbers wrap around", () => {
  const { pod, c, send } = claimed(100, 64240);
  c.accept();
  c.seq = 0xffffff00; // after almost 4 GiB
  const data = Uint8Array.from({ length: 200000 }, (_, i) => i * 7 >> 3);
  c.write(data);
  const got = [];
  pod.run();
  pod.segments.shift(); // SYN
  for (let i = 0; got.length < data.length; i++) {
    assert.ok(i < 10, `stuck after ${got.length} bytes`);
    for (const s of pod.segments.splice(0)) {
      assert.equal(s.seq, (0xffffff00 + got.length) % 2 ** 32);
      got.push(...s.data);
    }
    send({ seq: 101, ack: (0xffffff00 + got.length) % 2 ** 32, flags: ACK });
  }
  assert.deepEqual(Uint8Array.from(got), data);
  assert.equal(c.out.length, 0);
});

// ---- pod to pod (flows.mjs) ----

const A = "10.244.0.5", B = "10.244.0.6", SERVICE = "10.96.0.20";

// two pods; every new flow lands in asked, for the test to decide
function two() {
  const a = new Pod(null, { ip: A }), b = new Pod(null, { ip: B });
  const asked = [];
  for (const p of [a, b]) p.net.claimFlow = (f) => { asked.push(f); return true; };
  const toA = (f) => a.net.flows.receive(f, toB), toB = (f) => b.net.flows.receive(f, toA);
  const seen = (p) => { p.run(); return p.segments.splice(0); };
  return { a, b, asked, toA, toB, seen };
}

test("UDP through a Service: the client sees the Service, the server the client", () => {
  const { a, b, asked, toB, seen } = two();
  a.udp(SERVICE, 4000, 53, [1]);
  a.udp(SERVICE, 4000, 53, [2]); // waits for the same decision
  assert.deepEqual(asked.map((f) => [f.proto, f.ip, f.port, f.via]), [[UDP, SERVICE, 53, ""]]);
  asked[0].forward(B, 7000, toB);
  a.udp(SERVICE, 4000, 53, [3]);
  assert.deepEqual(seen(b).map((s) => [s.from, s.port, s.podPort, s.data[0]]), [[A, 4000, 7000, 1], [A, 4000, 7000, 2], [A, 4000, 7000, 3]]);
  b.udp(A, 7000, 4000, [4]);
  assert.deepEqual(seen(a).map((s) => [s.from, s.port, s.podPort, s.data[0]]), [[SERVICE, 53, 4000, 4]]);
  // the same port of the client straight to the pod: the server must tell the two flows apart
  a.udp(B, 4000, 7000, [5]);
  asked[1].forward(B, 7000, toB);
  const [s] = seen(b);
  assert.deepEqual([s.from, s.port, s.data[0]], [A, 4001, 5]);
  b.udp(A, 7000, 4001, [6]);
  assert.deepEqual(seen(a).map((x) => [x.from, x.port, x.podPort, x.data[0]]), [[B, 7000, 4000, 6]]);
  assert.equal(asked.length, 2);
  // the server starts a conversation of its own
  b.udp(A, 9000, 4000, [7]);
  assert.deepEqual([asked[2].ip, asked[2].port], [A, 4000]);
});

test("a pod reaches itself through its Service, from the gateway", () => {
  const { a, asked, seen } = two();
  a.udp(SERVICE, 4000, 53, [1]);
  asked[0].forward(A, 7000, null);
  assert.deepEqual(seen(a).map((s) => [s.from, s.port, s.podPort]), [[GATEWAY.join("."), 4000, 7000]]);
  a.udp(GATEWAY.join("."), 7000, 4000, [2]);
  assert.deepEqual(seen(a).map((s) => [s.from, s.port, s.podPort, s.data[0]]), [[SERVICE, 53, 4000, 2]]);
  assert.equal(asked.length, 1);
});

test("a closed port, no endpoint, no host, a policy", () => {
  const { a, b, asked, toB, seen } = two();
  const unreachable = (s) => { const v = new DataView(s.data.buffer, 4); return [s.type, s.code, [...s.data.slice(20, 24)].join("."), v.getUint16(20), v.getUint16(22)]; };
  // the kernel of the other pod says that the port is closed: that is about the Service here
  a.udp(SERVICE, 4000, 53, [1]);
  asked[0].forward(B, 7000, toB);
  b.run();
  const about = new Uint8Array(8 + 28), v = new DataView(about.buffer);
  about.set([3, 3], 0);
  about.set([0x45, 0, 0, 29, 0, 0, 0, 0, 64, UDP, 0, 0, ...A.split(".").map(Number), ...B.split(".").map(Number)], 8);
  v.setUint16(28, 4000);
  v.setUint16(30, 7000);
  b.ip(A, ICMP, about);
  let [s] = seen(a);
  assert.equal(s.from, SERVICE);
  assert.deepEqual(unreachable(s), [3, 3, SERVICE, 4000, 53]);
  // a Service without endpoints, and a host that is not there
  for (const [code, want] of [[undefined, 3], [HOST, 1]]) {
    a.udp(SERVICE, 4001, 53, [1]);
    asked.at(-1).reset(code);
    [s] = seen(a);
    assert.equal(s.from, GATEWAY.join("."));
    assert.deepEqual(unreachable(s), [3, want, SERVICE, 4001, 53]);
  }
  // dropped: nothing comes back, and the next packet asks again
  a.udp(SERVICE, 4002, 53, [1]);
  asked.at(-1).drop();
  assert.equal(seen(a).length, 0);
  const n = asked.length;
  a.udp(SERVICE, 4002, 53, [1]);
  assert.equal(asked.length, n + 1);
});

test("ping: another pod, and a host that the gateway answers for", () => {
  const { a, b, asked, toB, seen } = two();
  a.ip(B, ICMP, [8, 0, 0, 0, 0, 77, 0, 1, 42]);
  assert.deepEqual([asked[0].proto, asked[0].ip], [ICMP, B]);
  asked[0].forward(B, 0, toB);
  assert.deepEqual(seen(b).map((s) => [s.from, s.type]), [[A, 8]]);
  b.ip(A, ICMP, [0, 0, 0, 0, 0, 77, 0, 1, 42]);
  assert.deepEqual(seen(a).map((s) => [s.from, s.type, s.data[4]]), [[B, 0, 42]]);
  a.ip("10.244.3.9", ICMP, [8, 0, 0, 0, 0, 78, 0, 1, 43]);
  asked[1].accept();
  assert.deepEqual(seen(a).map((s) => [s.from, s.type, s.data[4]]), [["10.244.3.9", 0, 43]]);
});

test("a datagram over the MTU comes in fragments and goes on whole", () => {
  const { a, b, asked, toB, seen } = two();
  const data = Uint8Array.from({ length: 65507 }, (_, i) => i * 7 >> 3), p = new Uint8Array(65515), v = new DataView(p.buffer);
  v.setUint16(0, 4000);
  v.setUint16(2, 7000);
  v.setUint16(4, p.length);
  p.set(data, 8);
  const send = (id, skip) => {
    for (let at = 0; at < p.length; at += 1480) if (at !== skip) a.ip(B, UDP, p.subarray(at, at + 1480), { id, fragment: at / 8 | (at + 1480 < p.length ? 0x2000 : 0) });
  };
  send(1);
  asked[0].forward(B, 7000, toB);
  send(2, 1480); // a hole
  send(3);
  const got = seen(b);
  assert.equal(got.length, 2);
  assert.deepEqual(got[1].data, data);
  assert.equal(a.net.fragments.size, 0);
});

test("a UDP flow ends after 30 s, one with answers after 120 s", (t) => {
  const { a, b, asked, toB, seen } = two();
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const ask = (n) => { a.udp(SERVICE, 4000, 53, [1]); assert.equal(asked.length, n); if (asked[n - 1].pending) asked[n - 1].forward(B, 7000, toB); seen(b); };
  ask(1);
  now += 29000;
  ask(1);
  now += 31000;
  ask(2);
  b.udp(A, 7000, 4000, [1]);
  now += 3000;
  b.udp(A, 7000, 4000, [1]);
  now += 119000;
  ask(2);
  now += 121000;
  ask(3);
  now += 200000;
  a.udp(B, 1, 1, [1]); // the next new flow forgets the old ones
  assert.equal(a.net.flows.flows.size, 1);
});

test("endpoints change: flows through a Service ask again, with where they went", () => {
  const { a, b, asked, toB, seen } = two();
  a.udp(SERVICE, 4000, 53, [1]);
  asked[0].forward(B, 7000, toB);
  a.udp(B, 4001, 7000, [1]);
  asked[1].forward(B, 7000, toB);
  assert.equal(seen(b).length, 2);
  a.net.flows.recheck();
  a.udp(B, 4001, 7000, [2]);
  a.udp(SERVICE, 4000, 53, [3]);
  a.udp(SERVICE, 4000, 53, [4]);
  assert.deepEqual(asked.slice(2).map((f) => [f.ip, f.via]), [[SERVICE, `${B}:7000`]]);
  assert.equal(seen(b).length, 1);
  asked[2].forward(B, 7001, toB);
  assert.deepEqual(seen(b).map((s) => [s.podPort, s.data[0]]), [[7001, 3], [7001, 4]]);
  b.udp(A, 7001, 4000, [5]);
  assert.deepEqual(seen(a).map((s) => [s.from, s.port, s.data[0]]), [[SERVICE, 53, 5]]);
});

test("TCP: a forwarded connection, and the other pod goes away", () => {
  const { a, b, toB, seen } = two();
  a.net.claimTCP = (c) => { setImmediate(() => 0); a.claimed = c; return true; };
  a.tcp(SERVICE, 4000, 80, { seq: 100, flags: SYN });
  a.tcp(SERVICE, 4000, 80, { seq: 100, flags: SYN }); // again
  a.claimed.forward(B, 8080, toB);
  assert.equal(a.net.connections.size, 0);
  assert.deepEqual(seen(b).map((s) => [s.from, s.port, s.podPort, s.flags]), [[A, 4000, 8080, SYN]]);
  b.tcp(A, 8080, 4000, { seq: 500, ack: 101, flags: SYN | ACK });
  assert.deepEqual(seen(a).map((s) => [s.from, s.port, s.flags, s.seq]), [[SERVICE, 80, SYN | ACK, 500]]);
  a.tcp(SERVICE, 4000, 80, { seq: 101, ack: 501, flags: ACK, data: [1, 2, 3] });
  assert.deepEqual([...seen(b)[0].data], [1, 2, 3]);
  a.net.flows.unlink(toB);
  // a reset that the kernel takes: the next number of both sides
  assert.deepEqual(seen(a).map((s) => [s.from, s.port, s.flags, s.seq, s.ack]), [[SERVICE, 80, RST | ACK, 501, 104]]);
  assert.equal(a.net.flows.flows.size + a.net.flows.peers.size, 0);
});

test("a pod that does not read loses datagrams, not segments", () => {
  const stats = {}, { network } = net({ ip: A, gateway: GATEWAY.join("."), stats });
  const frame = (proto) => { const f = new Uint8Array(60); f[14] = 0x45; f[23] = proto; new DataView(f.buffer).setUint16(16, 46); return f; };
  for (let i = 0; i < 1500; i++) network.flows.receive(frame(UDP), null);
  for (let i = 0; i < 1500; i++) network.flows.receive(frame(6), null);
  assert.equal(stats.dropped, 500);
});

test("packets of a raw socket: nothing breaks, here or in the other pod", () => {
  const { a, b, toA, toB } = two();
  a.net.claimFlow = (f) => { f.forward(B, 7000, toB); return true; };
  a.net.claimTCP = (c) => { c.forward(B, 8080, toB); return true; };
  b.net.claimFlow = (f) => { f.forward(A, 7000, toA); return true; };
  a.net.resolveDNS = () => Promise.resolve(null);
  let seed = 1;
  const random = (n) => ((seed = Math.imul(seed, 1103515245) + 12345 >>> 0) >>> 12) % n;
  for (let i = 0; i < 10000; i++) {
    const f = Uint8Array.from({ length: 34 + random(random(4) ? 70 : 1500) }, () => random(256));
    f.set([0, 0, 0, 0, 0, 0], 0);
    f.set([8, random(20) ? 0 : 6], 12);
    if (random(4)) f[14] = 0x40 | random(2) * 5 | random(3) * 4;
    if (random(4)) f.set([0, f.length - 14], 16);
    if (random(2)) f.set([0, 0], 20);
    f[23] = [1, 6, 17, random(256)][random(4)];
    if (random(2)) f.set(SERVICE.split(".").map(Number), 30);
    if (random(2) && f.length > 38) f.set([0, 80, 0, random(60)], 34); // ports that come again
    (random(2) ? a : b).net.receive(f);
    a.frames.length = b.frames.length = 0;
  }
  assert.ok(a.net.fragments.size <= 64);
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

test("a connection that nobody reads any more", () => {
  const { pod, c, send } = claimed(100, 1000);
  c.accept();
  let got = 0;
  c.on("data", (d) => { got += d.length; });
  c.write(new Uint8Array(1500));
  c.pause();
  pod.run();
  pod.segments.length = 0;
  c.end();
  pod.run();
  assert.ok(pod.segments.at(-1).window > 0); // else the pod waits forever
  // it gets what was written for it, whatever it sends meanwhile
  send({ seq: 101, ack: 1338 + 1000, flags: ACK, data: [1, 2, 3] });
  pod.run();
  assert.equal(pod.segments.splice(0).reduce((n, s) => n + s.data.length, 0), 500);
  send({ seq: 104, ack: 1338 + 1500, flags: ACK });
  pod.run();
  assert.ok(pod.segments.splice(0).at(-1).flags & FIN);
  send({ seq: 104, ack: 1338 + 1501, flags: ACK, data: [4] });
  pod.run();
  assert.ok(pod.segments.at(-1).flags & RST);
  assert.deepEqual([got, c.state, pod.net.connections.size], [0, "closed", 0]);
});

test("ARP: the gateway has all addresses but the ones that the pod takes, and learns its MAC", () => {
  const { net, frames } = new Pod(), mac = [2, 1, 2, 3, 4, 5];
  const arp = (from, of) => {
    net.receive(Uint8Array.from([255, 255, 255, 255, 255, 255, ...mac, 8, 6, 0, 1, 8, 0, 6, 4, 0, 1, ...mac, ...from, 0, 0, 0, 0, 0, 0, ...of]));
    return frames.splice(0).map((f) => [...f.subarray(28, 32)]);
  };
  const other = [10, 244, 0, 9];
  assert.deepEqual(arp([0, 0, 0, 0], other), []); // has somebody this address?
  assert.deepEqual(arp(other, other), []); // I have it now
  assert.notDeepEqual([...net.podMAC], mac);
  assert.deepEqual(arp(POD, GATEWAY), [GATEWAY]);
  assert.deepEqual([...net.podMAC], mac);
  assert.deepEqual(arp(POD, POD), []);
  assert.deepEqual(arp(POD, other), [other]);
});

test("a large answer to a ping may be cut on its way to a pod of a node, TCP not", () => {
  const pod = new Pod(), flags = [];
  const { deliver } = pod.net;
  pod.net.deliver = (f) => { flags.push(f[20]); deliver(f); };
  pod.ip("10.0.0.1", 1, [8, 0, 0, 0, 0, 1, 0, 1, ...new Uint8Array(1450)]);
  pod.tcp("10.0.0.1", 40001, 81, { seq: 7, flags: SYN });
  assert.deepEqual(flags, [0, 0x40]);
});
