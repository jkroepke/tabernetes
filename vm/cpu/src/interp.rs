// SPDX-License-Identifier: MIT
//! The decoder of the A64 instruction classes, a handler for each kind of instruction with
//! everything it may need, and `run`: it finds the page of the pc, lets the loop of `hot` or a
//! module of the JIT run it, and calls the handlers for what those two leave.

use crate::hot::{self, PAGE, R_BUDGET, R_FAR, R_FRESH, R_JIT, R_TABLE, ST_ACC, ST_P, ST_PC};
use crate::mmu::{self, TlbEntry};
use crate::sys::BITMASK;
use crate::{fp, jit, pages, simd, sys, Regs, EV_ALIGN, EV_BRK, EV_BUDGET, EV_FAULT, EV_PENDING, EV_STEP, EV_SYSCALL, EV_UNDEF, INFO};

/// What an instruction is. Fields are read from the instruction word when it
/// runs: they are at fixed places in A64.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u16)]
#[rustfmt::skip]
pub enum Op {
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
    Udf,
}

/// the kinds as constants, for the handlers
#[allow(non_upper_case_globals)]
#[rustfmt::skip]
mod k {
    use super::Op;
    pub const Udf: u16 = Op::Udf as u16;
    pub const Adr: u16 = Op::Adr as u16;
    pub const Adrp: u16 = Op::Adrp as u16;
    pub const AddI32: u16 = Op::AddI32 as u16;
    pub const AddsI32: u16 = Op::AddsI32 as u16;
    pub const SubI32: u16 = Op::SubI32 as u16;
    pub const SubsI32: u16 = Op::SubsI32 as u16;
    pub const AddI64: u16 = Op::AddI64 as u16;
    pub const AddsI64: u16 = Op::AddsI64 as u16;
    pub const SubI64: u16 = Op::SubI64 as u16;
    pub const SubsI64: u16 = Op::SubsI64 as u16;
    pub const AndI32: u16 = Op::AndI32 as u16;
    pub const OrrI32: u16 = Op::OrrI32 as u16;
    pub const EorI32: u16 = Op::EorI32 as u16;
    pub const AndsI32: u16 = Op::AndsI32 as u16;
    pub const AndI64: u16 = Op::AndI64 as u16;
    pub const OrrI64: u16 = Op::OrrI64 as u16;
    pub const EorI64: u16 = Op::EorI64 as u16;
    pub const AndsI64: u16 = Op::AndsI64 as u16;
    pub const Movn32: u16 = Op::Movn32 as u16;
    pub const Movz32: u16 = Op::Movz32 as u16;
    pub const Movk32: u16 = Op::Movk32 as u16;
    pub const Movn64: u16 = Op::Movn64 as u16;
    pub const Movz64: u16 = Op::Movz64 as u16;
    pub const Movk64: u16 = Op::Movk64 as u16;
    pub const Sbfm32: u16 = Op::Sbfm32 as u16;
    pub const Bfm32: u16 = Op::Bfm32 as u16;
    pub const Ubfm32: u16 = Op::Ubfm32 as u16;
    pub const Sbfm64: u16 = Op::Sbfm64 as u16;
    pub const Bfm64: u16 = Op::Bfm64 as u16;
    pub const Ubfm64: u16 = Op::Ubfm64 as u16;
    pub const Extr32: u16 = Op::Extr32 as u16;
    pub const Extr64: u16 = Op::Extr64 as u16;
    pub const B: u16 = Op::B as u16;
    pub const Bl: u16 = Op::Bl as u16;
    pub const Cbz32: u16 = Op::Cbz32 as u16;
    pub const Cbnz32: u16 = Op::Cbnz32 as u16;
    pub const Cbz64: u16 = Op::Cbz64 as u16;
    pub const Cbnz64: u16 = Op::Cbnz64 as u16;
    pub const Tbz: u16 = Op::Tbz as u16;
    pub const Tbnz: u16 = Op::Tbnz as u16;
    pub const Bcond: u16 = Op::Bcond as u16;
    pub const Br: u16 = Op::Br as u16;
    pub const Blr: u16 = Op::Blr as u16;
    pub const Ret: u16 = Op::Ret as u16;
    pub const Svc: u16 = Op::Svc as u16;
    pub const Brk: u16 = Op::Brk as u16;
    pub const Nop: u16 = Op::Nop as u16;
    pub const Clrex: u16 = Op::Clrex as u16;
    pub const Mrs: u16 = Op::Mrs as u16;
    pub const Msr: u16 = Op::Msr as u16;
    pub const SysOp: u16 = Op::SysOp as u16;
    pub const And32: u16 = Op::And32 as u16;
    pub const Bic32: u16 = Op::Bic32 as u16;
    pub const Orr32: u16 = Op::Orr32 as u16;
    pub const Orn32: u16 = Op::Orn32 as u16;
    pub const Eor32: u16 = Op::Eor32 as u16;
    pub const Eon32: u16 = Op::Eon32 as u16;
    pub const Ands32: u16 = Op::Ands32 as u16;
    pub const Bics32: u16 = Op::Bics32 as u16;
    pub const And64: u16 = Op::And64 as u16;
    pub const Bic64: u16 = Op::Bic64 as u16;
    pub const Orr64: u16 = Op::Orr64 as u16;
    pub const Orn64: u16 = Op::Orn64 as u16;
    pub const Eor64: u16 = Op::Eor64 as u16;
    pub const Eon64: u16 = Op::Eon64 as u16;
    pub const Ands64: u16 = Op::Ands64 as u16;
    pub const Bics64: u16 = Op::Bics64 as u16;
    pub const AddR32: u16 = Op::AddR32 as u16;
    pub const AddsR32: u16 = Op::AddsR32 as u16;
    pub const SubR32: u16 = Op::SubR32 as u16;
    pub const SubsR32: u16 = Op::SubsR32 as u16;
    pub const AddR64: u16 = Op::AddR64 as u16;
    pub const AddsR64: u16 = Op::AddsR64 as u16;
    pub const SubR64: u16 = Op::SubR64 as u16;
    pub const SubsR64: u16 = Op::SubsR64 as u16;
    pub const AddX32: u16 = Op::AddX32 as u16;
    pub const AddsX32: u16 = Op::AddsX32 as u16;
    pub const SubX32: u16 = Op::SubX32 as u16;
    pub const SubsX32: u16 = Op::SubsX32 as u16;
    pub const AddX64: u16 = Op::AddX64 as u16;
    pub const AddsX64: u16 = Op::AddsX64 as u16;
    pub const SubX64: u16 = Op::SubX64 as u16;
    pub const SubsX64: u16 = Op::SubsX64 as u16;
    pub const Adc32: u16 = Op::Adc32 as u16;
    pub const Adcs32: u16 = Op::Adcs32 as u16;
    pub const Sbc32: u16 = Op::Sbc32 as u16;
    pub const Sbcs32: u16 = Op::Sbcs32 as u16;
    pub const Adc64: u16 = Op::Adc64 as u16;
    pub const Adcs64: u16 = Op::Adcs64 as u16;
    pub const Sbc64: u16 = Op::Sbc64 as u16;
    pub const Sbcs64: u16 = Op::Sbcs64 as u16;
    pub const CcmR32: u16 = Op::CcmR32 as u16;
    pub const CcmR64: u16 = Op::CcmR64 as u16;
    pub const CcmI32: u16 = Op::CcmI32 as u16;
    pub const CcmI64: u16 = Op::CcmI64 as u16;
    pub const Csel32: u16 = Op::Csel32 as u16;
    pub const Csinc32: u16 = Op::Csinc32 as u16;
    pub const Csinv32: u16 = Op::Csinv32 as u16;
    pub const Csneg32: u16 = Op::Csneg32 as u16;
    pub const Csel64: u16 = Op::Csel64 as u16;
    pub const Csinc64: u16 = Op::Csinc64 as u16;
    pub const Csinv64: u16 = Op::Csinv64 as u16;
    pub const Csneg64: u16 = Op::Csneg64 as u16;
    pub const Udiv32: u16 = Op::Udiv32 as u16;
    pub const Sdiv32: u16 = Op::Sdiv32 as u16;
    pub const Lslv32: u16 = Op::Lslv32 as u16;
    pub const Lsrv32: u16 = Op::Lsrv32 as u16;
    pub const Asrv32: u16 = Op::Asrv32 as u16;
    pub const Rorv32: u16 = Op::Rorv32 as u16;
    pub const Udiv64: u16 = Op::Udiv64 as u16;
    pub const Sdiv64: u16 = Op::Sdiv64 as u16;
    pub const Lslv64: u16 = Op::Lslv64 as u16;
    pub const Lsrv64: u16 = Op::Lsrv64 as u16;
    pub const Asrv64: u16 = Op::Asrv64 as u16;
    pub const Rorv64: u16 = Op::Rorv64 as u16;
    pub const Crc32: u16 = Op::Crc32 as u16;
    pub const Rbit32: u16 = Op::Rbit32 as u16;
    pub const Rev16_32: u16 = Op::Rev16_32 as u16;
    pub const Rev32: u16 = Op::Rev32 as u16;
    pub const Clz32: u16 = Op::Clz32 as u16;
    pub const Cls32: u16 = Op::Cls32 as u16;
    pub const Rbit64: u16 = Op::Rbit64 as u16;
    pub const Rev16_64: u16 = Op::Rev16_64 as u16;
    pub const Rev32_64: u16 = Op::Rev32_64 as u16;
    pub const Rev64: u16 = Op::Rev64 as u16;
    pub const Clz64: u16 = Op::Clz64 as u16;
    pub const Cls64: u16 = Op::Cls64 as u16;
    pub const Madd32: u16 = Op::Madd32 as u16;
    pub const Msub32: u16 = Op::Msub32 as u16;
    pub const Madd64: u16 = Op::Madd64 as u16;
    pub const Msub64: u16 = Op::Msub64 as u16;
    pub const Smaddl: u16 = Op::Smaddl as u16;
    pub const Smsubl: u16 = Op::Smsubl as u16;
    pub const Smulh: u16 = Op::Smulh as u16;
    pub const Umaddl: u16 = Op::Umaddl as u16;
    pub const Umsubl: u16 = Op::Umsubl as u16;
    pub const Umulh: u16 = Op::Umulh as u16;
    pub const St8U: u16 = Op::St8U as u16;
    pub const St16U: u16 = Op::St16U as u16;
    pub const St32U: u16 = Op::St32U as u16;
    pub const St64U: u16 = Op::St64U as u16;
    pub const Ld8U: u16 = Op::Ld8U as u16;
    pub const Ld16U: u16 = Op::Ld16U as u16;
    pub const Ld32U: u16 = Op::Ld32U as u16;
    pub const Ld64U: u16 = Op::Ld64U as u16;
    pub const Ls8xU: u16 = Op::Ls8xU as u16;
    pub const Ls16xU: u16 = Op::Ls16xU as u16;
    pub const Ls32xU: u16 = Op::Ls32xU as u16;
    pub const Ls8wU: u16 = Op::Ls8wU as u16;
    pub const Ls16wU: u16 = Op::Ls16wU as u16;
    pub const St8N: u16 = Op::St8N as u16;
    pub const St16N: u16 = Op::St16N as u16;
    pub const St32N: u16 = Op::St32N as u16;
    pub const St64N: u16 = Op::St64N as u16;
    pub const Ld8N: u16 = Op::Ld8N as u16;
    pub const Ld16N: u16 = Op::Ld16N as u16;
    pub const Ld32N: u16 = Op::Ld32N as u16;
    pub const Ld64N: u16 = Op::Ld64N as u16;
    pub const Ls8xN: u16 = Op::Ls8xN as u16;
    pub const Ls16xN: u16 = Op::Ls16xN as u16;
    pub const Ls32xN: u16 = Op::Ls32xN as u16;
    pub const Ls8wN: u16 = Op::Ls8wN as u16;
    pub const Ls16wN: u16 = Op::Ls16wN as u16;
    pub const St8Po: u16 = Op::St8Po as u16;
    pub const St16Po: u16 = Op::St16Po as u16;
    pub const St32Po: u16 = Op::St32Po as u16;
    pub const St64Po: u16 = Op::St64Po as u16;
    pub const Ld8Po: u16 = Op::Ld8Po as u16;
    pub const Ld16Po: u16 = Op::Ld16Po as u16;
    pub const Ld32Po: u16 = Op::Ld32Po as u16;
    pub const Ld64Po: u16 = Op::Ld64Po as u16;
    pub const Ls8xPo: u16 = Op::Ls8xPo as u16;
    pub const Ls16xPo: u16 = Op::Ls16xPo as u16;
    pub const Ls32xPo: u16 = Op::Ls32xPo as u16;
    pub const Ls8wPo: u16 = Op::Ls8wPo as u16;
    pub const Ls16wPo: u16 = Op::Ls16wPo as u16;
    pub const St8Pr: u16 = Op::St8Pr as u16;
    pub const St16Pr: u16 = Op::St16Pr as u16;
    pub const St32Pr: u16 = Op::St32Pr as u16;
    pub const St64Pr: u16 = Op::St64Pr as u16;
    pub const Ld8Pr: u16 = Op::Ld8Pr as u16;
    pub const Ld16Pr: u16 = Op::Ld16Pr as u16;
    pub const Ld32Pr: u16 = Op::Ld32Pr as u16;
    pub const Ld64Pr: u16 = Op::Ld64Pr as u16;
    pub const Ls8xPr: u16 = Op::Ls8xPr as u16;
    pub const Ls16xPr: u16 = Op::Ls16xPr as u16;
    pub const Ls32xPr: u16 = Op::Ls32xPr as u16;
    pub const Ls8wPr: u16 = Op::Ls8wPr as u16;
    pub const Ls16wPr: u16 = Op::Ls16wPr as u16;
    pub const St8R: u16 = Op::St8R as u16;
    pub const St16R: u16 = Op::St16R as u16;
    pub const St32R: u16 = Op::St32R as u16;
    pub const St64R: u16 = Op::St64R as u16;
    pub const Ld8R: u16 = Op::Ld8R as u16;
    pub const Ld16R: u16 = Op::Ld16R as u16;
    pub const Ld32R: u16 = Op::Ld32R as u16;
    pub const Ld64R: u16 = Op::Ld64R as u16;
    pub const Ls8xR: u16 = Op::Ls8xR as u16;
    pub const Ls16xR: u16 = Op::Ls16xR as u16;
    pub const Ls32xR: u16 = Op::Ls32xR as u16;
    pub const Ls8wR: u16 = Op::Ls8wR as u16;
    pub const Ls16wR: u16 = Op::Ls16wR as u16;
    pub const LdLit32: u16 = Op::LdLit32 as u16;
    pub const LdLit64: u16 = Op::LdLit64 as u16;
    pub const LdLitSw: u16 = Op::LdLitSw as u16;
    pub const Stp32Off: u16 = Op::Stp32Off as u16;
    pub const Stp32Post: u16 = Op::Stp32Post as u16;
    pub const Stp32Pre: u16 = Op::Stp32Pre as u16;
    pub const Ldp32Off: u16 = Op::Ldp32Off as u16;
    pub const Ldp32Post: u16 = Op::Ldp32Post as u16;
    pub const Ldp32Pre: u16 = Op::Ldp32Pre as u16;
    pub const Stp64Off: u16 = Op::Stp64Off as u16;
    pub const Stp64Post: u16 = Op::Stp64Post as u16;
    pub const Stp64Pre: u16 = Op::Stp64Pre as u16;
    pub const Ldp64Off: u16 = Op::Ldp64Off as u16;
    pub const Ldp64Post: u16 = Op::Ldp64Post as u16;
    pub const Ldp64Pre: u16 = Op::Ldp64Pre as u16;
    pub const LdpswOff: u16 = Op::LdpswOff as u16;
    pub const LdpswPost: u16 = Op::LdpswPost as u16;
    pub const LdpswPre: u16 = Op::LdpswPre as u16;
    pub const Ldxr: u16 = Op::Ldxr as u16;
    pub const Stxr: u16 = Op::Stxr as u16;
    pub const Ldxp: u16 = Op::Ldxp as u16;
    pub const Stxp: u16 = Op::Stxp as u16;
    pub const Ldar: u16 = Op::Ldar as u16;
    pub const Stlr: u16 = Op::Stlr as u16;
    pub const Cas: u16 = Op::Cas as u16;
    pub const Casp: u16 = Op::Casp as u16;
    pub const Atomic: u16 = Op::Atomic as u16;
    pub const Fjcvtzs: u16 = Op::Fjcvtzs as u16;
    pub const VU: u16 = Op::VU as u16;
    pub const VN: u16 = Op::VN as u16;
    pub const VPo: u16 = Op::VPo as u16;
    pub const VPr: u16 = Op::VPr as u16;
    pub const VR: u16 = Op::VR as u16;
    pub const VLit: u16 = Op::VLit as u16;
    pub const VPairOff: u16 = Op::VPairOff as u16;
    pub const VPairPost: u16 = Op::VPairPost as u16;
    pub const VPairPre: u16 = Op::VPairPre as u16;
    pub const VStruct: u16 = Op::VStruct as u16;
    pub const Fcmp: u16 = Op::Fcmp as u16;
    pub const Fccmp: u16 = Op::Fccmp as u16;
    pub const Fcsel: u16 = Op::Fcsel as u16;
    pub const Simd: u16 = Op::Simd as u16;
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
                    4..=6 => Op::Nop, // DSB, DMB, ISB; no SB (ID_AA64ISAR1.SB is 0)
                    _ => Op::Udf,
                };
            }
            return Op::Udf;
        }
        if op0 == 1 {
            // SYSL has no instruction that a program may run
            return if l == 0 { Op::SysOp } else { Op::Udf };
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
                return Op::Udf;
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
                // LDAPUR, STLUR (RCPC2): size 011001 opc 0 imm9 00 Rn Rt
                if v == 1 || insn & 0x0020_0c00 != 0 {
                    return Op::Udf;
                }
                return match ldst_kind(size, opc) {
                    Some(_) if cfg!(feature = "smp") => {
                        if opc == 0 {
                            Op::Stlr
                        } else {
                            Op::Ldar
                        }
                    }
                    Some(k) => op_at(Op::St8N, k),
                    None => Op::Udf,
                };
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
                        if cfg!(feature = "smp") {
                            return Op::Ldar;
                        }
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

/// The address of the exclusive load. The stores compare it without the top byte: a
/// pointer with a tag is the same memory.
const NO_EXCL: u64 = !0;
/// the address that the exclusive monitor watches
pub static mut EXCL: u64 = NO_EXCL;
/// what the exclusive load read: with several CPUs the store is a compare and exchange
pub static mut EXCL_VAL: [u64; 2] = [0; 2];
/// DSB, DMB, and ISB, which keeps the loads behind a branch in order
pub fn is_barrier(insn: u32) -> bool {
    insn & 0xffff_f01f == 0xd503_301f && matches!((insn >> 5) & 7, 4..=6)
}

/// LDAPUR, STLUR: with several CPUs they are an Ldar and a Stlr with an offset and, for a load, a
/// sign: 0 none, 1 to 64 bits, 2 to 32 bits
pub fn rcpc2(insn: u32) -> Option<(i64, u32)> {
    if cfg!(feature = "smp") && insn & 0x3f00_0000 == 0x1900_0000 {
        Some((((insn << 11) as i32 >> 23) as i64, ((insn >> 22) & 3).saturating_sub(1)))
    } else {
        None
    }
}

/// CRC32, then CRC32C. Table k has what a byte does to the sum when k more bytes follow it,
/// so the bytes of an instruction are looked up side by side and not one after the other.
pub static mut CRC_TABLE: [[[u32; 256]; 8]; 2] = [[[0; 256]; 8]; 2];

pub unsafe fn init_crc() {
    for (t, poly) in [(0usize, 0xedb8_8320u32), (1, 0x82f6_3b78)] {
        for k in 0..8 {
            for i in 0..256usize {
                let mut c = if k == 0 { i as u32 } else { CRC_TABLE[t][k - 1][i] };
                for _ in 0..8 {
                    c = if c & 1 != 0 { (c >> 1) ^ poly } else { c >> 1 };
                }
                CRC_TABLE[t][k][i] = c;
            }
        }
    }
}

/// The JIT has its own code for it (`crc32` of `jit.rs`).
#[inline(never)]
unsafe fn crc32(insn: u32, acc: u32, val: u64) -> u32 {
    let t = &CRC_TABLE[((insn >> 12) & 1) as usize];
    let bytes = 1usize << ((insn >> 10) & 3);
    let v = val ^ acc as u64;
    let mut c = if bytes < 4 { acc >> (8 * bytes) } else { 0 };
    for i in 0..bytes {
        c ^= t[7 & (bytes - 1 - i)][(v >> (8 * i)) as u8 as usize];
    }
    c
}

pub unsafe fn code_changed(start: u32, end: u32) {
    #[cfg(feature = "smp")]
    crate::share::changed(start, end);
    pages::changed(start, end);
    #[cfg(feature = "smp")]
    crate::smp::broadcast(crate::smp::CODE, 0, start as u64, end as u64);
}

#[cold]
#[inline(never)]
unsafe fn align_fault(va: u64) -> u32 {
    INFO.addr = va;
    EV_ALIGN
}

/// A handler gets the registers, the host address of the instruction, NZCV (if it is one that
/// reads it, see `flag_use`) and the pc. It returns one of H_* and leaves the rest in ST_*.
type Handler = unsafe extern "C" fn(*mut u64, u32, u32, u64) -> u32;

/// the next instruction is the next to run
const H_NEXT: u32 = 0;
/// a jump to ST_X
const H_JUMP: u32 = 1;
/// the event ST_X at this instruction (a system call: at the next one)
const H_EVENT: u32 = 2;

/// what one instruction leaves
struct Out {
    how: u32,
    nzcv: u32,
    x: u64,
}
static mut ST_NZCV: u32 = 0;
static mut ST_X: u64 = 0;

/// Which pages are hot is a matter of samples: after every TICK instructions `run` looks where
/// the interpreter is, and that page gets them all. The loop of `hot` counts nothing.
pub static mut TICK: i32 = 1024;
/// instructions until the next look
static mut PHASE: i32 = 1024;

/// The price of a module changed: 32 samples before the smallest one, 1024 instructions at most
/// (both hosts).
pub unsafe fn set_tick() {
    TICK = (jit::price(0) / 32).clamp(1, 1024) as i32;
    PHASE = TICK;
}

/// What an instruction of `simd` counts for the heat of its page, and what it counts that
/// the interpreter comes to a page through `run`, in instructions: they take as long.
const SIMD_HEAT: u32 = 24;
const ARRIVAL_HEAT: u32 = 6;

/// Does an instruction read (1) or write (2) NZCV?
const fn flag_use(op: u16) -> u8 {
    match op {
        k::Adc32 | k::Sbc32 | k::Adc64 | k::Sbc64 | k::Csel32..=k::Csneg64 | k::Bcond | k::Fcsel | k::Mrs => 1,
        k::Adcs32 | k::Sbcs32 | k::Adcs64 | k::Sbcs64 | k::CcmR32..=k::CcmI64 | k::Fccmp | k::Msr => 3,
        k::AddsI32 | k::SubsI32 | k::AddsI64 | k::SubsI64 | k::AndsI32 | k::AndsI64 => 2,
        k::Ands32 | k::Bics32 | k::Ands64 | k::Bics64 | k::Fcmp | k::Fjcvtzs => 2,
        k::AddsR32 | k::SubsR32 | k::AddsR64 | k::SubsR64 | k::AddsX32 | k::SubsX32 | k::AddsX64 | k::SubsX64 => 2,
        _ => 0,
    }
}
static FLAG_USE: [u8; 256] = {
    let mut t = [0; 256];
    let mut i = 0;
    while i < 256 {
        t[i] = flag_use(i as u16);
        i += 1;
    }
    t
};

/// MSR for a handler: (done, NZCV). The address of the flags is taken here, not in the
/// handler, which could not end with a tail call then.
#[inline(never)]
unsafe fn msr(r: *mut Regs, insn: u32, v: u64, nzcv: u32) -> u64 {
    let mut f = nzcv;
    let ok = sys::msr(r, insn, v, &mut f);
    (ok as u64) << 32 | f as u64
}

/// One instruction of kind K, with everything it may need: a walk of the page tables, a
/// fault, a call.
unsafe extern "C" fn h<const K: u16>(xp: *mut u64, ip: u32, nzcv: u32, pc: u64) -> u32 {
    let n = exec::<K>(xp, ip, nzcv, pc);
    ST_NZCV = n.nzcv;
    ST_X = n.x;
    n.how
}

#[inline(always)]
unsafe fn exec<const K: u16>(xp: *mut u64, ip: u32, nzcv: u32, pc: u64) -> Out {
    let insn = *(ip as *const u32);
    let r = xp as *mut Regs;
    let tlb: *mut TlbEntry = *mmu::TLB;
    let mut nzcv = nzcv;
    'x: {
        macro_rules! out {
            ($how:expr, $x:expr) => {
                break 'x Out { how: $how, nzcv, x: $x as u64 }
            };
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
                        out!(H_EVENT, EV_FAULT);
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
                        out!(H_EVENT, EV_FAULT);
                    }
                    h
                }
            }};
        }
        // to write two words of 1 << size bytes at once
        macro_rules! pair_ptr {
            ($va:expr, $size:expr) => {{
                let h = wptr!($va, 2u32 << $size);
                #[cfg(feature = "smp")]
                let h = {
                    let mut h = h;
                    while $size == 3 && !crate::smp::pairs_in(h) {
                        h = wptr!($va, 16u32);
                    }
                    h
                };
                h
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
        macro_rules! ra {
            () => {
                (insn >> 10) & 31
            };
        }
        // a register, 31 is XZR
        macro_rules! rz {
            ($n:expr) => {
                rz(xp, $n)
            };
        }
        macro_rules! wz {
            ($n:expr, $v:expr) => {
                wz(xp, $n, $v)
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
                out!(H_EVENT, EV_UNDEF);
            }};
        }
        // a taken branch, by $off bytes
        macro_rules! jump {
            ($off:expr) => {
                break 'x Out { how: H_JUMP, nzcv, x: pc.wrapping_add($off as i64 as u64) }
            };
        }
        macro_rules! off19 {
            () => {
                ((insn << 8) as i32 >> 11) & !3
            };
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
                wz!(rd!(), $conv);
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
                wz!(rd!(), a);
                wz!(ra!(), b);
            }};
        }
        macro_rules! stp {
            ($mode:ident, $ty:ty, $sz:expr) => {{
                let (va, nb) = pair_ea!($mode, $sz);
                let a = rz(xp, rd!());
                let b = rz(xp, ra!());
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
                    wz!(rd!(), res);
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
                    wz!(rd!(), res);
                } else {
                    let res = (if $sub { a.wrapping_sub(b) } else { a.wrapping_add(b) }) as $ty as u64;
                    if $sp {
                        xsp!(rd!()) = res;
                    } else {
                        wz!(rd!(), res);
                    }
                }
            }};
        }
        macro_rules! shifted {
            (u64) => {
                shift64(rz!(rm!()), (insn >> 22) & 3, (insn >> 10) & 63)
            };
            (u32) => {
                shift32(rz!(rm!()) as u32, (insn >> 22) & 3, (insn >> 10) & 31) as u64
            };
        }
        macro_rules! extended {
            () => {
                extend(rz!(rm!()), (insn >> 13) & 7) << ((insn >> 10) & 7)
            };
        }
        macro_rules! logic_i {
            ($ty:ty, |$a:ident, $b:ident| $e:expr, $flags:expr) => {{
                let $a = rz!(rn!()) as $ty;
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
                let $a = rz!(rn!()) as $ty;
                let $b = shifted!($ty) as $ty;
                let res: $ty = $e;
                if $flags {
                    nzcv = if core::mem::size_of::<$ty>() == 8 { nz64(res as u64) } else { nz32(res as u32) };
                }
                wz!(rd!(), res as u64);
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
                wz!(rd!(), res);
            }};
        }
        macro_rules! ccm {
            ($ty:ty, $b:expr) => {{
                if cond_holds(insn >> 12, nzcv) {
                    let a = rz!(rn!());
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
                wz!(rd!(), res as u64);
            }};
        }
        macro_rules! dp2 {
            ($ty:ty, |$a:ident, $b:ident| $e:expr) => {{
                let $a = rz!(rn!()) as $ty;
                let $b = rz!(rm!()) as $ty;
                let res: $ty = $e;
                wz!(rd!(), res as u64);
            }};
        }
        macro_rules! dp1 {
            ($ty:ty, |$a:ident| $e:expr) => {{
                let $a = rz!(rn!()) as $ty;
                let res: $ty = $e;
                wz!(rd!(), res as u64);
            }};
        }
        macro_rules! mul3 {
            (|$a:ident, $b:ident, $c:ident| $e:expr) => {{
                let $a = rz!(rn!());
                let $b = rz!(rm!());
                let $c = rz(xp, ra!());
                wz!(rd!(), $e);
            }};
        }
        macro_rules! bitfield {
            ($ty:ty, $ity:ty, $w:expr, $kind:expr) => {{
                let immr = (insn >> 16) & 63;
                let imms = (insn >> 10) & 63;
                let src = rz!(rn!()) as $ty;
                let up = $w - 1 - imms;
                let down = (up + immr) & ($w - 1);
                let res: $ty = match $kind {
                    0 => (((src << up) as $ity) >> down) as $ty,
                    2 => (src << up) >> down,
                    _ => {
                        let mask = ((!0 as $ty) << up) >> down;
                        (rz!(rd!()) as $ty & !mask) | ((src << up) >> down)
                    }
                };
                wz!(rd!(), res as u64);
            }};
        }

        match K {
            k::Udf => undef!(),
            k::Adr => {
                let imm = (((insn << 8) as i32 >> 11) & !3) as i64 as u64 | ((insn >> 29) & 3) as u64;
                wz!(rd!(), pc.wrapping_add(imm));
            }
            k::Adrp => {
                let imm = (((insn << 8) as i32 >> 11) & !3) as i64 as u64 | ((insn >> 29) & 3) as u64;
                wz!(rd!(), (pc & !0xfff).wrapping_add(imm << 12));
            }
            k::AddI32 => addsub_i!(u32, false, false),
            k::AddsI32 => addsub_i!(u32, false, true),
            k::SubI32 => addsub_i!(u32, true, false),
            k::SubsI32 => addsub_i!(u32, true, true),
            k::AddI64 => addsub_i!(u64, false, false),
            k::AddsI64 => addsub_i!(u64, false, true),
            k::SubI64 => addsub_i!(u64, true, false),
            k::SubsI64 => addsub_i!(u64, true, true),
            k::AndI32 => logic_i!(u32, |a, b| a & b, false),
            k::OrrI32 => logic_i!(u32, |a, b| a | b, false),
            k::EorI32 => logic_i!(u32, |a, b| a ^ b, false),
            k::AndsI32 => logic_i!(u32, |a, b| a & b, true),
            k::AndI64 => logic_i!(u64, |a, b| a & b, false),
            k::OrrI64 => logic_i!(u64, |a, b| a | b, false),
            k::EorI64 => logic_i!(u64, |a, b| a ^ b, false),
            k::AndsI64 => logic_i!(u64, |a, b| a & b, true),
            k::Movn32 => wz!(rd!(), !((((insn >> 5) & 0xffff) as u64) << (((insn >> 21) & 3) * 16)) as u32 as u64),
            k::Movz32 | k::Movz64 => wz!(rd!(), (((insn >> 5) & 0xffff) as u64) << (((insn >> 21) & 3) * 16)),
            k::Movn64 => wz!(rd!(), !((((insn >> 5) & 0xffff) as u64) << (((insn >> 21) & 3) * 16))),
            k::Movk32 | k::Movk64 => {
                let sh = ((insn >> 21) & 3) * 16;
                let old = rz!(rd!());
                let v = (old & !(0xffffu64 << sh)) | ((((insn >> 5) & 0xffff) as u64) << sh);
                wz!(rd!(), if insn >> 31 == 0 { v as u32 as u64 } else { v });
            }
            k::Sbfm32 => bitfield!(u32, i32, 32, 0),
            k::Bfm32 => bitfield!(u32, i32, 32, 1),
            k::Ubfm32 => bitfield!(u32, i32, 32, 2),
            k::Sbfm64 => bitfield!(u64, i64, 64, 0),
            k::Bfm64 => bitfield!(u64, i64, 64, 1),
            k::Ubfm64 => bitfield!(u64, i64, 64, 2),
            k::Extr32 => {
                let lsb = (insn >> 10) & 31;
                let (hi, lo) = (rz!(rn!()) as u32, rz!(rm!()) as u32);
                let res = if lsb == 0 { lo } else { (lo >> lsb) | (hi << (32 - lsb)) };
                wz!(rd!(), res as u64);
            }
            k::Extr64 => {
                let lsb = (insn >> 10) & 63;
                let (hi, lo) = (rz!(rn!()), rz!(rm!()));
                let res = if lsb == 0 { lo } else { (lo >> lsb) | (hi << (64 - lsb)) };
                wz!(rd!(), res);
            }
            k::B => jump!((insn << 6) as i32 >> 4),
            k::Bl => {
                *xp.add(30) = pc.wrapping_add(4);
                jump!((insn << 6) as i32 >> 4)
            }
            k::Cbz32 => {
                if rz!(rd!()) as u32 == 0 {
                    jump!(off19!())
                }
            }
            k::Cbnz32 => {
                if rz!(rd!()) as u32 != 0 {
                    jump!(off19!())
                }
            }
            k::Cbz64 => {
                if rz!(rd!()) == 0 {
                    jump!(off19!())
                }
            }
            k::Cbnz64 => {
                if rz!(rd!()) != 0 {
                    jump!(off19!())
                }
            }
            k::Tbz | k::Tbnz => {
                let bit = ((insn >> 31) << 5) | ((insn >> 19) & 31);
                if (rz!(rd!()) >> bit) & 1 == (K == k::Tbnz) as u64 {
                    jump!(((insn << 13) as i32 >> 16) & !3)
                }
            }
            k::Bcond => {
                if cond_holds(insn, nzcv) {
                    jump!(off19!())
                }
            }
            k::Br | k::Ret => out!(H_JUMP, rz!(rn!())),
            k::Blr => {
                let t = rz!(rn!());
                *xp.add(30) = pc.wrapping_add(4);
                out!(H_JUMP, t)
            }
            k::Svc => out!(H_EVENT, EV_SYSCALL),
            k::Brk => {
                INFO.insn = insn;
                out!(H_EVENT, EV_BRK);
            }
            k::Nop => {
                if crate::jit::COUNT && (insn == 0xd503_203f || insn == 0xd503_3fdf) {
                    crate::jit::CNT[13] += 1;
                }
                if cfg!(feature = "smp") && is_barrier(insn) {
                    core::sync::atomic::fence(core::sync::atomic::Ordering::SeqCst);
                }
            }
            k::Clrex => EXCL = NO_EXCL,
            k::Mrs => match sys::mrs(r, insn, nzcv) {
                Some(v) => wz(xp, rd!(), v),
                None => undef!(),
            },
            k::Msr => {
                let res = msr(r, insn, rz(xp, rd!()), nzcv);
                if res >> 32 == 0 {
                    undef!()
                }
                nzcv = res as u32;
            }
            k::SysOp => {
                // op1:CRn:CRm:op2
                let v = rz(xp, rd!());
                match (insn >> 5) & 0x3fff {
                    0x1ba1 => {
                        // DC ZVA
                        let h = wptr!(v & !63, 64);
                        core::ptr::write_bytes(h as *mut u8, 0, 64);
                    }
                    0x1ba9 => {
                        // IC IVAU: a page that is not there is a fault, as on hardware. The kernel maps
                        // it, and it does not know that the code in it is new.
                        let h = rptr!(v & !63, 1);
                        code_changed(h, h + 64);
                    }
                    // DC CVAC, CVAU, CVAP, CIVAC
                    0x1bd1 | 0x1bd9 | 0x1be1 | 0x1bf1 => {}
                    _ => undef!(),
                }
            }
            k::And32 => logic_r!(u32, |a, b| a & b, false),
            k::Bic32 => logic_r!(u32, |a, b| a & !b, false),
            k::Orr32 => logic_r!(u32, |a, b| a | b, false),
            k::Orn32 => logic_r!(u32, |a, b| a | !b, false),
            k::Eor32 => logic_r!(u32, |a, b| a ^ b, false),
            k::Eon32 => logic_r!(u32, |a, b| a ^ !b, false),
            k::Ands32 => logic_r!(u32, |a, b| a & b, true),
            k::Bics32 => logic_r!(u32, |a, b| a & !b, true),
            k::And64 => logic_r!(u64, |a, b| a & b, false),
            k::Bic64 => logic_r!(u64, |a, b| a & !b, false),
            k::Orr64 => logic_r!(u64, |a, b| a | b, false),
            k::Orn64 => logic_r!(u64, |a, b| a | !b, false),
            k::Eor64 => logic_r!(u64, |a, b| a ^ b, false),
            k::Eon64 => logic_r!(u64, |a, b| a ^ !b, false),
            k::Ands64 => logic_r!(u64, |a, b| a & b, true),
            k::Bics64 => logic_r!(u64, |a, b| a & !b, true),
            k::AddR32 => addsub_r!(u32, false, false, rz!(rn!()), shifted!(u32), false),
            k::AddsR32 => addsub_r!(u32, false, true, rz!(rn!()), shifted!(u32), false),
            k::SubR32 => addsub_r!(u32, true, false, rz!(rn!()), shifted!(u32), false),
            k::SubsR32 => addsub_r!(u32, true, true, rz!(rn!()), shifted!(u32), false),
            k::AddR64 => addsub_r!(u64, false, false, rz!(rn!()), shifted!(u64), false),
            k::AddsR64 => addsub_r!(u64, false, true, rz!(rn!()), shifted!(u64), false),
            k::SubR64 => addsub_r!(u64, true, false, rz!(rn!()), shifted!(u64), false),
            k::SubsR64 => addsub_r!(u64, true, true, rz!(rn!()), shifted!(u64), false),
            k::AddX32 => addsub_r!(u32, false, false, xsp!(rn!()), extended!(), true),
            k::AddsX32 => addsub_r!(u32, false, true, xsp!(rn!()), extended!(), true),
            k::SubX32 => addsub_r!(u32, true, false, xsp!(rn!()), extended!(), true),
            k::SubsX32 => addsub_r!(u32, true, true, xsp!(rn!()), extended!(), true),
            k::AddX64 => addsub_r!(u64, false, false, xsp!(rn!()), extended!(), true),
            k::AddsX64 => addsub_r!(u64, false, true, xsp!(rn!()), extended!(), true),
            k::SubX64 => addsub_r!(u64, true, false, xsp!(rn!()), extended!(), true),
            k::SubsX64 => addsub_r!(u64, true, true, xsp!(rn!()), extended!(), true),
            k::Adc32 => adc!(u32, false, false),
            k::Adcs32 => adc!(u32, false, true),
            k::Sbc32 => adc!(u32, true, false),
            k::Sbcs32 => adc!(u32, true, true),
            k::Adc64 => adc!(u64, false, false),
            k::Adcs64 => adc!(u64, false, true),
            k::Sbc64 => adc!(u64, true, false),
            k::Sbcs64 => adc!(u64, true, true),
            k::CcmR32 => ccm!(u32, rz!(rm!())),
            k::CcmR64 => ccm!(u64, rz!(rm!())),
            k::CcmI32 => ccm!(u32, rm!() as u64),
            k::CcmI64 => ccm!(u64, rm!() as u64),
            k::Csel32 => csel!(u32, |b| b),
            k::Csinc32 => csel!(u32, |b| b.wrapping_add(1)),
            k::Csinv32 => csel!(u32, |b| !b),
            k::Csneg32 => csel!(u32, |b| b.wrapping_neg()),
            k::Csel64 => csel!(u64, |b| b),
            k::Csinc64 => csel!(u64, |b| b.wrapping_add(1)),
            k::Csinv64 => csel!(u64, |b| !b),
            k::Csneg64 => csel!(u64, |b| b.wrapping_neg()),
            k::Udiv32 => dp2!(u32, |a, b| if b == 0 { 0 } else { a / b }),
            k::Sdiv32 => dp2!(u32, |a, b| if b == 0 { 0 } else { (a as i32).wrapping_div(b as i32) as u32 }),
            k::Lslv32 => dp2!(u32, |a, b| a << (b & 31)),
            k::Lsrv32 => dp2!(u32, |a, b| a >> (b & 31)),
            k::Asrv32 => dp2!(u32, |a, b| ((a as i32) >> (b & 31)) as u32),
            k::Rorv32 => dp2!(u32, |a, b| a.rotate_right(b & 31)),
            k::Udiv64 => dp2!(u64, |a, b| if b == 0 { 0 } else { a / b }),
            k::Sdiv64 => dp2!(u64, |a, b| if b == 0 { 0 } else { (a as i64).wrapping_div(b as i64) as u64 }),
            k::Lslv64 => dp2!(u64, |a, b| a << (b & 63)),
            k::Lsrv64 => dp2!(u64, |a, b| a >> (b & 63)),
            k::Asrv64 => dp2!(u64, |a, b| ((a as i64) >> (b & 63)) as u64),
            k::Rorv64 => dp2!(u64, |a, b| a.rotate_right((b & 63) as u32)),
            k::Crc32 => {
                let res = crc32(insn, rz(xp, rn!()) as u32, rz(xp, rm!()));
                wz(xp, rd!(), res as u64);
            }
            k::Rbit32 => dp1!(u32, |a| a.reverse_bits()),
            k::Rev16_32 => dp1!(u32, |a| ((a & 0xff00_ff00) >> 8) | ((a & 0x00ff_00ff) << 8)),
            k::Rev32 => dp1!(u32, |a| a.swap_bytes()),
            k::Clz32 => dp1!(u32, |a| a.leading_zeros()),
            k::Cls32 => dp1!(u32, |a| (a ^ ((a as i32) >> 31) as u32).leading_zeros() - 1),
            k::Rbit64 => dp1!(u64, |a| a.reverse_bits()),
            k::Rev16_64 => dp1!(u64, |a| ((a & 0xff00_ff00_ff00_ff00) >> 8) | ((a & 0x00ff_00ff_00ff_00ff) << 8)),
            k::Rev32_64 => dp1!(u64, |a| a.swap_bytes().rotate_left(32)),
            k::Rev64 => dp1!(u64, |a| a.swap_bytes()),
            k::Clz64 => dp1!(u64, |a| a.leading_zeros() as u64),
            k::Cls64 => dp1!(u64, |a| ((a ^ ((a as i64) >> 63) as u64).leading_zeros() - 1) as u64),
            k::Madd32 => mul3!(|a, b, c| (c as u32).wrapping_add((a as u32).wrapping_mul(b as u32)) as u64),
            k::Msub32 => mul3!(|a, b, c| (c as u32).wrapping_sub((a as u32).wrapping_mul(b as u32)) as u64),
            k::Madd64 => mul3!(|a, b, c| c.wrapping_add(a.wrapping_mul(b))),
            k::Msub64 => mul3!(|a, b, c| c.wrapping_sub(a.wrapping_mul(b))),
            k::Smaddl => mul3!(|a, b, c| c.wrapping_add((a as i32 as i64).wrapping_mul(b as i32 as i64) as u64)),
            k::Smsubl => mul3!(|a, b, c| c.wrapping_sub((a as i32 as i64).wrapping_mul(b as i32 as i64) as u64)),
            k::Umaddl => mul3!(|a, b, c| c.wrapping_add((a as u32 as u64).wrapping_mul(b as u32 as u64))),
            k::Umsubl => mul3!(|a, b, c| c.wrapping_sub((a as u32 as u64).wrapping_mul(b as u32 as u64))),
            k::Smulh => dp2!(u64, |a, b| ((a as i64 as i128 * b as i64 as i128) >> 64) as u64),
            k::Umulh => dp2!(u64, |a, b| ((a as u128 * b as u128) >> 64) as u64),
            k::St8U => st!(U, u8, 0),
            k::St16U => st!(U, u16, 1),
            k::St32U => st!(U, u32, 2),
            k::St64U => st!(U, u64, 3),
            k::Ld8U => ld!(U, u8, 0, |v| v as u64),
            k::Ld16U => ld!(U, u16, 1, |v| v as u64),
            k::Ld32U => ld!(U, u32, 2, |v| v as u64),
            k::Ld64U => ld!(U, u64, 3, |v| v),
            k::Ls8xU => ld!(U, u8, 0, |v| v as i8 as i64 as u64),
            k::Ls16xU => ld!(U, u16, 1, |v| v as i16 as i64 as u64),
            k::Ls32xU => ld!(U, u32, 2, |v| v as i32 as i64 as u64),
            k::Ls8wU => ld!(U, u8, 0, |v| v as i8 as i32 as u32 as u64),
            k::Ls16wU => ld!(U, u16, 1, |v| v as i16 as i32 as u32 as u64),
            k::St8N => st!(N, u8, 0),
            k::St16N => st!(N, u16, 1),
            k::St32N => st!(N, u32, 2),
            k::St64N => st!(N, u64, 3),
            k::Ld8N => ld!(N, u8, 0, |v| v as u64),
            k::Ld16N => ld!(N, u16, 1, |v| v as u64),
            k::Ld32N => ld!(N, u32, 2, |v| v as u64),
            k::Ld64N => ld!(N, u64, 3, |v| v),
            k::Ls8xN => ld!(N, u8, 0, |v| v as i8 as i64 as u64),
            k::Ls16xN => ld!(N, u16, 1, |v| v as i16 as i64 as u64),
            k::Ls32xN => ld!(N, u32, 2, |v| v as i32 as i64 as u64),
            k::Ls8wN => ld!(N, u8, 0, |v| v as i8 as i32 as u32 as u64),
            k::Ls16wN => ld!(N, u16, 1, |v| v as i16 as i32 as u32 as u64),
            k::St8Po => st!(Po, u8, 0),
            k::St16Po => st!(Po, u16, 1),
            k::St32Po => st!(Po, u32, 2),
            k::St64Po => st!(Po, u64, 3),
            k::Ld8Po => ld!(Po, u8, 0, |v| v as u64),
            k::Ld16Po => ld!(Po, u16, 1, |v| v as u64),
            k::Ld32Po => ld!(Po, u32, 2, |v| v as u64),
            k::Ld64Po => ld!(Po, u64, 3, |v| v),
            k::Ls8xPo => ld!(Po, u8, 0, |v| v as i8 as i64 as u64),
            k::Ls16xPo => ld!(Po, u16, 1, |v| v as i16 as i64 as u64),
            k::Ls32xPo => ld!(Po, u32, 2, |v| v as i32 as i64 as u64),
            k::Ls8wPo => ld!(Po, u8, 0, |v| v as i8 as i32 as u32 as u64),
            k::Ls16wPo => ld!(Po, u16, 1, |v| v as i16 as i32 as u32 as u64),
            k::St8Pr => st!(Pr, u8, 0),
            k::St16Pr => st!(Pr, u16, 1),
            k::St32Pr => st!(Pr, u32, 2),
            k::St64Pr => st!(Pr, u64, 3),
            k::Ld8Pr => ld!(Pr, u8, 0, |v| v as u64),
            k::Ld16Pr => ld!(Pr, u16, 1, |v| v as u64),
            k::Ld32Pr => ld!(Pr, u32, 2, |v| v as u64),
            k::Ld64Pr => ld!(Pr, u64, 3, |v| v),
            k::Ls8xPr => ld!(Pr, u8, 0, |v| v as i8 as i64 as u64),
            k::Ls16xPr => ld!(Pr, u16, 1, |v| v as i16 as i64 as u64),
            k::Ls32xPr => ld!(Pr, u32, 2, |v| v as i32 as i64 as u64),
            k::Ls8wPr => ld!(Pr, u8, 0, |v| v as i8 as i32 as u32 as u64),
            k::Ls16wPr => ld!(Pr, u16, 1, |v| v as i16 as i32 as u32 as u64),
            k::St8R => st!(R, u8, 0),
            k::St16R => st!(R, u16, 1),
            k::St32R => st!(R, u32, 2),
            k::St64R => st!(R, u64, 3),
            k::Ld8R => ld!(R, u8, 0, |v| v as u64),
            k::Ld16R => ld!(R, u16, 1, |v| v as u64),
            k::Ld32R => ld!(R, u32, 2, |v| v as u64),
            k::Ld64R => ld!(R, u64, 3, |v| v),
            k::Ls8xR => ld!(R, u8, 0, |v| v as i8 as i64 as u64),
            k::Ls16xR => ld!(R, u16, 1, |v| v as i16 as i64 as u64),
            k::Ls32xR => ld!(R, u32, 2, |v| v as i32 as i64 as u64),
            k::Ls8wR => ld!(R, u8, 0, |v| v as i8 as i32 as u32 as u64),
            k::Ls16wR => ld!(R, u16, 1, |v| v as i16 as i32 as u32 as u64),
            k::LdLit32 => {
                let h = rptr!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64), 4);
                wz!(rd!(), (h as *const u32).read_unaligned() as u64);
            }
            k::LdLit64 => {
                let h = rptr!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64), 8);
                wz!(rd!(), (h as *const u64).read_unaligned());
            }
            k::LdLitSw => {
                let h = rptr!(pc.wrapping_add((((insn << 8) as i32 >> 11) & !3) as i64 as u64), 4);
                wz!(rd!(), (h as *const i32).read_unaligned() as i64 as u64);
            }
            k::Stp32Off => stp!(Off, u32, 2),
            k::Stp32Post => stp!(Post, u32, 2),
            k::Stp32Pre => stp!(Pre, u32, 2),
            k::Ldp32Off => ldp!(Off, u32, 2, |v| v as u64),
            k::Ldp32Post => ldp!(Post, u32, 2, |v| v as u64),
            k::Ldp32Pre => ldp!(Pre, u32, 2, |v| v as u64),
            k::Stp64Off => stp!(Off, u64, 3),
            k::Stp64Post => stp!(Post, u64, 3),
            k::Stp64Pre => stp!(Pre, u64, 3),
            k::Ldp64Off => ldp!(Off, u64, 3, |v| v),
            k::Ldp64Post => ldp!(Post, u64, 3, |v| v),
            k::Ldp64Pre => ldp!(Pre, u64, 3, |v| v),
            k::LdpswOff => ldp!(Off, u32, 2, |v| v as i32 as i64 as u64),
            k::LdpswPost => ldp!(Post, u32, 2, |v| v as i32 as i64 as u64),
            k::LdpswPre => ldp!(Pre, u32, 2, |v| v as i32 as i64 as u64),
            k::Ldxr | k::Ldar => {
                let size = insn >> 30;
                let (off, sign) = rcpc2(insn).unwrap_or((0, 0));
                let va = xsp!(rn!()).wrapping_add(off as u64);
                let excl = insn & 0x3f80_0000 == 0x0800_0000;
                if excl {
                    if va & ((1 << size) - 1) != 0 {
                        out!(H_EVENT, align_fault(va));
                    }
                    EXCL = va;
                }
                let h = rptr!(va, 1u32 << size);
                #[cfg(feature = "smp")]
                let v = crate::smp::load(h, size);
                #[cfg(feature = "smp")]
                if excl {
                    EXCL_VAL[0] = v;
                }
                #[cfg(not(feature = "smp"))]
                let v = match size {
                    0 => *(h as *const u8) as u64,
                    1 => (h as *const u16).read_unaligned() as u64,
                    2 => (h as *const u32).read_unaligned() as u64,
                    _ => (h as *const u64).read_unaligned(),
                };
                let sx = 64 - (8 << size);
                let v = match sign {
                    0 => v,
                    1 => ((v << sx) as i64 >> sx) as u64,
                    _ => ((v << sx) as i64 >> sx) as u32 as u64,
                };
                wz(xp, rd!(), v);
            }
            k::Stxr | k::Stlr => {
                let size = insn >> 30;
                let va = xsp!(rn!()).wrapping_add(rcpc2(insn).map_or(0, |r| r.0) as u64);
                let excl = insn & 0x3f80_0000 == 0x0800_0000;
                if excl && va & ((1 << size) - 1) != 0 {
                    // the mark may be of a smaller access
                    out!(H_EVENT, align_fault(va));
                }
                if !excl || (EXCL ^ va) << 8 == 0 {
                    let v = rz(xp, rd!());
                    let h = wptr!(va, 1u32 << size);
                    #[cfg(feature = "smp")]
                    let failed = {
                        let _held = crate::smp::half(h);
                        if excl {
                            (crate::smp::cas(h, size, EXCL_VAL[0], v) != EXCL_VAL[0]) as u64
                        } else {
                            crate::smp::store(h, size, v);
                            0
                        }
                    };
                    #[cfg(not(feature = "smp"))]
                    let failed = {
                        match size {
                            0 => *(h as *mut u8) = v as u8,
                            1 => (h as *mut u16).write_unaligned(v as u16),
                            2 => (h as *mut u32).write_unaligned(v as u32),
                            _ => (h as *mut u64).write_unaligned(v),
                        }
                        0
                    };
                    wend!(h);
                    if excl {
                        wz(xp, rm!(), failed);
                    }
                } else {
                    wz(xp, rm!(), 1);
                }
                // STLR leaves the mark, like every other store and like the modules
                if excl {
                    EXCL = NO_EXCL;
                }
            }
            k::Ldxp => {
                let va = xsp!(rn!());
                let size = 2 + ((insn >> 30) & 1);
                if va & ((2 << size) - 1) != 0 {
                    out!(H_EVENT, align_fault(va));
                }
                let h = rptr!(va, 2u32 << size);
                #[cfg(feature = "smp")]
                let (a, b) = crate::smp::pair_load(h, size);
                #[cfg(not(feature = "smp"))]
                let (a, b) = if size == 2 {
                    (*(h as *const u32) as u64, *((h + 4) as *const u32) as u64)
                } else {
                    (*(h as *const u64), *((h + 8) as *const u64))
                };
                EXCL_VAL = [a, b];
                EXCL = va;
                wz(xp, rd!(), a);
                wz(xp, (insn >> 10) & 31, b);
            }
            k::Stxp => {
                let va = xsp!(rn!());
                let size = 2 + ((insn >> 30) & 1);
                if va & ((2 << size) - 1) != 0 {
                    out!(H_EVENT, align_fault(va));
                }
                if (EXCL ^ va) << 8 == 0 {
                    let (a, b) = (rz(xp, rd!()), rz(xp, (insn >> 10) & 31));
                    let h = pair_ptr!(va, size);
                    #[cfg(feature = "smp")]
                    let failed = {
                        let want = (EXCL_VAL[0], EXCL_VAL[1]);
                        crate::smp::pair_cas(h, size, want, (a, b)) != want
                    };
                    #[cfg(not(feature = "smp"))]
                    let failed = {
                        if size == 2 {
                            *(h as *mut u32) = a as u32;
                            *((h + 4) as *mut u32) = b as u32;
                        } else {
                            *(h as *mut u64) = a;
                            *((h + 8) as *mut u64) = b;
                        }
                        false
                    };
                    wz(xp, rm!(), failed as u64);
                } else {
                    wz(xp, rm!(), 1);
                }
                EXCL = NO_EXCL;
            }
            k::Cas => {
                let size = insn >> 30;
                let va = xsp!(rn!());
                if va & ((1 << size) - 1) != 0 {
                    out!(H_EVENT, align_fault(va));
                }
                // a write access even if the compare fails
                let h = wptr!(va, 1u32 << size);
                let new = rz(xp, rd!());
                let want = rz(xp, rm!());
                #[cfg(feature = "smp")]
                let old = {
                    let _held = crate::smp::half(h);
                    crate::smp::cas(h, size, want, new)
                };
                #[cfg(not(feature = "smp"))]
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
            k::Casp => {
                let va = xsp!(rn!());
                let size = 2 + ((insn >> 30) & 1);
                if va & ((2 << size) - 1) != 0 {
                    out!(H_EVENT, align_fault(va));
                }
                let h = pair_ptr!(va, size);
                let (rs, rt) = (rm!(), rd!());
                let (w0, w1) = (rz(xp, rs), rz(xp, rs + 1));
                let (n0, n1) = (rz(xp, rt), rz(xp, rt + 1));
                #[cfg(feature = "smp")]
                {
                    let half = |v: u64| if size == 2 { v as u32 as u64 } else { v };
                    let (o0, o1) = crate::smp::pair_cas(h, size, (half(w0), half(w1)), (n0, n1));
                    wz(xp, rs, o0);
                    wz(xp, rs + 1, o1);
                }
                #[cfg(not(feature = "smp"))]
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
            k::Atomic => {
                let size = insn >> 30;
                let va = xsp!(rn!());
                if va & ((1 << size) - 1) != 0 {
                    out!(H_EVENT, align_fault(va));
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
                let op = |old: u64| match (insn >> 12) & 15 {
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
                #[cfg(feature = "smp")]
                let old = {
                    let _held = crate::smp::half(h);
                    let mut old = old;
                    loop {
                        let seen = crate::smp::cas(h, size, old, op(old));
                        if seen == old {
                            break old;
                        }
                        old = seen;
                    }
                };
                #[cfg(not(feature = "smp"))]
                {
                    let new = op(old);
                    match size {
                        0 => *(h as *mut u8) = new as u8,
                        1 => *(h as *mut u16) = new as u16,
                        2 => *(h as *mut u32) = new as u32,
                        _ => *(h as *mut u64) = new,
                    }
                }
                wz(xp, rd!(), old);
            }
            k::VU | k::VN | k::VPo | k::VPr | k::VR => {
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
            k::VLit => {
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
            k::VPairOff | k::VPairPost | k::VPairPre => {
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
            k::VStruct => {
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
            k::Fcmp => {
                match fp::fcmp(r, insn) {
                    Some(f) => nzcv = f,
                    None => undef!(),
                }
            }
            k::Fccmp => {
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
            k::Fcsel => {
                if !fp::ftype_ok(insn) {
                    undef!()
                }
                let src = if cond_holds(insn >> 12, nzcv) { rn!() } else { rm!() };
                fp::fmov_reg(r, insn, src);
            }
            k::Fjcvtzs => {
                let (v, f) = fp::fjcvtzs(r, (*r).v[rn!() as usize][0]);
                wz(xp, rd!(), v as u64);
                nzcv = f;
            }
            k::Simd => {
                if !simd::exec(r, insn) {
                    undef!()
                }
            }
            _ => undef!(),
        }
        Out { how: H_NEXT, nzcv, x: 0 }
    }
}

/// Did the interpreter run so much of a page that a module is worth it? Before that, at a quarter of
/// the price, the page forgets what ran in it, so that the module has only what runs again.
unsafe fn worth(slot: usize) -> bool {
    let pm = pages::meta(slot);
    // twice as much for each module that the page had: the interpreter may run what no module can
    let made = ((*pm).flags / pages::PAGE_MODULE).min(8);
    let price = jit::price(pages::ran(slot)).saturating_mul(1 << made);
    let seen = (*pm).flags & pages::PAGE_SEEN != 0;
    let at = if seen { price } else { price / 4 };
    if (*pm).hot < at {
        (*pm).limit = at;
        return false;
    }
    if !seen {
        (*pm).flags |= pages::PAGE_SEEN;
        (*pm).hot = 0;
        (*pm).limit = jit::first();
        pages::forget(slot);
    }
    seen
}

/// A page that is hot enough is compiled.
unsafe fn compile_hot(slot: usize, pc: u64) {
    let pm = pages::meta(slot);
    let mark = || {
        let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
        if (*e).tag == pc & !0xfff {
            (*e).marks = pages::marks(slot);
        }
    };
    #[cfg(feature = "smp")]
    if (*pm).hot >= crate::share::TAKE && (*pm).key != 0 && !jit::FORCE && crate::share::take(slot) {
        mark();
        return;
    }
    // (key 0: a module needed a slot since the page ran, and `pages` took this one)
    if (*pm).hot < (*pm).limit || (*pm).key == 0 {
        return;
    }
    #[cfg(not(feature = "smp"))]
    if crate::ahead::waits(slot) {
        if crate::ahead::late(slot) {
            jit::compile(slot, pc & !0xfff);
        }
        return;
    }
    #[cfg(not(feature = "smp"))]
    if !jit::FORCE && crate::ahead::early(slot) {
        return;
    }
    if !jit::FORCE && !worth(slot) {
        mark();
        return;
    }
    #[cfg(not(feature = "smp"))]
    if crate::ahead::ask(slot, pc & !0xfff) {
        // only in tests: the module has to be there before the page goes on
        while jit::FORCE && crate::ahead::waits(slot) {
            crate::ahead::arrived();
        }
        return;
    }
    jit::compile(slot, pc & !0xfff);
}

/// Goes on at ST_P.
#[inline(always)]
unsafe fn go() -> u32 {
    if hot::ready() {
        hot::hot()
    } else {
        R_TABLE
    }
}

/// `turns` came back because the page of the pc gets compiled now
const R_HEAT: u32 = 5;
/// `turns` came back because a module left the instruction at the pc to the interpreter
const R_BAIL: u32 = 6;
/// `run` begins, or goes on after an interrupt, a fault or a system call
const R_START: u32 = 7;
/// why `turns` came back
static mut WHY: u32 = 0;
/// for R_HEAT: why the interpreter came to the pc
static mut CAME: u32 = 0;

/// The last bails at some places: the operation there, how many instructions had run in modules, and how
/// many bails in a row came soon after the one before.
static mut BAILS: [(u32, u32, u32); 16] = [(0, 0, 0); 16];
/// A loop that is one block (`jit::MAX_BLOCK`) and bails in each turn does it again after so many
/// instructions. A loop that writes to new pages does not: 4 instructions for 64 bytes are 256 for a page.
const SOON: u32 = 96;
/// So many in a row are no chance. A page fault at an entry is two: the module misses the TLB again after it.
const OFTEN: u32 = 3;

/// The interpreter goes on at an instruction that is no entry of a module, which may become one.
#[inline(always)]
unsafe fn came_to(mark: *mut u8, why: u32) {
    if why == R_FAR {
        *mark = pages::JUMPED;
    } else if *mark == 0 {
        *mark = pages::CHANCE;
    }
}

/// The same after a bail; `p` is the operation there.
unsafe fn bailed_to(mark: *mut u8, p: *const hot::Uop) {
    let (at, now) = (p as u32, jit::STAT[2] as u32);
    let last = &mut *(&raw mut BAILS[at as usize >> 3 & 15]);
    let soon = last.0 == at && now.wrapping_sub(last.1) < SOON;
    *last = (at, now, if soon { last.2 + 1 } else { 0 });
    came_to(mark, if last.2 >= OFTEN { R_FAR } else { R_BAIL });
}

/// The interpreter and the modules in turns, for as long as nothing else is to do: the way that
/// programs go most of the time, a few hundred instructions per turn. The page of the pc is in
/// the code TLB. `came`: why the pc is the next one, a jump goes there (R_FAR), R_START, R_BAIL or
/// something less. Returns what is left of the budget; the pc is in
/// the registers.
#[inline(never)]
unsafe fn turns(r: *mut Regs, mut left: i32, mut came: u32) -> i32 {
    let mut pc = (*r).pc;
    WHY = loop {
        let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
        if (*e).tag != pc & !0xffc || left <= 0 || INFO.pending != 0 {
            break R_FAR;
        }
        let i = (pc as usize & 0xffc) >> 2;
        let mut p = (*e).ops.add(i);
        let mut slot = (*e).slot as usize - 1;
        if (*p).kind != hot::k::Jit {
            if came >= R_FAR {
                // an entry for the JIT, and the page gets hotter
                if came == R_BAIL {
                    bailed_to((*e).marks.add(i), p);
                } else {
                    came_to((*e).marks.add(i), came);
                }
                let pm = pages::meta(slot);
                (*pm).hot += ARRIVAL_HEAT;
                if (*pm).hot >= (*pm).limit && jit::ENABLED {
                    CAME = came;
                    break R_HEAT;
                }
            }
            let chunk = left.min(PHASE);
            *PAGE = pc & !0xfff;
            ST_P = p;
            ST_ACC = (p as u32).wrapping_add((chunk as u32) << 3);
            let mut why = go();
            while why == R_FRESH {
                hot::first_run(ST_P);
                why = go();
            }
            p = ST_P;
            let ran = chunk - (ST_ACC.wrapping_sub(p as u32) as i32 >> 3);
            left -= ran;
            PHASE -= ran;
            if why == R_FAR {
                (*r).pc = ST_PC;
                break R_FAR;
            }
            slot = pages::slot_of(p);
            pc = *PAGE + ((p as u32 - pages::ops(slot) as u32) >> 1) as u64;
            if why != R_JIT || PHASE <= 0 || left <= 0 {
                (*r).pc = pc;
                break if why == R_JIT { R_BUDGET } else { why };
            }
        }
        if !jit::fits(slot, (*r).fpcr) {
            (*r).pc = pc;
            break R_TABLE;
        }
        left = jit::enter(r, slot, pc, left);
        pc = (*r).pc;
        came = R_FAR;
        if jit::BAIL != 0 {
            break R_BAIL;
        }
    };
    left
}

pub unsafe fn run(r: *mut Regs, budget: i32, step: bool) -> u32 {
    let xp = r as *mut u64;
    jit::set_nzcv((*r).pstate as u32 & 0xf000_0000);
    let start = if step || budget < 1 { 1 } else { budget };
    #[cfg(not(feature = "smp"))]
    let start = start - crate::ahead::earlier(start);
    let mut left = start;
    EXCL = NO_EXCL;
    #[cfg(not(feature = "smp"))]
    {
        if crate::ahead::OPEN != 0 {
            crate::ahead::arrived();
        }
        if jit::STAT[2] >= crate::ahead::NEXT_JOIN {
            crate::ahead::join();
        }
    }
    // why the instruction at the pc is the next one
    let mut why = if step { R_TABLE } else { R_START };
    // Behind a bail, registers may have values of a later instruction (`Window` in jit.rs). Nobody may see
    // them, so it goes on, whatever comes, until so much of the budget is left.
    let mut until = start;
    let mut pc;
    let ev = loop {
        pc = (*r).pc;
        let stop = left <= 0 || INFO.pending != 0;
        if stop && left <= until {
            break if left > 0 {
                EV_PENDING
            } else if step {
                EV_STEP
            } else {
                EV_BUDGET
            };
        }
        let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
        if (*e).tag != pc & !0xffc {
            if pc & 3 != 0 {
                break align_fault(pc);
            }
            let Some(addend) = mmu::exec_page(pc) else {
                if mmu::tag_only(pc) {
                    // a branch to a pointer with a tag: the pc has none (TBI0 with TBID0 = 0)
                    (*r).pc = pc & ((1 << 56) - 1);
                    continue;
                }
                break EV_FAULT;
            };
            let slot = pages::get((pc as u32 & !0xfff).wrapping_add(addend));
            // for the jumps of `hot` and of the modules into this page
            (*e).tag = pc & !0xfff;
            (*e).ops = pages::ops(slot);
            (*e).slot = slot as u32 + 1;
            (*e).marks = pages::marks(slot);
        }
        let slot = (*e).slot as usize - 1;
        let pm = pages::meta(slot);
        let i = (pc as usize & 0xffc) >> 2;
        let kind = (*(*e).ops.add(i)).kind;
        if why == R_BAIL && kind == hot::k::Jit {
            if i + 1 < 1024 {
                // the next instruction becomes an entry, so that the next module goes on there
                bailed_to(pages::entries(slot).add(i + 1), (*e).ops.add(i + 1));
                (*pm).hot += ARRIVAL_HEAT;
            }
            why = R_TABLE;
        }
        if why != R_TABLE && !stop {
            if (*r).fpcr != jit::FPCR {
                jit::FPCR = (*r).fpcr;
                jit::flush_to_zero((*r).fpcr);
                mmu::renew();
            }
            left = turns(r, left, why);
            why = WHY;
            if why == R_BAIL {
                jit::BAIL = 0;
                jit::STAT[1] += 1;
                // (an older repetition may still be under way)
                until = until.min(left - jit::REPEAT as i32);
                jit::REPEAT = 0;
            }
            if PHASE <= 0 {
                // the page of the last instruction gets the heat of all since the last look
                let slot = pages::slot_of(ST_P);
                let pm = pages::meta(slot);
                (*pm).hot = (*pm).hot.wrapping_add((TICK - PHASE) as u32);
                PHASE = TICK;
                #[cfg(not(feature = "smp"))]
                if crate::ahead::OPEN != 0 {
                    crate::ahead::arrived();
                }
                // A page with a module is compiled again when a jump goes to an instruction
                // that is no entry of it (R_HEAT), not for what the module leaves to `run`.
                if jit::ENABLED && jit::wanted((*pm).flags) {
                    compile_hot(slot, *PAGE);
                }
            } else if why == R_HEAT {
                let pc = (*r).pc;
                let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
                compile_hot((*e).slot as usize - 1, pc);
                came_to((*e).marks.add((pc as usize & 0xffc) >> 2), CAME);
                why = R_BUDGET;
            }
            continue;
        }
        // One instruction by its handler. It is the last one that ran, if PHASE ends with it.
        ST_P = (*e).ops.add(i);
        *PAGE = pc & !0xfff;
        let ip = (*pm).key - 1 + (i as u32) * 4;
        let op = if kind == hot::k::Table { (*(*e).ops.add(i)).a as usize } else { decode(*(ip as *const u32)) as usize & 255 };
        #[cfg(feature = "prof")]
        crate::prof::handler(slot, op, kind == hot::k::Jit);
        let uses = FLAG_USE[op];
        let nzcv = if uses != 0 { jit::nzcv() } else { 0 };
        let how = HANDLERS[op](xp, ip, nzcv, pc);
        if uses & 2 != 0 {
            jit::set_nzcv(ST_NZCV);
        }
        if op == Op::Simd as usize {
            // Vector code costs ten times as much here as in a module: each instruction
            // counts more for the compile of the page.
            (*pm).hot = (*pm).hot.wrapping_add(SIMD_HEAT);
        }
        if how == H_EVENT && ST_X != EV_SYSCALL as u64 {
            break ST_X as u32;
        }
        left -= 1;
        PHASE -= 1;
        (*r).pc = pc + 4;
        if how == H_EVENT {
            break EV_SYSCALL;
        }
        // (what follows is no target of a jump: R_BUDGET)
        why = R_BUDGET;
        if how == H_JUMP {
            (*r).pc = ST_X;
            why = R_FAR;
        }
        if step {
            why = R_TABLE;
        }
    };
    #[cfg(not(feature = "smp"))]
    if ev == EV_BUDGET || ev == EV_PENDING {
        crate::ahead::sample(pc);
    }
    (*r).pstate = jit::nzcv() as u64;
    INFO.icount = INFO.icount.wrapping_add((start - left) as u64);
    ev
}

#[rustfmt::skip]
static HANDLERS: [Handler; 256] = [
    h::<0>, h::<1>, h::<2>, h::<3>, h::<4>, h::<5>, h::<6>, h::<7>,
    h::<8>, h::<9>, h::<10>, h::<11>, h::<12>, h::<13>, h::<14>, h::<15>,
    h::<16>, h::<17>, h::<18>, h::<19>, h::<20>, h::<21>, h::<22>, h::<23>,
    h::<24>, h::<25>, h::<26>, h::<27>, h::<28>, h::<29>, h::<30>, h::<31>,
    h::<32>, h::<33>, h::<34>, h::<35>, h::<36>, h::<37>, h::<38>, h::<39>,
    h::<40>, h::<41>, h::<42>, h::<43>, h::<44>, h::<45>, h::<46>, h::<47>,
    h::<48>, h::<49>, h::<50>, h::<51>, h::<52>, h::<53>, h::<54>, h::<55>,
    h::<56>, h::<57>, h::<58>, h::<59>, h::<60>, h::<61>, h::<62>, h::<63>,
    h::<64>, h::<65>, h::<66>, h::<67>, h::<68>, h::<69>, h::<70>, h::<71>,
    h::<72>, h::<73>, h::<74>, h::<75>, h::<76>, h::<77>, h::<78>, h::<79>,
    h::<80>, h::<81>, h::<82>, h::<83>, h::<84>, h::<85>, h::<86>, h::<87>,
    h::<88>, h::<89>, h::<90>, h::<91>, h::<92>, h::<93>, h::<94>, h::<95>,
    h::<96>, h::<97>, h::<98>, h::<99>, h::<100>, h::<101>, h::<102>, h::<103>,
    h::<104>, h::<105>, h::<106>, h::<107>, h::<108>, h::<109>, h::<110>, h::<111>,
    h::<112>, h::<113>, h::<114>, h::<115>, h::<116>, h::<117>, h::<118>, h::<119>,
    h::<120>, h::<121>, h::<122>, h::<123>, h::<124>, h::<125>, h::<126>, h::<127>,
    h::<128>, h::<129>, h::<130>, h::<131>, h::<132>, h::<133>, h::<134>, h::<135>,
    h::<136>, h::<137>, h::<138>, h::<139>, h::<140>, h::<141>, h::<142>, h::<143>,
    h::<144>, h::<145>, h::<146>, h::<147>, h::<148>, h::<149>, h::<150>, h::<151>,
    h::<152>, h::<153>, h::<154>, h::<155>, h::<156>, h::<157>, h::<158>, h::<159>,
    h::<160>, h::<161>, h::<162>, h::<163>, h::<164>, h::<165>, h::<166>, h::<167>,
    h::<168>, h::<169>, h::<170>, h::<171>, h::<172>, h::<173>, h::<174>, h::<175>,
    h::<176>, h::<177>, h::<178>, h::<179>, h::<180>, h::<181>, h::<182>, h::<183>,
    h::<184>, h::<185>, h::<186>, h::<187>, h::<188>, h::<189>, h::<190>, h::<191>,
    h::<192>, h::<193>, h::<194>, h::<195>, h::<196>, h::<197>, h::<198>, h::<199>,
    h::<200>, h::<201>, h::<202>, h::<203>, h::<204>, h::<205>, h::<206>, h::<207>,
    h::<208>, h::<209>, h::<210>, h::<211>, h::<212>, h::<213>, h::<214>, h::<215>,
    h::<216>, h::<217>, h::<218>, h::<219>, h::<220>, h::<221>, h::<222>, h::<223>,
    h::<224>, h::<225>, h::<226>, h::<227>, h::<228>, h::<229>, h::<230>, h::<231>,
    h::<232>, h::<233>, h::<234>, h::<235>, h::<236>, h::<237>, h::<238>, h::<239>,
    h::<240>, h::<241>, h::<242>, h::<243>, h::<244>, h::<245>, h::<246>, h::<247>,
    h::<248>, h::<249>, h::<250>, h::<251>, h::<252>, h::<253>, h::<254>, h::<255>,
];
