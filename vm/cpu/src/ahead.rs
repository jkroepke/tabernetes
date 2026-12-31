// SPDX-License-Identifier: MIT
//! Another thread compiles the pages of this CPU (not with the feature `smp`). It has an instance of
//! this module too, gets what `jit::look` read of a page, and answers with a module that the engine
//! has compiled. The program goes on in the interpreter meanwhile, so a module costs the thread of
//! the CPU some 20 us instead of 0.5 to 1 ms.
//!
//! The other thread knows nothing of this CPU but what comes with a page. So one of them does the
//! work for all machines of a browser tab, and this CPU can compile a page itself whenever that is
//! better.

use crate::jit::{self, Made, Source, FLUSH};
use crate::mmu;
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
/// (3 is `FLUSH`) One module of the modules of many pages, see `join`.
const JOIN: u32 = 4;

#[repr(C)]
struct Answer {
    id: u32,
    slot: u32,
    made: Made,
    /// 0: a module of this page of this machine. 1: one for all machines, and what follows is in it.
    /// 2: there is none. 3: the module with many pages, `made.len` of them.
    kind: u32,
    ran: [u32; 32],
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
        let Answer { id, slot, made, kind, ran } = &*a;
        if *kind == 3 {
            joined(made.len);
            continue;
        }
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
        if *kind == 1 && !jit::adopt(slot, made, ran) {
            (*pm).flags |= PAGE_OWN;
            STAT[3] += 1;
        } else if jit::put(slot, made) {
            FROM[slot] = *id;
            jit::entries(slot, &made.starts, made.fp);
        }
    }
}

/// Joined pages: a jump to another page leaves the instance of a module, and the other one reads the addresses
/// of its memory and tables again. The caches of the processor feel it, too. So when a program has run for a while, the
/// other thread makes one module with the functions of the pages that ran the most, and what goes from one of them to
/// another is a direct call if the cells of the page had that target (`../../host/join.ts`).
///
/// Its functions have numbers from 1 on. A cell has the one of its target beside the slot; 0 is a function in a
/// module of its own.
pub static mut LINKED: [u16; SLOTS] = [0; SLOTS];
/// the number that a page has in the module on its way, 0: none, or it got a new module since then
static mut ASKED: [u16; SLOTS] = [0; SLOTS];
/// the question that gave a page its module, 0: this thread made it
static mut FROM: [u32; SLOTS] = [0; SLOTS];
/// Is such a module on its way?
pub static mut JOINING: bool = false;
/// A page is joined after so many thousand instructions in it. V8 compiles it again for that, 4 to 7 ms of CPU time on an M4, and a
/// large program becomes 2 to 6 % faster. Set by `a64_jit_config(17)`; 0: no joins
pub static mut JOIN_AFTER: u32 = 10_000;
/// when to look again (`jit::STAT[2]`)
pub static mut NEXT_JOIN: u64 = 0;
/// Instructions that ran in a page since it has its module, in units of 1024 (`sample`)
static mut HEAT: [u32; SLOTS] = [0; SLOTS];
/// the last sample
static mut SAMPLED: u64 = 0;
/// joins, pages of the last one
pub static mut JOINS: [u32; 2] = [0; 2];
/// fewer pages gain nothing
const LEAST: u64 = 8;
/// with more pages than that, each costs more, by their number
const CHEAP: u64 = 64;
/// No more pages than that on x86, where larger programs got slower (WordPress 3 %)
const MOST_ON_X86: u64 = 48;
/// a page comes along with so much less
const WARM: u64 = 4;
/// targets of a page that get a direct call
const TARGETS: usize = 16;

/// The page has a new module, one of its own.
pub unsafe fn alone(slot: usize) {
    (LINKED[slot], ASKED[slot], FROM[slot], HEAT[slot]) = (0, 0, 0, 0);
}

/// The CPU stops at this pc because of the time, not because of the program: some 10,000 times in 1 G instructions. All
/// that ran in modules since the last time counts for this page. Modules stop at jumps, so it is the page of the next
/// target: short functions get the instructions before their calls. Nothing else tells which modules run.
#[inline(always)]
pub unsafe fn sample(pc: u64) {
    let ran = (jit::STAT[2] - SAMPLED >> 10) as u32;
    SAMPLED += (ran as u64) << 10;
    let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
    if (*e).tag == pc & !0xfff {
        let heat = &mut HEAT[(*e).slot as usize - 1];
        *heat = heat.saturating_add(ran);
    }
}

