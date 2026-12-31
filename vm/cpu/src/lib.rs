// SPDX-License-Identifier: MIT
//! AArch64 at EL0 for the wasm kernel of tabernetes: see ../include/a64_cpu.h
//! for the contract and ../AGENTS.md for the design.
#![no_std]
#![allow(clippy::missing_safety_doc, static_mut_refs)]

#[cfg(not(feature = "smp"))]
pub mod ahead;
pub mod crypto;
pub mod fp;
pub mod hot;
pub mod interp;
pub mod jit;
pub mod layout;
pub mod mmu;
pub mod pages;
#[cfg(feature = "prof")]
pub mod prof;
pub mod simd;
#[cfg(feature = "smp")]
pub mod share;
#[cfg(feature = "smp")]
pub mod smp;
pub mod sys;

#[cfg(not(test))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

pub const A64_ABI: u32 = 1;

pub const EV_BUDGET: u32 = 0;
pub const EV_PENDING: u32 = 1;
pub const EV_SYSCALL: u32 = 2;
pub const EV_FAULT: u32 = 3;
pub const EV_UNDEF: u32 = 4;
pub const EV_BRK: u32 = 5;
pub const EV_ALIGN: u32 = 6;
pub const EV_STEP: u32 = 7;

pub const ACC_READ: u32 = 0;
pub const ACC_WRITE: u32 = 1;
pub const ACC_EXEC: u32 = 2;

/// struct a64_regs of the contract
#[repr(C, align(16))]
pub struct Regs {
    pub x: [u64; 32], // x[31] is sp
    pub pc: u64,
    pub pstate: u64,
    pub tpidr: u64,
    pub fpcr: u32,
    pub fpsr: u32,
    pub v: [[u64; 2]; 32],
}

/// struct a64_info of the contract
#[repr(C)]
pub struct Info {
    pub pending: u32,
    pub access: u32,
    pub addr: u64,
    pub insn: u32,
    pub hwcap2: u32,
    pub hwcap: u64,
    pub icount: u64,
}

pub static mut INFO: Info = Info { pending: 0, access: 0, addr: 0, insn: 0, hwcap2: 0, hwcap: 0, icount: 0 };

#[link(wasm_import_module = "cpu")]
extern "C" {
    pub fn now() -> f64;
    pub fn jit(code: u32, len: u32, slot: u32) -> u32;
    #[cfg(not(feature = "smp"))]
    pub fn ahead(at: u32, len: u32);
    #[cfg(not(feature = "smp"))]
    pub fn ready(at: u32) -> u32;
    #[cfg(not(feature = "smp"))]
    pub fn turn();
    #[cfg(not(feature = "smp"))]
    pub fn known(hash: u32) -> u32;
    #[cfg(feature = "smp")]
    pub fn nap(at: *const u32, value: u32);
}

/// The host gives TABLES_SIZE bytes of zeroes behind the memory of the kernel, before the
/// kernel starts.
#[no_mangle]
pub unsafe extern "C" fn a64_tables(at: u32) {
    pages::tables(at);
}

/// The host gives all CPUs of a machine the same SHARED_SIZE bytes of zeroes, too.
#[cfg(feature = "smp")]
#[no_mangle]
pub unsafe extern "C" fn a64_shared(at: u32) {
    share::ring(at);
}

#[no_mangle]
pub unsafe extern "C" fn a64_init() -> u32 {
    // a host that does not call a64_tables
    assert!(*pages::OPS != 0);
    mmu::init();
    sys::init();
    crypto::init();
    pages::init();
    jit::init();
    // a setting before this call saw no price, and made every instruction a sample
    interp::set_tick();
    #[cfg(feature = "smp")]
    smp::init();
    INFO.hwcap = sys::HWCAP;
    INFO.hwcap2 = sys::HWCAP2;
    A64_ABI
}

#[no_mangle]
pub unsafe extern "C" fn a64_info() -> *mut Info {
    &raw mut INFO
}

/// Copies the registers. No `memory.copy`: for this size it is a call out of the module.
unsafe fn copy_regs(from: *const Regs, to: *mut Regs) {
    use core::arch::wasm32::{v128, v128_load, v128_store};
    let (from, to) = (from as *const v128, to as *mut v128);
    macro_rules! copy {
        ($($i:literal)*) => { $(v128_store(to.add($i), v128_load(from.add($i)));)* };
    }
    copy!(0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32
        33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49);
}

#[no_mangle]
pub unsafe extern "C" fn a64_run(regs: *mut Regs, budget: i32, flags: u32) -> u32 {
    // the address may be 0, which the compiler must not know
    let r = core::hint::black_box(layout::REGS) as *mut Regs;
    copy_regs(regs, r);
    #[cfg(not(feature = "smp"))]
    let ev = interp::run(r, budget, flags & 1 != 0);
    #[cfg(feature = "smp")]
    let ev = smp::run(r, budget, flags & 1 != 0);
    copy_regs(r, regs);
    ev
}

#[no_mangle]
pub unsafe extern "C" fn a64_set_space(pgd: u32, asid: u32) {
    mmu::set_space(pgd, asid)
}

