// SPDX-License-Identifier: MIT
//! What the CPU knows about a physical page of code: the decoded instructions (the
//! instructions that ran), the targets of jumps, how hot it is and its compiled module.
//! All address spaces share it. Nothing tracks writes: A64 code must say when code changed
//! (IC IVAU, a64_code_changed of the kernel).

use crate::layout::*;

pub const SLOTS: usize = 4096;
const HT_SIZE: usize = 16384;

#[repr(C)]
pub struct Page {
    /// host address of the page + 1, 0: free
    pub key: u32,
    /// taken jumps of the interpreter in this page since the last compile
    pub hot: u32,
    /// the count at which the page is compiled (again)
    pub limit: u32,
    /// PAGE_* bits
    pub flags: u32,
}

/// the module of the page needs the default FPCR
pub const PAGE_FP: u32 = 1;
/// the page was hot once: what the interpreter saw before was dropped
pub const PAGE_SEEN: u32 = 2;
/// the page has a module
pub const PAGE_JIT: u32 = 4;

/// a module of another page has instructions of this page in the place of a call
pub const PAGE_INL: u32 = 8;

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

/// the decoded instructions of a page: 1024 of 16 bits, 0 is not decoded
#[inline(always)]
pub unsafe fn ops(slot: usize) -> *mut u16 {
    (PAGE_OPS as usize + slot * 2048) as *mut u16
}

/// one bit per instruction: a jump of the interpreter went here
#[inline(always)]
pub unsafe fn entries(slot: usize) -> *mut u8 {
    (PAGE_ENTRIES as usize + slot * 128) as *mut u8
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
    crate::smp::no_pages();
    USED = 0;
    FREE_N = 0;
    EPOCH = EPOCH.wrapping_add(1);
    crate::mmu::forget_slots();
    crate::mmu::renew();
    crate::jit::LEAVES_OLD = true;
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
            (*m).key = 0;
            FREE[FREE_N] = s as u16;
            FREE_N += 1;
        }
    }
}

unsafe fn find(page: u32) -> Option<usize> {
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
    *meta(s) = Page { key: page + 1, hot: 0, limit: (crate::jit::THRESHOLD / 2).max(1), flags: 0 };
    core::ptr::write_bytes(ops(s), 0, 1024);
    core::ptr::write_bytes(entries(s), 0, 128);
    #[cfg(feature = "smp")]
    crate::smp::page_in(page);
    s
}

/// Another CPU (its memory starts at `base`) has decoded instructions of [start, end) in this
/// page, or it cannot be told.
#[cfg(feature = "smp")]
pub unsafe fn ran_on(base: u32, page: u32, start: u32, end: u32) -> bool {
    let at = |a: u32| a - BASE + base;
    let mut h = hash(page);
    for _ in 0..HT_SIZE {
        let s = (at(PAGE_HT) as *const u16).add(h).read_volatile() as usize;
        if s == 0 {
            break;
        }
        let m = (at(PAGE_META) as *const Page).add(s - 1);
        if (&raw const (*m).key).read_volatile() == page + 1 {
            if (&raw const (*m).flags).read_volatile() & PAGE_INL != 0 {
                return true;
            }
            let lo = (start.max(page) - page) as usize >> 2;
            let hi = ((end.min(page + 4096) - page) as usize + 3) >> 2;
            let ops = (at(PAGE_OPS) as usize + (s - 1) * 2048) as *const u16;
            return (lo..hi).any(|i| ops.add(i).read_volatile() != 0);
        }
        h = (h + 1) & (HT_SIZE - 1);
    }
    true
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
        let ran = |s: usize| crate::jit::FORCE || (lo..hi.min(1024)).any(|i| *ops(s).add(i) != 0);
        CHANGES[0] += 1;
        if let Some(s) = find(page) {
            if (*meta(s)).flags & PAGE_INL != 0 {
                (*meta(s)).flags &= !PAGE_INL;
                crate::mmu::renew();
            }
        }
        if let Some(s) = find(page).filter(|&s| ran(s)) {
            CHANGES[1] += 1;
            if (*meta(s)).flags & PAGE_JIT != 0 {
                crate::mmu::renew();
            }
            core::ptr::write_bytes(ops(s), 0, 1024);
            core::ptr::write_bytes(entries(s), 0, 128);
            (*meta(s)).hot = 0;
            (*meta(s)).limit = (crate::jit::THRESHOLD / 2).max(1);
            (*meta(s)).flags = 0;
        }
        page = page.wrapping_add(4096);
        if page >= end || page == 0 {
            break;
        }
    }
}
