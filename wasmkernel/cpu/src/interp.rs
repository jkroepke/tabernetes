// SPDX-License-Identifier: MIT
//! The interpreter: the decoder of the A64 instruction classes and the loop
//! that runs them.

use crate::mmu::{self, TlbEntry};
use crate::sys::BITMASK;
use crate::{fp, jit, pages, simd, sys, Regs, ACC_EXEC, EV_ALIGN, EV_BRK, EV_BUDGET, EV_FAULT, EV_PENDING, EV_STEP, EV_SYSCALL, EV_UNDEF, INFO};

/// What an instruction is. Fields are read from the instruction word when it
/// runs: they are at fixed places in A64.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u16)]
#[rustfmt::skip]
pub enum Op {
    /// not decoded yet
    Fresh,
    /// the entry of a compiled block
    Jit,
    Udf,
    Adr, Adrp,
    AddI32, AddsI32, SubI32, SubsI32, AddI64, AddsI64, SubI64, SubsI64,
    AndI32, OrrI32, EorI32, AndsI32, AndI64, OrrI64, EorI64, AndsI64,
    Movn32, Movz32, Movk32, Movn64, Movz64, Movk64,
    Sbfm32, Bfm32, Ubfm32, Sbfm64, Bfm64, Ubfm64,
    Extr32, Extr64,
    B, Bl, Cbz32, Cbnz32, Cbz64, Cbnz64, Tbz, Tbnz, Bcond,
    Br, Blr, Ret,
    Svc, Brk, Nop, Clrex, Mrs, Msr, SysOp,
    And32, Bic32, Orr32, Orn32, Eor32, Eon32, Ands32, Bics32,
    And64, Bic64, Orr64, Orn64, Eor64, Eon64, Ands64, Bics64,
    AddR32, AddsR32, SubR32, SubsR32, AddR64, AddsR64, SubR64, SubsR64,
    AddX32, AddsX32, SubX32, SubsX32, AddX64, AddsX64, SubX64, SubsX64,
    Adc32, Adcs32, Sbc32, Sbcs32, Adc64, Adcs64, Sbc64, Sbcs64,
    CcmR32, CcmR64, CcmI32, CcmI64,
    Csel32, Csinc32, Csinv32, Csneg32, Csel64, Csinc64, Csinv64, Csneg64,
    Udiv32, Sdiv32, Lslv32, Lsrv32, Asrv32, Rorv32,
    Udiv64, Sdiv64, Lslv64, Lsrv64, Asrv64, Rorv64,
    Crc32,
    Rbit32, Rev16_32, Rev32, Clz32, Cls32,
    Rbit64, Rev16_64, Rev32_64, Rev64, Clz64, Cls64,
    Madd32, Msub32, Madd64, Msub64, Smaddl, Smsubl, Smulh, Umaddl, Umsubl, Umulh,
    St8U, St16U, St32U, St64U, Ld8U, Ld16U, Ld32U, Ld64U, Ls8xU, Ls16xU, Ls32xU, Ls8wU, Ls16wU,
    St8N, St16N, St32N, St64N, Ld8N, Ld16N, Ld32N, Ld64N, Ls8xN, Ls16xN, Ls32xN, Ls8wN, Ls16wN,
    St8Po, St16Po, St32Po, St64Po, Ld8Po, Ld16Po, Ld32Po, Ld64Po, Ls8xPo, Ls16xPo, Ls32xPo, Ls8wPo, Ls16wPo,
    St8Pr, St16Pr, St32Pr, St64Pr, Ld8Pr, Ld16Pr, Ld32Pr, Ld64Pr, Ls8xPr, Ls16xPr, Ls32xPr, Ls8wPr, Ls16wPr,
    St8R, St16R, St32R, St64R, Ld8R, Ld16R, Ld32R, Ld64R, Ls8xR, Ls16xR, Ls32xR, Ls8wR, Ls16wR,
    LdLit32, LdLit64, LdLitSw,
    Stp32Off, Stp32Post, Stp32Pre, Ldp32Off, Ldp32Post, Ldp32Pre,
    Stp64Off, Stp64Post, Stp64Pre, Ldp64Off, Ldp64Post, Ldp64Pre,
    LdpswOff, LdpswPost, LdpswPre,
    Ldxr, Stxr, Ldxp, Stxp, Ldar, Stlr, Cas, Casp, Atomic, Fjcvtzs,
    /// FP and SIMD loads and stores
    VU, VN, VPo, VPr, VR, VLit, VPairOff, VPairPost, VPairPre, VStruct,
    Fcmp, Fccmp, Fcsel,
    /// every other FP and SIMD instruction
    Simd,
}

#[inline(always)]
fn op_at(base: Op, i: u32) -> Op {
    // the callers keep base + i inside the enum
    unsafe { core::mem::transmute::<u16, Op>(base as u16 + i as u16) }
}

pub fn decode(insn: u32) -> Op {
    match (insn >> 25) & 15 {
        8 | 9 => dec_dpimm(insn),
        10 | 11 => dec_branch(insn),
        4 | 6 | 12 | 14 => dec_ldst(insn),
        5 | 13 => dec_dpreg(insn),
        7 | 15 => dec_fpsimd(insn),
        _ => Op::Udf,
    }
}

fn dec_dpimm(insn: u32) -> Op {
    let sf = insn >> 31;
    match (insn >> 23) & 7 {
        0 | 1 => {
            if sf == 0 {
                Op::Adr
            } else {
                Op::Adrp
            }
        }
        2 => op_at(Op::AddI32, insn >> 29),
        4 => {
            if (sf == 0 && insn & (1 << 22) != 0) || unsafe { BITMASK[((insn >> 10) & 0x1fff) as usize] } == 0 {
                Op::Udf
            } else {
                op_at(Op::AndI32, insn >> 29)
            }
        }
        5 => {
            let opc = (insn >> 29) & 3;
            if opc == 1 || (sf == 0 && insn & (1 << 22) != 0) {
                Op::Udf
            } else {
                op_at(Op::Movn32, sf * 3 + if opc == 0 { 0 } else { opc - 1 })
            }
        }
        6 => {
            let opc = (insn >> 29) & 3;
            if opc == 3 || (insn >> 22) & 1 != sf || (sf == 0 && insn & 0x0020_8000 != 0) {
                Op::Udf
            } else {
                op_at(Op::Sbfm32, sf * 3 + opc)
            }
        }
        7 => {
            if insn & 0x6020_0000 != 0 || (insn >> 22) & 1 != sf || (sf == 0 && insn & 0x8000 != 0) {
                Op::Udf
            } else {
                op_at(Op::Extr32, sf)
            }
        }
        _ => Op::Udf,
    }
}

fn dec_branch(insn: u32) -> Op {
    if insn & 0x7c00_0000 == 0x1400_0000 {
        return if insn >> 31 == 0 { Op::B } else { Op::Bl };
    }
    if insn & 0x7e00_0000 == 0x3400_0000 {
        return op_at(Op::Cbz32, (insn >> 31) * 2 + ((insn >> 24) & 1));
    }
    if insn & 0x7e00_0000 == 0x3600_0000 {
        return op_at(Op::Tbz, (insn >> 24) & 1);
    }
    if insn & 0xff00_0010 == 0x5400_0000 {
        return Op::Bcond;
    }
    if insn & 0xffe0_001f == 0xd400_0001 {
        return Op::Svc;
    }
    if insn & 0xffe0_001f == 0xd420_0000 {
        return Op::Brk;
    }
    if insn & 0xffc0_0000 == 0xd500_0000 {
        let l = (insn >> 21) & 1;
        let op0 = (insn >> 19) & 3;
        let crn = (insn >> 12) & 15;
        let rt = insn & 31;
        if op0 == 0 {
            if l == 0 && crn == 2 && rt == 31 && (insn >> 16) & 7 == 3 {
                return Op::Nop; // hints: NOP, YIELD, WFE, WFI, SEV, PAC and BTI in the NOP space, ...
            }
            if l == 0 && crn == 3 && rt == 31 && (insn >> 16) & 7 == 3 {
                return match (insn >> 5) & 7 {
                    2 => Op::Clrex,
                    4..=7 => Op::Nop, // DSB, DMB, ISB, SB
                    _ => Op::Udf,
                };
            }
            return Op::Udf;
        }
        if op0 == 1 {
            return Op::SysOp;
        }
        return if l == 1 { Op::Mrs } else { Op::Msr };
    }
    match insn & 0xffff_fc1f {
        0xd61f_0000 => Op::Br,
        0xd63f_0000 => Op::Blr,
        0xd65f_0000 => Op::Ret,
        _ => Op::Udf,
    }
}

