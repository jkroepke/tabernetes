// SPDX-License-Identifier: MIT
//! Floating point with the semantics of Arm: a small soft float for half,
//! single and double precision (all rounding modes, NaN rules, default NaN,
//! flush to zero, the cumulative flags of FPSR), and fast paths that use the
//! arithmetic of wasm when FPCR asks for round to nearest and the result is
//! finite. The fast paths do not set the inexact and underflow flags.

use crate::Regs;
use core::arch::wasm32::*;

pub const IOC: u32 = 1;
pub const DZC: u32 = 2;
pub const OFC: u32 = 4;
pub const UFC: u32 = 8;
pub const IXC: u32 = 16;
pub const IDC: u32 = 128;
pub const QC: u32 = 1 << 27;

pub const FPCR_FZ16: u32 = 1 << 19;
pub const FPCR_RMODE: u32 = 3 << 22;
pub const FPCR_FZ: u32 = 1 << 24;
pub const FPCR_DN: u32 = 1 << 25;

// rounding modes: the encoding of FPCR.RMode, and ties away for conversions
pub const RN: u32 = 0;
pub const RP: u32 = 1;
pub const RM: u32 = 2;
pub const RZ: u32 = 3;
pub const RA: u32 = 4;
/// round to odd, for FCVTXN
pub const RO: u32 = 5;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Fmt {
    pub mbits: u32,
    pub ebits: u32,
}
pub const F16: Fmt = Fmt { mbits: 10, ebits: 5 };
pub const F32: Fmt = Fmt { mbits: 23, ebits: 8 };
pub const F64: Fmt = Fmt { mbits: 52, ebits: 11 };

impl Fmt {
    #[inline(always)]
    pub const fn bias(self) -> i32 {
        (1 << (self.ebits - 1)) - 1
    }
    #[inline(always)]
    pub const fn emax(self) -> u64 {
        (1 << self.ebits) - 1
    }
    #[inline(always)]
    pub const fn sign(self) -> u64 {
        1 << (self.mbits + self.ebits)
    }
    #[inline(always)]
    pub const fn mask(self) -> u64 {
        (self.sign() << 1).wrapping_sub(1)
    }
    #[inline(always)]
    pub const fn inf(self) -> u64 {
        self.emax() << self.mbits
    }
    #[inline(always)]
    pub const fn quiet(self) -> u64 {
        1 << (self.mbits - 1)
    }
    #[inline(always)]
    pub const fn default_nan(self) -> u64 {
        self.inf() | self.quiet()
    }
    #[inline(always)]
    pub const fn max_finite(self) -> u64 {
        self.inf() - 1
    }
    #[inline(always)]
    pub fn is_nan(self, x: u64) -> bool {
        x & (self.sign() - 1) > self.inf()
    }
    #[inline(always)]
    pub fn is_snan(self, x: u64) -> bool {
        self.is_nan(x) && x & self.quiet() == 0
    }
    #[inline(always)]
    pub fn bits(self) -> u32 {
        self.mbits + self.ebits + 1
    }
    /// 1.0 * 2^e
    pub const fn pow2(self, e: i32) -> u64 {
        ((self.bias() + e) as u64) << self.mbits
    }
}

/// The state of one operation: mode and controls from FPCR, flags for FPSR.
pub struct Ctx {
    pub mode: u32,
    pub fz: bool,
    pub dn: bool,
    pub flags: u32,
}

impl Ctx {
    #[inline(always)]
    pub unsafe fn new(r: *const Regs, fmt: Fmt) -> Ctx {
        let fpcr = (*r).fpcr;
        Ctx {
            mode: (fpcr >> 22) & 3,
            fz: fpcr & (if fmt.mbits == 10 { FPCR_FZ16 } else { FPCR_FZ }) != 0,
            dn: fpcr & FPCR_DN != 0,
            flags: 0,
        }
    }
    /// for conversions between formats: FZ, never FZ16
    #[inline(always)]
    pub unsafe fn conv(r: *const Regs) -> Ctx {
        Ctx::new(r, F64)
    }
    #[inline(always)]
    pub unsafe fn done(&self, r: *mut Regs) {
        (*r).fpsr |= self.flags;
    }
}

pub unsafe fn fpcr_changed(_r: *mut Regs) {}

/// FPCR asks for something that the arithmetic of wasm does not do
#[inline(always)]
pub unsafe fn special(r: *const Regs) -> bool {
    special_fpcr((*r).fpcr)
}
#[inline(always)]
pub fn special_fpcr(fpcr: u32) -> bool {
    fpcr & (FPCR_RMODE | FPCR_FZ) != 0
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Zero,
    Finite,
    Inf,
    QNaN,
    SNaN,
}

/// A finite value is mant * 2^(exp - 63) with bit 63 of mant set.
#[derive(Clone, Copy)]
struct Unp {
    sign: bool,
    exp: i32,
    mant: u64,
    class: Class,
}

