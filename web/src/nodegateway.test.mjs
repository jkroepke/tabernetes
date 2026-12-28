// node --test web/src/nodegateway.test.mjs: the list of the nodes that are gateways, with MessagePorts in
// place of data channels. e2e/nodegateway.cjs has the agent of a node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Gateway, gatewayOption } from "./gateway.js";
import { HELLO, PortSocket, nodeDown, nodeGateway, nodeUp } from "./nodegateway.js";

const DNS = 7;

// an agent: it answers hello, and DNS with its name
function agent(name) {
  const ports = [];
  const open = async (tab) => {
    const { port1, port2 } = new MessageChannel();
    port1.tab = tab;
    ports.push(port1);
    port1.onmessage = ({ data }) => {
      if (data === null) { port1.close(); return; }
      const b = new Uint8Array(data);
      if (b[0] === HELLO) port1.postMessage(data);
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
  await sleep(1001); // PAUSE of gateway.js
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
