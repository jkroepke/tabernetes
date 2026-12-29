// node --test ctab/nodegateway.test.mjs: the list of the nodes that are gateways, with MessagePorts in
// place of data channels. e2e/nodegateway.cjs has the agent of a node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Gateway, gatewayOption } from "./gateway.ts";
import { HELLO, PortSocket, nodeDown, nodeGateway, nodeMirror, nodeMirrorOption, nodeUp } from "./nodegateway.ts";

const DNS = 7;

// an agent: it answers hello, and DNS with its name
function agent(name, features) {
  const ports = [];
  const open = async (label, tab) => {
    const { port1, port2 } = new MessageChannel();
    Object.assign(port1, { label, tab });
    ports.push(port1);
    port1.onmessage = ({ data }) => {
      if (data === null) { port1.close(); return; }
      const b = new Uint8Array(data);
      if (b[0] === HELLO) port1.postMessage(features === undefined ? data : Uint8Array.of(...b, features).buffer);
      if (b[0] === DNS) port1.postMessage(Uint8Array.of(...b.subarray(0, 5), ...new TextEncoder().encode(name)).buffer);
    };
    return port2;
  };
  return { ports, open };
}
// one of an older image closes the channel
const old = async () => {
  const { port1, port2 } = new MessageChannel();
  port1.postMessage(null);
  return port2;
};
const ask = async (gateway) => {
  const a = await gateway.resolve(new Uint8Array(12));
  return a && new TextDecoder().decode(a);
};

test("a node is a gateway while it is connected, and the next one takes over", async (t) => {
  t.mock.method(console, "warn", () => {});
  const told = [], unwatch = nodeGateway.watch((x) => told.push(x));
  const gateway = new Gateway(() => nodeGateway.connect("tab"));
  await nodeUp("old", old);
  assert.equal(nodeGateway.available, false);
  assert.equal(await ask(gateway), null, "there is none");
  const a = agent("a"), b = agent("b");
  await nodeUp("a", a.open);
  await nodeUp("b", b.open);
  await sleep(1001); // PAUSE of gateway.ts
  assert.equal(await ask(gateway), "a");
  assert.equal(a.ports.at(-1).tab, "tab");
  nodeDown("a");
  a.ports.at(-1).postMessage(null);
  await sleep(10);
  assert.equal(await ask(gateway), "b");
  nodeDown("b");
  b.ports.at(-1).postMessage(null);
  unwatch();
  assert.deepEqual(told, [true, false]);
});

test("a node that leaves while it is asked is no gateway", async () => {
  let open;
  const up = nodeUp("late", () => new Promise((r) => { open = r; }));
  nodeDown("late");
  open(await agent("late").open());
  await up;
  assert.equal(nodeGateway.available, false);
});

test("a full channel looks like a full WebSocket", async () => {
  const { port1, port2 } = new MessageChannel(), socket = new PortSocket(Promise.resolve(port2));
  port1.postMessage(Uint8Array.of(HELLO, 0, 0, 0, 0).buffer);
  await new Promise((r) => { socket.onopen = r; });
  port1.postMessage({ full: true });
  await sleep(10);
  assert.equal(socket.bufferedAmount, Infinity);
  port1.postMessage({ full: false });
  await sleep(10);
  assert.equal(socket.bufferedAmount, 0);
  socket.close();
  port1.close();
});

test("gateway: false", () => assert.equal(gatewayOption(false), false));

test("a node gets images if its agent says so", async () => {
  const older = agent("older"), newer = agent("newer", 1);
  assert.equal(await nodeMirror.connect(), null);
  await nodeUp("older", older.open);
  assert.equal(await nodeMirror.connect(), null);
  await nodeUp("newer", newer.open);
  (await nodeMirror.connect("tab")).close();
  assert.equal(newer.ports.at(-1).label, "mirror");
  assert.equal(newer.ports.at(-1).tab, "tab");
  nodeDown("older");
  nodeDown("newer");
  assert.equal(await nodeMirror.connect(), null);
  for (const p of [...older.ports, ...newer.ports]) p.close();
});

test("the values of nodeMirror", () => {
  assert.equal(nodeMirrorOption(), "fallback");
  assert.equal(nodeMirrorOption("first"), "first");
  assert.equal(nodeMirrorOption(false), false);
  assert.throws(() => nodeMirrorOption(true), TypeError);
});