fn unpack(x: u64, f: Fmt, c: &mut Ctx) -> Unp {
    let sign = x & f.sign() != 0;
    let e = (x >> f.mbits) & f.emax();
    let frac = x & ((1 << f.mbits) - 1);
    if e == f.emax() {
        let class = if frac == 0 {
            Class::Inf
        } else if frac & f.quiet() != 0 {
            Class::QNaN
        } else {
            Class::SNaN
        };
        return Unp { sign, exp: 0, mant: frac, class };
    }
    if e == 0 {
        if frac == 0 {
            return Unp { sign, exp: 0, mant: 0, class: Class::Zero };
        }
        if c.fz {
            if f.mbits != 10 {
                c.flags |= IDC;
            }
            return Unp { sign, exp: 0, mant: 0, class: Class::Zero };
        }
        let lz = frac.leading_zeros();
        return Unp { sign, exp: 64 - f.bias() - f.mbits as i32 - lz as i32, mant: frac << lz, class: Class::Finite };
    }
    Unp { sign, exp: e as i32 - f.bias(), mant: ((1 << f.mbits) | frac) << (63 - f.mbits), class: Class::Finite }
}

#[inline(always)]
fn zero(f: Fmt, sign: bool) -> u64 {
    if sign {
        f.sign()
    } else {
        0
    }
}
#[inline(always)]
fn inf(f: Fmt, sign: bool) -> u64 {
    f.inf() | zero(f, sign)
}

/// Rounds mant * 2^(exp - 63) (bit 63 of mant set; sticky: more bits below).
fn round_pack(sign: bool, exp: i32, mant: u64, sticky: bool, f: Fmt, c: &mut Ctx) -> u64 {
    let p = f.mbits + 1;
    let mut e = exp + f.bias();
    let mut shift = 64 - p;
    let tiny = e < 1;
    if tiny {
        if c.fz {
            c.flags |= UFC;
            return zero(f, sign);
        }
        shift += (1 - e) as u32;
        e = 1;
    }
    let (mut frac, rem, half) = if shift >= 64 {
        // everything is below the half bit, or the top bit is the half bit
        if shift == 64 {
            (0, mant, 1u64 << 63)
        } else {
            (0, 1, 2)
        }
    } else {
        (mant >> shift, mant & ((1u64 << shift) - 1), 1u64 << (shift - 1))
    };
    let inexact = rem != 0 || sticky;
    let up = match c.mode {
        RN => rem > half || (rem == half && (sticky || frac & 1 != 0)),
        RA => rem >= half,
        RP => inexact && !sign,
        RM => inexact && sign,
        RO => {
            frac |= inexact as u64;
            false
        }
        _ => false,
    };
    if up {
        frac += 1;
        if frac == 1 << p {
            frac >>= 1;
            e += 1;
        }
    }
    if inexact {
        c.flags |= IXC;
        if tiny {
            c.flags |= UFC;
        }
    }
    if e as u64 >= f.emax() {
        c.flags |= OFC | IXC;
        let to_inf = match c.mode {
            RN | RA => true,
            RP => !sign,
            RM => sign,
            _ => false,
        };
        return if to_inf { inf(f, sign) } else { f.max_finite() | zero(f, sign) };
    }
    // the implicit bit of a normal number adds 1 to the exponent field
    (((e - 1) as u64) << f.mbits).wrapping_add(frac) | zero(f, sign)
}

#[inline(always)]
fn quieten(x: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if c.dn {
        f.default_nan()
    } else {
        x | f.quiet()
    }
}

#[inline(always)]
fn invalid(f: Fmt, c: &mut Ctx) -> u64 {
    c.flags |= IOC;
    f.default_nan()
}

/// FPUnpack comes before the NaNs: with FZ, a denormal operand beside a NaN is an input denormal as well
#[inline(always)]
fn flushed(x: u64, f: Fmt, c: &mut Ctx) {
    if c.fz && f.mbits != 10 && x & f.inf() == 0 && x & (f.inf() - 1) != 0 {
        c.flags |= IDC;
    }
}

/// FPProcessNaNs: the result if a or b is a NaN
fn nans2(a: u64, b: u64, f: Fmt, c: &mut Ctx) -> Option<u64> {
    if !f.is_nan(a) && !f.is_nan(b) {
        return None;
    }
    flushed(a, f, c);
    flushed(b, f, c);
    if f.is_snan(a) {
        c.flags |= IOC;
        Some(quieten(a, f, c))
    } else if f.is_snan(b) {
        c.flags |= IOC;
        Some(quieten(b, f, c))
    } else if f.is_nan(a) {
        Some(quieten(a, f, c))
    } else if f.is_nan(b) {
        Some(quieten(b, f, c))
    } else {
        None
    }
}

fn nans3(a: u64, b: u64, d: u64, f: Fmt, c: &mut Ctx) -> Option<u64> {
    for x in [a, b, d] {
        if f.is_snan(x) {
            c.flags |= IOC;
            return Some(quieten(x, f, c));
        }
    }
    for x in [a, b, d] {
        if f.is_nan(x) {
            return Some(quieten(x, f, c));
        }
    }
    None
}

#[inline(always)]
fn shr_jam(x: u64, n: u32) -> u64 {
    if n == 0 {
        x
    } else if n >= 64 {
        (x != 0) as u64
    } else {
        (x >> n) | ((x << (64 - n)) != 0) as u64
    }
}
#[inline(always)]
fn shr_jam128(x: u128, n: u32) -> u128 {
    if n == 0 {
        x
    } else if n >= 128 {
        (x != 0) as u128
    } else {
        (x >> n) | ((x << (128 - n)) != 0) as u128
    }
}

