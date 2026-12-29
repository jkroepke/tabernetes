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

/// What a V register is whose value is not in its local: a state of AES as k + i * z (`crypto::T_ENC_KEEP`), of the
/// inverse, or a sum of products, `Jit::sums`
pub(super) const L_ENC: u8 = 1;
pub(super) const L_DEC: u8 = 2;
pub(super) const L_SUM: u8 = 3;
/// v128: the states, keys in that form (for AESE, for AESD), the tables, registers with the bits of each half in the other order
const STATE: u32 = VT_END + 16;
const KEY: u32 = STATE + 32;
const TAB: u32 = KEY + 64;
const REV: u32 = TAB + crypto::N_TABLES as u32;
/// v128: the products that wait for their sum. Four for each: its factors, and both with the bits in the other order
const PROD: u32 = REV + 32;
const NPROD: u32 = 16;
/// i64: a sum of the nine numbers of each product, the four parts of two factors, sums of parts, a factor
const ACC: u32 = PROD + 4 * NPROD;
const PART: u32 = ACC + 9;
const PSUM: u32 = PART + 8;
const FACTOR: u32 = PSUM + 4;
/// every fourth bit
const FOURTH: u32 = FACTOR + 1;
/// What `make` computes with, and nothing else: it runs where an instruction reads a register, and the
/// instruction may have its other operands in the locals above by then. Two i64, three v128
const MW: u32 = FOURTH + 1;
const MA: u32 = MW + 2;
const MB: u32 = MA + 1;
const MC: u32 = MA + 2;
pub(super) const LOCALS: u32 = MA + 3;
/// the type of these locals
pub(super) const fn local_type(l: u32) -> u8 {
    if l < ACC || l >= MA { 0x7b } else { 0x7e }
}

/// Is it AESE, AESD, AESMC, AESIMC or a PMULL of 64 bits?
pub(super) fn is_long(insn: u32) -> bool {
    insn & 0xffff_cc00 == 0x4e28_4800 || insn & 0xbfe0_fc00 == 0x0ee0_e000
}

fn is_eor(insn: u32) -> bool {
    insn & 0xffe0_fc00 == 0x6e20_1c00
}

/// The sums of products that a bail left to `settle`: the factors, how many registers, the half of the factors that each
/// product takes, and for each register its number and its products
#[repr(C)]
struct Due {
    factors: [[[u64; 2]; 2]; NPROD as usize],
    n: u32,
    lanes: u32,
    regs: [u32; 32],
}
static mut DUE: Due = unsafe { core::mem::zeroed() };

/// After a bail: the registers whose value the module had no code for
#[inline(always)]
pub(super) unsafe fn settle(r: *mut crate::Regs) {
    if DUE.n != 0 {
        sums_due(r);
    }
}
#[cold]
#[inline(never)]
unsafe fn sums_due(r: *mut crate::Regs) {
    let due = &mut *(&raw mut DUE);
    for w in &due.regs[..due.n as usize] {
        let mut v = [0; 2];
        for p in (0..NPROD).filter(|p| w >> p & 1 != 0) {
            let ([x, y], lane) = (due.factors[p as usize], (due.lanes >> p & 1) as usize);
            let z = crypto::pmull64(x[lane], y[lane]);
            v = [v[0] ^ z[0], v[1] ^ z[1]];
        }
        (*r).v[(w >> 16) as usize] = v;
    }
    due.n = 0;
}

