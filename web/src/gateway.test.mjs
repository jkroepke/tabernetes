// node --test web/src/gateway.test.mjs: the side of the page, with a WebSocket and a kernel that are
// only messages and packets. gateway/gateway_test.go has the server, wasmkernel/test/browser/gateway.cjs both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOST, ICMP, PORT, TCP, UDP, checksum } from "../../wasmkernel/host/flows.mjs";
import { Network } from "../../wasmkernel/host/tcpip.mjs";
import { Gateway, askForLocal, gatewayOption } from "./gateway.js";

const OPEN = 1, OPENED = 2, DATA = 3, END = 4, CLOSE = 5, WINDOW = 6, DNS = 7;
const FIN = 1, SYN = 2, RST = 4, ACK = 16;
const POD = "10.244.0.5", OUT = "203.0.113.7";
const bytes = (ip) => ip.split(".").map(Number);
const turn = () => new Promise((r) => { setImmediate(r); });
const text = (b) => new TextDecoder().decode(b);

let sockets = [];
globalThis.WebSocket = class {
  constructor(url, protocols) { Object.assign(this, { url, protocols, readyState: 0, bufferedAmount: 0, sent: [] }); sockets.push(this); }
  send(b) { assert.equal(this.readyState, 1); this.sent.push({ type: b[0], id: new DataView(b.buffer).getUint32(1), p: b.slice(5) }); }
  open() { this.readyState = 1; this.onopen(); }
  get(type, id, p = []) { const b = new Uint8Array(5 + p.length); b[0] = type; new DataView(b.buffer).setUint32(1, id); b.set(p, 5); this.onmessage({ data: b.buffer }); }
  lose() { this.readyState = 3; this.onclose({ code: 1006, reason: "" }); }
  take() { return this.sent.splice(0); }
};

function packet(proto, to, payload) {
  const f = new Uint8Array(34 + payload.length), v = new DataView(f.buffer);
  f[12] = 8;
  f[14] = 0x45;
  v.setUint16(16, 20 + payload.length);
  f[22] = 64;
  f[23] = proto;
  f.set(bytes(POD), 26);
  f.set(bytes(to), 30);
  f.set(payload, 34);
  return f;
}
const udp = (port, to, data) => { const n = 8 + data.length; return Uint8Array.of(port >> 8, port & 255, to >> 8, to & 255, n >> 8, n & 255, 0, 0, ...data); };
function tcp(port, to, { seq, ack = 0, flags, data = [], window = 64240 }) {
  const b = new Uint8Array(20 + data.length), v = new DataView(b.buffer);
  v.setUint16(0, port);
  v.setUint16(2, to);
  v.setUint32(4, seq);
  v.setUint32(8, ack);
  b[12] = 5 << 4;
  b[13] = flags;
  v.setUint16(14, window);
  b.set(data, 20);
  return b;
}
// what the kernel of the pod gets
function parse(f) {
  const v = new DataView(f.buffer, f.byteOffset, f.length);
  assert.equal(checksum(f, 14, 34), 0, "of the IP header");
  return { proto: f[23], from: f.subarray(26, 30).join("."), to: f.subarray(30, 34).join("."), port: v.getUint16(34), toPort: v.getUint16(36), v, body: f.slice(34) };
}

function pod(t) {
  sockets = [];
  t.mock.method(console, "warn", () => {});
  const got = [], net = new Network({ ip: POD, gateway: "10.244.0.1", deliver: (f) => got.push(f.slice()) });
  const gateway = new Gateway(gatewayOption({ url: "https://gw.example.com/pods", token: "tök?en" }), net);
  net.claimTCP = (c) => { queueMicrotask(() => gateway.connect(c)); return true; };
  net.claimFlow = (flow) => { queueMicrotask(() => gateway.forward(flow)); return true; };
  const take = () => got.splice(0).map(parse);
  return { net, gateway, take, async send(proto, payload) { net.receive(packet(proto, OUT, payload)); await turn(); } };
}
// a pod with a connection that is open
async function connected(t) {
  const p = pod(t);
  await p.send(TCP, tcp(4000, 443, { seq: 100, flags: SYN }));
  assert.deepEqual(p.take(), []); // no answer before the server has the connection
  const [ws] = sockets;
  ws.open();
  assert.deepEqual(ws.take(), [{ type: OPEN, id: 1, p: Uint8Array.of(TCP, ...bytes(OUT), 443 >> 8, 443 & 255) }]);
  ws.get(OPENED, 1);
  assert.equal(p.take()[0].body[13], SYN | ACK);
  await p.send(TCP, tcp(4000, 443, { seq: 101, ack: 1338, flags: ACK }));
  return { ...p, ws };
}

