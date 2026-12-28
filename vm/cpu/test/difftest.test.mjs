// SPDX-License-Identifier: MIT
// A fixed subset of the differential test: the cases and the results of qemu-aarch64 8.2
// are in difftest.ref (node test/difftest.mjs --n 30 --seed 1 --write-ref test/difftest.ref).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { encode, runOurs } from "./difftest.mjs";

const dir = import.meta.dirname;

test("instructions give the state that qemu-aarch64 gives", async () => {
  const cases = fs.readFileSync(path.join(dir, "difftest.ref"), "utf8").trim().split("\n").map((l) => {
    const [cls, insn, flags, seed, want] = l.split(" ");
    return { cls, insn: parseInt(insn, 16), flags: parseInt(flags, 16), seed: BigInt("0x" + seed), want };
  });
  for (const opts of [{ jit: false }, { forceJit: true }]) {
    const out = (await runOurs(encode(cases), [], undefined, opts)).out.trim().split("\n");
    assert.equal(out.length, cases.length);
    const bad = cases.filter((c, i) => out[i] !== c.want).map((c) => `${c.cls} ${c.insn.toString(16).padStart(8, "0")} flags ${c.flags.toString(16)} seed ${c.seed.toString(16)}`);
    assert.deepEqual(bad, []);
  }
});
