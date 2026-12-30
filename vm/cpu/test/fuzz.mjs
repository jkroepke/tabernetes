#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Random programs that must end in the same state, whatever runs them: the handlers one at a time, the loop
// of the interpreter with and without joined instructions, or modules, each also with budgets so small that
// it stops at every place. difftest.mjs compares single instructions with QEMU; this one needs no reference
// and finds what goes wrong from one instruction to the next: joined instructions, conditions that a module
// or the loop evaluates without the flags, jumps into the middle of something, faults, the way from the
// interpreter to a module and back.
//
//   fuzz.mjs [--seed 1] [--count 1] [--steps 40000] [--floats 2] [--rounds 0] [--flush 1] [--arrays 4] [--far 0]
//
// --floats: how many percent of the steps compute with floats. --rounds: the same for rounds of AES and GHASH. --flush: with flush to zero, and with numbers
// next to the smallest normal one. --arrays: how many of 1000 steps are loops over arrays. --far: how many of 1000 steps
// call functions in other pages, which call and jump on through a table (jumps.mjs has pages that change meanwhile).
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { generate, rng } from "./difftest.mjs";
import { loadCPU, Kernel, EV, REGS } from "./a64user.mjs";

const dir = import.meta.dirname;
const CODE = 0x100000, DATA = 0x8000000, DATA_SIZE = 1 << 18, CALLS = 0x9000000;
// registers that a program does not write: the middle of its data, the rounds that are left, and the turns of a loop
const BASE = 28, ROUNDS = 27, TURNS = 26;
// the functions in other pages: how many pages, how many targets the table has, and the end of the list of return addresses
const PAGES = 48, TARGETS = 64, FRAME = 29;

// the code of a real program: which instructions follow each other there is what the joined ones were made for
const code = (() => {
  const elf = fs.readFileSync(process.env.BUSYBOX || path.join(dir, "bin/busybox")), phoff = Number(elf.readBigUInt64LE(32));
  for (let i = 0; i < elf.readUInt16LE(56); i++) {
    const p = phoff + i * elf.readUInt16LE(54);
    if (elf.readUInt32LE(p) === 1 && elf.readUInt32LE(p + 4) & 1) {
      const from = Number(elf.readBigUInt64LE(p + 8)), size = Number(elf.readBigUInt64LE(p + 32));
      return new Uint32Array(Uint8Array.from(elf.subarray(from, from + size)).buffer, 0, size >> 2);
    }
  }
})();

// the kinds of the instructions that the interpreter runs in one step
const JOINED = [...fs.readFileSync(path.join(dir, "../src/seqs.rs"), "utf8").matchAll(/^\s+S\d+: \d ([A-Z][^,]*),$/gm)].map(([, kinds]) => kinds.split(" "));

// what cannot stand anywhere in a program: jumps (jump() makes them), and what the state cannot compare; crypto() has the others
const NOT = /^(exclusive|br|b|bcond|cbz|tbz|aes|sha2|sha3|sha512|sha512su0|mrs)$/;
const VECTORS = /^(v3|s3|v2|s2|across|pairwise|vshift|sshift|vcvt|scvt|vindexed|sindexed|copy|tbl|fccmp|fcvt|fp1|fp2)/;
const INTEGER = /^(addsub|logic|movw|bitfield|extr|adr|adc|ccmp|csel|dp|mul|ldst|ldapr|ldapur|v_ldst|hint|msr_nzcv|ld_literal)/;