pub fn add(a: u64, b: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if let Some(n) = nans2(a, b, f, c) {
        return n;
    }
    let (ua, ub) = (unpack(a, f, c), unpack(b, f, c));
    match (ua.class, ub.class) {
        (Class::Inf, Class::Inf) => {
            return if ua.sign != ub.sign { invalid(f, c) } else { a };
        }
        (Class::Inf, _) => return a,
        (_, Class::Inf) => return b,
        (Class::Zero, Class::Zero) => {
            return zero(f, if ua.sign == ub.sign { ua.sign } else { c.mode == RM });
        }
        (Class::Zero, _) => return b,
        (_, Class::Zero) => return a,
        _ => {}
    }
    let (hi, lo) = if ua.exp > ub.exp || (ua.exp == ub.exp && ua.mant >= ub.mant) { (ua, ub) } else { (ub, ua) };
    let mh = hi.mant >> 1;
    let ml = shr_jam(lo.mant >> 1, (hi.exp - lo.exp) as u32);
    let s = if hi.sign == lo.sign { mh + ml } else { mh - ml };
    if s == 0 {
        return zero(f, c.mode == RM);
    }
    let lz = s.leading_zeros();
    round_pack(hi.sign, hi.exp + 1 - lz as i32, s << lz, false, f, c)
}

#[inline(always)]
pub fn sub(a: u64, b: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if f.is_nan(b) {
        add(a, b, f, c)
    } else {
        add(a, b ^ f.sign(), f, c)
    }
}

/// mulx: FMULX, where infinity times zero is 2
pub fn mul_(a: u64, b: u64, f: Fmt, c: &mut Ctx, mulx: bool) -> u64 {
    if let Some(n) = nans2(a, b, f, c) {
        return n;
    }
    let (ua, ub) = (unpack(a, f, c), unpack(b, f, c));
    let sign = ua.sign != ub.sign;
    match (ua.class, ub.class) {
        (Class::Inf, Class::Zero) | (Class::Zero, Class::Inf) => {
            return if mulx { f.pow2(1) | zero(f, sign) } else { invalid(f, c) };
        }
        (Class::Inf, _) | (_, Class::Inf) => return inf(f, sign),
        (Class::Zero, _) | (_, Class::Zero) => return zero(f, sign),
        _ => {}
    }
    let p = ua.mant as u128 * ub.mant as u128;
    let e = ua.exp + ub.exp;
    let (p, e) = if p >> 127 != 0 { (p, e + 1) } else { (p << 1, e) };
    round_pack(sign, e, (p >> 64) as u64, p as u64 != 0, f, c)
}
#[inline(always)]
pub fn mul(a: u64, b: u64, f: Fmt, c: &mut Ctx) -> u64 {
    mul_(a, b, f, c, false)
}

pub fn div(a: u64, b: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if let Some(n) = nans2(a, b, f, c) {
        return n;
    }
    let (ua, ub) = (unpack(a, f, c), unpack(b, f, c));
    let sign = ua.sign != ub.sign;
    match (ua.class, ub.class) {
        (Class::Inf, Class::Inf) | (Class::Zero, Class::Zero) => return invalid(f, c),
        (Class::Inf, _) => return inf(f, sign),
        (_, Class::Inf) => return zero(f, sign),
        (Class::Zero, _) => return zero(f, sign),
        (_, Class::Zero) => {
            c.flags |= DZC;
            return inf(f, sign);
        }
        _ => {}
    }
    let (num, e) = if ua.mant >= ub.mant { ((ua.mant as u128) << 63, ua.exp - ub.exp) } else { ((ua.mant as u128) << 64, ua.exp - ub.exp - 1) };
    let q = (num / ub.mant as u128) as u64;
    let rem = num % ub.mant as u128;
    round_pack(sign, e, q, rem != 0, f, c)
}

pub fn sqrt(a: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if f.is_nan(a) {
        if f.is_snan(a) {
            c.flags |= IOC;
        }
        return quieten(a, f, c);
    }
    let ua = unpack(a, f, c);
    match ua.class {
        Class::Zero => return zero(f, ua.sign),
        _ if ua.sign => return invalid(f, c),
        Class::Inf => return a,
        _ => {}
    }
    let (n, e) = if ua.exp & 1 == 0 { ((ua.mant as u128) << 63, ua.exp >> 1) } else { ((ua.mant as u128) << 64, (ua.exp - 1) >> 1) };
    let mut root: u64 = 0;
    let mut bit = 1u64 << 63;
    while bit != 0 {
        let t = root | bit;
        if (t as u128) * (t as u128) <= n {
            root = t;
        }
        bit >>= 1;
    }
    round_pack(false, e, root, (root as u128) * (root as u128) != n, f, c)
}

