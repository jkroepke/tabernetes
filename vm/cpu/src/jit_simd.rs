// SPDX-License-Identifier: MIT
//! More code of the JIT for vectors: what NumPy, OpenBLAS, the codecs of images and the
//! vector code of the JVM and of V8 run. The arithmetic by an element, compares, rounding and
//! conversions of floats, narrowing and saturating integers, dot products, and the loads and
//! stores that interleave registers. Each one was a call of the interpreter's function, or an
//! exit of the module.
//!
//! An instruction has the code for the usual case and a check: with a NaN, a lane that
//! saturates in a way that Wasm has no operation for, or a shift by another count per lane,
//! the function of the interpreter does it (`settle`), with the flags of FPSR and the NaN rules.
//! Arithmetic leaves the module instead (`settle_finite`): V8 keeps no register over a call.

use super::*;

#[path = "jit_half.rs"]
mod half_code;

// v128
const VA: u32 = VT0 + 2;
const VB: u32 = VT0 + 3;
const VC: u32 = VT0 + 4;
const VD: u32 = VT0 + 5;
const VE: u32 = VT0 + 6;
/// what is left of a result
type Mask = Option<&'static [u8; 16]>;

const NOT: u32 = 77;
const AND: u32 = 78;
const OR: u32 = 80;
const XOR: u32 = 81;
const ANY: u32 = 83;
/// shl, shr_s, shr_u of lanes of 1, 2, 4, 8 bytes: SHL + 0, 1, 2
const SHL: [u32; 4] = [107, 139, 171, 203];
/// columns of `LANES`
const ADD: usize = 0;
const SUB: usize = 1;
const EQ: usize = 2;
const GT_S: usize = 3;
const GE_S: usize = 5;
const MIN_S: usize = 7;
const MAX_S: usize = 9;
const ABS: usize = 12;
const NEG: usize = 13;
const NE: usize = 14;

/// the lane of `bytes` bytes at `at` everywhere
fn splat(at: u32, bytes: u32) -> [u8; 16] {
    core::array::from_fn(|i| (at * bytes + i as u32 % bytes) as u8)
}
/// a lane of `bytes` bytes with the value v, everywhere
fn lanes(v: u64, bytes: usize) -> [u8; 16] {
    core::array::from_fn(|i| (v >> (8 * (i % bytes))) as u8)
}
/// the even (0) or the odd (1) lanes of two registers
fn unzip(bytes: usize, odd: usize) -> [u8; 16] {
    core::array::from_fn(|i| ((2 * (i / bytes) + odd) * bytes + i % bytes) as u8)
}
/// the lanes of the low (0) or the high (1) halves of two registers in turns
fn zip(bytes: usize, high: usize) -> [u8; 16] {
    core::array::from_fn(|i| {
        let lane = i / bytes;
        (16 * (lane & 1) + (lane / 2) * bytes + high * 8 + i % bytes) as u8
    })
}
/// a register turned by n bytes, for a fold of its lanes
fn turned(n: usize) -> [u8; 16] {
    core::array::from_fn(|i| ((i + n) & 15) as u8)
}
const HIGH: [u8; 16] = [8, 9, 10, 11, 12, 13, 14, 15, 8, 9, 10, 11, 12, 13, 14, 15];
/// the low halves of two registers
const LOWS: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23];

/// how a float becomes an integral one
#[derive(Clone, Copy, PartialEq)]
enum Round {
    Near,
    Down,
    Up,
    Zero,
    Away,
}

impl Jit {
    // --- small steps ---
    #[inline(never)]
    unsafe fn op2(&mut self, a: u32, b: u32, op: u32) {
        self.get(a);
        self.get(b);
        self.simd(op);
    }
    /// v shifted by a constant
    unsafe fn shift(&mut self, op: u32, n: u32) {
        self.c32(n);
        self.simd(op);
    }
    pub(super) unsafe fn cut(&mut self, m: Mask) {
        if let Some(m) = m {
            self.vconst(m);
            self.simd(AND);
        }
    }
    #[inline(never)]
    unsafe fn mix(&mut self, a: u32, b: u32, m: &[u8; 16]) {
        self.get(a);
        self.get(b);
        self.shuffle(m);
    }
    /// QC is set if the i32 on the stack is not zero
    pub(super) unsafe fn qc_if(&mut self) {
        self.looks |= O_WRITE;
        self.if_();
        self.regs();
        self.regs();
        self.mem(0x28, 2, 284);
        self.c32(1 << 27);
        self.b(0x72);
        self.mem(0x36, 2, 284);
        self.end();
    }
    /// V rd = VT0 if the i32 on the stack is not zero, else what the interpreter makes of it
    #[inline(never)]
    unsafe fn settle(&mut self, insn: u32) {
        let rd = insn & 31;
        self.observed();
        self.b(0x45);
        self.if_();
        self.regs();
        self.c32(insn);
        self.c32(4);
        self.cpu_call(crypto_helper);
        self.bail_if();
        self.regs();
        self.simd(0);
        self.u(3);
        self.u(288 + 16 * rd);
        self.set(VT0);
        self.end();
        self.get(VT0);
        self.vset(rd);
    }
    /// V rd = VT0 if all of its lanes are finite numbers, else the interpreter does the
    /// instruction: a call in the code of a matrix multiplication makes it a quarter slower,
    /// because the engine keeps no register over one.
    #[inline(never)]
    pub(super) unsafe fn settle_finite(&mut self, rd: u32, dbl: bool) {
        self.looks |= O_CHECK;
        if self.w.on {
            self.delay(rd, dbl);
            return;
        }
        if self.fz && !self.exact {
            self.all_finite(VT0, dbl);
            self.b(0x45);
        } else {
            self.overflown(VT0, dbl);
        }
        self.bail_if();
        self.get(VT0);
        self.flushed(dbl);
        self.vset(rd);
        self.flush_done(rd, dbl);
    }
    /// Is a lane of l an infinity or a NaN? x - x is a NaN for these and 0 for all others.
    pub(super) unsafe fn overflown(&mut self, l: u32, dbl: bool) {
        self.op2(l, l, if dbl { 241 } else { 229 });
        self.simd(ANY);
    }
    /// is every lane of l a finite number?
    unsafe fn all_finite(&mut self, l: u32, dbl: bool) {
        self.get(l);
        self.simd(if dbl { 236 } else { 224 });
        self.vconst(&if dbl { lanes(f64::INFINITY.to_bits(), 8) } else { lanes(f32::INFINITY.to_bits() as u64, 4) });
        self.simd(if dbl { 73 } else { 67 });
        self.no_tie(l, dbl);
        self.simd(if dbl { 195 } else { 163 });
    }
    /// is no lane of l a NaN?
    unsafe fn ordered(&mut self, l: u32, dbl: bool) {
        self.op2(l, l, if dbl { 71 } else { 65 });
        self.simd(if dbl { 195 } else { 163 });
    }
    unsafe fn fconst(&mut self, v: f64, dbl: bool) {
        self.vconst(&if dbl { lanes(v.to_bits(), 8) } else { lanes((v as f32).to_bits() as u64, 4) });
    }

