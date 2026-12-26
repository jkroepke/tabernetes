// SPDX-License-Identifier: MIT
//! The code of the JIT for AES, SHA-1, SHA-2 and the polynomial multiplication. Wasm has no
//! instruction for any of them.
//!
//! The S-box of AES is computed with byte shuffles of 16 entries (`crypto::tables` says how),
//! so it has no table look-ups by a secret, and the processor works on several blocks at once
//! where the program does. AESE with the AESMC after it is one step.

use super::*;
use crate::crypto::{self, TABLES_AT};

// v128
const VA: u32 = VT0 + 2;
const VB: u32 = VT0 + 3;
const VC: u32 = VT0 + 4;
const VD: u32 = VT0 + 5;
const VE: u32 = VT0 + 6;
// i32, 8 of them
const G0: u32 = VT_END;
// i64, 8 of them
const W0: u32 = VT_END + 8;

pub(super) const NO_LANES: (u32, [u32; 4]) = (32, [0; 4]);

const XOR: u32 = 81;
const AND: u32 = 78;
const OR: u32 = 80;

/// ShiftRows and its inverse
const SHIFT: [u8; 16] = [0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11];
const UNSHIFT: [u8; 16] = [0, 13, 10, 7, 4, 1, 14, 11, 8, 5, 2, 15, 12, 9, 6, 3];
/// each word of 32 bits rotated right by n bytes
const fn ror(n: u8) -> [u8; 16] {
    let mut m = [0; 16];
    let mut i = 0;
    while i < 16 {
        m[i] = (i as u8 & 12) | (i as u8 + n) & 3;
        i += 1;
    }
    m
}

impl Jit {
    /// a constant of `crypto::tables`
    #[inline(never)]
    unsafe fn table(&mut self, n: usize) {
        self.own(TABLES_AT);
        self.simd(0);
        self.u(4);
        self.u(off(TABLES_AT) + 16 * n as u32);
    }
    /// the bytes of table n that the vector in `l` selects: 0 for a byte with bit 7
    #[inline(never)]
    unsafe fn look(&mut self, n: usize, l: u32) {
        self.table(n);
        self.get(l);
        self.simd(if RELAXED { 0x100 } else { 14 });
    }
    /// the bytes of `l` in the order of m
    #[inline(never)]
    unsafe fn order(&mut self, l: u32, m: &[u8; 16]) {
        self.get(l);
        self.get(l);
        self.shuffle(m);
    }
    /// the low and the high halves of the bytes on the stack to two locals
    #[inline(never)]
    unsafe fn nibbles(&mut self, lo: u32, hi: u32) {
        self.tee(lo);
        self.c32(4);
        self.simd(141);
        self.table(crypto::T_LOW);
        self.simd(AND);
        self.set(hi);
        self.get(lo);
        self.table(crypto::T_LOW);
        self.simd(AND);
        self.set(lo);
    }
    /// The bytes on the stack are the input of the S-box (`dec`: of the inverse one). VA and VB
    /// are what the tables of the results take then.
    unsafe fn sbox(&mut self, dec: bool) {
        let t = if dec { crypto::T_DEC } else { crypto::T_ENC };
        self.nibbles(VA, VB);
        self.look(t, VA);
        self.look(t + 1, VB);
        self.simd(XOR);
        self.nibbles(VA, VB); // k, i
        self.get(VA);
        self.get(VB);
        self.simd(XOR);
        self.set(VC); // j
        self.look(crypto::T_AK, VA);
        self.set(VD);
        self.look(crypto::T_INV, VB);
        self.get(VD);
        self.simd(XOR);
        self.set(VA);
        self.look(crypto::T_INV, VC);
        self.get(VD);
        self.simd(XOR);
        self.set(VD);
        self.look(crypto::T_INV, VD);
        self.get(VB);
        self.simd(XOR);
        self.set(VB);
        self.look(crypto::T_INV, VA);
        self.get(VC);
        self.simd(XOR);
        self.set(VA);
    }
    /// a result of the S-box: a pair of tables, for the byte times a constant
    #[inline(never)]
    unsafe fn result(&mut self, t: usize) {
        self.look(t, VA);
        self.look(t + 1, VB);
        self.simd(XOR);
    }
    /// is the next instruction this one, and part of the same block?
    unsafe fn followed_by(&self, insn: u32) -> bool {
        FINAL && self.cur + 1 < 1024 && self.leader[self.cur + 1] == 0 && self.word(self.cur + 1) == insn
    }

