// SPDX-License-Identifier: MIT
//! The software TLB and the walk of the page tables of the contract.
//!
//! A TLB is direct mapped by the page number. An entry has one tag per kind
//! of access: the page number if that access is allowed without a walk, else
//! all ones. The check of an access of `size` bytes at `va` is one compare,
//! `tag == (va + size - 1) >> 12` with the entry of `va >> 12`: it fails for
//! another page, for an access that crosses into the next page, for a tagged
//! address (top byte set) and for a write to a page that is not dirty yet.
//! Everything else is the slow path here.
//!
//! There are 13 TLBs (`NCTX`). An address space (asid) gets one on its first use and keeps it until
//! another asid needs it, so a switch flushes nothing.

use crate::layout::*;
use crate::{ACC_EXEC, ACC_READ, ACC_WRITE, INFO};

pub const PTE_PRESENT: u64 = 1 << 0;
pub const PTE_WRITE: u64 = 1 << 1;
pub const PTE_EXEC: u64 = 1 << 2;
pub const PTE_ACCESSED: u64 = 1 << 3;
pub const PTE_DIRTY: u64 = 1 << 4;
pub const PTE_HUGE: u64 = 1 << 5;
pub const PTE_ADDR: u64 = 0x0000_ffff_ffff_f000;

pub const TLB_BITS: u32 = 14;
pub const TLB_SIZE: usize = 1 << TLB_BITS;
pub const TLB_MASK: usize = TLB_SIZE - 1;

/// The entry of a page: the low bits of its number. The kernel puts the stack, the heap and
/// the mappings of a process at random pages, so they rarely share entries; a hash of the
/// number costs a multiplication at every access of a module. The heaps of the threads of
/// glibc do share entries (aligned to 64 MiB, the reach of the index), but folding the upper
/// bits in (a shift and an xor) made pods up to 6 % slower: BENCH.md, eleventh session.
#[inline(always)]
pub fn tlb_index(vpage: u64) -> usize {
    vpage as usize & TLB_MASK
}
const TLB_BYTES: usize = TLB_SIZE * 32;
/// So many address spaces keep their TLBs and their cells of the JIT over a switch
const NCTX: usize = NCTX_1 + ((TLB2_END - TLB2_BASE) as usize) / TLB_BYTES;
const NCTX_1: usize = ((TLB_END - TLB_BASE) as usize) / TLB_BYTES;
const NO_ASID: u32 = !0;
/// How many of them this CPU has, and where the ones from NCTX_1 on are
#[cfg(not(feature = "smp"))]
const PLACES: usize = NCTX;
#[cfg(not(feature = "smp"))]
const TLB2: u32 = TLB2_BASE;
#[cfg(feature = "smp")]
static mut PLACES: usize = NCTX_1;
#[cfg(feature = "smp")]
static mut TLB2: u32 = 0;

/// An access waits for `addend` and not for the compare of a tag, and on arm64 a field at 0
/// is one instruction nearer: so `addend` is the first one.
#[repr(C)]
pub struct TlbEntry {
    /// host address of the page minus the low 32 bits of its virtual address
    pub addend: u32,
    pub pad: u32,
    pub r: u64,
    pub w: u64,
    pub pad2: u64,
}

/// An entry of the TLB for code
#[repr(C)]
pub struct CodeEntry {
    /// the address of the page once the interpreter knows its slot, else NO_TAG
    pub tag: u64,
    /// where the operations of the page are (`pages::ops`)
    pub ops: *mut crate::hot::Uop,
    /// the slot of the page in `pages` + 1, or 0
    pub slot: u32,
    pub x: u64,
    pub addend: u32,
    /// where the interpreter marks the targets of its jumps into the page (`pages::marks`)
    pub marks: *mut u8,
}
/// no address & !0xffc
const NO_TAG: u64 = !0;

struct Ctx {
    asid: u32,
    used: bool,
    /// its TLBs were written once: a pod with few processes does not touch the memory of the others
    filled: bool,
    age: u32,
    /// the one of GROUPS that it is in
    group: usize,
    /// how many cells it makes until it looks for a group (again), below 0, and how many it takes the next time
    made: i32,
    wait: i32,
    /// the last question of its group that it looked at
    answered: u32,
}