/// a + n * m, the product not rounded. `scale` is added to the exponent of
/// the result before it is rounded (FRSQRTS halves).
pub fn fma_(a: u64, n: u64, m: u64, f: Fmt, c: &mut Ctx, scale: i32) -> u64 {
    let (ua, un, um) = (unpack(a, f, c), unpack(n, f, c), unpack(m, f, c));
    let inf_zero = matches!((un.class, um.class), (Class::Inf, Class::Zero) | (Class::Zero, Class::Inf));
    if ua.class == Class::QNaN && inf_zero {
        return invalid(f, c);
    }
    if let Some(x) = nans3(a, n, m, f, c) {
        return x;
    }
    if inf_zero {
        return invalid(f, c);
    }
    let psign = un.sign != um.sign;
    let pinf = un.class == Class::Inf || um.class == Class::Inf;
    let pzero = un.class == Class::Zero || um.class == Class::Zero;
    if ua.class == Class::Inf {
        return if pinf && psign != ua.sign { invalid(f, c) } else { a };
    }
    if pinf {
        return inf(f, psign);
    }
    if pzero {
        if ua.class == Class::Zero {
            return zero(f, if ua.sign == psign { psign } else { c.mode == RM });
        }
        // the addend alone; it can still need rounding after the scaling
        return round_pack(ua.sign, ua.exp + scale, ua.mant, false, f, c);
    }
    let p = un.mant as u128 * um.mant as u128;
    let pe = un.exp + um.exp;
    let (p, pe) = if p >> 127 != 0 { (p, pe + 1) } else { (p << 1, pe) };
    if ua.class == Class::Zero {
        return round_pack(psign, pe + scale, (p >> 64) as u64, p as u64 != 0, f, c);
    }
    // both as x * 2^(e - 127), one bit of headroom for the carry
    let cm = (ua.mant as u128) << 64;
    let (hs, he, hm, ls, le, lm) =
        if pe > ua.exp || (pe == ua.exp && p >= cm) { (psign, pe, p, ua.sign, ua.exp, cm) } else { (ua.sign, ua.exp, cm, psign, pe, p) };
    let _ = ls;
    let mh = hm >> 1 | (hm & 1);
    let ml = shr_jam128(shr_jam128(lm, 1), (he - le) as u32);
    let s = if psign == ua.sign { mh + ml } else { mh - ml };
    if s == 0 {
        return zero(f, c.mode == RM);
    }
    let lz = s.leading_zeros();
    let s = s << lz;
    round_pack(hs, he + 1 - lz as i32 + scale, (s >> 64) as u64, s as u64 != 0, f, c)
}
#[inline(always)]
pub fn fma(a: u64, n: u64, m: u64, f: Fmt, c: &mut Ctx) -> u64 {
    fma_(a, n, m, f, c, 0)
}

/// FCVT between formats
/// Conversions never flush half precision (FPRoundCV and FPUnpackCV clear FZ16), so the
/// context must come from Ctx::conv.
pub fn convert(x: u64, from: Fmt, to: Fmt, c: &mut Ctx) -> u64 {
    let fz = c.fz;
    c.fz = fz && from.mbits != 10;
    let v = convert_(x, from, to, c, fz && to.mbits != 10);
    c.fz = fz;
    v
}

fn convert_(x: u64, from: Fmt, to: Fmt, c: &mut Ctx, fz_out: bool) -> u64 {
    let u = unpack(x, from, c);
    c.fz = fz_out;
    match u.class {
        Class::QNaN | Class::SNaN => {
            if u.class == Class::SNaN {
                c.flags |= IOC;
            }
            if c.dn {
                return to.default_nan();
            }
            let frac = (x << (64 - from.mbits)) >> (64 - to.mbits);
            to.inf() | to.quiet() | frac | zero(to, u.sign)
        }
        Class::Inf => inf(to, u.sign),
        Class::Zero => zero(to, u.sign),
        Class::Finite => round_pack(u.sign, u.exp, u.mant, false, to, c),
    }
}

/// Rounds a magnitude mant * 2^(exp - 63) to an integer: (integer, inexact).
/// None: 2^64 or more.
fn round_mag(u: &Unp, exp: i32, mode: u32) -> Option<(u64, bool)> {
    if exp > 63 {
        return None;
    }
    let shift = (63 - exp) as u32;
    let (int, rem, half) = if shift >= 64 {
        if shift == 64 {
            (0, u.mant, 1u64 << 63)
        } else {
            (0, 1, 2)
        }
    } else if shift == 0 {
        (u.mant, 0, 1)
    } else {
        (u.mant >> shift, u.mant & ((1u64 << shift) - 1), 1u64 << (shift - 1))
    };
    let up = match mode {
        RN => rem > half || (rem == half && int & 1 != 0),
        RA => rem >= half,
        RP => rem != 0 && !u.sign,
        RM => rem != 0 && u.sign,
        _ => false,
    };
    if up && int == u64::MAX {
        return None;
    }
    Some((int + up as u64, rem != 0))
}

/// FPToFixed: to an integer of `width` bits with `fbits` fraction bits, saturating
pub fn to_int(x: u64, f: Fmt, c: &mut Ctx, mode: u32, signed: bool, width: u32, fbits: u32) -> u64 {
    let u = unpack(x, f, c);
    let (max, min) = if signed { ((1u64 << (width - 1)) - 1, (1u64 << (width - 1)).wrapping_neg()) } else { (if width == 64 { !0 } else { (1u64 << width) - 1 }, 0) };
    let out = |v: u64| if width == 64 { v } else { v & ((1u64 << width) - 1) };
    match u.class {
        Class::QNaN | Class::SNaN => {
            c.flags |= IOC;
            return 0;
        }
        Class::Zero => return 0,
        Class::Inf => {
            c.flags |= IOC;
            return out(if u.sign { min } else { max });
        }
        _ => {}
    }
    match round_mag(&u, u.exp + fbits as i32, mode) {
        None => {
            c.flags |= IOC;
            out(if u.sign { min } else { max })
        }
        Some((int, inexact)) => {
            let over = if u.sign {
                if signed {
                    int > 1u64 << (width - 1)
                } else {
                    int != 0
                }
            } else {
                int > max
            };
            if over {
                c.flags |= IOC;
                return out(if u.sign { min } else { max });
            }
            if inexact {
                c.flags |= IXC;
            }
            out(if u.sign { int.wrapping_neg() } else { int })
        }
    }
}

