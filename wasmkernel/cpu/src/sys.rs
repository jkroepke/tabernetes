// SPDX-License-Identifier: MIT
//! System registers that EL0 may read and write, the ID registers (as Linux
//! shows them to user space), hwcaps, and tables of the integer decoder.

use crate::{now, Regs};

// AT_HWCAP bits of arm64
pub const HWCAP_FP: u64 = 1 << 0;
pub const HWCAP_ASIMD: u64 = 1 << 1;
pub const HWCAP_AES: u64 = 1 << 3;
pub const HWCAP_PMULL: u64 = 1 << 4;
pub const HWCAP_SHA1: u64 = 1 << 5;
pub const HWCAP_SHA2: u64 = 1 << 6;
pub const HWCAP_CRC32: u64 = 1 << 7;
pub const HWCAP_ATOMICS: u64 = 1 << 8;
pub const HWCAP_FPHP: u64 = 1 << 9;
pub const HWCAP_ASIMDHP: u64 = 1 << 10;
pub const HWCAP_CPUID: u64 = 1 << 11;
pub const HWCAP_ASIMDRDM: u64 = 1 << 12;
pub const HWCAP_JSCVT: u64 = 1 << 13;
pub const HWCAP_FCMA: u64 = 1 << 14;
pub const HWCAP_LRCPC: u64 = 1 << 15;
pub const HWCAP_ASIMDDP: u64 = 1 << 20;
pub const HWCAP_SHA512: u64 = 1 << 21;
pub const HWCAP_ILRCPC: u64 = 1 << 26;

/// Only what is complete.
/// The crypto instructions pay only because the JIT has code for them (jit_crypto.rs): as a call of
/// a helper, SHA was slower than the code that a program has for a CPU without it.
/// The arithmetic of half precision (FPHP, ASIMDHP) works, but it is not here: it is soft float
/// (wasm has no f16), and libraries for neural networks have code for single precision, which is.
pub const HWCAP: u64 = HWCAP_FP | HWCAP_ASIMD | HWCAP_AES | HWCAP_PMULL | HWCAP_SHA1 | HWCAP_SHA2 | HWCAP_SHA512 | HWCAP_CRC32 | HWCAP_ATOMICS
    | HWCAP_CPUID | HWCAP_ASIMDRDM | HWCAP_JSCVT | HWCAP_FCMA | HWCAP_LRCPC | HWCAP_ASIMDDP | HWCAP_ILRCPC;
pub const HWCAP2: u32 = 0;

/// IminLine and DminLine 64 bytes, IDC (no DC CVAU needed), not DIC: code
/// that changes must be announced with IC IVAU.
pub const CTR_EL0: u64 = 0x9444_c004;
/// DC ZVA clears 64 bytes
pub const DCZID_EL0: u64 = 4;

const fn has(bit: u64) -> u64 {
    (HWCAP & bit != 0) as u64
}
const ID_AA64ISAR0: u64 = (has(HWCAP_AES) + has(HWCAP_PMULL)) << 4
    | has(HWCAP_SHA1) << 8
    | (has(HWCAP_SHA2) + has(HWCAP_SHA512)) << 12
    | has(HWCAP_CRC32) << 16
    | (has(HWCAP_ATOMICS) * 2) << 20
    | has(HWCAP_ASIMDRDM) << 28
    | has(HWCAP_ASIMDDP) << 44;
const ID_AA64ISAR1: u64 =
    has(HWCAP_JSCVT) << 12 | has(HWCAP_FCMA) << 16 | (has(HWCAP_LRCPC) + has(HWCAP_ILRCPC)) << 20;
const ID_AA64PFR0: u64 = has(HWCAP_FPHP) << 16 | has(HWCAP_ASIMDHP) << 20;
/// a Cortex-A76
const MIDR: u64 = 0x413f_d0b1;

/// The values of a logical immediate by N:immr:imms; 0 is not a valid one.
pub static mut BITMASK: [u64; 8192] = [0; 8192];