static mut CTX: [Ctx; NCTX] = [const { Ctx { asid: NO_ASID, used: false, filled: false, age: 0, group: 0, made: 0, wait: 0, answered: 0 } }; NCTX];

/// Processes that run the same code (the ones of a server that forks) share their cells. They are a group:
/// each page that has a cell of its number is mapped, to the same memory, in all of its address spaces. An address
/// space looks that up in its page tables when it joins, and for a page that is new when it runs the next time
/// (`ASKED`): never in the ones of another, which may have ended without a word. A flush of such a page, or of
/// everything, makes it leave. So an exit of a module has nothing more to check than without groups.
///
/// A list of its pages is work for each cell, so an address space begins one only after many cells, and if
/// others run beside it (`look_for_group`). A program that is alone never has one.
struct Group {
    /// see XGEN
    gen: [u64; 2],
    /// how many address spaces are in it, 0: free
    members: usize,
    /// the pages that have cells of `gen`: a hash of their number, and how many are in LISTS
    code: [u32; CODE_WORDS],
    n: usize,
    /// there is a cell
    cells: bool,
    /// it has a list, and the list has room: others can join. Else `code` alone says which pages have cells
    lists: bool,
    /// cells that were not made because another address space of the group did not say yet that it has the page
    refused: u32,
    /// pages that got no cell for that reason, by the hash of their number, and the last of QUESTIONS (0: none)
    asked: [Asked; ASKED],
    questions: u32,
}
#[derive(Clone, Copy)]
struct Asked {
    /// as in LISTS
    page: u64,
    /// a bit for each address space that has it
    has: u32,
}
const ASKED: usize = 256;
static mut QUESTIONS: u32 = 0;
/// `made` and the group of the current address space
static mut MADE: i32 = 0;
static mut GROUP: *mut Group = &raw mut GROUPS as *mut Group;

/// The current address space has another group, or is another one.
unsafe fn set_group() {
    GROUP = &raw mut GROUPS[CTX[CUR_CTX].group];
    [*XGEN, *LEAF_XGEN] = (*GROUP).gen;
}
const NOTHING: Asked = Asked { page: 0, has: 0 };
const CODE_WORDS: usize = 256;
static mut GROUPS: [Group; NCTX] = [const { Group { gen: [0; 2], members: 0, code: [0; CODE_WORDS], n: 0, cells: false, lists: false, refused: 0, asked: [NOTHING; ASKED], questions: 0 } }; NCTX];
/// Only a machine with one CPU has groups of several address spaces
const SHARES: bool = cfg!(not(feature = "smp"));
/// A hash table for each group: the number of a page and the one of its memory, or 0
static mut LISTS: [[u64; LIST]; if SHARES { NCTX } else { 1 }] = [[0; LIST]; if SHARES { NCTX } else { 1 }];
const LIST: usize = 1024;
const LIST_MAX: usize = LIST / 4 * 3;
/// An address space looks for a group after so many cells: most processes of a script end before, and so do
/// the ones that a server starts for a short connection
static mut WAIT: i32 = 16384;
/// So many cells are refused until the address space that lacks a page has to leave, and if it did not run
/// for so many switches: most of these have ended
const REFUSE: u32 = 4096;
/// it looks again at least after so many cells
const WAIT_MAX: i32 = 1 << 20;

/// how many cells it makes until it looks for a group with a list that is new
unsafe fn soon(i: usize) {
    CTX[i].wait = WAIT;
    CTX[i].made = -(WAIT / 8);
    if i == CUR_CTX {
        MADE = CTX[i].made;
    }
}
const REFUSE_IDLE: u32 = 64;
const IDLE: u32 = 12;

unsafe fn idle(i: usize) -> bool {
    CLOCK.wrapping_sub(CTX[i].age) > IDLE
}
/// how often an address space joined a group
pub static mut JOINED: u32 = 0;
/// see `cell_for`
static mut NEVER: u64 = 0;

