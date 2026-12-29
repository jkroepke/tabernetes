// host/router.ts: a node with pods behind it, and a pod with a kernel of its own, without kernels.
import assert from "node:assert/strict";
import test from "node:test";
import { HOST, ICMP, TCP, UDP, checksum } from "../host/flows.ts";
import { Router, toWire } from "../host/router.ts";
import { Network } from "../host/tcpip.ts";

const SYN = 2, PSH = 8, ACK = 16, FIN = 1;
const POD = "10.244.0.5", BEHIND = "10.244.2.7", OTHER = "10.244.2.8", GATEWAY = "100.80.0.1";
const bytes = (ip) => ip.split(".").map(Number);
const turn = () => new Promise((r) => { setImmediate(r); });

function packet(proto, from, to, payload) {
  const b = new Uint8Array(20 + payload.length), v = new DataView(b.buffer);
  b[0] = 0x45;
  v.setUint16(2, b.length);
  b[8] = 64;
  b[9] = proto;
  b.set(bytes(from), 12);
  b.set(bytes(to), 16);
  b.set(payload, 20);
  return b;
}
const frame = (p) => { const f = new Uint8Array(14 + p.length); f[12] = 8; f.set(p, 14); return f; };
function udp(port, to, data) {
  const b = new Uint8Array(8 + data.length), v = new DataView(b.buffer);
  v.setUint16(0, port);
  v.setUint16(2, to);
  v.setUint16(4, b.length);
  b.set(data, 8);
  return b;
}
function tcp(port, to, { seq, ack = 0, flags, data = [] }) {
  const b = new Uint8Array(20 + data.length), v = new DataView(b.buffer);
  v.setUint16(0, port);
  v.setUint16(2, to);
  v.setUint32(4, seq);
  v.setUint32(8, ack);
  b[12] = 5 << 4;
  b[13] = flags;
  b.set(data, 20);
  return b;
}
function parse(p) {
  const v = new DataView(p.buffer, p.byteOffset, p.length), at = (p[0] & 15) * 4;
  assert.equal(v.getUint16(2), p.length);
  return { proto: p[9], from: p.subarray(12, 16).join("."), to: p.subarray(16, 20).join("."), port: v.getUint16(at), toPort: v.getUint16(at + 2), at, v, fragment: v.getUint16(6), body: p.slice(at) };
}
// the checksums of a packet are right: the sum over all of it is 0
function sealed(p) {
  const { proto, at, body } = parse(p);
  assert.equal(checksum(p, 0, at), 0, "of the IP header");
  if (proto === ICMP) { assert.equal(checksum(p, at, p.length), 0); return; }
  const pseudo = Uint8Array.from([...p.subarray(12, 20), 0, proto, body.length >> 8, body.length & 255, ...body]);
  assert.equal(checksum(pseudo, 0, pseudo.length), 0, `of protocol ${proto}`);
}

// a node and a pod with a link between them. decide(flow, proto, from) is the page.
function connected(decide) {
  const node = [], pod = [], asked = [];
  const net = new Network({ ip: POD, gateway: "10.244.0.1", deliver: (f) => pod.push(f.slice(14)) });
  const router = new Router({
    gateway: GATEWAY, deliver: (p) => { sealed(p); node.push(p.slice()); },
    claim(flow, proto, from) { asked.push([proto, from, flow.ip.join?.(".") ?? flow.ip, flow.port]); queueMicrotask(() => decide(flow, toPod)); },
  });
  const toPod = (f) => net.flows.receive(f, toNode), toNode = (f) => router.flows.receive(f, toPod);
  net.claimFlow = (flow) => { queueMicrotask(() => flow.forward(flow.ip, flow.port, toNode)); return true; };
  net.claimTCP = (c) => { queueMicrotask(() => c.forward(c.ip.join("."), c.port, toNode)); return true; };
  return { node, pod, asked, net, router, toPod };
}
const allow = (flow, link) => flow.forward(POD, flow.port, link);

