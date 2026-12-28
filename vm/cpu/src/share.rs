// SPDX-License-Identifier: MIT
//! What the CPUs of one machine share of their compiled code (feature `smp`).
//!
//! The CPU that compiles a page leaves the module here, as bytes, and another CPU makes an
//! instance of it once the page is warm there. So a page is interpreted up to its limit once and
//! not once per CPU, and the engine, which finds the code of a module by its bytes, has compiled
//! it already. For that the bytes are the same for all CPUs: what is in the memory of a CPU is
//! addressed through a parameter (`Jit::own`), and what a module names by a constant address is
//! here, once for all: the maps of its blocks and the list of small functions (`jit::Leaves`).
//!
//! A module is here only while its instructions are the ones in the memory: the CPU that hears of
//! a change takes it away before it tells the others (`changed`). `CHANGES` counts them, so that a
//! CPU that was compiling or taking a module meanwhile sees that it has an old one.

use crate::hot;
use crate::jit::Made;
use crate::layout::*;
use crate::pages::{self, PAGE_FP, PAGE_FZ, PAGE_JIT, PAGE_SEEN, SLOTS};
use crate::smp::{self, me, MAX_CPUS};
use core::sync::atomic::{fence, AtomicU32, Ordering::SeqCst};

/// A CPU takes the module of a page after so many instructions there.
pub const TAKE: u32 = 4096;

#[repr(C)]
struct Ctl {
    lock: AtomicU32,
    /// number of the last module
    version: u32,
    /// the bytes of the modules are a ring: where the next one goes, and whether it went round
    head: u32,
    round: u32,
}
const CTL: *mut Ctl = SHARE as *mut Ctl;
/// changes of code by a hash of their page
const CHANGES: *mut AtomicU32 = (SHARE + 0x1000) as *mut AtomicU32;
const NCHANGES: usize = 4096;
/// a byte per page, by the last bits of its number: pairs of 16 bytes change there (smp.rs)
pub const PAIRS: u32 = SHARE + 0x1000 + NCHANGES as u32 * 4;
pub const NPAIRS: u32 = 4096;
const _: () = assert!(PAIRS + NPAIRS <= SHARE + 0x8000);
/// the hash of a map of BLOCK_MAPS (0: free)
const MAP_KEY: *mut u32 = (SHARE + 0x8000) as *mut u32;
pub const LEAVES: u32 = SHARE + 0x1_0000;
const _: () = assert!(core::mem::size_of::<crate::jit::Leaves>() <= 0x5_0000);
const RECS_AT: u32 = SHARE + 0x6_0000;
const RECS: *mut Rec = RECS_AT as *mut Rec;
const NRECS: usize = 4096;
const WAYS: usize = 4;
pub const BLOCK_MAPS: u32 = SHARE + 0x18_0000;
const _: () = assert!(RECS_AT as usize + NRECS * core::mem::size_of::<Rec>() <= BLOCK_MAPS as usize);
const MAPS: usize = ((SHARE_END - BLOCK_MAPS) / 1024) as usize;

/// what is known of a page
#[repr(C)]
struct Rec {
    /// host address of the page + 1, 0: free
    key: AtomicU32,
    version: u32,
    /// the bytes of its module in the ring, len 0: there are none (any more)
    at: u32,
    len: u32,
    /// the map of its blocks + 1
    map: u32,
    /// `jit::Made::fp`
    fp: u32,
    pad: [u32; 2],
    /// a bit per instruction: starts a block, is in the module
    starts: [u32; 32],
    ran: [u32; 32],
}

/// where the host has the ring, 0: there is only one CPU
static mut RING: u32 = 0;

pub struct Lock;
impl Lock {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Lock {
        // SAFETY: the memory of CPU 0 is always there
        unsafe { smp::acquire(&(*CTL).lock) };
        Lock
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        // SAFETY: as above
        unsafe { (*CTL).lock.store(0, SeqCst) };
    }
}

/// The host has SHARED_SIZE bytes here, the same for all CPUs.
pub unsafe fn ring(at: u32) {
    RING = at;
}

/// The map of the module of each page of this CPU + 1, and the number of the module if it is one
/// that is here (0: not)
#[inline(always)]
unsafe fn map_of(area: u32, slot: usize) -> *mut u16 {
    ((area + 0x4000) as *mut u16).add(slot)
}
#[inline(always)]
unsafe fn have(slot: usize) -> *mut u32 {
    ((SMP_AREA + 0x6000) as *mut u32).add(slot)
}

/// The page of the slot has no module any more.
pub unsafe fn dropped(slot: usize) {
    *map_of(SMP_AREA, slot) = 0;
    *have(slot) = 0;
}