    /// The vectors of `insn` that have code here. False: not one of them.
    pub(super) unsafe fn vectors(&mut self, insn: u32) -> bool {
        if self.half(insn) {
            return true;
        }
        if insn & 0x7f00_0000 == 0x1e00_0000 {
            return self.scalar_float(insn);
        }
        let scalar = insn & (1 << 28) != 0;
        if insn & 0x9e00_0000 != 0x0e00_0000 && insn & 0xde00_0000 != 0x5e00_0000 {
            return false;
        }
        if insn & (1 << 24) != 0 {
            return if insn & 0x400 == 0 {
                self.by_element(insn, scalar)
            } else if insn & 0x0078_0000 != 0 && insn & (1 << 23) == 0 {
                self.shift_narrow(insn, scalar)
            } else {
                false
            };
        }
        if insn & 0x0020_0400 == 0x0020_0400 {
            return if (insn >> 11) & 31 >= 0x18 { self.same_float(insn, scalar) } else { self.same_int(insn, scalar) };
        }
        match insn & 0x003e_0c00 {
            0x0020_0800 => return self.one_register(insn, scalar),
            0x0030_0800 => return self.across(insn, scalar),
            _ => {}
        }
        if scalar {
            return false;
        }
        if insn & 0x0020_0c00 == 0x0020_0000 {
            return self.long(insn);
        }
        if insn & 0x00e0_fc00 == 0x0080_9400 {
            // SDOT, UDOT
            self.vget((insn >> 16) & 31);
            self.set(VB);
            self.dot(insn);
            return true;
        }
        if insn & 0xbfe0_fc00 == 0x0e00_2c00 {
            return self.smov(insn);
        }
        false
    }

    unsafe fn smov(&mut self, insn: u32) -> bool {
        let q = insn & (1 << 30) != 0;
        let imm5 = (insn >> 16) & 31;
        let size = imm5.trailing_zeros();
        if size > 1 + q as u32 {
            return false;
        }
        self.vget((insn >> 5) & 31);
        self.simd([21, 24, 27][size as usize]);
        self.b((imm5 >> (size + 1)) as u8);
        if q {
            self.b(0xac);
        }
        self.wz(insn & 31, q);
        true
    }

    // --- floats ---

    /// Rounds the vector on the stack; `VE` is overwritten.
    unsafe fn rounded(&mut self, how: Round, dbl: bool) {
        if how == Round::Away {
            // the largest number below a half with the sign of x, then towards zero
            self.tee(VE);
            self.get(VE);
            self.vconst(&if dbl { lanes(1 << 63, 8) } else { lanes(1 << 31, 4) });
            self.simd(AND);
            self.vconst(&if dbl { lanes(0x3fdf_ffff_ffff_ffff, 8) } else { lanes(0x3eff_ffff, 4) });
            self.simd(OR);
            self.simd(if dbl { 240 } else { 228 });
        }
        self.simd(match how {
            Round::Near => [106, 148],
            Round::Down => [104, 117],
            Round::Up => [103, 116],
            _ => [105, 122],
        }[dbl as usize]);
    }

    /// FMLA, FMLS, FMUL and FMULX, integers and dot products by an element
    unsafe fn by_element(&mut self, insn: u32, scalar: bool) -> bool {
        let (rd, rn) = (insn & 31, (insn >> 5) & 31);
        let q = insn & (1 << 30) != 0;
        let u = insn & (1 << 29) != 0;
        let size = (insn >> 22) & 3;
        let (h, l, m) = ((insn >> 11) & 1, (insn >> 21) & 1, (insn >> 20) & 1);
        let opcode = (insn >> 12) & 15;
        match opcode {
            1 | 5 | 9 if size >= 2 && !(u && opcode != 9) => {
                let dbl = size == 3;
                if (dbl && (l != 0 || (!q && !scalar))) || (opcode != 9 && FUSED == 0) {
                    return false;
                }
                let both = [rn, rd];
                self.fp = true;
                self.varg(rn, dbl);
                self.vget((insn >> 16) & 31);
                self.vget((insn >> 16) & 31);
                self.shuffle(&if dbl { splat(h, 8) } else { splat(h << 1 | l, 4) });
                if !self.normal(&[(insn >> 16) & 31], dbl) {
                    self.flushed(dbl);
                }
                if opcode == 9 {
                    self.simd(if dbl { 242 } else { 230 });
                } else {
                    self.varg(rd, dbl);
                    self.simd(if dbl { 0x107 } else { 0x105 } + (opcode == 5) as u32);
                }
                self.cut(width(scalar, q, 2 + dbl as u32));
                self.set(VT0);
                let bytes = kept(scalar, q, 2 + dbl as u32);
                self.hands_on(&both[..1 + (opcode != 9) as usize], bytes);
                self.settle_finite(rd, dbl);
                self.known(rd, bytes, Some(dbl));
                true
            }
            0xc | 0xd if !u && !scalar && matches!(size, 1 | 2) => {
                let (idx, rm) = if size == 1 { (h << 2 | l << 1 | m, (insn >> 16) & 15) } else { (h << 1 | l, (insn >> 16) & 31) };
                self.vget(rm);
                self.vget(rm);
                self.shuffle(&splat(idx, 1 << size));
                self.set(VB);
                self.high_mul(insn, size, opcode == 0xd);
                true
            }
            0xe if !scalar && size == 2 => {
                self.vget((insn >> 16) & 31);
                self.vget((insn >> 16) & 31);
                self.shuffle(&splat(h << 1 | l, 4));
                self.set(VB);
                self.dot(insn);
                true
            }
            _ => false,
        }
    }

