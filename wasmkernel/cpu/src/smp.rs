// SPDX-License-Identifier: MIT
//! Several CPUs in one shared memory (feature `smp`): each is an instance of this module in a
//! worker of its own, linked for its own 16 MiB (build-smp.sh). CPU 0 runs beside the kernel,
//! the others run one job at a time for it.
//!
//! What a CPU caches (translations, decoded and compiled code) must go in all of them before
//! the kernel or a program goes on: `broadcast` puts a request into the queue of each CPU that
//! can have it and waits until the CPU has done it or runs no user code. A CPU looks at its queue
//! before user code and every SLICE instructions.

use crate::layout::*;
use core::sync::atomic::{fence, AtomicU16, AtomicU32, AtomicU64, AtomicU8, Ordering::SeqCst};

pub const MAX_CPUS: u32 = 4;
pub const ME: u32 = BASE / CPU_SIZE;
/// instructions between two looks at the queue
pub const SLICE: i32 = 16384;
const MAGIC: u32 = 0x61363463;
const QLEN: u32 = 64;

#[repr(C)]
pub struct Req {
    kind: u32,
    a: u32,
    b: u64,
    c: u64,
}

/// at SMP_AREA of each CPU, known to the kernel and the host (include/a64_smp.h)
#[repr(C)]
pub struct Ctl {
    pub magic: AtomicU32,   // 0: 'a64c' once the CPU is there
    pub state: AtomicU32,   // 4: 0 idle, 1 a job, 2 done
    pub regs: u32,          // 8
    pub pgd: u32,           // 12
    pub asid: u32,          // 16
    pub budget: u32,        // 20: instructions of the job
    pub kick: AtomicU32,    // 24: the kernel wants the task back
    pub event: u32,         // 28
    pub info: u32,          // 32: a64_info()
    pub running: AtomicU32, // 36: it runs user code (its caches are in use)
    pub lock: AtomicU32,    // 40
    pub head: AtomicU32,    // 44
    pub tail: AtomicU32,    // 48
    pub full: AtomicU32,    // 52: the queue ran over: drop everything
    pub waits: AtomicU32,   // 56: how often this CPU waited for another one
    pub spins: AtomicU32,   // 60
    pub q: [Req; QLEN as usize],
}

/// one bit per asid that has a TLB here
const ASIDS: u32 = 0x1000;
/// one bit per physical page (1 GiB) that has a slot here
const PAGES: u32 = 0x4000;

#[inline(always)]
fn area(cpu: u32) -> u32 {
    cpu * CPU_SIZE + (SMP_AREA - BASE)
}
#[inline(always)]
unsafe fn ctl(cpu: u32) -> &'static Ctl {
    &*(area(cpu) as *const Ctl)
}
#[inline(always)]
pub unsafe fn me() -> &'static mut Ctl {
    &mut *(SMP_AREA as *mut Ctl)
}
unsafe fn word(cpu: u32, map: u32, n: u32) -> &'static AtomicU32 {
    AtomicU32::from_ptr((area(cpu) + map + (n >> 5) * 4) as *mut u32)
}
unsafe fn has(cpu: u32, map: u32, n: u32) -> bool {
    word(cpu, map, n).load(SeqCst) >> (n & 31) & 1 != 0
}

pub unsafe fn init() {
    core::ptr::write_bytes(SMP_AREA as *mut u8, 0, 0xc000);
    me().info = &raw mut crate::INFO as u32;
    me().magic.store(MAGIC, SeqCst);
}
pub unsafe fn asid_loaded(asid: u32) {
    word(ME, ASIDS, asid & 0xffff).fetch_or(1 << (asid & 31), SeqCst);
}
pub unsafe fn asid_gone(asid: u32) {
    if asid <= 0xffff {
        word(ME, ASIDS, asid).fetch_and(!(1 << (asid & 31)), SeqCst);
    }
}
pub unsafe fn page_in(page: u32) {
    let n = page >> 12 & 0x3ffff;
    word(ME, PAGES, n).fetch_or(1 << (n & 31), SeqCst);
}
pub unsafe fn page_out(page: u32) {
    let n = page >> 12 & 0x3ffff;
    word(ME, PAGES, n).fetch_and(!(1 << (n & 31)), SeqCst);
}
pub unsafe fn no_pages() {
    core::ptr::write_bytes((SMP_AREA + PAGES) as *mut u8, 0, 0x8000);
}