fn hash(page: u32, bits: u32) -> usize {
    ((page >> 12).wrapping_mul(0x9e37_79b1) >> (32 - bits)) as usize
}
unsafe fn changes(page: u32) -> &'static AtomicU32 {
    &*CHANGES.add(hash(page, 12) % NCHANGES)
}
/// changes of this page and of others up to now
pub unsafe fn changes_of(page: u32) -> u32 {
    changes(page).load(SeqCst)
}

unsafe fn find(page: u32) -> Option<&'static mut Rec> {
    let set = hash(page, 10) * WAYS;
    (set..set + WAYS).map(|i| &mut *RECS.add(i)).find(|r| r.key.load(SeqCst) == page + 1)
}

/// The map with these bytes and this hash (`jit::block_map`). It is the one of a module that this
/// CPU is about to make until `me().map` says something else.
pub unsafe fn block_map(m: &[u8; 1024], h: u32) -> Option<usize> {
    let _held = Lock::new();
    for pass in 0..2 {
        let at = |s: usize| (BLOCK_MAPS as usize + s * 1024) as *mut [u8; 1024];
        if let Some(s) = crate::jit::map_place(MAP_KEY, MAPS, h, |s| *at(s) == *m) {
            if *MAP_KEY.add(s) == 0 {
                *MAP_KEY.add(s) = h;
                *at(s) = *m;
            }
            me().map = s as u32 + 1;
            return Some(s);
        }
        if pass == 0 {
            // frees the maps that no module has
            let mut used = [false; MAPS + 1];
            for cpu in 0..MAX_CPUS {
                if let Some(c) = smp::there(cpu) {
                    used[(&raw const c.map).read_volatile() as usize] = true;
                    for s in 0..SLOTS {
                        used[map_of(smp::area(cpu), s).read_volatile() as usize] = true;
                    }
                }
            }
            for i in 0..NRECS {
                let r = &*RECS.add(i);
                if r.len != 0 {
                    used[r.map as usize] = true;
                }
            }
            for s in 0..MAPS {
                if !used[s + 1] {
                    *MAP_KEY.add(s) = 0;
                }
            }
        }
    }
    None
}

/// room for the bytes of a module in the ring
unsafe fn room(len: u32) -> u32 {
    let c = &mut *CTL;
    let len = (len + 15) & !15;
    if c.head + len > SHARED_SIZE {
        c.head = 0;
        c.round = 1;
    }
    let at = RING + c.head;
    c.head += len;
    if c.round != 0 {
        for i in 0..NRECS {
            let r = &mut *RECS.add(i);
            if r.len != 0 && r.at < at + len && at < r.at + r.len {
                r.len = 0;
            }
        }
    }
    at
}

/// This CPU made a module of the page of the slot, whose code was as it is now when `changes_of`
/// said `seen`: it is here for the others now.
pub unsafe fn publish(slot: usize, seen: u32, &Made { start, len, fp, map, starts, .. }: &Made, ran: &[u32; 32]) {
    let page = (*pages::meta(slot)).key - 1;
    let _held = Lock::new();
    *map_of(SMP_AREA, slot) = map as u16;
    me().map = 0;
    *have(slot) = 0;
    if RING == 0 || changes_of(page) != seen {
        return;
    }
    let at = room(len);
    core::ptr::copy_nonoverlapping(start as *const u8, at as *mut u8, len as usize);
    let r = find(page).unwrap_or_else(|| {
        // a free place, or the one of the oldest module
        let set = hash(page, 10) * WAYS;
        let i = (set..set + WAYS).min_by_key(|&i| if (*RECS.add(i)).len == 0 { 0 } else { (*RECS.add(i)).version }).unwrap_or(set);
        &mut *RECS.add(i)
    });
    (*CTL).version += 1;
    *have(slot) = (*CTL).version;
    (r.version, r.at, r.len, r.map, r.fp, r.starts, r.ran) = ((*CTL).version, at, len, map, fp, starts, *ran);
    r.key.store(page + 1, SeqCst);
    // `changed` counts first and looks for the page then
    if changes_of(page) != seen {
        r.len = 0;
        r.key.store(0, SeqCst);
        *have(slot) = 0;
    }
}

