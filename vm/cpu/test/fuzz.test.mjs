// SPDX-License-Identifier: MIT
// Random programs end in the same state, whatever runs them. More of them, or a longer one: fuzz.mjs.
import assert from "node:assert";
import { test } from "node:test";
import { fuzz } from "./fuzz.mjs";
import { EV } from "./a64user.mjs";

// the last two compute with floats most of the time, one of them with flush to zero
for (const [seed, options, faults] of [[1, { floats: 0 }, 500], [2, { floats: 0 }, 500], [3, { floats: 0 }, 500], [4, { steps: 1000, floats: 90 }, 500], [5, { steps: 1000, floats: 90, flush: 1 }, 500]]) test(`random program ${seed}: the interpreter and the modules agree`, async () => {
  const r = await fuzz(seed, options);
  assert.deepEqual(r.differences, []);
  assert.equal(r.ended, EV.SYSCALL);
  assert(r.instructions > 150000 && r.faults > faults && r.modules > 500, `${r.instructions} instructions, ${r.faults} faults, ${r.modules} modules`);
});