// The words of a program: three rounds through `count` steps of one to four instructions each.
export function program(seed, count = 40000, share = 2, flush = 0, crypt = 0, arrays = 4, far = 0) {
  const next = rng(Math.imul(seed, 7919) + 13), rnd = (n) => next() % n, pick = (list) => list[rnd(list.length)];
  const all = generate(120, seed).filter((c) => !NOT.test(c.cls) && !((c.flags >>> 20) & 31));      // FPCR stays 0
  const integer = generate(480, seed + 1).filter((c) => INTEGER.test(c.cls)), vectors = all.filter((c) => VECTORS.test(c.cls)), together = all.filter((c) => /^(v3|v2|across|vshift|vcvt|vindexed|tbl)/.test(c.cls));

  const reg = () => rnd(26), any = () => (rnd(12) ? reg() : 31), vec = () => rnd(32);
  const other = (...not) => { let r = reg(); while (not.includes(r)) r = reg(); return r; };
  const rd = (r) => r, rn = (r) => r * 2 ** 5, ra = (r) => r * 2 ** 10, rm = (r) => r * 2 ** 16;
  const sf = () => rnd(2) * 2 ** 31, cond = () => rnd(16) * 2 ** 12, imm12 = (n) => rnd(n) * 2 ** 10;
  const movz = (r, v) => 0xd2800000 + v * 32 + rd(r);
  // a register with an address in the data: a multiple of 16, or now and then any
  const point = (r, odd = false) => 0x91000000 + (odd ? rnd(4096) : rnd(256) * 16) * 2 ** 10 + rn(BASE) + rd(r);

  // jumps over the next one to three steps: where that is, is known at the end
  const OVER = 3;
  const jump = () => {
    const over = 1 + rnd(OVER), kind = rnd(10);
    if (kind < 5) return [{ op: 0x54000000 + rnd(16), unit: 32, over }];                               // b.cond
    if (kind < 7) return [{ op: sf() + pick([0x34000000, 0x35000000]) + reg(), unit: 32, over }];      // cbz, cbnz
    if (kind < 8) return [{ op: sf() + pick([0x36000000, 0x37000000]) + rnd(32) * 2 ** 19 + reg(), unit: 32, over }]; // tbz, tbnz
    if (kind < 9) return [{ op: pick([0x14000000, 0x94000000]), unit: 1, over }];                      // b, bl
    const r = reg();
    if (rnd(2)) return [{ op: 0x10000000 + rd(r), unit: 32, over }, pick([0xd65f0000, 0xd61f0000, 0xd63f0000]) + rn(r)]; // adr; ret, br, blr
    return [{ op: 0x10000000 + 30, unit: 32, over }, 0x91000000 + rnd(256) * 2 ** 14 + rn(BASE) + 31, 0xa9bf7800 + rn(31) + reg(), // the end of a function:
      0xa8c17800 + rn(31) + other(30), ...(rnd(2) ? [0x910043ff] : []), 0xd65f03c0];                   // stp x, x30, [sp, -16]!; ldp x, x30, [sp], 16; add sp; ret
  };

  // a comparison and up to three instructions that read its flags
  const comparison = () => {
    const wide = sf(), out = [wide + pick([
      () => 0x6b00001f + rm(reg()) + rn(reg()), () => 0x7100001f + imm12(4096) + rnd(2) * 2 ** 22 + rn(reg()), () => 0x3100001f + imm12(4096) + rn(reg()),
      () => 0x2b00001f + rm(reg()) + rn(reg()), () => 0x6a00001f + rm(reg()) + rn(reg()), () => 0x7200001f + rnd(32) * 2 ** 16 + rnd(31) * 2 ** 10 + rn(reg()),
      () => 0x7a400800 + rm(rnd(32)) + cond() + rn(reg()) + rnd(16), () => 0x3a400000 + rm(reg()) + cond() + rn(reg()) + rnd(16),
      () => 0x6b20001f + rm(reg()) + rnd(8) * 2 ** 13 + imm12(5) + rn(reg()),
    ])()];
    for (let i = rnd(4); i > 0; i--) {
      out.push(pick([
        () => 0x1a9f07e0 + rnd(14) * 2 ** 12, () => 0x1a800000 + rm(reg()) + cond() + rn(reg()), () => 0x5a800400 + rm(reg()) + cond() + rn(reg()),
        () => 0x1a800400 + rm(reg()) + cond() + rn(reg()), () => 0x5a800000 + rm(reg()) + cond() + rn(reg()),
        () => 0x1a000000 + rm(reg()) + rn(reg()), () => 0x7a000000 + rm(reg()) + rn(reg()), () => 0x5a000000 + rm(reg()) + rn(reg()), () => 0x3a000000 + rm(reg()) + rn(reg()),
        () => 0xd53b4200 - wide,                                                                       // mrs nzcv
      ])() + wide + reg());
    }
    return out;
  };

  // the plain forms of the instructions that programs are made of: a random encoding rarely is one of them
  const LOGIC = [0x0a000000, 0x0a200000, 0x2a000000, 0x2a200000, 0x4a000000, 0x4a200000, 0x6a000000, 0x6a200000], ADD = [0x0b000000, 0x2b000000, 0x4b000000, 0x6b000000];
  const three = (op) => sf() + op + rm(any()) + rn(any()) + any();
  const at = (f) => { const b = reg(); return [point(b, !rnd(8)), ...f(b)]; };
  const plain = () => pick([
    () => [sf() + 0x2a0003e0 + rm(any()) + any()], () => [sf() + 0x2a0003e0 + rm(any()) + any()],     // mov
    () => [three(pick(ADD))], () => [three(pick(ADD))], () => [three(pick(LOGIC))], () => [three(pick(LOGIC))],
    () => [three(pick([...ADD, ...LOGIC])) + rnd(3) * 2 ** 22 + imm12(32)],                            // with a shift
    () => [0x93407c00 + rn(any()) + any()], () => [0xd53bd040 + any()],                                // sxtw; mrs tpidr_el0
    () => [pick([0x92400000, 0x12000000]) + imm12(12) + rn(any()) + any()],                            // and with a mask
    () => [pick([0xd2800000, 0x92800000, 0xf2800000]) + rnd(4) * 2 ** 21 + rnd(65536) * 32 + any()], () => [movz(any(), rnd(65536))],
    () => [0xb20003e0 + rnd(2) * 2 ** 22 + rnd(64) * 2 ** 16 + imm12(60) + any()], () => [0x320003e0 + rnd(32) * 2 ** 16 + imm12(31) + any()], // mov of a mask
    ...Array(2).fill(() => at((b) => [pick([0xf9400000, 0xb9400000, 0x79400000, 0x39400000, 0xf9000000, 0xb9000000, 0x79000000, 0x39000000]) + imm12(200) + rn(b) + any()])),
    () => at((b) => [pick([0x3dc00000, 0x3d800000, 0xfd400000, 0xfd000000, 0xbd400000, 0xbd000000]) + imm12(100) + rn(b) + any()]),
    () => at((b) => {                                                                                  // register offsets: lsl, uxtw, sxtw, also with a shift
      const m = other(b);
      return [movz(m, rnd(400)), pick([0xf8600800, 0xb8600800, 0x78600800, 0x38600800, 0xf8200800, 0xb8200800, 0x78200800, 0x38200800, 0xb8a00800, 0x78a00800, 0x38a00800, 0x78e00800, 0x38e00800])
        + pick([2, 3, 6, 7]) * 2 ** 13 + rnd(2) * 2 ** 12 + rm(m) + rn(b) + any()];
    }),
    () => at((b) => {                                                                                  // pairs
      const x = other(b), y = other(b, x);
      return [pick([0xa9400000, 0xa9000000, 0xa8c00000, 0xa9800000, 0xa9c00000, 0xa8800000, 0x29400000, 0x29000000, 0x28c00000, 0x29800000]) + rnd(128) * 2 ** 15 + ra(y) + rn(b) + x];
    }),
    () => at((b) => [pick([0xf8400000, 0xf8000000, 0xb8400000, 0xb8000000, 0x38400000, 0x38000000, 0x78400000, 0x78000000]) + pick([0, 1024, 3072]) + rnd(512) * 2 ** 12 + rn(b) + other(b)]),
    () => at((b) => [pick([0xad400000, 0xad000000, 0xacc00000, 0xad800000]) + rnd(64) * 2 ** 15 + ra(rnd(16)) + rn(b) + 16 + rnd(16)]),
  ])();

  // atomics, the vector instructions of string functions, moves between the register files
  const VECTOR = [0x4ea01c00, 0x6e201c00, 0x4e201c00, 0x6ea01c00, 0x6e208c00, 0x6e203c00, 0x6e20a400, 0x6e20ac00, 0x4ea08400, 0x4ee08400];
  const cell = (f) => { const b = reg(); return [point(b), ...f(b)]; };
  const special = () => pick([
    () => cell((b) => [0x089ffc00 + rnd(4) * 2 ** 30 + rn(b) + any()]),                                // stlr
    () => cell((b) => {                                                                                // cas, often one that finds its value
      const x = other(b), wide = rnd(2);
      return [...(rnd(2) ? [(wide ? 0xf9400000 : 0xb9400000) + rn(b) + x] : []), (wide ? 0xc8a07c00 : 0x88a07c00) + rnd(2) * 2 ** 22 + rnd(2) * 2 ** 15 + rm(x) + rn(b) + any()];
    }),
    ...Array(2).fill(() => cell((b) => [pick([0xf8200000, 0xb8200000]) + rnd(4) * 2 ** 22 + rm(any()) + rnd(9) * 2 ** 12 + rn(b) + any()])), // ldadd ... swp
    () => [pick([0x9e660000, 0x1e260000]) + rn(vec()) + any()], () => [pick([0x9e670000, 0x1e270000]) + rn(any()) + vec()], () => [pick([0x1e604000, 0x1e204000]) + rn(vec()) + vec()], // fmov
    () => [pick([0x4e083c00, 0x4e183c00, 0x0e043c00, 0x0e0c3c00, 0x0e143c00, 0x0e1c3c00]) + rn(vec()) + any()], () => [pick([0x4e081c00, 0x4e181c00, 0x4e010c00, 0x4e080c00]) + rn(any()) + vec()], // umov, ins, dup
    () => cell((b) => [pick([0x4c407000, 0x4c007000, 0x4cdf7000, 0x4c9f7000, 0x4c40a000, 0x4c00a000, 0x4cdfa000]) + rnd(4) * 2 ** 10 + rn(b) + vec()]), // ld1, st1
    () => cell((b) => { const m = other(b); return [movz(m, rnd(200)), pick([0x3ce00800, 0x3ca00800, 0xfc200800, 0xfc600800, 0xbc200800, 0xbc600800]) + pick([2, 3, 6, 7]) * 2 ** 13 + rnd(2) * 2 ** 12 + rm(m) + rn(b) + vec()]; }),
    () => cell((b) => [pick([0x3cc00000, 0x3c800000, 0xfc000000, 0xfc400000, 0xbc000000, 0xbc400000]) + pick([0, 1024, 3072]) + rnd(512) * 2 ** 12 + rn(b) + vec()]),
    () => cell((b) => [pick([0x6d000000, 0x2d000000, 0xad000000]) + pick([0, 0x800000, 0xff800000]) + pick([0, 0x400000]) + rnd(64) * 2 ** 15 + ra(rnd(16)) + rn(b) + 16 + rnd(16)]),
    () => { const m = reg(); return [0xd2f00000 + m, pick([0xab000000, 0xeb000000, 0x2b000000]) + rm(m) + rn(any()) + any()]; },
    () => [0x72000000 + rnd(32) * 2 ** 16 + imm12(31) + rn(reg()) + (rnd(2) ? 31 : any())],
    () => [three(pick([0x0ac00000, 0x2ac00000, 0x4ac00000, 0x6ac00000])) + imm12(32)],                 // logic with ror
    () => cell((b) => [pick([0xd50b7420, 0xd50b7420, 0xd50b7b20, 0xd50b7a20, 0xd50b7e20]) + b]), () => [0xd53b00e0 + any()], // dc, dczid_el0
    () => [0x0f000400 + rnd(4) * 2 ** 29 + rnd(8) * 2 ** 16 + rnd(15) * 2 ** 12 + rn(vec()) + vec()], () => [0x0f000400 + rnd(4) * 2 ** 29 + pick([0, 7]) * 2 ** 16 + pick([0, 2, 4, 6, 8, 10, 12, 13, 14, 14]) * 2 ** 12 + rn(pick([0, 31])) + vec()], // movi, shifts
    ...Array(2).fill(() => [pick(VECTOR) + rm(vec()) + rn(vec()) + vec()]),
    () => [0x4e209800 + rn(vec()) + vec()], () => [0x0f088400 + rnd(8) * 2 ** 16 + rn(vec()) + vec()], // cmeq 0, shrn
    () => [0x9b407c00 + rm(any()) + rn(any()) + any()], () => [three(pick([0x4b0003e0, 0x6b0003e0]) - rn(31)) + rnd(3) * 2 ** 22 + imm12(32)],
  ])();

  // AES, SHA and PMULL in the order of real code, which the JIT compiles as one: AESE and AESMC, a move
  // and the two halves of SHA-256, rounds of SHA-1 that go on with the result of the last ones. A few
  // registers, so that some of them are the same.
  const crypto = () => {
    const few = Array.from({ length: 4 }, vec), v = () => pick(few), [d, n, m, c] = [v(), v(), v(), v()];
    return pick([
      () => Array.from({ length: 3 }, () => { const x = v(), k = rnd(4) ? 4 : 5; return [0x4e280800 + k * 2 ** 12 + rn(v()) + x, 0x4e280800 + (k + 2) * 2 ** 12 + rn(rnd(8) ? x : v()) + x]; }).flat(),
      () => Array.from({ length: 3 }, () => [0x4ea01c00 + rm(d) + rn(d) + c, ...(rnd(4) ? [] : [0x4ea01c00 + rm(v()) + rn(v()) + v()]), 0x5e004000 + rm(m) + rn(n) + d, 0x5e005000 + rm(m) + rn(rnd(8) ? c : v()) + n]).flat(),
      () => Array.from({ length: 4 }, () => [0x5e280800 + rn(d) + n, 0x5e000000 + rnd(3) * 2 ** 12 + rm(m) + rn(rnd(4) ? n : v()) + (rnd(8) ? d : v())]).flat(),
      () => Array.from({ length: 3 }, () => pick([0x5e003000, 0x5e006000, 0x5e281800, 0x5e282800, 0xce608000, 0xce608400, 0xce608800, 0xcec08000]) + rn(v()) + v()).map((w) => ((w & 0xffff0000) >>> 0 === 0x5e000000 || (w & 0xffff0000) >>> 0 === 0xce600000 ? w + rm(v()) : w)),
      () => [pick([0x0ee0e000, 0x4ee0e000]) + rm(v()) + rn(v()) + v(), pick([0x0ee0e000, 0x4ee0e000]) + rm(v()) + rn(v()) + v()],
    ])();
  };

  // Rounds of AES on a few blocks and sums of products of GHASH, one step of each after the other as in the loops of
  // OpenSSL. The JIT keeps them in a form of its own, and between them something reads or writes the registers, or faults.
  const rounds = () => {
    const base = reg(), gone = other(base), [a, b, c, k1, k2, h1, h2, d1, d2, s1, s2, s3, p1, p2, m1] = Array.from({ length: 32 }, (_, i) => i).sort(() => rnd(3) - 1), blocks = [a, b, c].slice(rnd(3));
    const eor = (d, n, m) => 0x6e201c00 + rm(m) + rn(n) + d, pmull = (d, n, m) => pick([0x0ee0e000, 0x4ee0e000]) + rm(m) + rn(n) + d, dec = rnd(3) ? 0 : 0x1000;
    const round = () => { const x = pick(blocks), op = rnd(20) ? dec : 0x1000 - dec; return [0x4e284800 + op + rn(pick([k1, k2])) + x, ...(rnd(12) ? [0x4e286800 + op + rn(x) + x] : [])]; };
    const sum = () => { const p = pick([p1, p2]), s = pick([s1, s2, s3]); return [pmull(p, pick([d1, d2]), pick([h1, h2])), ...(rnd(4) ? round() : []), eor(s, s, p)]; };
    const start = () => pmull(pick([s1, s2, s3]), pick([d1, d2]), pick([h1, h2]));
    const constant = () => [0x0f06e440 + rnd(2) * 2 ** 30 + rnd(2) * 2 ** 16 + m1, 0x5f405400 + (rnd(3) ? 56 : rnd(64)) * 2 ** 16 + rn(m1) + m1, pmull(p1, pick([s1, s2, s3]), m1)];
    // what else reads or writes them: an instruction may have one operand in a local when it takes the next one
    const own = () => pick([a, b, c, k1, h1, d1, s1, s2, p1, p2, m1].filter((r) => r !== undefined));
    const simd = () => { const { cls, insn } = pick(together); return [insn - (insn & 1023) - (cls.startsWith("v3") ? insn & 31 * 2 ** 16 : 0) + (cls.startsWith("v3") ? rm(own()) : 0) + rn(own()) + own()]; };
    const several = () => [pick([0x4c008000, 0x4c000000, 0x4c004000, 0x4c408000, 0x4c400000, 0x4c404000]) + rnd(4) * 2 ** 10 + rn(base) + own()];
    const sha = () => [pick([0xce608000, 0xce608400, 0xce608800, 0x5e004000, 0x5e005000, 0x5e006000, 0x5e000000, 0x5e002000]) + rm(own()) + rn(own()) + own()];
    const between = () => pick([
      simd, simd, simd, simd, several, several, sha, sha,
      () => [0x3dc00000 + rnd(200) * 2 ** 10 + rn(base) + pick([d1, d2, h1, k1, k2])], () => [0x3d800000 + rnd(200) * 2 ** 10 + rn(base) + pick([s1, p1, a, b, d1])],
      () => [0x3dc00000 + rn(gone) + vec()], () => [0x4ea01c00 + rm(a) + rn(a) + b], () => [eor(s1, s2, s3)], () => [eor(p1, s1, p2)], () => [eor(pick(blocks), pick(blocks), k1)],
      () => [0x6e004000 + rm(s1) + rn(s1) + s2], () => [0x4e081c00 + rn(reg()) + pick([a, b, c, d1])], () => [0x54000000 + rnd(16) + 64], constant,
    ])();
    const body = Array.from({ length: 4 + rnd(30) }, () => { const n = rnd(20); return n < 11 ? round() : n < 16 ? sum() : n < 17 ? [start()] : between(); }).flat();
    return [point(base), movz(gone, rnd(400)), start(), ...body, 0xd503201f]; // (a jump over the last one goes behind the nop)
  };

  // vector and float instructions in a row that go on with the results of each other
  const chain = () => {
    const few = Array.from({ length: 3 }, vec);
    return Array.from({ length: 3 + rnd(4) }, () => {
      const c = pick(vectors), w = fields(c.insn);
      // two of them write a general register or read one, which fields() has made a free one
      return /^(copy|fccmp|fcvt)/.test(c.cls) ? w : (w - (w & 1023) + rn(pick(few)) + pick(few)) >>> 0;
    });
  };

  // What a program computes with floats: most of its numbers are finite, some results are not, and there are loads,
  // comparisons and now and then a store between them. The JIT looks at the results of many instructions at once.
  const floats = () => {
    const few = Array.from({ length: 2 + rnd(6) }, vec), v = () => pick(few), d = rnd(3) ? 0 : 2 ** 22, scalar = rnd(2), base = reg(), gone = other(base);
    const size = () => (rnd(12) ? d : 2 ** 22 - d), whole = (t) => (t || rnd(4) ? 2 ** 30 : 0) + t, three = (op) => op + rm(v()) + rn(v()) + v(), two = (op) => op + rn(v()) + v();
    const number = () => pick([
      () => 0x0f00f400 + (d ? 0x60000000 : 0x40000000) + rnd(8) * 2 ** 16 + rnd(32) * 32 + v(), () => 0x1e201000 + size() + rnd(256) * 2 ** 13 + v(), // fmov
      () => pick([0x1e220000, 0x9e220000, 0x1e230000]) + size() + rn(any()) + v(), () => two(0x4e21d800), // scvtf, ucvtf
    ])();
    const one = () => pick([
      ...Array(scalar ? 1 : 6).fill(() => { const t = size(); return three(pick([0x0e20d400, 0x0ea0d400, 0x2e20dc00, 0x0e20cc00, 0x0ea0cc00, 0x2e20d400, 0x2ea0d400, 0x2e20fc00, 0x0e20f400, 0x0ea0f400, 0x0e20fc00, 0x0ea0fc00]) + whole(t)); }),
      () => { const t = size(); return three(pick([0x0f801000, 0x0f805000, 0x0f809000]) + pick([0x40000000, 0x50000000]) + t + rnd(2) * 2 ** 11 + (t ? 0 : rnd(2) * 2 ** 21)); },
      ...Array(scalar ? 6 : 1).fill(() => three(0x1e200800 + size() + pick([0, 0, 1, 2, 2, 3, 3, 4, 5, 6, 7, 8]) * 2 ** 12)),
      ...Array(scalar ? 4 : 1).fill(() => three(0x1f000000 + size() + rnd(2) * 2 ** 21 + rnd(2) * 2 ** 15 + ra(v()))),
      () => { const t = size(); return two(pick([0x2ea1f800, 0x0ea0f800, 0x2ea0f800]) + whole(t)); },
      ...Array(scalar ? 1 : 2).fill(() => { const t = size(); return three(pick([0x0e20e400, 0x2e20e400, 0x2ea0e400, 0x2e20ec00, 0x2ea0ec00, 0x0e20c400, 0x0ea0c400, 0x2e20f400, 0x2ea0c400]) + whole(t)); }), // fcmeq ... facgt, fmaxnm
      () => { const t = size(); return two(pick([0x0ea0c800, 0x2ea0c800, 0x0ea0d800, 0x2ea0d800, 0x0ea0e800, 0x0e219800, 0x0e218800, 0x2e218800, 0x0ea18800, 0x0ea19800, 0x0ea1b800, 0x0e21d800, 0x0ea1d800, 0x2ea1d800]) + whole(t)); }, // ... with 0, frint, frecpe, frsqrte
      () => pick([() => three(0x1e206800 + size() + rnd(2) * 2 ** 12), () => two(pick([0x1e244000, 0x1e254000, 0x1e264000]) + size()), () => two(pick([0x6e30f800, 0x6eb0f800, 0x6e30c800])), () => two(pick([0x5ea1d800, 0x7ea1d800]) + size()), () => three(pick([0x5e20fc00, 0x5ea0fc00]) + size()), () => three(pick([0x4e201c00, 0x6e201c00, 0x6e601c00]))])(),
      () => two(pick([0x1e204000, 0x1e20c000, 0x1e214000, 0x1e21c000]) + size()), () => two(pick([0x1e22c000, 0x1e624000, 0x7e30d800, 0x7e70d800, 0x0e617800, 0x0e616800])),
      () => pick([0x1e202000, 0x1e202008]) + size() + rm(v()) + rn(v()), () => three(0x1e200c00 + size() + cond()), () => pick([0x1e380000, 0x9e380000]) + size() + rn(v()) + other(base),
      () => three(pick([0x4e040400, 0x4ea01c00, 0x4ea08400]) - rm(0)), () => [0x91000400, 0xf1000400][rnd(2)] + rn(reg()) + other(base), number,
      ...Array(3).fill(() => pick([0x3cc10400, 0x3dc00000, 0xbd400000, 0xfd400000, 0xad400000 + ra(v()), 0x6d400000 + ra(v()), 0x3cdf0c00]) + rn(base) + v()),
      ...(rnd(4) ? [] : [() => pick([0x3dc00000 + v(), 0xfd400000 + v(), 0xad400000 + ra(v()) + v(), 0xf9400000 + other(base)]) + rn(gone)]), // a fault
      ...(rnd(4) ? [] : [() => pick([0x3d800000, 0xbd000000, 0xfd000000, 0x3c810400]) + rn(base) + v()]),
    ])();
    // and which exceptions there were: mrs, and, str, msr
    const x = other(base), flags = [0xd53b4420 + x, 0x12000800 + rn(x) + x, 0xb9000000 + imm12(256) + rn(base) + x, 0xd51b4420 + 31];
    return [point(base, !rnd(8)), movz(gone, rnd(400)), ...Array.from({ length: 1 + rnd(4) }, number), ...Array.from({ length: 3 + rnd(20) }, one), ...(rnd(3) ? flags : [])];
  };

  // no field that may name a register names one of these (that changes an immediate now and then)
  const free = (r) => (r >= TURNS && r <= BASE ? r - 8 : r);
  const fields = (w) => {
    for (const pos of [0, 5, 10, 16]) { const r = (w >>> pos) & 31; w = (w + (free(r) - r) * 2 ** pos) >>> 0; }
    return w;
  };

  // a case of difftest.mjs with its operands made ready
  const random = (c) => {
    const w = fields(c.insn);
    if (!(c.flags & 1)) return [w];
    const b = free((c.flags >>> 1) & 31), m = free((c.flags >>> 7) & 31), out = [point(b, !rnd(8) && !/atomic|ldap/.test(c.cls))];
    if ((c.flags >>> 6) & 1) { if (m === b) return []; out.push(movz(m, rnd(400))); }
    return [...out, w];
  };

  // two to six instructions in a row from a real program. What they use as an address points to the data
  // before, unless they compute it themselves: that may be a fault.
  const real = () => {
    const from = rnd(code.length - 6), out = [], before = [0x91000000 + rnd(256) * 2 ** 14 + rn(BASE) + 31], ready = new Set([31]);
    const over = 1 + rnd(OVER), n = 2 + rnd(5);
    for (let i = 0; i < n; i++) {
      let w = code[from + i];
      if (w === 0 || w >>> 22 === 0x354 || (w & 0x3f800000) === 0x08000000) break;                     // not code; system registers; exclusives
      if ((w & 0x1c000000) === 0x14000000) {
        if ((w & 0x7c000000) === 0x14000000) out.push({ op: (w & 0xfc000000) >>> 0, unit: 1, over });  // b, bl
        else if ((w & 0xff000000) >>> 0 === 0x54000000) out.push({ op: 0x54000000 + (w & 15), unit: 32, over }); // b.cond
        else if ((w & 0x7e000000) === 0x34000000) out.push({ op: (w & 0xff00001f) >>> 0, unit: 32, over }); // cbz, cbnz
        else if ((w & 0x7e000000) === 0x36000000) out.push({ op: (w & 0xfff8001f) >>> 0, unit: 32, over }); // tbz, tbnz
        if (!out.at(-1)?.op || (w & 0x7c000000) === 0x14000000 || rnd(2)) break;                       // br, blr, ret and svc, too
        continue;
      }
      w = fields(w);
      if ((w & 0x1f000000) === 0x10000000) w = ((w & 0xff00001f) + rnd(64) * 32) >>> 0;                // adr, adrp: near
      else if ((w & 0x0a000000) === 0x08000000) {
        const b = (w >>> 5) & 31, m = (w >>> 16) & 31;
        if ((w & 0x3b200c00) === 0x38200800 && !ready.has(m) && m !== b) { before.push(movz(m, rnd(400))); ready.add(m); }
        if ((w & 0x3b000000) === 0x18000000) w = ((w & 0xff00001f) + rnd(64) * 32) >>> 0;              // a load from the code
        else if (!ready.has(b)) { before.push(point(b)); ready.add(b); }
      } else ready.add(w & 31);
      out.push(w);
    }
    return out.length ? [...before, ...out] : out;
  };

  // a loop of a few turns, now and then with a way out in the middle
  const loop = (inside) => {
    const part = inside ?? (() => pick([plain, plain, special, rounds, chain, comparison, ...(share ? [floats] : []), () => random(pick(all))])());
    const body = [...part(), ...(rnd(3) ? [] : jump().filter((w) => w.unit === 32 && w.op < 2 ** 32 && (w.op & 0x1f000000) !== 0x10000000)), ...part(), ...(rnd(2) ? part() : [])];
    const back = ((-(body.length + 1) & 0x7ffff) << 5) >>> 0;
    return [movz(TURNS, 1 + rnd(9)), ...body, ...(rnd(2) ? [0xd1000400 + rn(TURNS) + TURNS, 0xb5000000 + back + TURNS] : [0xf1000400 + rn(TURNS) + TURNS, 0x54000001 + back])];
  };

  // a loop over arrays: pointers that move by the same distance in each turn, a counter as an index, and accesses of all
  // kinds, over the ends of many pages, sometimes also over the end of the data
  const strides = () => {
    const [p, q, i, t, ...rest] = Array.from({ length: 26 }, (_, r) => r).sort(() => rnd(3) - 1), x = () => pick(rest), few = Array.from({ length: 5 }, vec), v = () => pick(few);
    const imm9 = (n) => (n & 511) * 2 ** 12, unit = pick([1, 4, 8, 16, 16, 32, 64, 200, 1000]), step = () => (rnd(8) ? unit : pick([0, 1, 3, 24, 255, 1040])) * (rnd(4) ? 1 : -1);
    const move = (r, by = step()) => (rnd(12) ? 0x91000000 : 0x11000000) + (by < 0 ? 2 ** 30 : 0) + Math.abs(by) * 2 ** 10 + rn(r) + r;
    // a load or a store of 2 ** size bytes: what all of its forms have in common
    const one = () => { const size = rnd(5), load = rnd(3) ? 2 ** 22 : 0; return size === 4 || rnd(2) ? { size, w: (size & 3) * 2 ** 30 + (size === 4 ? 2 ** 23 : 0) + 2 ** 26 + load + v() } : { size, w: size * 2 ** 30 + load + x() }; };
    const two = () => (rnd(2) ? 0xac000000 + ra(v()) + v() : pick([0x28000000, 0xa8000000]) + ra(x()) + x()) + (rnd(3) ? 2 ** 22 : 0) + ((rnd(8) - 4) & 127) * 2 ** 15;
    const indexed = (r, k = pick([3, 3, 3, 3, 2, 6, 7])) => { const { w } = one(); return [0x38200800 + w + rm(r) + k * 2 ** 13 + rnd(2) * 2 ** 12 + rn(pick([p, q]))]; };
    const access = () => pick([
      () => { const { w } = one(); return [0x39000000 + w + imm12(pick([4, 300])) + rn(pick([p, q]))]; },
      () => [0x38000000 + one().w + imm9(rnd(64) - 32) + rn(pick([p, q]))],
      () => [pick([0x38000400, 0x38000c00]) + one().w + imm9(step()) + rn(pick([p, q]))],
      () => indexed(i), () => indexed(i),
      () => [pick([0x01000000, 0x01000000, 0x00800000, 0x01800000]) + two() + rn(pick([p, q]))],
      () => [pick([0x0c000000, 0x0c9f0000]) + rnd(2) * 2 ** 30 + rnd(2) * 2 ** 22 + pick([7, 10, 6, 2, 7, 10, 6, 2, 8, 4, 0]) * 2 ** 12 + rnd(4) * 2 ** 10 + rn(pick([p, q])) + v()], // LD1 to LD4
      () => [pick([0x0d000000, 0x0d9f0000]) + rnd(2) * 2 ** 30 + rnd(4) * 2 ** 21 + rnd(64) * 2 ** 10 + rn(pick([p, q])) + v()],                                                // of one lane, LD1R
      () => [0x8b000000 + rm(i) + rnd(5) * 2 ** 10 + rn(pick([p, q])) + t, 0x39000000 + one().w + imm12(4) + rn(t)],
      () => { const k = 1 + rnd(4); return [0xd3400000 + (64 - k) * 2 ** 16 + (63 - k) * 2 ** 10 + rn(i) + t, ...indexed(t)]; },
      () => [0xaa0003e0 + rm(pick([p, q])) + t, 0x39000000 + one().w + imm12(4) + rn(t)],
    ])();
    const between = () => pick([
      () => [], () => [], () => [move(pick([p, q, i]))], () => [pick(VECTOR) + rm(v()) + rn(v()) + v()], () => [0x8b000000 + rm(x()) + rn(x()) + x()],
      () => (rnd(4) ? [] : plain()), () => (rnd(3) ? [] : jump().filter((w) => w.unit === 32 && w.op < 2 ** 32 && (w.op & 0x1f000000) !== 0x10000000)),
    ])();
    const part = () => Array.from({ length: 1 + rnd(4) }, () => [...access(), ...between()]).flat(), body = part(), twice = !rnd(4);
    // some turns end in the middle: until a bit of the count is 1
    if (twice) body.push(0xd1000400 + rn(TURNS) + TURNS, 0x36000000 + rnd(3) * 2 ** 19 + ((-(body.length + 1) & 0x3fff) << 5) + TURNS);
    body.push(...part(), move(i, rnd(3) ? 1 : step()), ...(rnd(2) ? [move(pick([p, q]))] : []));
    const far = (r) => [pick([0x91400000, 0x91400000, 0xd1400000]) + rnd(32) * 2 ** 10 + rn(BASE) + r, 0x91000000 + (rnd(4) ? rnd(256) * 16 : rnd(4096)) * 2 ** 10 + rn(r) + r];
    const back = ((-(body.length + 1) & 0x7ffff) << 5) >>> 0;
    return [...far(p), ...far(q), movz(i, rnd(64)), movz(TURNS, 1 + rnd(pick([8, 300]))), ...body, ...(twice ? [0xf1000400 + rn(TURNS) + TURNS, 0x5400000c + back] : rnd(2) ? [0xd1000400 + rn(TURNS) + TURNS, 0xb5000000 + back + TURNS] : [0xf1000400 + rn(TURNS) + TURNS, 0x54000001 + back])];
  };

  // one of the steps that the interpreter joins, with registers that often are the same
  const joined = () => {
    const [b, m, to, ...rest] = Array.from({ length: 26 }, (_, r) => r).sort(() => rnd(3) - 1), few = rest.slice(0, 3), over = 1 + rnd(OVER);
    const x = () => (rnd(30) ? pick(few) : b), z = () => (rnd(8) ? x() : 31), mem = (op) => op + imm12(64) + rn(b), pair = (op) => op + ((rnd(8) - 4) & 127) * 2 ** 15 + ra(few[0]) + rn(b) + few[1 + rnd(2)];
    const near = (op) => ({ op, unit: 32, over }), far = (op) => ({ op, unit: 32, over: 400 }), conditions = () => pick([2, 3, 8, 9, 10, 11, 12, 13]);
    const KIND = {
      Ax: () => pick([() => 0x91000000 + imm12(4096) + rn(x()) + x(), () => 0xd1000000 + imm12(64) + rn(x()) + x(), () => 0xaa0003e0 + rm(z()) + x(), () => movz(x(), rnd(65536)), () => 0x91000000 + rnd(4) * 2 ** 14 + rn(b) + b, () => 0x10000000 + rnd(64) * 32 + x()])(),
      Aw: () => pick([() => 0x11000000 + imm12(4096) + rn(x()) + x(), () => 0x2a0003e0 + rm(z()) + x(), () => 0x52800000 + rnd(65536) * 32 + x()])(),
      Ar: () => pick([0x8b000000, 0xcb000000]) + rm(x()) + (rnd(2) ? imm12(32) : 0) + rn(x()) + x(),
      C64: () => (rnd(2) ? 0xf100001f + imm12(rnd(2) ? 4096 : 2) : 0xeb00001f + rm(x())) + rn(x()), C32: () => (rnd(2) ? 0x7100001f + imm12(rnd(2) ? 4096 : 2) : 0x6b00001f + rm(x())) + rn(x()),
      Ubfm: () => 0xd3400000 + rnd(64) * 2 ** 16 + imm12(64) + rn(x()) + x(), Movk64: () => 0xf2800000 + rnd(4) * 2 ** 21 + rnd(65536) * 32 + x(),
      Ld8: () => mem(0x39400000) + x(), Ld32: () => mem(0xb9400000) + x(), Ld64: () => mem(0xf9400000) + x(), St32: () => mem(0xb9000000) + z(), St64: () => mem(0xf9000000) + z(),
      Ld64Rx: () => 0xf8606800 + rnd(2) * 2 ** 12 + rm(m) + rn(b) + x(), Lp: () => pair(pick([0xa9400000, 0xa9400000, 0xa8c00000])), Sp: () => pair(pick([0xa9000000, 0xa9000000, 0xa9800000])),
      Cz: () => near(rnd(2) ? sf() + pick([0x34000000, 0x35000000]) + x() : pick([0x36000000, 0x37000000]) + sf() + rnd(32) * 2 ** 19 + x()),
      Be: () => near(0x54000000 + rnd(2)), Bc: () => near(0x54000000 + conditions()), BcFar: () => far(0x54000000 + conditions()),
      BNear: () => ({ op: 0x14000000, unit: 1, over }), Bl: () => ({ op: 0x94000000, unit: 1, over }), Br: () => pick([0xd65f0000, 0xd61f0000]) + rn(to), Blr: () => 0xd63f0000 + rn(to),
    };
    return [point(b, !rnd(8)), movz(m, rnd(400)), { op: 0x10000000 + to, unit: 32, over }, ...pick(JOINED).map((kind) => KIND[kind]())];
  };

  // Functions in other pages. TURNS is how many calls and jumps are left, so all of it ends. The return addresses are in a
  // list of their own (x29), which no other store reaches.
  let table = 0;
  const functions = [], SAVE = 0xf80087be, RESTORE = 0xf85f8fbe, RET = 0xd65f03c0, NOP = 0xd503201f; // str x30, [x29], 8; ldr x30, [x29, -8]!
  // the address of one of up to `n` targets, by what is left and a register
  const target = (n = pick([1, 1, 2, 4, 16, TARGETS])) => {
    const t = reg(), i = other(t), first = rnd(TARGETS / n) * n, at = { op: 0x10000000 + t, unit: 32, to: () => table + first * 2 };
    if (n === 1) return [t, [at, 0xf9400000 + rn(t) + t]];
    return [t, [at, 0xca000000 + rm(TURNS) + rn(rnd(3) ? i : 31) + i, 0x92400000 + (Math.log2(n) - 1) * 2 ** 10 + rn(i) + i, 0xf8607800 + rm(i) + rn(t) + t]];
  };
  const some = () => Array.from({ length: rnd(4) }, () => pick([
    () => [three(pick(ADD))], () => [three(pick(LOGIC))], () => [0x91000000 + imm12(4096) + rn(reg()) + reg()], plain,
  ])()).flat();
  // if something is left: a call, or a jump that does not come back
  const onward = (call, self) => {
    const [t, load] = target(), direct = !rnd(4) && (self ?? (() => functions[first % functions.length]())), first = rnd(1000);
    const go = direct ? [{ op: call ? 0x94000000 : 0x14000000, unit: 1, to: direct }] : self ? [{ op: 0x10000000 + t, unit: 32, to: self }, 0xd63f0000 + rn(t)] : [...load, (call ? 0xd63f0000 : 0xd61f0000) + rn(t)];
    return [0xb4000000 + (go.length + (call ? 3 : 2)) * 32 + TURNS, 0xd1000400 + rn(TURNS) + TURNS, ...go, ...(call ? [NOP] : [])]; // cbz, sub; a return may go one instruction further
  };
  const back = () => { const r = reg(); return pick([() => [RET], () => [RET], () => [0x910013de, RET], () => [0xaa1e03e0 + r, pick([0xd61f0000, 0xd65f0000]) + rn(r)]])(); };
  const end = () => pick([() => back(), () => [...onward(false), RET], () => [...onward(false), RET]])();
  const func = (self) => pick([
    () => [...some(), ...end()], () => [...some(), ...end()],
    ...Array(3).fill(() => [SAVE, ...some(), ...onward(true), ...some(), ...(rnd(2) ? onward(true) : []), RESTORE, ...end()]),
    () => [SAVE, ...some(), ...onward(true, self), ...some(), RESTORE, RET],                           // calls itself
    () => [...some(), RESTORE, RET],                                                                   // returns for its caller, too
  ])();
  const web = () => {
    const [t, load] = target(TARGETS);
    // movz x29, CALLS; adr x30, the nop at the end: the return address of a function that returns for this code, too
    return [0xd2a00000 + (CALLS >>> 16) * 32 + FRAME, movz(TURNS, 1 + rnd(pick([4, 30, 200]))), ...load, 0x10000000 + 4 * 32 + 30, SAVE, 0xd63f0000 + rn(t), NOP, NOP];
  };

  const steps = [];
  while (steps.length < count) {
    if (far && rnd(1000) < far) { steps.push(web()); continue; }
    if (rnd(1000) < arrays) { steps.push(strides()); continue; }
    if (rnd(100) < share) { steps.push(rnd(4) ? floats() : loop(floats)); continue; }
    if (crypt && rnd(100) < crypt) { steps.push(rnd(3) ? loop(rounds) : rounds()); continue; }
    const what = rnd(100);
    const step = what < 3 ? loop() : what < 15 ? jump() : what < 25 ? comparison() : what < 45 ? plain() : what < 57 ? special() : what < 60 ? pick([crypto, crypto, rounds])() : what < 65 ? chain() : what < 85 ? random(pick(what < 77 ? integer : all)) : what < 95 ? real() : joined();
    if (step.length) steps.push(step);
  }
  const start = [0];
  for (const s of steps) start.push(start.at(-1) + s.length);
  steps.forEach((s, i) => s.forEach((w, j) => { if (w.over) s[j] = w.op + (start[Math.min(i + 1 + w.over, count)] - start[i] - j) * w.unit; }));
  const n = start.at(-1);
  // subs x27, x27, 1; b.ne start; svc 0
  const text = [...steps.flat(), 0xf1000400 + rn(ROUNDS) + ROUNDS, 0x54000001 + ((-(n + 1) & 0x7ffff) << 5), 0xd4000001];
  if (far) {
    // the table, then a page with one or two functions each. Many are at places that share an entry of the table of all
    // targets in the CPU (`target_of` in jit.rs): bits 2 to 13 of the address, with the number of the page
    const to = (at) => text.push(...Array(at - text.length).fill(0)), first = Math.ceil(text.length / 1024), alias = rnd(512);
    to(first * 1024);
    table = first * 1024;
    const pages = Array.from({ length: PAGES }, (_, i) => first + 1 + i);
    for (const page of pages) {
      const number = CODE / 4096 + page, places = rnd(3) ? [(alias ^ (number & 0x3fc) >>> 2) & 1023] : [rnd(400), 512 + rnd(400)];
      for (const place of places) {
        const at = page * 1024 + place;
        to(at);
        functions.push(() => at);
        text.push(...func(() => at));
      }
    }
    to((first + 1 + PAGES) * 1024);
    for (let i = 0; i < TARGETS; i++) text[table + i * 2] = CODE + pick(functions)() * 4;
  }
  text.forEach((w, i) => { if (w.to) text[i] = (w.op + (w.unit === 1 ? (w.to() - i) & 0x3ffffff : ((w.to() - i) & 0x7ffff) << 5)) >>> 0; });
  const words = Uint32Array.from(text);
  const regs = Array.from({ length: 31 }, () => BigInt.asUintN(64, (BigInt(next()) << BigInt(rnd(33))) - BigInt(rnd(3))));
  const data = Uint8Array.from({ length: DATA_SIZE }, () => next() & 255);
  if (flush) {
    const view = new DataView(data.buffer), edge = (bits, least) => (rnd(2) ? -1 : 1) * pick([least, 1 - 2 ** -bits, 1 + rnd(8) / 8, least * (1 - 2 ** (1 - bits)), least * rnd(8) / 4, 0]);
    for (let at = 0; at < DATA_SIZE; at += 16) {
      const kind = rnd(5);
      if (kind < 2) for (const i of [0, 4, 8, 12]) view.setFloat32(at + i, edge(24, 2 ** -126), true);
      else if (kind < 4) for (const i of [0, 8]) view.setFloat64(at + i, edge(53, 2 ** -1022), true);
    }
  }
  return { words, regs, data, fpcr: flush ? 2 ** 24 : 0, rnd };
}