/// Takes the module that another CPU made of the page of the slot. False if there is none, or none
/// that is newer than the one of this CPU.
pub unsafe fn take(slot: usize) -> bool {
    let pm = pages::meta(slot);
    let page = (*pm).key - 1;
    let flush = (*pm).flags & pages::PAGE_FLUSH != 0;
    if RING == 0 || !find(page).is_some_and(|r| r.len != 0 && r.version > *have(slot) && !(flush && r.fp & (PAGE_FP | PAGE_FZ) == PAGE_FP)) {
        return false;
    }
    let (seen, len, version, map, fp, starts, ran);
    {
        let _held = Lock::new();
        let Some(r) = find(page).filter(|r| r.len != 0) else {
            return false;
        };
        seen = changes_of(page);
        (len, version, map, fp, starts, ran) = (r.len, r.version, r.map, r.fp, r.starts, r.ran);
        core::ptr::copy_nonoverlapping(r.at as *const u8, JIT_BUF as *mut u8, len as usize);
        me().map = map;
    }
    if crate::jit(JIT_BUF, len, crate::jit::SLOT_BASE + slot as u32) == 0 {
        me().map = 0;
        (*pm).limit = u32::MAX;
        return false;
    }
    *map_of(SMP_AREA, slot) = map as u16;
    me().map = 0;
    *have(slot) = version;
    me().taken += 1;
    know(slot, &ran);
    crate::jit::entries(slot, &starts, fp);
    (*pm).hot = 0;
    (*pm).limit = crate::jit::first();
    // A change since then: the CPU that made it looks which instructions ran here (`ran_on`), and
    // it may have looked too early.
    fence(SeqCst);
    if changes_of(page) != seen {
        pages::drop_page(slot);
    }
    true
}

/// These instructions of the page ran: they are decoded, so that a change of them is one of this
/// CPU, too.
unsafe fn know(slot: usize, ran: &[u32; 32]) {
    let (ops, words) = (pages::ops(slot), ((*pages::meta(slot)).key - 1) as *const u32);
    let mut new = [0u32; 32];
    let mut had = [0u32; 1024];
    for i in 0..1024 {
        if ran[i >> 5] >> (i & 31) & 1 != 0 && (*ops.add(i)).kind == hot::k::Fresh {
            new[i >> 5] |= 1 << (i & 31);
            had[i] = !words.add(i).read_volatile();
        }
    }
    // as `hot::decoded`: what is read after the fence is what the memory has, or its change is one
    // of this CPU
    loop {
        let mut same = true;
        for i in 0..1024 {
            if new[i >> 5] >> (i & 31) & 1 != 0 {
                let word = words.add(i).read_volatile();
                if word != had[i] {
                    *(ops.add(i) as *mut u64) = hot::prepare(word, i as u32);
                    had[i] = word;
                    same = false;
                }
            }
        }
        if same {
            break;
        }
        fence(SeqCst);
    }
}

/// Before the page of a slot is compiled: what the others know of it. The module is for all of
/// them.
pub unsafe fn learn(slot: usize) {
    let page = (*pages::meta(slot)).key - 1;
    let ent = pages::entries(slot);
    let mut ran = [0u32; 32];
    if let Some(r) = find(page) {
        ran = r.ran;
        if r.fp & PAGE_FZ != 0 {
            (*pages::meta(slot)).flags |= pages::PAGE_FLUSH;
        }
        for i in 0..1024 {
            if r.starts[i >> 5] >> (i & 31) & 1 != 0 {
                *ent.add(i) = pages::JUMPED;
            }
        }
    }
    let this = smp::number();
    for cpu in 0..MAX_CPUS {
        if cpu == this || smp::there(cpu).is_none() {
            continue;
        }
        let Some((flags, ops, marks)) = pages::on(cpu * CPU_SIZE, page) else {
            continue;
        };
        if flags & (PAGE_SEEN | PAGE_JIT) == 0 {
            continue;
        }
        for i in 0..1024 {
            ran[i >> 5] |= (((&raw const (*ops.add(i)).kind).read_volatile() != hot::k::Fresh) as u32) << (i & 31);
            let mark = marks.add(i).read_volatile();
            if *ent.add(i) == 0 || mark == pages::JUMPED {
                *ent.add(i) = mark;
            }
        }
    }
    // the instructions are read after this
    know(slot, &ran);
    fence(SeqCst);
}

/// The code in [start, end) changed, before the other CPUs hear of it.
pub unsafe fn changed(start: u32, end: u32) {
    let mut page = start & !0xfff;
    while page < end {
        changes(page).fetch_add(1, SeqCst);
        if find(page).is_some() {
            let _held = Lock::new();
            if let Some(r) = find(page) {
                let lo = (start.max(page) - page) as usize >> 2;
                let hi = ((end.min(page + 4096) - page) as usize + 3) >> 2;
                if (lo..hi).any(|i| r.ran[i >> 5] >> (i & 31) & 1 != 0) {
                    r.len = 0;
                    r.key.store(0, SeqCst);
                }
            }
            // `take` may have had the lock after the count above and before this: it has the old module
            changes(page).fetch_add(1, SeqCst);
        }
        page = page.wrapping_add(4096);
        if page == 0 {
            break;
        }
    }
}

const _: () = assert!(PAGE_FP == 1);