/// The cells of the JIT have the address where an exit of a module went the last time, and
/// they are valid as long as that address has the same module: in this address space, and
/// until something that the code TLB said is no more true, a page of code with a module
/// changed, or FPCR did. Each such state has a number of its own in XGEN, and a cell has its
/// address xor that number, so that one compare is the check of all of it.
///
/// A program can jump to any 64 bits. So the number has 64 bits that it can't know: a small one
/// in the upper bits, as until 2026-12-28, made `n << 48` fit an empty cell and an address with a
/// tag an old one. LEAF_XGEN is the same for the cells of calls (`jit::inline_helper`): no exit takes
/// one of these for its own.
pub const XGEN: *mut u64 = XGEN_AT as *mut u64;
const LEAF_XGEN: *mut u64 = LEAF_XGEN_AT as *mut u64;
static mut RANDOM: u64 = 0;

/// SplitMix64, with what the program did so far and once the clock
unsafe fn random() -> u64 {
    RANDOM = (RANDOM ^ INFO.icount.rotate_left(32)).wrapping_add(0x9e37_79b9_7f4a_7c15);
    let z = (RANDOM ^ RANDOM >> 30).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    let z = (z ^ z >> 27).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ z >> 31
}

/// The cells of a group are not valid any more.
unsafe fn renumber(g: usize) {
    let group = &mut GROUPS[g];
    group.gen = [random(), random()];
    group.code = [0; CODE_WORDS];
    if group.n != 0 && SHARES {
        LISTS[g] = [0; LIST];
    }
    group.n = 0;
    group.cells = false;
    group.refused = 0;
    if group.questions != 0 {
        group.asked = [NOTHING; ASKED];
        group.questions = 0;
    }
    set_group();
}

/// The cells of an address space are not valid any more: it leaves the others of its group.
unsafe fn new_gen(i: usize) {
    let g = CTX[i].group;
    if GROUPS[g].members > 1 {
        GROUPS[g].members -= 1;
        for a in &mut GROUPS[g].asked {
            a.has &= !(1 << i);
        }
        // (there are as many groups as address spaces)
        let free = (0..NCTX).find(|&g| GROUPS[g].members == 0).unwrap_or(0);
        GROUPS[free].members = 1;
        CTX[i].group = free;
        GROUPS[free].lists = true;
        soon(i);
    }
    renumber(CTX[i].group);
}

/// The address spaces look for a group after `cells` (tests).
pub unsafe fn wait(cells: i32) {
    WAIT = cells;
    for ctx in &mut CTX {
        ctx.made = -cells;
        ctx.wait = cells;
    }
    MADE = -cells;
}

/// No cell of the JIT is valid any more.
pub unsafe fn renew() {
    for g in 0..NCTX {
        if GROUPS[g].cells {
            renumber(g);
        }
    }
}

/// A cell for this address is made: the one of an exit, or of a call with the function in its place. Its page is
/// in the TLB for code. If another process of the group lacks the page, the cell gets what fits no jump: it is good for
/// this one, and the next one asks again.
#[inline(always)]
pub unsafe fn cell_for(pc: u64, leaf: bool) -> u64 {
    let vpage = pc >> 12;
    if SHARES {
        MADE += 1;
        if MADE >= 0 {
            look_for_group();
        }
        if (*GROUP).lists && !on_list(CTX[CUR_CTX].group, vpage) && !enlist(vpage) {
            return pc ^ NEVER;
        }
    }
    let (w, bit) = code_bit(vpage);
    (*GROUP).cells = true;
    (*GROUP).code[w] |= bit;
    pc ^ if leaf { *LEAF_XGEN } else { *XGEN }
}

/// Is this a cell that is valid now, in any address space? The numbers are random, and an address of a program has
/// 48 bits.
pub unsafe fn valid(cell: u64) -> bool {
    (0..NCTX).any(|g| GROUPS[g].cells && (cell ^ GROUPS[g].gen[0]) >> 48 == 0)
}

