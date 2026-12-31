#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Small functions at random addresses that jump to and call each other, while a kernel changes what is there: it maps
// other pages, takes pages or the right to run them away, writes code, goes to one of 18 address spaces (more than the
// CPU keeps), flushes, and sets FPCR. After every system call and fault the modules must have the registers of the
// interpreter. This is for the cells of the exits (`next_module`, TARGETS in ../src/jit.rs): one that is used after its
// target changed runs the code of before.
//
//   jumps.mjs [--seed 1] [--count 1] [--turns 300]
import { createHash } from "node:crypto";
import path from "node:path";
import { rng } from "./difftest.mjs";
import { loadCPU, REGS, EV, PTE } from "./a64user.mjs";

const PAGES = 40, COPIES = 3, SPACES = 18, JUMPS = 600, EXITS = 40;
const DATA = 0x7e00_0000_0000, EXIT = 0x6666_0000_0000 + 123 * 4, RETURN = 0x6666_0000_0000 + 200 * 4;
const RET = 0xd65f03c0, SVC = 0xd4000001;
// x2 goes along a list of targets, x3 is the end of a list of return addresses
const LOAD = 0xf8408441, BR = 0xd61f0020, BLR = 0xd63f0020, PUSH = 0xf800847e, POP = 0xf85f8c7e; // ldr x1, [x2], 8; br x1; blr x1; str x30, [x3], 8; ldr x30, [x3, -8]!

// Where the functions are, two in each page. Many share an entry of TARGETS, and some have the same low 32 bits.
function plan(seed) {
  const next = rng(seed), rnd = (n) => next() % n, pick = (list) => list[rnd(list.length)];
  const entries = Array.from({ length: 6 }, () => rnd(4096)), lows = Array.from({ length: 4 }, () => rnd(2 ** 20)), pages = [];
  while (pages.length < PAGES) {
    const page = (1 + rnd(0x7000)) * 2 ** 20 + (rnd(3) ? rnd(2 ** 20) : pick(lows)), entry = rnd(5) ? pick(entries) : rnd(4096);
    // `target_of`: bits 2 to 13 of the address, xor the number of the page
    const bits = Math.floor(page / 4) % 4096, at = (entry ^ bits) & 1023;
    if ((bits >> 10 ^ page % 4) !== entry >> 10 || at > 960 || pages.some((p) => p.page === page)) continue;
    pages.push({ page, va: page * 4096, at: [at, at >= 480 ? rnd(400) : at + 40 + rnd(400)], kinds: [rnd(9), rnd(7)] });
  }
  return pages;
}

function code(rnd, { at, kinds }, which) {
  const add = () => (0x91000000 | rnd(4096) << 10) >>> 0, mix = () => [0x8b001400, add()];         // add x0, x0, #imm; add x0, x0, x0, lsl 5
  const near = (0x94000000 | (at[1 - which] - at[which] - 3) & 0x3ffffff) >>> 0;                      // bl to the other function of the page
  return [
    () => [...mix(), LOAD, BR],
    () => [...mix(), LOAD, BR],
    () => [...mix(), PUSH, LOAD, BLR, add(), POP, RET],
    () => [...mix(), PUSH, LOAD, BLR, add(), POP, LOAD, BR],
    () => [...mix(), RET],                                                                              // small enough for the place of its call
    () => [...mix(), 0xaa1e03e9, 0xd61f0120],                                                           // mov x9, x30; br x9
    () => [0x1e610800, 0x1e622800, ...mix(), LOAD, BR],                                                 // fmul, fadd: modules know FPCR
    () => [...mix(), PUSH, near, add(), POP, RET],
    () => [PUSH, ...mix(), LOAD, BLR, LOAD, BLR, 0x1e611800, 0x1e622800, add(), POP, RET],
  ][kinds[which]]();
}