impl Jit {
    /// a constant of `crypto::tables`: loaded once in a block
    #[inline(never)]
    unsafe fn table(&mut self, n: usize) {
        if self.tabs >> n & 1 != 0 {
            return self.get(TAB + n as u32);
        }
        self.own(TABLES_AT);
        self.simd(0);
        self.u(4);
        self.u(off(TABLES_AT) + 16 * n as u32);
        if self.extra == 0 {
            self.tee(TAB + n as u32);
            self.tabs |= 1 << n;
        }
    }
    /// the bytes of table n that the vector in `l` selects: 0 for a byte with bit 7
    #[inline(never)]
    unsafe fn look(&mut self, n: usize, l: u32) {
        self.table(n);
        self.get(l);
        self.swizzle();
    }
    unsafe fn swizzle(&mut self) {
        self.simd(if RELAXED { 0x100 } else { 14 });
    }
    /// the bytes of `l` in the order of table n
    #[inline(never)]
    unsafe fn order(&mut self, l: u32, n: usize) {
        self.get(l);
        self.table(n);
        self.swizzle();
    }
    /// the bytes on the stack in the order of table n
    unsafe fn in_order(&mut self, n: usize) {
        self.table(n);
        self.swizzle();
    }
    /// the low and the high halves of the bytes on the stack to two locals
    #[inline(never)]
    unsafe fn nibbles(&mut self, lo: u32, hi: u32) {
        self.tee(lo);
        self.c32(4);
        if arm_host() {
            self.simd(109);
        } else {
            // x86 has no shift of bytes
            self.simd(141);
            self.table(crypto::T_LOW);
            self.simd(AND);
        }
        self.set(hi);
        self.get(lo);
        self.table(crypto::T_LOW);
        self.simd(AND);
        self.set(lo);
    }
    /// a byte as k + i * z: the tables at `t` for its halves
    unsafe fn split(&mut self, t: usize, high: usize) {
        self.nibbles(MA, MB);
        self.look(t, MA);
        self.look(high, MB);
        self.simd(XOR);
    }
    /// The bytes on the stack are the input of the S-box (or of the inverse one) as k + i * z. VA and VB
    /// are what the tables of the results take then.
    unsafe fn sbox(&mut self) {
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
                let kind = if dec { L_DEC } else { L_ENC };
                let first = if dec { crypto::T_DEC } else { crypto::T_ENC };
                if self.kept[rd as usize] == kind && rn != rd {
                    self.key(rn, dec);
                    self.get(STATE + rd);
                    self.simd(XOR);
                } else {
                    self.vget(rd);
                    self.vget(rn);
                    self.simd(XOR);
                    self.split(first, first + 1);
                }
                // does the next round follow?
                let keep = mix && self.may_keep() && self.next_use(rd, 2).is_some_and(|w| w & !(31 << 5) == insn & !(31 << 5));
                if dec {
                    self.in_order(crypto::T_UNSHIFT);
                    self.sbox();
                    let t = if keep { crypto::T_DEC_KEEP } else { crypto::T_DEC + 4 };
                    if mix {
                        // 14a ^ 11a of the next row ^ 13a ^ 9a
                        self.result(t + 6);
                        for i in (0..3).rev() {
                            self.in_order(crypto::T_ROR1);
                            self.result(t + 2 * i);
                            self.simd(XOR);
                        }
                    } else {
                        self.result(crypto::T_DEC + 2);
                    }
                } else {
                    self.sbox();
                    if mix {
                        // 2a ^ 3a of the next row ^ a of the ones after it
                        let t = if keep { crypto::T_ENC_KEEP } else { crypto::T_ENC + 2 };
                        self.result(t);
                        self.set(VC);
                        self.result(t + 2);
                        self.in_order(crypto::T_SHIFT);
                        self.order(VC, crypto::T_SHIFT1);
                        self.simd(XOR);
                        self.tee(VD);
                        self.order(VC, crypto::T_SHIFT3);
                        self.simd(XOR);
                        self.order(VD, crypto::T_ROR1);
                        self.simd(XOR);
                    } else {
                        self.result(crypto::T_ENC + 2);
                        self.in_order(crypto::T_SHIFT);
                    }
                    if !keep {
                        self.table(crypto::T_63);
                        self.simd(XOR);
                    }
                }
                self.cur += mix as usize;
                if keep {
                    self.set(STATE + rd);
                    self.keep(rd, kind);
                } else {
                    self.vset(rd);
                }
            }
            6 | 7 => {
                self.vget(rn);
                self.set(VC);
                if op == 7 {
                    // the same after a ^= 4 * (a ^ a of the row after the next)
                    self.get(VC);
                    self.get(VC);
                    self.order2(VC);
                    self.simd(XOR);
                    self.xtime();
                    self.xtime();
                    self.simd(XOR);
                    self.set(VC);
                }
                self.order(VC, crypto::T_ROR1);
                self.set(VE);
                self.get(VC);
                self.get(VE);
                self.simd(XOR);
                self.tee(VC);
                self.xtime();
                self.get(VE);
                self.simd(XOR);
                self.order2(VC);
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

    /// the words of `l` rotated by two bytes: one instruction of Arm
    unsafe fn order2(&mut self, l: u32) {
        self.get(l);
        self.get(l);
        self.shuffle(&[2, 3, 0, 1, 6, 7, 4, 5, 10, 11, 8, 9, 14, 15, 12, 13]);
    }

    // --- values that are not in the local of their register ---
    // A round of AES and a product of GHASH give a value that only the next round, or the next sum, reads. In
    // the form that this one takes it costs about half. `kept` says what the register is, `make` makes the
    // value of it. Like the other registers it may be missing in memory (`later`): a bail makes
    // it on its way out.

    /// may the result of this instruction be such a value?
    unsafe fn may_keep(&self) -> bool {
        FINAL && FLOW.on && self.extra == 0 && !self.w.on
    }
    /// is this instruction the last one of the block?
    unsafe fn last_at(&self, i: usize) -> bool {
        i >= 1023 || self.leader[i + 1] != 0 || !bit(&(*self.src).ran, i + 1) || jump_target(self.word(i), i).is_some() || matches!(decode(self.word(i)), Op::Br | Op::Blr | Op::Ret)
    }
    /// The next instruction of the block, `from` behind this one or later, that reads V n. None: the value may
    /// be read elsewhere, or by nothing.
    unsafe fn next_use(&self, n: u32, from: usize) -> Option<u32> {
        let mut i = self.cur;
        while !self.last_at(i) {
            i += 1;
            if i >= self.cur + from {
                if FLOW.reads[i] >> 32 >> n & 1 != 0 {
                    return Some(self.word(i));
                }
                if FLOW.may[i] >> 32 >> n & 1 != 0 {
                    return None;
                }
            }
        }
        None
    }
    /// V n has a value of this kind now, as `vset`.
    unsafe fn keep(&mut self, n: u32, kind: u8) {
        self.moved(n);
        self.vwritten |= 1 << n;
        self.vloaded |= 1 << n;
        self.kept[n as usize] = kind;
        if !self.later(1 << 32 << n) {
            self.vstore(n);
        }
    }
    /// The value of V n into its local, if it is not there
    #[inline(never)]
    pub(super) unsafe fn make(&mut self, n: u32) {
        match self.kept[n as usize] {
            0 => return,
            k @ (L_ENC | L_DEC) => {
                let t = if k == L_ENC { crypto::T_ENC_BACK } else { crypto::T_DEC_BACK };
                self.get(STATE + n);
                self.split(t, t + 1);
            }
            _ => self.reduce(self.sums[n as usize]),
        }
        self.set(L_V + n);
        // behind an if, the way beside it has not done this
        if self.extra == 0 {
            self.kept[n as usize] = 0;
        }
    }
    /// all of these registers
    pub(super) unsafe fn make_all(&mut self, which: Set) {
        for n in 0..32 {
            if which >> 32 >> n & 1 != 0 {
                self.make(n);
            }
        }
    }
    /// The registers of the set whose value a bail has to make first
    pub(super) unsafe fn unsettled(&self, which: Set) -> Set {
        (0..32).filter(|&n| which >> 32 >> n & 1 != 0 && self.kept[n as usize] != 0).fold(0, |s, n| s | 1 << 32 << n)
    }
    /// the key in V n in the form of a state
    unsafe fn key(&mut self, n: u32, dec: bool) {
        self.usev(n);
        let l = KEY + 32 * dec as u32 + n;
        if self.keys[dec as usize] >> n & 1 != 0 {
            return self.get(l);
        }
        self.get(L_V + n);
        let t = if dec { crypto::T_DEC } else { crypto::T_ENC };
        self.split(if dec { t } else { crypto::T_ENC_KEY }, t + 1);
        if self.extra == 0 {
            self.tee(l);
            self.keys[dec as usize] |= 1 << n;
        }
    }

    /// PMULL and PMULL2 of 64 bits. The integer product of numbers that have only every fourth
    /// bit has the carries in the bits between them. That gives the low half, and the low half
    /// of the product with the bits in the other order is the high one.
    unsafe fn pmull(&mut self, insn: u32) {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let lane = (insn >> 30 & 1) as u8;
        if lane == 0 && FINAL {
            for (x, c) in [(rn, rm), (rm, rn)] {
                if let Some(c) = self.constant(c, self.cur).filter(|c| c.count_ones() <= 4 && *c != 0) {
                    self.usev(rm);
                    self.usev(rn);
                    self.few_bits(x, c);
                    return self.vset(rd);
                }
            }
        }
        let sum = self.may_keep().then(|| self.free()).flatten().filter(|_| self.next_use(rd, 1).is_some_and(is_eor));
        let p = sum.unwrap_or(NPROD - 1);
        for (i, n) in [rn, rm].into_iter().enumerate() {
            self.usev(n);
            self.get(L_V + n);
            self.set(PROD + 4 * p + i as u32);
            self.reversed(n);
            self.set(PROD + 4 * p + 2 + i as u32);
        }
        self.lanes_of = self.lanes_of & !(1 << p) | (lane as u16) << p;
        if sum.is_some() {
            self.sums[rd as usize] = 1 << p;
            self.keep(rd, L_SUM);
        } else {
            self.reduce(1 << p);
            self.vset(rd);
        }
    }
    /// EOR of two sums of products. False: they are something else, or are read again. Then both are made, so that no
    /// product is computed twice.
    unsafe fn add_sums(&mut self, insn: u32) -> bool {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        if [rn, rm].iter().any(|&n| self.kept[n as usize] != L_SUM || n != rd && !self.dead(n)) || !self.may_keep() {
            return false;
        }
        let sum = self.sums[rn as usize] ^ self.sums[rm as usize];
        if self.next_use(rd, 1).is_some_and(is_eor) {
            self.sums[rd as usize] = sum;
            self.keep(rd, L_SUM);
        } else {
            self.reduce(sum);
            self.vset(rd);
        }
        true
    }
    /// Does the block write V n behind this instruction before it reads it?
    unsafe fn dead(&self, n: u32) -> bool {
        let mut i = self.cur;
        while !self.last_at(i) {
            i += 1;
            if FLOW.reads[i] >> 32 >> n & 1 != 0 {
                return false;
            }
            if FLOW.writes[i] >> 32 >> n & 1 != 0 {
                return true;
            }
        }
        false
    }
    /// the products that registers wait for
    fn waiting(&self, which: Set) -> u16 {
        (0..32).filter(|&n| which >> 32 >> n & 1 != 0 && self.kept[n] == L_SUM).fold(0, |s, n| s | self.sums[n])
    }
    /// a place for a product; the last one is for those that are computed at once
    fn free(&self) -> Option<u32> {
        let used = self.waiting(!0);
        (0..NPROD - 1).find(|p| used >> p & 1 == 0)
    }
    /// The values of these registers, for a bail: here or by `settle`
    pub(super) unsafe fn make_later(&mut self, which: Set) {
        if self.waiting(which) != 0 {
            self.leave_sums(which);
        }
        let sums = (0..32).filter(|&n| self.kept[n] == L_SUM).fold(0, |s, n| s | 1 << 32 << n);
        self.make_all(which & !sums);
    }
    /// A bail leaves the products to `settle`, with the registers that wait for them: their code would be the
    /// larger part of a loop of GHASH.
    unsafe fn leave_sums(&mut self, which: Set) {
        let products = self.waiting(which);
        let at = &raw const DUE as u32;
        for p in (0..NPROD).filter(|p| products >> p & 1 != 0) {
            for i in 0..2 {
                self.own(at);
                self.get(PROD + 4 * p + i);
                self.simd(11);
                self.u(3);
                self.u(off(at) + 32 * p + 16 * i);
            }
        }
        let mut words = [0; 34];
        words[1] = self.lanes_of as u32;
        for n in (0..32).filter(|&n| which >> 32 >> n & 1 != 0 && self.kept[n] == L_SUM) {
            words[2 + words[0] as usize] = (n as u32) << 16 | self.sums[n] as u32;
            words[0] += 1;
        }
        for k in 0..2 + words[0] {
            self.own(at);
            self.c32(words[k as usize]);
            self.mem(0x36, 2, off(at) + 32 * NPROD + 4 * k);
        }
    }
    /// Every fourth bit of the number on the stack. The mask comes from memory: an engine makes one
    /// instruction of Arm of a shift and an AND, but not when the AND has a constant.
    #[inline(never)]
    unsafe fn fourth(&mut self) {
        if self.tabs >> crypto::T_FOURTH & 1 != 0 {
            self.get(FOURTH);
        } else {
            self.own(TABLES_AT);
            self.mem(0x29, 3, off(TABLES_AT) + 16 * crypto::T_FOURTH as u32);
            if self.extra == 0 {
                self.tee(FOURTH);
                self.tabs |= 1 << crypto::T_FOURTH;
            }
        }
        self.b(0x83);
    }
    /// The XOR of some products as a vector on the stack. A factor is four parts that have every fourth bit, moved to the
    /// same places, and nine products of sums of two or four of them are enough for the sixteen of all parts (Karatsuba,
    /// twice). One product after the other, and only the sum of the nine numbers stays in locals: V8 has a register of Arm
    /// for each of them. When each PMULL made its own nine numbers, it moved 500 of them per turn to memory and back.
    #[inline(never)]
    unsafe fn reduce(&mut self, products: u16) {
        if products == 0 {
            return self.vconst(&[0; 16]);
        }
        for half in 0..2 {
            let mut first = true;
            for p in (0..NPROD).filter(|p| products >> p & 1 != 0) {
                for i in 0..2 {
                    self.get(PROD + 4 * p + 2 * half + i);
                    self.simd(29);
                    self.b((self.lanes_of >> p & 1) as u8);
                    self.set(FACTOR);
                    for k in 0..4 {
                        self.get(FACTOR);
                        if k != 0 {
                            self.c64(k as u64);
                            self.b(0x88);
                        }
                        self.fourth();
                        self.set(PART + 4 * i + k);
                    }
                }
                // parts 0 1 2 3; the number is the place in the sum, and what the two factors of it are the sum of
                let (x, s) = (PART, PSUM);
                for (to, a, b) in [
                    (0, x, 0),
                    (1, x + 1, 0),
                    (2, x, x + 1),
                    (3, x + 2, 0),
                    (4, x + 3, 0),
                    (5, x + 2, x + 3),
                    (6, x, x + 2),
                    (7, x + 1, x + 3),
                    (8, s, s + 1),
                ] {
                    for i in 0..2 {
                        let step = if a == s { 2 } else { 4 };
                        self.get(a + step * i);
                        if b != 0 {
                            self.get(b + step * i);
                            self.b(0x85);
                        }
                        if to == 6 || to == 7 {
                            self.tee(s + 2 * i + to - 6);
                        }
                    }
                    self.b(0x7e);
                    if !first {
                        self.get(ACC + to);
                        self.b(0x85);
                    }
                    self.set(ACC + to);
                }
                first = false;
            }
            let p = |i: u32| ACC + i;
            // which products are in the parts of the result, the second list 4 bits further up
            const PARTS: [(&[u32], &[u32]); 4] = [
                (&[0], &[3, 1, 4, 7]),
                (&[0, 1, 2], &[3, 4, 5]),
                (&[1, 0, 3, 6], &[4]),
                (&[0, 1, 2, 3, 4, 5, 6, 7, 8], &[]),
            ];
            for (r, (low, high)) in PARTS.into_iter().enumerate() {
                for (i, &k) in low.iter().enumerate() {
                    self.get(p(k));
                    if i != 0 {
                        self.b(0x85);
                    }
                }
                for (i, &k) in high.iter().enumerate() {
                    self.get(p(k));
                    if i != 0 {
                        self.b(0x85);
                    }
                }
                if !high.is_empty() {
                    self.c64(4);
                    self.b(0x86);
                    self.b(0x85);
                }
                self.fourth();
                if r != 0 {
                    self.c64(r as u64);
                    self.b(0x86);
                    self.b(0x84);
                }
            }
            self.set(MW + half);
        }
        self.get(MW);
        self.simd(18);
        self.get(MW + 1);
        self.simd(30);
        self.b(1);
        self.tee(MC);
        self.get(MC);
        self.reverse();
        // the product has 127 bits
        self.c32(1);
        self.simd(205);
        self.shuffle(&[0, 1, 2, 3, 4, 5, 6, 7, 24, 25, 26, 27, 28, 29, 30, 31]);
    }
    /// V n with the bits of both halves in the other order
    unsafe fn reversed(&mut self, n: u32) {
        if self.reversed >> n & 1 == 0 {
            self.get(L_V + n);
            self.reverse();
            self.set(REV + n);
            if self.extra == 0 {
                self.reversed |= 1 << n;
            }
        }
        self.get(REV + n);
    }
    /// Before a loop from `first` to `last`: the forms of the registers that it does not write.
    pub(super) unsafe fn before_loop(&mut self, first: usize, last: usize) {
        if !FLOW.on || !CRYPTO || !(first..=last).any(|i| is_long(self.word(i))) {
            return;
        }
        let written = (first..=last).fold(0, |w, i| w | FLOW.may[i]) >> 32;
        // states that are past their first round
        let mut states = 0u32;
        for i in first..=last {
            let w = self.word(i);
            let (rd, rn, rm) = (w & 31, w >> 5 & 31, w >> 16 & 31);
            if w & 0xffff_ec00 == 0x4e28_4800 {
                if states >> rd & 1 != 0 && written >> rn & 1 == 0 && self.vloaded >> rn & 1 != 0 {
                    self.key(rn, w & 0x1000 != 0);
                    self.b(0x1a);
                }
                states |= 1 << rd;
            } else if w & 0xbfe0_fc00 == 0x0ee0_e000 {
                for n in [rn, rm] {
                    if written >> n & 1 == 0 && self.vloaded >> n & 1 != 0 {
                        self.reversed(n);
                        self.b(0x1a);
                    }
                }
            }
        }
        // and the constants
        for n in [crypto::T_AK, crypto::T_INV, crypto::T_LOW] {
            self.table(n);
            self.b(0x1a);
        }
    }
    /// the bits of both halves of the vector on the stack in the other order
    #[inline(never)]
    unsafe fn reverse(&mut self) {
        self.nibbles(MA, MB);
        self.look(crypto::T_REV4, MA);
        self.look(crypto::T_REV, MB);
        self.simd(OR);
        self.tee(MA);
        self.get(MA);
        self.shuffle(&[7, 6, 5, 4, 3, 2, 1, 0, 15, 14, 13, 12, 11, 10, 9, 8]);
    }
    /// The low half of V n if the block makes it a constant before the instruction at `i`: MOVI of bytes, and SHL
    unsafe fn constant(&self, n: u32, mut i: usize) -> Option<u64> {
        while i > self.start {
            i -= 1;
            if FLOW.may[i] >> 32 >> n & 1 != 0 {
                let w = self.word(i);
                if w & 0xbff8_fc1f == 0x0f00_e400 | n {
                    return Some((w >> 11 & 0xe0 | w >> 5 & 31) as u64 * 0x0101_0101_0101_0101);
                }
                if w & 0xffc0_fc00 == 0x5f40_5400 || w & 0xffc0_fc00 == 0x4f40_5400 {
                    return Some(self.constant(w >> 5 & 31, i)? << (w >> 16 & 63));
                }
                return None;
            }
        }
        None
    }
    /// the product of the low half of V n and a number with a few bits, as a vector on the stack
    unsafe fn few_bits(&mut self, n: u32, c: u64) {
        self.get(L_V + n);
        self.get(L_V + n);
        self.shuffle(&[0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7]);
        self.set(VC);
        // the parts below bit 64, then the ones above it
        for high in [false, true] {
            let mut first = true;
            for at in (0..64).filter(|&at| c >> at & 1 != 0) {
                self.get(VC);
                if !high {
                    self.c32(at);
                    self.simd(203);
                } else if at != 0 {
                    self.c32(64 - at);
                    self.simd(205);
                } else {
                    self.vconst(&[0; 16]);
                    self.simd(AND);
                }
                if !first {
                    self.simd(XOR);
                }
                first = false;
            }
        }
        self.shuffle(&[0, 1, 2, 3, 4, 5, 6, 7, 24, 25, 26, 27, 28, 29, 30, 31]);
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
        self.cur += both as usize;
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
        if insn & 0xffe0_fc00 == 0x6e20_1c00 {
            return self.add_sums(insn);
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
