// SPDX-License-Identifier: MIT
//! Several CPUs in one shared memory (feature `smp`): each is an instance of this module in a
//! worker of its own, beside an instance of the kernel, with its statics and tables in 16 MiB of its own
//! (anycpu.mjs).
//!
//! What a CPU caches (translations, decoded and compiled code) must go in all of them before
//! the kernel or a program goes on: `broadcast` puts a request into the queue of each CPU that
//! can have it and waits until the CPU has done it or runs no user code. A CPU looks at its queue
//! before user code and every SLICE instructions.

use crate::layout::*;
use crate::share::{NPAIRS, PAIRS};
use core::sync::atomic::{fence, AtomicU16, AtomicU32, AtomicU64, AtomicU8, Ordering::SeqCst};

pub const MAX_CPUS: u32 = 8;
/// The number of this CPU. No constant for the compiler: it is another one than in the build
/// (anycpu.mjs).
#[inline(always)]
pub fn number() -> u32 {
    core::hint::black_box(BASE) / CPU_SIZE
}
/// instructions between two looks at the queue
pub const SLICE: i32 = 16384;
/// looks at what another CPU changes before the first nap: longer than its SLICE takes
const SPINS: u32 = 10000;
const MAGIC: u32 = 0x61363463;
const QLEN: u32 = 64;

#[repr(C)]
pub struct Req {
    kind: u32,
    a: u32,
    b: u64,
    c: u64,
}
/// What the others ask of a CPU. There are two of them, because a CPU that runs no user code does
/// not look at them, and more requests than fit cost it all that they are about: its
/// translations, which many of them are about, or its compiled code.
#[repr(C)]
pub struct Queue {
    lock: AtomicU32,
    head: AtomicU32,
    tail: AtomicU32,
    /// it ran over
    full: AtomicU32,
    q: [Req; QLEN as usize],
}

/// at SMP_AREA of each CPU, the first line known to the host (cpuStats in host/kernel.mjs)
#[repr(C)]
pub struct Ctl {
    pub magic: AtomicU32,   // 0: 'a64c' once the CPU is there
    pub info: u32,          // 4: a64_info()
    pub modules: u32,       // 8: where the number of modules is, and behind it their bytes
    pub ran: u32,           // 12: where the instructions that ran in modules are (u64)
    pub waits: AtomicU32,   // 16: how often this CPU waited for another one
    pub spins: AtomicU32,   // 20
    pub taken: u32,         // 24: modules that another CPU made
    pub running: AtomicU32, // 28: it runs user code (its caches are in use)
    pub map: u32,           // 32: the map of blocks (+ 1) of the module that it makes now (share.rs)
    pub queues: [Queue; 2],
}
const _: () = assert!(core::mem::size_of::<Ctl>() <= 0xff0);

/// one bit per asid that has a TLB here
const ASIDS: u32 = 0x1000;
/// one bit per physical page that has a slot here
const PAGES: u32 = 0x1_0000;
const PAGES_SIZE: u32 = 0x2_0000;

#[inline(always)]
pub fn area(cpu: u32) -> u32 {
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
unsafe fn word(area: u32, map: u32, n: u32) -> &'static AtomicU32 {
    AtomicU32::from_ptr((area + map + (n >> 5) * 4) as *mut u32)
}
unsafe fn has(cpu: u32, map: u32, n: u32) -> bool {
    word(area(cpu), map, n).load(SeqCst) >> (n & 31) & 1 != 0
}

pub unsafe fn init() {
    core::ptr::write_bytes(SMP_AREA as *mut u8, 0, (CPU_END - SMP_AREA) as usize);
    me().info = &raw mut crate::INFO as u32;
    me().modules = &raw const crate::jit::MODULES as u32;
    me().ran = &raw const crate::jit::STAT[2] as u32;
    me().magic.store(MAGIC, SeqCst);
}
pub unsafe fn asid_loaded(asid: u32) {
    word(SMP_AREA, ASIDS, asid & 0xffff).fetch_or(1 << (asid & 31), SeqCst);
}
pub unsafe fn asid_gone(asid: u32) {
    if asid <= 0xffff {
        word(SMP_AREA, ASIDS, asid).fetch_and(!(1 << (asid & 31)), SeqCst);
    }
}
pub unsafe fn page_in(page: u32) {
    let n = page >> 12;
    word(SMP_AREA, PAGES, n).fetch_or(1 << (n & 31), SeqCst);
}
pub unsafe fn page_out(page: u32) {
    let n = page >> 12;
    word(SMP_AREA, PAGES, n).fetch_and(!(1 << (n & 31)), SeqCst);
}
pub unsafe fn no_pages() {
    core::ptr::write_bytes((SMP_AREA + PAGES) as *mut u8, 0, PAGES_SIZE as usize);
}

pub const FLUSH_ALL: u32 = 1;
pub const FLUSH_ASID: u32 = 2;
pub const FLUSH_RANGE: u32 = 3;
pub const CODE: u32 = 4;
/// nothing to do: the atomic accesses that the CPU had begun are over
const NOTHING: u32 = 5;

pub unsafe fn acquire(lock: &AtomicU32) {
    let mut turns = 0;
    while lock.swap(1, SeqCst) != 0 {
        while lock.load(SeqCst) != 0 {
            turns += 1;
            if turns > SPINS {
                crate::nap(lock.as_ptr(), 1);
            }
        }
    }
}
/// what the CPU shows, once it is there
pub unsafe fn there(cpu: u32) -> Option<&'static Ctl> {
    Some(ctl(cpu)).filter(|c| c.magic.load(SeqCst) == MAGIC)
}