#[no_mangle]
pub unsafe extern "C" fn a64_flush_all() {
    mmu::flush_all();
    #[cfg(feature = "smp")]
    smp::broadcast(smp::FLUSH_ALL, 0, 0, 0);
}

#[no_mangle]
pub unsafe extern "C" fn a64_flush_asid(asid: u32) {
    mmu::flush_asid(asid);
    #[cfg(feature = "smp")]
    smp::broadcast(smp::FLUSH_ASID, asid, 0, 0);
}

#[no_mangle]
pub unsafe extern "C" fn a64_flush_range(asid: u32, start: u64, end: u64) {
    mmu::flush_range(asid, start, end);
    #[cfg(feature = "smp")]
    smp::broadcast(smp::FLUSH_RANGE, asid, start, end);
}

#[no_mangle]
pub unsafe extern "C" fn a64_code_changed(start: u32, end: u32) {
    interp::code_changed(start, end)
}

/// Settings of the JIT, not part of the contract: 0 on/off, 1 how many instructions of a page
/// the interpreter runs until it is compiled (0: the default of this host), whatever its module has
/// in it, 10 (after 1) how many more for each instruction in it, 2 compile every page at its first entry (tests), 3
/// with 0: modules return to `turns` instead of calling the next one (to measure), 6 with 0: the
/// interpreter runs every instruction in its handler, 7 with 0: it does not join instructions
/// (tests), 8 with 0: no code for the crypto instructions, 9 with 0: none for the ones of
/// jit_simd.rs (both to compare), 13 with 0: a jump to another page returns to `turns`, a call does not
/// (as in Safari 27.0 to 27.2), 14 with 1: address checks as on an Arm host (tests). a64_init() sets 3 and 13 again, so `JIT_CONFIG` of a pod cannot change them.
/// 15 after how many cells an address space looks for others with the same code (tests, `mmu::look_for_group`).
/// 17 and 18 when pages are joined (`ahead::JOIN_AFTER`), 17 with 0: never.
/// Drops all decoded and compiled code. Another thread that compiles
/// (`ahead.rs`) does not know the ones from 3 on.
#[no_mangle]
pub unsafe extern "C" fn a64_jit_config(key: u32, value: u32) {
    match key {
        0 => jit::ENABLED = value != 0,
        1 | 2 => {
            jit::PRICE = if value != 0 { [value, 0] } else { jit::host_price() };
            jit::FORCE = key == 2 && value != 0;
        }
        3 => {
            jit::CHAIN &= value != 0;
            jit::TAIL &= jit::CHAIN;
        }
        4 => jit::INLINE = value.min(jit::LEAF),
        5 => jit::DENSE = value != 0,
        6 => hot::NO_HOT = value == 0,
        7 => hot::NO_SEQ = value == 0,
        8 => jit::CRYPTO = value != 0,
        9 => jit::VECTORS = value != 0,
        10 => jit::PRICE[1] = value,
        11 => jit::KEEP = value != 0,
        12 => jit::WINDOWS = value != 0,
        13 => jit::TAIL &= value != 0,
        14 => jit::ARM = value != 0,
        15 => mmu::wait(value as i32),
        #[cfg(not(feature = "smp"))]
        17 | 18 => {
            ahead::JOIN_AFTER[key as usize - 17] = value;
            ahead::NEXT_JOIN = 0;
        }
        20 => jit::COUNT = value != 0,
        _ => {}
    }
    interp::set_tick();
    pages::flush();
}

/// 0 modules compiled, 1 their bytes, 2 a fused multiply-add was found, 3 calls of
/// modules, 4 bails, 5 instructions that ran in modules / 1024, 12 to 15 answers of the other thread
/// (`STAT` in ahead.rs), 16 instructions between two samples, 18 how often an address space began to share its cells,
/// 30 joins of pages, 31 the pages of the last one
#[no_mangle]
pub unsafe extern "C" fn a64_jit_stat(key: u32) -> u32 {
    match key {
        0 => jit::MODULES[0],
        1 => jit::MODULES[1],
        2 => jit::FUSED,
        1000..=1063 => jit::UNSUP[key as usize - 1000],
        3 => jit::STAT[0] as u32,
        4 => jit::STAT[1] as u32,
        6 => pages::EPOCH,
        7 => pages::EVICTIONS,
        8 => pages::CHANGES[0],
        9 => pages::CHANGES[1],
        20..=29 => jit::DBG[key as usize - 20],
        10 => jit::INLINED,
        17 => jit::WRONG,
        18 => mmu::JOINED,
        #[cfg(not(feature = "smp"))]
        30 | 31 => ahead::JOINS[key as usize - 30],
        #[cfg(not(feature = "smp"))]
        12..=15 => ahead::STAT[key as usize - 12],
        16 => interp::TICK as u32,
        40..=59 => (jit::CNT[key as usize - 40] >> 10) as u32,
        60..=71 => jit::SIZE[key as usize - 60],
        #[cfg(feature = "prof")]
        80..=91 => (jit::CALLEE[key as usize - 80] >> 10) as u32,
        _ => (jit::STAT[2] >> 10) as u32,
    }
}
