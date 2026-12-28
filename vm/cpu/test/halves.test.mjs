// SPDX-License-Identifier: MIT
// The instructions with halves that the JIT has code for: the same bits as from the interpreter, on numbers
// that are hard to round. They are next to the middle of two halves, subnormal, or as large as they can be.
//
//   QEMU=1 N=100000 SEED=2 FPCR=16777216 node --test halves.test.mjs
//
// QEMU: the numbers of qemu-aarch64 instead of those of the interpreter. FPCR: only with this one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";
import { rng } from "./difftest.mjs";

const bin = path.join(import.meta.dirname, "bin/halves"), wasm = process.env.A64_WASM || path.join(import.meta.dirname, "../../dist/a64-cpu.wasm");
const n = +(process.env.N ?? 3000), rnd = rng(+(process.env.SEED ?? 1));
// the numbers of halves.c
const names = ["fmla 8h", "fmls 8h", "fmla 4h", "fmls 4h", "fmla 8h, h[0]", "fmls 8h, h[3]", "fmla 4h, h[6]", "fmul 8h, h[5]", "fmul 4h, h[2]", "fadd 8h", "fsub 8h", "fabd 8h",
  "fmul 8h", "fdiv 8h", "fadd 4h", "fdiv 4h", "fcvtl", "fcvtl2", "fcvt s, h", "fcvtn", "fcvtn2", "fcvt h, s"];
const FROM_SINGLES = 19;

const value = (h) => (h & 0x8000 ? -1 : 1) * (h & 0x7c00 ? (1024 + (h & 1023)) * 2 ** ((h >> 10 & 31) - 25) : (h & 1023) * 2 ** -24);
// the bits of a number that is a half
const bits = (v) => {
  const e = Math.max(-14, Math.floor(Math.log2(Math.abs(v)))), digits = Math.abs(v) * 2 ** (10 - e);
  return (v < 0 ? 0x8000 : 0) | (digits < 1024 ? digits : ((e + 15) << 10) + digits - 1024);
};
const sign = () => rnd() & 0x8000, between = (lo, hi) => lo + rnd() % (hi - lo + 1);
const half = (lo, hi) => sign() | between(lo, hi) << 10 | rnd() & 1023;
const special = [0, 0x8000, 1, 0x8001, 0x3ff, 0x400, 0x7bff, 0xfbff, 0x3c00, 0xbc00, 0x7c00, 0xfc00, 0x7e00, 0x7d00];

// a, n and m, whose product is next to half of the last digit of a: 1 + i / 1024 and the half next to 1 / it
function middle() {
  const e = between(3, 28), i = rnd() % 1024, x = 1 + i / 1024, y = i ? Math.round(2048 / x) / 2048 : 1;
  const product = e - 15 - between(10, 12), en = between(-12, 12), em = product - en;
  if (em < -13 || em > 14) return [half(5, 20), half(5, 20), half(5, 20)];
  return [sign() | e << 10 | rnd() & 1023, sign() ^ bits(x * 2 ** en), bits(y * 2 ** em)];
}
function halves() {
  const out = new Uint8Array(48 * n), dv = new DataView(out.buffer);
  for (let i = 0; i < n; i++) for (let l = 0, kind = rnd() % 8; l < 8; l++) {
    let v = [half(0, 26), half(0, 22), half(0, 22)];
    if (kind < 3 && rnd() & 1) v = middle();
    if (kind === 3) v = [half(0, 3), half(0, 12), half(0, 12)];
    if (kind === 4 && !(rnd() % 16)) v = v.map(() => special[rnd() % special.length]);
    v.forEach((h, k) => dv.setUint16(48 * i + 16 * k + 2 * l, h, true));
  }
  return out;
}
// singles in V2: halves, the middle of two, next to it, and ones that are too small or too large
function singles() {
  const out = new Uint8Array(48 * n), dv = new DataView(out.buffer), large = [0x477fe000, 0x477fefff, 0x477ff000, 0x47800000, 0x7f7fffff, 0x7f800000, 0x7fc00000, 0x7fa00000];
  for (let i = 0; i < 4 * n; i++) {
    const at = 48 * (i >> 2) + 32 + 4 * (i & 3);
    dv.setFloat32(at, value(half(0, 30)), true);
    const u = dv.getUint32(at, true);
    const all = [u, u + 0xfff, u + 0x1000, u + 0x1001, u + (rnd() & 0x1fff), sign() * 0x10000 + between(90, 114) * 2 ** 23 + (rnd() & 0x7fffff), sign() * 0x10000 + large[rnd() % 8]];
    dv.setUint32(at, all[rnd() % (rnd() % 64 ? 6 : 7)], true);
  }
  return out;
}

async function run(op, fpcr, input, opts) {
  const k = new Kernel(await loadCPU(wasm, 64 << 20, opts));
  const r = runProgram(k, new Uint8Array(fs.readFileSync(bin)), ["halves", String(op), String(fpcr)], { stdin: input });
  assert.equal(r.r, "exit", r.killed);
  return Buffer.concat(k.outBytes);
}

// the default, flush to zero, the same for halves, and the default NaN
for (const fpcr of process.env.FPCR ? [+process.env.FPCR] : [0, 1 << 24, 1 << 19, 1 << 25]) test(`halves, FPCR ${fpcr.toString(16)}: the modules round like the interpreter`, async () => {
  const input = [halves(), singles()], hex = (b, at) => Buffer.from(b.subarray(at, at + 16)).toString("hex");
  for (const [op, name] of names.entries()) {
    const data = input[+(op >= FROM_SINGLES)];
    const want = process.env.QEMU ? execFileSync("qemu-aarch64", ["-cpu", "cortex-a76", bin, String(op), String(fpcr)], { input: data, maxBuffer: 1 << 28 }) : await run(op, fpcr, data, { jit: false });
    const have = await run(op, fpcr, data, { forceJit: true });
    assert.equal(have.length, 16 * n);
    for (let i = 0; i < n; i++) if (hex(have, 16 * i) !== hex(want, 16 * i)) assert.fail(`${name}: ${[0, 16, 32].map((o) => hex(data, 48 * i + o)).join(" ")} is ${hex(have, 16 * i)}, not ${hex(want, 16 * i)}`);
  }
});
