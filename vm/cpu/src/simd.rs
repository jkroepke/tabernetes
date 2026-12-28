// SPDX-License-Identifier: MIT
//! Scalar floating point and AdvSIMD in the interpreter: one function per
//! instruction class, lanes as integers. The JIT has its own code for the
//! instructions that are hot.

use crate::fp::{self, Ctx, Fmt, F16, F32, F64, QC};
use crate::{crypto, Regs};
use core::arch::wasm32::*;

type V = [u64; 2];

#[inline(always)]
unsafe fn vr(r: *const Regs, n: u32) -> V {
    (*r).v[n as usize]
}
#[inline(always)]
unsafe fn vw(r: *mut Regs, n: u32, v: V) {
    (*r).v[n as usize] = v;
}
#[inline(always)]
fn mask(bits: u32) -> u64 {
    if bits >= 64 {
        !0
    } else {
        (1u64 << bits) - 1
    }
}
/// lane i of 8 << size bits, zero extended
#[inline(always)]
fn ln(v: &V, size: u32, i: u32) -> u64 {
    let bits = 8 << size;
    let pos = i * bits;
    (v[(pos >> 6) as usize] >> (pos & 63)) & mask(bits)
}
#[inline(always)]
fn set_ln(v: &mut V, size: u32, i: u32, x: u64) {
    let bits = 8 << size;
    let pos = i * bits;
    let w = &mut v[(pos >> 6) as usize];
    *w = (*w & !(mask(bits) << (pos & 63))) | ((x & mask(bits)) << (pos & 63));
}
#[inline(always)]
fn sx(x: u64, bits: u32) -> i64 {
    ((x << (64 - bits)) as i64) >> (64 - bits)
}
/// a lane as a wide integer
#[inline(always)]
fn wide(x: u64, bits: u32, unsigned: bool) -> i128 {
    if unsigned {
        (x & mask(bits)) as i128
    } else {
        sx(x, bits) as i128
    }
}
/// saturates to a signed or unsigned lane; sets *q if it did
#[inline(always)]
fn sat(v: i128, bits: u32, unsigned: bool, q: &mut bool) -> u64 {
    let (lo, hi) = if unsigned { (0, mask(bits) as i128) } else { (-(1i128 << (bits - 1)), (1i128 << (bits - 1)) - 1) };
    if v < lo {
        *q = true;
        lo as u64 & mask(bits)
    } else if v > hi {
        *q = true;
        hi as u64 & mask(bits)
    } else {
        v as u64 & mask(bits)
    }
}
#[inline(always)]
unsafe fn set_qc(r: *mut Regs, q: bool) {
    if q {
        (*r).fpsr |= QC;
    }
}

/// SSHL, USHL and their rounding and saturating forms: shift by a signed amount
fn shift_lane(a: u64, sh: i32, bits: u32, unsigned: bool, round: bool, saturate: bool, q: &mut bool) -> u64 {
    let v = wide(a, bits, unsigned);
    if sh >= 0 {
        if sh as u32 >= bits {
            if saturate && v != 0 {
                return sat(if v < 0 { -(1i128 << 100) } else { 1i128 << 100 }, bits, unsigned, q);
            }
            return 0;
        }
        let res = v << sh;
        if saturate {
            sat(res, bits, unsigned, q)
        } else {
            res as u64 & mask(bits)
        }
    } else {
        let n = (-sh) as u32;
        let res = if round {
            if n > bits {
                0
            } else {
                (v + (1i128 << (n - 1))) >> n
            }
        } else {
            v >> n.min(127)
        };
        if saturate {
            sat(res, bits, unsigned, q)
        } else {
            res as u64 & mask(bits)
        }
    }
}

/// FP format of a vector instruction with the sz bit, or half precision
#[inline(always)]
fn vfmt(sz: u32) -> (Fmt, u32) {
    if sz != 0 {
        (F64, 3)
    } else {
        (F32, 2)
    }
}

#[inline(always)]
fn fsize(f: Fmt) -> u32 {
    match f.mbits {
        10 => 1,
        23 => 2,
        _ => 3,
    }
}

pub unsafe fn exec(r: *mut Regs, insn: u32) -> bool {
    if insn & 0x7f00_0000 == 0x1e00_0000 {
        return scalar_fp(r, insn);
    }
    if insn & 0xff00_0000 == 0x1f00_0000 {
        return fmadd(r, insn);
    }
    if insn & 0x9f00_0000 == 0x0e00_0000 {
        return group_e(r, insn, false);
    }
    if insn & 0x9f00_0000 == 0x0f00_0000 {
        return group_f(r, insn, false);
    }
    if insn & 0xdf00_0000 == 0x5e00_0000 {
        return group_e(r, insn, true);
    }
    if insn & 0xdf00_0000 == 0x5f00_0000 {
        return group_f(r, insn, true);
    }
    insn >> 24 == 0xce && crypto::sha512(r, insn)
}

/// 0 Q U 01110 ... and 01 U 11110 ...
unsafe fn group_e(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    if insn & (1 << 21) == 0 {
        let size = (insn >> 22) & 3;
        let u = (insn >> 29) & 1;
        if scalar && insn & 0xffe0_8c00 == 0x5e00_0000 {
            return crypto::sha3(r, insn);
        }
        if insn & 0x8400 == 0x8400 {
            return three_same_extra(r, insn, scalar);
        }
        if insn & 0x00c0_8400 == 0x0000_0400 {
            return copy(r, insn, scalar);
        }
        if insn & 0x0040_c400 == 0x0040_0400 {
            // three same, half precision
            return fp3(r, insn, scalar, F16);
        }
        if scalar {
            return false;
        }
        if u == 0 && insn & 0x00c0_8c00 == 0 {
            return tbl(r, insn);
        }
        if u == 0 && insn & 0x8c00 == 0x0800 {
            return permute(r, insn);
        }
        if u == 1 && size == 0 && insn & 0x8400 == 0 {
            return ext(r, insn);
        }
        return false;
    }
    match (insn >> 10) & 3 {
        0 => three_diff(r, insn, scalar),
        2 => match (insn >> 17) & 15 {
            0 => two_reg_misc(r, insn, scalar),
            8 => {
                if scalar {
                    pairwise(r, insn)
                } else {
                    across(r, insn)
                }
            }
            4 => {
                if scalar {
                    insn & 0xffff_cc00 == 0x5e28_0800 && crypto::sha2(r, insn)
                } else {
                    insn & 0xffff_cc00 == 0x4e28_4800 && crypto::aes(r, insn)
                }
            }
            // two-register miscellaneous, half precision
            12 if (insn >> 22) & 1 == 1 => fp_misc(r, insn, scalar, F16),
            _ => false,
        },
        _ => three_same(r, insn, scalar),
    }
}

/// 0 Q U 01111 ... and 01 U 11111 ...
unsafe fn group_f(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    if insn & (1 << 10) == 0 {
        return indexed(r, insn, scalar);
    }
    if insn & (1 << 23) != 0 {
        return false;
    }
    if insn & 0x0078_0000 == 0 {
        return !scalar && modimm(r, insn);
    }
    shift_imm(r, insn, scalar)
}