fn decode_bitmask(n: u32, immr: u32, imms: u32) -> u64 {
    let v = (n << 6) | (!imms & 63);
    if v == 0 {
        return 0;
    }
    let len = 31 - v.leading_zeros();
    if len < 1 {
        return 0;
    }
    let levels = (1u32 << len) - 1;
    let s = imms & levels;
    let r = immr & levels;
    if s == levels {
        return 0;
    }
    let esize = 1u32 << len;
    let mut elem: u64 = (1u64 << (s + 1)) - 1;
    if r != 0 {
        elem = (elem >> r) | (elem << (esize - r));
        if esize < 64 {
            elem &= (1u64 << esize) - 1;
        }
    }
    let mut out = elem;
    let mut size = esize;
    while size < 64 {
        out |= out << size;
        size *= 2;
    }
    out
}

pub unsafe fn init() {
    for i in 0..8192u32 {
        BITMASK[i as usize] = decode_bitmask(i >> 12, (i >> 6) & 63, i & 63);
    }
}

pub const FPCR_WRITE: u32 = 0x07c8_0000; // AHP DN FZ RMode FZ16
pub const FPSR_MASK: u32 = 0xf800_009f; // NZCV (AArch32, RES0 here), QC, IDC, IXC, UFC, OFC, DZC, IOC

/// MRS: None for a register that EL0 has not.
#[inline(never)]
pub unsafe fn mrs(r: *mut Regs, insn: u32, nzcv: u32) -> Option<u64> {
    // op0:op1:CRn:CRm:op2
    let key = (insn >> 5) & 0xffff;
    let (op0, op1, crn, crm, op2) = ((key >> 14) & 3, (key >> 11) & 7, (key >> 7) & 15, (key >> 3) & 15, key & 7);
    Some(match (op0, op1, crn, crm, op2) {
        (3, 3, 4, 2, 0) => nzcv as u64,
        (3, 3, 4, 4, 0) => (*r).fpcr as u64,
        (3, 3, 4, 4, 1) => (*r).fpsr as u64,
        (3, 3, 13, 0, 2) => (*r).tpidr,
        (3, 3, 13, 0, 3) => 0,
        (3, 3, 14, 0, 0) => 1_000_000_000,
        (3, 3, 14, 0, 1) | (3, 3, 14, 0, 2) => {
            crate::jit::CNT[14] += 1024;
            // as wasm_clock_ns() of the kernel
            (now() * 1e6 + 0.5) as u64
        }
        (3, 3, 0, 0, 1) => CTR_EL0,
        (3, 3, 0, 0, 7) => DCZID_EL0,
        (3, 0, 0, 0, 0) => MIDR,
        (3, 0, 0, 0, 5) => 0x8000_0000,
        (3, 0, 0, 0, 6) => 0,
        (3, 0, 0, 4, 0) => ID_AA64PFR0,
        (3, 0, 0, 6, 0) => ID_AA64ISAR0,
        (3, 0, 0, 6, 1) => ID_AA64ISAR1,
        // the other ID registers read as 0, as with the emulation of Linux
        (3, 0, 0, 1..=7, _) => 0,
        _ => return None,
    })
}

/// MSR: false for a register that EL0 cannot write.
#[inline(never)]
pub unsafe fn msr(r: *mut Regs, insn: u32, v: u64, nzcv: &mut u32) -> bool {
    let key = (insn >> 5) & 0xffff;
    let (op0, op1, crn, crm, op2) = ((key >> 14) & 3, (key >> 11) & 7, (key >> 7) & 15, (key >> 3) & 15, key & 7);
    match (op0, op1, crn, crm, op2) {
        (3, 3, 4, 2, 0) => *nzcv = v as u32 & 0xf000_0000,
        (3, 3, 4, 4, 0) => {
            (*r).fpcr = v as u32 & FPCR_WRITE;
            crate::fp::fpcr_changed(r);
        }
        (3, 3, 4, 4, 1) => (*r).fpsr = v as u32 & FPSR_MASK,
        (3, 3, 13, 0, 2) => (*r).tpidr = v,
        _ => return false,
    }
    true
}
