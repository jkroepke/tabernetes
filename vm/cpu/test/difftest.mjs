#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Differential test of the AArch64 CPU against qemu-aarch64 (or any other
// machine that runs test/bin/difftest): random instructions of every class,
// with random and special operands; the state after each must be the same.
//
//   difftest.mjs [--n 200] [--seed 1] [--class regex] [--show 5]
//                [--emit cases.bin] [--ref hashes.txt] [--write-ref file]
//
// --emit writes the cases and stops: run `difftest < cases.bin > hashes.txt`
// on the reference machine and pass the result with --ref.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";

const dir = import.meta.dirname;

export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; };
}

// flags of a case
const F = {
  base: (r) => 1 | (r << 1), index: (r) => (1 << 6) | (r << 7), target: (r) => (1 << 12) | (r << 13),
  fill: (k) => k << 18, allFlags: 1 << 25,
};
const fillOf = (ftype) => F.fill(ftype === 0 ? 2 : ftype === 1 ? 3 : 1);  // ftype of scalar FP
const fillSz = (size) => F.fill(size & 1 ? 3 : 2);                         // sz bit of vector FP
const pick = (rnd, list) => list[rnd() % list.length];
const small = (rnd, max) => rnd() % (max + 1);
const simm = (rnd, max, bits) => ((rnd() & 1 ? -1 : 1) * (rnd() % (max + 1))) & ((1 << bits) - 1);

const FP16_MISC = [[0, 0, 0x18], [0, 0, 0x19], [0, 0, 0x1a], [0, 0, 0x1b], [0, 0, 0x1c], [0, 0, 0x1d], [0, 1, 0x18], [0, 1, 0x19], [0, 1, 0x1a], [0, 1, 0x1b],
  [0, 1, 0x1c], [0, 1, 0x1d], [1, 0, 0x0c], [1, 0, 0x0d], [1, 0, 0x0e], [1, 0, 0x0f], [1, 0, 0x18], [1, 0, 0x19], [1, 0, 0x1a], [1, 0, 0x1b], [1, 0, 0x1d],
  [1, 0, 0x1f], [1, 1, 0x0c], [1, 1, 0x0d], [1, 1, 0x0f], [1, 1, 0x19], [1, 1, 0x1a], [1, 1, 0x1b], [1, 1, 0x1d], [1, 1, 0x1f]];