    unsafe fn same_float(&mut self, insn: u32, scalar: bool) -> bool {
        let (rn, rm) = ((insn >> 5) & 31, (insn >> 16) & 31);
        let q = insn & (1 << 30) != 0;
        let dbl = insn & (1 << 22) != 0;
        if dbl && !q && !scalar {
            return false;
        }
        let key = ((insn >> 29) & 1) << 4 | ((insn >> 23) & 1) << 3 | (insn >> 11) & 7;
        if scalar && !matches!(key, 0x03 | 0x04 | 0x07 | 0x0f | 0x14 | 0x15 | 0x1a | 0x1c | 0x1d) {
            return false;
        }
        let base = if dbl { 240 } else { 228 };
        let (min, max) = (base + 4, base + 5);
        let m = width(scalar, q, 2 + dbl as u32);
        match key {
            // FMAXNM, FMINNM, FMULX, FABD
            0x00 | 0x08 | 0x03 | 0x1a => {
                self.varg(rn, dbl);
                self.varg(rm, dbl);
                self.simd(match key {
                    0x00 => max,
                    0x08 => min,
                    0x03 => base + 2,
                    _ => base + 1,
                });
                if key == 0x1a {
                    self.simd(base - 4);
                }
                self.cut(m);
                self.set(VT0);
                if key & 7 != 0 {
                    self.fp = true;
                    if key == 0x1a {
                        self.hands_on(&[rn, rm], kept(scalar, q, 2 + dbl as u32));
                        self.exact = true;
                    }
                    self.settle_finite(insn & 31, dbl);
                    self.known(insn & 31, kept(scalar, q, 2 + dbl as u32), Some(dbl));
                    return true;
                }
            }
            // FRECPS: 2 - a * b, and FRSQRTS: (3 - a * b) / 2, both rounded once: a half of the result is
            // exact, because it is never that small. (An infinity times zero is a NaN here and a number for Arm.)
            0x07 | 0x0f if FUSED != 0 => {
                self.varg(rn, dbl);
                self.varg(rm, dbl);
                self.fconst(if key == 0x07 { 2.0 } else { 3.0 }, dbl);
                self.simd(if dbl { 0x108 } else { 0x106 });
                if key == 0x0f {
                    self.fconst(0.5, dbl);
                    self.simd(base + 2);
                }
                self.cut(m);
                self.set(VT0);
                self.fp = true;
                self.hands_on(&[rn, rm], kept(scalar, q, 2 + dbl as u32));
                self.exact = true;
                self.settle_finite(insn & 31, dbl);
                self.known(insn & 31, kept(scalar, q, 2 + dbl as u32), Some(dbl));
                return true;
            }
            // FCMEQ, FCMGE, FCMGT, FACGE, FACGT
            0x04 | 0x14 | 0x1c | 0x15 | 0x1d => {
                for (r, l) in [(rn, VA), (rm, VB)] {
                    self.varg(r, dbl);
                    if key & 7 == 5 {
                        self.simd(base - 4);
                    }
                    self.set(l);
                }
                let from = [(rn, VA), (rm, VB)].map(|(r, l)| (!self.finite(&[r], dbl) && !(rn == rm && l == VB)).then_some(l));
                self.compare(insn & 31, dbl, if key == 4 { 0 } else if key & 8 != 0 { 3 } else { 5 }, m, from);
                return true;
            }
            // FADDP, FMAXP, FMINP, FMAXNMP, FMINNMP
            0x10 | 0x18 | 0x12 | 0x16 | 0x1e => {
                let bytes = 4 << dbl as usize;
                for odd in 0..2 {
                    self.vget(rn);
                    self.vget(rm);
                    let mut s = unzip(bytes, odd);
                    if !q {
                        for i in 4..8 {
                            s[i] += 8;
                        }
                    }
                    self.shuffle(&s);
                    if !self.normal(&[rn, rm], dbl) {
                        self.flushed(dbl);
                    }
                }
                self.simd(match key {
                    0x12 => base,
                    0x10 | 0x16 => max,
                    _ => min,
                });
                self.cut(m);
                self.set(VT0);
                if key == 0x12 {
                    self.fp = true;
                    self.hands_on(&[rn, rm], kept(false, q, 0));
                    self.exact = true;
                    self.settle_finite(insn & 31, dbl);
                    self.known(insn & 31, kept(scalar, q, 2 + dbl as u32), Some(dbl));
                    return true;
                }
            }
            _ => return false,
        }
        self.settle_ordered(insn, &[rn, rm], dbl, kept(scalar, q, 2 + dbl as u32));
        true
    }
    /// V rd = VA (op) VB: eq 0, ne 1, lt 2, gt 3, le 4, ge 5. `from`: registers that these are from and
    /// that may have a NaN. For one, the result is right, and only the flag of FPSR is missing.
    unsafe fn compare(&mut self, rd: u32, dbl: bool, op: u32, m: Mask, from: [Option<u32>; 2]) {
        let eq = if dbl { 71 } else { 65 };
        self.fp = true;
        self.op2(VA, VB, eq + op);
        self.cut(m);
        self.set(VT0);
        let mut some = false;
        for l in from.into_iter().flatten() {
            self.op2(l, l, eq + 1);
            if some {
                self.simd(OR);
            }
            some = true;
        }
        if some {
            self.looks |= O_WRITE;
            self.cut(m);
            self.tee(VC);
            self.simd(ANY);
            self.if_();
            self.regs();
            self.regs();
            self.mem(0x28, 2, 284);
            if op == 0 {
                // FCMEQ: only one that signals
                self.vconst(&[0; 16]);
                for l in from.into_iter().flatten() {
                    self.op2(l, l, eq + 1);
                    self.get(l);
                    self.vconst(&if dbl { lanes(1 << 51, 8) } else { lanes(1 << 22, 4) });
                    self.simd(AND);
                    self.vconst(&[0; 16]);
                    self.simd(LANES[2 + dbl as usize][EQ]);
                    self.simd(AND);
                    self.simd(OR);
                }
                self.cut(m);
                self.simd(ANY);
            } else {
                self.c32(1);
            }
            self.b(0x72);
            self.mem(0x36, 2, 284);
            self.end();
        }
        self.get(VT0);
        self.vset(rd);
    }
    /// V rd = VT0, what a minimum, a maximum or a rounding gives. The interpreter does it if there is a
    /// NaN in the result.
    unsafe fn settle_ordered(&mut self, insn: u32, from: &[u32], dbl: bool, bytes: u8) {
        let rd = insn & 31;
        self.fp = true;
        let finite = self.finite(from, dbl);
        if finite {
            self.get(VT0);
            self.vset(rd);
        } else {
            self.ordered(VT0, dbl);
            self.settle(insn);
        }
        self.known(rd, bytes, finite.then_some(dbl));
        self.flush_done(rd, dbl);
    }