test("a pod behind the node opens a flow", async () => {
  const { node, pod, asked, net, router } = connected(allow);
  // two pods with the same port
  for (const [i, from] of [BEHIND, OTHER].entries()) router.receive(packet(UDP, from, POD, udp(4000, 53, [i])));
  await turn();
  assert.deepEqual(asked, [[UDP, BEHIND, POD, 53], [UDP, OTHER, POD, 53]]);
  assert.deepEqual(pod.map((p) => { const { from, to, port, toPort, body } = parse(p); return [from, to, port, toPort, body[8]]; }), [[BEHIND, POD, 4000, 53, 0], [OTHER, POD, 4000, 53, 1]]);
  net.receive(frame(packet(UDP, POD, OTHER, udp(53, 4000, [9]))));
  assert.deepEqual(node.map((p) => { const { from, to, port, toPort } = parse(p); return [from, to, port, toPort]; }), [[POD, OTHER, 53, 4000]]);
  assert.equal(asked.length, 2);
});

test("a pod opens a flow to the node", async () => {
  const { node, pod, asked, net, router } = connected(allow);
  net.receive(frame(packet(TCP, POD, BEHIND, tcp(5000, 80, { seq: 1, flags: SYN }))));
  await turn();
  assert.equal(parse(node[0]).to, BEHIND);
  router.receive(packet(TCP, BEHIND, POD, tcp(80, 5000, { seq: 7, ack: 2, flags: SYN | ACK })));
  assert.equal(parse(pod[0]).from, BEHIND);
  assert.deepEqual(asked, []); // an answer is no new flow
});

test("a large segment and a large datagram are cut for the MTU of the pods", async () => {
  const { node, net } = connected(allow), data = Uint8Array.from({ length: 5000 }, (_, i) => i * 7);
  net.receive(frame(packet(TCP, POD, BEHIND, tcp(5000, 80, { seq: 1, flags: SYN }))));
  await turn();
  node.length = 0;
  net.receive(frame(packet(TCP, POD, BEHIND, tcp(5000, 80, { seq: 0xfffffff0, ack: 8, flags: ACK | PSH | FIN, data }))));
  const got = node.map((p) => parse(p));
  assert.deepEqual(got.map((s) => s.body.length - 20), [1410, 1410, 1410, 770]);
  assert.deepEqual(got.map((s) => s.v.getUint32(s.at + 4)), [0, 1410, 2820, 4230].map((o) => (0xfffffff0 + o) >>> 0));
  assert.deepEqual(got.map((s) => s.body[13]), [ACK, ACK, ACK, ACK | PSH | FIN]);
  assert.deepEqual(Buffer.concat(got.map((s) => s.body.subarray(20))), Buffer.from(data));

  // the other side takes less than the MTU: the kernel has told the size of its segments
  const small = tcp(5000, 80, { seq: 1, ack: 8, flags: ACK, data: data.subarray(0, 1300) }), cut = [];
  small.set([1000 >> 8, 1000 & 255], 18);
  toWire(frame(packet(TCP, POD, BEHIND, small)), 1450, (p) => { sealed(p); cut.push(parse(p)); });
  assert.deepEqual(cut.map((s) => [s.body.length - 20, s.v.getUint16(s.at + 18)]), [[1000, 0], [300, 0]]);

  const pieces = [];
  toWire(frame(packet(UDP, POD, BEHIND, udp(1, 2, data))), 1450, (p) => pieces.push(p.slice()));
  const parts = pieces.map(parse);
  assert.ok(pieces.every((p) => p.length <= 1450 && checksum(p, 0, 20) === 0));
  assert.deepEqual(parts.map((s) => [s.fragment >> 13, (s.fragment & 0x1fff) * 8]), [[1, 0], [1, 1424], [1, 2848], [0, 4272]]);
  assert.equal(new Set(parts.map((s) => s.v.getUint16(4))).size, 1);
  const whole = packet(UDP, POD, BEHIND, Buffer.concat(parts.map((s) => s.body)));
  whole.set([checksum(whole, 0, 20) >> 8, checksum(whole, 0, 20) & 255], 10);
  sealed(whole);
});