/// FixedToFP
pub fn from_int(v: u64, signed: bool, width: u32, fbits: u32, f: Fmt, c: &mut Ctx) -> u64 {
    let v = if width == 64 {
        v
    } else if signed {
        (((v << (64 - width)) as i64) >> (64 - width)) as u64
    } else {
        v & ((1u64 << width) - 1)
    };
    let sign = signed && (v as i64) < 0;
    let mag = if sign { v.wrapping_neg() } else { v };
    if mag == 0 {
        return 0;
    }
    let lz = mag.leading_zeros();
    round_pack(sign, 63 - lz as i32 - fbits as i32, mag << lz, false, f, c)
}

/// FPRoundInt; exact: FRINTX, which sets the inexact flag
pub fn round_int(x: u64, f: Fmt, c: &mut Ctx, mode: u32, exact: bool) -> u64 {
    if f.is_nan(x) {
        if f.is_snan(x) {
            c.flags |= IOC;
        }
        return quieten(x, f, c);
    }
    let u = unpack(x, f, c);
    match u.class {
        Class::Zero => return zero(f, u.sign),
        Class::Inf => return x,
        _ => {}
    }
    if u.exp >= f.mbits as i32 {
        return x;
    }
    let (int, inexact) = round_mag(&u, u.exp, mode).unwrap_or((0, false));
    if inexact && exact {
        c.flags |= IXC;
    }
    if int == 0 {
        return zero(f, u.sign);
    }
    let lz = int.leading_zeros();
    let mut c2 = Ctx { mode: RN, fz: false, dn: false, flags: 0 };
    round_pack(u.sign, 63 - lz as i32, int << lz, false, f, &mut c2)
}

/// NZCV of a comparison; signal: every NaN is an invalid operation
pub fn compare(a: u64, b: u64, f: Fmt, c: &mut Ctx, signal: bool) -> u32 {
    if f.is_nan(a) || f.is_nan(b) {
        flushed(a, f, c);
        flushed(b, f, c);
        if signal || f.is_snan(a) || f.is_snan(b) {
            c.flags |= IOC;
        }
        return 0x3000_0000;
    }
    let (ua, ub) = (unpack(a, f, c), unpack(b, f, c));
    let key = |u: &Unp, x: u64| -> i64 {
        if u.class == Class::Zero {
            0
        } else {
            let m = (x & (f.sign() - 1)) as i64;
            if u.sign {
                -m
            } else {
                m
            }
        }
    };
    let (ka, kb) = (key(&ua, a), key(&ub, b));
    if ka == kb {
        0x6000_0000
    } else if ka < kb {
        0x8000_0000
    } else {
        0x2000_0000
    }
}

/// FPMax, FPMin, FPMaxNum, FPMinNum
pub fn minmax(a: u64, b: u64, f: Fmt, c: &mut Ctx, min: bool, num: bool) -> u64 {
    let (mut a, mut b) = (a, b);
    if num {
        let (qa, qb) = (f.is_nan(a) && !f.is_snan(a), f.is_nan(b) && !f.is_snan(b));
        if qa && !f.is_nan(b) {
            a = inf(f, !min);
        } else if qb && !f.is_nan(a) {
            b = inf(f, !min);
        }
    }
    if let Some(n) = nans2(a, b, f, c) {
        return n;
    }
    let (ua, ub) = (unpack(a, f, c), unpack(b, f, c));
    let lt = compare(a, b, f, c, false);
    let (ra, rb) = (if ua.class == Class::Zero { zero(f, ua.sign) } else { a }, if ub.class == Class::Zero { zero(f, ub.sign) } else { b });
    if lt == 0x6000_0000 {
        // equal: zeros of different signs
        return if min { ra | rb } else { ra & rb };
    }
    if (lt == 0x8000_0000) == min {
        ra
    } else {
        rb
    }
}

fn recip_estimate(a: u32) -> u32 {
    let a = a * 2 + 1;
    let b = (1u32 << 19) / a;
    (b + 1) / 2
}

fn rsqrt_estimate(a: u32) -> u32 {
    let a = if a < 256 { a * 2 + 1 } else { ((a >> 1) << 1) + 1 << 1 };
    let mut b = 512u32;
    while (a as u64) * ((b + 1) as u64) * ((b + 1) as u64) < (1u64 << 28) {
        b += 1;
    }
    (b + 1) / 2
}

pub fn urecpe(x: u32) -> u32 {
    if x >> 31 == 0 {
        !0
    } else {
        recip_estimate(x >> 23) << 23
    }
}
pub fn ursqrte(x: u32) -> u32 {
    if x >> 30 == 0 {
        !0
    } else {
        rsqrt_estimate(x >> 23) << 23
    }
}