    /// two-register miscellaneous
    unsafe fn one_register(&mut self, insn: u32, scalar: bool) -> bool {
        let (rd, rn) = (insn & 31, (insn >> 5) & 31);
        let q = insn & (1 << 30) != 0;
        let u = insn & (1 << 29) != 0;
        let size = ((insn >> 22) & 3) as usize;
        let hi = size & 2 != 0;
        let opcode = (insn >> 12) & 31;
        let t = &LANES[size];
        match opcode {
            // SQABS, SQNEG: the smallest number has no counterpart
            7 if !scalar && (size < 3 || q) => {
                let m = width(false, q, 0);
                self.vget(rn);
                self.simd(t[if u { NEG } else { ABS }]);
                self.cut(m);
                self.set(VT0);
                self.vget(rn);
                self.vconst(&lanes(1 << ((8 << size) - 1), 1 << size));
                self.simd(t[EQ]);
                self.cut(m);
                self.simd(ANY);
                self.b(0x45);
                self.settle(insn);
                return true;
            }
            // CMGT, CMGE, CMEQ, CMLE, CMLT with zero, ABS and NEG of a scalar
            8..=11 if scalar && size == 3 => {
                match (opcode, u) {
                    (11, _) => {
                        self.vget(rn);
                        self.simd(t[if u { NEG } else { ABS }]);
                    }
                    (10, true) => return false,
                    _ => {
                        let zero_first = matches!((opcode, u), (9, true) | (10, false));
                        if zero_first {
                            self.vconst(&[0; 16]);
                        }
                        self.vget(rn);
                        if !zero_first {
                            self.vconst(&[0; 16]);
                        }
                        self.simd(t[match (opcode, u) {
                            (9, false) => EQ,
                            (8, false) | (10, _) => GT_S,
                            _ => GE_S,
                        }]);
                    }
                }
                self.vout(rd, false);
                return true;
            }
            // XTN, SQXTUN, SQXTN, UQXTN
            0x12 | 0x14 if !scalar && size < 3 => {
                self.vget(rn);
                self.set(VA);
                self.narrowed(insn, size, opcode == 0x12 && !u, opcode == 0x14 && u, u, None);
                return true;
            }
            // SHLL
            0x13 if !scalar && u && size < 3 => {
                self.vget(rn);
                self.widen(size as u32, true, q);
                self.shift(SHL[size + 1], 8 << size);
                self.vset(rd);
                return true;
            }
            _ => {}
        }
        let dbl = size & 1 != 0;
        // FCVTN, FCVTL
        if !hi && dbl && !scalar && !u && matches!(opcode, 0x16 | 0x17) {
            self.fp = true;
            self.vget(rn);
            if opcode == 0x16 && !q {
                self.flushed(true);
                self.simd(94);
                self.set(VT0);
                self.hands_on(&[rn], 16);
                self.w.other = true;
                self.settle_finite(rd, false);
                self.known(rd, 8, Some(false));
                return true;
            }
            if opcode == 0x16 {
                self.simd(94);
                self.flushed(false);
                self.set(VT0);
                self.vget(rd);
                self.get(VT0);
                self.shuffle(&LOWS);
                // the half that this instruction writes decides
                self.all_finite(VT0, false);
                self.set(I2);
                self.set(VT0);
                self.get(I2);
            } else {
                if q {
                    self.vget(rn);
                    self.shuffle(&HIGH);
                }
                self.flushed(false);
                self.simd(95);
                self.set(VT0);
                if self.finite(&[rn], false) {
                    self.get(VT0);
                    self.vset(rd);
                    self.known(rd, 16, Some(true));
                    return true;
                }
                self.ordered(VT0, true);
            }
            self.settle(insn);
            return true;
        }
        if dbl && !q && !scalar {
            return false;
        }
        let base = if dbl { 240 } else { 228 };
        let m = width(scalar, q, 2 + dbl as u32);
        match (opcode, hi) {
            // FCMGT, FCMGE, FCMEQ, FCMLE, FCMLT with zero
            (0x0c..=0x0e, true) if !(opcode == 0x0e && u) => {
                self.varg(rn, dbl);
                self.set(VA);
                self.vconst(&[0; 16]);
                self.set(VB);
                let from = [(!self.finite(&[rn], dbl)).then_some(VA), None];
                self.compare(rd, dbl, match (opcode, u) {
                    (0x0c, false) => 3,
                    (0x0c, true) => 5,
                    (0x0d, false) => 0,
                    (0x0d, true) => 4,
                    _ => 2,
                }, m, from);
                return true;
            }
            // FABS, FNEG
            (0x0f, true) if !scalar => {
                let (finite, normal) = (self.finite(&[rn], dbl), self.normal(&[rn], dbl));
                self.vget(rn);
                self.simd(base - 4 + u as u32);
                self.vout(rd, q);
                self.known(rd, kept(false, q, 0), finite.then_some(dbl));
                if normal {
                    self.flush_done(rd, dbl);
                }
                return true;
            }
            // FSQRT
            (0x1f, true) if !scalar && u => {
                self.varg(rn, dbl);
                self.simd(base - 1);
                self.cut(m);
                self.set(VT0);
                self.fp = true;
                self.hands_on(&[rn], kept(false, q, 0));
                self.exact = true;
                self.settle_finite(rd, dbl);
                self.known(rd, kept(false, q, 0), Some(dbl));
                return true;
            }
            // FRECPE, FRSQRTE
            (0x1d, true) => {
                self.estimate(rn, u, dbl, kept(scalar, q, 2 + dbl as u32));
                self.cut(m);
                self.set(VT0);
                (self.fp, self.flushes) = (true, true);
                self.hands_on(&[rn], kept(scalar, q, 2 + dbl as u32));
                self.exact = true;
                self.settle_finite(rd, dbl);
                self.known(rd, kept(scalar, q, 2 + dbl as u32), Some(dbl));
                return true;
            }
            // FRINTN, FRINTM, FRINTP, FRINTZ, FRINTA, FRINTX, FRINTI (while FPCR is 0)
            (0x18 | 0x19, _) if !scalar && !(opcode == 0x18 && hi && u) => {
                self.varg(rn, dbl);
                self.rounded(match (opcode, hi, u) {
                    (0x18, false, true) => Round::Away,
                    (0x18, true, _) => Round::Up,
                    (0x19, false, false) => Round::Down,
                    (0x19, true, false) => Round::Zero,
                    _ => Round::Near,
                }, dbl);
                self.cut(m);
                self.set(VT0);
                self.settle_ordered(insn, &[rn], dbl, kept(false, q, 0));
                return true;
            }
            // SCVTF, UCVTF of 64 bits
            (0x1d, false) if dbl && !scalar => {
                self.vget(rn);
                self.set(VA);
                self.from_int64(u);
                self.vset(rd);
                (self.fp, self.flushes) = (true, true);
                return true;
            }
            // FCVTNS, FCVTMS, FCVTAS, FCVTPS, FCVTZS and the unsigned ones
            (0x1a..=0x1c, _) if !(opcode == 0x1c && hi) => {
                self.varg(rn, dbl);
                self.to_int(match (opcode, hi) {
                    (0x1a, false) => Round::Near,
                    (0x1b, false) => Round::Down,
                    (0x1c, _) => Round::Away,
                    (0x1a, _) => Round::Up,
                    _ => Round::Zero,
                }, dbl, u, scalar, m);
            }
            _ => return false,
        }
        self.fp = true;
        self.settle(insn);
        true
    }
    /// The estimate of 1 / V rn, or of its square root, on the stack. Arm has a table for the first 8 bits of the
    /// fraction (7 for the root): the exact result for the middle of the numbers that have these bits, rounded to
    /// 8 bits. It is never near the middle of two, so dividing and rounding in two steps gives the same ("estimates of" in
    /// `test/run.test.mjs` tries all). A lane is a NaN if its number or the result is too small for a normal one, or it has no result.
    unsafe fn estimate(&mut self, rn: u32, root: bool, dbl: bool, kept: u8) {
        let (bytes, base, digits) = if dbl { (8, 240, 52) } else { (4, 228, 23) };
        let t = &LANES[2 + dbl as usize];
        let (sign, smallest) = (1u64 << (8 * bytes - 1), 1u64 << digits);
        let half = |bits: u32| 1u64 << (digits - bits - 1);
        let above = |bits: u32| !(2 * half(bits) - 1);
        self.vget(rn);
        self.tee(VA);
        self.vconst(&lanes(above(8 - root as u32), bytes));
        self.simd(AND);
        // (1 in the lanes that are not used: the inverse of nearly zero takes x86 50 ns)
        let (used, one) = (lanes(half(8 - root as u32), bytes), lanes(if dbl { 1f64.to_bits() } else { 1f32.to_bits() as u64 }, bytes));
        self.vconst(&core::array::from_fn(|i| if i < kept as usize { used[i] } else { one[i] }));
        self.simd(OR);
        if root {
            self.simd(base - 1);
        }
        self.set(VT0);
        self.fconst(1.0, dbl);
        self.get(VT0);
        self.simd(base + 3);
        self.vconst(&lanes(half(8), bytes));
        self.simd(t[ADD]);
        self.vconst(&lanes(above(8), bytes));
        self.simd(AND);
        self.get(VA);
        if root {
            self.vconst(&lanes(smallest, bytes));
            self.simd(if dbl { 73 } else { 67 });
        } else {
            // without the sign, from the smallest normal number on, and less than a quarter of the largest power of two
            let end = ((if dbl { 2045u64 } else { 253 }) - 1) * 2 * smallest;
            self.shift(SHL[2 + dbl as usize], 1);
            self.vconst(&lanes(sign.wrapping_sub(2 * smallest), bytes));
            self.simd(t[ADD]);
            self.vconst(&lanes(sign.wrapping_add(end - 1), bytes));
            self.simd(t[GT_S]);
        }
        self.simd(OR);
    }
    /// the two integers of 64 bits in VA as doubles
    unsafe fn from_int64(&mut self, u: bool) {
        for i in 0..2 {
            self.get(VA);
            self.simd(29);
            self.b(i);
            self.b(0xb9 + u as u8);
            self.simd(if i == 0 { 20 } else { 34 });
            if i != 0 {
                self.b(1);
            }
        }
    }
    /// VT0 = the floats on the stack as integers of their size; leaves if all are in range
    unsafe fn to_int(&mut self, how: Round, dbl: bool, u: bool, scalar: bool, m: Mask) {
        if how != Round::Zero {
            self.rounded(how, dbl);
        }
        self.set(VA);
        if dbl {
            for i in 0..2 - scalar as u8 {
                self.get(VA);
                self.simd(33);
                self.b(i);
                self.b(0xfc);
                self.b(6 + u as u8);
                self.simd(if i == 0 { 18 } else { 30 });
                if i != 0 {
                    self.b(1);
                }
            }
        } else {
            self.get(VA);
            self.simd(248 + u as u32);
        }
        self.cut(m);
        self.set(VT0);
        let eq = if dbl { 71 } else { 65 };
        let limit = match (dbl, u) {
            (false, false) => 2147483648.0,
            (false, true) => 4294967296.0,
            (true, false) => 9223372036854775808.0,
            (true, true) => 18446744073709551616.0,
        };
        // -1 < x or -limit <= x
        self.get(VA);
        self.fconst(if u { -1.0 } else { -limit }, dbl);
        self.simd(eq + if u { 3 } else { 5 });
        self.get(VA);
        self.fconst(limit, dbl);
        self.simd(eq + 2);
        self.simd(AND);
        self.simd(NOT);
        self.cut(m);
        self.simd(ANY);
        self.b(0x45);
    }