    unsafe fn aes(&mut self, insn: u32) -> bool {
        let (rd, rn) = (insn & 31, (insn >> 5) & 31);
        let op = (insn >> 12) & 31;
        match op {
            4 | 5 => {
                let dec = op == 5;
                let mix = self.followed_by(insn & !(31 << 5 | 31 << 12) | rd << 5 | (op + 2) << 12);
                self.vget(rd);
                self.vget(rn);
                self.simd(XOR);
                self.set(VA);
                self.order(VA, if dec { &UNSHIFT } else { &SHIFT });
                self.sbox(dec);
                match (dec, mix) {
                    (false, false) => {
                        self.result(crypto::T_ENC + 2);
                        self.table(crypto::T_63);
                        self.simd(XOR);
                    }
                    (true, false) => self.result(crypto::T_DEC + 2),
                    (false, true) => {
                        // 2a ^ 3a of the next row ^ a of the ones after it
                        self.result(crypto::T_ENC + 2);
                        self.set(VC);
                        self.result(crypto::T_ENC + 4);
                        self.set(VD);
                        self.order(VC, &ror(1));
                        self.set(VE);
                        self.get(VD);
                        self.order(VD, &ror(1));
                        self.simd(XOR);
                        self.get(VE);
                        self.simd(XOR);
                        self.get(VC);
                        self.get(VE);
                        self.simd(XOR);
                        self.set(VE);
                        self.order(VE, &ror(2));
                        self.simd(XOR);
                        self.table(crypto::T_63);
                        self.simd(XOR);
                    }
                    (true, true) => {
                        // 14a ^ 11a of the next row ^ 13a ^ 9a
                        self.result(crypto::T_DEC + 4);
                        for i in 1..4u8 {
                            self.result(crypto::T_DEC + 4 + 2 * i as usize);
                            self.set(VC);
                            self.order(VC, &ror(i));
                            self.simd(XOR);
                        }
                    }
                }
                self.vset(rd);
                self.cur += mix as usize;
            }
            6 | 7 => {
                self.vget(rn);
                self.set(VC);
                if op == 7 {
                    // the same after a ^= 4 * (a ^ a of the row after the next)
                    self.get(VC);
                    self.get(VC);
                    self.order(VC, &ror(2));
                    self.simd(XOR);
                    self.xtime();
                    self.xtime();
                    self.simd(XOR);
                    self.set(VC);
                }
                self.order(VC, &ror(1));
                self.set(VE);
                self.get(VC);
                self.get(VE);
                self.simd(XOR);
                self.tee(VC);
                self.xtime();
                self.get(VE);
                self.simd(XOR);
                self.order(VC, &ror(2));
                self.simd(XOR);
                self.vset(rd);
            }
            _ => return false,
        }
        true
    }
    /// the bytes on the stack times 2 in the field of AES
    #[inline(never)]
    unsafe fn xtime(&mut self) {
        self.tee(VD);
        self.get(VD);
        self.simd(110);
        self.get(VD);
        self.c32(7);
        self.simd(108);
        self.table(crypto::T_1B);
        self.simd(AND);
        self.simd(XOR);
    }

    /// PMULL and PMULL2 of 64 bits. The integer product of numbers that have only every fourth
    /// bit has the carries in the bits between them. That gives the low half, and the low half
    /// of the product with the bits in the other order is the high one.
    unsafe fn pmull(&mut self, insn: u32) {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let q = insn & (1 << 30) != 0;
        self.vget(rn);
        self.vget(rm);
        let h = q as u8 * 8;
        let mut m = [0u8; 16];
        for i in 0..8 {
            m[i as usize] = h + i;
            m[8 + i as usize] = 16 + h + i;
        }
        self.shuffle(&m);
        self.set(VC);
        self.holes(VC);
        self.simd(18);
        self.set(VD);
        self.reversed(VC);
        self.set(VC);
        self.holes(VC);
        self.simd(18);
        self.set(VC);
        self.reversed(VC);
        // the product has 127 bits
        self.c32(1);
        self.simd(205);
        self.set(VC);
        self.get(VD);
        self.get(VC);
        self.shuffle(&[0, 1, 2, 3, 4, 5, 6, 7, 24, 25, 26, 27, 28, 29, 30, 31]);
        self.vset(rd);
    }
    /// the bits of both halves of `l` in the other order
    #[inline(never)]
    unsafe fn reversed(&mut self, l: u32) {
        self.get(l);
        self.nibbles(VA, VB);
        self.look(crypto::T_REV, VA);
        self.c32(4);
        self.simd(139);
        self.look(crypto::T_REV, VB);
        self.simd(OR);
        self.set(VA);
        self.order(VA, &[7, 6, 5, 4, 3, 2, 1, 0, 15, 14, 13, 12, 11, 10, 9, 8]);
    }
    /// the low half of the product of the halves of `l`
    #[inline(never)]
    unsafe fn holes(&mut self, l: u32) {
        const M: u64 = 0x1111_1111_1111_1111;
        for h in 0..2 {
            for i in 0..4 {
                self.get(l);
                self.simd(29);
                self.b(h);
                self.c64(M << i);
                self.b(0x83);
                self.set(W0 + 4 * h as u32 + i);
            }
        }
        for r in 0..4 {
            for i in 0..4 {
                self.get(W0 + i);
                self.get(W0 + 4 + ((r + 4 - i) & 3));
                self.b(0x7e);
                if i != 0 {
                    self.b(0x85);
                }
            }
            self.c64(M << r);
            self.b(0x83);
            if r != 0 {
                self.b(0x84);
            }
        }
    }

