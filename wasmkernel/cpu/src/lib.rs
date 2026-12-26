// SPDX-License-Identifier: MIT
//! AArch64 at EL0 for the wasm kernel of tabernetes: see ../include/a64_cpu.h
//! for the contract and ../AGENTS.md for the design.
#![no_std]
#![allow(clippy::missing_safety_doc, static_mut_refs)]

pub mod crypto;
pub mod fp;
pub mod interp;
pub mod jit;
pub mod layout;
pub mod mmu;
pub mod pages;
#[cfg(feature = "prof")]
pub mod prof;
pub mod simd;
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
}

#[no_mangle]
pub unsafe extern "C" fn a64_init() -> u32 {
    mmu::init();
    sys::init();
    crypto::init();
    pages::init();
    jit::init();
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

#[no_mangle]
pub unsafe extern "C" fn a64_run(regs: *mut Regs, budget: i32, flags: u32) -> u32 {
    #[cfg(feature = "smp")]
    {
        use core::sync::atomic::Ordering::SeqCst;
        let mut left = budget;
        smp::me().running.store(1, SeqCst);
        let ev = loop {
            smp::serve();
            let before = INFO.icount;
            let ev = interp::run(regs, left.min(smp::SLICE), flags & 1 != 0);
            left -= (INFO.icount - before) as i32;
            if ev != EV_BUDGET || left <= 0 {
                break ev;
            }
        };
        smp::me().running.store(0, SeqCst);
        return ev;
    }
    #[cfg(not(feature = "smp"))]
    interp::run(regs, budget, flags & 1 != 0)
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

/// A CPU other than 0: runs the job in its control block
#[cfg(feature = "smp")]
#[no_mangle]
pub unsafe extern "C" fn a64_job() {
    smp::job()
}

/// All CPUs that run user code pass a barrier (membarrier)
#[cfg(feature = "smp")]
#[no_mangle]
pub unsafe extern "C" fn a64_sync() {
    smp::broadcast(smp::SYNC, 0, 0, 0)
}

/// Settings of the JIT, not part of the contract: 0 on/off, 1 the count of jumps in a
/// page that compiles it, 2 compile every page at its first entry (tests), 3 with 0:
/// modules return to `run_modules` instead of calling the next one (to measure). Drops all
/// decoded and compiled code.
#[no_mangle]
pub unsafe extern "C" fn a64_jit_config(key: u32, value: u32) {
    match key {
        0 => jit::ENABLED = value != 0,
        1 => jit::THRESHOLD = value,
        2 => {
            jit::FORCE = value != 0;
            jit::THRESHOLD = if value != 0 { 1 } else { jit::DEFAULT_THRESHOLD };
        }
        3 => jit::CHAIN &= value != 0,
        4 => jit::INLINE = value.min(31),
        5 => jit::DENSE = value != 0,
        20 => jit::COUNT = value != 0,
        _ => {}
    }
    pages::flush();
}

/// 0 modules compiled, 1 their bytes, 2 a fused multiply-add was found, 3 calls of
/// modules, 4 bails, 5 instructions that ran in modules / 1024
#[no_mangle]
pub unsafe extern "C" fn a64_jit_stat(key: u32) -> u32 {
    match key {
        0 => jit::MODULES,
        1 => jit::MODULE_BYTES,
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
        11 => jit::LEAF_COUNT,
        40..=59 => (jit::CNT[key as usize - 40] >> 10) as u32,
        60..=71 => jit::SIZE[key as usize - 60],
        #[cfg(feature = "prof")]
        80..=91 => (jit::CALLEE[key as usize - 80] >> 10) as u32,
        _ => (jit::STAT[2] >> 10) as u32,
    }
}