async function run(wasm, seed, turns, { config = [], small = false, opts }) {
  const cpu = await loadCPU(wasm, 192 << 20, opts), { u32, x, dv } = cpu, pages = plan(seed), log = [];
  for (const [key, value] of config) x.a64_jit_config(key, value);
  const next = rng(seed ^ 0x5555), rnd = (n) => next() % n, pick = (list) => list[rnd(list.length)], budget = rng(seed + 5);
  let free = cpu.end, asid = 1;
  const alloc = () => (free += 4096) - 4096, regs = alloc();
  const entry = (space, va) => {                                                                        // the last level of the page table
    for (let table = space.pgd, shift = 39; ; shift -= 9) {
      const e = (table + Math.floor(va / 2 ** shift) % 512 * 8) >> 2;
      if (shift === 12) return e;
      if (!(u32[e] & PTE.P)) u32[e] = alloc() | PTE.P;
      table = (u32[e] & ~4095) >>> 0;
    }
  };
  const write = (pa, page) => { for (const i of [0, 1]) u32.set(code(rnd, page, i), (pa >> 2) + page.at[i]); };
  // the same functions with other numbers in them
  for (const page of pages) page.copies = Array.from({ length: COPIES }, () => { const pa = alloc(); write(pa, page); return pa; });
  const end = alloc(), data = Array.from({ length: 16 }, alloc), RX = PTE.P | PTE.X | PTE.A, RW = PTE.P | PTE.W | PTE.A | PTE.D;
  u32.set([SVC, LOAD, BR], (end >> 2) + 123); u32.set([LOAD, BR], (end >> 2) + 200);
  // a program that returned more often than it called goes on at RETURN
  for (let i = 1024; i < 4096; i++) dv.setBigUint64(data[i >> 9] + (i & 511) * 8, BigInt(RETURN), true);
  const spaces = Array.from({ length: SPACES }, () => {
    const space = { pgd: alloc(), asid: asid++ };
    data.forEach((pa, i) => { u32[entry(space, DATA + i * 4096)] = pa | RW; });
    u32[entry(space, EXIT)] = end | RX;
    for (const page of pages) if (rnd(8)) u32[entry(space, page.va)] = pick(page.copies) | RX;
    return space;
  });
  let now = spaces[0];
  x.a64_code_changed(cpu.end, free);
  x.a64_set_space(now.pgd, now.asid);
  const reg = (n) => dv.getBigUint64(regs + n * 8, true), set = (n, value) => dv.setBigUint64(regs + n * 8, BigInt(value), true);
  for (let i = 0; i < 31; i++) set(i, 0);
  [1 / 3, 0.7, 0.123456789].forEach((value, i) => dv.setFloat64(regs + REGS.v + i * 16, value, true));

  // the targets of the next turn: few or many different ones, then the way out
  const targets = pages.flatMap((page) => page.at.map((at) => page.va + at * 4));
  let some = Array.from({ length: 24 }, () => pick(targets));
  const turn = () => {
    if (!rnd(6)) some = Array.from({ length: pick([4, 12, 40]) }, () => pick(targets));
    for (let i = 0; i < JUMPS + EXITS; i++) dv.setBigUint64(data[i >> 9] + (i & 511) * 8, BigInt(i < JUMPS ? pick(rnd(200) ? some : targets) : EXIT), true);
    set(2, DATA); set(3, DATA + 8 * 4096); set(30, RETURN);
  };
  const flush = (space, page) => x.a64_flush_range(space.asid, BigInt(page.va), BigInt(page.va + 4096));
  const change = () => {
    const space = rnd(3) ? now : pick(spaces), va = pick(some), page = pages.find((p) => va >= p.va && va < p.va + 4096), e = entry(space, page.va), what = rnd(24);
    if (what < 6) { now = rnd(2) ? pick(spaces) : spaces[rnd(3)]; x.a64_set_space(now.pgd, now.asid); }
    else if (what < 10) { u32[e] = pick(page.copies) | RX; flush(space, page); }
    else if (what < 12) { u32[e] = 0; flush(space, page); }
    else if (what < 14) { u32[e] &= ~PTE.X; flush(space, page); }
    else if (what < 17) { const pa = pick(page.copies); write(pa, page); x.a64_code_changed(pa, pa + 4096); }
    else if (what < 20) dv.setUint32(regs + REGS.fpcr, pick([0, 0, 1 << 22, 2 << 22, 3 << 22, 1 << 24]), true); // the ways to round, flush to zero
    else if (what < 21) x.a64_flush_asid(space.asid);
    else if (what < 22) { if (!rnd(4)) x.a64_flush_all(); }
    else if (what < 23) { x.a64_flush_asid(space.asid); if (space !== now) space.asid = asid++; }
  };
  turn();
  dv.setBigUint64(regs + REGS.pc, BigInt(RETURN), true);
  let faults = 0, left = turns;
  const state = createHash("sha256");
  for (let n = 0; left; ) {
    const ev = x.a64_run(regs, small ? 1 + budget() % 300 : 1e6, 0), va = Number(dv.getBigUint64(cpu.info + 8, true));
    if (ev === EV.BUDGET && n++ < (small ? 1e6 : 100)) continue;
    state.update(cpu.u8.subarray(regs, regs + REGS.size));
    log.push(`${ev} at ${reg(32).toString(16)}, x0 ${reg(0).toString(16)}, ${cpu.icount} instructions, ${state.copy().digest("hex").slice(0, 16)}`);
    if (ev === EV.SYSCALL) { left--; n = 0; for (let i = rnd(4); i > 0; i--) change(); turn(); continue; }
    const page = pages.find((p) => va >= p.va && va < p.va + 4096);
    if (ev !== EV.FAULT || dv.getUint32(cpu.info + 4, true) !== 2 || !page) break;
    faults++;
    u32[entry(now, page.va)] = pick(page.copies) | RX;
    if (rnd(2)) flush(now, page);
    if (!rnd(3)) change();
  }
  return { log, faults, left, modules: cpu.modules, joins: x.a64_jit_stat(30), instructions: cpu.icount };
}