unsafe fn three_same(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 11) & 31;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    if opcode >= 0x18 {
        return fp3(r, insn, scalar, vfmt(size & 1).0);
    }
    let (a, b, d) = (vr(r, rn), vr(r, rm), vr(r, rd));
    if opcode == 3 {
        if scalar {
            return false;
        }
        let f = |x: u64, y: u64, z: u64| match (u, size) {
            (false, 0) => x & y,
            (false, 1) => x & !y,
            (false, 2) => x | y,
            (false, _) => x | !y,
            (true, 0) => x ^ y,
            (true, 1) => (z & x) | (!z & y),
            (true, 2) => (z & !y) | (x & y),
            (true, _) => (z & y) | (x & !y),
        };
        vw(r, rd, [f(a[0], b[0], d[0]), if q != 0 { f(a[1], b[1], d[1]) } else { 0 }]);
        return true;
    }
    if scalar {
        let ok = match opcode {
            1 | 5 | 9 | 11 => true,
            6 | 7 | 8 | 10 | 16 | 17 => size == 3,
            22 => size == 1 || size == 2,
            _ => false,
        };
        if !ok {
            return false;
        }
    } else {
        if size == 3 && (q == 0 || matches!(opcode, 0 | 2 | 4 | 12..=15 | 18..=22)) {
            return false;
        }
        if opcode == 22 && size == 0 {
            return false;
        }
        if opcode == 23 && u {
            return false;
        }
        if opcode == 19 && u && size != 0 {
            return false; // PMUL is for bytes
        }
    }
    let bits = 8u32 << size;
    let n = if scalar { 1 } else { (8 << q) >> size };
    let mut out: V = [0, 0];
    let mut qc = false;
    if matches!(opcode, 20 | 21 | 23) {
        // pairwise over the lanes of Rn, then Rm
        for i in 0..n {
            let (src, j) = if i < n / 2 { (&a, 2 * i) } else { (&b, 2 * (i - n / 2)) };
            let (x, y) = (ln(src, size, j), ln(src, size, j + 1));
            let (wx, wy) = (wide(x, bits, u), wide(y, bits, u));
            let v = match opcode {
                20 => wx.max(wy) as u64,
                21 => wx.min(wy) as u64,
                _ => x.wrapping_add(y),
            };
            set_ln(&mut out, size, i, v);
        }
        vw(r, rd, out);
        return true;
    }
    for i in 0..n {
        let (x, y, z) = (ln(&a, size, i), ln(&b, size, i), ln(&d, size, i));
        let (wx, wy) = (wide(x, bits, u), wide(y, bits, u));
        let v: u64 = match opcode {
            0 => ((wx + wy) >> 1) as u64,
            1 => sat(wx + wy, bits, u, &mut qc),
            2 => ((wx + wy + 1) >> 1) as u64,
            4 => ((wx - wy) >> 1) as u64,
            5 => sat(wx - wy, bits, u, &mut qc),
            6 => if wx > wy { !0 } else { 0 },
            7 => if wx >= wy { !0 } else { 0 },
            8 => shift_lane(x, y as i8 as i32, bits, u, false, false, &mut qc),
            9 => shift_lane(x, y as i8 as i32, bits, u, false, true, &mut qc),
            10 => shift_lane(x, y as i8 as i32, bits, u, true, false, &mut qc),
            11 => shift_lane(x, y as i8 as i32, bits, u, true, true, &mut qc),
            12 => wx.max(wy) as u64,
            13 => wx.min(wy) as u64,
            14 => (wx - wy).unsigned_abs() as u64,
            15 => z.wrapping_add((wx - wy).unsigned_abs() as u64),
            16 => {
                if u {
                    x.wrapping_sub(y)
                } else {
                    x.wrapping_add(y)
                }
            }
            17 => {
                if u {
                    if x == y {
                        !0
                    } else {
                        0
                    }
                } else if x & y != 0 {
                    !0
                } else {
                    0
                }
            }
            18 => {
                if u {
                    z.wrapping_sub(x.wrapping_mul(y))
                } else {
                    z.wrapping_add(x.wrapping_mul(y))
                }
            }
            19 => {
                if u {
                    let mut p = 0u64;
                    for k in 0..8 {
                        if (y >> k) & 1 != 0 {
                            p ^= x << k;
                        }
                    }
                    p
                } else {
                    x.wrapping_mul(y)
                }
            }
            22 => {
                // SQDMULH, SQRDMULH
                let p = 2 * sx(x, bits) as i128 * sx(y, bits) as i128 + if u { 1i128 << (bits - 1) } else { 0 };
                sat(p >> bits, bits, false, &mut qc)
            }
            _ => return false,
        };
        set_ln(&mut out, size, i, v);
    }
    set_qc(r, qc);
    vw(r, rd, out);
    true
}

/// SQRDMLAH, SQRDMLSH, SDOT, UDOT, FCMLA, FCADD
unsafe fn three_same_extra(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 11) & 15;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let (a, b, d) = (vr(r, rn), vr(r, rm), vr(r, rd));
    let bits = 8u32 << size;
    let n = if scalar { 1 } else { (8 << q) >> size };
    let mut out: V = [0, 0];
    match opcode {
        0 | 1 if u && (size == 1 || size == 2) => {
            let mut qc = false;
            for i in 0..n {
                let v = rdmlah(ln(&d, size, i), ln(&a, size, i), ln(&b, size, i), bits, opcode == 1, &mut qc);
                set_ln(&mut out, size, i, v);
            }
            set_qc(r, qc);
        }
        2 if size == 2 && !scalar => {
            for i in 0..n {
                let mut s = ln(&d, 2, i);
                for k in 0..4 {
                    let (x, y) = (ln(&a, 0, 4 * i + k), ln(&b, 0, 4 * i + k));
                    s = s.wrapping_add((wide(x, 8, u) * wide(y, 8, u)) as u64);
                }
                set_ln(&mut out, 2, i, s);
            }
        }
        8..=11 | 12 | 14 if u && size != 0 && !scalar => {
            if size == 3 && q == 0 {
                return false;
            }
            let f = match size {
                1 => F16,
                2 => F32,
                _ => F64,
            };
            let pairs = n / 2;
            let rot = (insn >> 11) & 3;
            let mut c = Ctx::new(r, f);
            for i in 0..pairs {
                let (ar, ai) = (ln(&a, size, 2 * i), ln(&a, size, 2 * i + 1));
                let (br, bi) = (ln(&b, size, 2 * i), ln(&b, size, 2 * i + 1));
                let (dr, di) = (ln(&d, size, 2 * i), ln(&d, size, 2 * i + 1));
                let neg = |x: u64| x ^ f.sign();
                let (vr_, vi) = if opcode & 4 == 0 {
                    // FCMLA
                    let (e1, e2, e3, e4) = match rot {
                        0 => (br, ar, bi, ar),
                        1 => (neg(bi), ai, br, ai),
                        2 => (neg(br), ar, neg(bi), ar),
                        _ => (bi, ai, neg(br), ai),
                    };
                    (fp::fma(dr, e2, e1, f, &mut c), fp::fma(di, e4, e3, f, &mut c))
                } else if rot & 2 == 0 {
                    // FCADD #90
                    (fp::add(ar, neg(bi), f, &mut c), fp::add(ai, br, f, &mut c))
                } else {
                    (fp::add(ar, bi, f, &mut c), fp::add(ai, neg(br), f, &mut c))
                };
                set_ln(&mut out, size, 2 * i, vr_);
                set_ln(&mut out, size, 2 * i + 1, vi);
            }
            c.done(r);
        }
        _ => return false,
    }
    vw(r, rd, out);
    true
}

fn rdmlah(acc: u64, x: u64, y: u64, bits: u32, sub: bool, qc: &mut bool) -> u64 {
    let p = 2 * sx(x, bits) as i128 * sx(y, bits) as i128;
    let a = (sx(acc, bits) as i128) << bits;
    let v = (if sub { a - p } else { a + p }) + (1i128 << (bits - 1));
    sat(v >> bits, bits, false, qc)
}

/// the operations of FP three-same: (U, a, opcode<2:0>)
unsafe fn fp3(r: *mut Regs, insn: u32, scalar: bool, f: Fmt) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1;
    let a = (insn >> 23) & 1;
    let op = (insn >> 11) & 7;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let size = fsize(f);
    if !scalar && size == 3 && q == 0 {
        return false;
    }
    let key = (u << 4) | (a << 3) | op;
    if scalar && !matches!(key, 0x03 | 0x04 | 0x07 | 0x0f | 0x14 | 0x15 | 0x1a | 0x1c | 0x1d) {
        return false;
    }
    let (x, y, d) = (vr(r, rn), vr(r, rm), vr(r, rd));
    let n = if scalar { 1 } else { (8 << q) >> size };
    let mut out: V = [0, 0];
    let pair_op = match key {
        0x10 => Some(fp::OP_MAXNM),
        0x18 => Some(fp::OP_MINNM),
        0x12 => Some(fp::OP_ADD),
        0x16 => Some(fp::OP_MAX),
        0x1e => Some(fp::OP_MIN),
        _ => None,
    };
    if let Some(op) = pair_op {
        for i in 0..n {
            let (src, j) = if i < n / 2 { (&x, 2 * i) } else { (&y, 2 * (i - n / 2)) };
            set_ln(&mut out, size, i, fp::arith(r, op, ln(src, size, j), ln(src, size, j + 1), f));
        }
        vw(r, rd, out);
        return true;
    }
    if size == 1 && !scalar {
        let (op, sign) = match key {
            0x01 => (Some(None), 0),
            0x09 => (Some(None), 0x8000_8000_8000_8000),
            0x02 => (Some(Some(fp::OP_ADD)), 0),
            0x0a => (Some(Some(fp::OP_SUB)), 0),
            0x1a => (Some(Some(fp::OP_ABD)), 0),
            0x13 => (Some(Some(fp::OP_MUL)), 0),
            _ => (None, 0),
        };
        if let Some(v) = op.and_then(|op| half(r, op, d, x, [y[0] ^ sign, y[1] ^ sign], q)) {
            vw(r, rd, v);
            return true;
        }
    }
    for i in 0..n {
        let (p, s, z) = (ln(&x, size, i), ln(&y, size, i), ln(&d, size, i));
        let v = match key {
            0x00 => fp::arith(r, fp::OP_MAXNM, p, s, f),
            0x08 => fp::arith(r, fp::OP_MINNM, p, s, f),
            0x01 => fp::fmadd(r, z, p, s, f),
            0x09 => fp::fmadd(r, z, p ^ f.sign(), s, f),
            0x02 => fp::arith(r, fp::OP_ADD, p, s, f),
            0x0a => fp::arith(r, fp::OP_SUB, p, s, f),
            0x1a => fp::arith(r, fp::OP_ABD, p, s, f),
            0x03 => fp::arith(r, fp::OP_MULX, p, s, f),
            0x13 => fp::arith(r, fp::OP_MUL, p, s, f),
            0x04 | 0x14 | 0x1c | 0x15 | 0x1d => {
                let (p, s) = if op == 5 { (p & !f.sign(), s & !f.sign()) } else { (p, s) };
                let mut c = Ctx::new(r, f);
                let fl = fp::compare(p, s, f, &mut c, key != 0x04);
                c.done(r);
                let t = match key {
                    0x04 => fl == 0x6000_0000,
                    0x14 | 0x15 => fl == 0x6000_0000 || fl == 0x2000_0000,
                    _ => fl == 0x2000_0000,
                };
                if t {
                    !0
                } else {
                    0
                }
            }
            0x06 => fp::arith(r, fp::OP_MAX, p, s, f),
            0x0e => fp::arith(r, fp::OP_MIN, p, s, f),
            0x07 => fp::arith(r, fp::OP_RECPS, p, s, f),
            0x0f => fp::arith(r, fp::OP_RSQRTS, p, s, f),
            0x17 => fp::arith(r, fp::OP_DIV, p, s, f),
            _ => return false,
        };
        set_ln(&mut out, size, i, v);
    }
    vw(r, rd, out);
    true
}

