// SPDX-License-Identifier: MIT
//! Where the CPU keeps its tables in the linear memory. The statics and the
//! stack of the Rust code are in [64 KiB, 1 MiB) (build.sh checks that), the
//! large tables have fixed addresses up to A64_CPU_END.

pub const STATICS_END: u32 = 0x0010_0000;
/// 4 TLBs of 16384 entries of 32 bytes
pub const TLB_BASE: u32 = 0x0010_0000;
pub const TLB_END: u32 = 0x0030_0000;
pub const CPU_END: u32 = 0x0100_0000;
/// decoded instructions: 4096 pages of 1024 x 16 bits
pub const PAGE_OPS: u32 = 0x0030_0000;
/// jump targets: 4096 pages of 1024 bits
pub const PAGE_ENTRIES: u32 = 0x00b0_0000;
pub const PAGE_META: u32 = 0x00b8_0000;
pub const PAGE_HT: u32 = 0x00b9_0000;
/// 16 TLBs for code of 1024 entries of 32 bytes
pub const XTLB_BASE: u32 = 0x00ba_0000;
/// 1024 x 256 cells of the JIT: the slot + 1 where an exit of a module went the last time
pub const CELLS: u32 = 0x00c2_0000;
/// the region of each page slot: 4096 x 8 bytes
pub const REG_TAB: u32 = 0x00d2_0000;
/// what the JIT found in the pages of the module that it makes: 32 x 12 KiB
pub const REG_ANA: u32 = 0x00d2_8000;
/// sampled exits of modules: 8192 x (from page, to page, count)
pub const REG_EDGES: u32 = 0x00d9_0000;
/// where the JIT writes a module
pub const JIT_BUF: u32 = 0x00da_0000;
pub const JIT_BUF_END: u32 = 0x0100_0000;