/// FPRecipEstimate
pub fn recpe(x: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if f.is_nan(x) {
        if f.is_snan(x) {
            c.flags |= IOC;
        }
        return quieten(x, f, c);
    }
    let sign = x & f.sign() != 0;
    let mag = x & (f.sign() - 1);
    if mag == f.inf() {
        return zero(f, sign);
    }
    let mut exp = ((x >> f.mbits) & f.emax()) as i32;
    let mut frac = (x & ((1 << f.mbits) - 1)) << (52 - f.mbits);
    if mag == 0 || (exp == 0 && c.fz) {
        if mag != 0 && f.mbits != 10 {
            c.flags |= IDC;
        }
        c.flags |= DZC;
        return inf(f, sign);
    }
    // smaller than a quarter of the smallest normal: the result overflows
    if exp == 0 && frac >> 50 == 0 {
        c.flags |= OFC | IXC;
        let to_inf = match c.mode {
            RN => true,
            RP => !sign,
            RM => sign,
            _ => false,
        };
        return if to_inf { inf(f, sign) } else { f.max_finite() | zero(f, sign) };
    }
    if c.fz && exp >= f.emax() as i32 - 2 {
        c.flags |= UFC;
        return zero(f, sign);
    }
    if exp == 0 {
        if frac >> 51 == 0 {
            exp = -1;
            frac = (frac << 2) & ((1 << 52) - 1);
        } else {
            frac = (frac << 1) & ((1 << 52) - 1);
        }
    }
    let scaled = 256 | (frac >> 44) as u32;
    let mut rexp = f.emax() as i32 - 2 - exp;
    let est = recip_estimate(scaled) & 0xff;
    let mut rfrac = (est as u64) << 44;
    if rexp == 0 {
        rfrac = (1 << 51) | (rfrac >> 1);
    } else if rexp == -1 {
        rfrac = (1 << 50) | (rfrac >> 2);
        rexp = 0;
    }
    zero(f, sign) | (rexp as u64) << f.mbits | rfrac >> (52 - f.mbits)
}

/// FPRSqrtEstimate
pub fn rsqrte(x: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if f.is_nan(x) {
        if f.is_snan(x) {
            c.flags |= IOC;
        }
        return quieten(x, f, c);
    }
    let sign = x & f.sign() != 0;
    let mag = x & (f.sign() - 1);
    let mut exp = ((x >> f.mbits) & f.emax()) as i32;
    let mut frac = (x & ((1 << f.mbits) - 1)) << (52 - f.mbits);
    if mag == 0 || (exp == 0 && c.fz) {
        if mag != 0 && f.mbits != 10 {
            c.flags |= IDC;
        }
        c.flags |= DZC;
        return inf(f, sign);
    }
    if sign {
        return invalid(f, c);
    }
    if mag == f.inf() {
        return 0;
    }
    if exp == 0 {
        while frac >> 51 == 0 {
            frac <<= 1;
            exp -= 1;
        }
        frac = (frac << 1) & ((1 << 52) - 1);
    }
    let scaled = if exp & 1 == 0 { 256 | (frac >> 44) as u32 } else { 128 | (frac >> 45) as u32 };
    let rexp = (3 * f.bias() - 1 - exp) >> 1;
    let est = rsqrt_estimate(scaled) & 0xff;
    (rexp as u64) << f.mbits | ((est as u64) << 44) >> (52 - f.mbits)
}

/// FPRecpX
pub fn recpx(x: u64, f: Fmt, c: &mut Ctx) -> u64 {
    if f.is_nan(x) {
        if f.is_snan(x) {
            c.flags |= IOC;
        }
        return quieten(x, f, c);
    }
    let e = (x >> f.mbits) & f.emax();
    let sign = x & f.sign();
    if e == 0 {
        if c.fz && x & (f.sign() - 1) != 0 && f.mbits != 10 {
            c.flags |= IDC;
        }
        sign | (f.emax() - 1) << f.mbits
    } else {
        sign | (!e & f.emax()) << f.mbits
    }
}

/// 2 - a * b
pub fn recps(a: u64, b: u64, f: Fmt, c: &mut Ctx) -> u64 {
    let a = a ^ f.sign();
    let (ua, ub) = (unpack(a, f, c), unpack(b, f, c));
    if matches!((ua.class, ub.class), (Class::Inf, Class::Zero) | (Class::Zero, Class::Inf)) {
        return f.pow2(1);
    }
    fma(f.pow2(1), a, b, f, c)
}

/// (3 - a * b) / 2
pub fn rsqrts(a: u64, b: u64, f: Fmt, c: &mut Ctx) -> u64 {
    let a = a ^ f.sign();
    let (ua, ub) = (unpack(a, f, c), unpack(b, f, c));
    if matches!((ua.class, ub.class), (Class::Inf, Class::Zero) | (Class::Zero, Class::Inf)) {
        return f.pow2(0) | f.quiet();
    }
    let three = f.pow2(1) | f.quiet();
    let (un, um) = (ua, ub);
    // an infinite result is not halved, a NaN neither
    if f.is_nan(a) || f.is_nan(b) || un.class == Class::Inf || um.class == Class::Inf {
        return fma(three, a, b, f, c);
    }
    fma_(three, a, b, f, c, -1)
}

// ---- fast paths -----------------------------------------------------------

#[inline(always)]
pub fn sqrt64(x: f64) -> f64 {
    f64x2_extract_lane::<0>(f64x2_sqrt(f64x2_splat(x)))
}
#[inline(always)]
pub fn sqrt32(x: f32) -> f32 {
    f32x4_extract_lane::<0>(f32x4_sqrt(f32x4_splat(x)))
}

#[inline(always)]
fn finite64(x: f64) -> bool {
    x.to_bits() & 0x7ff0_0000_0000_0000 != 0x7ff0_0000_0000_0000
}
#[inline(always)]
fn finite32(x: f32) -> bool {
    x.to_bits() & 0x7f80_0000 != 0x7f80_0000
}

/// Does the arithmetic of wasm do for these operands? With flush to zero it does for zeroes and normal
/// numbers, and then `exact` has to say yes to the result.
#[inline(always)]
unsafe fn plain(r: *const Regs, of: [u64; 3], f: Fmt) -> bool {
    let min = 1 << f.mbits;
    !special(r) || (*r).fpcr & FPCR_RMODE == 0 && of.iter().all(|x| x & !f.sign() == 0 || x & !f.sign() >= min)
}
/// Is the result the same with flush to zero? Not if it may have been too small before it was rounded.
#[inline(always)]
unsafe fn exact(r: *const Regs, v: u64, f: Fmt) -> bool {
    !special(r) || v & !f.sign() == 0 || v & !f.sign() > 1 << f.mbits
}

