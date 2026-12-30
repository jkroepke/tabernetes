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
    /// see XGEN
    gen: [u64; 2],
    /// pages (a hash of their number) that have cells of `gen`
    code: [u32; CODE_WORDS],
}
const CODE_WORDS: usize = 256;

static mut CTX: [Ctx; NCTX] = [const { Ctx { asid: NO_ASID, used: false, filled: false, age: 0, gen: [0; 2], code: [0; CODE_WORDS] } }; NCTX];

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

unsafe fn new_gen(i: usize) {
    CTX[i].gen = [random(), random()];
    CTX[i].code = [0; CODE_WORDS];
    [*XGEN, *LEAF_XGEN] = CTX[CUR_CTX].gen;
}

/// No cell of the JIT is valid any more.
pub unsafe fn renew() {
    for i in 0..NCTX {
        // (one without entries has no cells: `cell_for` comes after a walk)
        if CTX[i].used {
            new_gen(i);
        }
    }
}

/// A cell for this address is made: the one of an exit, or of a call with the function in its place.
pub unsafe fn cell_for(pc: u64, leaf: bool) -> u64 {
    let (w, bit) = code_bit(pc >> 12);
    CTX[CUR_CTX].code[w] |= bit;
    pc ^ if leaf { *LEAF_XGEN } else { *XGEN }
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
    let e = XTLB_BASE as *mut CodeEntry;
    for i in 0..NCTX * XTLB_SIZE {
        (*e.add(i)).slot = 0;
        (*e.add(i)).tag = NO_TAG;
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
        new_gen(i);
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
        new_gen(i);
    }
    fill_ctx(0);
    // no asid has a TLB yet, not even 0: set_space tells the other CPUs about the first one, too
    CUR_CTX = 0;
    *TLB = ctx_tlb(0);
    *XTLB = ctx_xtlb(0);
    [*XGEN, *LEAF_XGEN] = CTX[0].gen;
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
    CUR_CTX = best;
    *TLB = ctx_tlb(best);
    *XTLB = ctx_xtlb(best);
    [*XGEN, *LEAF_XGEN] = CTX[best].gen;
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
            if CTX[i].code[w] & bit != 0 {
                new_gen(i);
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

/// Walks the tables for the page of `va` (no tag, bits 63..48 are 0), sets
/// ACCESSED and DIRTY, fills the TLB entry. Returns the entry (of code: a CodeEntry, only to
/// compare with null) or null.
#[inline(never)]
unsafe fn walk(va: u64, access: u32) -> *mut TlbEntry {
    let mut table = PGD as u64;
    let mut shift = 39;
    let mut pte_p;
    let mut pte;
    let page;
    loop {
        pte_p = (table as u32 + (((va >> shift) & 511) as u32) * 8) as *mut u64;
        pte = *pte_p;
        if pte & PTE_PRESENT == 0 {
            return core::ptr::null_mut();
        }
        if shift == 12 {
            page = (pte & PTE_ADDR) as u32;
            break;
        }
        if shift == 21 && pte & PTE_HUGE != 0 {
            page = ((pte & PTE_ADDR & !0x1f_ffff) | (va & 0x1f_f000)) as u32;
            break;
        }
        table = pte & PTE_ADDR;
        shift -= 9;
    }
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
