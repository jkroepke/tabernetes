// SPDX-License-Identifier: MIT
//! What the CPU knows about a physical page of code: the decoded instructions (the
//! instructions that ran), the targets of jumps, how hot it is and its compiled module.
//! All address spaces share it. Nothing tracks writes: A64 code must say when code changed
//! (IC IVAU, a64_code_changed of the kernel).

use crate::hot::{self, Uop};
use crate::layout::*;

/// (4096 would fit everywhere but in TABLES_SIZE)
pub const SLOTS: usize = 4080;
const HT_SIZE: usize = 16384;

#[repr(C)]
pub struct Page {
    /// host address of the page + 1, 0: free
    pub key: u32,
    /// instructions of the interpreter in this page since the last compile, from samples
    pub hot: u32,
    /// the count at which the page is compiled (again)
    pub limit: u32,
    /// PAGE_* bits
    pub flags: u32,
}

/// the module of the page has floats: it needs the default FPCR (`jit::fits`)
pub const PAGE_FP: u32 = 1;
/// the page was hot once: what the interpreter saw before was dropped
pub const PAGE_SEEN: u32 = 2;
/// the page has a module
pub const PAGE_JIT: u32 = 4;
/// a module of another page has instructions of this page in the place of a call
pub const PAGE_INL: u32 = 8;
/// `ahead.rs`: the module that other machines have of the page cannot be used here
pub const PAGE_OWN: u32 = 16;
/// `ahead.rs`: this page was asked for before it was hot, and no module came
pub const PAGE_LATE: u32 = 32;
/// the module of the page works with flush to zero, too (`FPCR.FZ`)
pub const PAGE_FZ: u32 = 64;
/// a program with flush to zero runs the page: its module has to be such a one
pub const PAGE_FLUSH: u32 = 128;
/// the next page does not have the rest of the loop that the module of this one had: no module has it any more
pub const PAGE_ALONE: u32 = 256;
/// one module; the bits from here on count the ones that the page had
pub const PAGE_MODULE: u32 = 512;

/// slots that were used at least once
static mut USED: usize = 0;
/// slots below USED that are free again
static mut FREE: [u16; SLOTS] = [0; SLOTS];
static mut FREE_N: usize = 0;
/// bumped when all pages are dropped
pub static mut EPOCH: u32 = 0;
/// how often the cold pages were dropped
pub static mut EVICTIONS: u32 = 0;
/// pages that the program or the kernel said had new code, and the ones that were dropped for it
pub static mut CHANGES: [u32; 2] = [0; 2];

#[inline(always)]
pub unsafe fn meta(slot: usize) -> *mut Page {
    (PAGE_META as *mut Page).add(slot)
}

/// Where the decoded instructions of all pages are
pub const OPS: *mut u32 = OPS_AT as *mut u32;
/// 1024 instructions, and behind them an operation that goes on in the next page
const PAGE_BYTES: usize = 1025 * core::mem::size_of::<Uop>();
const _: () = assert!(SLOTS * PAGE_BYTES <= TABLES_SIZE as usize);
/// slots below this one may have something in their tables: new memory is 0
static mut DIRTY: usize = 0;

/// The host has TABLES_SIZE bytes of zeroes at this address.
pub unsafe fn tables(at: u32) {
    *OPS = at;
}

/// the decoded instructions of a page, 0: not decoded
#[inline(always)]
pub unsafe fn ops(slot: usize) -> *mut Uop {
    (*OPS as usize + slot * PAGE_BYTES) as *mut Uop
}

/// a jump went to the instruction
pub const JUMPED: u8 = 1;
/// the interpreter went on there by chance: after an interrupt or a fault, or because a module left it
/// to it now and then. An entry there is of little use, and it would split a loop (`jit::look`).
pub const CHANCE: u8 = 2;

/// one byte per instruction: did the interpreter come here (JUMPED, CHANCE), and not from the one before?
#[inline(always)]
pub unsafe fn entries(slot: usize) -> *mut u8 {
    (PAGE_ENTRIES as usize + slot * 1024) as *mut u8
}

static mut NOWHERE: [u8; 1024] = [0; 1024];

/// Where the interpreter marks the targets of jumps. They count only once the page was hot
/// (`PAGE_SEEN`): before, the marks go to a place that nothing reads, which is always in the
/// cache of the processor.
pub unsafe fn marks(slot: usize) -> *mut u8 {
    if (*meta(slot)).flags & (PAGE_SEEN | PAGE_JIT) != 0 || crate::jit::FORCE {
        entries(slot)
    } else {
        &raw mut NOWHERE as *mut u8
    }
}