    /// The locals with the words of the V registers, the first of them below G0 + `pool`. The
    /// rounds before left them there most of the time, and that is faster than to take them out
    /// of the vector again: a hash waits for the result of each round.
    unsafe fn words<const N: usize>(&mut self, regs: [u32; N], pool: u32) -> [[u32; 4]; N] {
        let mut out = [[0; 4]; N];
        let mut free = (1u32 << pool) - 1;
        let mut have = [false; N];
        for (k, &n) in regs.iter().enumerate() {
            for (r, l) in self.lanes {
                if r == n && l.iter().all(|&x| free >> (x - G0) & 1 != 0) {
                    out[k] = l;
                    have[k] = true;
                    l.iter().for_each(|&x| free &= !(1 << (x - G0)));
                    break;
                }
            }
        }
        for (k, &n) in regs.iter().enumerate() {
            if have[k] {
                continue;
            }
            for i in 0..4 {
                let l = G0 + free.trailing_zeros();
                free &= free - 1;
                self.vget(n);
                self.simd(27);
                self.b(i);
                self.set(l);
                out[k][i as usize] = l;
            }
        }
        self.lanes = [NO_LANES; 2];
        out
    }
    /// four locals as a vector on the stack
    #[inline(never)]
    unsafe fn vector(&mut self, l: [u32; 4]) {
        self.get(l[0]);
        self.simd(17);
        for i in 1..4 {
            self.get(l[i]);
            self.simd(28);
            self.b(i as u8);
        }
    }
    unsafe fn add(&mut self) {
        self.b(0x6a);
    }
    /// the xor of a local rotated right
    #[inline(never)]
    unsafe fn sigma(&mut self, l: u32, r: [u32; 3]) {
        for (i, n) in r.into_iter().enumerate() {
            self.get(l);
            self.c32(n);
            self.b(0x78);
            if i != 0 {
                self.b(0x73);
            }
        }
    }
    #[inline(never)]
    unsafe fn choose(&mut self, x: u32, y: u32, z: u32) {
        self.get(y);
        self.get(z);
        self.b(0x73);
        self.get(x);
        self.b(0x71);
        self.get(z);
        self.b(0x73);
    }
    #[inline(never)]
    unsafe fn majority(&mut self, x: u32, y: u32, z: u32) {
        // (x & y) ^ (z & (x ^ y))
        self.get(x);
        self.get(y);
        self.b(0x71);
        self.get(x);
        self.get(y);
        self.b(0x73);
        self.get(z);
        self.b(0x71);
        self.b(0x73);
    }
    /// SHA256H and SHA256H2: four rounds
    unsafe fn sha256(&mut self, insn: u32) {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let second = insn >> 12 & 1 != 0;
        // the state is a b c d, e f g h
        let (abcd, efgh) = if second { (rn, rd) } else { (rd, rn) };
        // the other half of the same rounds
        let both = !second && rd != rn && self.vcopy.1 == rd && {
            let c = self.vcopy.0;
            c != rn && c != rd && self.followed_by(insn & 0xffff_fc00 & !(31 << 5) | 1 << 12 | c << 5 | rn)
        } && rm != rd && rm != rn;
        let [[a, b, c, d], [e, f, g, h]] = self.words([abcd, efgh], 8);
        let mut s = [a, b, c, d, e, f, g, h];
        for i in 0..4 {
            let [a, b, c, d, e, f, g, h] = s;
            self.get(h);
            self.sigma(e, [6, 11, 25]);
            self.add();
            self.choose(e, f, g);
            self.add();
            self.vget(rm);
            self.simd(27);
            self.b(i);
            self.add();
            self.tee(h);
            self.get(d);
            self.add();
            self.set(d);
            self.get(h);
            self.sigma(a, [2, 13, 22]);
            self.add();
            self.majority(a, b, c);
            self.add();
            self.set(h);
            s = [h, a, b, c, d, e, f, g];
        }
        let [a, b, c, d, e, f, g, h] = s;
        if !second {
            self.vector([a, b, c, d]);
            self.vset(rd);
        }
        if second || both {
            self.vector([e, f, g, h]);
            self.vset(if second { rd } else { rn });
        }
        if both {
            self.lanes = [(rd, [a, b, c, d]), (rn, [e, f, g, h])];
        }
        self.cur += both as usize;
    }
    /// SHA1C, SHA1P, SHA1M: four rounds
    unsafe fn sha1(&mut self, insn: u32) {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let [[a, b, c, d]] = self.words([rd], 5);
        // the fifth of the locals
        let e = 5 * G0 + 10 - a - b - c - d;
        self.vget(rn);
        self.simd(27);
        self.b(0);
        self.set(e);
        let mut s = [a, b, c, d, e];
        for i in 0..4 {
            let [a, b, c, d, e] = s;
            self.get(e);
            self.get(a);
            self.c32(5);
            self.b(0x77);
            self.add();
            match insn >> 12 & 7 {
                0 => self.choose(b, c, d),
                1 => {
                    self.get(b);
                    self.get(c);
                    self.b(0x73);
                    self.get(d);
                    self.b(0x73);
                }
                _ => self.majority(b, c, d),
            }
            self.add();
            self.vget(rm);
            self.simd(27);
            self.b(i);
            self.add();
            self.set(e);
            self.get(b);
            self.c32(30);
            self.b(0x77);
            self.set(b);
            s = [e, a, b, c, d];
        }
        let l = [s[0], s[1], s[2], s[3]];
        self.vector(l);
        self.vset(rd);
        self.lanes[0] = (rd, l);
    }
    /// SHA512H and SHA512H2, two rounds together
    unsafe fn sha512(&mut self, insn: u32) {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let second = insn & 0x400 != 0;
        // the two of V m, V n, V d
        const M: u32 = W0;
        const N: u32 = W0 + 2;
        const D: u32 = W0 + 4;
        for (l, v) in [(M, rm), (N, rn), (D, rd)] {
            for i in 0..2u8 {
                if second && l + i as u32 == N + 1 {
                    continue;
                }
                self.vget(v);
                self.simd(29);
                self.b(i);
                self.set(l + i as u32);
            }
        }
        const HI: u32 = W0 + 6;
        const LO: u32 = W0 + 7;
        let sum = |j: &mut Jit, x: u32, y: u32, z: u32, e: u32, more: u32| {
            // choose(x, y, z), or majority(x, y, z)
            if second {
                j.get(x);
                j.get(y);
                j.b(0x83);
                j.get(x);
                j.get(y);
                j.b(0x85);
                j.get(z);
                j.b(0x83);
            } else {
                j.get(y);
                j.get(z);
                j.b(0x85);
                j.get(x);
                j.b(0x83);
                j.get(z);
            }
            j.b(0x85);
            for (i, n) in if second { [28, 34, 39] } else { [14, 18, 41] }.into_iter().enumerate() {
                j.get(e);
                j.c64(n);
                j.b(0x8a);
                if i != 0 {
                    j.b(0x85);
                }
            }
            j.b(0x7c);
            j.get(more);
            j.b(0x7c);
        };
        if second {
            sum(self, N, M + 1, M, M, D + 1);
            self.set(HI);
            sum(self, HI, M, M + 1, HI, D);
        } else {
            sum(self, M + 1, N, N + 1, M + 1, D + 1);
            self.tee(HI);
            self.get(M);
            self.b(0x7c);
            self.set(LO);
            sum(self, LO, M + 1, N, LO, D);
        }
        self.simd(18);
        self.get(HI);
        self.simd(30);
        self.b(1);
        self.vset(rd);
    }
    /// the xor of the halves of a vector rotated right by two numbers and shifted by a third
    #[inline(never)]
    unsafe fn wsigma(&mut self, l: u32, r: [u32; 3]) {
        self.get(l);
        self.c32(r[2]);
        self.simd(205);
        for n in [r[0], r[1]] {
            self.get(l);
            self.c32(n);
            self.simd(205);
            self.simd(XOR);
            self.get(l);
            self.c32(64 - n);
            self.simd(203);
            self.simd(XOR);
        }
    }
    /// the xor of the words of a vector rotated right by two numbers and shifted by a third
    #[inline(never)]
    unsafe fn vsigma(&mut self, l: u32, r: [u32; 3]) {
        self.get(l);
        self.c32(r[2]);
        self.simd(173);
        for n in [r[0], r[1]] {
            self.get(l);
            self.c32(n);
            self.simd(173);
            self.simd(XOR);
            self.get(l);
            self.c32(32 - n);
            self.simd(171);
            self.simd(XOR);
        }
    }
    #[inline(never)]
    unsafe fn rol1(&mut self, l: u32) {
        self.get(l);
        self.c32(1);
        self.simd(171);
        self.get(l);
        self.c32(31);
        self.simd(173);
        self.simd(OR);
    }