unsafe fn two_reg_misc(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 31;
    let (rd, rn) = (insn & 31, (insn >> 5) & 31);
    if opcode >= 0x16 || (0x0c..=0x0f).contains(&opcode) {
        return fp_misc(r, insn, scalar, vfmt(size & 1).0);
    }
    let a = vr(r, rn);
    let d = vr(r, rd);
    let bits = 8u32 << size;
    let n = if scalar { 1 } else { (8 << q) >> size };
    let mut out: V = [0, 0];
    let mut qc = false;
    if scalar {
        let ok = match opcode {
            3 | 7 => true,
            8 | 9 | 11 => size == 3,
            10 => size == 3 && !u,
            0x12 => u && size != 3,
            0x14 => size != 3,
            _ => false,
        };
        if !ok {
            return false;
        }
    } else if size == 3 && q == 0 && !matches!(opcode, 0x12 | 0x13 | 0x14) {
        return false;
    }
    match opcode {
        0 | 1 => {
            // REV64, REV32, REV16: the lanes of a container in reverse order
            let csize = match (opcode, u) {
                (0, false) => 3,
                (0, true) => 2,
                (1, false) => 1,
                _ => return false,
            };
            if size >= csize {
                return false;
            }
            let per = 1 << (csize - size);
            for i in 0..n {
                set_ln(&mut out, size, i, ln(&a, size, (i & !(per - 1)) + (per - 1 - (i & (per - 1)))));
            }
        }
        2 | 6 => {
            // SADDLP, UADDLP, SADALP, UADALP
            if size == 3 {
                return false;
            }
            for i in 0..n / 2 {
                let s = (wide(ln(&a, size, 2 * i), bits, u) + wide(ln(&a, size, 2 * i + 1), bits, u)) as u64;
                let acc = if opcode == 6 { ln(&d, size + 1, i) } else { 0 };
                set_ln(&mut out, size + 1, i, acc.wrapping_add(s));
            }
        }
        3 => {
            // SUQADD: signed acc + unsigned; USQADD: unsigned acc + signed
            for i in 0..n {
                let v = wide(ln(&d, size, i), bits, u) + wide(ln(&a, size, i), bits, !u);
                set_ln(&mut out, size, i, sat(v, bits, u, &mut qc));
            }
        }
        4 => {
            if size == 3 {
                return false;
            }
            for i in 0..n {
                let x = ln(&a, size, i);
                let v = if u { (x << (64 - bits)).leading_zeros().min(bits) } else { ((x ^ (sx(x, bits) >> 1) as u64) << (64 - bits) | (1u64 << (63 - bits) << 1 >> 1)).leading_zeros().min(bits) - 1 };
                let v = if u || true { v } else { v };
                set_ln(&mut out, size, i, v as u64);
            }
        }
        5 => {
            // CNT; NOT (size 0) and RBIT (size 1) of bytes
            if size > u as u32 {
                return false;
            }
            for i in 0..(8 << q) {
                let x = ln(&a, 0, i);
                let v = match (u, size) {
                    (false, _) => x.count_ones() as u64,
                    (true, 0) => !x,
                    _ => (x as u8).reverse_bits() as u64,
                };
                set_ln(&mut out, 0, i, v);
            }
        }
        7 => {
            for i in 0..n {
                let x = sx(ln(&a, size, i), bits) as i128;
                set_ln(&mut out, size, i, sat(if u { -x } else { x.abs() }, bits, false, &mut qc));
            }
        }
        8..=11 => {
            for i in 0..n {
                let x = sx(ln(&a, size, i), bits);
                let v = match (opcode, u) {
                    (8, false) => (x > 0) as u64 * !0,
                    (8, true) => (x >= 0) as u64 * !0,
                    (9, false) => (x == 0) as u64 * !0,
                    (9, true) => (x <= 0) as u64 * !0,
                    (10, false) => (x < 0) as u64 * !0,
                    (11, false) => x.wrapping_abs() as u64,
                    (11, true) => x.wrapping_neg() as u64,
                    _ => return false,
                };
                set_ln(&mut out, size, i, v);
            }
        }
        0x12 | 0x14 => {
            // XTN, SQXTUN, SQXTN, UQXTN
            if size == 3 {
                return false;
            }
            let n = if scalar { 1 } else { 8 >> size };
            let mut half = 0u64;
            for i in 0..n {
                let x = ln(&a, size + 1, i);
                let v = match (opcode, u) {
                    (0x12, false) => x,
                    (0x12, true) => sat(wide(x, bits * 2, false), bits, true, &mut qc),
                    _ => sat(wide(x, bits * 2, u), bits, u, &mut qc),
                };
                half |= (v & mask(bits)) << (i * bits);
            }
            out = if !scalar && q != 0 { [d[0], half] } else { [half, 0] };
        }
        0x13 => {
            // SHLL: widen and shift by the lane size
            if !u || size == 3 {
                return false;
            }
            let src = a[q as usize];
            for i in 0..(8 >> size) {
                set_ln(&mut out, size + 1, i, ((src >> (i * bits)) & mask(bits)) << bits);
            }
        }
        _ => return false,
    }
    set_qc(r, qc);
    vw(r, rd, out);
    true
}

/// One FP conversion or unary operation on a lane. None: not an instruction.
unsafe fn fp_unary(r: *mut Regs, u: bool, hi: bool, opcode: u32, x: u64, f: Fmt) -> Option<u64> {
    let mut c = Ctx::new(r, f);
    let bits = f.bits();
    let cvt = |c: &mut Ctx, mode: u32| fp::to_int(x, f, c, mode, !u, bits, 0);
    let v = match (hi, opcode, u) {
        (false, 0x18, false) => fp::round_int(x, f, &mut c, fp::RN, false),
        (false, 0x18, true) => fp::round_int(x, f, &mut c, fp::RA, false),
        (false, 0x19, false) => fp::round_int(x, f, &mut c, fp::RM, false),
        (false, 0x19, true) => {
            let m = c.mode;
            fp::round_int(x, f, &mut c, m, true)
        }
        (true, 0x18, false) => fp::round_int(x, f, &mut c, fp::RP, false),
        (true, 0x19, false) => fp::round_int(x, f, &mut c, fp::RZ, false),
        (true, 0x19, true) => {
            let m = c.mode;
            fp::round_int(x, f, &mut c, m, false)
        }
        (false, 0x1a, _) => cvt(&mut c, fp::RN),
        (false, 0x1b, _) => cvt(&mut c, fp::RM),
        (false, 0x1c, _) => cvt(&mut c, fp::RA),
        (true, 0x1a, _) => cvt(&mut c, fp::RP),
        (true, 0x1b, _) => cvt(&mut c, fp::RZ),
        (false, 0x1d, _) => fp::from_int(x, !u, bits, 0, f, &mut c),
        (true, 0x0c..=0x0e, _) => {
            let fl = fp::compare(x, 0, f, &mut c, !(opcode == 0x0d && !u));
            let t = match (opcode, u) {
                (0x0c, false) => fl == 0x2000_0000,
                (0x0c, true) => fl == 0x2000_0000 || fl == 0x6000_0000,
                (0x0d, false) => fl == 0x6000_0000,
                (0x0d, true) => fl == 0x8000_0000 || fl == 0x6000_0000,
                (0x0e, false) => fl == 0x8000_0000,
                _ => return None,
            };
            if t {
                f.mask()
            } else {
                0
            }
        }
        (true, 0x0f, false) => x & !f.sign(),
        (true, 0x0f, true) => x ^ f.sign(),
        (true, 0x1d, false) => fp::recpe(x, f, &mut c),
        (true, 0x1d, true) => fp::rsqrte(x, f, &mut c),
        (true, 0x1f, true) => {
            c.done(r);
            return Some(fp::fsqrt(r, x, f));
        }
        (true, 0x1f, false) => fp::recpx(x, f, &mut c),
        _ => return None,
    };
    c.done(r);
    Some(v)
}

