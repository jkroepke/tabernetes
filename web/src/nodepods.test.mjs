// node --test web/src/nodepods.test.mjs: the way to the pods of a node of join --docker, with MessagePorts in place of data
// channels. e2e/docker.cjs has the agent of a node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { checksum } from "../../vm/host/flows.ts";
import { NodePods, nodeConnected, nodeLost, nodeMoved } from "./nodepods.ts";

const HELLO = 8, PACKETS = 9, UDP = 17;
const NODE = "100.80.0.3", POD = "10.244.2.7", TAB_POD = "10.244.1.4";

function udp(from, to, port, toPort, data) {
  const b = new Uint8Array(28 + data.length), v = new DataView(b.buffer);
  b[0] = 0x45;
  v.setUint16(2, b.length);
  b[8] = 64;
  b[9] = UDP;
  b.set(from.split("."), 12);
  b.set(to.split("."), 16);
  v.setUint16(20, port);
  v.setUint16(22, toPort);
  v.setUint16(24, 8 + data.length);
  b.set(data, 28);
  v.setUint16(10, checksum(b, 0, 20));
  return b;
}
const shown = (p) => { const v = new DataView(p.buffer, p.byteOffset); return [p.subarray(12, 16).join("."), p.subarray(16, 20).join("."), v.getUint16(20), v.getUint16(22), p[28]]; };

// an agent with its channels: features as behind its hello, got has the packets of each message
function agent(features = 2) {
  const channels = [], got = [];
  const open = async (label) => {
    const { port1, port2 } = new MessageChannel();
    port1.label = label;
    port1.onmessage = ({ data }) => {
      if (data === null) { port1.ended = true; port1.close(); return; }
      const b = new Uint8Array(data);
      if (b[0] === HELLO) port1.postMessage((label === "gateway" ? Uint8Array.of(HELLO, 0, 0, 0, 0, features) : Uint8Array.of(HELLO)).buffer);
      if (b[0] !== PACKETS) return;
      const m = [];
      for (let at = 1; at < b.length; at += b[at + 2] << 8 | b[at + 3]) m.push(shown(b.subarray(at)));
      got.push([channels.indexOf(port1), m]);
    };
    if (label === "pods") channels.push(port1);
    return port2;
  };
  const send = (n, ...packets) => channels[n].postMessage(Uint8Array.from([PACKETS, ...packets.flatMap((p) => [...p])]).buffer);
  return { channels, got, open, send };
}

// Go: it sends every flow to the pod of a tab, which has a port for its packets
function control(t) {
  const asked = [], pod = [], peers = [], links = [];
  globalThis.tabernetes = {
    nodeNetwork(name, me) {
      if (!me) { peers.at(-1).close(); return null; }
      peers.push(me);
      me.from = [NODE, "10.244.2.0/24"];
      const other = { ended: false, from: [TAB_POD], link(_, port) { links.push(port); port.onmessage = ({ data }) => pod.push(...data.f.map((f, i) => shown(new Uint8Array(f, 14, data.n[i] - 14)))); }, unlink() {} };
      me.ondial = (id, proto, from, ip, port) => { asked.push([proto, from, ip, port]); me.forward(id, ip, port, other); };
      return { ip: NODE, cluster: "test" };
    },
  };
  t.after(() => { for (const p of peers) p.close(); for (const l of links) l.close(); delete globalThis.tabernetes; });
  const answer = (...packets) => {
    const f = packets.map((p) => { const b = new Uint8Array(14 + p.length); b[12] = 8; b.set(p, 14); return b; });
    links.at(-1).postMessage({ f: f.map((b) => b.buffer), n: f.map((b) => b.length), s: [] });
  };
  return { asked, pod, peers, answer };
}

test("the packets of a node go to the pod, and the answers come back in one message", async (t) => {
  const a = agent(), go = control(t);
  await nodeConnected("node-1", a.open);
  await sleep(20);
  a.send(0, udp(POD, TAB_POD, 4000, 53, [1]), udp(POD, TAB_POD, 4000, 53, [2]), udp(POD, "192.168.1.1", 4000, 53, [3]));
  await sleep(20);
  assert.deepEqual(go.asked, [["UDP", POD, TAB_POD, 53]], "one flow, and nothing outside of the cluster");
  assert.deepEqual(go.pod, [[POD, TAB_POD, 4000, 53, 1], [POD, TAB_POD, 4000, 53, 2]]);
  go.answer(udp(TAB_POD, POD, 53, 4000, [8]), udp(TAB_POD, POD, 53, 4000, [9]));
  await sleep(20);
  assert.deepEqual(a.got, [[0, [[TAB_POD, POD, 53, 4000, 8], [TAB_POD, POD, 53, 4000, 9]]]]);
});