pub const FLUSH_ALL: u32 = 1;
pub const FLUSH_ASID: u32 = 2;
pub const FLUSH_RANGE: u32 = 3;
pub const CODE: u32 = 4;
pub const SYNC: u32 = 5;

unsafe fn lock(c: &Ctl) {
    while c.lock.swap(1, SeqCst) != 0 {}
}

/// Does what the others asked for.
pub unsafe fn serve() {
    let c = me();
    if c.head.load(SeqCst) == c.tail.load(SeqCst) {
        return;
    }
    lock(c);
    let head = c.head.load(SeqCst);
    let mut t = c.tail.load(SeqCst);
    if c.full.swap(0, SeqCst) != 0 {
        crate::mmu::flush_all();
        crate::pages::flush();
    } else {
        while t != head {
            let r = &c.q[(t % QLEN) as usize];
            match r.kind {
                FLUSH_ALL => crate::mmu::flush_all(),
                FLUSH_ASID => crate::mmu::flush_asid(r.a),
                FLUSH_RANGE => crate::mmu::flush_range(r.a, r.b, r.c),
                CODE => crate::pages::changed(r.b as u32, r.c as u32),
                _ => {}
            }
            t = t.wrapping_add(1);
        }
    }
    c.tail.store(head, SeqCst);
    c.lock.store(0, SeqCst);
}

/// true if the CPU decoded an instruction in the range (it may be changing its tables now:
/// what it decodes from here on is new)
unsafe fn decoded(cpu: u32, start: u32, end: u32) -> bool {
    let mut page = start & !0xfff;
    while page < end {
        if has(cpu, PAGES, page >> 12 & 0x3ffff) && crate::pages::ran_on(cpu * CPU_SIZE, page, start, end) {
            return true;
        }
        page += 4096;
    }
    false
}

pub unsafe fn broadcast(kind: u32, a: u32, b: u64, d: u64) {
    fence(SeqCst);
    let mut wait = [0u32; MAX_CPUS as usize];
    let mut any = false;
    for cpu in 0..MAX_CPUS {
        let c = ctl(cpu);
        if cpu == ME || c.magic.load(SeqCst) != MAGIC {
            continue;
        }
        let needed = match kind {
            FLUSH_ASID | FLUSH_RANGE => has(cpu, ASIDS, a),
            CODE => decoded(cpu, b as u32, d as u32),
            SYNC => c.running.load(SeqCst) != 0,
            _ => true,
        };
        if !needed {
            continue;
        }
        lock(c);
        let head = c.head.load(SeqCst);
        if head.wrapping_sub(c.tail.load(SeqCst)) >= QLEN {
            c.full.store(1, SeqCst);
        } else {
            let q = (area(cpu) + core::mem::offset_of!(Ctl, q) as u32) as *mut Req;
            *q.add((head % QLEN) as usize) = Req { kind, a, b, c: d };
        }
        // with `full` the queue does not grow: what waits is done with the rest
        let head = if c.full.load(SeqCst) != 0 { head } else { head.wrapping_add(1) };
        c.head.store(head, SeqCst);
        c.lock.store(0, SeqCst);
        wait[cpu as usize] = head;
        if c.running.load(SeqCst) != 0 {
            any = true;
        } else {
            wait[cpu as usize] = 0;
        }
    }
    if !any {
        return;
    }
    me().waits.fetch_add(1, SeqCst);
    for cpu in 0..MAX_CPUS {
        let (c, head) = (ctl(cpu), wait[cpu as usize]);
        if head == 0 {
            continue;
        }
        while c.running.load(SeqCst) != 0 && head.wrapping_sub(c.tail.load(SeqCst)) as i32 > 0 {
            // the other one may wait for this CPU
            serve();
            me().spins.fetch_add(1, SeqCst);
        }
    }
}