/// the slot of the page that an operation is in
#[inline(always)]
pub unsafe fn slot_of(p: *const Uop) -> usize {
    (p as usize - *OPS as usize) / PAGE_BYTES
}

/// The instructions of the page that ran since it forgot them
pub unsafe fn ran(slot: usize) -> u32 {
    (0..1024).map(|i| ((*ops(slot).add(i)).kind != hot::k::Fresh) as u32).sum()
}

/// What ran in the page is forgotten.
pub unsafe fn forget(slot: usize) {
    core::ptr::write_bytes(ops(slot) as *mut u8, 0, PAGE_BYTES);
    (*ops(slot).add(1024)).kind = hot::k::Next;
    core::ptr::write_bytes(entries(slot), 0, 1024);
}

#[inline(always)]
fn hash(page: u32) -> usize {
    ((page >> 12).wrapping_mul(0x9e37_79b1) >> 18) as usize & (HT_SIZE - 1)
}

pub unsafe fn init() {
    flush();
}

/// Drops everything.
pub unsafe fn flush() {
    core::ptr::write_bytes(PAGE_HT as *mut u16, 0, HT_SIZE);
    core::ptr::write_bytes(PAGE_META as *mut Page, 0, SLOTS);
    #[cfg(feature = "smp")]
    {
        crate::smp::no_pages();
        (0..SLOTS).for_each(|s| crate::share::dropped(s));
    }
    #[cfg(not(feature = "smp"))]
    crate::ahead::forget_all();
    USED = 0;
    FREE_N = 0;
    EPOCH = EPOCH.wrapping_add(1);
    crate::mmu::forget_slots();
    crate::mmu::renew();
}

unsafe fn insert(page: u32, s: usize) {
    let ht = PAGE_HT as *mut u16;
    let mut h = hash(page);
    while *ht.add(h) != 0 {
        h = (h + 1) & (HT_SIZE - 1);
    }
    *ht.add(h) = (s + 1) as u16;
}

/// All slots are used: keeps the pages that have a module and the ones that are on
/// their way to one, and frees the others (most pages of a large program run a few times
/// at its start). Drops everything when that does not free a quarter of the slots.
unsafe fn evict() {
    let (mut jit, mut seen) = (0, 0);
    for s in 0..SLOTS {
        let f = (*meta(s)).flags;
        if f & PAGE_JIT != 0 {
            jit += 1;
        } else if f & PAGE_SEEN != 0 {
            seen += 1;
        }
    }
    let keep = if jit + seen <= SLOTS / 4 * 3 {
        PAGE_JIT | PAGE_SEEN
    } else if jit <= SLOTS / 4 * 3 {
        PAGE_JIT
    } else {
        flush();
        return;
    };
    EVICTIONS += 1;
    crate::mmu::forget_slots();
    core::ptr::write_bytes(PAGE_HT as *mut u16, 0, HT_SIZE);
    for s in 0..SLOTS {
        let m = meta(s);
        if (*m).flags & keep != 0 {
            insert((*m).key - 1, s);
        } else {
            if (*m).flags & PAGE_INL != 0 {
                crate::mmu::renew();
            }
            #[cfg(feature = "smp")]
            crate::smp::page_out((*m).key - 1);
            #[cfg(not(feature = "smp"))]
            crate::ahead::forget(s);
            (*m).key = 0;
            FREE[FREE_N] = s as u16;
            FREE_N += 1;
        }
    }
}

pub unsafe fn find(page: u32) -> Option<usize> {
    let ht = PAGE_HT as *mut u16;
    let mut h = hash(page);
    loop {
        let s = *ht.add(h) as usize;
        if s == 0 {
            return None;
        }
        if (*meta(s - 1)).key == page + 1 {
            return Some(s - 1);
        }
        h = (h + 1) & (HT_SIZE - 1);
    }
}

/// The slot of the page at a host address (page aligned).
#[inline(always)]
pub unsafe fn get(page: u32) -> usize {
    let ht = PAGE_HT as *mut u16;
    let s = *ht.add(hash(page)) as usize;
    if s != 0 && (*meta(s - 1)).key == page + 1 {
        return s - 1;
    }
    get_slow(page)
}