const WAYS = {
  "one at a time": { step: 1, opts: { jit: false } },
  "handlers only": { config: [[6, 0]], opts: { jit: false } },
  "nothing joined": { config: [[7, 0]], opts: { jit: false } },
  "the loop": { opts: { jit: false } },
  "the loop, small budgets": { small: true, opts: { jit: false } },
  "modules": { opts: { forceJit: true } },
  "modules, small budgets": { small: true, opts: { forceJit: true } },
  "modules, each float with its own check": { config: [[12, 0]], opts: { forceJit: true } },
  "modules without tail calls": { config: [[13, 0]], opts: { forceJit: true } },
  "modules with the address checks of an Arm host": { config: [[14, 1]], opts: { forceJit: true } },
  "both": { opts: { threshold: 3000 } },
};

async function run(wasm, p, { step = 0, small = false, config = [], opts }, patch = false) {
  const cpu = await loadCPU(wasm, 64 << 20, opts), k = new Kernel(cpu);
  for (const [key, value] of config) cpu.x.a64_jit_config(key, value);
  const t = k.exec(new Uint8Array(fs.readFileSync(path.join(dir, "bin/prog"))), ["prog", "hello"]), u32 = (at) => cpu.dv.getUint32(at, true);
  t.space.map(CODE, p.words.byteLength, 5, new Uint8Array(p.words.buffer));
  t.space.map(DATA, DATA_SIZE, 3, p.data);
  t.space.map(CALLS, 8192, 3);
  p.regs.forEach((v, i) => k.setReg(t, i, v));
  k.setReg(t, 31, DATA + DATA_SIZE / 2); k.setReg(t, BASE, DATA + DATA_SIZE / 2 - 4096); k.setReg(t, ROUNDS, 3); k.setPc(t, CODE);
  for (let i = 0; i < 64; i++) cpu.dv.setBigUint64(t.regs + REGS.v + i * 8, BigInt.asUintN(64, BigInt(i * 0x1234567) * 0x9e3779b97f4a7c15n), true);
  cpu.dv.setUint32(t.regs + REGS.fpcr, p.fpcr, true);
  cpu.x.a64_set_space(t.space.pgd, t.space.asid);
  const before = cpu.icount, where = createHash("sha256");
  let undefined_ = 0, faults = 0, ev;
  for (;;) {
    ev = cpu.x.a64_run(t.regs, small ? 1 + p.rnd(200) : 1e6, step);
    if ((ev === EV.FAULT || ev === EV.ALIGN) && k.pc(t) % 4 === 0) {                                   // a new page, or go on behind it
      const access = u32(cpu.info + 4), va = cpu.dv.getBigUint64(cpu.info + 8, true);
      if (ev === EV.FAULT && t.space.fault(Number(va), access)) continue;
      if (access === 2) break;
      // the handler of a signal sees all registers
      faults++; where.update(`${ev} ${k.pc(t)} ${va} ${access};`); where.update(cpu.u8.subarray(t.regs, t.regs + REGS.pstate)); where.update(cpu.u8.subarray(t.regs + REGS.v, t.regs + REGS.v + 512)); k.setPc(t, k.pc(t) + 4); continue;
    }
    if (ev === EV.UNDEF && patch) {                                                                    // a nop instead
      const pc = k.pc(t), pa = t.space.phys(pc, false), page = pa - (pa % 4096);
      p.words[(pc - CODE) / 4] = 0xd503201f; cpu.dv.setUint32(pa, 0xd503201f, true); cpu.x.a64_code_changed(page, page + 4096);
      undefined_++; continue;
    }
    if (ev !== EV.STEP && ev !== EV.BUDGET) break;
    if (cpu.icount - before > p.limit) { ev = "no end"; break; }
  }
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const state = { ended: ev, pc: k.pc(t).toString(16), instructions: cpu.icount - before, faults, where: where.digest("hex").slice(0, 16), pstate: u32(t.regs + REGS.pstate).toString(16) };
  state.fpsr = (u32(t.regs + REGS.fpsr) & ~0x98).toString(16);                                         // inexact, underflow and denormal are not kept
  for (let i = 0; i < 32; i++) state[`x${i}`] = k.reg(t, i).toString(16);
  state.vectors = hash(cpu.u8.subarray(t.regs + REGS.v, t.regs + REGS.v + 512));
  state.data = hash(k.copyIn(t.space, DATA, DATA_SIZE));
  return { state, undefined_, modules: cpu.modules, again: cpu.x.a64_jit_stat(17) };
}