/// two-register miscellaneous, the FP part; `f` F16 for the half precision class
unsafe fn fp_misc(r: *mut Regs, insn: u32, scalar: bool, f: Fmt) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let hi = (insn >> 23) & 1 != 0;
    let opcode = (insn >> 12) & 31;
    let (rd, rn) = (insn & 31, (insn >> 5) & 31);
    let size = fsize(f);
    let a = vr(r, rn);
    let d = vr(r, rd);
    let mut out: V = [0, 0];
    let half = f == F16;
    if !hi && opcode == 0x16 && !half {
        // FCVTN (U=0), FCVTXN (U=1): to the lower precision
        let (from, to, fs) = if size == 3 { (F64, F32, 3) } else { (F32, F16, 2) };
        if u && (size != 3) {
            return false;
        }
        if scalar && !u {
            return false;
        }
        let mut c = Ctx::conv(r);
        if u {
            c.mode = fp::RO;
        }
        // flush to zero of the source is FZ, also for a half precision result
        let mut half_v = 0u64;
        let v = halves(u64x2(a[0], a[1]));
        if fs == 2 && !fp::special(r) && u32x4_all_true(u32x4_lt(v128_and(v, u32x4_splat(0x7fff)), u32x4_splat(0x7c00))) {
            half_v = u64x2_extract_lane::<0>(u16x8_narrow_i32x4(v, v));
        } else {
            let n = if scalar { 1 } else { 16 >> fs };
            for i in 0..n {
                let v = fp::convert(ln(&a, fs, i), from, to, &mut c);
                half_v |= v << (i * (4 << fs));
            }
            c.done(r);
        }
        out = if !scalar && q != 0 { [d[0], half_v] } else { [half_v, 0] };
        vw(r, rd, out);
        return true;
    }
    if !hi && opcode == 0x17 && !half {
        // FCVTL: to the higher precision
        if u || scalar {
            return false;
        }
        let (from, to, fs) = if size == 3 { (F32, F64, 2) } else { (F16, F32, 1) };
        let mut c = Ctx::conv(r);
        let src = a[q as usize];
        let v = u32x4_extend_low_u16x8(u64x2(src, 0));
        if fs == 1 && !fp::special(r) && u32x4_all_true(u32x4_lt(v128_and(v, u32x4_splat(0x7fff)), u32x4_splat(0x7c00))) {
            let v = singles(v);
            out = [u64x2_extract_lane::<0>(v), u64x2_extract_lane::<1>(v)];
        } else {
            for i in 0..(8 >> fs) {
                let v = fp::convert((src >> (i * (8 << fs))) & from.mask(), from, to, &mut c);
                set_ln(&mut out, fs + 1, i, v);
            }
            c.done(r);
        }
        vw(r, rd, out);
        return true;
    }
    if hi && opcode == 0x1c {
        // URECPE, URSQRTE
        if scalar || size != 2 || half {
            return false;
        }
        for i in 0..(2 << q) {
            let x = ln(&a, 2, i) as u32;
            set_ln(&mut out, 2, i, if u { fp::ursqrte(x) } else { fp::urecpe(x) } as u64);
        }
        vw(r, rd, out);
        return true;
    }
    if scalar {
        let ok = match (hi, opcode) {
            (false, 0x1a..=0x1d) => true,
            (true, 0x0c..=0x0e) => true,
            (true, 0x1a | 0x1b | 0x1d) => true,
            (true, 0x1f) => !u,
            _ => false,
        };
        if !ok {
            return false;
        }
    } else {
        if size == 3 && q == 0 {
            return false;
        }
        if hi && opcode == 0x1f && !u {
            return false;
        }
    }
    let n = if scalar { 1 } else { (8 << q) >> size };
    for i in 0..n {
        match fp_unary(r, u, hi, opcode, ln(&a, size, i), f) {
            Some(v) => set_ln(&mut out, size, i, v),
            None => return false,
        }
    }
    vw(r, rd, out);
    true
}

unsafe fn across(r: *mut Regs, insn: u32) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 31;
    let (rd, rn) = (insn & 31, (insn >> 5) & 31);
    let a = vr(r, rn);
    let bits = 8u32 << size;
    if opcode == 0x0c || opcode == 0x0f {
        // FMAXNMV, FMINNMV, FMAXV, FMINV: single precision (U=1) or half
        let f = if u { F32 } else { F16 };
        if (u && (q == 0 || size & 1 != 0)) || (!u && size & 1 != 0) {
            return false;
        }
        let fs = fsize(f);
        let op = match (opcode, size >> 1) {
            (0x0c, 0) => fp::OP_MAXNM,
            (0x0c, _) => fp::OP_MINNM,
            (_, 0) => fp::OP_MAX,
            _ => fp::OP_MIN,
        };
        // a tree: halves, then their results
        let n = (8 << q) >> fs;
        let mut vals = [0u64; 8];
        for i in 0..n {
            vals[i as usize] = ln(&a, fs, i);
        }
        let mut len = n as usize;
        while len > 1 {
            for i in 0..len / 2 {
                vals[i] = fp::arith(r, op, vals[2 * i], vals[2 * i + 1], f);
            }
            len /= 2;
        }
        vw(r, rd, [vals[0], 0]);
        return true;
    }
    if size == 3 || (size == 2 && q == 0) {
        return false;
    }
    let n = (8 << q) >> size;
    let mut acc = wide(ln(&a, size, 0), bits, u);
    for i in 1..n {
        let x = wide(ln(&a, size, i), bits, u);
        acc = match opcode {
            0x03 | 0x1b => acc + x,
            0x0a => acc.max(x),
            0x1a => acc.min(x),
            _ => return false,
        };
    }
    let res = match opcode {
        0x03 => acc as u64 & mask(bits * 2),
        0x1b if !u => acc as u64 & mask(bits),
        0x0a | 0x1a => acc as u64 & mask(bits),
        _ => return false,
    };
    vw(r, rd, [res, 0]);
    true
}

/// scalar pairwise: ADDP, FADDP, FMAXP, FMINP, FMAXNMP, FMINNMP
unsafe fn pairwise(r: *mut Regs, insn: u32) -> bool {
    let u = (insn >> 29) & 1 != 0;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 31;
    let (rd, rn) = (insn & 31, (insn >> 5) & 31);
    let a = vr(r, rn);
    if opcode == 0x1b {
        if u || size != 3 {
            return false;
        }
        vw(r, rd, [a[0].wrapping_add(a[1]), 0]);
        return true;
    }
    let f = if u { vfmt(size & 1).0 } else { F16 };
    if !u && size & 1 != 0 {
        return false;
    }
    let op = match (opcode, size >> 1) {
        (0x0c, 0) => fp::OP_MAXNM,
        (0x0c, _) => fp::OP_MINNM,
        (0x0d, 0) => fp::OP_ADD,
        (0x0f, 0) => fp::OP_MAX,
        (0x0f, _) => fp::OP_MIN,
        _ => return false,
    };
    let fs = fsize(f);
    vw(r, rd, [fp::arith(r, op, ln(&a, fs, 0), ln(&a, fs, 1), f), 0]);
    true
}

unsafe fn three_diff(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 15;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let (a, b, d) = (vr(r, rn), vr(r, rm), vr(r, rd));
    let bits = 8u32 << size;
    if opcode == 14 {
        // PMULL: bytes, or 64 bits with the crypto extension
        if u || scalar || (size != 0 && size != 3) {
            return false;
        }
        if size == 3 {
            vw(r, rd, crypto::pmull64(a[q as usize], b[q as usize]));
        } else {
            let mut out: V = [0, 0];
            for i in 0..8 {
                let (x, y) = (ln(&a, 0, i + 8 * q), ln(&b, 0, i + 8 * q));
                let mut p = 0u64;
                for k in 0..8 {
                    if (y >> k) & 1 != 0 {
                        p ^= x << k;
                    }
                }
                set_ln(&mut out, 1, i, p);
            }
            vw(r, rd, out);
        }
        return true;
    }
    if size == 3 {
        return false;
    }
    let sat_dbl = matches!(opcode, 9 | 11 | 13);
    if scalar && !(sat_dbl && !u && size != 0) {
        return false;
    }
    if sat_dbl && (u || size == 0) {
        return false;
    }
    let n = if scalar { 1 } else { 8 >> size };
    let off = if scalar { 0 } else { n * q };
    let mut out: V = [0, 0];
    let mut qc = false;
    match opcode {
        4 | 6 => {
            // ADDHN, SUBHN, RADDHN, RSUBHN: the high half of the wide result
            let mut half = 0u64;
            for i in 0..n {
                let (x, y) = (ln(&a, size + 1, i), ln(&b, size + 1, i));
                let s = if opcode == 4 { x.wrapping_add(y) } else { x.wrapping_sub(y) };
                let s = if u { s.wrapping_add(1 << (bits - 1)) } else { s };
                half |= ((s >> bits) & mask(bits)) << (i * bits);
            }
            out = if q != 0 { [d[0], half] } else { [half, 0] };
        }
        1 | 3 => {
            // SADDW, SSUBW: wide + narrow
            for i in 0..n {
                let (x, y) = (ln(&a, size + 1, i), wide(ln(&b, size, i + off), bits, u) as u64);
                set_ln(&mut out, size + 1, i, if opcode == 1 { x.wrapping_add(y) } else { x.wrapping_sub(y) });
            }
        }
        _ => {
            for i in 0..n {
                let (x, y) = (wide(ln(&a, size, i + off), bits, u), wide(ln(&b, size, i + off), bits, u));
                let z = ln(&d, size + 1, i);
                let v = match opcode {
                    0 => (x + y) as u64,
                    2 => (x - y) as u64,
                    5 => z.wrapping_add((x - y).unsigned_abs() as u64),
                    7 => (x - y).unsigned_abs() as u64,
                    8 => z.wrapping_add((x * y) as u64),
                    10 => z.wrapping_sub((x * y) as u64),
                    12 => (x * y) as u64,
                    9 | 11 | 13 => {
                        let p = sat(2 * x * y, bits * 2, false, &mut qc);
                        match opcode {
                            13 => p,
                            9 => sat(sx(z, bits * 2) as i128 + sx(p, bits * 2) as i128, bits * 2, false, &mut qc),
                            _ => sat(sx(z, bits * 2) as i128 - sx(p, bits * 2) as i128, bits * 2, false, &mut qc),
                        }
                    }
                    _ => return false,
                };
                set_ln(&mut out, size + 1, i, v);
            }
        }
    }
    set_qc(r, qc);
    vw(r, rd, out);
    true
}

