// node --test ntab/vmnode.test.mjs: how a node tells that it is Ready. The worker of its machine is played here;
// e2e/node.cjs has a real node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeVM } from "./vmnode.ts";

globalThis.location ??= { href: "http://localhost/" };

function start() {
  const worker = { postMessage() {}, terminate() {} };
  const node = nodeVM({
    vm: { workerURL: "w", kernelURL: "k", severalURL: "s", cpuURL: "c", initURL: "i", images: undefined, spawn: () => worker },
    image: "node", token: "", info: { name: "node-1", ip: "100.80.0.2", caHash: "x" },
    uplink: new MessageChannel().port1, onChannel() {}, log() {},
  });
  return { node, says: (data) => worker.onmessage({ data }) };
}

test("a node is Ready once its agent says so", async () => {
  const { node, says } = start();
  says({ type: "console", data: "node-1 is " });
  assert.equal(node.ready, false);
  says({ type: "console", data: "Ready\n" });
  assert.equal(node.ready, true);
  await node.whenReady;
});

test("the line of the agent is in front of a lot of other output", async () => {
  const { node, says } = start();
  says({ type: "console", data: `node-1 is Ready\n${"kubelet: ...\n".repeat(200)}` });
  assert.equal(node.ready, true);
  await node.whenReady;
});

test("a node that ends before it is Ready", async () => {
  const failed = start(), removed = start();
  failed.says({ type: "error", message: "no image" });
  await assert.rejects(failed.node.whenReady, /^Error: node-1 ended: no image$/);
  removed.node.close();
  await assert.rejects(removed.node.whenReady, /^Error: node-1 ended: it was removed$/);
});