// Runs the program of a seed in every way. differences: what is not as with one instruction at a time.
export async function fuzz(seed, { wasm = process.env.A64_WASM || path.join(dir, "../../dist/a64-cpu.wasm"), steps, floats, flush, rounds, arrays, far } = {}) {
  const p = program(seed, steps, floats, flush, rounds, arrays, far), ways = Object.entries(WAYS), differences = [];
  // random words may be undefined instructions: take them out (a load from the code sees that, so once is not enough)
  let undefined_ = 0;
  for (let n = 1; n; undefined_ += n) n = (await run(wasm, p, WAYS["the loop"], true)).undefined_;
  let want, modules = 0;
  for (const [name, way] of ways) {
    const r = await run(wasm, p, way);
    want ??= r.state; p.limit = 2 * want.instructions + 1e6; modules = Math.max(modules, r.modules);
    // the JIT saw that a module does not do what it was planned to do, and made it without the plan
    if (r.again) differences.push(`${name}: ${r.again} modules were made again`);
    for (const key in want) if (r.state[key] !== want[key]) differences.push(`${name}: ${key} is ${r.state[key]}, not ${want[key]}`);
  }
  return { differences, words: p.words.length, undefined_, modules, ...want };
}

if (process.argv[1] === import.meta.filename) {
  const arg = (name, def) => { const i = process.argv.indexOf("--" + name); return i < 0 ? def : +process.argv[i + 1]; };
  const first = arg("seed", 1);
  let bad = 0;
  for (let seed = first; seed < first + arg("count", 1); seed++) {
    const r = await fuzz(seed, { steps: arg("steps", undefined), floats: arg("floats", undefined), flush: arg("flush", undefined), rounds: arg("rounds", undefined), arrays: arg("arrays", undefined), far: arg("far", undefined) });
    console.log(`seed ${seed}: ${r.words} instructions, ${r.undefined_} undefined ones taken out, ${r.instructions} executed, ${r.faults} faults, ${r.modules} modules, ${r.ended === EV.SYSCALL ? "" : `ended early with ${r.ended}, `}${r.differences.length} differences`);
    for (const d of r.differences) console.log("  " + d);
    bad += r.differences.length;
  }
  process.exit(bad ? 1 : 0);
}