fn dec_dpreg(insn: u32) -> Op {
    let sf = insn >> 31;
    if insn & (1 << 28) == 0 {
        if insn & (1 << 24) == 0 {
            if sf == 0 && insn & 0x8000 != 0 {
                return Op::Udf;
            }
            return op_at(Op::And32, sf * 8 + ((insn >> 29) & 3) * 2 + ((insn >> 21) & 1));
        }
        if insn & (1 << 21) == 0 {
            if (insn >> 22) & 3 == 3 || (sf == 0 && insn & 0x8000 != 0) {
                return Op::Udf;
            }
            return op_at(Op::AddR32, insn >> 29);
        }
        if (insn >> 22) & 3 != 0 || (insn >> 10) & 7 > 4 {
            return Op::Udf;
        }
        return op_at(Op::AddX32, insn >> 29);
    }
    match (insn >> 21) & 15 {
        0 => {
            if (insn >> 10) & 63 != 0 {
                Op::Udf
            } else {
                op_at(Op::Adc32, insn >> 29)
            }
        }
        2 => {
            if insn & 0x2000_0410 != 0x2000_0000 {
                Op::Udf
            } else {
                op_at(Op::CcmR32, ((insn >> 11) & 1) * 2 + sf)
            }
        }
        4 => {
            if insn & 0x2000_0800 != 0 {
                Op::Udf
            } else {
                op_at(Op::Csel32, sf * 4 + ((insn >> 30) & 1) * 2 + ((insn >> 10) & 1))
            }
        }
        6 => {
            if insn & (1 << 29) != 0 {
                return Op::Udf;
            }
            let opcode = (insn >> 10) & 63;
            if insn & (1 << 30) == 0 {
                match opcode {
                    2 | 3 => op_at(Op::Udiv32, sf * 6 + opcode - 2),
                    8..=11 => op_at(Op::Lslv32, sf * 6 + opcode - 8),
                    16..=23 => {
                        // CRC32[C]{B,H,W,X}: sf only with X
                        if (sf == 1) != (opcode & 3 == 3) {
                            Op::Udf
                        } else {
                            Op::Crc32
                        }
                    }
                    _ => Op::Udf,
                }
            } else {
                if (insn >> 16) & 31 != 0 {
                    return Op::Udf;
                }
                match (sf, opcode) {
                    (0, 0) => Op::Rbit32,
                    (0, 1) => Op::Rev16_32,
                    (0, 2) => Op::Rev32,
                    (0, 4) => Op::Clz32,
                    (0, 5) => Op::Cls32,
                    (1, 0) => Op::Rbit64,
                    (1, 1) => Op::Rev16_64,
                    (1, 2) => Op::Rev32_64,
                    (1, 3) => Op::Rev64,
                    (1, 4) => Op::Clz64,
                    (1, 5) => Op::Cls64,
                    _ => Op::Udf,
                }
            }
        }
        8..=15 => {
            if insn & 0x6000_0000 != 0 {
                return Op::Udf;
            }
            let o0 = (insn >> 15) & 1;
            match (sf, (insn >> 21) & 7, o0) {
                (0, 0, 0) => Op::Madd32,
                (0, 0, 1) => Op::Msub32,
                (1, 0, 0) => Op::Madd64,
                (1, 0, 1) => Op::Msub64,
                (1, 1, 0) => Op::Smaddl,
                (1, 1, 1) => Op::Smsubl,
                (1, 2, 0) => Op::Smulh,
                (1, 5, 0) => Op::Umaddl,
                (1, 5, 1) => Op::Umsubl,
                (1, 6, 0) => Op::Umulh,
                _ => Op::Udf,
            }
        }
        _ => Op::Udf,
    }
}

fn dec_ldst(insn: u32) -> Op {
    let size = insn >> 30;
    let v = (insn >> 26) & 1;
    let opc = (insn >> 22) & 3;
    match (insn >> 28) & 3 {
        0 => {
            if v == 1 {
                // AdvSIMD load/store of structures
                return if insn >> 31 == 0 { Op::VStruct } else { Op::Udf };
            }
            if insn & (1 << 24) != 0 {
                // LDAPUR, STLUR (RCPC2): size 011001 opc 0 imm9 00 Rn Rt
                if insn & 0x0020_0c00 != 0 {
                    return Op::Udf;
                }
                return match ldst_kind(size, opc) {
                    Some(k) => op_at(Op::St8N, k),
                    None => Op::Udf,
                };
            }
            let o2 = (insn >> 23) & 1;
            let l = (insn >> 22) & 1;
            let o1 = (insn >> 21) & 1;
            let rt2 = (insn >> 10) & 31;
            let rs = (insn >> 16) & 31;
            let o0 = (insn >> 15) & 1;
            // registers that an instruction does not use must be 31
            match (o2, o1) {
                (0, 0) => {
                    if l == 1 {
                        Op::Ldxr
                    } else {
                        Op::Stxr
                    }
                }
                (0, 1) => {
                    if size >= 2 {
                        if l == 1 {
                            Op::Ldxp
                        } else {
                            Op::Stxp
                        }
                    } else if rt2 == 31 && insn & 1 == 0 && (insn >> 16) & 1 == 0 {
                        Op::Casp
                    } else {
                        Op::Udf
                    }
                }
                (1, 0) => {
                    // LDLAR and STLLR (o0 = 0) are not there
                    if o0 == 0 || rs != 31 || rt2 != 31 {
                        Op::Udf
                    } else if l == 1 {
                        Op::Ldar
                    } else {
                        Op::Stlr
                    }
                }
                _ => {
                    if rt2 == 31 {
                        Op::Cas
                    } else {
                        Op::Udf
                    }
                }
            }
        }
        1 => {
            if insn & (1 << 24) != 0 {
                return Op::Udf;
            }
            if v == 1 {
                return if size == 3 { Op::Udf } else { Op::VLit };
            }
            match size {
                0 => Op::LdLit32,
                1 => Op::LdLit64,
                2 => Op::LdLitSw,
                _ => Op::Nop, // PRFM
            }
        }
        2 => {
            let mode = (insn >> 23) & 3; // 0 no-allocate, 1 post, 2 offset, 3 pre
            let l = (insn >> 22) & 1;
            let m = match mode {
                1 => 1,
                3 => 2,
                _ => 0,
            };
            if v == 1 {
                return if size == 3 { Op::Udf } else { op_at(Op::VPairOff, m) };
            }
            match size {
                0 => op_at(Op::Stp32Off, l * 3 + m),
                2 => op_at(Op::Stp64Off, l * 3 + m),
                1 if l == 1 && mode != 0 => op_at(Op::LdpswOff, m),
                _ => Op::Udf,
            }
        }
        _ => {
            if insn & (1 << 24) != 0 {
                // unsigned offset
                if v == 1 {
                    return if vsize_ok(size, opc) { Op::VU } else { Op::Udf };
                }
                if size == 3 && opc == 2 {
                    return Op::Nop; // PRFM
                }
                return match ldst_kind(size, opc) {
                    Some(k) => op_at(Op::St8U, k),
                    None => Op::Udf,
                };
            }
            let idx = (insn >> 10) & 3;
            if insn & (1 << 21) != 0 {
                if idx == 2 {
                    // register offset
                    if insn & 0x4000 == 0 {
                        return Op::Udf;
                    }
                    if v == 1 {
                        return if vsize_ok(size, opc) { Op::VR } else { Op::Udf };
                    }
                    if size == 3 && opc == 2 {
                        return Op::Nop;
                    }
                    return match ldst_kind(size, opc) {
                        Some(k) => op_at(Op::St8R, k),
                        None => Op::Udf,
                    };
                }
                if idx == 0 && v == 0 {
                    // atomic memory operations; LDAPR is o3:opc = 1100 with A, not R, Rs 31
                    let o3opc = (insn >> 12) & 15;
                    if o3opc <= 8 {
                        return Op::Atomic;
                    }
                    if o3opc == 12 && insn & 0x00c0_0000 == 0x0080_0000 && (insn >> 16) & 31 == 31 {
                        return op_at(Op::Ld8Po, size); // offset 0 below
                    }
                }
                return Op::Udf;
            }
            if v == 1 {
                if !vsize_ok(size, opc) {
                    return Op::Udf;
                }
                return match idx {
                    0 => Op::VN,
                    1 => Op::VPo,
                    3 => Op::VPr,
                    _ => Op::Udf,
                };
            }
            if size == 3 && opc == 2 {
                return if idx == 0 { Op::Nop } else { Op::Udf };
            }
            let k = match ldst_kind(size, opc) {
                Some(k) => k,
                None => return Op::Udf,
            };
            match idx {
                0 | 2 => op_at(Op::St8N, k), // unscaled; unprivileged (LDTR) is the same at EL0
                1 => op_at(Op::St8Po, k),
                _ => op_at(Op::St8Pr, k),
            }
        }
    }
}

/// index of St8.. Ls16w for size and opc
#[inline(always)]
fn ldst_kind(size: u32, opc: u32) -> Option<u32> {
    match opc {
        0 => Some(size),
        1 => Some(4 + size),
        2 if size < 3 => Some(8 + size),
        3 if size < 2 => Some(11 + size),
        _ => None,
    }
}

#[inline(always)]
fn vsize_ok(size: u32, opc: u32) -> bool {
    opc & 2 == 0 || size == 0
}

fn dec_fpsimd(insn: u32) -> Op {
    if insn & 0xff20_fc07 == 0x1e20_2000 {
        return Op::Fcmp;
    }
    if insn & 0xff20_0c00 == 0x1e20_0400 {
        return Op::Fccmp;
    }
    if insn & 0xff20_0c00 == 0x1e20_0c00 {
        return Op::Fcsel;
    }
    if insn & 0xffff_fc00 == 0x1e7e_0000 {
        return Op::Fjcvtzs;
    }
    Op::Simd
}

const fn cond_masks() -> [u16; 16] {
    let mut t = [0u16; 16];
    let mut cond = 0;
    while cond < 16 {
        let mut f = 0;
        while f < 16 {
            let (n, z, c, v) = (f & 8 != 0, f & 4 != 0, f & 2 != 0, f & 1 != 0);
            let base = match cond >> 1 {
                0 => z,
                1 => c,
                2 => n,
                3 => v,
                4 => c && !z,
                5 => n == v,
                6 => n == v && !z,
                _ => true,
            };
            let holds = if cond & 1 == 1 && cond != 15 { !base } else { base };
            if holds {
                t[cond] |= 1 << f;
            }
            f += 1;
        }
        cond += 1;
    }
    t
}
/// bit nzcv of COND[cond] says if the condition holds
pub static COND: [u16; 16] = cond_masks();

#[inline(always)]
pub fn cond_holds(cond: u32, nzcv: u32) -> bool {
    (COND[(cond & 15) as usize] >> (nzcv >> 28)) & 1 != 0
}