#[inline(never)]
unsafe fn get_slow(page: u32) -> usize {
    if let Some(s) = find(page) {
        return s;
    }
    if FREE_N == 0 && USED == SLOTS {
        evict();
    }
    let s = if FREE_N != 0 {
        FREE_N -= 1;
        FREE[FREE_N] as usize
    } else {
        USED += 1;
        USED - 1
    };
    insert(page, s);
    #[cfg(feature = "prof")]
    crate::prof::reuse(s, (*meta(s)).flags & PAGE_JIT != 0);
    *meta(s) = Page { key: page + 1, hot: 0, limit: crate::jit::first(), flags: 0 };
    if s < DIRTY {
        forget(s);
    } else {
        DIRTY = s + 1;
        // New memory: it costs a page fault when it is read, and another one when it is written
        // after that.
        (ops(s) as *mut u8).write_volatile(0);
        (ops(s) as *mut u8).add(PAGE_BYTES / 2).write_volatile(0);
        (*ops(s).add(1024)).kind = hot::k::Next;
    }
    #[cfg(feature = "smp")]
    crate::smp::page_in(page);
    s
}

/// What another CPU (its memory starts at `base`) has of a page: the flags, the operations, the
/// targets of jumps. It may be changing it now.
#[cfg(feature = "smp")]
pub unsafe fn on(base: u32, page: u32) -> Option<(u32, *const Uop, *const u8)> {
    let at = |a: u32| a - BASE + base;
    let mut h = hash(page);
    for _ in 0..HT_SIZE {
        let s = (at(PAGE_HT) as *const u16).add(h).read_volatile() as usize;
        if s == 0 {
            break;
        }
        let m = (at(PAGE_META) as *const Page).add(s - 1);
        if (&raw const (*m).key).read_volatile() == page + 1 {
            let ops = (at(OPS_AT) as *const u32).read_volatile() as usize + (s - 1) * PAGE_BYTES;
            return Some(((&raw const (*m).flags).read_volatile(), ops as *const Uop, at(PAGE_ENTRIES + (s as u32 - 1) * 1024) as *const u8));
        }
        h = (h + 1) & (HT_SIZE - 1);
    }
    None
}
/// Another CPU has decoded instructions of [start, end) in this page, or it cannot be told.
#[cfg(feature = "smp")]
pub unsafe fn ran_on(base: u32, page: u32, start: u32, end: u32) -> bool {
    let Some((flags, ops, _)) = on(base, page) else {
        return true;
    };
    let lo = (start.max(page) - page) as usize >> 2;
    let hi = ((end.min(page + 4096) - page) as usize + 3) >> 2;
    flags & PAGE_INL != 0 || (lo..hi).any(|i| (&raw const (*ops.add(i)).kind).read_volatile() != hot::k::Fresh)
}

/// Forgets all about the code of a page.
pub unsafe fn drop_page(s: usize) {
    if (*meta(s)).flags & PAGE_JIT != 0 {
        crate::mmu::renew();
    }
    forget(s);
    #[cfg(not(feature = "smp"))]
    crate::ahead::forget(s);
    (*meta(s)).hot = 0;
    (*meta(s)).limit = crate::jit::first();
    (*meta(s)).flags = 0;
    #[cfg(feature = "smp")]
    crate::share::dropped(s);
}

/// The code in [start, end) of the physical memory changed.
pub unsafe fn changed(start: u32, end: u32) {
    if USED == 0 || end <= start {
        return;
    }
    if (end - start) as usize > SLOTS * 4096 {
        flush();
        return;
    }
    let mut page = start & !0xfff;
    loop {
        // Code that never ran here is not decoded and in no module: nothing to drop. A JIT
        // in the program (V8) fills its pages function by function and says so each time.
        let lo = (start.max(page) - page) as usize >> 2;
        let hi = ((end.min(page.wrapping_add(4096)).wrapping_sub(page)) as usize + 3) >> 2;
        let ran = |s: usize| crate::jit::FORCE || (lo..hi.min(1024)).any(|i| (*ops(s).add(i)).kind != hot::k::Fresh);
        CHANGES[0] += 1;
        if let Some(s) = find(page) {
            #[cfg(not(feature = "smp"))]
            crate::ahead::changed(s);
            if (*meta(s)).flags & PAGE_INL != 0 {
                (*meta(s)).flags &= !PAGE_INL;
                crate::mmu::renew();
            }
        }
        if let Some(s) = find(page).filter(|&s| ran(s)) {
            CHANGES[1] += 1;
            drop_page(s);
        }
        page = page.wrapping_add(4096);
        if page >= end || page == 0 {
            break;
        }
    }
}