unsafe fn shift_imm(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let immh = (insn >> 19) & 15;
    let imm = (insn >> 16) & 127;
    let opcode = (insn >> 11) & 31;
    let (rd, rn) = (insn & 31, (insn >> 5) & 31);
    let size = 31 - immh.leading_zeros();
    let bits = 8u32 << size;
    let a = vr(r, rn);
    let d = vr(r, rd);
    let mut out: V = [0, 0];
    let mut qc = false;
    let right = 2 * bits - imm;
    let left = imm - bits;
    if opcode >= 0x1c {
        // SCVTF, UCVTF, FCVTZS, FCVTZU with fraction bits
        let f = match size {
            1 => F16,
            2 => F32,
            3 => F64,
            _ => return false,
        };
        if opcode != 0x1c && opcode != 0x1f {
            return false;
        }
        if !scalar && size == 3 && q == 0 {
            return false;
        }
        let n = if scalar { 1 } else { (8 << q) >> size };
        let mut c = Ctx::new(r, f);
        for i in 0..n {
            let x = ln(&a, size, i);
            let v = if opcode == 0x1c { fp::from_int(x, !u, bits, right, f, &mut c) } else { fp::to_int(x, f, &mut c, fp::RZ, !u, bits, right) };
            set_ln(&mut out, size, i, v);
        }
        c.done(r);
        vw(r, rd, out);
        return true;
    }
    if (0x10..=0x13).contains(&opcode) {
        // narrowing: SHRN, RSHRN, SQSHRUN, SQRSHRUN, SQSHRN, SQRSHRN, UQSHRN, UQRSHRN
        if size == 3 {
            return false;
        }
        if scalar && opcode < 0x12 && !u {
            return false;
        }
        let round = opcode & 1 != 0;
        let n = if scalar { 1 } else { 8 >> size };
        let mut half = 0u64;
        for i in 0..n {
            let x = ln(&a, size + 1, i);
            // SHRN and RSHRN do not saturate, SQSHRUN takes signed to unsigned
            let (src_u, dst_u, saturate) = if opcode < 0x12 { (false, u, u) } else { (u, u, true) };
            let w = wide(x, bits * 2, if saturate { src_u } else { true });
            let v = (if round { w + (1i128 << (right - 1)) } else { w }) >> right;
            let v = if saturate { sat(v, bits, dst_u, &mut qc) } else { v as u64 & mask(bits) };
            half |= v << (i * bits);
        }
        out = if !scalar && q != 0 { [d[0], half] } else { [half, 0] };
        set_qc(r, qc);
        vw(r, rd, out);
        return true;
    }
    if opcode == 0x14 {
        // SSHLL, USHLL
        if scalar || size == 3 {
            return false;
        }
        let src = a[q as usize];
        for i in 0..(8 >> size) {
            let x = wide((src >> (i * bits)) & mask(bits), bits, u);
            set_ln(&mut out, size + 1, i, (x << left) as u64);
        }
        vw(r, rd, out);
        return true;
    }
    if scalar {
        let ok = match opcode {
            0 | 2 | 4 | 6 => size == 3,
            8 => u && size == 3,
            10 => size == 3,
            12 => u,
            14 => true,
            _ => false,
        };
        if !ok {
            return false;
        }
    } else if size == 3 && q == 0 {
        return false;
    }
    let n = if scalar { 1 } else { (8 << q) >> size };
    for i in 0..n {
        let (x, z) = (ln(&a, size, i), ln(&d, size, i));
        let v = match opcode {
            0 | 2 | 4 | 6 => {
                let s = shift_lane(x, -(right as i32), bits, u, opcode & 4 != 0, false, &mut qc);
                if opcode & 2 != 0 {
                    z.wrapping_add(s)
                } else {
                    s
                }
            }
            8 if u => {
                // SRI
                let m = if right == bits { 0 } else { mask(bits) >> right };
                (z & !m) | (if right == bits { 0 } else { x >> right } & m)
            }
            10 => {
                if u {
                    // SLI
                    let m = mask(bits) << left;
                    (z & !m) | ((x << left) & m)
                } else {
                    x << left
                }
            }
            12 if u => {
                // SQSHLU: signed in, unsigned out
                sat(sx(x, bits) as i128 * (1i128 << left), bits, true, &mut qc)
            }
            14 => shift_lane(x, left as i32, bits, u, false, true, &mut qc),
            _ => return false,
        };
        set_ln(&mut out, size, i, v);
    }
    set_qc(r, qc);
    vw(r, rd, out);
    true
}

/// The value of the low four halves of x (the others are 0) in single precision, which has all of them,
/// subnormal ones too. Not for infinity and NaN.
#[inline(always)]
fn singles(x: v128) -> v128 {
    let magnitude = f32x4_mul(u32x4_shl(v128_and(x, u32x4_splat(0x7fff)), 13), f32x4_splat(5.192_296_858_534_828e33)); // 2^112
    v128_or(magnitude, u32x4_shl(v128_and(x, u32x4_splat(0x8000)), 16))
}
/// The halves next to four singles, in the low 16 bits of the lanes. One that is too large becomes 0x7c00 or more.
#[inline(always)]
fn halves(x: v128) -> v128 {
    let bits = v128_and(x, u32x4_splat(0x7fff_ffff));
    // to the nearest, to even: the addition of 0.5 does it for a subnormal result
    let small = i32x4_sub(f32x4_add(bits, f32x4_splat(0.5)), f32x4_splat(0.5));
    let odd = v128_and(u32x4_shr(bits, 13), u32x4_splat(1));
    let normal = u32x4_shr(i32x4_add(i32x4_sub(bits, u32x4_splat((112 << 23) - 0xfff)), odd), 13);
    let large = u32x4_min(normal, u32x4_splat(0x7fff));
    v128_or(v128_bitselect(small, large, u32x4_lt(bits, u32x4_splat(113 << 23))), u32x4_shr(v128_and(x, u32x4_splat(0x8000_0000)), 16))
}
/// a + n * m of halves in single precision, to odd, so that it can be rounded once more: the product is exact
#[inline(always)]
fn fused(a: v128, n: v128, m: v128) -> v128 {
    let p = f32x4_mul(n, m);
    let s = f32x4_add(p, a);
    // TwoSum: the error of the sum
    let bb = f32x4_sub(s, p);
    let err = f32x4_add(f32x4_sub(p, f32x4_sub(s, bb)), f32x4_sub(a, bb));
    let one = u32x4_splat(1);
    let wrong = v128_andnot(v128_and(f32x4_ne(err, f32x4_splat(0.0)), one), s);
    // 1 away from zero if the error has the sign of the sum, else -1
    let away = i32x4_shr(v128_xor(err, s), 31);
    i32x4_add(s, i32x4_sub(v128_xor(wrong, away), away))
}
/// Half precision with the single precision of the host: a + n * m (FMLA), or an operation of `fp::arith`
/// on n and m. None: a lane is infinite, not a number or too large, or FPCR is not 0.
#[inline(never)]
unsafe fn half(r: *const Regs, op: Option<u32>, a: V, n: V, m: V, q: u32) -> Option<V> {
    if fp::special(r) || (*r).fpcr & fp::FPCR_FZ16 != 0 {
        return None;
    }
    let v = |x: V| u64x2(x[0], if q == 0 { 0 } else { x[1] });
    let (a, n, m) = (v(if op.is_none() { a } else { [0, 0] }), v(n), v(m));
    let inf = u16x8_splat(0x7c00);
    let finite = |x: v128| u16x8_lt(v128_and(x, u16x8_splat(0x7fff)), inf);
    if !u16x8_all_true(v128_and(finite(a), v128_and(finite(n), finite(m)))) {
        return None;
    }
    let part = |a: v128, n: v128, m: v128| {
        let (a, n, m) = (singles(a), singles(n), singles(m));
        halves(match op {
            None => fused(a, n, m),
            Some(fp::OP_ADD) => f32x4_add(n, m),
            Some(fp::OP_SUB) => f32x4_sub(n, m),
            Some(fp::OP_ABD) => f32x4_abs(f32x4_sub(n, m)),
            _ => f32x4_mul(n, m),
        })
    };
    let low = part(u32x4_extend_low_u16x8(a), u32x4_extend_low_u16x8(n), u32x4_extend_low_u16x8(m));
    let high = if q == 0 { u32x4_splat(0) } else { part(u32x4_extend_high_u16x8(a), u32x4_extend_high_u16x8(n), u32x4_extend_high_u16x8(m)) };
    let out = u16x8_narrow_i32x4(low, high);
    if !u16x8_all_true(finite(out)) {
        return None;
    }
    Some([u64x2_extract_lane::<0>(out), u64x2_extract_lane::<1>(out)])
}

