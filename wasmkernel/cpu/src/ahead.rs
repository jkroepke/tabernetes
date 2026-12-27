// SPDX-License-Identifier: MIT
//! Another thread compiles the pages of this CPU (not with the feature `smp`). It has an instance of
//! this module too, gets what `jit::look` read of a page, and answers with a module that the engine
//! has compiled. The program goes on in the interpreter meanwhile, so a module costs the thread of
//! the CPU some 20 us instead of 0.5 to 1 ms.
//!
//! The other thread knows nothing of this CPU but what comes with a page. So one of them does the
//! work for all machines of a browser tab, and this CPU can compile a page itself whenever that is
//! better.

use crate::jit::{self, Made, Source};
use crate::pages::{self, SLOTS};

/// So many pages are on their way at most. With more, this thread compiles the next one: the other
/// one has more to do than it can.
const MOST: u32 = 8;
/// ms that a hot page waits for its module, until this thread compiles it
const PATIENCE: f64 = 10.0;

#[repr(C)]
struct Answer {
    id: u32,
    slot: u32,
    made: Made,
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
static mut ANSWER: Answer = Answer { id: 0, slot: 0, made: jit::NOTHING };

/// The page of the slot is another one, or its code changed: its module is of no use any more.
#[inline(always)]
pub unsafe fn forget(slot: usize) {
    WAITS[slot] = 0;
}
pub unsafe fn forget_all() {
    WAITS = [0; SLOTS];
}

/// Is the module of the page on its way?
pub unsafe fn waits(slot: usize) -> bool {
    WAITS[slot] != 0
}

/// A page is hot again, and its module is not there yet. True: this thread compiles it.
pub unsafe fn late(slot: usize) -> bool {
    let late = crate::now() - SINCE[WAITS[slot] as usize & 63] >= PATIENCE;
    if late {
        WAITS[slot] = 0;
    } else {
        (*pages::meta(slot)).hot = 0;
    }
    late
}

/// A page is hot: the other thread compiles it. False: this one has to.
pub unsafe fn ask(slot: usize, va: u64) -> bool {
    if !THERE || OPEN >= MOST {
        return false;
    }
    let src = &mut *(&raw mut jit::SOURCE);
    if jit::look(slot, va, src) {
        LAST = LAST.wrapping_add(1).max(1);
        (src.id, src.slot) = (LAST, slot as u32);
        crate::ahead(src as *const Source as u32, src.len() as u32);
        WAITS[slot] = LAST;
        SINCE[LAST as usize & 63] = crate::now();
        OPEN += 1;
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
        let Answer { id, slot, made } = &*a;
        let slot = *slot as usize;
        if WAITS[slot] == *id {
            WAITS[slot] = 0;
            // what ran meanwhile does not count for the next module
            (*pages::meta(slot)).hot = 0;
            if jit::put(slot, made) {
                jit::entries(slot, &made.starts, made.fp);
            }
        }
    }
}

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
    ANSWER = Answer { id: src.id, slot: src.slot, made: jit::build(src) };
    &raw const ANSWER as u32
}