/// Where a page is in the list of a group, or the free place for it
#[inline(always)]
unsafe fn place(g: usize, vpage: u64) -> *mut u64 {
    let list = &raw mut LISTS[g] as *mut u64;
    let mut h = (vpage as u32).wrapping_mul(0x9e37_79b1) as usize >> 22;
    loop {
        let e = list.add(h);
        if *e == 0 || *e >> 20 == vpage {
            return e;
        }
        h = (h + 1) & (LIST - 1);
    }
}

/// Can the page have cells of the group, which has a list?
#[inline(never)]
unsafe fn on_list(g: usize, vpage: u64) -> bool {
    *place(g, vpage) != 0
}

/// The page gets its first cell: all address spaces of the group must have it, or it gets none.
#[inline(never)]
unsafe fn enlist(vpage: u64) -> bool {
    let g = CTX[CUR_CTX].group;
    let Some(page) = mapped(PGD, vpage) else {
        return false;
    };
    let entry = vpage << 20 | page as u64 >> 12;
    let group = &mut GROUPS[g];
    if group.members > 1 {
        let a = &mut group.asked[asked_at(vpage)];
        if a.page != entry {
            *a = Asked { page: entry, has: 0 };
            QUESTIONS = QUESTIONS.wrapping_add(1).max(1);
            group.questions = QUESTIONS;
        }
        a.has |= 1 << CUR_CTX;
        let has = a.has;
        let full = group.n == LIST_MAX;
        for i in 0..NCTX {
            if i != CUR_CTX && CTX[i].group == g && (full || has & 1 << i == 0) {
                GROUPS[g].refused += 1;
                if !full && GROUPS[g].refused < if idle(i) { REFUSE_IDLE } else { REFUSE } {
                    return false;
                }
                new_gen(i);
            }
        }
    }
    let group = &mut GROUPS[g];
    group.refused = 0;
    if group.n == LIST_MAX {
        group.lists = false;
    } else {
        *place(g, vpage) = entry;
        group.n += 1;
    }
    true
}

/// The current address space looks which of the pages it has that the others asked for.
unsafe fn answer() {
    let g = CTX[CUR_CTX].group;
    if GROUPS[g].members > 1 && GROUPS[g].questions != CTX[CUR_CTX].answered {
        CTX[CUR_CTX].answered = GROUPS[g].questions;
        for a in &mut GROUPS[g].asked {
            if a.page != 0 && a.has & 1 << CUR_CTX == 0 && has_page(a.page) {
                a.has |= 1 << CUR_CTX;
            }
        }
    }
}

fn asked_at(vpage: u64) -> usize {
    (vpage as u32).wrapping_mul(0x9e37_79b1) as usize >> 24
}

/// Has the current address space this page of a list, in the same memory?
unsafe fn has_page(e: u64) -> bool {
    mapped(PGD, e >> 20) == Some((e as u32) << 12)
}

/// Is there a group with the code of the current address space, which is alone?
#[inline(never)]
unsafe fn look_for_group() {
    let wait = CTX[CUR_CTX].wait;
    let own = CTX[CUR_CTX].group;
    MADE = -wait;
    if GROUPS[own].members > 1 {
        return;
    }
    if !GROUPS[own].lists {
        // (one with too many pages comes here again and again, but not often)
        if (0..NCTX).any(|i| i != CUR_CTX && CTX[i].used && !idle(i)) {
            GROUPS[own].lists = true;
            renumber(own);
            soon(CUR_CTX);
        } else {
            CTX[CUR_CTX].wait = wait.saturating_mul(2).min(WAIT_MAX);
        }
        return;
    }
    let mut others = false;
    for g in 0..NCTX {
        if g == own || GROUPS[g].members == 0 || !GROUPS[g].lists || GROUPS[g].n < 32 || !(0..NCTX).any(|i| CTX[i].group == g && !idle(i)) {
            continue;
        }
        let (mut seen, mut same) = (0, 0);
        for e in LISTS[g] {
            if e != 0 {
                seen += 1;
                same += has_page(e) as usize;
                // another program
                if seen == 16 && same < 8 {
                    break;
                }
            }
        }
        if same < GROUPS[g].n / 4 * 3 {
            others = true;
            continue;
        }
        if same < GROUPS[g].n {
            // The group begins again, with the pages that all of them have
            renumber(g);
        }
        GROUPS[own].members = 0;
        renumber(own);
        GROUPS[g].members += 1;
        JOINED = JOINED.wrapping_add(1);
        CTX[CUR_CTX].group = g;
        CTX[CUR_CTX].answered = 0;
        set_group();
        return;
    }
    // The lists of other programs were read for nothing: not so often
    if others {
        CTX[CUR_CTX].wait = wait.saturating_mul(2).min(WAIT_MAX);
    }
}