test("the option", () => {
  assert.deepEqual(gatewayOption({ url: "wss://gw.example.com", token: "x" }), { url: "wss://gw.example.com/", token: "x" });
  assert.deepEqual(gatewayOption("http://localhost:8090"), { url: "ws://localhost:8090/", token: "" });
  assert.equal(gatewayOption(undefined), undefined);
  for (const wrong of [{ token: "x" }, "ftp://gw.example.com"]) assert.throws(() => gatewayOption(wrong), TypeError);
});

test("the token is a protocol of the WebSocket", async (t) => {
  const { send } = pod(t);
  await send(UDP, udp(5000, 53, [1]));
  assert.equal(sockets[0].url, "wss://gw.example.com/pods");
  const [protocol, token] = sockets[0].protocols;
  assert.equal(protocol, "tabernetes-gateway.v1");
  assert.equal(Buffer.from(token.replace("tabernetes-gateway.token.", ""), "base64url").toString(), "tök?en");
  assert.match(token, /^[\w.-]+$/);
});

test("a connection: data and the end of both sides", async (t) => {
  const { ws, send, take } = await connected(t);
  await send(TCP, tcp(4000, 443, { seq: 101, ack: 1338, flags: ACK, data: [1, 2, 3] }));
  assert.deepEqual(ws.take(), [{ type: DATA, id: 1, p: Uint8Array.of(1, 2, 3) }]);
  take();
  ws.get(DATA, 1, [4, 5]);
  assert.deepEqual([...take()[0].body.subarray(20)], [4, 5]);
  await send(TCP, tcp(4000, 443, { seq: 104, ack: 1340, flags: ACK | FIN }));
  assert.deepEqual(ws.take().map((m) => m.type), [END]);
  take();
  ws.get(END, 1);
  assert.ok(take()[0].body[13] & FIN);
});

test("a connection that does not open", async (t) => {
  const { send, take } = pod(t);
  await send(TCP, tcp(4000, 443, { seq: 100, flags: SYN }));
  await send(TCP, tcp(4001, 443, { seq: 100, flags: SYN }));
  const [ws] = sockets;
  ws.open();
  ws.get(CLOSE, 1, [1]);
  assert.ok(take()[0].body[13] & RST);
  ws.get(CLOSE, 2, [3]); // the server does not allow it
  const [{ proto, body }] = take();
  assert.deepEqual([proto, body[0], body[1]], [ICMP, 3, HOST]);
});

test("the pod and the server wait for each other", async (t) => {
  const { ws, send, take } = await connected(t);
  const data = new Uint8Array(60000);
  let seq = 101, sent = 0;
  const window = async () => {
    await send(TCP, tcp(4000, 443, { seq, ack: 1338, flags: ACK, data }));
    seq += data.length;
    sent += data.length;
    return take().at(-1).v.getUint16(34 + 14);
  };
  while (await window());
  assert.ok(sent < 2 ** 20, `${sent} bytes`);
  ws.get(WINDOW, 1, [0, 12, 0, 0]);
  assert.ok(take()[0].v.getUint16(34 + 14));
  ws.take();
  // The other direction: the server hears once the pod has taken a quarter of the window
  for (let i = 0; i < 5; i++) { ws.get(DATA, 1, data); await turn(); }
  const told = ws.take().filter((m) => m.type === WINDOW);
  assert.equal(told.length, 1);
  assert.equal(new DataView(told[0].p.buffer).getUint32(0), 300000);
});

