// SPDX-License-Identifier: MIT
// Random programs end in the same state, whatever runs them. More of them, or a longer one: fuzz.mjs.
import assert from "node:assert";
import { test } from "node:test";
import { fuzz } from "./fuzz.mjs";
import { EV } from "./a64user.mjs";

for (const seed of [1, 2, 3]) test(`random program ${seed}: the interpreter and the modules agree`, async () => {
  const r = await fuzz(seed);
  assert.deepEqual(r.differences, []);
  assert.equal(r.ended, EV.SYSCALL);
  assert(r.instructions > 150000 && r.faults > 500 && r.modules > 500, `${r.instructions} instructions, ${r.faults} faults, ${r.modules} modules`);
});