/// The memory of a page of code in an address space, as `walk` finds it for a jump
unsafe fn mapped(pgd: u32, vpage: u64) -> Option<u32> {
    let (pte_p, pte, page) = leaf(pgd, vpage << 12)?;
    if pte & PTE_EXEC == 0 {
        return None;
    }
    if pte & PTE_ACCESSED == 0 {
        *pte_p = pte | PTE_ACCESSED;
    }
    Some(page)
}

fn code_bit(vpage: u64) -> (usize, u32) {
    let h = (vpage as u32).wrapping_mul(0x9e37_79b1) >> 19;
    ((h >> 5) as usize, 1 << (h & 31))
}
static mut CLOCK: u32 = 0;
static mut CUR_CTX: usize = 0;
static mut PGD: u32 = 0;
/// the TLB of the current address space
pub const TLB: *mut *mut TlbEntry = TLB_AT as *mut *mut TlbEntry;
/// crossing accesses are assembled here
static mut BOUNCE: [u64; 8] = [0; 8];

/// the TLB of the code of the current address space. Code has its own so that a page of code
/// and a page of data never fight for an entry.
pub const XTLB: *mut *mut CodeEntry = XTLB_AT as *mut *mut CodeEntry;
pub const XTLB_SIZE: usize = 1024;
pub const XTLB_MASK: usize = XTLB_SIZE - 1;

#[inline(always)]
fn ctx_xtlb(i: usize) -> *mut CodeEntry {
    (XTLB_BASE as usize + i * XTLB_SIZE * 32) as *mut CodeEntry
}

#[inline(always)]
fn ctx_tlb(i: usize) -> *mut TlbEntry {
    let (base, n) = if i < NCTX_1 { (TLB_BASE, i) } else { (unsafe { TLB2 }, i - NCTX_1) };
    (base as usize + n * TLB_BYTES) as *mut TlbEntry
}

/// Slots of pages of code were given up: the entries of the code TLBs forget theirs. An
/// entry has a slot only while that is the slot of its page (JIT code relies on it).
pub unsafe fn forget_slots() {
    // (the others have no entries, and their memory may never have been touched)
    for c in (0..NCTX).filter(|&c| CTX[c].used) {
        for i in 0..XTLB_SIZE {
            let e = ctx_xtlb(c).add(i);
            (*e).slot = 0;
            (*e).tag = NO_TAG;
        }
    }
}

/// Which parts of the TLBs of an address space have entries: a bit for each PART of them, first
/// the ones for data. A flush writes only these: a program uses a few areas of its address
/// space, and all entries together are 544 KiB.
const PART: usize = 32;
const DATA_PARTS: usize = TLB_SIZE / PART;
static mut USED: [[u32; (DATA_PARTS + XTLB_SIZE / PART).div_ceil(32)]; NCTX] = [[0; (DATA_PARTS + XTLB_SIZE / PART).div_ceil(32)]; NCTX];

#[inline(always)]
unsafe fn uses(part: usize) {
    USED[CUR_CTX][part / 32] |= 1 << (part % 32);
}

unsafe fn flush_ctx(i: usize) {
    if CTX[i].used {
        for (w, bits) in USED[i].iter_mut().enumerate() {
            while *bits != 0 {
                let part = w * 32 + bits.trailing_zeros() as usize;
                *bits &= *bits - 1;
                let at = if part < DATA_PARTS { ctx_tlb(i).add(part * PART) as *mut u8 } else { ctx_xtlb(i).add((part - DATA_PARTS) * PART) as *mut u8 };
                core::ptr::write_bytes(at, 0xff, PART * 32);
            }
        }
        CTX[i].used = false;
        CTX[i].made = -WAIT;
        CTX[i].wait = WAIT;
        if i == CUR_CTX {
            MADE = -WAIT;
        }
        new_gen(i);
        GROUPS[CTX[i].group].lists = false;
    }
}