// A class: pat is the instruction from bit 31 down, fixed bits or name:width.
// fix(f, rnd) may change the fields, returns the flags of the case, or null to try again.
export const classes = [
  { name: "addsub_imm", pat: "sf:1 op:1 S:1 100010 sh:1 imm12:12 rn:5 rd:5" },
  { name: "logic_imm", pat: "sf:1 opc:2 100100 N:1 immr:6 imms:6 rn:5 rd:5" },
  { name: "movw", pat: "sf:1 opc:2 100101 hw:2 imm16:16 rd:5" },
  { name: "bitfield", pat: "sf:1 opc:2 100110 N:1 immr:6 imms:6 rn:5 rd:5", fix: (f, r) => { if (r() & 7) f.N = f.sf; return 0; } },
  { name: "extr", pat: "sf:1 00 100111 N:1 0 rm:5 imms:6 rn:5 rd:5", fix: (f, r) => { if (r() & 7) f.N = f.sf; return 0; } },
  { name: "adr", pat: "op:1 immlo:2 10000 immhi:19 rd:5" },
  { name: "logic_reg", pat: "sf:1 opc:2 01010 shift:2 N:1 rm:5 imm6:6 rn:5 rd:5" },
  { name: "addsub_reg", pat: "sf:1 op:1 S:1 01011 shift:2 0 rm:5 imm6:6 rn:5 rd:5" },
  { name: "addsub_ext", pat: "sf:1 op:1 S:1 01011 00 1 rm:5 option:3 imm3:3 rn:5 rd:5" },
  { name: "adc", pat: "sf:1 op:1 S:1 11010000 rm:5 000000 rn:5 rd:5" },
  { name: "ccmp", pat: "sf:1 op:1 1 11010010 rm:5 cond:4 i:1 0 rn:5 0 nzcv:4" },
  { name: "csel", pat: "sf:1 op:1 0 11010100 rm:5 cond:4 0 o2:1 rn:5 rd:5" },
  { name: "dp2", pat: "sf:1 0 0 11010110 rm:5 opcode:6 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [2, 3, 8, 9, 10, 11, 16, 17, 18, 19, 20, 21, 22, 23]); return 0; } },
  { name: "dp1", pat: "sf:1 1 0 11010110 00000 opcode:6 rn:5 rd:5", fix: (f, r) => { f.opcode = small(r, 6); return 0; } },
  { name: "mul", pat: "sf:1 00 11011 op31:3 rm:5 o0:1 ra:5 rn:5 rd:5" },
  { name: "b", pat: "op:1 00101 imm26:26", fix: (f) => { f.imm26 = 2; return 0; } },
  { name: "bcond", pat: "01010100 imm19:19 0 cond:4", fix: (f) => { f.imm19 = 2; return 0; } },
  { name: "cbz", pat: "sf:1 011010 op:1 imm19:19 rt:5", fix: (f) => { f.imm19 = 2; return 0; } },
  { name: "tbz", pat: "b5:1 011011 op:1 b40:5 imm14:14 rt:5", fix: (f) => { f.imm14 = 2; return 0; } },
  { name: "br", pat: "1101011 00 opc:2 11111 000000 rn:5 00000", fix: (f, r) => { f.opc = small(r, 2); return f.rn === 31 ? null : F.target(f.rn); } },
  { name: "mrs", pat: "1101010100 1 1 1 011 crn:4 crm:4 op2:3 rt:5", fix: (f, r) => { [f.crn, f.crm, f.op2] = pick(r, [[4, 2, 0], [4, 4, 1], [0, 0, 7], [4, 4, 0]]); return 0; } },
  { name: "msr_nzcv", pat: "1101010100 0 1 1 011 0100 0010 000 rt:5" },
  { name: "hint", pat: "1101010100 0 0 0 011 0010 crm:4 op2:3 11111", fix: (f) => (f.crm === 0 && (f.op2 === 2 || f.op2 === 3) ? null : 0) },
  { name: "dc_zva", pat: "1101010100 0 0 1 011 0111 0100 001 rt:5", fix: (f) => (f.rt === 31 ? null : F.base(f.rt)) },

  { name: "ldst_uimm", pat: "size:2 111 0 01 opc:2 imm12:12 rn:5 rt:5", fix: (f, r) => { f.imm12 = small(r, 448 >> f.size); return F.base(f.rn); } },
  { name: "ldst_imm9", pat: "size:2 111 0 00 opc:2 0 imm9:9 idx:2 rn:5 rt:5", fix: (f, r) => { f.idx = pick(r, [0, 1, 3]); return f.idx && f.rn === f.rt ? null : F.base(f.rn); } },
  { name: "ldst_reg", pat: "size:2 111 0 00 opc:2 1 rm:5 option:3 S:1 10 rn:5 rt:5", fix: (f) => (f.rm === f.rn || f.rm === 31 ? null : F.base(f.rn) | F.index(f.rm)) },
  { name: "ldst_pair", pat: "opc:2 101 0 0 mode:2 L:1 imm7:7 rt2:5 rn:5 rt:5", fix: (f, r) => {
      const scale = 2 + (f.opc >> 1);
      f.imm7 = simm(r, 448 >> scale, 7);
      if (f.mode & 1 && (f.rn === f.rt || f.rn === f.rt2)) return null;
      if (f.L && f.rt === f.rt2) return null;
      return F.base(f.rn);
    } },
  { name: "ld_literal", pat: "opc:2 011 V:1 00 imm19:19 rt:5", fix: (f, r) => { f.imm19 = small(r, 12); return 0; } },
  { name: "exclusive", pat: "size:2 001000 o2:1 L:1 o1:1 rs:5 o0:1 rt2:5 rn:5 rt:5", fix: (f) => {
      if (!(f.o2 === 0 && f.o1 === 1 && f.size >= 2) ) f.rt2 = 31;
      if (f.o2 === 0 && f.o1 === 1 && f.size < 2) { f.rs &= 30; f.rt &= 30; if (f.rs === 30 || f.rt === 30) return null; }
      if ([f.rt, f.rt2 === 31 ? -1 : f.rt2, f.rs, f.rs + 1].includes(f.rn) || f.rs === f.rt || f.rs === f.rt2 || f.rt === f.rt2) return null;
      return F.base(f.rn);
    } },
  { name: "atomic", pat: "size:2 111 0 00 A:1 R:1 1 rs:5 o3:1 opc:3 00 rn:5 rt:5", fix: (f) => { if (f.o3) f.opc = 0; return f.rs === f.rn || f.rt === f.rn ? null : F.base(f.rn); } },
  { name: "ldapr", pat: "size:2 111 0 00 1 0 1 11111 1 100 00 rn:5 rt:5", fix: (f) => F.base(f.rn) },
  { name: "ldapur", pat: "size:2 011001 opc:2 0 imm9:9 00 rn:5 rt:5", fix: (f) => { /* QEMU 8.2 does not sign-extend it, and an unaligned one may be a SIGBUS there */ f.imm9 &= 255 & -(1 << f.size); return F.base(f.rn); } },
  { name: "v_ldst_uimm", pat: "size:2 111 1 01 opc:2 imm12:12 rn:5 rt:5", fix: (f, r) => { if (f.opc & 2 && r() & 3) f.size = 0; f.imm12 = small(r, 448 >> (f.opc & 2 ? 4 : f.size)); return F.base(f.rn); } },
  { name: "v_ldst_imm9", pat: "size:2 111 1 00 opc:2 0 imm9:9 idx:2 rn:5 rt:5", fix: (f, r) => { if (f.opc & 2 && r() & 3) f.size = 0; f.idx = pick(r, [0, 1, 3]); return F.base(f.rn); } },
  { name: "v_ldst_reg", pat: "size:2 111 1 00 opc:2 1 rm:5 option:3 S:1 10 rn:5 rt:5", fix: (f, r) => { if (f.opc & 2 && r() & 3) f.size = 0; return f.rm === f.rn || f.rm === 31 ? null : F.base(f.rn) | F.index(f.rm); } },
  { name: "v_ldst_pair", pat: "opc:2 101 1 0 mode:2 L:1 imm7:7 rt2:5 rn:5 rt:5", fix: (f, r) => { f.imm7 = simm(r, 448 >> (2 + f.opc), 7); return f.L && f.rt === f.rt2 ? null : F.base(f.rn); } },
  { name: "v_struct", pat: "0 Q:1 0011000 L:1 000000 opcode:4 size:2 rn:5 rt:5", fix: (f, r) => { if (r() & 7) f.opcode = pick(r, [0, 2, 4, 6, 7, 8, 10]); return F.base(f.rn); } },
  { name: "v_struct_post", pat: "0 Q:1 0011001 L:1 0 rm:5 opcode:4 size:2 rn:5 rt:5", fix: (f, r) => { if (r() & 7) f.opcode = pick(r, [0, 2, 4, 6, 7, 8, 10]); return f.rm === f.rn ? null : F.base(f.rn); } },
  { name: "v_single", pat: "0 Q:1 0011010 L:1 R:1 00000 opcode:3 S:1 size:2 rn:5 rt:5", fix: (f) => F.base(f.rn) },
  { name: "v_single_post", pat: "0 Q:1 0011011 L:1 R:1 rm:5 opcode:3 S:1 size:2 rn:5 rt:5", fix: (f) => (f.rm === f.rn ? null : F.base(f.rn)) },

  { name: "fp1", fp: true, pat: "000 11110 ftype:2 1 opcode:6 10000 rn:5 rd:5", fix: (f, r) => { f.opcode = small(r, 15); return fillOf(f.ftype); } },
  { name: "fp2", fp: true, pat: "000 11110 ftype:2 1 rm:5 opcode:4 10 rn:5 rd:5", fix: (f, r) => { f.opcode = small(r, 8); return fillOf(f.ftype); } },
  { name: "fcmp", fp: true, pat: "000 11110 ftype:2 1 rm:5 00 1000 rn:5 opc:2 000", fix: (f) => fillOf(f.ftype) },
  { name: "fccmp", fp: true, pat: "000 11110 ftype:2 1 rm:5 cond:4 01 rn:5 op:1 nzcv:4", fix: (f) => fillOf(f.ftype) },
  { name: "fcsel", fp: true, pat: "000 11110 ftype:2 1 rm:5 cond:4 11 rn:5 rd:5", fix: (f) => fillOf(f.ftype) },
  { name: "fmov_imm", fp: true, pat: "000 11110 ftype:2 1 imm8:8 100 00000 rd:5" },
  { name: "fcvt_int", fp: true, pat: "sf:1 00 11110 ftype:2 1 rmode:2 opcode:3 000000 rn:5 rd:5", fix: (f) => (!f.sf && f.ftype === 1 && f.rmode === 3 && f.opcode === 6 ? null : fillOf(f.ftype)) /* not FJCVTZS */ },
  { name: "fcvt_fixed", fp: true, pat: "sf:1 00 11110 ftype:2 0 rmode:2 opcode:3 scale:6 rn:5 rd:5", fix: (f, r) => { [f.rmode, f.opcode] = pick(r, [[0, 2], [0, 3], [3, 0], [3, 1]]); if (!f.sf) f.scale |= 32; return fillOf(f.ftype); } },
  { name: "fmadd", fp: true, pat: "000 11111 ftype:2 o1:1 rm:5 o0:1 ra:5 rn:5 rd:5", fix: (f) => fillOf(f.ftype) },

  { name: "v3same_int", pat: "0 Q:1 U:1 01110 size:2 1 rm:5 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = small(r, 23); return 0; } },
  { name: "v3same_fp", fp: true, pat: "0 Q:1 U:1 01110 size:2 1 rm:5 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = 24 + small(r, 7); return fillSz(f.size); } },
  { name: "s3same_int", pat: "01 U:1 11110 size:2 1 rm:5 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = small(r, 23); return 0; } },
  { name: "s3same_fp", fp: true, pat: "01 U:1 11110 size:2 1 rm:5 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = 24 + small(r, 7); return fillSz(f.size); } },
  { name: "v3same_fp16", fp: true, pat: "0 Q:1 U:1 01110 a:1 10 rm:5 00 opcode:3 1 rn:5 rd:5", fix: () => F.fill(1) },
  { name: "s3same_fp16", fp: true, pat: "01 U:1 11110 a:1 10 rm:5 00 opcode:3 1 rn:5 rd:5", fix: () => F.fill(1) },
  { name: "v3same_extra", fp: true, pat: "0 Q:1 U:1 01110 size:2 0 rm:5 1 opcode:4 1 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0, 1, 2, 8, 9, 10, 11, 12, 14]); if (f.opcode === 2 && !f.U) f.size = 2; return f.opcode >= 8 ? F.fill(f.size) : 0; } },
  { name: "s3same_extra", pat: "01 U:1 11110 size:2 0 rm:5 1 opcode:4 1 rn:5 rd:5", fix: (f, r) => { f.opcode = small(r, 2); return 0; } },
  { name: "v2misc_int", pat: "0 Q:1 U:1 01110 size:2 10000 opcode:5 10 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0x12, 0x13, 0x14]); return 0; } },
  { name: "v2misc_fp", fp: true, pat: "0 Q:1 U:1 01110 size:2 10000 opcode:5 10 rn:5 rd:5", fix: (f, r) => {
      f.opcode = pick(r, [0x0c, 0x0d, 0x0e, 0x0f, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1f]);
      if (f.opcode === 0x17) return F.fill(f.size & 1 ? 2 : 1);
      if (f.opcode === 0x1d && !(f.size & 2)) return 0;   // SCVTF, UCVTF: integers
      return fillSz(f.size);
    } },
  { name: "s2misc_int", pat: "01 U:1 11110 size:2 10000 opcode:5 10 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [3, 7, 8, 9, 10, 11, 0x12, 0x14]); return 0; } },
  { name: "s2misc_fp", fp: true, pat: "01 U:1 11110 size:2 10000 opcode:5 10 rn:5 rd:5", fix: (f, r) => {
      f.opcode = pick(r, [0x0c, 0x0d, 0x0e, 0x16, 0x1a, 0x1b, 0x1c, 0x1d, 0x1f]);
      if (f.opcode === 0x1d && !(f.size & 2)) return 0;
      return fillSz(f.size);
    } },
  // only the allocated ones: QEMU 8.2 aborts on some of the others
  { name: "v2misc_fp16", fp: true, pat: "0 Q:1 U:1 01110 a:1 111100 opcode:5 10 rn:5 rd:5", fix: (f, r) => { [f.a, f.U, f.opcode] = pick(r, FP16_MISC.filter((x) => x[2] !== 0x1f || x[1])); return f.opcode === 0x1d && !f.a ? 0 : F.fill(1); } },
  { name: "s2misc_fp16", fp: true, pat: "01 U:1 11110 a:1 111100 opcode:5 10 rn:5 rd:5", fix: (f, r) => { [f.a, f.U, f.opcode] = pick(r, FP16_MISC.filter((x) => ![0x0f, 0x18, 0x19].includes(x[2]) && !(x[2] === 0x1f && x[1]))); return f.opcode === 0x1d && !f.a ? 0 : F.fill(1); } },
  { name: "across", fp: true, pat: "0 Q:1 U:1 01110 size:2 11000 opcode:5 10 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [3, 0x0a, 0x1a, 0x1b, 0x0c, 0x0f]); const fp = f.opcode === 0x0c || f.opcode === 0x0f; if (fp && !f.U) f.size &= 2; return fp ? F.fill(f.U ? 2 : 1) : 0; } },
  { name: "pairwise", fp: true, pat: "01 U:1 11110 size:2 11000 opcode:5 10 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0x1b, 0x0c, 0x0d, 0x0f]); if (f.opcode !== 0x1b && !f.U) f.size &= 2; return f.opcode === 0x1b ? 0 : f.U ? fillSz(f.size) : F.fill(1); } },
  { name: "v3diff", pat: "0 Q:1 U:1 01110 size:2 1 rm:5 opcode:4 00 rn:5 rd:5" },
  { name: "s3diff", pat: "01 U:1 11110 size:2 1 rm:5 opcode:4 00 rn:5 rd:5", fix: (f, r) => { if (r() & 3) f.opcode = pick(r, [9, 11, 13]); return 0; } },
  { name: "vshift_imm", pat: "0 Q:1 U:1 011110 immh:4 immb:3 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0, 2, 4, 6, 8, 10, 12, 14, 16, 17, 18, 19, 20]); return f.immh ? 0 : null; } },
  { name: "sshift_imm", pat: "01 U:1 111110 immh:4 immb:3 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0, 2, 4, 6, 8, 10, 12, 14, 16, 17, 18, 19]); return f.immh ? 0 : null; } },
  { name: "vcvt_fixed", fp: true, pat: "0 Q:1 U:1 011110 immh:4 immb:3 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0x1c, 0x1f]); if (f.immh < 2) return null; if (f.opcode === 0x1f && f.immh < 4) return null; /* QEMU 8.2 sign-extends the half-precision result to 32 bits */ return f.opcode === 0x1c ? 0 : F.fill(f.immh >= 8 ? 3 : f.immh >= 4 ? 2 : 1); } },
  { name: "scvt_fixed", fp: true, pat: "01 U:1 111110 immh:4 immb:3 opcode:5 1 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0x1c, 0x1f]); if (f.immh < 2) return null; if (f.opcode === 0x1f && f.immh < 4) return null; /* QEMU 8.2 sign-extends the half-precision result to 32 bits */ return f.opcode === 0x1c ? 0 : F.fill(f.immh >= 8 ? 3 : f.immh >= 4 ? 2 : 1); } },
  { name: "vindexed_int", pat: "0 Q:1 U:1 01111 size:2 L:1 M:1 rm:4 opcode:4 H:1 0 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [0, 2, 3, 4, 6, 7, 8, 10, 11, 12, 13, 14, 15]); if (r() & 3) f.size = 1 + (r() & 1); return f.U && (f.opcode === 3 || f.opcode === 7) ? null : 0; /* those are FCMLA */ } },
  { name: "sindexed_int", pat: "01 U:1 11111 size:2 L:1 M:1 rm:4 opcode:4 H:1 0 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [3, 7, 11, 12, 13, 15]); if (r() & 3) f.size = 1 + (r() & 1); return 0; } },
  { name: "vindexed_fp", fp: true, pat: "0 Q:1 U:1 01111 size:2 L:1 M:1 rm:4 opcode:4 H:1 0 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [1, 5, 9]); f.size = pick(r, [0, 2, 3]); if (f.opcode !== 9) f.U = 0; return F.fill(f.size === 0 ? 1 : f.size); } },
  { name: "sindexed_fp", fp: true, pat: "01 U:1 11111 size:2 L:1 M:1 rm:4 opcode:4 H:1 0 rn:5 rd:5", fix: (f, r) => { f.opcode = pick(r, [1, 5, 9]); f.size = pick(r, [0, 2, 3]); if (f.opcode !== 9) f.U = 0; return F.fill(f.size === 0 ? 1 : f.size); } },
  { name: "vfcmla_idx", fp: true, pat: "0 Q:1 1 01111 size:2 L:1 M:1 rm:4 0 rot:2 1 H:1 0 rn:5 rd:5", fix: (f, r) => { f.size = 1 + (r() & 1); if (f.size === 1) f.Q = 1; /* QEMU 8.2 raises the flags of the upper half too */ return F.fill(f.size); } },
  { name: "copy", pat: "0 Q:1 op:1 01110000 imm5:5 0 imm4:4 1 rn:5 rd:5", fix: (f, r) => { if (!f.op) f.imm4 = pick(r, [0, 1, 3, 5, 7]); return 0; } },
  { name: "scopy", pat: "01 0 11110000 imm5:5 0 0000 1 rn:5 rd:5" },
  { name: "tbl", pat: "0 Q:1 0 01110 00 0 rm:5 0 len:2 op:1 00 rn:5 rd:5" },
  { name: "permute", pat: "0 Q:1 0 01110 size:2 0 rm:5 0 opcode:3 10 rn:5 rd:5" },
  { name: "ext", pat: "0 Q:1 1 01110 00 0 rm:5 0 imm4:4 0 rn:5 rd:5" },
  { name: "modimm", pat: "0 Q:1 op:1 0111100000 abc:3 cmode:4 o2:1 1 defgh:5 rd:5", fix: (f, r) => { if (r() & 7) f.o2 = 0; return f.o2 && f.op ? null : 0; /* QEMU 8.2 takes the unallocated FMOV half with op = 1 */ } },
  { name: "aes", pat: "01001110 00 10100 opcode:5 10 rn:5 rd:5", fix: (f, r) => { f.opcode = 4 + (r() & 3); return 0; } },
  { name: "sha3", pat: "01011110 00 0 rm:5 0 opcode:3 00 rn:5 rd:5", fix: (f) => (f.opcode === 7 ? null : 0) },
  { name: "sha2", pat: "01011110 00 10100 opcode:5 10 rn:5 rd:5", fix: (f, r) => { f.opcode = small(r, 2); return 0; } },
  { name: "sha512", pat: "11001110 011 rm:5 1000 opcode:2 rn:5 rd:5", fix: (f) => (f.opcode === 3 ? null : 0) },
  { name: "sha512su0", pat: "11001110 110 00000 100000 rn:5 rd:5" },
  // QEMU 8.2 sets Z for a denormal that is flushed to zero; FPToFixedJS clears it
  { name: "fjcvtzs", fp: true, nofz: true, pat: "0 00 11110 01 1 11 110 000000 rn:5 rd:5", fix: () => F.fill(3) },
];

function parse(pat) {
  const fields = []; let pos = 32, fixed = 0;
  for (const tok of pat.split(/\s+/)) {
    const m = /^(\w+):(\d+)$/.exec(tok);
    if (m) { pos -= +m[2]; fields.push({ name: m[1], width: +m[2], pos }); }
    else { pos -= tok.length; fixed = (fixed | (parseInt(tok, 2) << pos)) >>> 0; }
  }
  if (pos !== 0) throw new Error("pattern is not 32 bits: " + pat);
  return { fields, fixed };
}

// [{ cls, insn, flags, seed }]
export function generate(perClass, seed, filter = /./) {
  const cases = [];
  for (const cls of classes) {
    if (!filter.test(cls.name)) continue;
    let h = seed >>> 0;
    for (const ch of cls.name) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
    const rnd = rng(h), { fields, fixed } = parse(cls.pat);
    for (let n = 0; n < perClass;) {
      const f = {};
      for (const fl of fields) f[fl.name] = rnd() & ((2 ** fl.width) - 1);
      let flags = cls.fix ? cls.fix(f, rnd) : 0;
      if (flags === null) continue;
      let insn = fixed;
      for (const fl of fields) insn = (insn | ((f[fl.name] & (2 ** fl.width - 1)) << fl.pos)) >>> 0;
      // FPCR: mostly the default; else a rounding mode, flush to zero, default NaN
      if (cls.fp && rnd() % 10 >= 6) flags |= (rnd() & (cls.nofz ? 27 : 31)) << 20;
      cases.push({ cls: cls.name, insn, flags: flags >>> 0, seed: rnd() * 2 ** 21 + (rnd() >>> 11) });
      n++;
    }
  }
  return cases;
}

export function encode(cases) {
  const buf = new Uint8Array(cases.length * 16), dv = new DataView(buf.buffer);
  cases.forEach((c, i) => { dv.setUint32(i * 16, c.insn, true); dv.setUint32(i * 16 + 4, c.flags, true); dv.setBigUint64(i * 16 + 8, BigInt(c.seed), true); });
  return buf;
}

// the output of the harness on the CPU under test
export async function runOurs(input, args = [], wasm = process.env.A64_WASM || path.join(dir, "../../dist/a64-cpu.wasm"), opts = {}) {
  const cpu = await loadCPU(wasm, 64 << 20, opts), k = new Kernel(cpu);
  const r = runProgram(k, new Uint8Array(fs.readFileSync(path.join(dir, "bin/difftest"))), ["difftest", ...args], { stdin: input });
  if (r.r !== "exit") throw new Error("difftest on the CPU under test: " + r.killed);
  r.modules = cpu.modules;
  return r;
}

// The reference: qemu-aarch64 as a Cortex-A76 (ARMv8.2-A with the extensions that this
// CPU has), and as a Neoverse V1 for the classes of ARMv8.3-A (FJCVTZS, FCMLA, FCADD).
const V83 = /^(ldapur|sha512|sha512su0|fjcvtzs|v3same_extra|vfcmla_idx)$/;
function runRef(cases, args = []) {
  const run = (cpu, list) => (list.length ? execFileSync(process.env.QEMU || "qemu-aarch64", ["-cpu", cpu, path.join(dir, "bin/difftest"), ...args], { input: encode(list), maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "inherit"] }).toString() : "");
  if (args.length) return run(V83.test(cases[0].cls) ? "neoverse-v1" : "cortex-a76", cases);
  const a = run("cortex-a76", cases.filter((c) => !V83.test(c.cls))).trim().split("\n"), b = run("neoverse-v1", cases.filter((c) => V83.test(c.cls))).trim().split("\n");
  return cases.map((c) => (V83.test(c.cls) ? b : a).shift());
}

if (process.argv[1] === import.meta.filename) {
  const arg = (name, def) => { const i = process.argv.indexOf("--" + name); return i < 0 ? def : process.argv[i + 1]; };
  const perClass = +arg("n", 200), seed = +arg("seed", 1), show = +arg("show", 3);
  const cases = generate(perClass, seed, new RegExp(arg("class", ".")));
  const input = encode(cases);
  if (arg("emit")) { fs.writeFileSync(arg("emit"), input); console.log(`${cases.length} cases`); process.exit(0); }
  const t0 = performance.now();
  const ref = arg("ref") ? fs.readFileSync(arg("ref"), "latin1").trim().split("\n") : runRef(cases);
  const t1 = performance.now();
  const opts = arg("jit") === "force" ? { forceJit: true } : arg("jit") === "0" ? { jit: false } : {};
  const r = await runOurs(input, [], undefined, opts);
  const ours = r.out.trim().split("\n");
  if (arg("write-ref")) {
    fs.writeFileSync(arg("write-ref"), cases.map((c, i) => `${c.cls} ${c.insn.toString(16).padStart(8, "0")} ${c.flags.toString(16)} ${c.seed.toString(16)} ${ref[i]}`).join("\n") + "\n");
  }
  if (ref.length !== cases.length || ours.length !== cases.length) throw new Error(`${cases.length} cases, ${ref.length} reference results, ${ours.length} results`);
  const bad = new Map();
  cases.forEach((c, i) => { if (ref[i] !== ours[i]) { if (!bad.has(c.cls)) bad.set(c.cls, []); bad.get(c.cls).push(c); } });
  let total = 0;
  for (const [cls, list] of bad) {
    total += list.length;
    console.log(`${cls}: ${list.length} of ${perClass} differ`);
    for (const c of list.slice(0, show)) {
      const one = encode([c]);
      const a = runRef([c], ["-f"]).split("\n"), b = (await runOurs(one, ["-f"], undefined, opts)).out.split("\n");
      console.log(`  insn ${c.insn.toString(16).padStart(8, "0")} flags ${c.flags.toString(16)} seed ${c.seed.toString(16)}  ${disasm(c.insn)}`);
      let shown = 0;
      for (let i = 0; i < Math.max(a.length, b.length) && shown < 6; i++) if (a[i] !== b[i]) { console.log(`    want ${a[i]}\n    have ${b[i]}`); shown++; }
    }
  }
  console.log(`${cases.length} cases, ${total} differ (reference ${(t1 - t0).toFixed(0)} ms, ours ${r.ms.toFixed(0)} ms, ${(r.instructions / r.ms / 1000).toFixed(0)}M instructions/s, ${r.modules} modules)`);
  process.exit(total ? 1 : 0);
}

function disasm(insn) {
  try {
    const f = path.join(os.tmpdir(), `difftest-${process.pid}.bin`);
    fs.writeFileSync(f, Buffer.from(new Uint32Array([insn]).buffer));
    const out = execFileSync("aarch64-linux-gnu-objdump", ["-D", "-b", "binary", "-maarch64", f]).toString();
    return out.split("\n").find((l) => /^\s+0:/.test(l)).split("\t").slice(2).join(" ").trim();
  } catch { return ""; }
}