#[inline(always)]
fn nz64(res: u64) -> u32 {
    ((res >> 32) as u32 & 0x8000_0000) | ((res == 0) as u32) << 30
}
#[inline(always)]
fn nz32(res: u32) -> u32 {
    (res & 0x8000_0000) | ((res == 0) as u32) << 30
}
#[inline(always)]
pub fn add64(a: u64, b: u64, cin: u64) -> (u64, u32) {
    let (s1, c1) = a.overflowing_add(b);
    let (res, c2) = s1.overflowing_add(cin);
    let v = ((a ^ res) & (b ^ res)) >> 63;
    (res, nz64(res) | ((c1 | c2) as u32) << 29 | (v as u32) << 28)
}
#[inline(always)]
pub fn add32(a: u32, b: u32, cin: u32) -> (u32, u32) {
    let (s1, c1) = a.overflowing_add(b);
    let (res, c2) = s1.overflowing_add(cin);
    let v = ((a ^ res) & (b ^ res)) >> 31;
    (res, nz32(res) | ((c1 | c2) as u32) << 29 | v << 28)
}
#[inline(always)]
pub fn sub64(a: u64, b: u64) -> (u64, u32) {
    let res = a.wrapping_sub(b);
    let v = ((a ^ b) & (a ^ res)) >> 63;
    (res, nz64(res) | ((a >= b) as u32) << 29 | (v as u32) << 28)
}
#[inline(always)]
pub fn sub32(a: u32, b: u32) -> (u32, u32) {
    let res = a.wrapping_sub(b);
    let v = ((a ^ b) & (a ^ res)) >> 31;
    (res, nz32(res) | ((a >= b) as u32) << 29 | v << 28)
}

#[inline(always)]
fn shift64(v: u64, ty: u32, amt: u32) -> u64 {
    match ty {
        0 => v << amt,
        1 => v >> amt,
        2 => ((v as i64) >> amt) as u64,
        _ => v.rotate_right(amt),
    }
}
#[inline(always)]
fn shift32(v: u32, ty: u32, amt: u32) -> u32 {
    match ty {
        0 => v << amt,
        1 => v >> amt,
        2 => ((v as i32) >> amt) as u32,
        _ => v.rotate_right(amt),
    }
}
#[inline(always)]
fn extend(v: u64, option: u32) -> u64 {
    match option {
        0 => v as u8 as u64,
        1 => v as u16 as u64,
        2 => v as u32 as u64,
        4 => v as i8 as i64 as u64,
        5 => v as i16 as i64 as u64,
        6 => v as i32 as i64 as u64,
        _ => v,
    }
}

/// register or zero
#[inline(always)]
unsafe fn rz(xp: *mut u64, n: u32) -> u64 {
    let v = *xp.add(n as usize);
    if n == 31 {
        0
    } else {
        v
    }
}
#[inline(always)]
unsafe fn wz(xp: *mut u64, n: u32, v: u64) {
    if n != 31 {
        *xp.add(n as usize) = v;
    }
}

/// address of a load or store with a register offset
#[inline(always)]
unsafe fn regoff(xp: *mut u64, insn: u32, scale: u32) -> u64 {
    let m = rz(xp, (insn >> 16) & 31);
    let ext = match (insn >> 13) & 7 {
        2 => m as u32 as u64,
        6 => m as i32 as i64 as u64,
        _ => m,
    };
    let sh = if insn & 0x1000 != 0 { scale } else { 0 };
    (*xp.add(((insn >> 5) & 31) as usize)).wrapping_add(ext << sh)
}

const NO_EXCL: u64 = !0;
/// the address that the exclusive monitor watches
pub static mut EXCL: u64 = NO_EXCL;

static mut CRC_TABLE: [[u32; 256]; 2] = [[0; 256]; 2];

pub unsafe fn init_crc() {
    for (t, poly) in [(0usize, 0xedb8_8320u32), (1, 0x82f6_3b78)] {
        for i in 0..256u32 {
            let mut c = i;
            for _ in 0..8 {
                c = if c & 1 != 0 { (c >> 1) ^ poly } else { c >> 1 };
            }
            CRC_TABLE[t][i as usize] = c;
        }
    }
}

#[inline(never)]
unsafe fn crc32(insn: u32, acc: u32, val: u64) -> u32 {
    let t = &CRC_TABLE[((insn >> 12) & 1) as usize];
    let bytes = 1u32 << ((insn >> 10) & 3);
    let mut c = acc;
    let mut v = val;
    for _ in 0..bytes {
        c = t[((c ^ v as u32) & 0xff) as usize] ^ (c >> 8);
        v >>= 8;
    }
    c
}

/// CRC32 on the registers in memory, for a module
pub unsafe fn crc32_regs(r: *mut Regs, insn: u32) -> bool {
    let xp = r as *mut u64;
    let res = crc32(insn, rz(xp, (insn >> 5) & 31) as u32, rz(xp, (insn >> 16) & 31));
    wz(xp, insn & 31, res as u64);
    true
}

pub unsafe fn code_changed(start: u32, end: u32) {
    pages::changed(start, end)
}

/// IC IVAU of user code: the line of `va`
unsafe fn ic_ivau(va: u64) {
    let h = mmu::ptr_r(va & !63, 1);
    if h != 0 {
        code_changed(h, h + 64);
    }
}

#[cold]
#[inline(never)]
unsafe fn align_fault(va: u64) -> u32 {
    INFO.addr = va;
    EV_ALIGN
}