unsafe fn fill_ctx(i: usize) {
    if !CTX[i].filled {
        CTX[i].filled = true;
        core::ptr::write_bytes(ctx_tlb(i) as *mut u8, 0xff, TLB_BYTES);
        core::ptr::write_bytes(ctx_xtlb(i) as *mut u8, 0xff, XTLB_SIZE * 32);
    }
}

pub unsafe fn init() {
    RANDOM = crate::now().to_bits();
    // CPU 0 has the shared code where the others have their last TLBs. It takes those of the last CPU, which
    // few machines have (the memory of the kernel begins behind all MAX_CPUS)
    #[cfg(feature = "smp")]
    {
        let (n, last) = (crate::smp::number(), crate::smp::MAX_CPUS - 1);
        TLB2 = if n == 0 { last * CPU_SIZE + SHARE } else { TLB2_BASE };
        PLACES = if n == last { NCTX_1 } else { NCTX };
    }
    for i in 0..NCTX {
        USED[i].fill(0);
        CTX[i].used = false;
        CTX[i].filled = false;
        CTX[i].asid = NO_ASID;
        CTX[i].group = i;
        CTX[i].made = -WAIT;
        CTX[i].wait = WAIT;
        GROUPS[i].members = 1;
        GROUPS[i].lists = false;
        renumber(i);
    }
    NEVER = random();
    fill_ctx(0);
    // no asid has a TLB yet, not even 0: set_space tells the other CPUs about the first one, too
    CUR_CTX = 0;
    *TLB = ctx_tlb(0);
    *XTLB = ctx_xtlb(0);
    MADE = -WAIT;
    set_group();
    PGD = 0;
}

pub unsafe fn set_space(pgd: u32, asid: u32) {
    PGD = pgd;
    CLOCK = CLOCK.wrapping_add(1);
    if CTX[CUR_CTX].asid == asid {
        CTX[CUR_CTX].age = CLOCK;
        return;
    }
    let mut best = 0;
    let mut found = false;
    for i in 0..PLACES {
        if CTX[i].asid == asid {
            best = i;
            found = true;
            break;
        }
        // the first one without entries (the kernel flushes the ones of a process that ends), or the oldest
        if CTX[best].used && (!CTX[i].used || CLOCK.wrapping_sub(CTX[i].age) > CLOCK.wrapping_sub(CTX[best].age)) {
            best = i;
        }
    }
    if !found {
        flush_ctx(best);
        fill_ctx(best);
        #[cfg(feature = "smp")]
        {
            crate::smp::asid_gone(CTX[best].asid);
            crate::smp::asid_loaded(asid);
        }
        CTX[best].asid = asid;
    }
    CTX[best].age = CLOCK;
    CTX[CUR_CTX].made = MADE;
    CUR_CTX = best;
    MADE = CTX[best].made;
    *TLB = ctx_tlb(best);
    *XTLB = ctx_xtlb(best);
    set_group();
    if SHARES {
        answer();
    }
}

pub unsafe fn flush_all() {
    for i in 0..NCTX {
        flush_ctx(i);
    }
}

pub unsafe fn flush_asid(asid: u32) {
    for i in 0..NCTX {
        if CTX[i].asid == asid {
            flush_ctx(i);
        }
    }
}

