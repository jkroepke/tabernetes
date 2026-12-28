// SPDX-License-Identifier: MIT
//! Code of the JIT for half precision. Wasm has no f16, but single precision has every value of half
//! precision and more than twice as many digits: a sum, a product or a quotient that is rounded to single
//! precision first and to half precision then is the same as the one that is rounded once. Only the sum of
//! FMLA is not, if the first rounding leaves it right between two halves: its error decides then (`fused`).
//!
//! An infinity, a NaN and a result that is too large are the work of the interpreter.

use super::*;

const ANDNOT: u32 = 79;
const SELECT: u32 = 82;
// i16x8
const ABS16: u32 = 128;
const NARROW: u32 = 133;
const ADD16: u32 = 142;
const SUB16: u32 = 145;
const MIN16: u32 = 150;
const MAX16: u32 = 152;
const MAX16U: u32 = 153;
const GE16U: u32 = 54;
// f32x4
const FLT: u32 = 67;
const FGT: u32 = 68;
const FABS: u32 = 224;
const FNEG: u32 = 225;
const FADD: u32 = 228;
const FSUB: u32 = 229;
const FMUL: u32 = 230;
const FDIV: u32 = 231;
const FMA: u32 = 0x105;
const FNMA: u32 = 0x106;

// v128: two that every step may use, the operands and the result as singles, the low four and the high four
const P: u32 = VT0;
const Q: u32 = VT0 + 1;
const A: [u32; 2] = [VT0 + 2, VT0 + 3];
const N: [u32; 2] = [VT0 + 4, VT0 + 5];
const M: [u32; 2] = [VT0 + 6, VH];
const S: [u32; 2] = [VH + 1, VH + 2];
/// the upper 16 bits of the singles of the result
const TOP: u32 = VH + 3;
/// their exponents, at least the one of the smallest normal half
const EXP: u32 = VH + 4;
/// the upper 16 bits of what is added to them to round
const ROUND: u32 = VH + 5;
/// their digits as a half has them, with the sign
const DIGITS: u32 = VH + 6;
/// the largest of the operands without their signs, and of the result
const LARGEST: u32 = VH + 7;

const INF: u64 = 0x7c00;
/// from the exponent of a half to the one of a single
const UP: f64 = (1u128 << 112) as f64;
/// an exponent of single precision, in the upper 16 bits
const fn exponent(e: i32) -> u64 {
    ((e + 127) as u64) << 7
}

#[derive(Clone, Copy, PartialEq)]
enum Do {
    Add,
    Sub,
    Distance,
    Mul,
    Div,
    Mla,
    Mls,
}

impl Jit {
    /// the halves on the stack `op` a constant
    unsafe fn with(&mut self, v: u64, op: u32) {
        self.vconst(&lanes(v, 2));
        self.simd(op);
    }

    /// The halves on the stack as singles, the low four and, if `q`, the high four. With the exponent and
    /// the digits at the places of a single they are 2^-112 of their value, the subnormal ones too. `up`
    /// more powers of two make them larger.
    unsafe fn singles(&mut self, to: [u32; 2], q: bool, up: i32) {
        self.tee(P);
        self.with(0x7fff, AND);
        if to != N {
            self.get(LARGEST);
            self.simd(MAX16U);
        }
        self.set(LARGEST);
        self.get(P);
        self.shift(SHL[1] + 1, 3);
        self.with(0x8fff, AND);
        self.set(Q);
        self.get(P);
        self.shift(SHL[1], 13);
        self.set(P);
        for (part, to) in to.into_iter().enumerate().take(1 + q as usize) {
            self.mix(P, Q, &zip(2, part));
            if up != 0 {
                self.vconst(&lanes(exponent(up) << 16, 4));
                self.simd(FMUL);
            }
            self.set(to);
        }
    }

