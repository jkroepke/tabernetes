// SPDX-License-Identifier: MIT
//! Where the CPU keeps its tables in the linear memory. The statics and the
//! stack of the Rust code are in [64 KiB, 1 MiB) (build.sh checks that), the
//! large tables have fixed addresses up to A64_CPU_END.

/// 16 MiB per CPU; the first is the only one without the feature `smp`
pub const CPU_SIZE: u32 = 0x0100_0000;
#[cfg(not(feature = "smp"))]
pub const BASE: u32 = 0;
/// anycpu.mjs makes a variable of it, so never compare it or an address with a constant
#[cfg(feature = "smp")]
pub const BASE: u32 = CPU_SIZE * ((env!("A64_CPU").as_bytes()[0] - b'0') as u32);
/// the last 192 KiB: what a CPU shows the others (smp.rs)
#[cfg(feature = "smp")]
pub const SMP_AREA: u32 = BASE + 0x00fd_0000;
/// 4.5 MiB: in the memory of CPU 0 they have what all of them share of their compiled code
/// (share.rs), in that of the others more TLBs
#[cfg(feature = "smp")]
pub const SHARE: u32 = 0x0070_0000;
#[cfg(feature = "smp")]
pub const SHARE_END: u32 = 0x00b8_0000;
/// the bytes of the modules that they share: the host has them behind the tables of the CPUs
#[cfg(feature = "smp")]
pub const SHARED_SIZE: u32 = 0x0200_0000;

/// The registers of the running program (`Regs`), below the first static: `a64_run` copies
/// them here and back, so that they have a fixed address.
pub const REGS: u32 = BASE;
/// What compiled code reads and writes all the time comes behind them (`jit::Flags`, the
/// number and the TLB of `mmu`).
pub const FLAGS_AT: u32 = BASE + 0x400;
pub const XGEN_AT: u32 = BASE + 0x420;
pub const TLB_AT: u32 = BASE + 0x428;
/// And what the interpreter needs: XZR as a register in memory, always 0, the address of the
/// page that runs, and where the TLB for code is.
pub const ZERO_AT: u32 = BASE + 0x430;
pub const PAGE_AT: u32 = BASE + 0x438;
pub const XTLB_AT: u32 = BASE + 0x440;
/// where the host has the memory for the decoded instructions
pub const OPS_AT: u32 = BASE + 0x444;
/// the number for the cells of calls (`mmu::LEAF_XGEN`)
pub const LEAF_XGEN_AT: u32 = BASE + 0x448;
/// a vector register that is always 0
pub const VZERO_AT: u32 = BASE + 0x450;
/// what modules flush to zero, four vectors (`jit::flush_to_zero`)
pub const FZ_AT: u32 = BASE + 0x460;
/// from which half on modules leave an instruction to the interpreter, in eight lanes
pub const HALF_AT: u32 = BASE + 0x4a0;
/// the instructions that `jit::inline_helper` compares, 32 bytes
pub const LEAF_AT: u32 = BASE + 0x4c0;
/// the tables of `crypto`, 48 of 16 bytes
pub const TABLES_AT: u32 = BASE + 0x500;
/// the vector registers in `Regs`
pub const V_AT: u32 = REGS + 288;
pub const STATICS_END: u32 = 0x0010_0000;
/// 4 TLBs of 16384 entries of 32 bytes
pub const TLB_BASE: u32 = BASE + 0x0010_0000;
pub const TLB_END: u32 = BASE + 0x0030_0000;
/// and 9 more. With several CPUs, CPU 0 has SHARE there, and takes the ones of the last CPU (mmu::init)
#[cfg(not(feature = "smp"))]
pub const TLB2_BASE: u32 = 0x0070_0000;
#[cfg(not(feature = "smp"))]
pub const TLB2_END: u32 = 0x00b8_0000;
#[cfg(feature = "smp")]
pub const TLB2_BASE: u32 = BASE + SHARE;
#[cfg(feature = "smp")]
pub const TLB2_END: u32 = BASE + SHARE_END;
pub const CPU_END: u32 = BASE + 0x0100_0000;
/// jump targets: 4096 pages of 1024 bytes
pub const PAGE_ENTRIES: u32 = BASE + 0x0030_0000;
/// Decoded instructions, 4080 pages of 1025 x 8 bytes: they are not in the 16 MiB of the CPU,
/// the host has them behind the memory of the kernel (`a64_tables`).
pub const TABLES_SIZE: u32 = 0x0200_0000;
pub const PAGE_META: u32 = BASE + 0x00b8_0000;
pub const PAGE_HT: u32 = BASE + 0x00b9_0000;
/// 16 TLBs for code of 1024 entries of 32 bytes
pub const XTLB_BASE: u32 = BASE + 0x00ba_0000;
/// 992 x 128 cells of 16 bytes of the JIT: where an exit of a module went the last time
pub const CELLS: u32 = BASE + 0x00c2_0000;
/// 4096 copies of cells, by the address of the target: for an exit that went somewhere else the last time (the jump
/// of an interpreter to its next handler, a function with many callers that returns with a jump)
pub const TARGETS: u32 = BASE + 0x00e1_0000;
/// 1024 maps of 1024 bytes of the JIT: the block of a module that an instruction starts
pub const BLOCK_MAPS: u32 = BASE + 0x00e2_0000;
/// where the JIT writes a module
pub const JIT_BUF: u32 = BASE + 0x00f2_0000;
#[cfg(not(feature = "smp"))]
pub const JIT_BUF_END: u32 = BASE + 0x0100_0000;
#[cfg(feature = "smp")]
pub const JIT_BUF_END: u32 = SMP_AREA;