/// Arithmetic on the bits of a value of format f (0 half, 1 single, 2 double)
pub const OP_ADD: u32 = 0;
pub const OP_SUB: u32 = 1;
pub const OP_MUL: u32 = 2;
pub const OP_DIV: u32 = 3;
pub const OP_MAX: u32 = 4;
pub const OP_MIN: u32 = 5;
pub const OP_MAXNM: u32 = 6;
pub const OP_MINNM: u32 = 7;
pub const OP_MULX: u32 = 8;
pub const OP_NMUL: u32 = 9;
pub const OP_ABD: u32 = 10;
pub const OP_RECPS: u32 = 11;
pub const OP_RSQRTS: u32 = 12;

#[inline(never)]
pub unsafe fn arith_soft(r: *mut Regs, op: u32, a: u64, b: u64, f: Fmt) -> u64 {
    let mut c = Ctx::new(r, f);
    let v = match op {
        OP_ADD => add(a, b, f, &mut c),
        OP_SUB => sub(a, b, f, &mut c),
        OP_MUL => mul(a, b, f, &mut c),
        OP_DIV => div(a, b, f, &mut c),
        OP_MAX => minmax(a, b, f, &mut c, false, false),
        OP_MIN => minmax(a, b, f, &mut c, true, false),
        OP_MAXNM => minmax(a, b, f, &mut c, false, true),
        OP_MINNM => minmax(a, b, f, &mut c, true, true),
        OP_MULX => mul_(a, b, f, &mut c, true),
        OP_NMUL => mul(a, b, f, &mut c) ^ f.sign(),
        OP_ABD => sub(a, b, f, &mut c) & !f.sign(),
        OP_RECPS => recps(a, b, f, &mut c),
        _ => rsqrts(a, b, f, &mut c),
    };
    c.done(r);
    v
}

/// One operation on two values of a format, with the fast paths.
#[inline(always)]
pub unsafe fn arith(r: *mut Regs, op: u32, a: u64, b: u64, f: Fmt) -> u64 {
    if plain(r, [a, b, 0], f) {
        if f.mbits == 52 {
            let (x, y) = (f64::from_bits(a), f64::from_bits(b));
            let v = match op {
                OP_ADD => x + y,
                OP_SUB => x - y,
                OP_MUL => x * y,
                OP_DIV => x / y,
                OP_NMUL => -(x * y),
                OP_ABD => f64::from_bits((x - y).to_bits() & !(1 << 63)),
                _ => f64::NAN,
            };
            if finite64(v) && exact(r, v.to_bits(), f) {
                return v.to_bits();
            }
        } else if f.mbits == 23 {
            let (x, y) = (f32::from_bits(a as u32), f32::from_bits(b as u32));
            let v = match op {
                OP_ADD => x + y,
                OP_SUB => x - y,
                OP_MUL => x * y,
                OP_DIV => x / y,
                OP_NMUL => -(x * y),
                OP_ABD => f32::from_bits((x - y).to_bits() & !(1 << 31)),
                _ => f32::NAN,
            };
            if finite32(v) && exact(r, v.to_bits() as u64, f) {
                return v.to_bits() as u64;
            }
        }
    }
    arith_soft(r, op, a, b, f)
}

#[inline(never)]
pub unsafe fn sqrt_soft(r: *mut Regs, a: u64, f: Fmt) -> u64 {
    let mut c = Ctx::new(r, f);
    let v = sqrt(a, f, &mut c);
    c.done(r);
    v
}
#[inline(always)]
pub unsafe fn fsqrt(r: *mut Regs, a: u64, f: Fmt) -> u64 {
    if plain(r, [a, 0, 0], f) {
        if f.mbits == 52 {
            let v = sqrt64(f64::from_bits(a));
            if finite64(v) {
                return v.to_bits();
            }
        } else if f.mbits == 23 {
            let v = sqrt32(f32::from_bits(a as u32));
            if finite32(v) {
                return v.to_bits() as u64;
            }
        }
    }
    sqrt_soft(r, a, f)
}

#[inline(never)]
pub unsafe fn fma_soft(r: *mut Regs, a: u64, n: u64, m: u64, f: Fmt) -> u64 {
    let mut c = Ctx::new(r, f);
    let v = fma(a, n, m, f, &mut c);
    c.done(r);
    v
}