    /// Scalar floats: rounding, FMAXNM, FMINNM, and the conversions to and from integers that
    /// `simd_op` has not
    unsafe fn scalar_float(&mut self, insn: u32) -> bool {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let sf = insn >> 31 != 0;
        let ftype = (insn >> 22) & 3;
        if ftype > 1 {
            return false;
        }
        let dbl = ftype == 1;
        let m = width(true, false, 2 + ftype);
        if insn & 0xff20_7c00 == 0x1e20_4000 {
            let how = match (insn >> 15) & 63 {
                8 | 14 | 15 => Round::Near,
                9 => Round::Up,
                10 => Round::Down,
                11 => Round::Zero,
                12 => Round::Away,
                _ => return false,
            };
            self.varg(rn, dbl);
            self.rounded(how, dbl);
            self.cut(m);
            self.set(VT0);
            self.settle_ordered(insn, &[rn], dbl, 4 << dbl as u8);
            return true;
        }
        if insn & 0xff20_ec00 == 0x1e20_6800 {
            self.varg(rn, dbl);
            self.varg(rm, dbl);
            self.simd(if dbl { 245 } else { 233 } - ((insn >> 12) & 1));
            self.cut(m);
            self.set(VT0);
            self.settle_ordered(insn, &[rn, rm], dbl, 4 << dbl as u8);
            return true;
        }
        let f0 = if dbl { F0 } else { S0 };
        if insn & 0x7f3e_0000 == 0x1e02_0000 {
            // SCVTF and UCVTF with fraction bits
            let scale = (insn >> 10) & 63;
            if !sf && scale < 32 {
                return false;
            }
            (self.fp, self.flushes) = (true, true);
            self.rz(rn, sf);
            self.b(match (dbl, sf) {
                (true, true) => 0xb9,
                (true, false) => 0xb7,
                (false, false) => 0xb2,
                (false, true) => 0xb4,
            } + (insn >> 16 & 1) as u8);
            self.number(1.0 / (1u128 << (64 - scale)) as f64, dbl);
            self.b(if dbl { 0xa2 } else { 0x94 });
            self.set(f0);
            self.fput(rd, dbl, false);
            return true;
        }
        if insn & 0x7f20_fc00 == 0x1e20_0000 {
            // FCVTNS, FCVTPS, FCVTMS, FCVTAS and the unsigned ones to a general register
            let (rmode, opcode) = ((insn >> 19) & 3, (insn >> 16) & 7);
            let u = opcode & 1 != 0;
            let how = match (rmode, opcode & 6) {
                (0, 0) => Round::Near,
                (1, 0) => Round::Up,
                (2, 0) => Round::Down,
                (0, 4) => Round::Away,
                _ => return false,
            };
            self.fp = true;
            self.varg(rn, dbl);
            self.rounded(how, dbl);
            self.simd(if dbl { 33 } else { 31 });
            self.b(0);
            self.set(f0);
            // out of range and NaN: the interpreter
            let limit = (1u128 << ((32 << sf as u32) - !u as u32)) as f64;
            self.get(f0);
            self.number(limit, dbl);
            self.b(if dbl { 0x63 } else { 0x5d });
            self.get(f0);
            self.number(if u { -1.0 } else { -limit }, dbl);
            self.b(match (dbl, u) {
                (true, true) => 0x64,
                (true, false) => 0x66,
                (false, true) => 0x5e,
                (false, false) => 0x60,
            });
            self.b(0x71);
            self.b(0x45);
            self.bail_if();
            self.get(f0);
            self.b(0xfc);
            self.b((sf as u8) << 2 | (dbl as u8) << 1 | u as u8);
            self.wz(rd, sf);
            return true;
        }
        false
    }
    /// a constant f64 or f32
    pub(super) unsafe fn number(&mut self, x: f64, dbl: bool) {
        if dbl {
            self.b(0x44);
            for b in x.to_le_bytes() {
                self.b(b);
            }
        } else {
            self.b(0x43);
            for b in (x as f32).to_le_bytes() {
                self.b(b);
            }
        }
    }

    /// FCCMP, FCCMPE. It reads the flags, so it does not leave to the interpreter: a NaN gives
    /// its flags here.
    pub(super) unsafe fn fccmp(&mut self, insn: u32) -> Done {
        let (rn, rm) = ((insn >> 5) & 31, (insn >> 16) & 31);
        let dbl = match (insn >> 22) & 3 {
            0 => false,
            1 => true,
            _ => return Done::Unsupported,
        };
        let (a, b) = if dbl { (F0, F1) } else { (S0, S1) };
        let (eq, lt) = if dbl { (0x61, 0x63) } else { (0x5b, 0x5d) };
        self.fp = true;
        self.farg(rn, dbl);
        self.set(a);
        self.farg(rm, dbl);
        self.set(b);
        self.cond((insn >> 12) & 15);
        self.set(I2);
        // the flags of the comparison: equal, less, greater, a NaN
        self.c32(0x6000_0000);
        self.c32(0x8000_0000);
        self.c32(0x2000_0000);
        self.c32(0x3000_0000);
        self.get(b);
        self.get(a);
        self.b(lt);
        self.b(0x1b);
        self.get(a);
        self.get(b);
        self.b(lt);
        self.b(0x1b);
        self.get(a);
        self.get(b);
        self.b(eq);
        self.b(0x1b);
        self.tee(NZ);
        // IOC of a NaN: always with FCCMPE, else if it signals
        self.c32(0x3000_0000);
        self.b(0x46);
        self.get(I2);
        self.b(0x71);
        self.if_();
        self.regs();
        self.regs();
        self.mem(0x28, 2, 284);
        if insn & 16 != 0 {
            self.c32(1);
        } else {
            for (k, l) in [a, b].into_iter().enumerate() {
                self.get(l);
                self.get(l);
                self.b(eq + 1);
                self.get(l);
                self.b(if dbl { 0xbd } else { 0xbc });
                self.c(if dbl { 1 << 51 } else { 1 << 22 }, dbl);
                self.ar(0x71, dbl);
                self.b(if dbl { 0x50 } else { 0x45 });
                self.b(0x71);
                if k != 0 {
                    self.b(0x72);
                }
            }
        }
        self.b(0x72);
        self.mem(0x36, 2, 284);
        self.end();
        self.get(NZ);
        self.c32((insn & 15) << 28);
        self.get(I2);
        self.b(0x1b);
        self.set(NZ);
        self.eager();
        Done::Next
    }

    // --- integers ---