/// `interp::run` in slices, with a look at the queue before each.
pub unsafe fn run(r: *mut crate::Regs, budget: i32, step: bool) -> u32 {
    let mut left = budget;
    me().running.store(1, SeqCst);
    let ev = loop {
        serve();
        let before = crate::INFO.icount;
        let ev = crate::interp::run(r, left.min(SLICE), step);
        left -= (crate::INFO.icount - before) as i32;
        if ev != crate::EV_BUDGET || left <= 0 {
            break ev;
        }
    };
    me().running.store(0, SeqCst);
    ev
}

/// Runs the job of the kernel to its end.
pub unsafe fn job() {
    let c = me();
    crate::mmu::set_space(c.pgd, c.asid);
    let mut left = c.budget as i32;
    let mut ev = crate::EV_BUDGET;
    while left > 0 && c.kick.load(SeqCst) == 0 {
        let before = crate::INFO.icount;
        ev = crate::a64_run(c.regs as *mut crate::Regs, SLICE * 4, 0);
        if ev != crate::EV_BUDGET {
            break;
        }
        left -= (crate::INFO.icount - before) as i32;
    }
    c.event = ev;
    c.state.store(2, SeqCst);
}

#[inline(always)]
pub unsafe fn load(h: u32, size: u32) -> u64 {
    if h & ((1 << size) - 1) != 0 {
        let v = match size {
            1 => (h as *const u16).read_unaligned() as u64,
            2 => (h as *const u32).read_unaligned() as u64,
            _ => (h as *const u64).read_unaligned(),
        };
        fence(SeqCst);
        return v;
    }
    match size {
        0 => AtomicU8::from_ptr(h as *mut u8).load(SeqCst) as u64,
        1 => AtomicU16::from_ptr(h as *mut u16).load(SeqCst) as u64,
        2 => AtomicU32::from_ptr(h as *mut u32).load(SeqCst) as u64,
        _ => AtomicU64::from_ptr(h as *mut u64).load(SeqCst),
    }
}
#[inline(always)]
pub unsafe fn store(h: u32, size: u32, v: u64) {
    if h & ((1 << size) - 1) != 0 {
        fence(SeqCst);
        match size {
            1 => (h as *mut u16).write_unaligned(v as u16),
            2 => (h as *mut u32).write_unaligned(v as u32),
            _ => (h as *mut u64).write_unaligned(v),
        }
        fence(SeqCst);
        return;
    }
    match size {
        0 => AtomicU8::from_ptr(h as *mut u8).store(v as u8, SeqCst),
        1 => AtomicU16::from_ptr(h as *mut u16).store(v as u16, SeqCst),
        2 => AtomicU32::from_ptr(h as *mut u32).store(v as u32, SeqCst),
        _ => AtomicU64::from_ptr(h as *mut u64).store(v, SeqCst),
    }
}
/// The old value; `new` was stored if it is `want`.
#[inline(always)]
pub unsafe fn cas(h: u32, size: u32, want: u64, new: u64) -> u64 {
    macro_rules! c {
        ($t:ty, $u:ty) => {
            match <$t>::from_ptr(h as *mut $u).compare_exchange(want as $u, new as $u, SeqCst, SeqCst) {
                Ok(v) | Err(v) => v as u64,
            }
        };
    }
    match size {
        0 => c!(AtomicU8, u8),
        1 => c!(AtomicU16, u16),
        2 => c!(AtomicU32, u32),
        _ => c!(AtomicU64, u64),
    }
}

/// Wasm has no atomic access of 16 bytes: the pairs exclude each other only.
pub unsafe fn pair_lock() {
    let l = AtomicU32::from_ptr((area(0) + 0xff0) as *mut u32);
    while l.swap(1, SeqCst) != 0 {}
}
pub unsafe fn pair_unlock() {
    AtomicU32::from_ptr((area(0) + 0xff0) as *mut u32).store(0, SeqCst);
}
