import { test } from "node:test";
import assert from "node:assert/strict";
import { controlPlane, measure } from "./usage.js";

test("the time in Go, once for a call in a call", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const go = { depth: 0, _resume() { now += 10; if (!this.depth++) this._resume(); } };
  measure(go);
  const before = controlPlane().cpu;
  go._resume();
  const ms = (controlPlane().cpu - before) * 1000;
  assert.equal(Math.round(ms), 20);
});
