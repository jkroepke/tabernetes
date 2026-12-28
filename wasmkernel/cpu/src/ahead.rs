// SPDX-License-Identifier: MIT
//! Another thread compiles the pages of this CPU (not with the feature `smp`). It has an instance of
//! this module too, gets what `jit::look` read of a page, and answers with a module that the engine
//! has compiled. The program goes on in the interpreter meanwhile, so a module costs the thread of
//! the CPU some 20 us instead of 0.5 to 1 ms.
//!
//! The other thread knows nothing of this CPU but what comes with a page. So one of them does the
//! work for all machines of a browser tab, and this CPU can compile a page itself whenever that is
//! better.

use crate::jit::{self, Callee, Made, Source, CALLEES, FLUSH};
use crate::pages::{self, PAGE_FLUSH, PAGE_JIT, PAGE_LATE, PAGE_OWN, SLOTS};

/// So many pages are on their way at most. With more, this thread compiles the next one: the other
/// one has more to do than it can.
const MOST: u32 = 8;
/// ms that a hot page waits for its module, until this thread compiles it
const PATIENCE: f64 = 10.0;

/// What a question wants: a module with what ran here, the one that there is of the page of any
/// machine, a module for this machine alone, or such a one that works with flush to zero, too.
const ASK: u32 = 0;
const THAT: u32 = 1;
const OWN: u32 = 2;

#[repr(C)]
struct Answer {
    id: u32,
    slot: u32,
    made: Made,
    /// 0: a module of this page of this machine. 1: one for all machines, and what follows is in it.
    /// 2: there is none.
    kind: u32,
    ran: [u32; 32],
    callees: u32,
    callee: [Callee; CALLEES],
}

/// Is there another thread?
pub static mut THERE: bool = false;
/// the number of the question about a page, 0: none
static mut WAITS: [u32; SLOTS] = [0; SLOTS];
static mut LAST: u32 = 0;
/// when a question was asked, by the last bits of its number
static mut SINCE: [f64; 64] = [0.0; 64];
/// answers that are to come
pub static mut OPEN: u32 = 0;
// SAFETY: a value of zeroes is one of every field
static mut ANSWER: Answer = unsafe { core::mem::zeroed() };
/// a bit per question, by the last bits of its number: it wants the module that there is; the page
/// changed since then
static mut EARLY: u64 = 0;
static mut CHANGED: u64 = 0;

/// The page of the slot is another one, or its code changed: its module is of no use any more.
#[inline(always)]
pub unsafe fn forget(slot: usize) {
    WAITS[slot] = 0;
}
pub unsafe fn forget_all() {
    WAITS = [0; SLOTS];
}

/// Something in the page changed that may not have run here. A module for all machines may have it.
pub unsafe fn changed(slot: usize) {
    if WAITS[slot] != 0 {
        CHANGED |= 1 << (WAITS[slot] & 63);
    }
}

/// Is the module of the page on its way?
pub unsafe fn waits(slot: usize) -> bool {
    WAITS[slot] != 0
}

/// A page is hot again, and its module is not there yet. True: this thread compiles it.
pub unsafe fn late(slot: usize) -> bool {
    let q = WAITS[slot] as usize & 63;
    let late = crate::now() - SINCE[q] >= PATIENCE;
    if late {
        WAITS[slot] = 0;
    } else {
        (*pages::meta(slot)).hot = 0;
    }
    if late && EARLY >> q & 1 != 0 {
        (*pages::meta(slot)).flags |= PAGE_LATE;
        return false;
    }
    late
}

/// A number for the code of a page. The other thread compares the code itself.
unsafe fn hash(code: *const u32) -> u32 {
    let mut h = [0x811c_9dc5u32, 0x01cf_4d3b, 0x3f8a_5f27, 0x6d2b_79f5];
    for i in 0..256 {
        for k in 0..4 {
            let x = (h[k] ^ *code.add(i * 4 + k)).wrapping_mul(0x0100_0193);
            h[k] = x ^ x >> 15;
        }
    }
    let x = h.iter().fold(0, |x: u32, h| (x.rotate_left(9) ^ h).wrapping_mul(0x9e37_79b1));
    (x ^ x >> 16).max(1)
}