    /// AES, SHA-1 and SHA-2, PMULL of 64 bits. False: not one of them.
    #[inline(never)]
    pub(super) unsafe fn crypto(&mut self, insn: u32) -> bool {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        if insn & 0xffff_cc00 == 0x4e28_4800 {
            return self.aes(insn);
        }
        if insn & 0xbfe0_fc00 == 0x0ee0_e000 {
            self.pmull(insn);
            return true;
        }
        if insn & 0xffe0_8c00 == 0x5e00_0000 {
            match insn >> 12 & 7 {
                0..=2 => self.sha1(insn),
                3 => {
                    // SHA1SU0
                    self.vget(rd);
                    self.vget(rn);
                    self.shuffle(&[8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
                    self.vget(rd);
                    self.simd(XOR);
                    self.vget(rm);
                    self.simd(XOR);
                    self.vset(rd);
                }
                4 | 5 => self.sha256(insn),
                6 => {
                    // SHA256SU1: the last two words need the first two
                    self.vget(rd);
                    self.vget(rn);
                    self.vget(rm);
                    self.shuffle(&[4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
                    self.simd(174);
                    self.set(VD);
                    self.vget(rm);
                    self.vconst(&[0; 16]);
                    self.shuffle(&[8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
                    self.set(VC);
                    self.get(VD);
                    self.vsigma(VC, [17, 19, 10]);
                    self.simd(174);
                    self.set(VD);
                    self.vconst(&[0; 16]);
                    self.get(VD);
                    self.shuffle(&[0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23]);
                    self.set(VC);
                    self.get(VD);
                    self.vsigma(VC, [17, 19, 10]);
                    self.simd(174);
                    self.vset(rd);
                }
                _ => return false,
            }
            return true;
        }
        if insn & 0xffff_fc00 == 0xcec0_8000 {
            // SHA512SU0
            self.vget(rd);
            self.vget(rn);
            self.shuffle(&[8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
            self.set(VC);
            self.vget(rd);
            self.wsigma(VC, [1, 8, 7]);
            self.simd(206);
            self.vset(rd);
            return true;
        }
        match insn & 0xffe0_fc00 {
            0xce60_8000 | 0xce60_8400 => {
                self.sha512(insn);
                return true;
            }
            0xce60_8800 => {
                // SHA512SU1
                self.vget(rd);
                self.vget(rm);
                self.simd(206);
                self.vget(rn);
                self.set(VC);
                self.wsigma(VC, [19, 61, 6]);
                self.simd(206);
                self.vset(rd);
                return true;
            }
            _ => {}
        }
        if insn & 0xffff_cc00 == 0x5e28_0800 {
            match insn >> 12 & 3 {
                0 => {
                    // SHA1H
                    self.vconst(&[0; 16]);
                    self.vget(rn);
                    self.simd(27);
                    self.b(0);
                    self.c32(30);
                    self.b(0x77);
                    self.simd(28);
                    self.b(0);
                    self.vset(rd);
                }
                1 => {
                    // SHA1SU1
                    self.vget(rn);
                    self.vconst(&[0; 16]);
                    self.shuffle(&[4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
                    self.vget(rd);
                    self.simd(XOR);
                    self.set(VC);
                    self.rol1(VC);
                    self.set(VC);
                    // the last word also has the first one, rotated once more
                    self.vconst(&[0; 16]);
                    self.get(VC);
                    self.shuffle(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16, 17, 18, 19]);
                    self.set(VD);
                    self.rol1(VD);
                    self.get(VC);
                    self.simd(XOR);
                    self.vset(rd);
                }
                2 => {
                    // SHA256SU0
                    self.vget(rd);
                    self.vget(rn);
                    self.shuffle(&[4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
                    self.set(VC);
                    self.vget(rd);
                    self.vsigma(VC, [7, 18, 3]);
                    self.simd(174);
                    self.vset(rd);
                }
                _ => return false,
            }
            return true;
        }
        false
    }
}