    /// S rounded to the digits of a half, on the stack: the last digit of 1.5 * 2^(e + 13) is the one of a
    /// half with the exponent e, so the addition rounds, to even, and to the digits of a subnormal half too.
    /// Then the lower 16 bits of the sum are the digits. `odd` is added to them before they are rounded.
    unsafe fn round(&mut self, q: bool, odd: bool) {
        for part in 0..=q as usize {
            self.vconst(&lanes(odd as u64, 2));
            self.get(ROUND);
            self.shuffle(&zip(2, part));
            self.get(S[part]);
            self.simd(FADD);
            self.set(P + part as u32);
        }
        self.mix(P, P + q as u32, &unzip(2, 0));
    }
    /// TOP, EXP, ROUND and DIGITS of the singles in S, which are 2^`up` of the numbers
    unsafe fn digits(&mut self, q: bool, up: i32) {
        self.mix(S[0], S[q as usize], &unzip(2, 1));
        self.tee(TOP);
        self.with(0x7f80, AND);
        self.with(exponent(up - 14), MAX16);
        self.tee(EXP);
        self.with((13 << 7) + 0x40, ADD16);
        self.set(ROUND);
        self.round(q, false);
        self.set(DIGITS);
    }
    /// The halves of them without a sign, on the stack. One that is too large has at least the bits of
    /// infinity, up to 2^48.
    unsafe fn magnitude(&mut self, up: i32) {
        self.get(DIGITS);
        self.simd(ABS16);
        // the first digit of a normal number is 1 more in the exponent
        self.get(EXP);
        self.with((0x780 - ((up as i64) << 7)) as u64, ADD16);
        self.shift(SHL[1], 3);
        self.simd(ADD16);
    }
    /// with the sign of the singles
    unsafe fn signed(&mut self) {
        self.get(TOP);
        self.with(0x7fff, ANDNOT);
        self.simd(OR);
    }

    /// DIGITS for S = A + N * M (or A - N * M), whose product is exact. A single right between two halves
    /// became the even one, but if it was rounded itself, the sum is next to one of the two.
    unsafe fn fused(&mut self, q: bool, m: [u32; 2], minus: bool) {
        // one more on both sides changes nothing, except there: this is the other one
        self.round(q, true);
        self.with(1, SUB16);
        self.tee(Q);
        self.get(DIGITS);
        self.simd(XOR);
        self.simd(ANY);
        self.if_();
        for part in 0..=q as usize {
            // TwoSum: the error of the sum
            let (a, p, s) = (A[part], N[part], S[part]);
            self.op2(p, m[part], FMUL);
            if minus {
                self.simd(FNEG);
            }
            self.set(p);
            self.op2(s, p, FSUB);
            self.set(P);
            self.get(p);
            self.op2(s, P, FSUB);
            self.simd(FSUB);
            self.op2(a, P, FSUB);
            self.simd(FADD);
            self.set(a);
        }
        for (error, one) in [(FGT, MAX16), (FLT, MIN16)] {
            self.op2(DIGITS, Q, one);
            self.get(DIGITS);
            for part in [0, q as usize] {
                self.get(A[part]);
                self.vconst(&[0; 16]);
                self.simd(error);
            }
            self.simd(NARROW);
            self.simd(SELECT);
            self.set(DIGITS);
        }
        self.end();
    }

    /// An instruction with halves. False: it has no code here.
    pub(super) unsafe fn half(&mut self, insn: u32) -> bool {
        let (rd, rn, rm) = (insn & 31, insn >> 5 & 31, insn >> 16 & 31);
        let q = insn & (1 << 30) != 0;
        match insn & 0xbfff_fc00 {
            0x0e21_7800 => return self.fcvtl(insn, None),
            0x0e21_6800 => return self.fcvtn(insn, None),
            _ => {}
        }
        match insn & 0xffff_fc00 {
            0x1ee2_4000 => return self.fcvtl(insn, Some(&LOW16)),
            0x1e23_c000 => return self.fcvtn(insn, Some(&LOW32)),
            _ => {}
        }
        let element = insn & 0xbfc0_0400 == 0x0f00_0000;
        let op = if element {
            match insn >> 12 & 15 {
                1 => Do::Mla,
                5 => Do::Mls,
                9 => Do::Mul,
                _ => return false,
            }
        } else if insn & 0x9f60_c400 == 0x0e40_0400 {
            match (insn >> 29 & 1, insn >> 23 & 1, insn >> 11 & 7) {
                (0, 0, 1) => Do::Mla,
                (0, 1, 1) => Do::Mls,
                (0, 0, 2) => Do::Add,
                (0, 1, 2) => Do::Sub,
                (1, 1, 2) => Do::Distance,
                (1, 0, 3) => Do::Mul,
                (1, 0, 7) => Do::Div,
                _ => return false,
            }
        } else {
            return false;
        };
        let (sum, minus) = (matches!(op, Do::Mla | Do::Mls), op == Do::Mls);
        (self.fp, self.flushes) = (true, true);
        // The operands stay as small as `singles` leaves them. That is too small for a product: with
        // 2^-97 of it, 1 in the last digit of the smallest one is still a single.
        let (up, factor) = match op {
            Do::Div => (0, 0),
            Do::Add | Do::Sub | Do::Distance => (-112, 0),
            _ => (-97, 127),
        };
        self.vget(rn);
        self.singles(N, q, 0);
        let m = if element {
            self.vget(rm & 15);
            self.get(L_V + (rm & 15));
            self.shuffle(&splat(insn >> 9 & 4 | insn >> 20 & 3, 2));
            self.singles(M, false, factor);
            [M[0]; 2]
        } else {
            self.vget(rm);
            self.singles(M, q, factor);
            M
        };
        if sum {
            self.vget(rd);
            self.singles(A, q, up + 112);
        }
        for part in 0..=q as usize {
            self.get(N[part]);
            self.get(m[part]);
            if sum && FUSED != 0 {
                self.get(A[part]);
                self.simd(if minus { FNMA } else { FMA });
            } else {
                self.simd(match op {
                    Do::Add => FADD,
                    Do::Sub | Do::Distance => FSUB,
                    Do::Div => FDIV,
                    _ => FMUL,
                });
                if minus {
                    self.simd(FNEG);
                }
                if sum {
                    self.get(A[part]);
                    self.simd(FADD);
                }
            }
            self.set(S[part]);
        }
        self.digits(q, up);
        if sum {
            self.fused(q, m, minus);
        }
        self.magnitude(up);
        self.tee(P);
        self.get(LARGEST);
        self.simd(MAX16U);
        if op == Do::Div {
            // infinity, for which `magnitude` says nothing
            self.get(EXP);
            self.with(INF - exponent(16), ADD16);
            self.simd(MAX16U);
        }
        self.cut(if q { None } else { Some(&LOW64) });
        // infinity, or 0 with FPCR.FZ16: then the interpreter does it all
        self.own(HALF_AT);
        self.simd(0);
        self.u(3);
        self.u(off(HALF_AT));
        self.simd(GE16U);
        self.simd(ANY);
        self.bail_if();
        self.get(P);
        if op != Do::Distance {
            self.signed();
        }
        self.vout(rd, q);
        true
    }