/// A page without a module gets warm. True: another machine has one of it, which is on its way.
pub unsafe fn early(slot: usize) -> bool {
    let pm = pages::meta(slot);
    if !THERE || OPEN >= MOST || (*pm).flags & (PAGE_JIT | PAGE_OWN | PAGE_LATE | PAGE_FLUSH) != 0 || crate::known(0) == 0 {
        return false;
    }
    let code = ((*pm).key - 1) as *const u32;
    let h = hash(code);
    if crate::known(h) == 0 {
        return false;
    }
    let src = &mut *(&raw mut jit::SOURCE);
    core::ptr::copy_nonoverlapping(code, src.code.as_mut_ptr(), 1024);
    (src.ask, src.hash) = (THAT, h);
    (*pm).hot = 0;
    (*pm).limit = jit::first();
    send(slot, src, 16 + 4096);
    true
}

unsafe fn send(slot: usize, src: &mut Source, len: usize) {
    LAST = LAST.wrapping_add(1).max(1);
    (src.id, src.slot) = (LAST, slot as u32);
    crate::ahead(src as *const Source as u32, len as u32);
    WAITS[slot] = LAST;
    let q = LAST as usize & 63;
    SINCE[q] = crate::now();
    EARLY = EARLY & !(1 << q) | ((src.ask == THAT) as u64) << q;
    CHANGED &= !(1 << q);
    OPEN += 1;
}

/// A page is hot: the other thread compiles it. False: this one has to.
pub unsafe fn ask(slot: usize, va: u64) -> bool {
    if !THERE || OPEN >= MOST {
        return false;
    }
    let src = &mut *(&raw mut jit::SOURCE);
    if jit::look(slot, va, src) {
        if src.ask != FLUSH {
            src.ask = if (*pages::meta(slot)).flags & PAGE_OWN != 0 { OWN } else { ASK };
        }
        src.hash = hash(src.code.as_ptr());
        let len = src.len();
        send(slot, src, len);
    }
    true
}

/// Takes the modules that are there now.
#[inline(never)]
pub unsafe fn arrived() {
    let a = &raw mut ANSWER;
    while OPEN != 0 {
        match crate::ready(a as u32) {
            0 => return,
            1 => {}
            _ => {
                crate::turn();
                continue;
            }
        }
        OPEN -= 1;
        // code 0: the module that came with the answer
        (*a).made.start = 0;
        let Answer { id, slot, made, kind, ran, callees, callee } = &*a;
        let slot = *slot as usize;
        if WAITS[slot] != *id {
            continue;
        }
        WAITS[slot] = 0;
        STAT[*kind as usize] += 1;
        let pm = pages::meta(slot);
        if *kind == 2 {
            (*pm).flags |= PAGE_LATE;
            continue;
        }
        // what ran meanwhile does not count for the next module
        (*pm).hot = 0;
        if *kind == 1 && CHANGED >> (*id & 63) & 1 != 0 {
            continue;
        }
        if *kind == 1 && !jit::adopt(slot, made, ran, &callee[..*callees as usize]) {
            (*pm).flags |= PAGE_OWN;
            STAT[3] += 1;
        } else if jit::put(slot, made) {
            jit::entries(slot, &made.starts, made.fp);
        }
    }
}

/// answers: modules that this CPU asked for, ones for all machines, none, and the ones that could not be used
pub static mut STAT: [u32; 4] = [0; 4];

/// From the host: there is another thread that compiles (1), or it is gone (0).
#[no_mangle]
pub unsafe extern "C" fn a64_ahead(there: u32) {
    THERE = there != 0;
    OPEN = 0;
    forget_all();
}

/// On the other thread, instead of `a64_init`: where the host puts the pages that `ahead` gave it.
#[no_mangle]
pub unsafe extern "C" fn a64_source() -> u32 {
    crate::sys::init();
    jit::init();
    &raw const jit::SOURCE as u32
}
/// Makes a module of the page there. Returns where the answer is, see a64_cpu.h.
#[no_mangle]
pub unsafe extern "C" fn a64_compile() -> u32 {
    let src = &*(&raw const jit::SOURCE);
    let a = &mut *(&raw mut ANSWER);
    (a.id, a.slot, a.made) = (src.id, src.slot, jit::build(src));
    &raw const ANSWER as u32
}