/// Does what the others asked for.
pub unsafe fn serve() {
    for q in &me().queues {
        if q.head.load(SeqCst) != q.tail.load(SeqCst) {
            answer(q);
        }
    }
}
unsafe fn answer(c: &Queue) {
    acquire(&c.lock);
    let head = c.head.load(SeqCst);
    let mut t = c.tail.load(SeqCst);
    if c.full.swap(0, SeqCst) != 0 {
        if c.q[0].kind == CODE {
            crate::pages::flush();
        } else {
            crate::mmu::flush_all();
        }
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
        if has(cpu, PAGES, page >> 12) && crate::pages::ran_on(cpu * CPU_SIZE, page, start, end) {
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
    let this = number();
    for cpu in 0..MAX_CPUS {
        let c = ctl(cpu);
        if cpu == this || c.magic.load(SeqCst) != MAGIC {
            continue;
        }
        let needed = match kind {
            FLUSH_ASID | FLUSH_RANGE => has(cpu, ASIDS, a),
            CODE => decoded(cpu, b as u32, d as u32),
            _ => true,
        };
        if !needed {
            continue;
        }
        let n = (kind == CODE) as usize;
        let q = &c.queues[n];
        acquire(&q.lock);
        let mut head = q.head.load(SeqCst);
        if head.wrapping_sub(q.tail.load(SeqCst)) >= QLEN {
            // the queue does not grow: what waits is done with the rest
            q.full.store(1, SeqCst);
        } else {
            let at = (area(cpu) + core::mem::offset_of!(Ctl, queues) as u32) as *mut Queue;
            (*at.add(n)).q[(head % QLEN) as usize] = Req { kind, a, b, c: d };
            head = head.wrapping_add(1);
            q.head.store(head, SeqCst);
        }
        q.lock.store(0, SeqCst);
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
        let q = &c.queues[(kind == CODE) as usize];
        let mut turns = 0;
        while c.running.load(SeqCst) != 0 {
            let tail = q.tail.load(SeqCst);
            if head.wrapping_sub(tail) as i32 <= 0 {
                break;
            }
            // the other one may wait for this CPU
            serve();
            turns += 1;
            if turns > SPINS {
                // or its thread for the core of this one
                crate::nap(q.tail.as_ptr(), tail);
            }
        }
        me().spins.fetch_add(turns, SeqCst);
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

// Two words of 32 bits (size 2) are one of 64 bits. Wasm has no atomic access of 16 bytes: such
// pairs exclude each other by a lock. An atomic instruction that changes one half must not come
// between the two writes of a pair either, so it takes the lock too, but only in a page where
// pairs change: the first one that does (`pairs_in`) tells the other CPUs. Compiled code looks at
// that byte, and leaves the instruction to the interpreter.
pub struct Pair;
impl Pair {
    fn lock() -> Pair {
        // SAFETY: the memory of CPU 0 is always there
        unsafe { acquire(AtomicU32::from_ptr((area(0) + 0xff0) as *mut u32)) };
        Pair
    }
}
impl Drop for Pair {
    fn drop(&mut self) {
        // SAFETY: as above
        unsafe { AtomicU32::from_ptr((area(0) + 0xff0) as *mut u32).store(0, SeqCst) };
    }
}
unsafe fn pairs_of(h: u32) -> &'static AtomicU8 {
    AtomicU8::from_ptr((PAIRS + (h >> 12) % NPAIRS) as *mut u8)
}
/// To hold while an atomic instruction changes the memory at h.
#[inline(always)]
pub unsafe fn half(h: u32) -> Option<Pair> {
    if pairs_of(h).load(SeqCst) != 0 {
        Some(Pair::lock())
    } else {
        None
    }
}
/// Do all CPUs know that pairs change in the page of h? If not, they do afterwards, and the
/// translations of this CPU may have changed.
#[inline(always)]
pub unsafe fn pairs_in(h: u32) -> bool {
    pairs_of(h).load(SeqCst) == 2 || first_pair(h)
}
#[cold]
#[inline(never)]
unsafe fn first_pair(h: u32) -> bool {
    pairs_of(h).store(1, SeqCst);
    broadcast(NOTHING, 0, 0, 0);
    pairs_of(h).store(2, SeqCst);
    false
}
fn halves(v: u64) -> (u64, u64) {
    (v & 0xffff_ffff, v >> 32)
}
/// both halves as they were at one time
unsafe fn both(h: u32) -> (u64, u64) {
    let mut a = load(h, 3);
    loop {
        let b = load(h + 8, 3);
        let again = load(h, 3);
        if again == a {
            return (a, b);
        }
        a = again;
    }
}
pub unsafe fn pair_load(h: u32, size: u32) -> (u64, u64) {
    if size == 2 {
        return halves(load(h, 3));
    }
    let _held = Pair::lock();
    both(h)
}
/// The old values; `new` was stored if they are `want`. For two words of 64 bits `pairs_in` said yes.
pub unsafe fn pair_cas(h: u32, size: u32, want: (u64, u64), new: (u64, u64)) -> (u64, u64) {
    if size == 2 {
        let word = |p: (u64, u64)| p.0 & 0xffff_ffff | p.1 << 32;
        let _held = half(h);
        return halves(cas(h, 3, word(want), word(new)));
    }
    let _held = Pair::lock();
    loop {
        let old = both(h);
        if old != want {
            return old;
        }
        // the second half first: who sees the new first one finds the new second one behind it
        if cas(h + 8, 3, want.1, new.1) != want.1 {
            continue;
        }
        if cas(h, 3, want.0, new.0) == want.0 {
            return want;
        }
        // a plain store changed the other half meanwhile: as if this had not begun
        cas(h + 8, 3, new.1, want.1);
    }
}
