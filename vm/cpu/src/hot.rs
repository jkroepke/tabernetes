// SPDX-License-Identifier: MIT
//! The loop of the interpreter, and the operations that it runs.
//!
//! An instruction is decoded once, when it runs for the first time: into an operation of 8
//! bytes that says what to do and has the operands as the loop needs them (the address of a
//! register, an offset with its sign, both shifts of a bit field). What is rare or needs a
//! call stays with the handlers of `interp`: its operation only names the handler.
//!
//! The loop has two values that change with every operation: where the operation is, and
//! the budget as `address + 8 * instructions left`. A pc is only made when something needs
//! one. The flags are the operands of the last comparison, as in the modules of the JIT.

use crate::interp::{decode, Op};
use crate::jit::{self, FLAGS};
use crate::layout::*;
use crate::mmu::{self, CodeEntry};
use crate::pages;
use crate::sys::{BITMASK, DCZID_EL0};

/// What an operation is. In the comments: a, b, c, d are bytes and t, n, m, o are 16 bits:
///
///   0  kind | 2 b (16 bits) | 4 a | 5 imm (24 bits)
///   0  kind | 2 a | 3 b | 4 c | 5 d | 6 e
///   0  kind | 2 a | 3 b | 4 imm (32 bits)
///   0  kind | 2 a | 3 b | 4 n | 6 m or o
///   0  kind | 2 a | 3 b | 4 o | 6 c | 7 d
///
/// A register is its address in `Regs`, where register 31 is SP. XZR is ZERO, an address
/// that only fits into 16 bits.
macro_rules! kinds {
    ($m:ident) => { $m! {
        // first form: a = b + imm with 64 and 32 bits. This is also a move, a constant (b is
        // XZR), an address (b is PAGE) and NOP.
        Ax Aw
        // first form: compare a with b + imm
        C64 C32
        // what does not fit there: a = imm, a = *imm, a = imm rotated by b, a = b op imm
        MoviS MoviZ MoviT MoviRot Movk64 Movk32 Adr
        SubsI64 SubsI32
        AndIZ AndIS AndIT OrrIT EorIT OrrI32 EorI32 TstIZ TstIS TstIT AndsIZ AndsIS AndsIT
        // bit fields: a = b << c >> d
        Ubfm Sbfm64 Sbfm32 Sxtw Bfm64 Bfm32 RorI64 RorI32
        // a = n op m
        Add32 Sub64 Sub32 Adds64 Subs64 Subs32
        And64 And32 Orr64 Orr32 Eor64 Eor32 Bic64 Bic32 Orn64 Orn32
        Ands64 Ands32 Bics64 Tst64 Tst32
        // a = b + (c << d >> e), or minus: bits 8 to 15 of e are set
        Ar
        // a = b op (c << d >> e)
        Add32Sh Sub32Sh Neg64Sh And64Sh And32Sh Orr64Sh Orr32Sh Eor64Sh Eor32Sh
        Add64Sa Sub64Sa Cmp64Sa Eor64Ro Eor32Ro
        // and with 0 instead of b if bits 8 to 15 of e are set
        Cmp64Sh Cmp32Sh
        // b: the condition as a mask, see `cond_mask`
        Csel64 Csel32 Csinc64 Csinc32 Csinv64 Csinv32 Csneg64 Csneg32 Cset
        // a with n or an immediate, m: 8 * NZCV if the condition does not hold
        Ccmp64 Ccmp32 CcmpI
        // a = n op m, or op n
        Lsl64 Lsl32 Lsr64 Lsr32 Asr64 Asr32 Udiv64 Udiv32 Sdiv64 Sdiv32
        Rev64 Rev32 Clz64 Clz32 Rbit64 Rbit32
        // a = m +- b * c
        Madd64 Madd32 Msub64 Msub32 Smaddl Umaddl Umulh Smulh
        // a = [b + imm]
        Ld8 Ld16 Ld32 Ld64 Ls8x Ls16x Ls32x Ls8w Ls16w
        // a = [b + n], b += m
        Ld8W Ld16W Ld32W Ld64W
        // a = [b + (c << d)], c of 64 bits, of 32 without and with sign
        Ld8Rx Ld16Rx Ld32Rx Ld64Rx Ld8Ru Ld16Ru Ld32Ru Ld64Ru Ld8Rs Ld16Rs Ld32Rs Ld64Rs
        // a = [b + c] with a sign, d says how
        LdsR
        // [a + o] = n, where n is also a vector register
        St8 St16 St32 St64
        // [a + (o & b)] = n, a += o
        St8W St16W St32W St64W
        // [a + (b << m)] = n
        St8Rx St16Rx St32Rx St64Rx St8Ru St16Ru St32Ru St64Ru St8Rs St16Rs St32Rs St64Rs
        // a, c = [b + e], b += 8 * d
        Lp
        // a, c = [b + o]
        Ldp32
        // [a + 8 * (b >> 1)] = n, m, and a is that address if b & 1
        Sp
        // [a + 4 * b] = n, m
        Stp32
        // [a] = n if it was b, b = [a]; b = [a], [a] = b op n. m: how many bytes, and what
        Cas Atom
        // 64 bytes at a are 0
        Zva
        // n = [a + o] and back
        VLdS VLdD VLdQ VStQ
        // n = [a + (o & b)] and back, a += o
        VLdQW VStQW
        // n = [a + (b << m)] and back
        VLdQR VStQR
        // n, m = [a + 16 * b] and back
        VLdpQ VStpQ
        // v = m, for v = a | b << 8: 64 bits, 32 bits, or without a change of the other half
        VMovD VMovS VIns64
        // v = imm in each 32 bits, or in the lower half only; v = the lowest byte of m
        VConst VConstD VDupB
        // v = n op m
        VOrr VEor VAnd VBit VCmeqB VCmhsB VUmaxpB VUminpB VAddS VAddD VShrn
        // jumps in the page: o is how far, in bytes of this table. If a << b >> c is 0, if the
        // last comparison was equal, if its result was negative, by any other condition; d or a:
        // if not
        BNear Cz Be Bn Bc
        // jumps to anywhere: imm is how far from the start of the page
        BFar Cbz64Far Cbz32Far Cbnz64Far Cbnz32Far TbzFar TbnzFar BcFar Bl Br
        // no instruction: what comes behind the last one of a page, the next page
        Next
        Blr
    } };
}
macro_rules! numbers {
    ($($n:ident)*) => {
        #[allow(non_upper_case_globals)]
        pub mod k {
            enum E {
                /// not decoded yet: what a new table is full of
                Fresh,
                /// a: the `Op` whose handler runs the instruction
                Table,
                /// the entry of a compiled block
                Jit,
                $($n),*
            }
            pub const Fresh: u16 = E::Fresh as u16;
            pub const Table: u16 = E::Table as u16;
            pub const Jit: u16 = E::Jit as u16;
            $(pub const $n: u16 = E::$n as u16;)*
        }
        /// the same numbers with 32 bits
        #[allow(non_upper_case_globals)]
        mod kw {
            pub const Fresh: u32 = super::k::Fresh as u32;
            pub const Table: u32 = super::k::Table as u32;
            pub const Jit: u32 = super::k::Jit as u32;
            $(pub const $n: u32 = super::k::$n as u32;)*
        }
    };
}
kinds!(numbers);
const KINDS: usize = k::Blr as usize + 1;

include!("seqs.rs");
macro_rules! names {
    ($($s:ident: $n:literal $($k:ident)+,)*) => {
        enum Seq { $($s,)* End }
        /// the kinds of the sequences: they come after the ones of single operations
        #[allow(non_upper_case_globals)]
        mod ks {
            $(pub const $s: u32 = super::KINDS as u32 + super::Seq::$s as u32;)*
        }
        const SEQUENCES: [&[u16]; Seq::End as usize] = [$(&[$(k::$k),+]),*];
    };
}
sequences!(names);

/// What follows what: a tree with a node for each beginning of a sequence. CLASS: the kinds that
/// are in sequences, from 1 on.
const CLASSES: usize = 32;
const NODES: usize = 512;
struct Tree {
    class: [u8; KINDS + SEQUENCES.len()],
    next: [[u16; CLASSES]; NODES],
    /// the kind for a node, if a sequence ends there
    kind: [u16; NODES],
}
static TREE: Tree = {
    let mut t = Tree { class: [0; KINDS + SEQUENCES.len()], next: [[0; CLASSES]; NODES], kind: [0; NODES] };
    let (mut classes, mut nodes) = (0, 0);
    let mut s = 0;
    while s < SEQUENCES.len() {
        let mut at = 0;
        let mut i = 0;
        while i < SEQUENCES[s].len() {
            let kind = SEQUENCES[s][i] as usize;
            if t.class[kind] == 0 {
                classes += 1;
                t.class[kind] = classes;
            }
            let class = t.class[kind] as usize;
            if t.next[at][class] == 0 {
                nodes += 1;
                t.next[at][class] = nodes;
            }
            at = t.next[at][class] as usize;
            i += 1;
        }
        t.kind[at] = (KINDS + s) as u16;
        s += 1;
    }
    // a slot with a sequence counts as the first of them
    s = 0;
    while s < SEQUENCES.len() {
        t.class[KINDS + s] = t.class[SEQUENCES[s][0] as usize];
        s += 1;
    }
    t
};

/// A decoded instruction: the kind and the operands, see `kinds`. These are the parts of the
/// first form, the others are below.
#[repr(C, align(8))]
pub struct Uop {
    pub kind: u16,
    pub a: u8,
    pub b: u8,
    pub imm: i32,
}
#[repr(C, align(8))]
struct Wide {
    kind: u16,
    b: u16,
    /// a in the low 8 bits
    a_imm: i32,
}
#[repr(C, align(8))]
struct Two {
    kind: u16,
    /// a and b as one number
    ab: u16,
    n: u16,
    m: u16,
}
#[repr(C, align(8))]
struct Bytes {
    kind: u16,
    a: u8,
    b: u8,
    c: u8,
    d: u8,
    e: i16,
}

/// How many instructions a kind runs: none for the ones that only say who goes on.
#[cfg(feature = "prof")]
pub fn length(kind: usize) -> usize {
    match kind {
        _ if kind >= KINDS => SEQUENCES.get(kind - KINDS).map_or(0, |s| s.len()),
        _ if kind <= k::Jit as usize || kind == k::Next as usize => 0,
        _ => 1,
    }
}

/// The names of the instructions of a kind, each with a space behind it.
#[cfg(feature = "prof")]
pub fn names(kind: usize) -> &'static str {
    macro_rules! single {
        ($($n:ident)*) => { [$(concat!(stringify!($n), " ")),*] };
    }
    macro_rules! joined {
        ($($s:ident: $n:literal $($k:ident)+,)*) => { [$(concat!($(stringify!($k), " "),+)),*] };
    }
    let first = k::Jit as usize + 1;
    if length(kind) == 0 {
        ""
    } else if kind < KINDS {
        kinds!(single)[kind - first]
    } else {
        sequences!(joined)[kind - KINDS]
    }
}

/// for tests: every instruction runs in its handler
pub static mut NO_HOT: bool = false;

/// a register that may be XZR
const fn z(n: u32) -> u32 {
    if n == 31 {
        ZERO_AT - BASE
    } else {
        n * 8
    }
}
const fn uop(kind: u16, a: u32, b: u32, hi: u32) -> u64 {
    kind as u64 | (a as u64 & 0xff) << 16 | (b as u64 & 0xff) << 24 | (hi as u64) << 32
}
const fn wide(kind: u16, a: u32, b: u32, imm: i32) -> u64 {
    kind as u64 | (b as u64) << 16 | ((a & 0xff) as u64) << 32 | (imm as u32 as u64) << 40
}
const fn small(v: i64) -> bool {
    v >= -(1 << 23) && v < 1 << 23
}
const fn two(lo: u32, hi: u32) -> u32 {
    lo & 0xffff | hi << 16
}
const fn cde(c: u32, d: u32, e: u32) -> u32 {
    c | d << 8 | e << 16
}