/// vector or scalar times one element of a vector
unsafe fn indexed(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    let q = (insn >> 30) & 1;
    let u = (insn >> 29) & 1 != 0;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 15;
    let (l, m, h) = ((insn >> 21) & 1, (insn >> 20) & 1, (insn >> 11) & 1);
    let (rd, rn) = (insn & 31, (insn >> 5) & 31);
    let rm4 = (insn >> 16) & 15;
    let (a, d) = (vr(r, rn), vr(r, rd));
    let mut out: V = [0, 0];
    let mut qc = false;
    let is_fp = matches!((opcode, u), (1, false) | (5, false) | (9, _));
    if is_fp {
        let (f, idx, rm) = match size {
            0 => (F16, (h << 2) | (l << 1) | m, rm4),
            2 => (F32, (h << 1) | l, (m << 4) | rm4),
            3 if l == 0 => (F64, h, (m << 4) | rm4),
            _ => return false,
        };
        let fs = fsize(f);
        if !scalar && fs == 3 && q == 0 {
            return false;
        }
        let e = ln(&vr(r, rm), fs, idx);
        if size == 0 && !scalar && !(opcode == 9 && u) {
            let sign = if opcode == 5 { 0x8000_8000_8000_8000 } else { 0 };
            let m = [(e * 0x0001_0001_0001_0001) ^ sign; 2];
            if let Some(v) = half(r, if opcode == 9 { Some(fp::OP_MUL) } else { None }, d, a, m, q) {
                vw(r, rd, v);
                return true;
            }
        }
        let n = if scalar { 1 } else { (8 << q) >> fs };
        for i in 0..n {
            let (x, z) = (ln(&a, fs, i), ln(&d, fs, i));
            let v = match (opcode, u) {
                (1, _) => fp::fmadd(r, z, x, e, f),
                (5, _) => fp::fmadd(r, z, x ^ f.sign(), e, f),
                (9, false) => fp::arith(r, fp::OP_MUL, x, e, f),
                _ => fp::arith(r, fp::OP_MULX, x, e, f),
            };
            set_ln(&mut out, fs, i, v);
        }
        vw(r, rd, out);
        return true;
    }
    if u && opcode & 9 == 1 {
        // FCMLA by element: size 01 half, 10 single
        let rot = (insn >> 13) & 3;
        let (f, idx, rm) = match size {
            1 => (F16, (h << 1) | l, (m << 4) | rm4),
            2 if l == 0 => (F32, h, (m << 4) | rm4),
            _ => return false,
        };
        if scalar || (size == 1 && h == 1 && q == 0) || (size == 2 && q == 0) {
            return false;
        }
        let fs = fsize(f);
        let b = vr(r, rm);
        let (br, bi) = (ln(&b, fs, 2 * idx), ln(&b, fs, 2 * idx + 1));
        let mut c = Ctx::new(r, f);
        let neg = |x: u64| x ^ f.sign();
        for i in 0..((8 << q) >> fs) / 2 {
            let (ar, ai) = (ln(&a, fs, 2 * i), ln(&a, fs, 2 * i + 1));
            let (dr, di) = (ln(&d, fs, 2 * i), ln(&d, fs, 2 * i + 1));
            let (e1, e2, e3, e4) = match rot {
                0 => (br, ar, bi, ar),
                1 => (neg(bi), ai, br, ai),
                2 => (neg(br), ar, neg(bi), ar),
                _ => (bi, ai, neg(br), ai),
            };
            set_ln(&mut out, fs, 2 * i, fp::fma(dr, e2, e1, f, &mut c));
            set_ln(&mut out, fs, 2 * i + 1, fp::fma(di, e4, e3, f, &mut c));
        }
        c.done(r);
        vw(r, rd, out);
        return true;
    }
    if opcode == 14 {
        // SDOT, UDOT by element
        if size != 2 || scalar {
            return false;
        }
        let b = vr(r, (m << 4) | rm4);
        let idx = (h << 1) | l;
        for i in 0..(2 << q) {
            let mut s = ln(&d, 2, i);
            for k in 0..4 {
                s = s.wrapping_add((wide(ln(&a, 0, 4 * i + k), 8, u) * wide(ln(&b, 0, 4 * idx + k), 8, u)) as u64);
            }
            set_ln(&mut out, 2, i, s);
        }
        vw(r, rd, out);
        return true;
    }
    let (idx, rm) = match size {
        1 => ((h << 2) | (l << 1) | m, rm4),
        2 => ((h << 1) | l, (m << 4) | rm4),
        _ => return false,
    };
    let bits = 8u32 << size;
    let e = ln(&vr(r, rm), size, idx);
    let long = matches!(opcode, 2 | 3 | 6 | 7 | 10 | 11);
    if scalar && !matches!((opcode, u), (3 | 7 | 11 | 12 | 13, false) | (13 | 15, true)) {
        return false;
    }
    if long {
        if u && matches!(opcode, 3 | 7 | 11) {
            return false;
        }
        let n = if scalar { 1 } else { 8 >> size };
        let off = if scalar { 0 } else { n * q };
        for i in 0..n {
            let (x, y) = (wide(ln(&a, size, i + off), bits, u), wide(e, bits, u));
            let z = ln(&d, size + 1, i);
            let v = match opcode {
                2 => z.wrapping_add((x * y) as u64),
                6 => z.wrapping_sub((x * y) as u64),
                10 => (x * y) as u64,
                _ => {
                    let p = sat(2 * x * y, bits * 2, false, &mut qc);
                    match opcode {
                        11 => p,
                        3 => sat(sx(z, bits * 2) as i128 + sx(p, bits * 2) as i128, bits * 2, false, &mut qc),
                        _ => sat(sx(z, bits * 2) as i128 - sx(p, bits * 2) as i128, bits * 2, false, &mut qc),
                    }
                }
            };
            set_ln(&mut out, size + 1, i, v);
        }
    } else {
        let n = if scalar { 1 } else { (8 << q) >> size };
        for i in 0..n {
            let (x, z) = (ln(&a, size, i), ln(&d, size, i));
            let v = match (opcode, u) {
                (8, false) => x.wrapping_mul(e),
                (0, true) => z.wrapping_add(x.wrapping_mul(e)),
                (4, true) => z.wrapping_sub(x.wrapping_mul(e)),
                (12, false) | (13, false) => {
                    let p = 2 * sx(x, bits) as i128 * sx(e, bits) as i128 + if opcode == 13 { 1i128 << (bits - 1) } else { 0 };
                    sat(p >> bits, bits, false, &mut qc)
                }
                (13, true) => rdmlah(z, x, e, bits, false, &mut qc),
                (15, true) => rdmlah(z, x, e, bits, true, &mut qc),
                _ => return false,
            };
            set_ln(&mut out, size, i, v);
        }
    }
    set_qc(r, qc);
    vw(r, rd, out);
    true
}

/// DUP, INS, UMOV, SMOV
unsafe fn copy(r: *mut Regs, insn: u32, scalar: bool) -> bool {
    let q = (insn >> 30) & 1;
    let op = (insn >> 29) & 1;
    let imm5 = (insn >> 16) & 31;
    let imm4 = (insn >> 11) & 15;
    let (rd, rn) = (insn & 31, (insn >> 5) & 31);
    if imm5 & 15 == 0 {
        return false;
    }
    let size = imm5.trailing_zeros();
    let idx = imm5 >> (size + 1);
    let xp = r as *mut u64;
    let gpr = |n: u32| if n == 31 { 0 } else { *xp.add(n as usize) };
    if scalar {
        // DUP element to a scalar
        if op != 0 || imm4 != 0 {
            return false;
        }
        vw(r, rd, [ln(&vr(r, rn), size, idx), 0]);
        return true;
    }
    if op == 1 {
        // INS element
        if q == 0 {
            return false;
        }
        let src = ln(&vr(r, rn), size, imm4 >> size);
        let mut d = vr(r, rd);
        set_ln(&mut d, size, idx, src);
        vw(r, rd, d);
        return true;
    }
    match imm4 {
        0 | 1 => {
            let v = if imm4 == 0 { ln(&vr(r, rn), size, idx) } else { gpr(rn) & mask(8 << size) };
            if size == 3 && q == 0 {
                return false;
            }
            let mut rep = v;
            let mut b = 8 << size;
            while b < 64 {
                rep |= rep << b;
                b *= 2;
            }
            vw(r, rd, [rep, if q != 0 { rep } else { 0 }]);
        }
        3 => {
            if q == 0 {
                return false;
            }
            let mut d = vr(r, rd);
            set_ln(&mut d, size, idx, gpr(rn));
            vw(r, rd, d);
        }
        5 => {
            // SMOV: to W from B, H; to X from B, H, S
            if size > 1 + q {
                return false;
            }
            let v = sx(ln(&vr(r, rn), size, idx), 8 << size) as u64;
            if rd != 31 {
                *xp.add(rd as usize) = if q != 0 { v } else { v as u32 as u64 };
            }
        }
        7 => {
            // UMOV: to W from B, H, S; to X from D
            if (q == 0 && size == 3) || (q == 1 && size != 3) {
                return false;
            }
            if rd != 31 {
                *xp.add(rd as usize) = ln(&vr(r, rn), size, idx);
            }
        }
        _ => return false,
    }
    true
}

unsafe fn tbl(r: *mut Regs, insn: u32) -> bool {
    let q = (insn >> 30) & 1;
    let len = ((insn >> 13) & 3) + 1;
    let tbx = (insn >> 12) & 1 != 0;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let idx = vr(r, rm);
    let d = vr(r, rd);
    let mut out: V = [0, 0];
    for i in 0..(8 << q) {
        let k = ln(&idx, 0, i) as u32;
        let v = if k < 16 * len { ln(&vr(r, (rn + k / 16) & 31), 0, k & 15) } else if tbx { ln(&d, 0, i) } else { 0 };
        set_ln(&mut out, 0, i, v);
    }
    vw(r, rd, out);
    true
}