test("what nobody takes: a reset, an ICMP error, or nothing", async () => {
  for (const [answer, want] of [[(f) => f.reset(HOST), [ICMP, ICMP]], [(f) => f.reset(), [TCP, ICMP]], [(f) => f.drop(), []]]) {
    const { node, router } = connected(answer);
    router.receive(packet(TCP, BEHIND, POD, tcp(4000, 80, { seq: 1, flags: SYN })));
    router.receive(packet(UDP, BEHIND, POD, udp(4000, 53, [1])));
    await turn();
    assert.deepEqual(node.map((p) => [parse(p).proto, parse(p).to]), want.map((proto) => [proto, BEHIND]));
  }
});

test("an ICMP error of the node about one of its pods", async () => {
  const { pod, net, router } = connected(allow);
  const sent = packet(UDP, POD, BEHIND, udp(4000, 53, [1]));
  net.receive(frame(sent.slice()));
  await turn();
  // the node says that nobody has the address: from the bridge, not from the pod
  router.receive(packet(ICMP, "10.244.2.1", POD, Uint8Array.from([3, HOST, 0, 0, 0, 0, 0, 0, ...sent])));
  assert.equal(pod.length, 1);
  const { proto, to, body } = parse(pod[0]);
  assert.deepEqual([proto, to, body[0], body[1], [...body.subarray(20, 28)]], [ICMP, POD, 3, HOST, [...bytes(POD), ...bytes(BEHIND)]]);
});

test("a large ping in fragments, with any data and size", async () => {
  // the second fragment begins with 3, as an ICMP error does. 1417: it has one byte of data
  for (const size of [3000, 1416, 1417, 1423, 1424]) {
    const { pod, router } = connected(allow), ping = new Uint8Array(8 + size).fill(3);
    ping.set([8, 0, 0, 0, 0, 7, 0, 1]);
    const sum = checksum(ping, 0, ping.length);
    ping.set([sum >> 8, sum & 255], 2);
    toWire(frame(packet(ICMP, BEHIND, POD, ping)), 1450, (p) => router.receive(p.slice()));
    await turn();
    assert.equal(pod.length, 1, `${size}`);
    assert.deepEqual([parse(pod[0]).from, parse(pod[0]).body.length], [BEHIND, 8 + size]);
  }
});

test("the other pod is gone: its connections end", async () => {
  const { node, router, toPod } = connected(allow);
  router.receive(packet(TCP, BEHIND, POD, tcp(4000, 80, { seq: 1, flags: SYN })));
  await turn();
  router.flows.unlink(toPod);
  assert.equal(parse(node[0]).body[13] & 4, 4); // RST
});

test("addresses without a flow are forgotten", async () => {
  const { router } = connected((flow) => flow.drop());
  for (let i = 0; i < 200; i++) {
    router.receive(packet(UDP, `10.244.3.${i}`, POD, udp(1, 2, [])));
    await turn();
  }
  assert.ok(router.nets.size <= 64, `${router.nets.size}`);
});

test("the other side of a link cannot fill the memory with flows", () => {
  const router = new Router({ gateway: GATEWAY, deliver() {}, claim() {} }), link = () => {}, other = () => {};
  const flows = () => [...router.nets.values()].reduce((n, net) => n + net.flows.flows.size, 0);
  const open = (n, l) => {
    for (const to of [BEHIND, OTHER]) for (let port = 0; port < n; port++) router.flows.receive(frame(packet(UDP, POD, to, udp(port, l === link ? 53 : 54, []))), l);
  };
  open(40000, link);
  assert.equal(flows(), 65536);
  open(10, other);
  assert.equal(flows(), 65556);
  router.flows.unlink(link);
  assert.equal(flows(), 20);
  open(10, link);
  assert.equal(flows(), 40);
});