test("a flow goes on over the channel of another tab", async (t) => {
  const a = agent(), go = control(t);
  await nodeConnected("node-2", a.open);
  await sleep(20);
  a.send(0, udp(POD, TAB_POD, 4000, 53, [1]));
  await sleep(20);
  nodeMoved("node-2");
  await sleep(20);
  assert.equal(a.channels.length, 2);
  assert.ok(a.channels[0].ended);
  a.send(1, udp(POD, TAB_POD, 4000, 53, [2]));
  await sleep(20);
  go.answer(udp(TAB_POD, POD, 53, 4000, [9]));
  await sleep(20);
  assert.equal(go.asked.length, 1);
  assert.equal(go.pod.length, 2);
  assert.deepEqual(a.got.map(([n]) => n), [1]);
  // the last tab is away, and the node comes back
  nodeLost("node-2");
  a.channels[1].postMessage(null);
  await sleep(20);
  assert.equal(a.channels.length, 2);
  await nodeConnected("node-2", a.open);
  await sleep(20);
  a.send(2, udp(POD, TAB_POD, 4000, 53, [3]));
  await sleep(20);
  assert.equal(go.asked.length, 1);
  assert.equal(go.pod.length, 3);
  // the node leaves the cluster, and its name comes again
  go.peers[0].close();
  await sleep(20);
  assert.ok(a.channels[2].ended);
  await nodeConnected("node-2", a.open);
  assert.equal(go.peers.length, 2);
});

test("an older agent gets no such channel", async (t) => {
  const a = agent(1), go = control(t);
  await nodeConnected("node-3", a.open);
  await sleep(20);
  assert.deepEqual([a.channels.length, go.peers.length], [0, 0]);
});

test("the nodes in the browser reach the node over their switch", async (t) => {
  const a = agent(), way = new NodePods(), nodes = new BroadcastChannel("tabernetes-nodes-switch"), seen = [];
  t.after(() => { way.close(); nodes.close(); });
  nodes.onmessage = ({ data }) => seen.push([data.to, shown(data.packet)]);
  way.start(NODE, "switch");
  way.up(a.open);
  await sleep(20);
  a.send(0, udp(NODE, "100.80.0.2", 1, 2, [1]));
  nodes.postMessage({ to: (100 << 24 | 80 << 16 | 3) >>> 0, packet: udp("100.80.0.2", NODE, 2, 1, [2]) });
  nodes.postMessage({ to: (100 << 24 | 80 << 16 | 4) >>> 0, packet: udp("100.80.0.2", "100.80.0.4", 2, 1, [3]) });
  await sleep(20);
  assert.deepEqual(seen, [[(100 << 24 | 80 << 16 | 2) >>> 0, [NODE, "100.80.0.2", 1, 2, 1]]]);
  assert.deepEqual(a.got, [[0, [["100.80.0.2", NODE, 2, 1, 2]]]]);
});

test("a pod in a browser sends with its own address, and to this node only", async (t) => {
  const a = agent(), go = control(t);
  await nodeConnected("node-4", a.open);
  await sleep(20);
  a.send(0, udp(POD, TAB_POD, 4000, 53, [1]));
  await sleep(20);
  const short = udp(TAB_POD, POD, 53, 4000, [4]), tcp = udp(TAB_POD, POD, 53, 4000, [5]);
  short[3] = 200; // longer than the frame
  tcp[9] = 6; // without the rest of the header
  go.answer(udp("10.244.9.9", POD, 53, 22, [1]), udp(TAB_POD, "10.244.3.7", 53, 22, [2]), udp(TAB_POD, "192.168.1.1", 53, 22, [3]), short, tcp,
    new Uint8Array(3), udp(TAB_POD, POD, 53, 4000, [9]));
  await sleep(20);
  assert.deepEqual(a.got, [[0, [[TAB_POD, POD, 53, 4000, 9]]]]);
});