pub unsafe fn flush_range(asid: u32, start: u64, end: u64) {
    for i in 0..NCTX {
        if CTX[i].asid != asid || !CTX[i].used {
            continue;
        }
        let first = start >> 12;
        let last = end.wrapping_add(0xfff) >> 12;
        if last.wrapping_sub(first) > 512 {
            flush_ctx(i);
            continue;
        }
        let tlb = ctx_tlb(i);
        let mut p = first;
        while p < last {
            let e = tlb.add(tlb_index(p));
            (*e).r = !0;
            (*e).w = !0;
            let e = ctx_xtlb(i).add(p as usize & XTLB_MASK);
            (*e).x = !0;
            (*e).tag = NO_TAG;
            let (w, bit) = code_bit(p);
            let g = CTX[i].group;
            if GROUPS[g].code[w] & bit != 0 && (!GROUPS[g].lists || on_list(g, p)) {
                new_gen(i);
            } else if GROUPS[g].questions != 0 {
                let a = &mut GROUPS[g].asked[asked_at(p)];
                if a.page >> 20 == p {
                    a.has &= !(1 << i);
                }
            }
            p += 1;
        }
    }
}

#[cold]
unsafe fn fault(va: u64, access: u32) -> u32 {
    INFO.addr = va;
    INFO.access = access;
    0
}

/// The entry of the page tables for `va` (no tag, bits 63..48 are 0): where it is, the entry, the address of the page
#[inline(always)]
unsafe fn leaf(pgd: u32, va: u64) -> Option<(*mut u64, u64, u32)> {
    let mut table = pgd as u64;
    let mut shift = 39;
    loop {
        let pte_p = (table as u32 + (((va >> shift) & 511) as u32) * 8) as *mut u64;
        let pte = *pte_p;
        if pte & PTE_PRESENT == 0 {
            return None;
        }
        if shift == 12 {
            return Some((pte_p, pte, (pte & PTE_ADDR) as u32));
        }
        if shift == 21 && pte & PTE_HUGE != 0 {
            return Some((pte_p, pte, ((pte & PTE_ADDR & !0x1f_ffff) | (va & 0x1f_f000)) as u32));
        }
        table = pte & PTE_ADDR;
        shift -= 9;
    }
}

/// Walks the tables for the page of `va` (no tag, bits 63..48 are 0), sets
/// ACCESSED and DIRTY, fills the TLB entry. Returns the entry (of code: a CodeEntry, only to
/// compare with null) or null.
#[inline(never)]
unsafe fn walk(va: u64, access: u32) -> *mut TlbEntry {
    let Some((pte_p, mut pte, page)) = leaf(PGD, va) else {
        return core::ptr::null_mut();
    };
    let mut want = PTE_ACCESSED;
    if access == ACC_WRITE {
        if pte & PTE_WRITE == 0 {
            return core::ptr::null_mut();
        }
        want |= PTE_DIRTY;
    } else if access == ACC_EXEC && pte & PTE_EXEC == 0 {
        return core::ptr::null_mut();
    }
    if pte & want != want {
        // another CPU or the kernel may change the entry now
        #[cfg(feature = "smp")]
        if crate::smp::cas(pte_p as u32, 3, pte, pte | want) != pte {
            return walk(va, access);
        }
        pte |= want;
        #[cfg(not(feature = "smp"))]
        {
            *pte_p = pte;
        }
    }
    let vpage = va >> 12;
    CTX[CUR_CTX].used = true;
    if access == ACC_EXEC {
        let e = (*XTLB).add(vpage as usize & XTLB_MASK);
        uses(DATA_PARTS + (vpage as usize & XTLB_MASK) / PART);
        (*e).x = vpage;
        (*e).addend = page.wrapping_sub((va as u32) & !0xfff);
        (*e).slot = 0;
        (*e).tag = NO_TAG;
        return e as *mut TlbEntry;
    }
    let e = (*TLB).add(tlb_index(vpage));
    uses(tlb_index(vpage) / PART);
    (*e).r = vpage;
    (*e).w = if pte & (PTE_WRITE | PTE_DIRTY) == (PTE_WRITE | PTE_DIRTY) { vpage } else { !0 };
    (*e).addend = page.wrapping_sub((va as u32) & !0xfff);
    e
}