    unsafe fn same_int(&mut self, insn: u32, scalar: bool) -> bool {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let q = insn & (1 << 30) != 0;
        let u = insn & (1 << 29) != 0;
        let size = ((insn >> 22) & 3) as usize;
        let opcode = (insn >> 11) & 31;
        if scalar && size != 3 || !scalar && size == 3 && !q {
            return false;
        }
        let q = q && !scalar;
        let t = &LANES[size];
        let shr = SHL[size] + 1 + u as u32;
        match opcode {
            // SHADD, UHADD, SRHADD, URHADD, SHSUB, UHSUB: from the carries, without a wider lane
            0 | 2 | 4 if size < 3 => {
                self.vget(rn);
                self.set(VA);
                self.vget(rm);
                self.set(VB);
                if opcode == 2 && u && size < 2 {
                    self.op2(VA, VB, [123, 155][size]);
                } else {
                    if opcode != 4 {
                        self.op2(VA, VB, if opcode == 0 { AND } else { OR });
                    }
                    self.op2(VA, VB, XOR);
                    self.shift(shr, 1);
                    if opcode == 4 {
                        self.op2(VB, VA, 79);
                    }
                    self.simd(t[if opcode == 0 { ADD } else { SUB }]);
                }
            }
            // SSHL, USHL, SRSHL, URSHL: one count for all lanes, less than their bits, and any
            // counts for lanes of 32 bits
            8 | 10 => {
                let m = width(scalar, q, size as u32);
                self.vget(rn);
                self.set(VA);
                self.vget(rm);
                self.set(VB);
                if !scalar {
                    self.get(VB);
                    self.mix(VB, VB, &splat(0, 1 << size));
                    self.simd(t[NE]);
                    self.cut(m);
                    self.simd(ANY);
                    if size == 2 {
                        self.if_();
                        self.shift_lanes(u, opcode == 10, m);
                        self.set(I2);
                        self.b(0x05);
                        self.shift_all(size, u, opcode == 10);
                        self.set(I2);
                        self.end();
                        self.get(VT0);
                        self.cut(m);
                        self.set(VT0);
                        self.get(I2);
                        self.settle(insn);
                        return true;
                    }
                    self.b(0x45);
                }
                self.shift_all(size, u, opcode == 10);
                if !scalar {
                    self.b(0x71);
                }
                self.get(VT0);
                self.cut(m);
                self.set(VT0);
                self.settle(insn);
                return true;
            }
            // SABA, UABA
            15 if size < 3 => {
                self.vget(rd);
                self.vget(rn);
                self.vget(rm);
                self.simd(t[MAX_S + u as usize]);
                self.vget(rn);
                self.vget(rm);
                self.simd(t[MIN_S + u as usize]);
                self.simd(t[SUB]);
                self.simd(t[ADD]);
            }
            // ADD and SUB of a scalar
            16 if scalar => {
                self.vget(rn);
                self.vget(rm);
                self.simd(t[u as usize]);
            }
            // CMGT, CMGE, CMHI, CMHS of 64 bits: unsigned is signed with the other sign
            6 | 7 if size == 3 => {
                for r in [rn, rm] {
                    self.vget(r);
                    if u {
                        self.vconst(&lanes(1 << 63, 8));
                        self.simd(XOR);
                    }
                }
                self.simd(t[if opcode == 6 { GT_S } else { GE_S }]);
            }
            // CMEQ, CMTST of a scalar
            17 if scalar => {
                self.vget(rn);
                self.vget(rm);
                if !u {
                    self.simd(AND);
                    self.vconst(&[0; 16]);
                }
                self.simd(t[if u { EQ } else { NE }]);
            }
            // MUL, MLA, MLS of bytes
            18 | 19 if size == 0 && !(opcode == 19 && u) => {
                if opcode == 18 {
                    self.vget(rd);
                }
                for high in 0..2 {
                    self.vget(rn);
                    self.vget(rm);
                    self.simd(158 + high);
                }
                self.shuffle(&unzip(1, 0));
                if opcode == 18 {
                    self.simd(t[u as usize]);
                }
            }
            // SQDMULH, SQRDMULH
            22 if matches!(size, 1 | 2) => {
                self.vget(rm);
                self.set(VB);
                self.high_mul(insn, size as u32, u);
                return true;
            }
            // ADDP of 64 bits
            23 if size == 3 && !u && !scalar => {
                self.vget(rn);
                self.vget(rm);
                self.shuffle(&unzip(8, 0));
                self.vget(rn);
                self.vget(rm);
                self.shuffle(&unzip(8, 1));
                self.simd(t[ADD]);
            }
            _ => return false,
        }
        self.vout(rd, q);
        true
    }

    /// SQDMULH and SQRDMULH of V rn and VB
    unsafe fn high_mul(&mut self, insn: u32, size: u32, round: bool) {
        let rd = insn & 31;
        let m = width(false, insn & (1 << 30) != 0, 0);
        self.vget((insn >> 5) & 31);
        self.set(VA);
        // only the product of the two smallest numbers saturates
        let least = lanes(1 << ((8 << size) - 1), 1 << size);
        if size == 2 {
            self.high_words(VA, VB, false, round);
            self.cut(m);
            // it is the only one that ends as the smallest number here
            self.tee(VT0);
            self.vconst(&least);
            self.simd(LANES[2][EQ]);
            self.tee(VC);
            self.simd(ANY);
            self.qc_if();
            self.op2(VT0, VC, XOR);
            self.vset(rd);
            return;
        }
        if round {
            self.op2(VA, VB, 130);
        } else {
            for high in 0..2 {
                self.op2(VA, VB, 188 + high);
                self.shift(172, 15);
            }
            self.simd(133);
        }
        self.cut(m);
        self.set(VT0);
        for l in [VA, VB] {
            self.get(l);
            self.vconst(&least);
            self.simd(LANES[1][EQ]);
        }
        self.simd(AND);
        self.cut(m);
        self.simd(ANY);
        self.qc_if();
        self.get(VT0);
        self.vset(rd);
    }
    /// The high words of the doubled products of the 32-bit lanes of a and b
    unsafe fn high_words(&mut self, a: u32, b: u32, u: bool, round: bool) {
        for high in 0..2 {
            self.op2(a, b, 220 + 2 * u as u32 + high);
            self.shift(SHL[3], 1);
            if round {
                self.vconst(&lanes(1 << 31, 8));
                self.simd(206);
            }
        }
        self.shuffle(&unzip(4, 1));
    }
    /// VT0 = the lanes of VA shifted by the signed byte in the first lane of VB; leaves if it is
    /// less than their bits
    unsafe fn shift_all(&mut self, size: usize, u: bool, round: bool) {
        let bits = 8u32 << size;
        let count = |j: &mut Jit, minus: u32| {
            j.c32(minus);
            j.get(I2);
            j.b(0x6b);
        };
        self.get(VB);
        self.simd(21);
        self.b(0);
        self.set(I2);
        self.get(VA);
        self.get(I2);
        self.simd(SHL[size]);
        self.get(VA);
        count(self, 0);
        self.simd(SHL[size] + 1 + u as u32);
        if round {
            self.get(VA);
            count(self, !0);
            self.simd(SHL[size] + 2);
            self.vconst(&lanes(1, 1 << size));
            self.simd(AND);
            self.simd(LANES[size][ADD]);
        }
        self.get(I2);
        self.c32(0);
        self.b(0x4e);
        self.b(0x1c);
        self.b(1);
        self.b(0x7b);
        self.set(VT0);
        self.get(I2);
        self.c32(bits - 1);
        self.b(0x6a);
        self.c32(2 * bits - 1);
        self.b(0x49);
    }
    /// VT0 = the 32-bit lanes of VA shifted by the signed bytes in the lanes of VB; leaves if all
    /// counts (of the lanes in m) are in -31..=30. Wasm shifts all lanes by one count, so these
    /// are multiplications.
    unsafe fn shift_lanes(&mut self, u: bool, round: bool, m: Mask) {
        let power = |j: &mut Jit, exponent: u32| {
            // 2^(count + exponent) from the exponent of a float
            j.shift(SHL[2], 23);
            j.vconst(&lanes(((127 + exponent) << 23) as u64, 4));
            j.simd(174);
            j.simd(248);
        };
        self.get(VB);
        self.shift(SHL[2], 24);
        self.shift(SHL[2] + 1, 24);
        self.set(VB);
        self.get(VA);
        self.get(VB);
        self.vconst(&[0; 16]);
        self.simd(184);
        power(self, 0);
        self.simd(181);
        self.set(VT0);
        self.get(VB);
        self.shift(SHL[2] + 1, 31);
        self.tee(VC);
        self.simd(ANY);
        self.if_();
        self.get(VB);
        power(self, 31);
        self.set(VD);
        self.high_words(VA, VD, u, round);
        self.op2(VT0, VC, 82);
        self.set(VT0);
        self.end();
        self.get(VB);
        self.vconst(&lanes(31, 4));
        self.simd(174);
        self.vconst(&lanes(61, 4));
        self.simd(60);
        self.cut(m);
        self.simd(ANY);
        self.b(0x45);
    }

