// SPDX-License-Identifier: MIT
//! Where the CPU keeps its tables in the linear memory. The statics and the
//! stack of the Rust code are in [64 KiB, 1 MiB) (build.sh checks that), the
//! large tables have fixed addresses up to A64_CPU_END.

pub const STATICS_END: u32 = 0x0010_0000;
/// 16 TLBs of 4096 entries of 32 bytes
pub const TLB_BASE: u32 = 0x0010_0000;
pub const TLB_END: u32 = 0x0030_0000;
pub const CPU_END: u32 = 0x0100_0000;