/// A condition as a mask over three facts about the operands of the last comparison: 1 they
/// are equal, 2 the first is less (with sign), 4 it is less (without sign), or there is no
/// carry because it was a logical operation. 0: the condition is about N or V alone.
const fn cond_mask(cond: u32) -> u32 {
    let mut m = 0;
    let mut i = 0;
    while i < 8 {
        let (eq, lt, lo) = (i & 1 != 0, i & 2 != 0, i & 4 != 0);
        let base = match (cond >> 1) & 7 {
            0 => eq,
            1 => !lo,
            4 => !lo && !eq,
            5 => !lt,
            6 => !lt && !eq,
            7 => true,
            _ => return 0,
        };
        if base != (cond & 1 != 0 && cond & 15 != 15) {
            m |= 1 << i;
        }
        i += 1;
    }
    m
}

/// NZCV as operands of a comparison, by its value: the first, the second and the kind of
/// `jit::Flags` (0: no comparison leaves these flags).
pub static NZ: [[u64; 16]; 3] = {
    const MIN: u64 = 1 << 63;
    const SUB: u64 = jit::F_SUB64 as u64;
    const LOGIC: u64 = jit::F_LOGIC64 as u64;
    [
        [1, MIN, 2, MIN, 0, 0, 0, 0, 1, MIN - 1, !0, 0, 0, 0, 0, 0],
        [!0, 1, 1, 1, 0, 0, 0, 0, 2, !0, 1, 0, 0, 0, 0, 0],
        [SUB, LOGIC, SUB, SUB, LOGIC, 0, SUB, 0, SUB, SUB, SUB, 0, 0, 0, 0, 0],
    ]
};

