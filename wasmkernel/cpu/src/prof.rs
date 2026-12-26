// SPDX-License-Identifier: MIT
//! A build to measure with (`cargo build --release --features prof`): counts every
//! instruction that runs, by its kind and by how it ran. The interpreter counts here; a
//! module of the JIT counts in a memory of its own, which it exports as "p" with a list of
//! its instructions (`test/prof.mjs` reads both and prints the report).

use crate::hot::{self, Uop};
use crate::interp::Op;
use crate::pages::{self, PAGE_JIT, PAGE_SEEN};

/// What the loop of the interpreter ran, by the kinds of `hot`, in a page that: 0 is cold, 1
/// forgot once (half way to its module), 2 has a module. What a handler ran, by `Op`: 3 because
/// the loop does not know it or needed help (a page that is not in the TLB, ...), 4 the entry of
/// a block that its module left to the interpreter.
pub const STATES: usize = 5;
pub const KINDS: usize = 512;

#[repr(C)]
pub struct Prof {
    pub interp: [[u64; KINDS]; STATES],
    /// instructions of the interpreter in the page of a slot
    pub slot: [u32; pages::SLOTS],
    /// pages whose slot was taken for another page, by log2 of these instructions: without
    /// and with a module; the pages and the instructions
    pub gone: [[[u64; 2]; 32]; 2],
    pub name: [u8; 64],
    /// why the modules came back to `turns`: 0 a bail, 1 the budget, 2 the page of the pc is
    /// not in the TLB of code, 3 it has no module, 4 it has one but the instruction is no entry
    /// of it, 5 it has one and the instruction never ran, 6 FPCR; 7: another module goes on
    pub why: [u64; 8],
    /// calls between modules that came back to their caller, by the instructions that ran
    /// until then (the last: 63 and more)
    pub calls: [u64; 64],
}

pub static mut P: Prof = Prof { interp: [[0; KINDS]; STATES], slot: [0; pages::SLOTS], gone: [[[0; 2]; 32]; 2], name: [0; 64], why: [0; 8], calls: [0; 64] };

/// The loop of the interpreter comes to an operation. (When it cannot run it, the handler counts
/// that instruction again.)
#[inline(never)]
pub unsafe fn ran(p: *const Uop, kind: u32) {
    let slot = pages::slot_of(p);
    let flags = (*pages::meta(slot)).flags;
    let state = if flags & PAGE_JIT != 0 { 2 } else { (flags & PAGE_SEEN != 0) as usize };
    P.interp[state][kind as usize & (KINDS - 1)] += 1;
    P.slot[slot] += hot::length(kind as usize) as u32;
}

/// A handler runs an instruction.
pub unsafe fn handler(slot: usize, op: usize, entry: bool) {
    P.interp[3 + entry as usize][op] += 1;
    P.slot[slot] += 1;
}

/// The list of a module: the number of entries and the host address of the page, then per
/// instruction its index in the page, its kind, how it was compiled (1: a call of the
/// function of the interpreter, 2: a call of another function of the CPU), flags (1: starts
/// a block, 2: compiled together with the one before, 4: in a block that is a loop), the
/// bytes of its Wasm code and the instruction.
pub const ENTRY: usize = 12;
pub static mut LIST: [u8; 8 + 1024 * ENTRY] = [0; 8 + 1024 * ENTRY];
/// where the list is in the memory of a module, behind 1024 counters of instructions that
/// ran and 1024 of instructions that were left to the interpreter
pub const LIST_AT: u32 = 16384;

pub unsafe fn begin(page: u32) {
    LIST[..4].copy_from_slice(&0u32.to_le_bytes());
    LIST[4..8].copy_from_slice(&page.to_le_bytes());
}

pub unsafe fn entry(i: usize, kind: u16, mode: u8, flags: u8, bytes: usize, insn: u32) {
    let n = u32::from_le_bytes([LIST[0], LIST[1], LIST[2], LIST[3]]) as usize;
    if n >= 1024 {
        return;
    }
    let e = &mut LIST[8 + n * ENTRY..8 + (n + 1) * ENTRY];
    e[0..2].copy_from_slice(&(i as u16).to_le_bytes());
    e[2..4].copy_from_slice(&kind.to_le_bytes());
    e[4] = mode;
    e[5] = flags;
    e[6..8].copy_from_slice(&(bytes.min(65535) as u16).to_le_bytes());
    e[8..12].copy_from_slice(&insn.to_le_bytes());
    LIST[..4].copy_from_slice(&(n as u32 + 1).to_le_bytes());
}

pub unsafe fn list_len() -> usize {
    8 + u32::from_le_bytes([LIST[0], LIST[1], LIST[2], LIST[3]]) as usize * ENTRY
}

/// a slot gets another page
pub unsafe fn reuse(slot: usize, had_module: bool) {
    let n = P.slot[slot];
    if n != 0 {
        let g = &mut P.gone[had_module as usize][(32 - n.leading_zeros()) as usize & 31];
        g[0] += 1;
        g[1] += n as u64;
        P.slot[slot] = 0;
    }
}

#[no_mangle]
pub unsafe extern "C" fn a64_prof() -> *mut Prof {
    &raw mut P
}

/// Writes to `Prof::name`.
struct Name(usize);
impl core::fmt::Write for Name {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        for &b in s.as_bytes() {
            unsafe {
                if self.0 < P.name.len() {
                    P.name[self.0] = b;
                    self.0 += 1;
                }
            }
        }
        Ok(())
    }
}

/// Writes the name of a kind of `Op` to `Prof::name` and returns its length.
#[no_mangle]
pub unsafe extern "C" fn a64_prof_name(kind: u32) -> u32 {
    use core::fmt::Write;
    let mut w = Name(0);
    if kind <= Op::Udf as u32 {
        let op: Op = core::mem::transmute(kind as u16);
        let _ = write!(w, "{:?}", op);
    }
    w.0 as u32
}

/// The same for a kind of `hot`: a name for each instruction that it runs, with a space behind it.
#[no_mangle]
pub unsafe extern "C" fn a64_prof_kind(kind: u32) -> u32 {
    use core::fmt::Write;
    let mut w = Name(0);
    let _ = w.write_str(hot::names(kind as usize));
    w.0 as u32
}