const WAYS = {
  "modules": { opts: { forceJit: true } },
  "modules, small budgets": { small: true, opts: { forceJit: true } },
  "modules without tail calls": { config: [[13, 0]], opts: { forceJit: true } },
  "modules that do not call each other": { config: [[3, 0]], opts: { forceJit: true } },
  "joined pages": { opts: { forceJit: true, ahead: 1, join: 3 } },
  "joined pages that come late, tables by the last bits": { opts: { forceJit: true, ahead: 5, join: 2, full: 0 } },
  "joined pages, small budgets": { small: true, opts: { forceJit: true, ahead: 2, join: 5, full: 0 } },
  "joined pages without tail calls": { config: [[13, 0]], opts: { forceJit: true, ahead: 1, join: 3 } },
  "joined pages and the interpreter": { opts: { threshold: 1500, ahead: 3, join: 2 } },
  "both": { opts: { threshold: 1500 } },
};

// Runs the functions of a seed in every way. differences: the first place that is not as in the interpreter.
export async function jumps(seed, { wasm = process.env.A64_WASM || path.join(import.meta.dirname, "../../dist/a64-cpu.wasm"), turns = 300 } = {}) {
  const want = await run(wasm, seed, turns, { opts: { jit: false } }), differences = [];
  if (want.left) differences.push(`the interpreter: ${want.log.at(-1)}`);
  let modules = 0, joins = 0;
  for (const [name, way] of Object.entries(WAYS)) {
    const got = await run(wasm, seed, turns, way), at = Array.from({ length: Math.max(got.log.length, want.log.length) }, (_, i) => i).find((i) => got.log[i] !== want.log[i]);
    if (at !== undefined) differences.push(`${name}: ${got.log[at]}; not ${want.log[at]} (${at} of ${want.log.length})`);
    modules = Math.max(modules, got.modules);
    joins += got.joins;
  }
  return { differences, modules, joins, faults: want.faults, instructions: want.instructions };
}

if (process.argv[1] === import.meta.filename) {
  const arg = (name, def) => { const i = process.argv.indexOf("--" + name); return i < 0 ? def : +process.argv[i + 1]; };
  const first = arg("seed", 1);
  let bad = 0;
  for (let seed = first; seed < first + arg("count", 1); seed++) {
    const r = await jumps(seed, { turns: arg("turns", undefined) });
    console.log(`seed ${seed}: ${r.instructions} instructions, ${r.faults} faults, ${r.modules} modules, ${r.joins} joins, ${r.differences.length} differences`);
    for (const d of r.differences) console.log("  " + d);
    bad += r.differences.length;
  }
  process.exit(bad ? 1 : 0);
}