/// UZP, TRN, ZIP
unsafe fn permute(r: *mut Regs, insn: u32) -> bool {
    let q = (insn >> 30) & 1;
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 7;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    if (size == 3 && q == 0) || opcode & 3 == 0 {
        return false;
    }
    let (a, b) = (vr(r, rn), vr(r, rm));
    let n = (8 << q) >> size;
    let part = opcode >> 2;
    let mut out: V = [0, 0];
    for i in 0..n {
        let v = match opcode & 3 {
            1 => {
                let j = 2 * i + part;
                if j < n {
                    ln(&a, size, j)
                } else {
                    ln(&b, size, j - n)
                }
            }
            2 => ln(if i & 1 == 0 { &a } else { &b }, size, (i & !1) + part),
            _ => ln(if i & 1 == 0 { &a } else { &b }, size, i / 2 + part * (n / 2)),
        };
        set_ln(&mut out, size, i, v);
    }
    vw(r, rd, out);
    true
}

unsafe fn ext(r: *mut Regs, insn: u32) -> bool {
    let q = (insn >> 30) & 1;
    let pos = (insn >> 11) & 15;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    if q == 0 && pos >= 8 {
        return false;
    }
    let (a, b) = (vr(r, rn), vr(r, rm));
    let n = 8 << q;
    let mut out: V = [0, 0];
    for i in 0..n {
        let j = i + pos;
        set_ln(&mut out, 0, i, if j < n { ln(&a, 0, j) } else { ln(&b, 0, j - n) });
    }
    vw(r, rd, out);
    true
}

/// the 8 bits abcdefgh of an FP immediate as a value of format f
pub fn fp_imm(imm8: u32, f: Fmt) -> u64 {
    let sign = (imm8 >> 7) as u64;
    let b = ((imm8 >> 6) & 1) as u64;
    let exp = ((b ^ 1) << (f.ebits - 1)) | (if b != 0 { (1 << (f.ebits - 3)) - 1 } else { 0 }) << 2 | ((imm8 >> 4) & 3) as u64;
    sign << (f.mbits + f.ebits) | exp << f.mbits | ((imm8 & 15) as u64) << (f.mbits - 4)
}

/// MOVI, MVNI, ORR, BIC, FMOV of an immediate
unsafe fn modimm(r: *mut Regs, insn: u32) -> bool {
    let q = (insn >> 30) & 1;
    let op = (insn >> 29) & 1;
    let cmode = (insn >> 12) & 15;
    let o2 = (insn >> 11) & 1;
    let imm8 = ((insn >> 16) & 7) << 5 | ((insn >> 5) & 31);
    let rd = insn & 31;
    let rep32 = |v: u64| v | v << 32;
    let rep16 = |v: u64| rep32(v | v << 16);
    if o2 != 0 {
        // FMOV half precision
        if op != 0 || cmode != 15 {
            return false;
        }
        let v = rep16(fp_imm(imm8, F16));
        vw(r, rd, [v, if q != 0 { v } else { 0 }]);
        return true;
    }
    let i = imm8 as u64;
    let imm = match cmode >> 1 {
        0..=3 => rep32(i << (8 * (cmode >> 1))),
        4 | 5 => rep16(i << (8 * ((cmode >> 1) & 1))),
        6 => rep32(if cmode & 1 == 0 { i << 8 | 0xff } else { i << 16 | 0xffff }),
        _ => match (cmode & 1, op) {
            (0, 0) => i * 0x0101_0101_0101_0101,
            (0, _) => {
                let mut v = 0u64;
                for k in 0..8 {
                    if (i >> k) & 1 != 0 {
                        v |= 0xff << (8 * k);
                    }
                }
                v
            }
            (_, 0) => rep32(fp_imm(imm8, F32)),
            _ => {
                if q == 0 {
                    return false;
                }
                fp_imm(imm8, F64)
            }
        },
    };
    let d = vr(r, rd);
    let logic = cmode & 1 != 0 && cmode < 12;
    let v = |old: u64| match (logic, op) {
        (true, 0) => old | imm,
        (true, _) => old & !imm,
        (false, 1) if cmode < 14 => !imm,
        _ => imm,
    };
    vw(r, rd, [v(d[0]), if q != 0 { v(d[1]) } else { 0 }]);
    true
}

/// (bytes of the access, load?) of LD1..LD4, ST1..ST4 and LDnR; 0 bytes: undefined
pub fn struct_size(insn: u32) -> (u32, bool) {
    let q = (insn >> 30) & 1;
    let load = (insn >> 22) & 1 != 0;
    let post = (insn >> 23) & 1 != 0;
    if !post && (insn >> 16) & 31 != 0 {
        return (0, load);
    }
    if insn & (1 << 24) == 0 {
        if insn & (1 << 21) != 0 {
            return (0, load);
        }
        let size = (insn >> 10) & 3;
        let (rpt, selem) = match (insn >> 12) & 15 {
            0 => (1, 4),
            2 => (4, 1),
            4 => (1, 3),
            6 => (3, 1),
            7 => (1, 1),
            8 => (1, 2),
            10 => (2, 1),
            _ => return (0, load),
        };
        if size == 3 && q == 0 && selem != 1 {
            return (0, load);
        }
        (rpt * selem * (8 << q), load)
    } else {
        let rbit = (insn >> 21) & 1;
        let opcode = (insn >> 13) & 7;
        let s = (insn >> 12) & 1;
        let size = (insn >> 10) & 3;
        let selem = ((opcode & 1) << 1 | rbit) + 1;
        let scale = match opcode >> 1 {
            3 => {
                if !load || s != 0 {
                    return (0, load);
                }
                size
            }
            0 => 0,
            1 => {
                if size & 1 != 0 {
                    return (0, load);
                }
                1
            }
            _ => {
                if size & 2 != 0 {
                    return (0, load);
                }
                if size & 1 == 0 {
                    2
                } else {
                    if s != 0 {
                        return (0, load);
                    }
                    3
                }
            }
        };
        (selem << scale, load)
    }
}

/// (scale, index, selem, replicate) of a single structure
pub fn single_struct(insn: u32) -> (u32, u32, u32, bool) {
    let q = (insn >> 30) & 1;
    let rbit = (insn >> 21) & 1;
    let opcode = (insn >> 13) & 7;
    let s = (insn >> 12) & 1;
    let size = (insn >> 10) & 3;
    let selem = ((opcode & 1) << 1 | rbit) + 1;
    let qs_size = (q << 3) | (s << 2) | size;
    match opcode >> 1 {
        3 => (size, 0, selem, true),
        0 => (0, qs_size, selem, false),
        1 => (1, qs_size >> 1, selem, false),
        _ => {
            if size & 1 == 0 {
                (2, qs_size >> 2, selem, false)
            } else {
                (3, q, selem, false)
            }
        }
    }
}

unsafe fn mem_ln(h: u32, size: u32) -> u64 {
    match size {
        0 => *(h as *const u8) as u64,
        1 => (h as *const u16).read_unaligned() as u64,
        2 => (h as *const u32).read_unaligned() as u64,
        _ => (h as *const u64).read_unaligned(),
    }
}
unsafe fn set_mem_ln(h: u32, size: u32, v: u64) {
    match size {
        0 => *(h as *mut u8) = v as u8,
        1 => (h as *mut u16).write_unaligned(v as u16),
        2 => (h as *mut u32).write_unaligned(v as u32),
        _ => (h as *mut u64).write_unaligned(v),
    }
}

pub unsafe fn struct_load(r: *mut Regs, insn: u32, h: u32) {
    let q = (insn >> 30) & 1;
    let rt = insn & 31;
    let mut p = h;
    if insn & (1 << 24) == 0 {
        let size = (insn >> 10) & 3;
        let (rpt, selem) = match (insn >> 12) & 15 {
            0 => (1, 4),
            2 => (4, 1),
            4 => (1, 3),
            6 => (3, 1),
            7 => (1, 1),
            8 => (1, 2),
            _ => (2, 1),
        };
        let n = (8 << q) >> size;
        let mut regs: [V; 4] = [[0; 2]; 4];
        for rr in 0..rpt {
            for e in 0..n {
                for s in 0..selem {
                    set_ln(&mut regs[(rr + s) as usize], size, e, mem_ln(p, size));
                    p += 1 << size;
                }
            }
        }
        for k in 0..rpt * selem {
            vw(r, (rt + k) & 31, regs[k as usize]);
        }
    } else {
        let (scale, index, selem, replicate) = single_struct(insn);
        for s in 0..selem {
            let v = mem_ln(p, scale);
            p += 1 << scale;
            let t = (rt + s) & 31;
            if replicate {
                let mut rep = v;
                let mut b = 8 << scale;
                while b < 64 {
                    rep |= rep << b;
                    b *= 2;
                }
                vw(r, t, [rep, if q != 0 { rep } else { 0 }]);
            } else {
                let mut d = vr(r, t);
                set_ln(&mut d, scale, index, v);
                vw(r, t, d);
            }
        }
    }
}