/// The operation of an instruction that is the one number `i` of its page.
pub unsafe fn prepare(insn: u32, i: u32) -> u64 {
    let op = decode(insn);
    let table = uop(k::Table, op as u32, 0, 0);
    if NO_HOT {
        return table;
    }
    let (rd, rn, rm, ra) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31, (insn >> 10) & 31);
    let sf = insn >> 31 != 0;
    let w = |k64: u16, k32: u16| if sf { k64 } else { k32 };
    let within = |a: Op, b: Op| (op as u32).wrapping_sub(a as u32) <= b as u32 - a as u32;
    let imm = |kind: u16, a: u32, b: u32, v: i32| uop(kind, a * 8, b * 8, v as u32);
    const XZR: u32 = ZERO_AT - BASE;
    // a jump by `off` bytes: the operation for the page without the offset, and the one for anywhere
    let jump = |near: u64, far: u64, off: i32| {
        let to = i as i32 * 4 + off;
        if (0..4096).contains(&to) {
            near | ((off * 2 - 8) as u16 as u64) << 32
        } else {
            far | (to as u32 as u64) << 32
        }
    };
    match op {
        Op::B => return jump(k::BNear as u64, k::BFar as u64, (insn << 6) as i32 >> 4),
        Op::Bl => {
            let link = i * 4 + 4;
            return uop(k::Bl, link & 0xff, link >> 8, (i as i32 * 4 + ((insn << 6) as i32 >> 4)) as u32);
        }
        Op::Br | Op::Ret if rn != 31 => return uop(k::Br, rn * 8, 0, 0),
        Op::Blr if rn != 31 => return uop(k::Blr, rn * 8, 0, i * 4 + 4),
        _ => {}
    }
    let off19 = (insn << 8) as i32 >> 11 & !3;
    match op {
        Op::Adr | Op::Adrp if rd != 31 => {
            let v = (((insn << 8) as i32 >> 11) & !3) as i64 | ((insn >> 29) & 3) as i64;
            let v = if op == Op::Adr { v + i as i64 * 4 } else { v << 12 };
            if small(v) {
                return wide(k::Ax, rd * 8, PAGE_AT - BASE, v as i32);
            }
            if v == v as i32 as i64 {
                return imm(k::Adr, rd, 0, v as i32);
            }
        }
        Op::AddI32 | Op::SubI32 | Op::AddI64 | Op::SubI64 | Op::AddsI32 | Op::SubsI32 | Op::AddsI64 | Op::SubsI64 => {
            let sub = matches!(op, Op::SubI32 | Op::SubI64 | Op::SubsI32 | Op::SubsI64);
            let v = (((insn >> 10) & 0xfff) << (((insn >> 22) & 1) * 12)) as i32;
            if matches!(op, Op::AddI32 | Op::SubI32 | Op::AddI64 | Op::SubI64) {
                let v = if sub { -v } else { v };
                return if small(v as i64) { wide(w(k::Ax, k::Aw), rd * 8, rn * 8, v) } else { table };
            }
            // the flags of a + v are the ones of a - -v, but not for 0
            if sub || v != 0 {
                let v = if sub { v } else { -v };
                return if rd != 31 {
                    imm(w(k::SubsI64, k::SubsI32), rd, rn, v)
                } else if small(v as i64) {
                    wide(w(k::C64, k::C32), rn * 8, XZR, v)
                } else {
                    table
                };
            }
        }
        Op::AndI32 | Op::OrrI32 | Op::EorI32 | Op::AndsI32 | Op::AndI64 | Op::OrrI64 | Op::EorI64 | Op::AndsI64 => {
            let at = &raw const BITMASK[((insn >> 10) & 0x1fff) as usize];
            let v = if sf { *at } else { *at as u32 as u64 };
            let (z32, s32) = (v >> 32 == 0, v as i64 == v as i32 as i64);
            let at = at as u32 as i32;
            match op {
                Op::OrrI32 | Op::OrrI64 if rn == 31 => return constant(rd, v).unwrap_or(imm(k::MoviT, rd, 0, at)),
                _ if rn == 31 => {}
                Op::AndI32 | Op::AndI64 => {
                    return if z32 && v & (v + 1) == 0 {
                        // the lowest bits
                        uop(k::Ubfm, rd * 8, rn * 8, cde(v.leading_zeros(), v.leading_zeros(), 0))
                    } else if z32 {
                        imm(k::AndIZ, rd, rn, v as i32)
                    } else if s32 {
                        imm(k::AndIS, rd, rn, v as i32)
                    } else {
                        imm(k::AndIT, rd, rn, at)
                    }
                }
                Op::OrrI32 => return imm(k::OrrI32, rd, rn, v as i32),
                Op::OrrI64 => return imm(k::OrrIT, rd, rn, at),
                Op::EorI32 => return imm(k::EorI32, rd, rn, v as i32),
                Op::EorI64 => return imm(k::EorIT, rd, rn, at),
                // N of 32 bits is not the sign of the 64 bits
                Op::AndsI32 if v >> 31 != 0 => return imm(if rd == 31 { k::TstIS } else { k::AndsIS }, rd, rn, v as i32),
                _ => {
                    return match (z32, rd == 31) {
                        (true, true) => imm(k::TstIZ, 0, rn, v as i32),
                        (true, false) => imm(k::AndsIZ, rd, rn, v as i32),
                        (false, true) => imm(k::TstIT, 0, rn, at),
                        (false, false) => imm(k::AndsIT, rd, rn, at),
                    }
                }
            }
        }
        Op::Movn32 | Op::Movz32 | Op::Movn64 | Op::Movz64 if rd != 31 => {
            let (n, sh) = ((insn >> 5) & 0xffff, ((insn >> 21) & 3) * 16);
            let not = matches!(op, Op::Movn32 | Op::Movn64);
            let v = (n as u64) << sh;
            let v = if not { !v } else { v };
            let v = if sf { v } else { v as u32 as u64 };
            return constant(rd, v).unwrap_or(uop(k::MoviRot, rd * 8, sh, if not { !n } else { n }));
        }
        Op::Movk32 | Op::Movk64 if rd != 31 => return uop(w(k::Movk64, k::Movk32), rd * 8, ((insn >> 21) & 3) * 16, (insn >> 5) & 0xffff),
        _ if within(Op::Sbfm32, Op::Ubfm64) && rd != 31 && rn != 31 => {
            let (immr, imms) = ((insn >> 16) & 63, (insn >> 10) & 63);
            let width = if sf { 64 } else { 32 };
            let up = width - 1 - imms;
            let down = (up + immr) & (width - 1);
            // a field of 32 bits is one of 64 bits that is 32 further up
            let (up, down) = (up + 64 - width, down + 64 - width);
            let field = |kind: u16| uop(kind, rd * 8, rn * 8, cde(up, down, 0));
            return match op {
                Op::Ubfm32 | Op::Ubfm64 => field(k::Ubfm),
                Op::Sbfm64 if up == 32 && down == 32 => imm(k::Sxtw, rd, rn, 0),
                Op::Sbfm64 => field(k::Sbfm64),
                Op::Sbfm32 => field(k::Sbfm32),
                Op::Bfm64 => field(k::Bfm64),
                _ => field(k::Bfm32),
            };
        }
        Op::Extr32 | Op::Extr64 if rd != 31 && rn != 31 && rn == rm => return uop(w(k::RorI64, k::RorI32), rd * 8, rn * 8, (insn >> 10) & 63),
        Op::Cbz32 | Op::Cbnz32 | Op::Cbz64 | Op::Cbnz64 if rd != 31 => {
            let (up, not, far) = match op {
                Op::Cbz32 => (32, 0, k::Cbz32Far),
                Op::Cbnz32 => (32, 1, k::Cbnz32Far),
                Op::Cbz64 => (0, 0, k::Cbz64Far),
                _ => (0, 1, k::Cbnz64Far),
            };
            return jump(uop(k::Cz, rd * 8, up, not << 24), uop(far, rd * 8, 0, 0), off19);
        }
        Op::Tbz | Op::Tbnz if rd != 31 => {
            let bit = ((insn >> 31) << 5) | ((insn >> 19) & 31);
            let (not, far) = if op == Op::Tbz { (0, k::TbzFar) } else { (1, k::TbnzFar) };
            let near = uop(k::Cz, rd * 8, 63 - bit, 63 << 16 | not << 24);
            return jump(near, uop(far, rd * 8 + bit / 8, 1 << (bit & 7), 0), (insn << 13) as i32 >> 16 & !3);
        }
        Op::Bcond => {
            let mask = cond_mask(insn & 15);
            if mask != 0 {
                let near = match insn & 15 {
                    c @ (0 | 1) => uop(k::Be, c, 0, 0),
                    14 | 15 => k::BNear as u64,
                    _ => uop(k::Bc, mask, 0, 0),
                };
                return jump(near, uop(k::BcFar, mask, 0, 0), off19);
            }
            if insn & 14 == 4 {
                return jump(uop(k::Bn, insn & 1, 0, 0), table, off19);
            }
        }
        Op::Nop if !cfg!(feature = "smp") || !crate::interp::is_barrier(insn) => return NOP,
        Op::SysOp => match (insn >> 5) & 0x3fff {
            0x1ba1 if rd != 31 => return uop(k::Zva, rd * 8, 0, 0),
            // the data cache has what the memory has
            0x1bd1 | 0x1bd9 | 0x1be1 | 0x1bf1 => return NOP,
            _ => {}
        },
        // TPIDR_EL0
        Op::Mrs if insn & 0xffff_ffe0 == 0xd53b_d040 && rd != 31 => return wide(k::Ax, rd * 8, TPIDR, 0),
        // DCZID_EL0
        Op::Mrs if insn & 0xffff_ffe0 == 0xd53b_00e0 && rd != 31 => return constant(rd, DCZID_EL0).unwrap_or(table),
        _ if within(Op::And32, Op::SubsR64) => return alu(op, insn).unwrap_or(table),
        _ if within(Op::AddX32, Op::SubsX64) && rm != 31 => {
            let (opt, sh) = ((insn >> 13) & 7, (insn >> 10) & 7);
            let bits = 8 << (opt & 3);
            let (up, down) = if bits == 64 { (sh, 0) } else { (64 - bits, 64 - bits - sh) };
            let signed = opt & 4 != 0 && bits < 64;
            let kind = match (op, signed) {
                (Op::AddX64, false) => k::Ar,
                (Op::SubX64, false) => return uop(k::Ar, rd * 8, rn * 8, cde(rm * 8, up, down | 0xff00)),
                (Op::SubsX64, false) if rd == 31 => k::Cmp64Sh,
                (Op::AddX64, true) => k::Add64Sa,
                (Op::SubX64, true) => k::Sub64Sa,
                (Op::SubsX64, true) if rd == 31 => k::Cmp64Sa,
                (Op::AddX32, false) => k::Add32Sh,
                (Op::SubX32, false) => k::Sub32Sh,
                (Op::SubsX32, false) if rd == 31 => k::Cmp32Sh,
                _ => return table,
            };
            return uop(kind, rd * 8, rn * 8, cde(rm * 8, up, down));
        }
        Op::CcmR32 | Op::CcmR64 | Op::CcmI32 | Op::CcmI64 if rn != 31 => {
            let (mask, nz) = (cond_mask((insn >> 12) & 15), insn & 15);
            let sub = insn & (1 << 30) != 0;
            if mask != 0 && NZ[2][nz as usize] != 0 {
                if matches!(op, Op::CcmR32 | Op::CcmR64) {
                    if sub {
                        return uop(w(k::Ccmp64, k::Ccmp32), rn * 8, mask, two(z(rm), nz * 8));
                    }
                } else if sub || rm != 0 {
                    let v = if sub { rm } else { rm.wrapping_neg() };
                    // bit 7 of the last field: 32 bits
                    return uop(k::CcmpI, rn * 8, mask, two(v, nz * 8 | (!sf as u32) << 7));
                }
            }
        }
        _ if within(Op::Csel32, Op::Csneg64) && rd != 31 => {
            let cond = (insn >> 12) & 15;
            let mask = cond_mask(cond);
            if mask != 0 {
                if matches!(op, Op::Csinc32 | Op::Csinc64) && rn == 31 && rm == 31 {
                    return uop(k::Cset, rd * 8, !mask, 0);
                }
                let kind = match op {
                    Op::Csel32 => k::Csel32,
                    Op::Csinc32 => k::Csinc32,
                    Op::Csinv32 => k::Csinv32,
                    Op::Csneg32 => k::Csneg32,
                    Op::Csel64 => k::Csel64,
                    Op::Csinc64 => k::Csinc64,
                    Op::Csinv64 => k::Csinv64,
                    _ => k::Csneg64,
                };
                return uop(kind, rd * 8, mask, two(z(rn), z(rm)));
            }
        }
        _ if (within(Op::Udiv32, Op::Rorv64) || within(Op::Rbit32, Op::Cls64)) && rd != 31 => {
            let kind = match op {
                Op::Udiv32 => k::Udiv32,
                Op::Sdiv32 => k::Sdiv32,
                Op::Lslv32 => k::Lsl32,
                Op::Lsrv32 => k::Lsr32,
                Op::Asrv32 => k::Asr32,
                Op::Udiv64 => k::Udiv64,
                Op::Sdiv64 => k::Sdiv64,
                Op::Lslv64 => k::Lsl64,
                Op::Lsrv64 => k::Lsr64,
                Op::Asrv64 => k::Asr64,
                Op::Rbit32 => k::Rbit32,
                Op::Rev32 => k::Rev32,
                Op::Clz32 => k::Clz32,
                Op::Rbit64 => k::Rbit64,
                Op::Rev64 => k::Rev64,
                Op::Clz64 => k::Clz64,
                _ => return table,
            };
            return uop(kind, rd * 8, 0, two(z(rn), z(rm)));
        }
        _ if within(Op::Madd32, Op::Umulh) && rd != 31 && rn != 31 && rm != 31 => {
            let kind = match op {
                Op::Madd32 => k::Madd32,
                Op::Msub32 => k::Msub32,
                Op::Madd64 => k::Madd64,
                Op::Msub64 => k::Msub64,
                Op::Smaddl => k::Smaddl,
                Op::Umaddl => k::Umaddl,
                Op::Umulh => k::Umulh,
                Op::Smulh => k::Smulh,
                _ => return table,
            };
            return uop(kind, rd * 8, rn * 8, two(rm * 8, z(ra)));
        }
        _ if within(Op::St8U, Op::Ls16wR) => return access(op, insn).unwrap_or(table),
        // (several CPUs: these are atomic)
        Op::Ldar if !cfg!(feature = "smp") && rd != 31 => return imm(k::Ld8 + (insn >> 30) as u16, rd, rn, 0),
        Op::Stlr if !cfg!(feature = "smp") => return uop(k::St8 + (insn >> 30) as u16, rn * 8, 0, two(z(rd), 0)),
        Op::Cas if !cfg!(feature = "smp") && insn >> 31 != 0 && rm != 31 => return uop(k::Cas, rn * 8, rm * 8, two(z(rd), 1 << (insn >> 30))),
        Op::Atomic if !cfg!(feature = "smp") && insn >> 31 != 0 => {
            // LDADD, LDCLR, LDEOR, LDSET and SWP
            let o = (insn >> 12) & 15;
            if o < 4 || o == 8 {
                return uop(k::Atom, rn * 8, rd * 8, two(z(rm), 1 << (insn >> 30) | o.min(4) << 4));
            }
        }
        _ if within(Op::Stp32Off, Op::Ldp64Pre) => {
            let n = (insn << 10) as i32 >> 25;
            let size = if insn >> 31 != 0 { 8 } else { 4 };
            let store = |wb: u32| uop(k::Sp, rn * 8, n as u32 * 2 | wb, two(z(rd), z(ra)));
            let load = |n: i32, wb: i32| uop(k::Lp, rd * 8, rn * 8, cde(ra * 8, wb as u32 & 0xff, (n * size) as u32));
            let loads = rd != 31 && ra != 31 && rd != ra;
            return match op {
                Op::Stp64Off => store(0),
                Op::Stp64Pre => store(1),
                Op::Stp32Off => uop(k::Stp32, rn * 8, n as u32, two(z(rd), z(ra))),
                Op::Ldp64Off if loads => load(n, 0),
                Op::Ldp64Post if loads => load(0, n),
                Op::Ldp64Pre if loads => load(n, n),
                Op::Ldp32Off if loads => uop(k::Ldp32, rd * 8, rn * 8, cde(ra * 8, 0, (n * size) as u32)),
                _ => table,
            };
        }
        Op::VU | Op::VN => {
            let scale = if insn & (1 << 23) != 0 { 4 } else { insn >> 30 };
            let off = if op == Op::VU { (((insn >> 10) & 0xfff) << scale) as i32 } else { (insn << 11) as i32 >> 23 };
            if scale >= 2 && off < 0x8000 {
                let kind = if insn & (1 << 22) != 0 { k::VLdS + scale as u16 - 2 } else { [k::St32, k::St64, k::VStQ][scale as usize - 2] };
                return uop(kind, rn * 8, 0, two(v(rd), off as u32));
            }
        }
        Op::VPo | Op::VPr => {
            let pre = if op == Op::VPr { !0 } else { 0 };
            let imm9 = ((insn << 11) as i32 >> 23) as u32;
            if insn >> 30 == 0 && insn & (1 << 23) != 0 {
                return uop(if insn & (1 << 22) != 0 { k::VLdQW } else { k::VStQW }, rn * 8, pre, two(v(rd), imm9));
            } else if insn >> 31 != 0 && insn & (3 << 22) == 0 {
                return uop(k::St8W + (insn >> 30) as u16, rn * 8, pre, two(v(rd), imm9));
            }
        }
        // (the index is a register of 64 bits)
        Op::VR if (insn >> 13) & 3 == 3 && rm != 31 => {
            let shift = |scale: u32| if insn & 0x1000 != 0 { scale } else { 0 };
            if insn >> 30 == 0 && insn & (1 << 23) != 0 {
                return uop(if insn & (1 << 22) != 0 { k::VLdQR } else { k::VStQR }, rn * 8, rm * 8, two(v(rd), shift(4)));
            } else if insn >> 31 != 0 && insn & (3 << 22) == 0 {
                return uop(k::St8Rx + (insn >> 30) as u16, rn * 8, rm * 8, two(v(rd), shift(insn >> 30)));
            }
        }
        Op::VPairOff | Op::VPairPre => {
            let load = insn & (1 << 22) != 0;
            let n = (insn << 10) as i32 >> 25;
            let regs = two(v(rd), v(ra));
            match (insn >> 30, load) {
                (2, true) if op == Op::VPairOff && rd != ra => return uop(k::VLdpQ, rn * 8, n as u32, regs),
                (2, false) if op == Op::VPairOff => return uop(k::VStpQ, rn * 8, n as u32, regs),
                (1, false) => return uop(k::Sp, rn * 8, n as u32 * 2 | (op == Op::VPairPre) as u32, regs),
                (0, false) if op == Op::VPairOff => return uop(k::Stp32, rn * 8, n as u32, regs),
                _ => {}
            }
        }
        Op::VStruct => return vector_struct(insn).unwrap_or(table),
        Op::Simd => return vector(insn).unwrap_or(table),
        _ => {}
    }
    table
}

const NOP: u64 = wide(k::Ax, 0, 0, 0);

/// a vector register
const fn v(n: u32) -> u32 {
    V_AT - BASE + n * 16
}

/// LD1 and ST1 of one or two whole registers
fn vector_struct(insn: u32) -> Option<u64> {
    let (rt, rn) = (insn & 31, (insn >> 5) & 31);
    let load = insn & (1 << 22) != 0;
    match insn & 0xffbf_f000 {
        0x4c00_7000 => Some(uop(if load { k::VLdQ } else { k::VStQ }, rn * 8, 0, two(v(rt), 0))),
        // with a post-index of 16
        0x4c9f_7000 => Some(uop(if load { k::VLdQW } else { k::VStQW }, rn * 8, 0, two(v(rt), 16))),
        0x4c00_a000 if rt != 31 => Some(uop(if load { k::VLdpQ } else { k::VStpQ }, rn * 8, 0, two(v(rt), v(rt + 1)))),
        _ => None,
    }
}