/// The kernel gives the same budget all the time (100,000). A loop whose length fits to that would always stop in the same
/// page. So the CPU stops a little earlier, each time by another number of instructions.
#[inline(always)]
pub unsafe fn earlier(budget: i32) -> i32 {
    static mut RANDOM: u32 = 1;
    if budget < 1 << 15 {
        return 0;
    }
    RANDOM = RANDOM.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
    (RANDOM >> 19) as i32
}

/// Asks for one module with the pages that ran the most, if that pays.
#[cold]
#[inline(never)]
pub unsafe fn join() {
    let ran = jit::STAT[2];
    let after = JOIN_AFTER as u64 * 1000;
    // less than a million is for tests: joins again and again, of all pages
    let tests = after < 1_000_000;
    NEXT_JOIN = ran + if tests { after } else { (10 * after).max(ran / 16) };
    if !THERE || JOINING || after == 0 || !jit::CHAIN || cfg!(feature = "prof") {
        return;
    }
    let there = |s: usize| (*pages::meta(s)).key != 0 && (*pages::meta(s)).flags & PAGE_JIT != 0 && FROM[s] != 0;
    let hot = |s: usize| tests || (HEAT[s] as u64) << 10 >= after;
    // Short functions take little time, but the program goes to them all the time. So more pages come along than the ones that pay.
    let warm = |s: usize| tests || (HEAT[s] as u64) << 10 >= after / WARM;
    // Pages of the module, the ones that are new in it, what ran in these, and in others that are not joined. What is in the last
    // join stays: its functions know the numbers of that one only.
    let has = |s: usize| there(s) && (LINKED[s] != 0 || warm(s));
    let (mut n, mut new, mut heat, mut rest) = (0u64, 0u64, 0u64, 0u64);
    for s in (0..SLOTS).filter(|&s| there(s)) {
        n += has(s) as u64;
        if LINKED[s] == 0 {
            new += hot(s) as u64;
            *(if hot(s) { &mut heat } else { &mut rest }) += (HEAT[s] as u64) << 10;
        }
    }
    // All pages are compiled, so the new ones pay for all. The more there are, the less each of them gains. The first join also waits
    // for the pages with 80 % of what runs.
    let price = after * n * n.max(CHEAP) / CHEAP;
    if n < 2 || new == 0 || !tests && (n < LEAST || n > MOST_ON_X86 && !jit::arm_host() || heat < price || JOINS[1] == 0 && heat < 4 * rest) {
        return;
    }
    ASKED = [0; SLOTS];
    let mut k = 0;
    for s in (0..SLOTS).filter(|&s| has(s)) {
        k += 1;
        ASKED[s] = k;
    }
    // id, slot, ask, the number of pages, and for each: slot, question, the number of targets, their slots
    let at = crate::layout::JIT_BUF as *mut u32;
    let mut to = 4;
    for s in (0..SLOTS).filter(|&s| ASKED[s] != 0) {
        let targets = jit::leads_to(s, at.add(to + 3), TARGETS, |t| ASKED[t] != 0);
        (*at.add(to), *at.add(to + 1), *at.add(to + 2)) = (s as u32, FROM[s], targets as u32);
        to += 3 + targets;
    }
    (*at, *at.add(1), *at.add(2), *at.add(3)) = (0, 0, JOIN, k as u32);
    JOINING = true;
    OPEN += 1;
    crate::ahead(at as u32, 4 * to as u32);
}

/// The module is there (n: with so many functions). No module is running now.
unsafe fn joined(n: u32) {
    JOINING = false;
    if n == 0 {
        // the other thread had not all of them any more
        NEXT_JOIN = NEXT_JOIN.max(2 * jit::STAT[2]);
        return;
    }
    JOINS = [JOINS[0] + 1, 0];
    for s in 0..SLOTS {
        let there = (*pages::meta(s)).key != 0 && (*pages::meta(s)).flags & PAGE_JIT != 0;
        // code 1: this function of the module that came with the answer
        if there && ASKED[s] != 0 && crate::jit(1, ASKED[s] as u32, jit::SLOT_BASE + s as u32) != 0 {
            LINKED[s] = ASKED[s];
            JOINS[1] += 1;
        } else if LINKED[s] != 0 {
            // its function knows the numbers of the join before
            LINKED[s] = 0;
            if there {
                pages::drop_page(s);
            }
        }
    }
    mmu::renew();
}

/// answers: modules that this CPU asked for, ones for all machines, none, and the ones that could not be used
pub static mut STAT: [u32; 4] = [0; 4];

/// From the host: there is another thread that compiles (1), or it is gone (0).
#[no_mangle]
pub unsafe extern "C" fn a64_ahead(there: u32) {
    THERE = there != 0;
    OPEN = 0;
    JOINING = false;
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