pub unsafe fn struct_store(r: *mut Regs, insn: u32, h: u32) {
    let q = (insn >> 30) & 1;
    let rt = insn & 31;
    let mut p = h;
    if insn & (1 << 24) == 0 {
        let size = (insn >> 10) & 3;
        let (rpt, selem) = match (insn >> 12) & 15 {
            0 => (1, 4),
            2 => (4, 1),
            4 => (1, 3),
            6 => (3, 1),
            7 => (1, 1),
            8 => (1, 2),
            _ => (2, 1),
        };
        let n = (8 << q) >> size;
        for rr in 0..rpt {
            for e in 0..n {
                for s in 0..selem {
                    set_mem_ln(p, size, ln(&vr(r, (rt + rr + s) & 31), size, e));
                    p += 1 << size;
                }
            }
        }
    } else {
        let (scale, index, selem, _) = single_struct(insn);
        for s in 0..selem {
            set_mem_ln(p, scale, ln(&vr(r, (rt + s) & 31), scale, index));
            p += 1 << scale;
        }
    }
}

/// the scalar FP instructions: M 0 S 11110 ...
unsafe fn scalar_fp(r: *mut Regs, insn: u32) -> bool {
    let sf = insn >> 31;
    let ftype = (insn >> 22) & 3;
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let xp = r as *mut u64;
    if insn & (1 << 29) != 0 {
        return false;
    }
    if insn & (1 << 21) == 0 {
        // conversions with fraction bits
        let scale = (insn >> 10) & 63;
        if ftype == 2 || (sf == 0 && scale < 32) {
            return false;
        }
        let f = fp::fmt_of(ftype);
        let fbits = 64 - scale;
        let width = 32 << sf;
        let mut c = Ctx::new(r, f);
        match (insn >> 16) & 31 {
            2 | 3 => {
                let v = if rn == 31 { 0 } else { *xp.add(rn as usize) };
                let res = fp::from_int(v, (insn >> 16) & 1 == 0, width, fbits, f, &mut c);
                fp::set(r, rd, res);
            }
            0x18 | 0x19 => {
                let res = fp::to_int(fp::get(r, rn, f), f, &mut c, fp::RZ, (insn >> 16) & 1 == 0, width, fbits);
                if rd != 31 {
                    *xp.add(rd as usize) = res;
                }
            }
            _ => return false,
        }
        c.done(r);
        return true;
    }
    if (insn >> 10) & 63 == 0 {
        // conversions between FP and integers
        let rmode = (insn >> 19) & 3;
        let opcode = (insn >> 16) & 7;
        let width = 32 << sf;
        let gpr = if rn == 31 { 0 } else { *xp.add(rn as usize) };
        let wr = |v: u64| {
            if rd != 31 {
                *xp.add(rd as usize) = v;
            }
        };
        match (rmode, opcode) {
            (0, 6) | (0, 7) => {
                // FMOV between a general register and the low bits of an FP register
                let bits = match (sf, ftype) {
                    (0, 0) => 32,
                    (1, 1) => 64,
                    (_, 3) => 16,
                    _ => return false,
                };
                if opcode == 6 {
                    wr((*r).v[rn as usize][0] & mask(bits));
                } else {
                    fp::set(r, rd, gpr & mask(bits));
                }
                return true;
            }
            (1, 6) | (1, 7) => {
                if sf != 1 || ftype != 2 {
                    return false;
                }
                if opcode == 6 {
                    wr((*r).v[rn as usize][1]);
                } else {
                    (*r).v[rd as usize][1] = gpr;
                }
                return true;
            }
            (3, 6) => {
                // FJCVTZS
                if sf != 0 || ftype != 1 {
                    return false;
                }
                return false;
            }
            _ => {}
        }
        if ftype == 2 {
            return false;
        }
        let f = fp::fmt_of(ftype);
        match opcode {
            0 | 1 | 4 | 5 => {
                let mode = match (rmode, opcode >> 2) {
                    (0, 0) => fp::RN,
                    (0, _) => fp::RA,
                    (1, 0) => fp::RP,
                    (2, 0) => fp::RM,
                    (3, 0) => fp::RZ,
                    _ => return false,
                };
                let x = fp::get(r, rn, f);
                let signed = opcode & 1 == 0;
                // the usual case without the soft float
                if mode == fp::RZ && f != F16 {
                    let d = if f == F64 { f64::from_bits(x) } else { f32::from_bits(x as u32) as f64 };
                    let (lo, hi) = match (signed, sf) {
                        (true, 0) => (-2147483648.0, 2147483647.0),
                        (true, _) => (-9223372036854775808.0, 9223372036854774784.0),
                        (false, 0) => (0.0, 4294967295.0),
                        (false, _) => (0.0, 18446744073709549568.0),
                    };
                    if d >= lo && d <= hi {
                        let v = if signed { d as i64 as u64 } else { d as u64 };
                        wr(if sf == 0 { v as u32 as u64 } else { v });
                        return true;
                    }
                }
                let mut c = Ctx::new(r, f);
                let res = fp::to_int(x, f, &mut c, mode, signed, width, 0);
                c.done(r);
                wr(res);
            }
            2 | 3 => {
                if rmode != 0 {
                    return false;
                }
                let signed = opcode == 2;
                if !fp::special(r) && f != F16 {
                    let v = if f == F64 {
                        match (signed, sf) {
                            (true, 0) => (gpr as i32 as f64).to_bits(),
                            (true, _) => (gpr as i64 as f64).to_bits(),
                            (false, 0) => (gpr as u32 as f64).to_bits(),
                            (false, _) => (gpr as f64).to_bits(),
                        }
                    } else {
                        (match (signed, sf) {
                            (true, 0) => gpr as i32 as f32,
                            (true, _) => gpr as i64 as f32,
                            (false, 0) => gpr as u32 as f32,
                            (false, _) => gpr as f32,
                        })
                        .to_bits() as u64
                    };
                    fp::set(r, rd, v);
                    return true;
                }
                let mut c = Ctx::new(r, f);
                let res = fp::from_int(gpr, signed, width, 0, f, &mut c);
                c.done(r);
                fp::set(r, rd, res);
            }
            _ => return false,
        }
        return true;
    }
    if sf != 0 || ftype == 2 {
        return false;
    }
    let f = fp::fmt_of(ftype);
    if (insn >> 10) & 31 == 0x10 {
        // one source
        let opcode = (insn >> 15) & 63;
        let x = fp::get(r, rn, f);
        let mut c = Ctx::new(r, f);
        let v = match opcode {
            0 => x,
            1 => x & !f.sign(),
            2 => x ^ f.sign(),
            3 => {
                let v = fp::fsqrt(r, x, f);
                fp::set(r, rd, v);
                return true;
            }
            4 | 5 | 7 => {
                let to = fp::fmt_of(opcode & 3);
                if to == f {
                    return false;
                }
                let mut c2 = Ctx::conv(r);
                let v = fp::convert(x, f, to, &mut c2);
                c2.done(r);
                fp::set(r, rd, v);
                return true;
            }
            8 => fp::round_int(x, f, &mut c, fp::RN, false),
            9 => fp::round_int(x, f, &mut c, fp::RP, false),
            10 => fp::round_int(x, f, &mut c, fp::RM, false),
            11 => fp::round_int(x, f, &mut c, fp::RZ, false),
            12 => fp::round_int(x, f, &mut c, fp::RA, false),
            14 => {
                let m = c.mode;
                fp::round_int(x, f, &mut c, m, true)
            }
            15 => {
                let m = c.mode;
                fp::round_int(x, f, &mut c, m, false)
            }
            _ => return false,
        };
        c.done(r);
        fp::set(r, rd, v);
        return true;
    }
    if (insn >> 10) & 7 == 4 {
        // FMOV of an immediate
        if (insn >> 5) & 31 != 0 {
            return false;
        }
        fp::set(r, rd, fp_imm((insn >> 13) & 0xff, f));
        return true;
    }
    if (insn >> 10) & 3 == 2 {
        let op = match (insn >> 12) & 15 {
            0 => fp::OP_MUL,
            1 => fp::OP_DIV,
            2 => fp::OP_ADD,
            3 => fp::OP_SUB,
            4 => fp::OP_MAX,
            5 => fp::OP_MIN,
            6 => fp::OP_MAXNM,
            7 => fp::OP_MINNM,
            8 => fp::OP_NMUL,
            _ => return false,
        };
        let v = fp::arith(r, op, fp::get(r, rn, f), fp::get(r, rm, f), f);
        fp::set(r, rd, v);
        return true;
    }
    false
}

/// FMADD, FMSUB, FNMADD, FNMSUB
unsafe fn fmadd(r: *mut Regs, insn: u32) -> bool {
    let ftype = (insn >> 22) & 3;
    if ftype == 2 {
        return false;
    }
    let f = fp::fmt_of(ftype);
    let (rd, rn, rm, ra) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31, (insn >> 10) & 31);
    let (o1, o0) = ((insn >> 21) & 1, (insn >> 15) & 1);
    let neg = |x: u64| x ^ f.sign();
    let (mut a, mut n, m) = (fp::get(r, ra, f), fp::get(r, rn, f), fp::get(r, rm, f));
    // FMADD a + n*m, FMSUB a - n*m, FNMADD -a - n*m, FNMSUB -a + n*m
    if o0 != o1 {
        n = neg(n);
    }
    if o1 != 0 {
        a = neg(a);
    }
    let v = fp::fmadd(r, a, n, m, f);
    fp::set(r, rd, v);
    true
}
