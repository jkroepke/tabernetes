// SPDX-License-Identifier: MIT
// Jumps between pages that a kernel changes meanwhile. More of them: jumps.mjs.
import assert from "node:assert";
import { test } from "node:test";
import { jumps } from "./jumps.mjs";

for (const seed of [1, 2, 3, 4]) test(`functions in pages that change ${seed}: the interpreter and the modules agree`, async () => {
  const r = await jumps(seed);
  assert.deepEqual(r.differences, []);
  assert(r.instructions > 500000 && r.faults > 50 && r.modules > 300 && r.joins > 100, `${r.instructions} instructions, ${r.faults} faults, ${r.modules} modules, ${r.joins} joins`);
});