/// Host address of `va` for an access inside one page, or 0 (fault recorded).
#[inline(always)]
unsafe fn translate(va: u64, access: u32) -> u32 {
    let vpage = va >> 12;
    let mut e = (*TLB).add(tlb_index(vpage));
    let tag = if access == ACC_READ { (*e).r } else { (*e).w };
    if tag != vpage {
        if va >> 48 != 0 {
            return fault(va, access);
        }
        e = walk(va, access);
        if e.is_null() {
            return fault(va, access);
        }
    }
    (va as u32).wrapping_add((*e).addend)
}

/// The top byte of a data address is ignored.
#[inline(always)]
fn untag(va: u64) -> u64 {
    va & 0x00ff_ffff_ffff_ffff
}

/// Slow path of a read of `size` bytes (at most 64): the host address of the
/// data (maybe a copy), or 0 after a fault.
#[inline(never)]
pub unsafe fn slow_r(va: u64, size: u32) -> u32 {
    let va = untag(va);
    let in_page = 0x1000 - (va as u32 & 0xfff);
    let h = translate(va, ACC_READ);
    if h == 0 || size <= in_page {
        return h;
    }
    let h2 = translate((va & !0xfff).wrapping_add(0x1000), ACC_READ);
    if h2 == 0 {
        return 0;
    }
    let b = &raw mut BOUNCE as *mut u8;
    core::ptr::copy_nonoverlapping(h as *const u8, b, in_page as usize);
    core::ptr::copy_nonoverlapping(h2 as *const u8, b.add(in_page as usize), (size - in_page) as usize);
    b as u32
}

/// Slow path of a write: the host address to write to (inside one page), or
/// the bounce buffer for a write that crosses a page (call `commit_w` after
/// it), or 0 after a fault. Both pages are checked before anything is written.
#[inline(never)]
pub unsafe fn slow_w(va: u64, size: u32) -> u32 {
    let va = untag(va);
    let in_page = 0x1000 - (va as u32 & 0xfff);
    let h = translate(va, ACC_WRITE);
    if h == 0 || size <= in_page {
        return h;
    }
    let h2 = translate((va & !0xfff).wrapping_add(0x1000), ACC_WRITE);
    if h2 == 0 {
        return 0;
    }
    CROSS = [h, h2, in_page, size];
    &raw mut BOUNCE as u32
}

static mut CROSS: [u32; 4] = [0; 4];

#[inline(always)]
pub unsafe fn is_bounce(h: u32) -> bool {
    h == &raw mut BOUNCE as u32
}

#[inline(never)]
pub unsafe fn commit_w() {
    let [h, h2, in_page, size] = CROSS;
    let b = &raw const BOUNCE as *const u8;
    core::ptr::copy_nonoverlapping(b, h as *mut u8, in_page as usize);
    core::ptr::copy_nonoverlapping(b.add(in_page as usize), h2 as *mut u8, (size - in_page) as usize);
}

/// An address of a program with a tag in the top byte, and nothing else above bit 47
#[inline(always)]
pub fn tag_only(va: u64) -> bool {
    va >> 56 != 0 && (va >> 48) as u8 == 0
}

/// The entry of the code TLB for a jump of a module, which must not fault here: null if there is no such page.
#[inline(always)]
pub unsafe fn code_entry(pc: u64) -> *mut CodeEntry {
    let vpage = pc >> 12;
    let e = (*XTLB).add(vpage as usize & XTLB_MASK);
    if (*e).x == vpage {
        return e;
    }
    if pc >> 48 != 0 {
        return core::ptr::null_mut();
    }
    walk(pc, ACC_EXEC) as *mut CodeEntry
}

/// The addend of the code page of `pc` (host address = low 32 bits of the
/// virtual address + addend), or None after a fault or for a pc with a tag
/// (`tag_only`), which the caller takes off.
#[inline(always)]
pub unsafe fn exec_page(pc: u64) -> Option<u32> {
    let vpage = pc >> 12;
    let e = (*XTLB).add(vpage as usize & XTLB_MASK);
    if (*e).x != vpage {
        if pc >> 48 != 0 {
            if !tag_only(pc) {
                fault(pc, ACC_EXEC);
            }
            return None;
        }
        if walk(pc, ACC_EXEC).is_null() {
            fault(pc, ACC_EXEC);
            return None;
        }
    }
    Some((*e).addend)
}