pub unsafe fn run(r: *mut Regs, budget: i32, step: bool) -> u32 {
    let xp = r as *mut u64;
    let tlb: *mut TlbEntry = mmu::TLB;
    let mut pc = (*r).pc;
    let mut nzcv = (*r).pstate as u32 & 0xf000_0000;
    let start = if step || budget < 1 { 1 } else { budget };
    let mut left = start;
    // in step mode every instruction ends the inner loop
    let seqmask: u64 = if step { 0 } else { 0xffc };
    EXCL = NO_EXCL;
    let ev;
    let use_jit = jit::ENABLED && !step;
    // the instruction at the pc is one that a module left to the interpreter
    let mut skip_jit = false;

    'outer: loop {
        if left <= 0 {
            ev = if step { EV_STEP } else { EV_BUDGET };
            break;
        }
        if INFO.pending != 0 {
            ev = EV_PENDING;
            break;
        }
        if pc & 3 != 0 {
            ev = align_fault(pc);
            break;
        }
        let page_va = pc & !0xfff;
        let addend = match mmu::exec_page(pc) {
            Some(a) => a,
            None => {
                ev = EV_FAULT;
                break;
            }
        };
        let slot = pages::get((page_va as u32).wrapping_add(addend));
        let ops = pages::ops(slot);
        let pm = pages::meta(slot);
        let ent = pages::entries(slot);
        {
            // a jump came here: an entry for the JIT, and the page gets hotter
            let i = (pc as usize & 0xffc) >> 2;
            *ent.add(i >> 3) |= 1 << (i & 7);
            if *(ops.add(i) as *const Op) != Op::Jit {
                (*pm).hot += 1;
                if (*pm).hot >= (*pm).limit && use_jit {
                    if (*pm).flags & pages::PAGE_SEEN == 0 && !jit::FORCE {
                        // half way to its module: forget what ran in the page so far, so
                        // that the module has only what runs again
                        (*pm).flags |= pages::PAGE_SEEN;
                        (*pm).limit = (*pm).limit.saturating_mul(2);
                        core::ptr::write_bytes(ops, 0, 1024);
                        core::ptr::write_bytes(ent, 0, 128);
                        *ent.add(i >> 3) |= 1 << (i & 7);
                    } else {
                        jit::compile(slot);
                    }
                }
            }
        }
        'page: loop {
            let insn = *((pc as u32).wrapping_add(addend) as *const u32);
            left -= 1;
            let opp = ops.add((pc as usize & 0xffc) >> 2);
            let mut op: Op = *(opp as *const Op);
            if (op as u16) < 2 {
                if op == Op::Fresh {
                    op = decode(insn);
                    *(opp as *mut Op) = op;
                } else if skip_jit || !use_jit || ((*pm).flags & pages::PAGE_FP != 0 && (*r).fpcr != 0) {
                    if skip_jit {
                        // a module left this instruction to the interpreter: the next
                        // one becomes an entry, so that the next module goes on there
                        let i = ((pc as usize & 0xffc) >> 2) + 1;
                        if i < 1024 {
                            *ent.add(i >> 3) |= 1 << (i & 7);
                            (*pm).hot += 1;
                        }
                    }
                    skip_jit = false;
                    op = decode(insn);
                } else {
                    (*r).pc = pc;
                    (*r).pstate = nzcv as u64;
                    left = jit::run_modules(r, slot, left + 1);
                    pc = (*r).pc;
                    nzcv = (*r).pstate as u32;
                    if jit::BAIL != 0 {
                        jit::BAIL = 0;
                        skip_jit = true;
                        jit::STAT[1] += 1;
                    }
                    continue 'outer;
                }
            }

            macro_rules! rptr {
                ($va:expr, $size:expr) => {{
                    let va: u64 = $va;
                    let e = tlb.add(mmu::tlb_index(va >> 12));
                    if (*e).r == va.wrapping_add($size as u64 - 1) >> 12 {
                        (va as u32).wrapping_add((*e).addend)
                    } else {
                        let h = mmu::slow_r(va, $size as u32);
                        if h == 0 {
                            left += 1;
                            ev = EV_FAULT;
                            break 'outer;
                        }
                        h
                    }
                }};
            }
            macro_rules! wptr {
                ($va:expr, $size:expr) => {{
                    let va: u64 = $va;
                    let e = tlb.add(mmu::tlb_index(va >> 12));
                    if (*e).w == va.wrapping_add($size as u64 - 1) >> 12 {
                        (va as u32).wrapping_add((*e).addend)
                    } else {
                        let h = mmu::slow_w(va, $size as u32);
                        if h == 0 {
                            left += 1;
                            ev = EV_FAULT;
                            break 'outer;
                        }
                        h
                    }
                }};
            }
            macro_rules! wend {
                ($h:expr) => {
                    if mmu::is_bounce($h) {
                        mmu::commit_w();
                    }
                };
            }


            macro_rules! rd {
                () => {
                    insn & 31
                };
            }
            macro_rules! rn {
                () => {
                    (insn >> 5) & 31
                };
            }
            macro_rules! rm {
                () => {
                    (insn >> 16) & 31
                };
            }
            macro_rules! xsp {
                ($n:expr) => {
                    *xp.add($n as usize)
                };
            }
            macro_rules! undef {
                () => {{
                    INFO.insn = insn;
                    left += 1;
                    ev = EV_UNDEF;
                    break 'outer;
                }};
            }
            // a taken branch
            macro_rules! jump {
                ($target:expr) => {{
                    pc = $target;
                    if (pc ^ page_va) > 0xfff || left <= 0 || INFO.pending != 0 {
                        continue 'outer;
                    }
                    let i = (pc as usize & 0xffc) >> 2;
                    *ent.add(i >> 3) |= 1 << (i & 7);
                    (*pm).hot += 1;
                    if (*pm).hot == (*pm).limit {
                        (*pm).hot -= 1;
                        continue 'outer;
                    }
                    continue 'page;
                }};
            }
            macro_rules! imm9 {
                () => {
                    ((insn << 11) as i32 >> 23) as i64 as u64
                };
            }
            macro_rules! ea {
                (U, $sz:expr) => {
                    xsp!(rn!()).wrapping_add((((insn >> 10) & 0xfff) as u64) << $sz)
                };
                (N, $sz:expr) => {
                    xsp!(rn!()).wrapping_add(imm9!())
                };
                (Po, $sz:expr) => {
                    xsp!(rn!())
                };
                (Pr, $sz:expr) => {
                    xsp!(rn!()).wrapping_add(imm9!())
                };
                (R, $sz:expr) => {
                    regoff(xp, insn, $sz)
                };
            }
            macro_rules! wb {
                (Po, $va:expr) => {
                    // LDAPR is decoded as a post-indexed load without an offset
                    if insn & (1 << 21) == 0 {
                        xsp!(rn!()) = $va.wrapping_add(imm9!())
                    }
                };
                (Pr, $va:expr) => {
                    xsp!(rn!()) = $va
                };
                ($o:ident, $va:expr) => {};
            }
            macro_rules! ld {
                ($mode:ident, $ty:ty, $sz:expr, |$v:ident| $conv:expr) => {{
                    let va = ea!($mode, $sz);
                    let h = rptr!(va, 1u32 << $sz);
                    let $v = (h as *const $ty).read_unaligned();
                    wb!($mode, va);
                    wz(xp, rd!(), $conv);
                }};
            }
            macro_rules! st {
                ($mode:ident, $ty:ty, $sz:expr) => {{
                    let va = ea!($mode, $sz);
                    let v = rz(xp, rd!());
                    let h = wptr!(va, 1u32 << $sz);
                    (h as *mut $ty).write_unaligned(v as $ty);
                    wend!(h);
                    wb!($mode, va);
                }};
            }
            macro_rules! imm7 {
                ($sz:expr) => {
                    ((((insn << 10) as i32 >> 25) as i64) << $sz) as u64
                };
            }
            // (address of the access, new value of the base register)
            macro_rules! pair_ea {
                (Off, $sz:expr) => {{
                    let a = xsp!(rn!()).wrapping_add(imm7!($sz));
                    (a, a)
                }};
                (Post, $sz:expr) => {{
                    let a = xsp!(rn!());
                    (a, a.wrapping_add(imm7!($sz)))
                }};
                (Pre, $sz:expr) => {{
                    let a = xsp!(rn!()).wrapping_add(imm7!($sz));
                    (a, a)
                }};
            }
            macro_rules! pair_wb {
                (Off, $v:expr) => {};
                ($o:ident, $v:expr) => {
                    xsp!(rn!()) = $v
                };
            }
            macro_rules! ldp {
                ($mode:ident, $ty:ty, $sz:expr, |$v:ident| $conv:expr) => {{
                    let (va, nb) = pair_ea!($mode, $sz);
                    let h = rptr!(va, 2u32 << $sz);
                    let a = {
                        let $v = (h as *const $ty).read_unaligned();
                        $conv
                    };
                    let b = {
                        let $v = ((h + (1 << $sz)) as *const $ty).read_unaligned();
                        $conv
                    };
                    let _ = nb;
                    pair_wb!($mode, nb);
                    wz(xp, rd!(), a);
                    wz(xp, (insn >> 10) & 31, b);
                }};
            }
            macro_rules! stp {
                ($mode:ident, $ty:ty, $sz:expr) => {{
                    let (va, nb) = pair_ea!($mode, $sz);
                    let a = rz(xp, rd!());
                    let b = rz(xp, (insn >> 10) & 31);
                    let h = wptr!(va, 2u32 << $sz);
                    (h as *mut $ty).write_unaligned(a as $ty);
                    ((h + (1 << $sz)) as *mut $ty).write_unaligned(b as $ty);
                    wend!(h);
                    let _ = nb;
                    pair_wb!($mode, nb);
                }};
            }
            macro_rules! addsub_i {
                ($ty:ty, $sub:expr, $flags:expr) => {{
                    let imm = (((insn >> 10) & 0xfff) as u64) << (((insn >> 22) & 1) * 12);
                    let a = xsp!(rn!());
                    if $flags {
                        let (res, f) = if core::mem::size_of::<$ty>() == 8 {
                            if $sub {
                                sub64(a, imm)
                            } else {
                                add64(a, imm, 0)
                            }
                        } else {
                            let (res, f) = if $sub { sub32(a as u32, imm as u32) } else { add32(a as u32, imm as u32, 0) };
                            (res as u64, f)
                        };
                        nzcv = f;
                        wz(xp, rd!(), res);
                    } else {
                        let res = if $sub { a.wrapping_sub(imm) } else { a.wrapping_add(imm) };
                        xsp!(rd!()) = res as $ty as u64;
                    }
                }};
            }
            // add and subtract of registers: $b is the second operand
            macro_rules! addsub_r {
                ($ty:ty, $sub:expr, $flags:expr, $a:expr, $b:expr, $sp:expr) => {{
                    let a: u64 = $a;
                    let b: u64 = $b;
                    if $flags {
                        let (res, f) = if core::mem::size_of::<$ty>() == 8 {
                            if $sub {
                                sub64(a, b)
                            } else {
                                add64(a, b, 0)
                            }
                        } else {
                            let (res, f) = if $sub { sub32(a as u32, b as u32) } else { add32(a as u32, b as u32, 0) };
                            (res as u64, f)
                        };
                        nzcv = f;
                        wz(xp, rd!(), res);
                    } else {
                        let res = (if $sub { a.wrapping_sub(b) } else { a.wrapping_add(b) }) as $ty as u64;
                        if $sp {
                            xsp!(rd!()) = res;
                        } else {
                            wz(xp, rd!(), res);
                        }
                    }
                }};
            }
            macro_rules! shifted {
                (u64) => {
                    shift64(rz(xp, rm!()), (insn >> 22) & 3, (insn >> 10) & 63)
                };
                (u32) => {
                    shift32(rz(xp, rm!()) as u32, (insn >> 22) & 3, (insn >> 10) & 31) as u64
                };
            }
            macro_rules! extended {
                () => {
                    extend(rz(xp, rm!()), (insn >> 13) & 7) << ((insn >> 10) & 7)
                };
            }
            macro_rules! logic_i {
                ($ty:ty, |$a:ident, $b:ident| $e:expr, $flags:expr) => {{
                    let $a = rz(xp, rn!()) as $ty;
                    let $b = BITMASK[((insn >> 10) & 0x1fff) as usize] as $ty;
                    let res: $ty = $e;
                    if $flags {
                        nzcv = if core::mem::size_of::<$ty>() == 8 { nz64(res as u64) } else { nz32(res as u32) };
                        wz(xp, rd!(), res as u64);
                    } else {
                        xsp!(rd!()) = res as u64;
                    }
                }};
            }
            macro_rules! logic_r {
                ($ty:tt, |$a:ident, $b:ident| $e:expr, $flags:expr) => {{
                    let $a = rz(xp, rn!()) as $ty;
                    let $b = shifted!($ty) as $ty;
                    let res: $ty = $e;
                    if $flags {
                        nzcv = if core::mem::size_of::<$ty>() == 8 { nz64(res as u64) } else { nz32(res as u32) };
                    }
                    wz(xp, rd!(), res as u64);
                }};
            }
            macro_rules! adc {
                ($ty:ty, $sub:expr, $flags:expr) => {{
                    let a = rz(xp, rn!());
                    let b = if $sub { !rz(xp, rm!()) } else { rz(xp, rm!()) };
                    let c = ((nzcv >> 29) & 1) as u64;
                    let (res, f) = if core::mem::size_of::<$ty>() == 8 {
                        add64(a, b, c)
                    } else {
                        let (res, f) = add32(a as u32, b as u32, c as u32);
                        (res as u64, f)
                    };
                    if $flags {
                        nzcv = f;
                    }
                    wz(xp, rd!(), res);
                }};
            }
            macro_rules! ccm {
                ($ty:ty, $b:expr) => {{
                    if cond_holds(insn >> 12, nzcv) {
                        let a = rz(xp, rn!());
                        let b: u64 = $b;
                        let sub = insn & (1 << 30) != 0;
                        nzcv = if core::mem::size_of::<$ty>() == 8 {
                            if sub {
                                sub64(a, b).1
                            } else {
                                add64(a, b, 0).1
                            }
                        } else if sub {
                            sub32(a as u32, b as u32).1
                        } else {
                            add32(a as u32, b as u32, 0).1
                        };
                    } else {
                        nzcv = insn << 28;
                    }
                }};
            }
            macro_rules! csel {
                ($ty:ty, |$b:ident| $e:expr) => {{
                    let res = if cond_holds(insn >> 12, nzcv) {
                        rz(xp, rn!()) as $ty
                    } else {
                        let $b = rz(xp, rm!()) as $ty;
                        $e
                    };
                    wz(xp, rd!(), res as u64);
                }};
            }
            macro_rules! dp2 {
                ($ty:ty, |$a:ident, $b:ident| $e:expr) => {{
                    let $a = rz(xp, rn!()) as $ty;
                    let $b = rz(xp, rm!()) as $ty;
                    let res: $ty = $e;
                    wz(xp, rd!(), res as u64);
                }};
            }
            macro_rules! dp1 {
                ($ty:ty, |$a:ident| $e:expr) => {{
                    let $a = rz(xp, rn!()) as $ty;
                    let res: $ty = $e;
                    wz(xp, rd!(), res as u64);
                }};
            }
            macro_rules! mul3 {
                (|$a:ident, $b:ident, $c:ident| $e:expr) => {{
                    let $a = rz(xp, rn!());
                    let $b = rz(xp, rm!());
                    let $c = rz(xp, (insn >> 10) & 31);
                    wz(xp, rd!(), $e);
                }};
            }
            macro_rules! bitfield {
                ($ty:ty, $ity:ty, $w:expr, $kind:expr) => {{
                    let immr = (insn >> 16) & 63;
                    let imms = (insn >> 10) & 63;
                    let src = rz(xp, rn!()) as $ty;
                    let up = $w - 1 - imms;
                    let down = (up + immr) & ($w - 1);
                    let res: $ty = match $kind {
                        0 => (((src << up) as $ity) >> down) as $ty,
                        2 => (src << up) >> down,
                        _ => {
                            let mask = ((!0 as $ty) << up) >> down;
                            (rz(xp, rd!()) as $ty & !mask) | ((src << up) >> down)
                        }
                    };
                    wz(xp, rd!(), res as u64);
                }};
            }

            match op {
                Op::Udf | Op::Fresh | Op::Jit => undef!(),
                Op::Adr => {
                    let imm = (((insn << 8) as i32 >> 11) & !3) as i64 as u64 | ((insn >> 29) & 3) as u64;
                    wz(xp, rd!(), pc.wrapping_add(imm));
                }
                Op::Adrp => {
                    let imm = (((insn << 8) as i32 >> 11) & !3) as i64 as u64 | ((insn >> 29) & 3) as u64;
                    wz(xp, rd!(), (pc & !0xfff).wrapping_add(imm << 12));
                }
                Op::AddI32 => addsub_i!(u32, false, false),
                Op::AddsI32 => addsub_i!(u32, false, true),
                Op::SubI32 => addsub_i!(u32, true, false),
                Op::SubsI32 => addsub_i!(u32, true, true),
                Op::AddI64 => addsub_i!(u64, false, false),
                Op::AddsI64 => addsub_i!(u64, false, true),
                Op::SubI64 => addsub_i!(u64, true, false),
                Op::SubsI64 => addsub_i!(u64, true, true),
                Op::AndI32 => logic_i!(u32, |a, b| a & b, false),
                Op::OrrI32 => logic_i!(u32, |a, b| a | b, false),
                Op::EorI32 => logic_i!(u32, |a, b| a ^ b, false),
                Op::AndsI32 => logic_i!(u32, |a, b| a & b, true),
                Op::AndI64 => logic_i!(u64, |a, b| a & b, false),
                Op::OrrI64 => logic_i!(u64, |a, b| a | b, false),
                Op::EorI64 => logic_i!(u64, |a, b| a ^ b, false),
                Op::AndsI64 => logic_i!(u64, |a, b| a & b, true),
                Op::Movn32 => wz(xp, rd!(), !((((insn >> 5) & 0xffff) as u64) << (((insn >> 21) & 3) * 16)) as u32 as u64),
                Op::Movz32 | Op::Movz64 => wz(xp, rd!(), (((insn >> 5) & 0xffff) as u64) << (((insn >> 21) & 3) * 16)),
                Op::Movn64 => wz(xp, rd!(), !((((insn >> 5) & 0xffff) as u64) << (((insn >> 21) & 3) * 16))),
                Op::Movk32 | Op::Movk64 => {
                    let sh = ((insn >> 21) & 3) * 16;
                    let old = rz(xp, rd!());
                    let v = (old & !(0xffffu64 << sh)) | ((((insn >> 5) & 0xffff) as u64) << sh);
                    wz(xp, rd!(), if insn >> 31 == 0 { v as u32 as u64 } else { v });
                }
                Op::Sbfm32 => bitfield!(u32, i32, 32, 0),
                Op::Bfm32 => bitfield!(u32, i32, 32, 1),
                Op::Ubfm32 => bitfield!(u32, i32, 32, 2),
                Op::Sbfm64 => bitfield!(u64, i64, 64, 0),
                Op::Bfm64 => bitfield!(u64, i64, 64, 1),
                Op::Ubfm64 => bitfield!(u64, i64, 64, 2),
                Op::Extr32 => {
                    let lsb = (insn >> 10) & 31;
                    let (hi, lo) = (rz(xp, rn!()) as u32, rz(xp, rm!()) as u32);
                    let res = if lsb == 0 { lo } else { (lo >> lsb) | (hi << (32 - lsb)) };
                    wz(xp, rd!(), res as u64);
                }
                Op::Extr64 => {
                    let lsb = (insn >> 10) & 63;
                    let (hi, lo) = (rz(xp, rn!()), rz(xp, rm!()));
                    let res = if lsb == 0 { lo } else { (lo >> lsb) | (hi << (64 - lsb)) };
                    wz(xp, rd!(), res);
                }
                Op::B => jump!(pc.wrapping_add(((insn << 6) as i32 >> 4) as i64 as u64)),
                Op::Bl => {
                    *xp.add(30) = pc.wrapping_add(4);
                    jump!(pc.wrapping_add(((insn << 6) as i32 >> 4) as i64 as u64))
                }
                Op::Cbz32 => {
                    if rz(xp, rd!()) as u32 == 0 {
                        jump!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64))
                    }
                }
                Op::Cbnz32 => {
                    if rz(xp, rd!()) as u32 != 0 {
                        jump!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64))
                    }
                }
                Op::Cbz64 => {
                    if rz(xp, rd!()) == 0 {
                        jump!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64))
                    }
                }
                Op::Cbnz64 => {
                    if rz(xp, rd!()) != 0 {
                        jump!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64))
                    }
                }
                Op::Tbz => {
                    let bit = ((insn >> 31) << 5) | ((insn >> 19) & 31);
                    if (rz(xp, rd!()) >> bit) & 1 == 0 {
                        jump!(pc.wrapping_add((((insn << 13) as i32 >> 16) & !3) as i64 as u64))
                    }
                }
                Op::Tbnz => {
                    let bit = ((insn >> 31) << 5) | ((insn >> 19) & 31);
                    if (rz(xp, rd!()) >> bit) & 1 != 0 {
                        jump!(pc.wrapping_add((((insn << 13) as i32 >> 16) & !3) as i64 as u64))
                    }
                }
                Op::Bcond => {
                    if cond_holds(insn, nzcv) {
                        jump!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64))
                    }
                }
                Op::Br | Op::Ret => {
                    pc = rz(xp, rn!());
                    // also checks the alignment
                    if (pc ^ page_va) > 0xfff || pc & 3 != 0 || left <= 0 || INFO.pending != 0 {
                        continue 'outer;
                    }
                    continue 'page;
                }
                Op::Blr => {
                    let t = rz(xp, rn!());
                    *xp.add(30) = pc.wrapping_add(4);
                    pc = t;
                    if (pc ^ page_va) > 0xfff || pc & 3 != 0 || left <= 0 || INFO.pending != 0 {
                        continue 'outer;
                    }
                    continue 'page;
                }
                Op::Svc => {
                    pc = pc.wrapping_add(4);
                    ev = EV_SYSCALL;
                    break 'outer;
                }
                Op::Brk => {
                    INFO.insn = insn;
                    left += 1;
                    ev = EV_BRK;
                    break 'outer;
                }
                Op::Nop => {}
                Op::Clrex => EXCL = NO_EXCL,
                Op::Mrs => match sys::mrs(r, insn, nzcv) {
                    Some(v) => wz(xp, rd!(), v),
                    None => undef!(),
                },
                Op::Msr => {
                    if !sys::msr(r, insn, rz(xp, rd!()), &mut nzcv) {
                        undef!()
                    }
                }
                Op::SysOp => {
                    // op1:CRn:CRm:op2
                    let v = rz(xp, rd!());
                    match (insn >> 5) & 0x3fff {
                        0x1ba1 => {
                            // DC ZVA
                            let h = wptr!(v & !63, 64);
                            core::ptr::write_bytes(h as *mut u8, 0, 64);
                        }
                        0x1ba9 => ic_ivau(v), // IC IVAU
                        // DC CVAC, CVAU, CVAP, CIVAC
                        0x1bd1 | 0x1bd9 | 0x1be1 | 0x1bf1 => {}
                        _ => undef!(),
                    }
                }
                Op::And32 => logic_r!(u32, |a, b| a & b, false),
                Op::Bic32 => logic_r!(u32, |a, b| a & !b, false),
                Op::Orr32 => logic_r!(u32, |a, b| a | b, false),
                Op::Orn32 => logic_r!(u32, |a, b| a | !b, false),
                Op::Eor32 => logic_r!(u32, |a, b| a ^ b, false),
                Op::Eon32 => logic_r!(u32, |a, b| a ^ !b, false),
                Op::Ands32 => logic_r!(u32, |a, b| a & b, true),
                Op::Bics32 => logic_r!(u32, |a, b| a & !b, true),
                Op::And64 => logic_r!(u64, |a, b| a & b, false),
                Op::Bic64 => logic_r!(u64, |a, b| a & !b, false),
                Op::Orr64 => logic_r!(u64, |a, b| a | b, false),
                Op::Orn64 => logic_r!(u64, |a, b| a | !b, false),
                Op::Eor64 => logic_r!(u64, |a, b| a ^ b, false),
                Op::Eon64 => logic_r!(u64, |a, b| a ^ !b, false),
                Op::Ands64 => logic_r!(u64, |a, b| a & b, true),
                Op::Bics64 => logic_r!(u64, |a, b| a & !b, true),
                Op::AddR32 => addsub_r!(u32, false, false, rz(xp, rn!()), shifted!(u32), false),
                Op::AddsR32 => addsub_r!(u32, false, true, rz(xp, rn!()), shifted!(u32), false),
                Op::SubR32 => addsub_r!(u32, true, false, rz(xp, rn!()), shifted!(u32), false),
                Op::SubsR32 => addsub_r!(u32, true, true, rz(xp, rn!()), shifted!(u32), false),
                Op::AddR64 => addsub_r!(u64, false, false, rz(xp, rn!()), shifted!(u64), false),
                Op::AddsR64 => addsub_r!(u64, false, true, rz(xp, rn!()), shifted!(u64), false),
                Op::SubR64 => addsub_r!(u64, true, false, rz(xp, rn!()), shifted!(u64), false),
                Op::SubsR64 => addsub_r!(u64, true, true, rz(xp, rn!()), shifted!(u64), false),
                Op::AddX32 => addsub_r!(u32, false, false, xsp!(rn!()), extended!(), true),
                Op::AddsX32 => addsub_r!(u32, false, true, xsp!(rn!()), extended!(), true),
                Op::SubX32 => addsub_r!(u32, true, false, xsp!(rn!()), extended!(), true),
                Op::SubsX32 => addsub_r!(u32, true, true, xsp!(rn!()), extended!(), true),
                Op::AddX64 => addsub_r!(u64, false, false, xsp!(rn!()), extended!(), true),
                Op::AddsX64 => addsub_r!(u64, false, true, xsp!(rn!()), extended!(), true),
                Op::SubX64 => addsub_r!(u64, true, false, xsp!(rn!()), extended!(), true),
                Op::SubsX64 => addsub_r!(u64, true, true, xsp!(rn!()), extended!(), true),
                Op::Adc32 => adc!(u32, false, false),
                Op::Adcs32 => adc!(u32, false, true),
                Op::Sbc32 => adc!(u32, true, false),
                Op::Sbcs32 => adc!(u32, true, true),
                Op::Adc64 => adc!(u64, false, false),
                Op::Adcs64 => adc!(u64, false, true),
                Op::Sbc64 => adc!(u64, true, false),
                Op::Sbcs64 => adc!(u64, true, true),
                Op::CcmR32 => ccm!(u32, rz(xp, rm!())),
                Op::CcmR64 => ccm!(u64, rz(xp, rm!())),
                Op::CcmI32 => ccm!(u32, rm!() as u64),
                Op::CcmI64 => ccm!(u64, rm!() as u64),
                Op::Csel32 => csel!(u32, |b| b),
                Op::Csinc32 => csel!(u32, |b| b.wrapping_add(1)),
                Op::Csinv32 => csel!(u32, |b| !b),
                Op::Csneg32 => csel!(u32, |b| b.wrapping_neg()),
                Op::Csel64 => csel!(u64, |b| b),
                Op::Csinc64 => csel!(u64, |b| b.wrapping_add(1)),
                Op::Csinv64 => csel!(u64, |b| !b),
                Op::Csneg64 => csel!(u64, |b| b.wrapping_neg()),
                Op::Udiv32 => dp2!(u32, |a, b| if b == 0 { 0 } else { a / b }),
                Op::Sdiv32 => dp2!(u32, |a, b| if b == 0 { 0 } else { (a as i32).wrapping_div(b as i32) as u32 }),
                Op::Lslv32 => dp2!(u32, |a, b| a << (b & 31)),
                Op::Lsrv32 => dp2!(u32, |a, b| a >> (b & 31)),
                Op::Asrv32 => dp2!(u32, |a, b| ((a as i32) >> (b & 31)) as u32),
                Op::Rorv32 => dp2!(u32, |a, b| a.rotate_right(b & 31)),
                Op::Udiv64 => dp2!(u64, |a, b| if b == 0 { 0 } else { a / b }),
                Op::Sdiv64 => dp2!(u64, |a, b| if b == 0 { 0 } else { (a as i64).wrapping_div(b as i64) as u64 }),
                Op::Lslv64 => dp2!(u64, |a, b| a << (b & 63)),
                Op::Lsrv64 => dp2!(u64, |a, b| a >> (b & 63)),
                Op::Asrv64 => dp2!(u64, |a, b| ((a as i64) >> (b & 63)) as u64),
                Op::Rorv64 => dp2!(u64, |a, b| a.rotate_right((b & 63) as u32)),
                Op::Crc32 => {
                    let res = crc32(insn, rz(xp, rn!()) as u32, rz(xp, rm!()));
                    wz(xp, rd!(), res as u64);
                }
                Op::Rbit32 => dp1!(u32, |a| a.reverse_bits()),
                Op::Rev16_32 => dp1!(u32, |a| ((a & 0xff00_ff00) >> 8) | ((a & 0x00ff_00ff) << 8)),
                Op::Rev32 => dp1!(u32, |a| a.swap_bytes()),
                Op::Clz32 => dp1!(u32, |a| a.leading_zeros()),
                Op::Cls32 => dp1!(u32, |a| (a ^ ((a as i32) >> 31) as u32).leading_zeros() - 1),
                Op::Rbit64 => dp1!(u64, |a| a.reverse_bits()),
                Op::Rev16_64 => dp1!(u64, |a| ((a & 0xff00_ff00_ff00_ff00) >> 8) | ((a & 0x00ff_00ff_00ff_00ff) << 8)),
                Op::Rev32_64 => dp1!(u64, |a| a.swap_bytes().rotate_left(32)),
                Op::Rev64 => dp1!(u64, |a| a.swap_bytes()),
                Op::Clz64 => dp1!(u64, |a| a.leading_zeros() as u64),
                Op::Cls64 => dp1!(u64, |a| ((a ^ ((a as i64) >> 63) as u64).leading_zeros() - 1) as u64),
                Op::Madd32 => mul3!(|a, b, c| (c as u32).wrapping_add((a as u32).wrapping_mul(b as u32)) as u64),
                Op::Msub32 => mul3!(|a, b, c| (c as u32).wrapping_sub((a as u32).wrapping_mul(b as u32)) as u64),
                Op::Madd64 => mul3!(|a, b, c| c.wrapping_add(a.wrapping_mul(b))),
                Op::Msub64 => mul3!(|a, b, c| c.wrapping_sub(a.wrapping_mul(b))),
                Op::Smaddl => mul3!(|a, b, c| c.wrapping_add((a as i32 as i64).wrapping_mul(b as i32 as i64) as u64)),
                Op::Smsubl => mul3!(|a, b, c| c.wrapping_sub((a as i32 as i64).wrapping_mul(b as i32 as i64) as u64)),
                Op::Umaddl => mul3!(|a, b, c| c.wrapping_add((a as u32 as u64).wrapping_mul(b as u32 as u64))),
                Op::Umsubl => mul3!(|a, b, c| c.wrapping_sub((a as u32 as u64).wrapping_mul(b as u32 as u64))),
                Op::Smulh => dp2!(u64, |a, b| ((a as i64 as i128 * b as i64 as i128) >> 64) as u64),
                Op::Umulh => dp2!(u64, |a, b| ((a as u128 * b as u128) >> 64) as u64),
                Op::St8U => st!(U, u8, 0),
                Op::St16U => st!(U, u16, 1),
                Op::St32U => st!(U, u32, 2),
                Op::St64U => st!(U, u64, 3),
                Op::Ld8U => ld!(U, u8, 0, |v| v as u64),
                Op::Ld16U => ld!(U, u16, 1, |v| v as u64),
                Op::Ld32U => ld!(U, u32, 2, |v| v as u64),
                Op::Ld64U => ld!(U, u64, 3, |v| v),
                Op::Ls8xU => ld!(U, u8, 0, |v| v as i8 as i64 as u64),
                Op::Ls16xU => ld!(U, u16, 1, |v| v as i16 as i64 as u64),
                Op::Ls32xU => ld!(U, u32, 2, |v| v as i32 as i64 as u64),
                Op::Ls8wU => ld!(U, u8, 0, |v| v as i8 as i32 as u32 as u64),
                Op::Ls16wU => ld!(U, u16, 1, |v| v as i16 as i32 as u32 as u64),
                Op::St8N => st!(N, u8, 0),
                Op::St16N => st!(N, u16, 1),
                Op::St32N => st!(N, u32, 2),
                Op::St64N => st!(N, u64, 3),
                Op::Ld8N => ld!(N, u8, 0, |v| v as u64),
                Op::Ld16N => ld!(N, u16, 1, |v| v as u64),
                Op::Ld32N => ld!(N, u32, 2, |v| v as u64),
                Op::Ld64N => ld!(N, u64, 3, |v| v),
                Op::Ls8xN => ld!(N, u8, 0, |v| v as i8 as i64 as u64),
                Op::Ls16xN => ld!(N, u16, 1, |v| v as i16 as i64 as u64),
                Op::Ls32xN => ld!(N, u32, 2, |v| v as i32 as i64 as u64),
                Op::Ls8wN => ld!(N, u8, 0, |v| v as i8 as i32 as u32 as u64),
                Op::Ls16wN => ld!(N, u16, 1, |v| v as i16 as i32 as u32 as u64),
                Op::St8Po => st!(Po, u8, 0),
                Op::St16Po => st!(Po, u16, 1),
                Op::St32Po => st!(Po, u32, 2),
                Op::St64Po => st!(Po, u64, 3),
                Op::Ld8Po => ld!(Po, u8, 0, |v| v as u64),
                Op::Ld16Po => ld!(Po, u16, 1, |v| v as u64),
                Op::Ld32Po => ld!(Po, u32, 2, |v| v as u64),
                Op::Ld64Po => ld!(Po, u64, 3, |v| v),
                Op::Ls8xPo => ld!(Po, u8, 0, |v| v as i8 as i64 as u64),
                Op::Ls16xPo => ld!(Po, u16, 1, |v| v as i16 as i64 as u64),
                Op::Ls32xPo => ld!(Po, u32, 2, |v| v as i32 as i64 as u64),
                Op::Ls8wPo => ld!(Po, u8, 0, |v| v as i8 as i32 as u32 as u64),
                Op::Ls16wPo => ld!(Po, u16, 1, |v| v as i16 as i32 as u32 as u64),
                Op::St8Pr => st!(Pr, u8, 0),
                Op::St16Pr => st!(Pr, u16, 1),
                Op::St32Pr => st!(Pr, u32, 2),
                Op::St64Pr => st!(Pr, u64, 3),
                Op::Ld8Pr => ld!(Pr, u8, 0, |v| v as u64),
                Op::Ld16Pr => ld!(Pr, u16, 1, |v| v as u64),
                Op::Ld32Pr => ld!(Pr, u32, 2, |v| v as u64),
                Op::Ld64Pr => ld!(Pr, u64, 3, |v| v),
                Op::Ls8xPr => ld!(Pr, u8, 0, |v| v as i8 as i64 as u64),
                Op::Ls16xPr => ld!(Pr, u16, 1, |v| v as i16 as i64 as u64),
                Op::Ls32xPr => ld!(Pr, u32, 2, |v| v as i32 as i64 as u64),
                Op::Ls8wPr => ld!(Pr, u8, 0, |v| v as i8 as i32 as u32 as u64),
                Op::Ls16wPr => ld!(Pr, u16, 1, |v| v as i16 as i32 as u32 as u64),
                Op::St8R => st!(R, u8, 0),
                Op::St16R => st!(R, u16, 1),
                Op::St32R => st!(R, u32, 2),
                Op::St64R => st!(R, u64, 3),
                Op::Ld8R => ld!(R, u8, 0, |v| v as u64),
                Op::Ld16R => ld!(R, u16, 1, |v| v as u64),
                Op::Ld32R => ld!(R, u32, 2, |v| v as u64),
                Op::Ld64R => ld!(R, u64, 3, |v| v),
                Op::Ls8xR => ld!(R, u8, 0, |v| v as i8 as i64 as u64),
                Op::Ls16xR => ld!(R, u16, 1, |v| v as i16 as i64 as u64),
                Op::Ls32xR => ld!(R, u32, 2, |v| v as i32 as i64 as u64),
                Op::Ls8wR => ld!(R, u8, 0, |v| v as i8 as i32 as u32 as u64),
                Op::Ls16wR => ld!(R, u16, 1, |v| v as i16 as i32 as u32 as u64),
                Op::LdLit32 => {
                    let h = rptr!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64), 4);
                    wz(xp, rd!(), (h as *const u32).read_unaligned() as u64);
                }
                Op::LdLit64 => {
                    let h = rptr!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64), 8);
                    wz(xp, rd!(), (h as *const u64).read_unaligned());
                }
                Op::LdLitSw => {
                    let h = rptr!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64), 4);
                    wz(xp, rd!(), (h as *const i32).read_unaligned() as i64 as u64);
                }
                Op::Stp32Off => stp!(Off, u32, 2),
                Op::Stp32Post => stp!(Post, u32, 2),
                Op::Stp32Pre => stp!(Pre, u32, 2),
                Op::Ldp32Off => ldp!(Off, u32, 2, |v| v as u64),
                Op::Ldp32Post => ldp!(Post, u32, 2, |v| v as u64),
                Op::Ldp32Pre => ldp!(Pre, u32, 2, |v| v as u64),
                Op::Stp64Off => stp!(Off, u64, 3),
                Op::Stp64Post => stp!(Post, u64, 3),
                Op::Stp64Pre => stp!(Pre, u64, 3),
                Op::Ldp64Off => ldp!(Off, u64, 3, |v| v),
                Op::Ldp64Post => ldp!(Post, u64, 3, |v| v),
                Op::Ldp64Pre => ldp!(Pre, u64, 3, |v| v),
                Op::LdpswOff => ldp!(Off, u32, 2, |v| v as i32 as i64 as u64),
                Op::LdpswPost => ldp!(Post, u32, 2, |v| v as i32 as i64 as u64),
                Op::LdpswPre => ldp!(Pre, u32, 2, |v| v as i32 as i64 as u64),
                Op::Ldxr | Op::Ldar => {
                    let size = insn >> 30;
                    let va = xsp!(rn!());
                    if insn & (1 << 23) == 0 {
                        if va & ((1 << size) - 1) != 0 {
                            left += 1;
                            ev = align_fault(va);
                            break 'outer;
                        }
                        EXCL = va;
                    }
                    let h = rptr!(va, 1u32 << size);
                    let v = match size {
                        0 => *(h as *const u8) as u64,
                        1 => (h as *const u16).read_unaligned() as u64,
                        2 => (h as *const u32).read_unaligned() as u64,
                        _ => (h as *const u64).read_unaligned(),
                    };
                    wz(xp, rd!(), v);
                }
                Op::Stxr | Op::Stlr => {
                    let size = insn >> 30;
                    let va = xsp!(rn!());
                    let excl = insn & (1 << 23) == 0;
                    if !excl || EXCL == va {
                        let v = rz(xp, rd!());
                        let h = wptr!(va, 1u32 << size);
                        match size {
                            0 => *(h as *mut u8) = v as u8,
                            1 => (h as *mut u16).write_unaligned(v as u16),
                            2 => (h as *mut u32).write_unaligned(v as u32),
                            _ => (h as *mut u64).write_unaligned(v),
                        }
                        wend!(h);
                        if excl {
                            wz(xp, rm!(), 0);
                        }
                    } else {
                        wz(xp, rm!(), 1);
                    }
                    EXCL = NO_EXCL;
                }
                Op::Ldxp => {
                    let va = xsp!(rn!());
                    let size = 2 + ((insn >> 30) & 1);
                    if va & ((2 << size) - 1) != 0 {
                        left += 1;
                        ev = align_fault(va);
                        break 'outer;
                    }
                    let h = rptr!(va, 2u32 << size);
                    let (a, b) = if size == 2 {
                        (*(h as *const u32) as u64, *((h + 4) as *const u32) as u64)
                    } else {
                        (*(h as *const u64), *((h + 8) as *const u64))
                    };
                    EXCL = va;
                    wz(xp, rd!(), a);
                    wz(xp, (insn >> 10) & 31, b);
                }
                Op::Stxp => {
                    let va = xsp!(rn!());
                    let size = 2 + ((insn >> 30) & 1);
                    // the monitor is only set for an aligned address
                    if EXCL == va {
                        let (a, b) = (rz(xp, rd!()), rz(xp, (insn >> 10) & 31));
                        let h = wptr!(va, 2u32 << size);
                        if size == 2 {
                            *(h as *mut u32) = a as u32;
                            *((h + 4) as *mut u32) = b as u32;
                        } else {
                            *(h as *mut u64) = a;
                            *((h + 8) as *mut u64) = b;
                        }
                        wz(xp, rm!(), 0);
                    } else {
                        wz(xp, rm!(), 1);
                    }
                    EXCL = NO_EXCL;
                }
                Op::Cas => {
                    let size = insn >> 30;
                    let va = xsp!(rn!());
                    if va & ((1 << size) - 1) != 0 {
                        left += 1;
                        ev = align_fault(va);
                        break 'outer;
                    }
                    // a write access even if the compare fails
                    let h = wptr!(va, 1u32 << size);
                    let new = rz(xp, rd!());
                    let want = rz(xp, rm!());
                    let old = match size {
                        0 => {
                            let p = h as *mut u8;
                            let old = *p;
                            if old == want as u8 {
                                *p = new as u8;
                            }
                            old as u64
                        }
                        1 => {
                            let p = h as *mut u16;
                            let old = *p;
                            if old == want as u16 {
                                *p = new as u16;
                            }
                            old as u64
                        }
                        2 => {
                            let p = h as *mut u32;
                            let old = *p;
                            if old == want as u32 {
                                *p = new as u32;
                            }
                            old as u64
                        }
                        _ => {
                            let p = h as *mut u64;
                            let old = *p;
                            if old == want {
                                *p = new;
                            }
                            old
                        }
                    };
                    wz(xp, rm!(), old);
                }
                Op::Casp => {
                    let va = xsp!(rn!());
                    let size = 2 + ((insn >> 30) & 1);
                    if va & ((2 << size) - 1) != 0 {
                        left += 1;
                        ev = align_fault(va);
                        break 'outer;
                    }
                    let h = wptr!(va, 2u32 << size);
                    let (rs, rt) = (rm!(), rd!());
                    let (w0, w1) = (rz(xp, rs), rz(xp, rs + 1));
                    let (n0, n1) = (rz(xp, rt), rz(xp, rt + 1));
                    if size == 2 {
                        let (p0, p1) = (h as *mut u32, (h + 4) as *mut u32);
                        let (o0, o1) = (*p0, *p1);
                        if o0 == w0 as u32 && o1 == w1 as u32 {
                            *p0 = n0 as u32;
                            *p1 = n1 as u32;
                        }
                        wz(xp, rs, o0 as u64);
                        wz(xp, rs + 1, o1 as u64);
                    } else {
                        let (p0, p1) = (h as *mut u64, (h + 8) as *mut u64);
                        let (o0, o1) = (*p0, *p1);
                        if o0 == w0 && o1 == w1 {
                            *p0 = n0;
                            *p1 = n1;
                        }
                        wz(xp, rs, o0);
                        wz(xp, rs + 1, o1);
                    }
                }
                Op::Atomic => {
                    let size = insn >> 30;
                    let va = xsp!(rn!());
                    if va & ((1 << size) - 1) != 0 {
                        left += 1;
                        ev = align_fault(va);
                        break 'outer;
                    }
                    let h = wptr!(va, 1u32 << size);
                    let bits = 8u32 << size;
                    let mask = if size == 3 { !0u64 } else { (1u64 << bits) - 1 };
                    let old = match size {
                        0 => *(h as *const u8) as u64,
                        1 => *(h as *const u16) as u64,
                        2 => *(h as *const u32) as u64,
                        _ => *(h as *const u64),
                    };
                    let v = rz(xp, rm!()) & mask;
                    let sx = |x: u64| ((x << (64 - bits)) as i64) >> (64 - bits);
                    let new = match (insn >> 12) & 15 {
                        0 => old.wrapping_add(v),
                        1 => old & !v,
                        2 => old ^ v,
                        3 => old | v,
                        4 => {
                            if sx(old) > sx(v) {
                                old
                            } else {
                                v
                            }
                        }
                        5 => {
                            if sx(old) < sx(v) {
                                old
                            } else {
                                v
                            }
                        }
                        6 => old.max(v),
                        7 => old.min(v),
                        _ => v,
                    };
                    match size {
                        0 => *(h as *mut u8) = new as u8,
                        1 => *(h as *mut u16) = new as u16,
                        2 => *(h as *mut u32) = new as u32,
                        _ => *(h as *mut u64) = new,
                    }
                    wz(xp, rd!(), old);
                }
                Op::VU | Op::VN | Op::VPo | Op::VPr | Op::VR => {
                    let scale = if insn & (1 << 23) != 0 { 4 } else { insn >> 30 };
                    let base = xsp!(rn!());
                    let (va, nb) = match (insn >> 24) & 1 {
                        1 => (base.wrapping_add((((insn >> 10) & 0xfff) as u64) << scale), base),
                        _ => match (insn >> 10) & 3 {
                            0 => (base.wrapping_add(imm9!()), base),
                            1 => (base, base.wrapping_add(imm9!())),
                            3 => (base.wrapping_add(imm9!()), base.wrapping_add(imm9!())),
                            _ => (regoff(xp, insn, scale), base),
                        },
                    };
                    let vp = (&raw mut (*r).v[rd!() as usize]) as *mut u64;
                    if insn & (1 << 22) != 0 {
                        let h = rptr!(va, 1u32 << scale);
                        let (lo, hi) = match scale {
                            0 => (*(h as *const u8) as u64, 0),
                            1 => ((h as *const u16).read_unaligned() as u64, 0),
                            2 => ((h as *const u32).read_unaligned() as u64, 0),
                            3 => ((h as *const u64).read_unaligned(), 0),
                            _ => ((h as *const u64).read_unaligned(), ((h + 8) as *const u64).read_unaligned()),
                        };
                        *vp = lo;
                        *vp.add(1) = hi;
                    } else {
                        let h = wptr!(va, 1u32 << scale);
                        let lo = *vp;
                        match scale {
                            0 => *(h as *mut u8) = lo as u8,
                            1 => (h as *mut u16).write_unaligned(lo as u16),
                            2 => (h as *mut u32).write_unaligned(lo as u32),
                            3 => (h as *mut u64).write_unaligned(lo),
                            _ => {
                                (h as *mut u64).write_unaligned(lo);
                                ((h + 8) as *mut u64).write_unaligned(*vp.add(1));
                            }
                        }
                        wend!(h);
                    }
                    xsp!(rn!()) = nb;
                }
                Op::VLit => {
                    let scale = 2 + (insn >> 30);
                    let h = rptr!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64), 1u32 << scale);
                    let vp = (&raw mut (*r).v[rd!() as usize]) as *mut u64;
                    let (lo, hi) = match scale {
                        2 => ((h as *const u32).read_unaligned() as u64, 0),
                        3 => ((h as *const u64).read_unaligned(), 0),
                        _ => ((h as *const u64).read_unaligned(), ((h + 8) as *const u64).read_unaligned()),
                    };
                    *vp = lo;
                    *vp.add(1) = hi;
                }
                Op::VPairOff | Op::VPairPost | Op::VPairPre => {
                    let scale = 2 + (insn >> 30);
                    let base = xsp!(rn!());
                    let off = imm7!(scale);
                    let (va, nb) = match (insn >> 23) & 3 {
                        1 => (base, base.wrapping_add(off)),
                        3 => (base.wrapping_add(off), base.wrapping_add(off)),
                        _ => (base.wrapping_add(off), base),
                    };
                    let v1 = (&raw mut (*r).v[rd!() as usize]) as *mut u64;
                    let v2 = (&raw mut (*r).v[((insn >> 10) & 31) as usize]) as *mut u64;
                    if insn & (1 << 22) != 0 {
                        let h = rptr!(va, 2u32 << scale);
                        match scale {
                            2 => {
                                let (a, b) = ((h as *const u32).read_unaligned(), ((h + 4) as *const u32).read_unaligned());
                                *v1 = a as u64;
                                *v2 = b as u64;
                                *v1.add(1) = 0;
                                *v2.add(1) = 0;
                            }
                            3 => {
                                let (a, b) = ((h as *const u64).read_unaligned(), ((h + 8) as *const u64).read_unaligned());
                                *v1 = a;
                                *v2 = b;
                                *v1.add(1) = 0;
                                *v2.add(1) = 0;
                            }
                            _ => {
                                let p = h as *const u64;
                                let (a, b, c, d) = (p.read_unaligned(), p.add(1).read_unaligned(), p.add(2).read_unaligned(), p.add(3).read_unaligned());
                                *v1 = a;
                                *v1.add(1) = b;
                                *v2 = c;
                                *v2.add(1) = d;
                            }
                        }
                    } else {
                        let h = wptr!(va, 2u32 << scale);
                        match scale {
                            2 => {
                                (h as *mut u32).write_unaligned(*v1 as u32);
                                ((h + 4) as *mut u32).write_unaligned(*v2 as u32);
                            }
                            3 => {
                                (h as *mut u64).write_unaligned(*v1);
                                ((h + 8) as *mut u64).write_unaligned(*v2);
                            }
                            _ => {
                                let p = h as *mut u64;
                                p.write_unaligned(*v1);
                                p.add(1).write_unaligned(*v1.add(1));
                                p.add(2).write_unaligned(*v2);
                                p.add(3).write_unaligned(*v2.add(1));
                            }
                        }
                        wend!(h);
                    }
                    xsp!(rn!()) = nb;
                }
                Op::VStruct => {
                    // (bytes, is a load); 0 bytes: not an instruction
                    let (bytes, load) = simd::struct_size(insn);
                    if bytes == 0 {
                        undef!()
                    }
                    let va = xsp!(rn!());
                    if load {
                        let h = rptr!(va, bytes);
                        simd::struct_load(r, insn, h);
                    } else {
                        let h = wptr!(va, bytes);
                        simd::struct_store(r, insn, h);
                        wend!(h);
                    }
                    if insn & (1 << 23) != 0 {
                        let m = rm!();
                        xsp!(rn!()) = va.wrapping_add(if m == 31 { bytes as u64 } else { xsp!(m) });
                    }
                }
                Op::Fcmp => {
                    match fp::fcmp(r, insn) {
                        Some(f) => nzcv = f,
                        None => undef!(),
                    }
                }
                Op::Fccmp => {
                    if cond_holds(insn >> 12, nzcv) {
                        match fp::fcmp(r, insn) {
                            Some(f) => nzcv = f,
                            None => undef!(),
                        }
                    } else {
                        if !fp::ftype_ok(insn) {
                            undef!()
                        }
                        nzcv = insn << 28;
                    }
                }
                Op::Fcsel => {
                    if !fp::ftype_ok(insn) {
                        undef!()
                    }
                    let src = if cond_holds(insn >> 12, nzcv) { rn!() } else { rm!() };
                    fp::fmov_reg(r, insn, src);
                }
                Op::Fjcvtzs => {
                    let (v, f) = fp::fjcvtzs(r, (*r).v[rn!() as usize][0]);
                    wz(xp, rd!(), v as u64);
                    nzcv = f;
                }
                Op::Simd => {
                    if !simd::exec(r, insn) {
                        undef!()
                    }
                }
            }
            pc = pc.wrapping_add(4);
            if pc & seqmask == 0 {
                continue 'outer;
            }
        }
    }
    (*r).pc = pc;
    (*r).pstate = nzcv as u64;
    INFO.icount = INFO.icount.wrapping_add((start - left) as u64);
    let _ = ACC_EXEC;
    ev
}