    /// SDOT and UDOT of V rn and VB
    unsafe fn dot(&mut self, insn: u32) {
        let rd = insn & 31;
        let u = (insn >> 29) & 1;
        self.vget((insn >> 5) & 31);
        self.set(VA);
        for high in 0..2 {
            self.op2(VA, VB, 156 + 2 * u + high);
            self.simd(126 + u);
            self.set(VC + high);
        }
        self.vget(rd);
        self.mix(VC, VD, &unzip(4, 0));
        self.mix(VC, VD, &unzip(4, 1));
        self.simd(174);
        self.simd(174);
        self.vout(rd, insn & (1 << 30) != 0);
    }

    /// ADDHN2, SUBHN2, RADDHN, RSUBHN, SQDMULL
    unsafe fn long(&mut self, insn: u32) -> bool {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let q = insn & (1 << 30) != 0;
        let u = insn & (1 << 29) != 0;
        let size = ((insn >> 22) & 3) as usize;
        if size == 3 {
            return false;
        }
        match (insn >> 12) & 15 {
            o @ (4 | 6) => {
                let wide = &LANES[size + 1];
                self.vget(rn);
                self.vget(rm);
                self.simd(wide[(o == 6) as usize]);
                if u {
                    self.vconst(&lanes(1 << ((8 << size) - 1), 2 << size));
                    self.simd(wide[ADD]);
                }
                self.set(VA);
                if q {
                    self.vget(rd);
                } else {
                    self.vconst(&[0; 16]);
                }
                // the high halves of the lanes, behind the low half of rd
                self.get(VA);
                let mut s = if q { LOWS } else { [0; 16] };
                for i in 0..8 {
                    s[if q { 8 + i } else { i }] = 16 + unzip(1 << size, 1)[i];
                }
                self.shuffle(&s);
                self.vset(rd);
                true
            }
            13 if !u && size > 0 => {
                self.vget(rn);
                self.set(VA);
                self.vget(rm);
                self.set(VB);
                self.op2(VA, VB, [0, 188, 220][size] + q as u32);
                self.shift(SHL[size + 1], 1);
                self.set(VT0);
                // only the product of the two smallest numbers saturates: to the smallest one
                self.get(VT0);
                self.vconst(&lanes(1 << ((16 << size) - 1), 2 << size));
                self.simd(LANES[size + 1][EQ]);
                self.simd(ANY);
                self.b(0x45);
                self.settle(insn);
                true
            }
            _ => false,
        }
    }

    /// SQSHRN, UQSHRN, SQSHRUN and the rounding ones
    unsafe fn shift_narrow(&mut self, insn: u32, scalar: bool) -> bool {
        let u = insn & (1 << 29) != 0;
        let immhb = (insn >> 16) & 127;
        let size = 31 - (immhb >> 3).leading_zeros();
        let opcode = (insn >> 11) & 31;
        if scalar || size > 2 || !matches!(opcode, 0x10..=0x13) || opcode < 0x12 && !u {
            return false;
        }
        let from_unsigned = opcode >= 0x12 && u;
        self.vget((insn >> 5) & 31);
        self.set(VA);
        self.narrowed(insn, size as usize, false, from_unsigned, u, Some(((16 << size) - immhb, opcode & 1 != 0)));
        true
    }

    /// V rd (its high half for the "2" forms) = the lanes of VA, half as wide: cut off if
    /// `plain`, else with saturation, after a shift right (count, rounded?)
    unsafe fn narrowed(&mut self, insn: u32, size: usize, plain: bool, from_unsigned: bool, to_unsigned: bool, right: Option<(u32, bool)>) {
        let rd = insn & 31;
        let q = insn & (1 << 30) != 0;
        let wide = size + 1;
        if let Some((n, round)) = right {
            let shr = SHL[wide] + 1 + from_unsigned as u32;
            self.get(VA);
            self.shift(shr, n);
            if round {
                self.get(VA);
                self.shift(SHL[wide] + 2, n - 1);
                self.vconst(&lanes(1, 2 << size));
                self.simd(AND);
                self.simd(LANES[wide][ADD]);
            }
            self.set(VA);
        }
        if plain || size == 2 {
            self.mix(VA, VA, &unzip(1 << size, 0));
        } else {
            for _ in 0..2 {
                self.get(VA);
                if from_unsigned {
                    self.vconst(&lanes((1 << (8 << size)) - 1, 2 << size));
                    self.simd(LANES[wide][MIN_S + 1]);
                }
            }
            self.simd([101, 133][size] + to_unsigned as u32);
        }
        self.set(VB);
        if q {
            self.vget(rd);
            self.get(VB);
            self.shuffle(&LOWS);
        } else {
            self.get(VB);
            self.cut(Some(&LOW64));
        }
        self.set(VT0);
        if !plain {
            // did a lane change?
            self.get(VB);
            self.widen(size as u32, to_unsigned, false);
            self.get(VA);
            self.simd(LANES[wide][NE]);
            self.simd(ANY);
            if size == 2 {
                self.b(0x45);
                self.settle(insn);
                return;
            }
            self.qc_if();
        }
        self.get(VT0);
        self.vset(rd);
    }

    /// Across the lanes: ADDV, SADDLV, SMAXV, FMAXV and their kind, and the pairs of a scalar
    unsafe fn across(&mut self, insn: u32, scalar: bool) -> bool {
        let (rd, rn) = (insn & 31, (insn >> 5) & 31);
        let q = insn & (1 << 30) != 0;
        let u = insn & (1 << 29) != 0;
        let size = ((insn >> 22) & 3) as usize;
        let opcode = (insn >> 12) & 31;
        if scalar && opcode == 0x1b && !u && size == 3 {
            // ADDP of a pair
            self.vget(rn);
            self.vget(rn);
            self.vget(rn);
            self.shuffle(&HIGH);
            self.simd(206);
            self.vout(rd, false);
            return true;
        }
        let float = matches!(opcode, 0x0c | 0x0d | 0x0f);
        if float {
            // FMAXNMV, FMINNMV, FMAXV, FMINV of four floats; FADDP, FMAXP, ... of a pair
            let dbl = size & 1 != 0;
            if !u || (!scalar && (!q || dbl || opcode == 0x0d)) || (opcode == 0x0d && size > 1) {
                return false;
            }
            let base = if dbl { 240 } else { 228 };
            let op = match (opcode, size >> 1) {
                (0x0d, _) => base,
                (_, 0) => base + 5,
                _ => base + 4,
            };
            self.fp = true;
            self.varg(rn, dbl);
            self.set(VT0);
            let turns: &[usize] = match (scalar, dbl) {
                (false, _) => &[8, 4],
                (_, false) => &[4],
                _ => &[8],
            };
            for &n in turns {
                self.get(VT0);
                self.mix(VT0, VT0, &turned(n));
                self.simd(op);
                self.set(VT0);
            }
            self.get(VT0);
            self.cut(width(true, false, 2 + dbl as u32));
            self.set(VT0);
            if opcode == 0x0d {
                self.hands_on(&[rn], 8 << dbl as u8);
                self.exact = true;
                self.settle_finite(rd, dbl);
                self.known(rd, 4 << dbl as u8, Some(dbl));
            } else {
                self.settle_ordered(insn, &[rn], dbl, 4 << dbl as u8);
            }
            return true;
        }
        if scalar || size == 3 || (size == 2 && !q) {
            return false;
        }
        self.vget(rn);
        match (opcode, u) {
            (0x1b, false) | (3, _) => {
                if !q {
                    self.cut(Some(&LOW64));
                }
                if size == 2 && opcode == 3 {
                    // SADDLV, UADDLV of words
                    self.set(VA);
                    self.get(VA);
                    self.widen(2, u, false);
                    self.get(VA);
                    self.widen(2, u, true);
                    self.simd(206);
                    self.set(VA);
                    self.get(VA);
                    self.mix(VA, VA, &HIGH);
                    self.simd(206);
                    self.cut(Some(&LOW64));
                    self.vset(rd);
                    return true;
                }
                if size == 0 {
                    self.simd(124 + u as u32);
                }
                if size < 2 {
                    self.simd(126 + u as u32);
                }
                for n in [8, 4] {
                    self.set(VA);
                    self.get(VA);
                    self.mix(VA, VA, &turned(n));
                    self.simd(174);
                }
                self.cut(Some(match size + (opcode == 3) as usize {
                    0 => &LOW8,
                    1 => &LOW16,
                    _ => &LOW32,
                }));
            }
            (0x0a | 0x1a, _) => {
                let op = LANES[size][if opcode == 0x0a { MAX_S } else { MIN_S } + u as usize];
                let mut n = if q { 8 } else { 4 };
                while n >= 1 << size {
                    self.set(VA);
                    self.get(VA);
                    self.mix(VA, VA, &turned(n));
                    self.simd(op);
                    n /= 2;
                }
                self.cut(Some([&LOW8, &LOW16, &LOW32][size]));
            }
            _ => return false,
        }
        self.vset(rd);
        true
    }