/// a + n * m of single precision: the product is exact in double precision,
/// the sum is rounded to odd there and then once to single precision.
#[inline(always)]
pub unsafe fn fmadd(r: *mut Regs, a: u64, n: u64, m: u64, f: Fmt) -> u64 {
    if f.mbits == 23 && plain(r, [a, n, m], f) {
        let p = f32::from_bits(n as u32) as f64 * f32::from_bits(m as u32) as f64;
        let c = f32::from_bits(a as u32) as f64;
        let s = p + c;
        if finite64(s) {
            // TwoSum: the error of the sum
            let bb = s - p;
            let err = (p - (s - bb)) + (c - bb);
            let mut bits = s.to_bits();
            if err != 0.0 && bits & 1 == 0 {
                if (err < 0.0) == (s < 0.0) {
                    bits += 1;
                } else {
                    bits -= 1;
                }
            }
            let v = f64::from_bits(bits) as f32;
            if finite32(v) && s != 0.0 && exact(r, v.to_bits() as u64, f) {
                return v.to_bits() as u64;
            }
        }
    }
    if f.mbits == 52 && plain(r, [a, n, m], f) {
        // exponents in a range where neither the product, the sum nor their error
        // terms overflow or get subnormal; a zero addend is fine
        let e = |x: u64| ((x >> 52) & 0x7ff) as i32;
        let (en, em, ea) = (e(n), e(m), e(a));
        let ep = en + em - 1023;
        if en > 100 && em > 100 && en < 1900 && em < 1900 && ep > 120 && ep < 1900 && ((ea > 120 && ea < 1900) || a << 1 == 0) {
            let (x, y, c) = (f64::from_bits(n), f64::from_bits(m), f64::from_bits(a));
            // TwoProduct with the split of Veltkamp: x * y = uh + ul
            const SPLIT: f64 = 134217729.0;
            let uh = x * y;
            let t = SPLIT * x;
            let xh = t - (t - x);
            let xl = x - xh;
            let t = SPLIT * y;
            let yh = t - (t - y);
            let yl = y - yh;
            let ul = ((xh * yh - uh) + xh * yl + xl * yh) + xl * yl;
            let two_sum = |p: f64, q: f64| {
                let s = p + q;
                let bb = s - p;
                (s, (p - (s - bb)) + (q - bb))
            };
            // Boldo and Melquiond: the sum of the low parts rounded to odd, then one
            // addition that rounds to nearest
            let (th, tl) = two_sum(c, ul);
            let (vh, vl) = two_sum(uh, th);
            let (z, err) = two_sum(tl, vl);
            let mut bits = z.to_bits();
            if err != 0.0 && bits & 1 == 0 {
                if (err < 0.0) == (z < 0.0) {
                    bits += 1;
                } else {
                    bits -= 1;
                }
            }
            let v = vh + f64::from_bits(bits);
            if v != 0.0 && exact(r, v.to_bits(), f) {
                return v.to_bits();
            }
        }
    }
    fma_soft(r, a, n, m, f)
}

#[inline(always)]
pub fn fmt_of(ftype: u32) -> Fmt {
    match ftype {
        0 => F32,
        1 => F64,
        _ => F16,
    }
}

/// ftype of a scalar instruction: single, double or half
#[inline(always)]
pub fn ftype_ok(insn: u32) -> bool {
    (insn >> 22) & 3 != 2
}

#[inline(always)]
pub unsafe fn get(r: *const Regs, n: u32, f: Fmt) -> u64 {
    (*r).v[n as usize][0] & f.mask()
}
#[inline(always)]
pub unsafe fn set(r: *mut Regs, n: u32, v: u64) {
    (*r).v[n as usize] = [v, 0];
}

/// FCMP, FCMPE, FCCMP, FCCMPE: the flags
pub unsafe fn fcmp(r: *mut Regs, insn: u32) -> Option<u32> {
    if !ftype_ok(insn) {
        return None;
    }
    let f = fmt_of((insn >> 22) & 3);
    let a = get(r, (insn >> 5) & 31, f);
    // FCMP with zero has bit 3 set; FCCMP always has a register
    let with_zero = insn & 0xc08 == 0x008;
    let b = if with_zero { 0 } else { get(r, (insn >> 16) & 31, f) };
    let mut c = Ctx::new(r, f);
    let flags = compare(a, b, f, &mut c, insn & 0x10 != 0);
    c.done(r);
    Some(flags)
}

/// FCSEL: Rd = the chosen register
pub unsafe fn fmov_reg(r: *mut Regs, insn: u32, src: u32) {
    let f = fmt_of((insn >> 22) & 3);
    let v = get(r, src, f);
    set(r, insn & 31, v);
}

/// FJCVTZS: a double to an int32 modulo 2^32, toward zero: (result, NZCV)
pub unsafe fn fjcvtzs(r: *mut Regs, x: u64) -> (u32, u32) {
    let sign = x >> 63 != 0;
    let exp = ((x >> 52) & 0x7ff) as i32;
    let frac = x & ((1 << 52) - 1);
    let fpcr = (*r).fpcr;
    let mut flags = 0;
    let mut z = true;
    let mut res = 0u32;
    if exp == 0x7ff {
        flags = IOC;
        z = false;
    } else if exp == 0 {
        if frac != 0 {
            flags = if fpcr & FPCR_FZ != 0 { IDC } else { IXC };
            z = false;
        } else if sign {
            z = false;
        }
    } else {
        let mant = frac | 1 << 52;
        let e = exp - 1075;
        if e >= 0 {
            // 2^52 or more
            flags = IOC;
            z = false;
            let v = if e < 32 { (mant << e) as u32 } else { 0 };
            res = if sign { v.wrapping_neg() } else { v };
        } else {
            let shift = (-e) as u32;
            let (int, inexact) = if shift > 53 { (0, true) } else { (mant >> shift, mant & ((1 << shift) - 1) != 0) };
            res = if sign { (int as u32).wrapping_neg() } else { int as u32 };
            if int > (1 << 31) - 1 + sign as u64 {
                flags = IOC;
                z = false;
            } else if inexact {
                flags = IXC;
                z = false;
            } else if sign && int == 0 {
                z = false;
            }
        }
    }
    (*r).fpsr |= flags;
    (res, (z as u32) << 30)
}