test("UDP: one stream for a flow, answers, and a closed port", async (t) => {
  const { send, take } = pod(t);
  await send(UDP, udp(5000, 7000, [1]));
  await send(UDP, udp(5000, 7000, [2]));
  const [ws] = sockets;
  ws.open();
  assert.deepEqual(ws.take().map((m) => [m.type, m.id, [...m.p]]), [[OPEN, 1, [UDP, ...bytes(OUT), 7000 >> 8, 7000 & 255]], [DATA, 1, [1]], [DATA, 1, [2]]]);
  ws.get(DATA, 1, [9, 8]);
  const [a] = take();
  assert.deepEqual([a.proto, a.from, a.to, a.port, a.toPort, [...a.body.subarray(8)]], [UDP, OUT, POD, 7000, 5000, [9, 8]]);
  ws.get(CLOSE, 1, [1]);
  const [e] = take();
  assert.deepEqual([e.proto, e.to, e.body[0], e.body[1], e.v.getUint16(34 + 8 + 20), e.v.getUint16(34 + 8 + 22)], [ICMP, POD, 3, PORT, 5000, 7000]);
  assert.equal(checksum(e.body, 0, e.body.length), 0);
  await send(UDP, udp(5000, 7000, [3]));
  assert.deepEqual(ws.take().map((m) => [m.type, m.id]), [[OPEN, 2], [DATA, 2]]);
});

test("ping", async (t) => {
  const { send, take } = pod(t);
  await send(ICMP, Uint8Array.of(8, 0, 0, 0, 0x12, 0x34, 0, 7, ...new TextEncoder().encode("data")));
  const [ws] = sockets;
  ws.open();
  const [open, data] = ws.take();
  assert.deepEqual([...open.p], [ICMP, ...bytes(OUT), 0, 0]);
  assert.deepEqual([data.p[1], text(data.p.subarray(2))], [7, "data"]);
  ws.get(DATA, 1, data.p);
  const [a] = take();
  assert.deepEqual([a.from, a.body[0], a.v.getUint16(38), a.v.getUint16(40), text(a.body.subarray(8))], [OUT, 0, 0x1234, 7, "data"]);
  assert.equal(checksum(a.body, 0, a.body.length), 0);
});

test("DNS needs no pod", async (t) => {
  sockets = [];
  t.mock.method(console, "warn", () => {});
  const gateway = new Gateway(gatewayOption("wss://gw.example.com"));
  const a = gateway.resolve(Uint8Array.of(1, 2)), b = gateway.resolve(Uint8Array.of(3), true), c = gateway.resolve(Uint8Array.of(4));
  const [ws] = sockets;
  ws.open();
  assert.deepEqual(ws.take().map((m) => [...m.p]), [[UDP, 1, 2], [TCP, 3], [UDP, 4]]);
  ws.get(DNS, 1, [5, 6]);
  ws.get(DNS, 2);
  ws.lose();
  assert.deepEqual([await a, await b, await c], [Uint8Array.of(5, 6), null, null]);
});

test("the WebSocket ends: so does what was open, and the next packet makes a new one", async (t) => {
  const { ws, send, take } = await connected(t);
  await send(UDP, udp(5000, 7000, [1]));
  ws.lose();
  assert.ok(take().at(-1).body[13] & RST);
  await send(UDP, udp(5000, 7000, [2]));
  assert.equal(sockets.length, 2);
  // this one does not open, and for a moment nothing tries it again
  sockets[1].lose();
  await send(TCP, tcp(4001, 443, { seq: 100, flags: SYN }));
  assert.equal(sockets.length, 2);
  assert.deepEqual([take().at(-1).body[0]], [3]);
});

test("a public page asks for a gateway on this computer or in its network, other pages need not", (t) => {
  t.after(() => { delete globalThis.location; });
  const asks = (page, url) => {
    sockets = [];
    globalThis.location = new URL(page);
    askForLocal(gatewayOption(url));
    return sockets.length === 1;
  };
  assert.ok(asks("https://lab.example.com", "ws://localhost:8090"));
  assert.ok(asks("https://lab.example.com", "ws://192.168.1.5:8090"));
  assert.ok(asks("https://lab.example.com", "ws://nas.local:8090"));
  assert.ok(!asks("https://lab.example.com", "wss://gw.example.com"));
  assert.ok(!asks("https://lab.example.com", "wss://10.example.com"));
  assert.ok(!asks("http://localhost:1313", "ws://127.0.0.1:8090"));
});
