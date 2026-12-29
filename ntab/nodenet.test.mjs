// node --test ntab/nodenet.test.mjs: the VXLAN packets of flannel. e2e/nodes.cjs has the network of a node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { unpacked } from "./nodenet.ts";

test("the IP packet in a VXLAN packet", () => {
  const inner = Uint8Array.from([0x45, 0, 0, 21, 0, 0, 0, 0, 64, 17, 0, 0, 10, 244, 1, 4, 10, 244, 2, 7, 42]);
  const p = new Uint8Array(20 + 8 + 8 + 14 + inner.length), v = new DataView(p.buffer);
  p[0] = 0x45;
  p[6] = 0x40; // do not fragment
  p[9] = 17;
  v.setUint16(22, 8472);
  p[28] = 8; // there is a VNI
  p[34] = 1;
  v.setUint16(48, 0x0800);
  p.set(inner, 50);
  assert.deepEqual(unpacked(p), inner);
  const other = (change) => { const b = p.slice(); change(b); return unpacked(b); };
  assert.equal(other((b) => { b[9] = 6; }), null, "TCP");
  assert.equal(other((b) => { b[23]++; }), null, "another port");
  assert.equal(other((b) => { b[6] = 0x20; }), null, "a fragment");
  assert.equal(other((b) => { b[7] = 1; }), null, "a later fragment");
  assert.equal(other((b) => { b[48] = 0x86; }), null, "no IPv4");
  assert.equal(other((b) => { b[28] = 0; }), null, "no VNI");
  assert.equal(other((b) => { b[34] = 2; }), null, "another VNI");
  assert.equal(unpacked(p.subarray(0, 60)), null, "too short");
});