test("the switch of the nodes takes only packets for the node, from a node", async (t) => {
  const a = agent(), way = new NodePods(), nodes = new BroadcastChannel("tabernetes-nodes-filter");
  t.after(() => { way.close(); nodes.close(); });
  way.start(NODE, "filter");
  way.up(a.open);
  await sleep(20);
  const to = (100 << 24 | 80 << 16 | 3) >>> 0, good = udp("100.80.0.2", NODE, 2, 1, [9]), cut = udp("100.80.0.2", NODE, 2, 1, [1]);
  cut[3]--;
  for (const packet of [udp("100.80.0.2", POD, 2, 1, [1]), udp(TAB_POD, NODE, 2, 1, [2]), udp(NODE, NODE, 2, 1, [3]), udp("100.80.0.1", NODE, 2, 1, [4]),
    cut, new Uint8Array(200000), "text", null, good]) nodes.postMessage({ to, packet });
  await sleep(20);
  assert.deepEqual(a.got, [[0, [["100.80.0.2", NODE, 2, 1, 9]]]]);
});

test("a node that comes back with an older image has no such way anymore", async (t) => {
  const a = agent(), older = agent(1), go = control(t);
  await nodeConnected("node-5", a.open);
  await sleep(20);
  nodeLost("node-5");
  await nodeConnected("node-5", older.open);
  await sleep(20);
  assert.ok(go.peers[0].ended);
  assert.equal(older.channels.length, 0);
});

test("the packets of a node in the browser are complete for the kernel of the other one", async (t) => {
  const a = agent(), way = new NodePods(), nodes = new BroadcastChannel("tabernetes-nodes-whole"), raw = [];
  t.after(() => { way.close(); nodes.close(); });
  way.start(NODE, "whole");
  way.up(async () => {
    const port = await a.open("pods");
    a.channels[0].on?.("message", (data) => { const b = new Uint8Array(data ?? 0); if (b[0] === PACKETS) for (let at = 1; at < b.length; at += b[at + 2] << 8 | b[at + 3]) raw.push(b.slice(at, at + (b[at + 2] << 8 | b[at + 3]))); });
    return port;
  });
  await sleep(20);
  const to = (100 << 24 | 80 << 16 | 3) >>> 0, tcp = new Uint8Array(20 + 20 + 5000), v = new DataView(tcp.buffer);
  tcp.set(udp("100.80.0.2", NODE, 2, 1, []).subarray(0, 24));
  tcp[9] = 6;
  tcp[32] = 0x50;
  v.setUint16(2, tcp.length);
  tcp.fill(7, 40);
  // the last fragment, with 7 bytes
  const last = udp("100.80.0.2", NODE, 0, 0, []).subarray(0, 27).slice();
  last[3] = 27;
  last[7] = 185;
  nodes.postMessage({ to, packet: tcp });
  nodes.postMessage({ to, packet: last });
  await sleep(20);
  const segments = raw.filter((p) => p[9] === 6);
  assert.equal(segments.reduce((n, p) => n + p.length - 40, 0), 5000);
  for (const p of segments) {
    assert.ok(p.length <= 1450);
    const pseudo = Uint8Array.from([...p.subarray(12, 20), 0, 6, p.length - 20 >> 8, p.length - 20 & 255, ...p.subarray(20)]);
    assert.equal(checksum(pseudo, 0, pseudo.length), 0);
  }
  assert.deepEqual(raw.at(-1), last);
});

test("a full channel: TCP leaves room for a ping, and what waits goes on in its order", async (t) => {
  const a = agent(), way = new NodePods(), nodes = new BroadcastChannel("tabernetes-nodes-full");
  t.after(() => { way.close(); nodes.close(); });
  way.start(NODE, "full");
  way.up(a.open);
  await sleep(20);
  const to = (100 << 24 | 80 << 16 | 3) >>> 0, tcp = udp("100.80.0.2", NODE, 1, 2, new Uint8Array(1372));
  tcp[9] = 6;
  tcp[32] = 0x50;
  a.channels[0].postMessage({ full: true });
  await sleep(10);
  for (let i = 0; i < 1000; i++) nodes.postMessage({ to, packet: tcp });
  nodes.postMessage({ to, packet: udp("100.80.0.2", NODE, 7, 8, [9]) });
  await sleep(50);
  assert.equal(a.got.length, 0);
  a.channels[0].postMessage({ full: false });
  await sleep(50);
  const got = a.got.flatMap(([, m]) => m);
  assert.equal(got.length, Math.floor((256 << 10) / tcp.length) + 1);
  assert.equal(got.at(-1)[2], 7);
  assert.ok(a.got.length > 5);
});