    /// FCVTL, FCVTL2, FCVT Sd, Hn
    unsafe fn fcvtl(&mut self, insn: u32, scalar: Mask) -> bool {
        (self.fp, self.flushes) = (true, true);
        self.vget(insn >> 5 & 31);
        self.cut(scalar);
        self.widen(1, false, scalar.is_none() && insn & (1 << 30) != 0);
        self.shift(SHL[2], 13);
        self.vconst(&lanes(0x8fff_e000, 4));
        self.simd(AND);
        self.fconst(UP, false);
        self.simd(FMUL);
        self.tee(VT0);
        self.simd(FABS);
        self.fconst(65536.0, false);
        self.simd(FLT);
        self.simd(163);
        self.settle(insn);
        true
    }
    /// FCVTN, FCVTN2, FCVT Hd, Sn
    unsafe fn fcvtn(&mut self, insn: u32, scalar: Mask) -> bool {
        (self.fp, self.flushes) = (true, true);
        let (single, magnitude, power) = (A[0], P, Q);
        self.vget(insn >> 5 & 31);
        self.cut(scalar);
        self.tee(single);
        self.simd(FABS);
        self.tee(magnitude);
        self.vconst(&lanes(0x7f80_0000, 4));
        self.simd(AND);
        self.vconst(&lanes(exponent(-14) << 16, 4));
        self.simd(LANES[2][MAX_S]);
        self.set(power);
        // As in `digits`: 1.5 * 2^(e + 13), and 15 * 2^e more, which is what `magnitude` adds. So the
        // lower 16 bits are the half but for its exponent.
        self.get(power);
        self.fconst(12288.0 + 15.0, false);
        if FUSED != 0 {
            self.get(magnitude);
            self.simd(FMA);
        } else {
            self.simd(FMUL);
            self.get(magnitude);
            self.simd(FADD);
        }
        self.get(power);
        self.shift(SHL[2] + 2, 13);
        self.simd(LANES[2][ADD]);
        self.op2(single, magnitude, XOR);
        self.shift(SHL[2] + 2, 16);
        self.simd(OR);
        if scalar.is_none() && insn & (1 << 30) != 0 {
            self.set(single);
            self.vget(insn & 31);
            self.mix(single, single, &unzip(2, 0));
            self.shuffle(&LOWS);
        } else {
            self.vconst(&[0; 16]);
            self.shuffle(&unzip(2, 0));
        }
        self.get(magnitude);
        // from here on they are rounded to infinity
        self.fconst(65520.0, false);
        self.simd(FLT);
        self.set(Q);
        self.set(VT0);
        self.get(Q);
        self.simd(163);
        self.settle(insn);
        true
    }
}