    // --- loads and stores of structures ---

    /// LD1 to LD4 and ST1 to ST4, with whole registers, one lane, or one element for all lanes
    pub(super) unsafe fn structures(&mut self, insn: u32) -> Done {
        let (rt, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let (bytes, load) = crate::simd::struct_size(insn);
        if bytes == 0 {
            return Done::Unsupported;
        }
        self.rsp(rn);
        self.set(T0);
        self.access(bytes, !load);
        let q = (insn >> 30) & 1;
        let size = (insn >> 10) & 3;
        if insn & (1 << 24) != 0 {
            let (scale, index, n, replicate) = crate::simd::single_struct(insn);
            for k in 0..n {
                let v = (rt + k) & 31;
                self.get(H);
                if replicate {
                    self.simd(7 + scale);
                    self.u(0);
                    self.u(k << scale);
                    self.vout(v, q != 0);
                    continue;
                }
                self.vget(v);
                self.simd(if load { 84 } else { 88 } + scale);
                self.u(0);
                self.u(k << scale);
                self.b(index as u8);
                if load {
                    self.vset(v);
                }
            }
        } else {
            let regs = match (insn >> 12) & 15 {
                0 => 4,
                4 => 3,
                8 => 2,
                _ => 0,
            };
            if regs == 0 {
                let each = 8 << q;
                for k in 0..bytes / each {
                    self.get(H);
                    self.vmem((rt + k) & 31, 3 + q, load, k * each);
                }
            } else if regs == 4 && q != 0 {
                self.four(rt, 1 << size, load);
            } else {
                self.interleaved(rt, regs, 1 << size, 8 << q, load);
            }
        }
        if insn & (1 << 23) != 0 {
            self.get(T0);
            if rm == 31 {
                self.c64(bytes as u64);
            } else {
                self.rz(rm, true);
            }
            self.b(0x7c);
            self.wsp(rn, true);
        }
        Done::Next
    }
    /// v128.load or v128.store at H + off; the address of a store is on the stack
    unsafe fn whole(&mut self, load: bool, off: u32) {
        self.simd(if load { 0 } else { 11 });
        self.u(0);
        self.u(off);
    }
    /// LD4 and ST4 of 16 bytes: the lanes of two pairs, twice
    unsafe fn four(&mut self, rt: u32, bytes: usize, load: bool) {
        let v = |k: u32| (rt + k) & 31;
        let (a, b) = if load { (unzip(bytes, 0), unzip(bytes, 1)) } else { (zip(bytes, 0), zip(bytes, 1)) };
        // registers 0 and 2, 1 and 3 meet first when they are stored
        for (l, k) in if load { [(VA, 0), (VB, 1), (VC, 2), (VD, 3)] } else { [(VA, 0), (VB, 2), (VC, 1), (VD, 3)] } {
            if load {
                self.get(H);
                self.whole(true, 16 * k);
            } else {
                self.vget(v(k));
            }
            self.set(l);
        }
        self.mix(VA, VB, &a);
        self.set(VT0);
        self.mix(VC, VD, &a);
        self.set(VE);
        self.mix(VA, VB, &b);
        self.set(VA);
        self.mix(VC, VD, &b);
        self.set(VB);
        let out = if load {
            [(VT0, VE, &a, 0), (VA, VB, &a, 1), (VT0, VE, &b, 2), (VA, VB, &b, 3)]
        } else {
            [(VT0, VE, &a, 0), (VT0, VE, &b, 1), (VA, VB, &a, 2), (VA, VB, &b, 3)]
        };
        for (x, y, m, k) in out {
            if load {
                self.mix(x, y, m);
                self.vset(v(k));
            } else {
                self.get(H);
                self.mix(x, y, m);
                self.whole(false, 16 * k);
            }
        }
    }
    /// The others: every result is collected from the vectors that have a part of it.
    unsafe fn interleaved(&mut self, rt: u32, regs: u32, bytes: u32, each: u32, load: bool) {
        let total = regs * each;
        let locals = [VA, VB, VC, VD];
        // what is read: the memory in vectors, or the registers
        for k in 0..if load { total.div_ceil(16) } else { regs } {
            if load {
                self.get(H);
                if total - 16 * k == 8 {
                    self.simd(93);
                    self.u(0);
                    self.u(16 * k);
                } else {
                    self.whole(true, 16 * k);
                }
            } else {
                self.vget((rt + k) & 31);
            }
            self.set(locals[k as usize]);
        }
        for k in 0..if load { regs } else { total.div_ceil(16) } {
            let n = if load { each } else { (total - 16 * k).min(16) };
            // where byte i of this result comes from
            let from = |i: u32| {
                if load {
                    let at = (i / bytes * regs + k) * bytes + i % bytes;
                    (at / 16, at % 16)
                } else {
                    let e = (16 * k + i) / bytes;
                    (e % regs, e / regs * bytes + i % bytes)
                }
            };
            if !load {
                self.get(H);
            }
            // the first part is on the stack, each other one is shuffled into it
            let parts = if load { total.div_ceil(16) } else { regs };
            let mut last = None;
            let mut mixed = false;
            for s in (0..parts).filter(|&s| (0..n).any(|i| from(i).0 == s)) {
                self.get(locals[s as usize]);
                if let Some(first) = last {
                    let mut m = [0u8; 16];
                    for i in 0..n {
                        let (v, b) = from(i);
                        m[i as usize] = if v == s { 16 + b } else if v == first && !mixed { b } else { i } as u8;
                    }
                    self.shuffle(&m);
                    mixed = true;
                } else {
                    last = Some(s);
                }
            }
            if let (Some(only), false) = (last, mixed) {
                self.get(locals[only as usize]);
                self.shuffle(&core::array::from_fn(|i| if (i as u32) < n { from(i as u32).1 as u8 } else { 0 }));
            }
            if load {
                self.vout((rt + k) & 31, each == 16);
            } else if n == 16 {
                self.whole(false, 16 * k);
            } else {
                self.simd(29);
                self.b(0);
                self.mem(0x37, 0, 16 * k);
            }
        }
    }
}

/// What an instruction writes of its register: a scalar of `1 << size` bytes, a half, all of it
fn width(scalar: bool, q: bool, size: u32) -> Mask {
    if scalar {
        Some(if size == 3 { &LOW64 } else { &LOW32 })
    } else if q {
        None
    } else {
        Some(&LOW64)
    }
}
/// so many bytes of a result may not be zero
fn kept(scalar: bool, q: bool, size: u32) -> u8 {
    if scalar { 1 << size } else { 8 << q as u8 }
}