/// The vector instructions that the string functions of the C libraries use, and moves between
/// the two kinds of registers.
fn vector(insn: u32) -> Option<u64> {
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let of = |kind: u16, n: u32, m: u32| Some(uop(kind, v(rd), v(rd) >> 8, two(n, m)));
    let kind = match insn & 0xffe0_fc00 {
        0x4ea0_1c00 => k::VOrr,
        0x6e20_1c00 => k::VEor,
        0x4e20_1c00 => k::VAnd,
        0x6ea0_1c00 => k::VBit,
        0x6e20_8c00 => k::VCmeqB,
        0x6e20_3c00 => k::VCmhsB,
        0x6e20_a400 => k::VUmaxpB,
        0x6e20_ac00 => k::VUminpB,
        0x4ea0_8400 => k::VAddS,
        0x4ee0_8400 => k::VAddD,
        _ => 0,
    };
    if kind != 0 {
        return of(kind, v(rn), v(rm));
    }
    match insn & 0xffff_fc00 {
        // CMEQ with 0
        0x4e20_9800 => return of(k::VCmeqB, v(rn), VZERO_AT - BASE),
        // FMOV
        0x9e66_0000 if rd != 31 => return Some(wide(k::Ax, rd * 8, v(rn), 0)),
        0x1e26_0000 if rd != 31 => return Some(wide(k::Aw, rd * 8, v(rn), 0)),
        0x9e67_0000 => return of(k::VMovD, 0, z(rn)),
        0x1e27_0000 => return of(k::VMovS, 0, z(rn)),
        0x1e60_4000 => return of(k::VMovD, 0, v(rn)),
        0x1e20_4000 => return of(k::VMovS, 0, v(rn)),
        0x4e01_0c00 => return of(k::VDupB, 0, z(rn)),
        _ => {}
    }
    match insn & 0xffe0_fc00 {
        // UMOV and INS of 64 bits, UMOV of 32 bits
        0x4e00_3c00 if rm & 15 == 8 && rd != 31 => return Some(wide(k::Ax, rd * 8, v(rn) + (rm >> 4) * 8, 0)),
        0x0e00_3c00 if rm & 7 == 4 && rd != 31 => return Some(wide(k::Aw, rd * 8, v(rn) + (rm >> 3) * 4, 0)),
        0x4e00_1c00 if rm & 15 == 8 => return Some(uop(k::VIns64, v(rd) + (rm >> 4) * 8, (v(rd) + (rm >> 4) * 8) >> 8, two(0, z(rn)))),
        // SHRN of 16 bits to 8
        0x0f00_8400 if (rm >> 3) == 1 => return of(k::VShrn, v(rn), 16 - rm),
        _ => {}
    }
    // MOVI and MVNI
    if insn & 0x9ff8_0c00 == 0x0f00_0400 {
        let (cmode, not) = ((insn >> 12) & 15, insn & (1 << 29) != 0);
        let i = rm << 5 | rn;
        let imm = match cmode {
            0 | 2 | 4 | 6 => i << (4 * cmode),
            8 | 10 => (i << (4 * (cmode - 8))) * 0x10001,
            12 => i << 8 | 0xff,
            13 => i << 16 | 0xffff,
            14 if !not => i * 0x0101_0101,
            // of 64 bits, a byte for each bit
            14 if i == 0 || i == 0xff => (i & 1).wrapping_neg(),
            _ => return None,
        };
        let imm = if not && cmode != 14 { !imm } else { imm };
        let kind = if insn & (1 << 30) != 0 || imm == 0 { k::VConst } else { k::VConstD };
        return Some(uop(kind, v(rd), v(rd) >> 8, imm));
    }
    None
}

/// logical operations, additions and subtractions of registers, with or without a shift
fn alu(op: Op, insn: u32) -> Option<u64> {
    let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let (ty, amt) = ((insn >> 22) & 3, (insn >> 10) & 63);
    if amt == 0 {
        let kind = match (op, rd == 31) {
            (Op::Orr64, false) if rn == 31 => return Some(wide(k::Ax, rd * 8, z(rm), 0)),
            (Op::Orr32, false) if rn == 31 => return Some(wide(k::Aw, rd * 8, z(rm), 0)),
            (Op::SubsR64, true) if rn != 31 => return Some(wide(k::C64, rn * 8, z(rm), 0)),
            (Op::SubsR32, true) if rn != 31 => return Some(wide(k::C32, rn * 8, z(rm), 0)),
            (Op::AddR64, false) if rn != 31 && rm != 31 => return Some(uop(k::Ar, rd * 8, rn * 8, cde(rm * 8, 0, 0))),
            (Op::SubR64, false) if rn != 31 && rm != 31 => return Some(uop(k::Ar, rd * 8, rn * 8, cde(rm * 8, 0, 0xff00))),
            (Op::And32, false) => k::And32,
            (Op::Bic32, false) => k::Bic32,
            (Op::Orr32, false) => k::Orr32,
            (Op::Orn32, false) => k::Orn32,
            (Op::Eor32, false) => k::Eor32,
            (Op::Ands32, false) => k::Ands32,
            (Op::Ands32, true) => k::Tst32,
            (Op::And64, false) => k::And64,
            (Op::Bic64, false) => k::Bic64,
            (Op::Orr64, false) => k::Orr64,
            (Op::Orn64, false) => k::Orn64,
            (Op::Eor64, false) => k::Eor64,
            (Op::Ands64, false) => k::Ands64,
            (Op::Ands64, true) => k::Tst64,
            (Op::Bics64, false) => k::Bics64,
            (Op::AddR32, false) => k::Add32,
            (Op::SubR32, false) => k::Sub32,
            (Op::SubsR32, false) => k::Subs32,
            (Op::SubR64, false) => k::Sub64,
            (Op::AddsR64, false) => k::Adds64,
            (Op::SubsR64, false) => k::Subs64,
            _ => 0,
        };
        if kind != 0 {
            return Some(uop(kind, rd * 8, 0, two(z(rn), z(rm))));
        }
    }
    if rm == 31 {
        return None;
    }
    let mut neg = 0;
    let kind = match (op, rd == 31) {
        // 0 instead of the first operand
        (Op::SubR64, false) if rn == 31 && ty < 2 => k::Neg64Sh,
        (Op::SubsR64 | Op::SubsR32, true) if rn == 31 && ty < 2 => {
            neg = 0xff00;
            if op == Op::SubsR64 { k::Cmp64Sh } else { k::Cmp32Sh }
        }
        _ if rn == 31 => return None,
        (Op::Eor32, false) if ty == 3 => k::Eor32Ro,
        (Op::Eor64, false) if ty == 3 => k::Eor64Ro,
        (Op::AddR64, false) if ty == 2 => return Some(uop(k::Add64Sa, rd * 8, rn * 8, cde(rm * 8, 0, amt))),
        (Op::SubR64, false) if ty == 2 => return Some(uop(k::Sub64Sa, rd * 8, rn * 8, cde(rm * 8, 0, amt))),
        _ if ty > 1 => return None,
        (Op::And64, false) => k::And64Sh,
        (Op::And32, false) => k::And32Sh,
        (Op::Orr64, false) => k::Orr64Sh,
        (Op::Orr32, false) => k::Orr32Sh,
        (Op::Eor64, false) => k::Eor64Sh,
        (Op::Eor32, false) => k::Eor32Sh,
        (Op::AddR64, false) => k::Ar,
        (Op::AddR32, false) => k::Add32Sh,
        (Op::SubR64, false) => {
            neg = 0xff00;
            k::Ar
        }
        (Op::SubR32, false) => k::Sub32Sh,
        (Op::SubsR64, true) => k::Cmp64Sh,
        (Op::SubsR32, true) => k::Cmp32Sh,
        _ => return None,
    };
    let (up, down) = match (ty, insn >> 31) {
        (0, 1) => (amt, 0),
        (0, _) => (amt + 32, 32),
        (1, 1) => (0, amt),
        (1, _) => (32, amt + 32),
        _ => (amt, 0),
    };
    Some(uop(kind, rd * 8, rn * 8, cde(rm * 8, up, down | neg)))
}

/// a constant for a register, if it has 32 bits
fn constant(rd: u32, v: u64) -> Option<u64> {
    const XZR: u32 = ZERO_AT - BASE;
    let low = v as i32;
    if small(v as i64) {
        Some(wide(k::Ax, rd * 8, XZR, low))
    } else if v as i64 == low as i64 {
        Some(uop(k::MoviS, rd * 8, 0, low as u32))
    } else if v >> 32 != 0 {
        None
    } else if small(low as i64) {
        Some(wide(k::Aw, rd * 8, XZR, low))
    } else {
        Some(uop(k::MoviZ, rd * 8, 0, low as u32))
    }
}

/// loads and stores of general registers
fn access(op: Op, insn: u32) -> Option<u64> {
    const MODE: u32 = Op::St8N as u32 - Op::St8U as u32;
    let (rt, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
    let k = op as u32 - Op::St8U as u32;
    // St8 St16 St32 St64 Ld8 Ld16 Ld32 Ld64 and the ones with a sign
    let (mode, k) = (k / MODE, k % MODE);
    let size = insn >> 30;
    let store = k < 4;
    if !store && rt == 31 {
        return None;
    }
    let imm9 = (insn << 11) as i32 >> 23;
    let off = match mode {
        0 => (((insn >> 10) & 0xfff) << size) as i32,
        1 => imm9,
        2 | 3 => {
            // LDAPR is decoded as a load with a post-index of 0
            if mode == 2 && insn & (1 << 21) != 0 {
                return if cfg!(feature = "smp") { None } else { Some(uop(k::Ld8 + size as u16, rt * 8, rn * 8, 0)) };
            }
            let pre = mode == 3;
            return if store {
                Some(uop(k::St8W + size as u16, rn * 8, if pre { !0 } else { 0 }, two(z(rt), imm9 as u32)))
            } else if k < 8 {
                Some(uop(k::Ld8W + size as u16, rt * 8, rn * 8, two(if pre { imm9 as u32 } else { 0 }, imm9 as u32)))
            } else {
                None
            };
        }
        _ => {
            let form = match (insn >> 13) & 7 {
                3 | 7 => 0,
                2 => 4,
                6 => 8,
                _ => return None,
            };
            if rm == 31 {
                return None;
            }
            let sh = if insn & 0x1000 != 0 { size } else { 0 };
            return if store {
                Some(uop(k::St8Rx + form + size as u16, rn * 8, rm * 8, two(z(rt), sh)))
            } else if k < 8 {
                Some(uop(k::Ld8Rx + form + size as u16, rt * 8, rn * 8, cde(rm * 8, sh, 0)))
            } else {
                // the size is in bits 0 and 1 and the shift is it or 0 (bit 2), bits 3 and 4 are
                // the form, bit 5: only 32 bits of the register
                let of32 = insn & (1 << 22) != 0;
                Some(uop(k::LdsR, rt * 8, rn * 8, cde(rm * 8, size | ((sh != 0) as u32) << 2 | (form as u32 / 4) << 3 | (of32 as u32) << 5, 0)))
            };
        }
    };
    Some(if store { uop(k::St8 + k as u16, rn * 8, 0, two(z(rt), off as u32)) } else { uop(k::Ld8 + k as u16 - 4, rt * 8, rn * 8, off as u32) })
}

/// What `hot` returns: why it stopped at the operation ST_P. No case has changed anything that
/// belongs to that operation.
/// 0: it is for its handler
pub const R_TABLE: u32 = 0;
/// it was never decoded
pub const R_FRESH: u32 = 1;
/// it is the entry of a compiled block
pub const R_JIT: u32 = 2;
/// the budget is used up
pub const R_BUDGET: u32 = 3;
/// the jump at ST_P went to ST_PC, a page that the TLB for code does not know
pub const R_FAR: u32 = 4;

/// the operation, the budget (see `hot`) and the target of R_FAR
pub static mut ST_P: *mut Uop = core::ptr::null_mut();
pub static mut ST_ACC: u32 = 0;
pub static mut ST_PC: u64 = 0;
/// the address of the page that runs
pub const PAGE: *mut u64 = PAGE_AT as *mut u64;

/// what `first_run` read of the page
#[cfg(feature = "smp")]
static mut READ: [u32; 1024] = [0; 1024];

/// The instructions of a page from `from` to `to` were decoded from READ. A CPU that changes the code writes it
/// first and looks then who has decoded it (`ran_on`). So what is read after a fence is what the memory has, or
/// its change is one of this CPU, too. One fence is enough for all of them, because all are decoded before it. And
/// one look is: until none of them changed, a program that writes to one all the time could hold up this CPU.
#[cfg(feature = "smp")]
unsafe fn read_again(ops: *mut Uop, words: *const u32, from: usize, to: usize) {
    core::sync::atomic::fence(core::sync::atomic::Ordering::SeqCst);
    for i in from..to {
        let now = words.add(i).read_volatile();
        if now != READ[i] {
            *(ops.add(i) as *mut u64) = prepare(now, i as u32);
        }
    }
}

/// Decodes the instruction at p, which runs for the first time, and the ones up to the next
/// jump, which run now too.
pub unsafe fn first_run(p: *mut Uop) {
    let slot = pages::slot_of(p);
    let words = ((*pages::meta(slot)).key - 1) as *const u32;
    let ops = pages::ops(slot);
    let from = p.offset_from(ops) as usize;
    let mut i = from;
    loop {
        let insn = words.add(i).read_volatile();
        #[cfg(feature = "smp")]
        {
            READ[i] = insn;
        }
        let op = prepare(insn, i as u32);
        *(ops.add(i) as *mut u64) = op;
        let kind = op as u16;
        i += 1;
        // (what is behind the last one is decoded)
        if kind >= k::BNear || kind == k::Table && ends(op as u32 >> 16 & 0xff) || (*ops.add(i)).kind != k::Fresh {
            break;
        }
    }
    #[cfg(feature = "smp")]
    read_again(ops, words, from, i);
    join(ops, from.saturating_sub(LONGEST - 1), i);
}

/// The longest sequence
const LONGEST: usize = 4;
/// for tests: no sequences
pub static mut NO_SEQ: bool = false;

/// Makes the operations of a page from `from` to `to` the first ones of the longest sequence that
/// starts there. Each one keeps its operands, a jump may still go to any of them.
pub unsafe fn join(ops: *mut Uop, from: usize, to: usize) {
    if NO_SEQ {
        return;
    }
    let t = &TREE;
    for i in from..to {
        let p = ops.add(i);
        // (0: no sequence starts with it)
        let mut at = t.next[0][t.class[(*p).kind as usize] as usize] as usize;
        if at == 0 {
            continue;
        }
        let mut q = p;
        let mut kind = 0;
        for _ in 1..LONGEST.min(1024 - i) {
            q = q.add(1);
            at = t.next[at][t.class[(*q).kind as usize] as usize] as usize;
            if at == 0 {
                break;
            }
            if t.kind[at] != 0 {
                kind = t.kind[at];
            }
        }
        if kind != 0 {
            (*p).kind = kind;
        } else if (*p).kind as usize >= KINDS {
            // (an entry of a compiled block is in the middle now)
            (*p).kind = SEQUENCES[(*p).kind as usize - KINDS][0];
        }
    }
}

/// Does nothing run after an instruction that its handler runs? (The conditional jumps are here
/// too: what comes next may not run.)
fn ends(op: u32) -> bool {
    (Op::B as u32..=Op::Brk as u32).contains(&op) || op == Op::Udf as u32
}

/// Brings FLAGS into a form that `hot` knows: operands of 64 bits. False if there is none for
/// these flags (hardly any program has them): then the handlers run until they change.
#[inline(always)]
pub unsafe fn ready() -> bool {
    matches!((*FLAGS).kind, jit::F_SUB64 | jit::F_LOGIC64) || ready_slow()
}
#[inline(never)]
unsafe fn ready_slow() -> bool {
    let f = &mut *FLAGS;
    let sext = |v: u64| v as i32 as i64 as u64;
    match f.kind {
        // The comparisons of 32 bits stay what they are: N and V are not the ones of 64 bits
        jit::F_SUB32 => (f.a, f.b) = (sext(f.a), sext(f.b)),
        jit::K_LOGIC32 => (f.a, f.b, f.kind) = (sext(f.a), 0, jit::F_LOGIC64),
        jit::K_LOGIC64 => (f.b, f.kind) = (0, jit::F_LOGIC64),
        _ => {
            let nz = (jit::nzcv() >> 28) as usize;
            if NZ[2][nz] == 0 {
                return false;
            }
            (f.a, f.b, f.kind) = (NZ[0][nz], NZ[1][nz], NZ[2][nz] as u32);
        }
    }
    true
}

/// the upper half of a product: `u128` would be a call
#[inline(always)]
fn umulh(a: u64, b: u64) -> u64 {
    const M: u64 = 0xffff_ffff;
    let (a0, a1, b0, b1) = (a & M, a >> 32, b & M, b >> 32);
    let u = a1 * b0 + (a0 * b0 >> 32);
    let w = a0 * b1 + (u & M);
    a1 * b1 + (u >> 32) + (w >> 32)
}

/// The kind of an operation, in another way than in the head of `hot`: LLVM would see that all of
/// them have 16 bits, keep only those and extend them again for each jump.
#[inline(always)]
unsafe fn kind_at(p: *const Uop) -> u32 {
    *(p as *const u32) & 0xffff
}

/// The loop of the interpreter: runs operations from ST_P on until one of the cases above.
/// ST_ACC is the address of the operation where the budget would end if nothing jumped. The
/// flags are the operands of a comparison (`ready`).
///
/// This is one function without calls and with few values to keep, so that an engine has them
/// in host registers all the time, and what many operations have in common is there only once:
/// x86 processors have 32 KB of cache for instructions, and what a program start uses here has
/// to fit.
#[inline(never)]
#[allow(unused_assignments)]
pub unsafe fn hot() -> u32 {
    use core::arch::wasm32::*;
    let mut fa = (*FLAGS).a;
    let mut fb = (*FLAGS).b;
    let mut acc = ST_ACC;
    let mut p = ST_P as *const Uop;
    let mut kind = kind_at(p);
    let tlb = *mmu::TLB as *const mmu::TlbEntry;
    // a register, by its address
    macro_rules! x {
        ($at:expr) => {
            *((REGS + $at as u32) as usize as *mut u64)
        };
    }
    macro_rules! w {
        ($at:expr) => {
            *((REGS + $at as u32) as usize as *const u32)
        };
    }
    // a signed value of 32 bits as one of 64
    macro_rules! sx {
        ($v:expr) => {
            $v as i32 as i64 as u64
        };
    }
    let why = 'run: loop {
        // What comes next is read before the jump to this operation: processors mispredict most
        // of these jumps, and the next one can then be resolved sooner.
        let mut ahead = (*p.add(1)).kind as u32;
        // (one jump back to the head of the loop for all, else it becomes two loops)
        'next: {
            let t: u64 = 'far: {
                'near: {
                    {
                        // the fields of the operation
                        macro_rules! a {
                            () => {
                                (*p).a
                            };
                        }
                        macro_rules! b {
                            () => {
                                (*p).b
                            };
                        }
                        macro_rules! c {
                            () => {
                                (*(p as *const Bytes)).c
                            };
                        }
                        macro_rules! d {
                            () => {
                                (*(p as *const Bytes)).d
                            };
                        }
                        macro_rules! e {
                            () => {
                                (*(p as *const Bytes)).e
                            };
                        }
                        macro_rules! n {
                            () => {
                                (*(p as *const Two)).n
                            };
                        }
                        macro_rules! m {
                            () => {
                                (*(p as *const Two)).m
                            };
                        }
                        macro_rules! imm {
                            () => {
                                (*p).imm
                            };
                        }
                        macro_rules! simm {
                            () => {
                                (*p).imm as i64 as u64
                            };
                        }
                        macro_rules! ab {
                            () => {
                                (*(p as *const Two)).ab
                            };
                        }
                        macro_rules! v {
                            ($at:expr) => {
                                v128_load(&raw const x!($at) as *const v128)
                            };
                        }
                        macro_rules! setv {
                            ($v:expr) => {{
                                v128_store(&raw mut x!(ab!()) as *mut v128, $v);
                                next!()
                            }};
                        }
                        // the constant that the immediate is the address of
                        macro_rules! big {
                            () => {
                                *((*p).imm as u32 as usize as *const u64)
                            };
                        }
                        // the fields of the first form
                        macro_rules! wa {
                            () => {
                                (*(p as *const Wide)).a_imm as u8
                            };
                        }
                        macro_rules! wb {
                            () => {
                                (*(p as *const Wide)).b
                            };
                        }
                        macro_rules! wi {
                            () => {
                                (*(p as *const Wide)).a_imm >> 8
                            };
                        }
                        // the result is for the register a
                        macro_rules! set {
                            ($l:lifetime, $v:expr) => {{
                                x!(a!()) = $v;
                                break $l;
                            }};
                            ($v:expr) => {
                                set!('next, $v)
                            };
                        }
                        macro_rules! next {
                            () => {
                                break 'next
                            };
                        }
                        macro_rules! stop {
                            ($why:expr) => {
                                break 'run $why
                            };
                        }
                        macro_rules! flags {
                            ($kind:expr, $a:expr, $b:expr) => {{
                                fa = $a;
                                fb = $b;
                                (*FLAGS).kind = $kind;
                            }};
                        }
                        // the host address of an access that the TLB knows
                        macro_rules! host {
                            ($tag:ident, $va:expr, $size:expr) => {{
                                let va: u64 = $va;
                                let e = tlb.byte_add((va >> 7) as u32 as usize & (mmu::TLB_MASK << 5));
                                if (*e).$tag != va.wrapping_add($size - 1) >> 12 {
                                    stop!(R_TABLE);
                                }
                                (va as u32).wrapping_add((*e).addend)
                            }};
                        }
                        macro_rules! ld {
                            ($l:lifetime, $ty:ty, $va:expr, |$v:ident| $conv:expr) => {{
                                let h = host!(r, $va, core::mem::size_of::<$ty>() as u64);
                                let $v = (h as *const $ty).read_unaligned();
                                set!($l, $conv)
                            }};
                            ($ty:ty, $va:expr, |$v:ident| $conv:expr) => {
                                ld!('next, $ty, $va, |$v| $conv)
                            };
                        }
                        macro_rules! ldw {
                            ($ty:ty) => {{
                                let base = x!(b!());
                                let h = host!(r, base.wrapping_add(sx!(n!() as i16)), core::mem::size_of::<$ty>() as u64);
                                let v = (h as *const $ty).read_unaligned() as u64;
                                x!(b!()) = base.wrapping_add(sx!(m!() as i16));
                                set!(v)
                            }};
                        }
                        macro_rules! st {
                            ($l:lifetime, $ty:ty, $va:expr) => {{
                                let h = host!(w, $va, core::mem::size_of::<$ty>() as u64);
                                (h as *mut $ty).write_unaligned(x!(n!()) as $ty);
                                break $l
                            }};
                            ($ty:ty, $va:expr) => {
                                st!('next, $ty, $va)
                            };
                        }
                        macro_rules! stw {
                            ($ty:ty) => {{
                                let base = x!(a!());
                                let off = m!() as i16 as i32;
                                let va = base.wrapping_add(sx!(off & (b!() as i8 as i32)));
                                let h = host!(w, va, core::mem::size_of::<$ty>() as u64);
                                (h as *mut $ty).write_unaligned(x!(n!()) as $ty);
                                x!(a!()) = base.wrapping_add(sx!(off));
                                next!()
                            }};
                        }
                        // addresses: a register with an immediate, and with another register
                        macro_rules! at_imm {
                            () => {
                                x!(b!()).wrapping_add(simm!())
                            };
                        }
                        macro_rules! at_x {
                            () => {
                                x!(b!()).wrapping_add(x!(c!()) << (d!() & 3))
                            };
                        }
                        macro_rules! at_u {
                            () => {
                                x!(b!()).wrapping_add((w!(c!()) as u64) << (d!() & 3))
                            };
                        }
                        macro_rules! at_s {
                            () => {
                                x!(b!()).wrapping_add(sx!(w!(c!())) << (d!() & 3))
                            };
                        }
                        macro_rules! to_x {
                            () => {
                                x!(a!()).wrapping_add(x!(b!()) << (m!() & 3))
                            };
                        }
                        macro_rules! to_u {
                            () => {
                                x!(a!()).wrapping_add((w!(b!()) as u64) << (m!() & 3))
                            };
                        }
                        macro_rules! to_s {
                            () => {
                                x!(a!()).wrapping_add(sx!(w!(b!())) << (m!() & 3))
                            };
                        }
                        macro_rules! to_off {
                            () => {
                                x!(a!()).wrapping_add(sx!(m!() as i16))
                            };
                        }
                        // an operand with both shifts
                        macro_rules! field {
                            ($at:expr, $up:expr, $down:expr) => {
                                x!($at) << ($up & 63) >> ($down & 63)
                            };
                        }
                        macro_rules! sfield {
                            ($at:expr, $up:expr, $down:expr) => {
                                ((x!($at) << ($up & 63)) as i64 >> ($down & 63)) as u64
                            };
                        }
                        macro_rules! shifted {
                            () => {
                                field!(c!(), d!(), e!())
                            };
                        }
                        macro_rules! sshifted {
                            () => {
                                sfield!(c!(), d!(), e!())
                            };
                        }
                        // a condition as the bits of `cond_mask`
                        macro_rules! holds {
                            ($mask:expr) => {{
                                // (in this order, so that nothing here is the same for the whole loop
                                // and moves out of it, where it would run for each operation)
                                let m = $mask as u32;
                                let m = if fa == fb { m >> 1 } else { m };
                                let m = if (fa as i64) < fb as i64 { m >> 2 } else { m };
                                let m = if fa < fb { m >> 4 } else { m >> ((*FLAGS).kind & 4) };
                                m & 1 != 0
                            }};
                        }
                        macro_rules! near {
                            ($l:lifetime, $cond:expr) => {
                                if $cond {
                                    break 'near;
                                } else {
                                    break $l;
                                }
                            };
                        }
                        macro_rules! far {
                            ($cond:expr) => {
                                if $cond {
                                    break 'far (*PAGE).wrapping_add(simm!());
                                } else {
                                    next!()
                                }
                            };
                        }
                        // The common operations. $l: what to leave when it is done.
                        macro_rules! op {
                            (Ax, $l:lifetime) => {{
                                x!(wa!()) = x!(wb!()).wrapping_add(sx!(wi!()));
                                break $l;
                            }};
                            (Aw, $l:lifetime) => {{
                                x!(wa!()) = w!(wb!()).wrapping_add(wi!() as u32) as u64;
                                break $l;
                            }};
                            (C64, $l:lifetime) => {{
                                flags!(jit::F_SUB64, x!(wa!()), x!(wb!()).wrapping_add(sx!(wi!())));
                                break $l;
                            }};
                            (C32, $l:lifetime) => {{
                                flags!(jit::F_SUB32, sx!(w!(wa!())), sx!(w!(wb!()).wrapping_add(wi!() as u32)));
                                break $l;
                            }};
                            (Ubfm, $l:lifetime) => {
                                set!($l, field!(b!(), c!(), d!()))
                            };
                            (Ar, $l:lifetime) => {{
                                let e = e!();
                                let v = field!(c!(), d!(), e);
                                let not = (e >> 8) as i64 as u64;
                                set!($l, x!(b!()).wrapping_add((v ^ not).wrapping_sub(not)))
                            }};
                            (Ld8, $l:lifetime) => {
                                ld!($l, u8, at_imm!(), |v| v as u64)
                            };
                            (Ld32, $l:lifetime) => {
                                ld!($l, u32, at_imm!(), |v| v as u64)
                            };
                            (Ld64, $l:lifetime) => {
                                ld!($l, u64, at_imm!(), |v| v)
                            };
                            (St32, $l:lifetime) => {
                                st!($l, u32, to_off!())
                            };
                            (St64, $l:lifetime) => {
                                st!($l, u64, to_off!())
                            };
                            (Lp, $l:lifetime) => {{
                                let base = x!(b!());
                                let h = host!(r, base.wrapping_add(sx!(e!())), 16) as *const u64;
                                let (v, v2) = (h.read_unaligned(), h.add(1).read_unaligned());
                                x!(b!()) = base.wrapping_add(sx!(d!() as i8) << 3);
                                x!(c!()) = v2;
                                set!($l, v)
                            }};
                            (Sp, $l:lifetime) => {{
                                let base = x!(a!());
                                let b = b!() as i8 as i32;
                                let va = base.wrapping_add(sx!((b & !1) << 2));
                                let h = host!(w, va, 16) as *mut u64;
                                h.write_unaligned(x!(n!()));
                                h.add(1).write_unaligned(x!(m!()));
                                x!(a!()) = if b & 1 != 0 { va } else { base };
                                break $l;
                            }};
                            (Cz, $l:lifetime) => {
                                near!($l, (x!(a!()) << (b!() & 63) >> (o_c!() & 63) == 0) as u8 != o_d!())
                            };
                            (Be, $l:lifetime) => {
                                near!($l, (fa == fb) as u8 != a!())
                            };
                            (Bn, $l:lifetime) => {{
                                let sign = if (*FLAGS).kind == jit::F_SUB32 { 31 } else { 63 };
                                near!($l, (fa.wrapping_sub(fb) >> sign) as u8 & 1 != a!())
                            }};
                            (Bc, $l:lifetime) => {
                                near!($l, holds!(a!()))
                            };
                            (BNear, $l:lifetime) => {
                                break 'near
                            };
                            (Bl, $l:lifetime) => {{
                                x!(LR) = (*PAGE).wrapping_add((*(p as *const Two)).ab as u64);
                                break 'far (*PAGE).wrapping_add(simm!());
                            }};
                            (Br, $l:lifetime) => {
                                break 'far x!(a!())
                            };
                            (Blr, $l:lifetime) => {{
                                let t = x!(a!());
                                x!(LR) = (*PAGE).wrapping_add(imm!() as u32 as u64);
                                // for the JIT: a call of a small function becomes its instructions
                                *(&raw mut jit::CALLS as *mut (u32, u64)).byte_add((p as usize) << 1 & (jit::NCALLS - 1) << 4) = (p as u32, t);
                                break 'far t;
                            }};
                        }
                        // the last bytes of a jump in the page
                        macro_rules! o_c {
                            () => {
                                (*(p as *const Bytes)).e as u8
                            };
                        }
                        macro_rules! o_d {
                            () => {
                                (*(p as *const [u8; 8]))[7]
                            };
                        }
                        // operations that follow each other
                        macro_rules! seq {
                            ($n:expr; $($k:ident)+) => {{
                                ahead = kind_at(p.add($n));
                                seq!($($k)+)
                            }};
                            ($k:ident) => {
                                op!($k, 'next)
                            };
                            ($k:ident $($more:ident)+) => {{
                                'one: {
                                    op!($k, 'one)
                                }
                                p = p.add(1);
                                seq!($($more)+)
                            }};
                        }
                        macro_rules! bit {
                            () => {
                                *((REGS + a!() as u32) as usize as *const u8) & b!()
                            };
                        }
                        #[cfg(feature = "prof")]
                        crate::prof::ran(p, kind);
                        match kind {
                            kw::Fresh => stop!(R_FRESH),
                            kw::Table => stop!(R_TABLE),
                            kw::Jit => stop!(R_JIT),
                            kw::Ax => op!(Ax, 'next),
                            kw::Aw => op!(Aw, 'next),
                            kw::C64 => op!(C64, 'next),
                            kw::C32 => op!(C32, 'next),
                            kw::Ubfm => op!(Ubfm, 'next),
                            kw::Ar => op!(Ar, 'next),
                            kw::Ld8 => op!(Ld8, 'next),
                            kw::Ld32 => op!(Ld32, 'next),
                            kw::Ld64 => op!(Ld64, 'next),
                            kw::St32 => op!(St32, 'next),
                            kw::St64 => op!(St64, 'next),
                            kw::Lp => op!(Lp, 'next),
                            kw::Sp => op!(Sp, 'next),
                            kw::Cz => op!(Cz, 'next),
                            kw::Be => op!(Be, 'next),
                            kw::Bc => op!(Bc, 'next),
                            kw::BNear => op!(BNear, 'next),
                            kw::Bl => op!(Bl, 'next),
                            kw::Br => op!(Br, 'next),
                            kw::Blr => op!(Blr, 'next),
                            kw::MoviS => set!(simm!()),
                            kw::MoviZ => set!(imm!() as u32 as u64),
                            kw::MoviT => set!(big!()),
                            kw::MoviRot => set!(simm!().rotate_left(b!() as u32)),
                            kw::Movk64 => set!(x!(a!()) & !(0xffff << (b!() & 63)) | (imm!() as u32 as u64) << (b!() & 63)),
                            kw::Movk32 => set!((w!(a!()) & !(0xffff << (b!() & 31)) | (imm!() as u32) << (b!() & 31)) as u64),
                            kw::Adr => set!((*PAGE).wrapping_add(simm!())),
                            kw::SubsI64 => {
                                flags!(jit::F_SUB64, x!(b!()), simm!());
                                set!(fa.wrapping_sub(fb))
                            }
                            kw::SubsI32 => {
                                flags!(jit::F_SUB32, sx!(w!(b!())), simm!());
                                set!(fa.wrapping_sub(fb) as u32 as u64)
                            }
                            kw::AndIZ => set!((w!(b!()) & imm!() as u32) as u64),
                            kw::AndIS => set!(x!(b!()) & simm!()),
                            kw::AndIT => set!(x!(b!()) & big!()),
                            kw::OrrIT => set!(x!(b!()) | big!()),
                            kw::EorIT => set!(x!(b!()) ^ big!()),
                            kw::OrrI32 => set!((w!(b!()) | imm!() as u32) as u64),
                            kw::EorI32 => set!((w!(b!()) ^ imm!() as u32) as u64),
                            kw::TstIZ => {
                                flags!(jit::F_LOGIC64, (w!(b!()) & imm!() as u32) as u64, 0);
                                next!()
                            }
                            kw::TstIS => {
                                flags!(jit::F_LOGIC64, sx!(w!(b!()) & imm!() as u32), 0);
                                next!()
                            }
                            kw::AndsIS => {
                                flags!(jit::F_LOGIC64, sx!(w!(b!()) & imm!() as u32), 0);
                                set!(fa as u32 as u64)
                            }
                            kw::TstIT => {
                                flags!(jit::F_LOGIC64, x!(b!()) & big!(), 0);
                                next!()
                            }
                            kw::AndsIZ => {
                                flags!(jit::F_LOGIC64, (w!(b!()) & imm!() as u32) as u64, 0);
                                set!(fa)
                            }
                            kw::AndsIT => {
                                flags!(jit::F_LOGIC64, x!(b!()) & big!(), 0);
                                set!(fa)
                            }
                            kw::Sbfm64 => set!(sfield!(b!(), c!(), d!())),
                            kw::Sbfm32 => set!(sfield!(b!(), c!(), d!()) as u32 as u64),
                            kw::Sxtw => set!(sx!(w!(b!()))),
                            kw::Bfm64 => set!(x!(a!()) & !(!0 << (c!() & 63) >> (d!() & 63)) | field!(b!(), c!(), d!())),
                            kw::Bfm32 => set!((x!(a!()) & !(!0 << (c!() & 63) >> (d!() & 63)) | field!(b!(), c!(), d!())) as u32 as u64),
                            kw::RorI64 => set!(x!(b!()).rotate_right(imm!() as u32)),
                            kw::RorI32 => set!(w!(b!()).rotate_right(imm!() as u32) as u64),
                            kw::Add32 => set!(w!(n!()).wrapping_add(w!(m!())) as u64),
                            kw::Sub64 => set!(x!(n!()).wrapping_sub(x!(m!()))),
                            kw::Sub32 => set!(w!(n!()).wrapping_sub(w!(m!())) as u64),
                            kw::Adds64 => {
                                // The flags are the ones of a - -b, but not for 0, where they are the
                                // ones of a logical operation, and not if b has no other sign.
                                let b = x!(m!());
                                if b == 1 << 63 {
                                    stop!(R_TABLE);
                                }
                                let kind = if b == 0 { jit::F_LOGIC64 } else { jit::F_SUB64 };
                                flags!(kind, x!(n!()), b.wrapping_neg());
                                set!(fa.wrapping_sub(fb))
                            }
                            kw::Subs64 => {
                                flags!(jit::F_SUB64, x!(n!()), x!(m!()));
                                set!(fa.wrapping_sub(fb))
                            }
                            kw::Subs32 => {
                                flags!(jit::F_SUB32, sx!(w!(n!())), sx!(w!(m!())));
                                set!(fa.wrapping_sub(fb) as u32 as u64)
                            }
                            kw::And64 => set!(x!(n!()) & x!(m!())),
                            kw::And32 => set!((w!(n!()) & w!(m!())) as u64),
                            kw::Orr64 => set!(x!(n!()) | x!(m!())),
                            kw::Orr32 => set!((w!(n!()) | w!(m!())) as u64),
                            kw::Eor64 => set!(x!(n!()) ^ x!(m!())),
                            kw::Eor32 => set!((w!(n!()) ^ w!(m!())) as u64),
                            kw::Bic64 => set!(x!(n!()) & !x!(m!())),
                            kw::Bic32 => set!((w!(n!()) & !w!(m!())) as u64),
                            kw::Orn64 => set!(x!(n!()) | !x!(m!())),
                            kw::Orn32 => set!((w!(n!()) | !w!(m!())) as u64),
                            kw::Ands64 => {
                                flags!(jit::F_LOGIC64, x!(n!()) & x!(m!()), 0);
                                set!(fa)
                            }
                            kw::Ands32 => {
                                flags!(jit::F_LOGIC64, sx!(w!(n!()) & w!(m!())), 0);
                                set!(fa as u32 as u64)
                            }
                            kw::Bics64 => {
                                flags!(jit::F_LOGIC64, x!(n!()) & !x!(m!()), 0);
                                set!(fa)
                            }
                            kw::Tst64 => {
                                flags!(jit::F_LOGIC64, x!(n!()) & x!(m!()), 0);
                                next!()
                            }
                            kw::Tst32 => {
                                flags!(jit::F_LOGIC64, sx!(w!(n!()) & w!(m!())), 0);
                                next!()
                            }
                            kw::Add32Sh => set!((x!(b!()) as u32).wrapping_add(shifted!() as u32) as u64),
                            kw::Sub32Sh => set!((x!(b!()) as u32).wrapping_sub(shifted!() as u32) as u64),
                            kw::Neg64Sh => set!(shifted!().wrapping_neg()),
                            kw::And64Sh => set!(x!(b!()) & shifted!()),
                            kw::And32Sh => set!((x!(b!()) & shifted!()) as u32 as u64),
                            kw::Orr64Sh => set!(x!(b!()) | shifted!()),
                            kw::Orr32Sh => set!((x!(b!()) | shifted!()) as u32 as u64),
                            kw::Eor64Sh => set!(x!(b!()) ^ shifted!()),
                            kw::Eor32Sh => set!((x!(b!()) ^ shifted!()) as u32 as u64),
                            kw::Cmp64Sh => {
                                flags!(jit::F_SUB64, x!(b!()) & !sx!(e!() >> 8), shifted!());
                                next!()
                            }
                            kw::Cmp32Sh => {
                                flags!(jit::F_SUB32, sx!(w!(b!())) & !sx!(e!() >> 8), sx!(shifted!()));
                                next!()
                            }
                            kw::Add64Sa => set!(x!(b!()).wrapping_add(sshifted!())),
                            kw::Sub64Sa => set!(x!(b!()).wrapping_sub(sshifted!())),
                            kw::Cmp64Sa => {
                                flags!(jit::F_SUB64, x!(b!()), sshifted!());
                                next!()
                            }
                            kw::Eor64Ro => set!(x!(b!()) ^ x!(c!()).rotate_right(d!() as u32)),
                            kw::Eor32Ro => set!((w!(b!()) ^ w!(c!()).rotate_right(d!() as u32)) as u64),
                            kw::Csel64 => set!(if holds!(b!()) { x!(n!()) } else { x!(m!()) }),
                            kw::Csel32 => set!(if holds!(b!()) { w!(n!()) as u64 } else { w!(m!()) as u64 }),
                            kw::Csinc64 => set!(if holds!(b!()) { x!(n!()) } else { x!(m!()).wrapping_add(1) }),
                            kw::Csinc32 => set!(if holds!(b!()) { w!(n!()) as u64 } else { w!(m!()).wrapping_add(1) as u64 }),
                            kw::Csinv64 => set!(if holds!(b!()) { x!(n!()) } else { !x!(m!()) }),
                            kw::Csinv32 => set!(if holds!(b!()) { w!(n!()) as u64 } else { !w!(m!()) as u64 }),
                            kw::Csneg64 => set!(if holds!(b!()) { x!(n!()) } else { x!(m!()).wrapping_neg() }),
                            kw::Csneg32 => set!(if holds!(b!()) { w!(n!()) as u64 } else { w!(m!()).wrapping_neg() as u64 }),
                            kw::Cset => set!(holds!(b!()) as u64),
                            kw::Ccmp64 | kw::Ccmp32 | kw::CcmpI => {
                                // if the condition does not hold, the flags are the ones of the instruction
                                let mut m = m!() as usize;
                                if holds!(b!()) {
                                    match kind {
                                        kw::Ccmp64 => flags!(jit::F_SUB64, x!(a!()), x!(n!())),
                                        kw::Ccmp32 => flags!(jit::F_SUB32, sx!(w!(a!())), sx!(w!(n!()))),
                                        _ if m & 128 == 0 => flags!(jit::F_SUB64, x!(a!()), sx!(n!() as i16)),
                                        _ => flags!(jit::F_SUB32, sx!(w!(a!())), sx!(n!() as i16)),
                                    }
                                } else {
                                    m &= 0x78;
                                    let at = |t: usize| *((&raw const NZ[t] as *const u64).byte_add(m));
                                    fa = at(0);
                                    fb = at(1);
                                    (*FLAGS).kind = at(2) as u32;
                                }
                                next!()
                            }
                            kw::Lsl64 => set!(x!(n!()) << (x!(m!()) & 63)),
                            kw::Lsl32 => set!((w!(n!()) << (w!(m!()) & 31)) as u64),
                            kw::Lsr64 => set!(x!(n!()) >> (x!(m!()) & 63)),
                            kw::Lsr32 => set!((w!(n!()) >> (w!(m!()) & 31)) as u64),
                            kw::Asr64 => set!((x!(n!()) as i64 >> (x!(m!()) & 63)) as u64),
                            kw::Asr32 => set!((w!(n!()) as i32 >> (w!(m!()) & 31)) as u32 as u64),
                            kw::Udiv64 => set!(x!(n!()).checked_div(x!(m!())).unwrap_or(0)),
                            kw::Udiv32 => set!(w!(n!()).checked_div(w!(m!())).unwrap_or(0) as u64),
                            kw::Sdiv64 => set!({
                                let b = x!(m!()) as i64;
                                if b == 0 { 0 } else { (x!(n!()) as i64).wrapping_div(b) as u64 }
                            }),
                            kw::Sdiv32 => set!({
                                let b = w!(m!()) as i32;
                                if b == 0 { 0 } else { (w!(n!()) as i32).wrapping_div(b) as u32 as u64 }
                            }),
                            kw::Rev64 => set!(x!(n!()).swap_bytes()),
                            kw::Rev32 => set!(w!(n!()).swap_bytes() as u64),
                            kw::Clz64 => set!(x!(n!()).leading_zeros() as u64),
                            kw::Clz32 => set!(w!(n!()).leading_zeros() as u64),
                            kw::Rbit64 => set!(x!(n!()).reverse_bits()),
                            kw::Rbit32 => set!(w!(n!()).reverse_bits() as u64),
                            kw::Madd64 => set!(x!(m!()).wrapping_add(x!(b!()).wrapping_mul(x!(n!())))),
                            kw::Madd32 => set!(w!(m!()).wrapping_add(w!(b!()).wrapping_mul(w!(n!()))) as u64),
                            kw::Msub64 => set!(x!(m!()).wrapping_sub(x!(b!()).wrapping_mul(x!(n!())))),
                            kw::Msub32 => set!(w!(m!()).wrapping_sub(w!(b!()).wrapping_mul(w!(n!()))) as u64),
                            kw::Smaddl => set!(x!(m!()).wrapping_add(sx!(w!(b!())).wrapping_mul(sx!(w!(n!()))))),
                            kw::Umaddl => set!(x!(m!()).wrapping_add(w!(b!()) as u64 * w!(n!()) as u64)),
                            kw::Umulh | kw::Smulh => {
                                let (x, y) = (x!(b!()), x!(n!()));
                                let mut v = umulh(x, y);
                                if kind == kw::Smulh {
                                    v = v.wrapping_sub((x as i64 >> 63) as u64 & y).wrapping_sub((y as i64 >> 63) as u64 & x);
                                }
                                set!(v)
                            }
                            kw::Ld16 => ld!(u16, at_imm!(), |v| v as u64),
                            kw::Ls8x => ld!(i8, at_imm!(), |v| v as i64 as u64),
                            kw::Ls16x => ld!(i16, at_imm!(), |v| v as i64 as u64),
                            kw::Ls32x => ld!(i32, at_imm!(), |v| v as i64 as u64),
                            kw::Ls8w => ld!(i8, at_imm!(), |v| v as i32 as u32 as u64),
                            kw::Ls16w => ld!(i16, at_imm!(), |v| v as i32 as u32 as u64),
                            kw::Ld8W => ldw!(u8),
                            kw::Ld16W => ldw!(u16),
                            kw::Ld32W => ldw!(u32),
                            kw::Ld64W => ldw!(u64),
                            kw::Ld8Rx => ld!(u8, at_x!(), |v| v as u64),
                            kw::Ld16Rx => ld!(u16, at_x!(), |v| v as u64),
                            kw::Ld32Rx => ld!(u32, at_x!(), |v| v as u64),
                            kw::Ld64Rx => ld!(u64, at_x!(), |v| v),
                            kw::Ld8Ru => ld!(u8, at_u!(), |v| v as u64),
                            kw::Ld16Ru => ld!(u16, at_u!(), |v| v as u64),
                            kw::Ld32Ru => ld!(u32, at_u!(), |v| v as u64),
                            kw::Ld64Ru => ld!(u64, at_u!(), |v| v),
                            kw::Ld8Rs => ld!(u8, at_s!(), |v| v as u64),
                            kw::Ld16Rs => ld!(u16, at_s!(), |v| v as u64),
                            kw::Ld32Rs => ld!(u32, at_s!(), |v| v as u64),
                            kw::Ld64Rs => ld!(u64, at_s!(), |v| v),
                            kw::LdsR => {
                                let how = d!() as u32;
                                let i = x!(c!());
                                let i = if how & 0x18 == 0 { i } else { i as u32 as u64 };
                                let i = if how & 0x10 == 0 { i } else { sx!(i) };
                                let va = x!(b!()).wrapping_add(i << (if how & 4 != 0 { how & 3 } else { 0 }));
                                let v = match how & 3 {
                                    0 => (host!(r, va, 1) as *const i8).read() as i32,
                                    1 => (host!(r, va, 2) as *const i16).read_unaligned() as i32,
                                    _ => (host!(r, va, 4) as *const i32).read_unaligned(),
                                };
                                set!(if how & 32 != 0 { v as u32 as u64 } else { sx!(v) })
                            }
                            kw::Cas => {
                                // (a write access also if the comparison fails)
                                let size = m!() as u32;
                                let h = host!(w, x!(a!()), size as u64);
                                if h & (size - 1) != 0 {
                                    stop!(R_TABLE);
                                }
                                let want = x!(b!());
                                if size == 8 {
                                    let old = *(h as *const u64);
                                    if old == want {
                                        *(h as *mut u64) = x!(n!());
                                    }
                                    x!(b!()) = old;
                                } else {
                                    let old = *(h as *const u32);
                                    if old == want as u32 {
                                        *(h as *mut u32) = w!(n!());
                                    }
                                    x!(b!()) = old as u64;
                                }
                                next!()
                            }
                            kw::Atom => {
                                let size = m!() as u32 & 15;
                                let h = host!(w, x!(a!()), size as u64);
                                if h & (size - 1) != 0 {
                                    stop!(R_TABLE);
                                }
                                let v = x!(n!());
                                let old = if size == 8 { *(h as *const u64) } else { *(h as *const u32) as u64 };
                                let new = match m!() >> 4 {
                                    0 => old.wrapping_add(v),
                                    1 => old & !v,
                                    2 => old ^ v,
                                    3 => old | v,
                                    _ => v,
                                };
                                if size == 8 {
                                    *(h as *mut u64) = new;
                                } else {
                                    *(h as *mut u32) = new as u32;
                                }
                                // (31 is XZR here)
                                if b!() != 31 * 8 {
                                    x!(b!()) = old;
                                }
                                next!()
                            }
                            kw::Zva => {
                                let h = host!(w, x!(a!()) & !63, 64) as *mut v128;
                                let zero = v128_load((VZERO_AT as usize) as *const v128);
                                v128_store(h, zero);
                                v128_store(h.add(1), zero);
                                v128_store(h.add(2), zero);
                                v128_store(h.add(3), zero);
                                next!()
                            }
                            kw::St8 => st!(u8, to_off!()),
                            kw::St16 => st!(u16, to_off!()),
                            kw::St8W => stw!(u8),
                            kw::St16W => stw!(u16),
                            kw::St32W => stw!(u32),
                            kw::St64W => stw!(u64),
                            kw::St8Rx => st!(u8, to_x!()),
                            kw::St16Rx => st!(u16, to_x!()),
                            kw::St32Rx => st!(u32, to_x!()),
                            kw::St64Rx => st!(u64, to_x!()),
                            kw::St8Ru => st!(u8, to_u!()),
                            kw::St16Ru => st!(u16, to_u!()),
                            kw::St32Ru => st!(u32, to_u!()),
                            kw::St64Ru => st!(u64, to_u!()),
                            kw::St8Rs => st!(u8, to_s!()),
                            kw::St16Rs => st!(u16, to_s!()),
                            kw::St32Rs => st!(u32, to_s!()),
                            kw::St64Rs => st!(u64, to_s!()),
                            kw::Ldp32 => {
                                let h = host!(r, x!(b!()).wrapping_add(sx!(e!())), 8) as *const u32;
                                let v = h.read_unaligned();
                                x!(c!()) = h.add(1).read_unaligned() as u64;
                                set!(v as u64)
                            }
                            kw::Stp32 => {
                                let h = host!(w, x!(a!()).wrapping_add(sx!(b!() as i8 as i32 * 4)), 8) as *mut u32;
                                h.write_unaligned(w!(n!()));
                                h.add(1).write_unaligned(w!(m!()));
                                next!()
                            }
                            kw::VLdS | kw::VLdD => {
                                let h = if kind == kw::VLdS {
                                    (host!(r, to_off!(), 4) as *const u32).read_unaligned() as u64
                                } else {
                                    (host!(r, to_off!(), 8) as *const u64).read_unaligned()
                                };
                                let at = &raw mut x!(n!());
                                *at = h;
                                *at.add(1) = 0;
                                next!()
                            }
                            kw::VLdQ => {
                                let h = host!(r, to_off!(), 16) as *const v128;
                                v128_store(&raw mut x!(n!()) as *mut v128, v128_load(h));
                                next!()
                            }
                            kw::VStQ => {
                                let h = host!(w, to_off!(), 16) as *mut v128;
                                v128_store(h, v128_load(&raw const x!(n!()) as *const v128));
                                next!()
                            }
                            kw::VLdpQ => {
                                let h = host!(r, x!(a!()).wrapping_add(sx!(b!() as i8 as i32 * 16)), 32) as *const v128;
                                v128_store(&raw mut x!(n!()) as *mut v128, v128_load(h));
                                v128_store(&raw mut x!(m!()) as *mut v128, v128_load(h.add(1)));
                                next!()
                            }
                            kw::VStpQ => {
                                let h = host!(w, x!(a!()).wrapping_add(sx!(b!() as i8 as i32 * 16)), 32) as *mut v128;
                                v128_store(h, v128_load(&raw const x!(n!()) as *const v128));
                                v128_store(h.add(1), v128_load(&raw const x!(m!()) as *const v128));
                                next!()
                            }
                            kw::VLdQW => {
                                let base = x!(a!());
                                let off = m!() as i16 as i32;
                                let h = host!(r, base.wrapping_add(sx!(off & (b!() as i8 as i32))), 16) as *const v128;
                                v128_store(&raw mut x!(n!()) as *mut v128, v128_load(h));
                                x!(a!()) = base.wrapping_add(sx!(off));
                                next!()
                            }
                            kw::VStQW => {
                                let base = x!(a!());
                                let off = m!() as i16 as i32;
                                let h = host!(w, base.wrapping_add(sx!(off & (b!() as i8 as i32))), 16) as *mut v128;
                                v128_store(h, v128_load(&raw const x!(n!()) as *const v128));
                                x!(a!()) = base.wrapping_add(sx!(off));
                                next!()
                            }
                            kw::VLdQR => {
                                let h = host!(r, x!(a!()).wrapping_add(x!(b!()) << (m!() & 7)), 16) as *const v128;
                                v128_store(&raw mut x!(n!()) as *mut v128, v128_load(h));
                                next!()
                            }
                            kw::VStQR => {
                                let h = host!(w, x!(a!()).wrapping_add(x!(b!()) << (m!() & 7)), 16) as *mut v128;
                                v128_store(h, v128_load(&raw const x!(n!()) as *const v128));
                                next!()
                            }
                            kw::VMovD | kw::VMovS => {
                                let v = x!(m!());
                                let at = &raw mut x!(ab!());
                                *at = if kind == kw::VMovD { v } else { v as u32 as u64 };
                                *at.add(1) = 0;
                                next!()
                            }
                            kw::VIns64 => {
                                x!(ab!()) = x!(m!());
                                next!()
                            }
                            kw::VConst => setv!(u32x4_splat(imm!() as u32)),
                            kw::VConstD => {
                                let at = &raw mut x!(ab!());
                                *at = imm!() as u32 as u64 * 0x1_0000_0001;
                                *at.add(1) = 0;
                                next!()
                            }
                            kw::VDupB => setv!(u8x16_splat(w!(m!()) as u8)),
                            kw::VOrr => setv!(v128_or(v!(n!()), v!(m!()))),
                            kw::VEor => setv!(v128_xor(v!(n!()), v!(m!()))),
                            kw::VAnd => setv!(v128_and(v!(n!()), v!(m!()))),
                            kw::VBit => setv!(v128_bitselect(v!(n!()), v!(ab!()), v!(m!()))),
                            kw::VCmeqB => setv!(u8x16_eq(v!(n!()), v!(m!()))),
                            kw::VCmhsB => setv!(u8x16_ge(v!(n!()), v!(m!()))),
                            kw::VUmaxpB | kw::VUminpB => {
                                let (n, m) = (v!(n!()), v!(m!()));
                                let one = i8x16_shuffle::<0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30>(n, m);
                                let two = i8x16_shuffle::<1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31>(n, m);
                                if kind == kw::VUmaxpB {
                                    setv!(u8x16_max(one, two))
                                } else {
                                    setv!(u8x16_min(one, two))
                                }
                            }
                            kw::VAddS => setv!(i32x4_add(v!(n!()), v!(m!()))),
                            kw::VAddD => setv!(i64x2_add(v!(n!()), v!(m!()))),
                            kw::VShrn => {
                                let v = u16x8_shr(v!(n!()), m!() as u32);
                                setv!(i8x16_shuffle::<0, 2, 4, 6, 8, 10, 12, 14, 16, 16, 16, 16, 16, 16, 16, 16>(v, u64x2_splat(0)))
                            }
                            kw::Bn => op!(Bn, 'next),
                            kw::Next => {
                                // (it does not count)
                                acc = acc.wrapping_add(8);
                                break 'far (*PAGE).wrapping_add(4096);
                            }
                            kw::BFar => far!(true),
                            kw::Cbz64Far => far!(x!(a!()) == 0),
                            kw::Cbz32Far => far!(w!(a!()) == 0),
                            kw::Cbnz64Far => far!(x!(a!()) != 0),
                            kw::Cbnz32Far => far!(w!(a!()) != 0),
                            kw::TbzFar => far!(bit!() == 0),
                            kw::TbnzFar => far!(bit!() != 0),
                            kw::BcFar => far!(holds!(a!())),
                            _ => {
                                macro_rules! arms {
                                    ($($s:ident: $n:literal $($k:ident)+,)*) => {
                                        match kind {
                                            $(ks::$s => seq!($n; $($k)+),)*
                                            _ => stop!(R_TABLE),
                                        }
                                    };
                                }
                                sequences!(arms)
                            }
                        }
                    };
                }
                // a jump in the page: the operation in front of the target
                let off = (*(p as *const Two)).n as i16 as i32;
                acc = acc.wrapping_add(off as u32);
                p = p.wrapping_byte_offset(off as isize);
                if acc.wrapping_sub(p as u32) as i32 > 8 {
                    ahead = kind_at(p.add(1));
                    break 'next;
                }
                p = p.wrapping_add(1);
                break 'run R_BUDGET;
            };
            // A jump to anywhere: the code TLB knows the page if `run` was there before. Its tag
            // is the address of the page, so one comparison also checks the alignment.
            let e: *const CodeEntry = (*mmu::XTLB).byte_add((t >> 7) as u32 as usize & (mmu::XTLB_MASK << 5));
            let left = acc.wrapping_sub(p as u32).wrapping_sub(8);
            if (*e).tag != t & !0xffc || left as i32 <= 0 {
                ST_PC = t;
                acc = acc.wrapping_sub(8);
                break 'run R_FAR;
            }
            *PAGE = (*e).tag;
            p = (*e).ops.byte_add((t as u32 as usize & 0xffc) * 2);
            acc = left.wrapping_add(p as u32);
            // an entry for the JIT
            *(*e).marks.add(t as u32 as usize >> 2 & 0x3ff) = 1;
            ahead = kind_at(p);
            p = p.wrapping_sub(1);
        }
        p = p.wrapping_add(1);
        kind = ahead;
    };
    ST_P = p as *mut Uop;
    ST_ACC = acc;
    ((*FLAGS).a, (*FLAGS).b) = (fa, fb);
    why
}
const LR: u32 = 30 * 8;
const TPIDR: u32 = 272;
