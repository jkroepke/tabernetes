// SPDX-License-Identifier: MIT
//! The JIT: one wasm module per physical page of code, made of the basic blocks that the
//! interpreter saw run. A block reads a guest register from memory at its first use and
//! writes it through, a memory access checks the TLB inline with one compare, and whatever
//! is not the fast path leaves the module ("bail"): the interpreter runs that instruction.
//!
//!   f(regs, pc, budget, depth) -> budget left
//!
//! A module calls the module of the next page itself. The pc is a parameter there and is
//! only stored where the interpreter or a caller needs it, and the flags are left in FLAGS
//! as the operands of the last operation that set them. The registers are always at REGS, so
//! their addresses are constants in the code.

use core::mem::offset_of;

use crate::fp;
use crate::hot;
use crate::interp::{decode, Op};
use crate::layout::*;
use crate::mmu;
use crate::pages::{self, PAGE_FLUSH, PAGE_FP, PAGE_FZ};

#[path = "jit_crypto.rs"]
mod crypto_code;
#[path = "jit_simd.rs"]
mod simd_code;

/// What a module is worth, in instructions that the interpreter runs: so many for any module, and so
/// many more for each instruction in it. `init` sets it, unless the host has done so before.
pub static mut PRICE: [u32; 2] = [0, 0];
/// The engine takes time for each byte of a module, on this thread and more on others, and an
/// instruction that is still interpreted takes 1.7 ns longer on an M4 and 2.1 ns on a Ryzen: "The
/// price of a module" in ../AGENTS.md.
pub fn host_price() -> [u32; 2] {
    if arm_host() {
        [32_768, 560]
    } else {
        [104_000, 960]
    }
}
/// A page is compiled when the interpreter ran so many of its instructions, and `n` of them get
/// into the module.
pub unsafe fn price(n: u32) -> u32 {
    PRICE[0] + PRICE[1] * n
}
/// So many modules of a page count for the price of the next one if that one gets a new entry (`entries`).
const MADE_BEFORE: u32 = 2;
/// The first look at a page
pub unsafe fn first() -> u32 {
    (price(0) / 4).max(1)
}
/// 0 / 0 is a NaN with the sign bit on x86 and without it on Arm, and the engines hand it on.
fn arm_host() -> bool {
    let zero = core::hint::black_box(0f64);
    (zero / zero).is_sign_positive()
}
/// A call of a function of at most this many instructions without a jump (with its RET)
/// is compiled as these instructions, 0: never
pub static mut INLINE: u32 = LEAF;
pub const LEAF: u32 = 8;
/// Where the calls through a register (BLR) went that the interpreter ran: where its
/// operation is (`pages::ops`) and the address of its target.
pub static mut CALLS: [(u32, u64); NCALLS] = [(0, 0); NCALLS];
pub const NCALLS: usize = 1024;
pub static mut ENABLED: bool = true;
/// compile a page at its first entry, all of it (for tests)
pub static mut FORCE: bool = false;
/// 1: f64x2.relaxed_madd exists and is fused
pub static mut FUSED: u32 = 0;
/// does the host have relaxed SIMD: i8x16.relaxed_swizzle is one instruction of x86 instead of two
static mut RELAXED: bool = false;
/// i64.mul_wide_u and i64.mul_wide_s: Firefox 155 has them, Chrome 162 and Safari 27 not
pub static mut WIDE: bool = false;
/// AES, SHA and PMULL as code of the module, not as calls
pub static mut CRYPTO: bool = true;
/// the vector instructions of `jit_simd.rs` as code of the module, not as calls
pub static mut VECTORS: bool = true;
/// one check for the results of several float instructions (`Window`)
pub static mut WINDOWS: bool = true;
/// set by a module that left at an instruction that the interpreter must run
pub static mut BAIL: u32 = 0;
/// so many instructions of a window run again behind the bail (`Window`)
pub static mut REPEAT: u32 = 0;
/// A module that bails takes this off the budget that it returns: no module goes on
/// then, and none has to look at BAIL.
const BAILED: u32 = 0x4000_0000;
/// calls of modules, bails, instructions that ran in modules
pub static mut STAT: [u64; 3] = [0; 3];
/// how many modules it made, and their bytes
pub static mut MODULES: [u32; 2] = [0; 2];
/// a module calls the module of the page that a call of the program goes to
pub static mut CHAIN: bool = false;
/// and it goes on in the module of the page that a jump goes to (a tail call)
pub static mut TAIL: bool = false;
/// the last instructions that were not compiled (to see what is missing)
pub static mut UNSUP: [u32; 64] = [0; 64];
static mut UNSUP_N: usize = 0;
/// the FPCR of the modules that ran last
pub static mut FPCR: u32 = 0;
pub static mut DBG: [u32; 10] = [0; 10];
/// what the modules do, counted (to measure): see `cnt`
pub static mut CNT: [u64; 20] = [0; 20];
pub static mut COUNT: bool = false;
/// `a64_jit_config(5, 0)`: the dispatch of a module is a table over all instructions
/// between its first and its last block again, without a map
pub static mut DENSE: bool = true;
#[cfg(not(feature = "smp"))]
const MAPS: usize = ((JIT_BUF - BLOCK_MAPS) / 1024) as usize;
/// the hash of a map of BLOCK_MAPS (0: free), how many are not free, and the map of the module of
/// each page + 1
#[cfg(not(feature = "smp"))]
static mut MAP_KEY: [u32; MAPS] = [0; MAPS];
#[cfg(not(feature = "smp"))]
static mut MAPS_USED: usize = 0;
#[cfg(not(feature = "smp"))]
static mut MAP_OF: [u16; pages::SLOTS] = [0; pages::SLOTS];
#[cfg(feature = "smp")]
use crate::share::BLOCK_MAPS as MAPS_AT;
#[cfg(not(feature = "smp"))]
use crate::layout::BLOCK_MAPS as MAPS_AT;
/// The map of a module: for each instruction of the page the number of the block that it starts,
/// or how many blocks there are. And its hash.
fn map(starts: &[u32; 32]) -> ([u8; 1024], u32) {
    let mut m = [starts.iter().map(|w| w.count_ones()).sum::<u32>() as u8; 1024];
    let (mut k, mut h) = (0u8, 0x811c_9dc5u32);
    for i in 0..1024 {
        if bit(starts, i) {
            m[i] = k;
            k = k.wrapping_add(1);
        }
        h = (h ^ m[i] as u32).wrapping_mul(0x0100_0193);
    }
    (m, h | 1)
}
/// Where the map of a module goes. Modules with the same blocks share a map, and a map is found by
/// what is in it, so the bytes of a module do not depend on which modules came before it (as far as
/// the maps have room). None: no room, or more than 255 blocks.
#[allow(unused_variables)]
unsafe fn block_map(src: &Source, starts: &[u32; 32], n: usize) -> Option<usize> {
    if !DENSE || n > 255 {
        return None;
    }
    let (m, h) = map(starts);
    #[cfg(feature = "smp")]
    return crate::share::block_map(&m, h);
    #[cfg(not(feature = "smp"))]
    map_place(&raw const src.maps as *const u32, MAPS, h, |_| true)
}
/// The place of a map with the hash `h` among `n` ones, or a free one for it.
pub unsafe fn map_place(keys: *const u32, n: usize, h: u32, same: impl Fn(usize) -> bool) -> Option<usize> {
    let mut free = None;
    // 64 tries: with 8, one module of 20 of a first start of MySQL found no map while a
    // third of the maps was free
    for t in 0..64 {
        let s = (h as usize).wrapping_add(t * 61) % n;
        if *keys.add(s) == h && same(s) {
            return Some(s);
        }
        if *keys.add(s) == 0 && free.is_none() {
            free = Some(s);
        }
    }
    free
}
/// Frees the maps of the modules that are gone, when most of them are used. A page is compiled by
/// the interpreter, when no module runs.
#[cfg(not(feature = "smp"))]
unsafe fn free_maps() {
    if MAPS_USED < MAPS / 4 * 3 {
        return;
    }
    let mut used = [false; MAPS];
    for s in 0..pages::SLOTS {
        let pm = pages::meta(s);
        if (*pm).key != 0 && (*pm).flags & pages::PAGE_JIT != 0 && MAP_OF[s] != 0 {
            used[MAP_OF[s] as usize - 1] = true;
        }
    }
    MAPS_USED = 0;
    for s in 0..MAPS {
        if !used[s] {
            MAP_KEY[s] = 0;
        }
        MAPS_USED += used[s] as usize;
    }
}
/// The map of a module gets its place. False: a module that came since `look` has another one there.
#[cfg(not(feature = "smp"))]
unsafe fn claim(s: usize, starts: &[u32; 32]) -> bool {
    let (m, h) = map(starts);
    let at = (BLOCK_MAPS as usize + s * 1024) as *mut [u8; 1024];
    if MAP_KEY[s] == 0 {
        MAP_KEY[s] = h;
        MAPS_USED += 1;
        *at = m;
    }
    MAP_KEY[s] == h && *at == m
}
/// bytes of Wasm by what they are for (to measure, `a64_jit_stat(60 + i)`): 0 loads and 1
/// stores of registers, 2 TLB checks, 3 exits, 4 saves of the flags, 5 the shared exit code,
/// 6 the pc of an exit, 7 the budget, 8 all bytes, 9 instructions, 10 blocks, 11 entries of
/// the tables at the top of the modules
pub static mut SIZE: [u32; 12] = [0; 12];
static mut FINAL: bool = false;
unsafe fn sized(cat: usize, from: *mut u8, to: *mut u8) {
    if FINAL {
        SIZE[cat] += to as u32 - from as u32;
    }
}
/// calls that were compiled as the instructions of their target
pub static mut INLINED: u32 = 0;

/// first slot of the modules in the table of the CPU
pub const SLOT_BASE: u32 = 4096;
/// slot of the modules of `init`
const PROBE_SLOT: u32 = 4096;
/// size of the table of the modules: the slots and that one
const TABLE: u32 = PROBE_SLOT + 1;

type Module = extern "C" fn(*mut crate::Regs, u64, i32, u32, u32) -> i32;
#[inline(always)]
unsafe fn module(slot: usize) -> Module {
    core::mem::transmute(SLOT_BASE as usize + slot)
}
const MAX_BLOCK: usize = 48;
/// A block with AES or PMULL is longer: the loops of AES-GCM have 175 instructions, and what a register
/// is between two rounds (`Jit::kept`) ends with the block.
const LONG_BLOCK: usize = 240;
/// A loop over the end of a page is one block of the module of its first page: so many instructions of the
/// next page are part of it (`find_tail`).
const REST: usize = 240;
/// what the tables of `Jit` have a place for
const PLACES: usize = 1024 + REST;
/// labels for bails in a block (`Jit::owed`)
const MAX_OWED: usize = 64;
/// Does a block of `n` instructions end before the instruction at `i`?
unsafe fn full(src: &Source, n: usize, i: usize) -> bool {
    n >= MAX_BLOCK && (n >= LONG_BLOCK || !(i.saturating_sub(24)..(i + 8).min(src.end())).any(|k| src.ran(k) && crypto_code::is_long(src.word(k))))
}
/// cells of a page
const NCELLS: u32 = 128;
const CELL_GROUPS: u32 = (BLOCK_MAPS - CELLS) / (NCELLS * 16);
/// the exits of a module, as labels around the default block
const X_CALL: u32 = 1;
const X_RET: u32 = 2;
const X_JUMP: u32 = 3;
const BODY: u32 = JIT_BUF + 0x2000;
const BODY_LIMIT: u32 = JIT_BUF_END - 0x1_0000;

// Locals: the five parameters (0, the address of the registers, is not used), then what a
// module uses.
/// the address where the module starts
const L_PC: u32 = 1;
const L_LEFT: u32 = 2;
/// modules below this one that wait for a return of the program, and from bit 6 the calls
/// of the program above them that were jumps
const L_DEPTH: u32 = 3;
const L_X: u32 = 4;
/// The number of an instruction that a bail puts there has so many bits. Behind it: how many of the block ran, ten
/// bits, and how many run again
const IDX_BITS: usize = 11;
/// how many parameters a module has: these four, and L_IDX, the block where it starts
const PARAMS: u32 = 5;
const T0: u32 = 36;
const T1: u32 = 37;
const T2: u32 = 38;
const T3: u32 = 39;
/// operands of the last flag operation of the block, 64 bits
const FA: u32 = 40;
const FB: u32 = 41;
const NPC: u32 = 42;
const PBASE: u32 = 43;
const MA: u32 = 44;
const MB: u32 = 45;
const MR: u32 = 46;
/// NZCV if the flags are K_NZ
const NZ: u32 = 47;
const TLB: u32 = 48;
const E: u32 = 49;
const H: u32 = 50;
const I0: u32 = 51;
const I1: u32 = 52;
const I2: u32 = 53;
/// operands of the last flag operation of the block, 32 bits
const GA: u32 = 54;
const GB: u32 = 55;
/// did the condition of the last CCMP hold
const CC: u32 = 56;
/// host address of the lowest byte of a group of reads, of writes
const HG: u32 = 57;
/// An exit to another module: its cell * 16, and for a call the index of the instruction after it from
/// bit 11 and what the dispatch takes for the block there from bit 21.
const SITE: u32 = 59;
/// where the dispatch goes (`Jit::block_at`); at a bail the instruction to interpret, with
/// the number of instructions of the block before it from bit 10
const L_IDX: u32 = 60;
const F0: u32 = 64;
const F1: u32 = 65;
/// operands of the last FCMP of the block: of doubles, and two more for singles
const DA: u32 = 66;
const DB: u32 = 67;
const S0: u32 = 68;
const S1: u32 = 69;
const SA: u32 = 70;
const SB: u32 = 71;
const L_V: u32 = 72;
const VT0: u32 = 104;
/// what `flush` looks at
const VF: u32 = VT0 + 7;
/// eight more for the code for half precision
const VH: u32 = VT0 + 8;
/// behind the vectors: the locals of the code for crypto (8 of 32 bits, 8 of 64 bits)
const VT_END: u32 = VH + 11;
/// what is left to check of a window: sums of singles, of doubles
const SUM: u32 = VH + 8;
/// lanes of results of a window that were rounded to the smallest normal number (`no_tie`)
const TIE: u32 = VH + 10;
const N_LOCALS: usize = crypto_code::LOCALS as usize;
/// A call of the program is a call of the module of its target up to this depth, so that
/// the return is a return: the engine and the CPU predict it, and the caller has its
/// instance and its memory at hand again. Deeper calls are jumps, and they are counted, so
/// that their returns are jumps too.
const MAX_DEPTH: u32 = 32;
/// did a call that has the code of its target in its place go somewhere else
const INL: u32 = 61;
/// the carry that the last ADCS or SBCS added
const CIN: u32 = 62;
/// so often in a row, and such a call is a call
const INLINE_MISSES: u32 = NO_MISSES + 64;
/// The count starts here: an exit that shares the cell has the number of a block in its place.
const NO_MISSES: u32 = 1024;

/// Accesses of a block through the same base register are checked once, as one access of
/// all their bytes, if those are not more than this (the stack pointer, another register).
/// A group that crosses a page leaves the module where its parts would not: the more
/// bytes, the more often.
const GROUP_SP: i32 = 256;
const GROUP: i32 = 48;

/// What the flags are in the block that is compiled: not known (they are in FLAGS), NZCV
/// of a - b, of a + b, of a (the result of a logical operation), the value of NZ, or of
/// a + b + CIN, where CC is the carry out
const K_MEM: u8 = 0;
const K_SUB: u8 = 1;
const K_ADD: u8 = 2;
const K_LOGIC: u8 = 3;
const K_NZ: u8 = 4;
const K_ADC: u8 = 5;

#[derive(Clone, Copy)]
struct Fl {
    kind: u8,
    sf: bool,
    /// after a CCMP: NZCV if its condition did not hold (CC is 0)
    imm: Option<u32>,
    /// they are in FLAGS too
    saved: bool,
    /// an FCMP of this block: of singles (1), doubles (2), whose operands are in locals
    float: u8,
}
const FL_MEM: Fl = Fl { kind: K_MEM, sf: false, imm: None, saved: true, float: 0 };
impl Fl {
    /// without `saved` and `float`, as a number: 0 if they are only in FLAGS
    fn form(&self) -> u16 {
        self.kind as u16 | (self.sf as u16) << 3 | self.imm.map_or(0, |imm| 16 | (imm >> 28 << 5) as u16)
    }
    fn of(form: u16, saved: bool) -> Fl {
        Fl { kind: (form & 7) as u8, sf: form & 8 != 0, imm: (form & 16 != 0).then_some((form as u32 >> 5) << 28), saved, float: 0 }
    }
}

/// The flags between two blocks: a block writes what it computed them from, if anything
/// may read them, and whoever reads them does the rest. `kind` is 0 for the value in nz, or
/// K_* * 2 - 1 (operands of 32 bits) or K_* * 2; nz is the carry in of K_ADC. The interpreter leaves its flags the same way,
/// as one of the three F_*.
#[repr(C)]
pub struct Flags {
    pub kind: u32,
    pub nz: u32,
    pub a: u64,
    pub b: u64,
}
pub const FLAGS: *mut Flags = FLAGS_AT as *mut Flags;
pub const F_SUB32: u32 = K_SUB as u32 * 2 - 1;
pub const F_SUB64: u32 = K_SUB as u32 * 2;
/// The flags of a - b without a carry: a logical operation with the result a if b is 0. (The
/// logical operations of a module do not write b.) Bit 2 is set in all three kinds of them.
pub const F_LOGIC64: u32 = 12;
pub const K_LOGIC32: u32 = K_LOGIC as u32 * 2 - 1;
pub const K_LOGIC64: u32 = K_LOGIC as u32 * 2;
const K_ADC32: u32 = K_ADC as u32 * 2 - 1;
const K_ADC64: u32 = K_ADC as u32 * 2;

/// NZCV
pub unsafe fn nzcv() -> u32 {
    let kind = (*FLAGS).kind;
    if kind == 0 {
        return (*FLAGS).nz;
    }
    // of 32 bits: the operation of 64 bits with the operands shifted up
    let up = (kind & 1) * 32;
    let (a, b) = ((*FLAGS).a << up, (*FLAGS).b << up);
    let (r, cv) = match kind {
        F_SUB32 | F_SUB64 | F_LOGIC64 => {
            let r = a.wrapping_sub(b);
            (r, ((a >= b && kind != F_LOGIC64) as u32) << 29 | (((a ^ b) & (a ^ r)) >> 63 << 28) as u32)
        }
        K_LOGIC32 | K_LOGIC64 => (a, 0),
        _ => {
            let carry = matches!(kind, K_ADC32 | K_ADC64) && (*FLAGS).nz != 0;
            let r = a.wrapping_add(b).wrapping_add((carry as u64) << up);
            (r, ((r < a || carry && r == a) as u32) << 29 | ((!(a ^ b) & (a ^ r)) >> 63 << 28) as u32)
        }
    };
    (r >> 32) as u32 & 0x8000_0000 | ((r == 0) as u32) << 30 | cv
}

/// NZCV is this value.
pub unsafe fn set_nzcv(nz: u32) {
    (*FLAGS).nz = nz;
    (*FLAGS).kind = 0;
}

/// Which flags an instruction reads and writes: (reads, writes)
fn flag_use(op: Op) -> (bool, bool) {
    if let Some(k) = fam(op, Op::AddI32, Op::SubsI64).or(fam(op, Op::AddR32, Op::SubsX64)) {
        return (false, k & 1 != 0);
    }
    if let Some(k) = fam(op, Op::AndI32, Op::AndsI64) {
        return (false, k & 3 == 3);
    }
    if let Some(k) = fam(op, Op::And32, Op::Bics64) {
        return (false, k & 7 >= 6);
    }
    if let Some(k) = fam(op, Op::Adc32, Op::Sbcs64) {
        return (true, k & 1 != 0);
    }
    if fam(op, Op::CcmR32, Op::CcmI64).is_some() {
        return (true, true);
    }
    if fam(op, Op::Csel32, Op::Csneg64).is_some() || matches!(op, Op::Bcond | Op::Fcsel) {
        return (true, false);
    }
    if op == Op::Fccmp {
        return (true, true);
    }
    // MRS and MSR of NZCV are not compiled
    (false, matches!(op, Op::Fcmp))
}

/// What an instruction of a function that is compiled in the place of its call reads and
/// writes (bit 31: SP, bit 32: NZCV), whether it can bail and whether it is a store. None:
/// not such an instruction.
fn leaf_use(op: Op, insn: u32) -> Option<(u64, u64, bool, bool)> {
    let (rd, rn, rm, ra) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31, (insn >> 10) & 31);
    let b = |r: u32| 1u64 << r;
    let z = |r: u32| if r == 31 { 0 } else { 1u64 << r };
    let (fr, fw) = flag_use(op);
    let (fr, fw) = ((fr as u64) << 32, (fw as u64) << 32);
    let some = |r: u64, w: u64| Some((r | fr, w | fw, false, false));
    if op == Op::Nop {
        return some(0, 0);
    }
    if matches!(op, Op::Adr | Op::Adrp) {
        return some(0, z(rd));
    }
    if let Some(k) = fam(op, Op::AddI32, Op::SubsI64) {
        return some(b(rn), if k & 1 != 0 { z(rd) } else { b(rd) });
    }
    if let Some(k) = fam(op, Op::AndI32, Op::AndsI64) {
        return some(z(rn), if k & 3 == 3 { z(rd) } else { b(rd) });
    }
    if let Some(k) = fam(op, Op::Movn32, Op::Movk64) {
        return some(if k % 3 == 2 { z(rd) } else { 0 }, z(rd));
    }
    if let Some(k) = fam(op, Op::Sbfm32, Op::Ubfm64) {
        return some(z(rn) | if k % 3 == 1 { z(rd) } else { 0 }, z(rd));
    }
    if let Some(k) = fam(op, Op::AddX32, Op::SubsX64) {
        return some(b(rn) | z(rm), if k & 1 != 0 { z(rd) } else { b(rd) });
    }
    if matches!(op, Op::Extr32 | Op::Extr64)
        || fam(op, Op::And32, Op::SubsR64).is_some()
        || fam(op, Op::Adc32, Op::Sbcs64).is_some()
        || fam(op, Op::Csel32, Op::Csneg64).is_some()
        || fam(op, Op::Udiv32, Op::Rorv64).is_some()
    {
        return some(z(rn) | z(rm), z(rd));
    }
    if fam(op, Op::CcmR32, Op::CcmI64).is_some() {
        return some(z(rn) | z(rm), 0);
    }
    if let Some(k) = fam(op, Op::Rbit32, Op::Cls64) {
        // not RBIT: its code looks at the next instruction of the page
        return if k % 5 == 0 { None } else { some(z(rn), z(rd)) };
    }
    if fam(op, Op::Madd32, Op::Umulh).is_some() {
        return some(z(rn) | z(rm) | z(ra), z(rd));
    }
    if let Some((base, _, _, write, wb, loads)) = mem_form(op, insn) {
        let pair = fam(op, Op::Stp32Off, Op::LdpswPre).is_some();
        let mut r = b(base);
        if write {
            r |= z(rd) | if pair { z(ra) } else { 0 };
        }
        let w = loads as u64 | if wb != 0 { b(base) } else { 0 };
        return Some((r, w, true, write));
    }
    if let Some(k) = fam(op, Op::St8R, Op::Ls16wR) {
        let write = k < 4;
        return Some((b(rn) | z(rm) | if write { z(rd) } else { 0 }, if write { 0 } else { z(rd) }, true, write));
    }
    None
}

/// A number for the instructions of a function that is compiled in the place of its call. The cell of the
/// call has it beside the address: so two calls that share a cell do not take the other's.
unsafe fn leaf_mark(words: *const u32, n: u32) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64 ^ n as u64;
    for k in 0..n as usize {
        h = (h ^ *words.add(k) as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        h ^= h >> 29;
    }
    h
}

/// Are the instructions at the pc of the registers the `n` ones at LEAF_AT, which a module has in the
/// place of a call? Then the cell gets the address. If not, the cell counts it: after INLINE_MISSES
/// times the module does not ask any more.
extern "C" fn inline_helper(r: *mut crate::Regs, cell: u32, n: i32) -> i32 {
    unsafe {
        let pc = (*r).pc;
        let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
        if (*e).x == pc >> 12 && pc & 3 == 0 {
            let leaf = crate::layout::LEAF_AT as *const u32;
            let host = (pc as u32).wrapping_add((*e).addend);
            let same = || (0..n as usize).all(|k| (host as *const u32).add(k).read_volatile() == *leaf.add(k));
            if (host & 0xfff) + n as u32 * 4 <= 4096 && same() {
                // a change of that page makes the cells invalid
                let s = pages::get(host & !0xfff);
                (*pages::meta(s)).flags |= pages::PAGE_INL;
                // A CPU that changes the code writes it first and looks then who has it (`pages::ran_on`): what
                // is the same after the fence is what the memory has, or its change is one of this CPU too.
                #[cfg(feature = "smp")]
                core::sync::atomic::fence(core::sync::atomic::Ordering::SeqCst);
                if !cfg!(feature = "smp") || same() {
                    *(cell as *mut u64) = mmu::cell_for(pc, true) ^ leaf_mark(leaf, n as u32);
                    *((cell + 12) as *mut u32) = 0;
                    return 1;
                }
            }
        }
        *(cell as *mut u64) = 0;
        let misses = (cell + 12) as *mut u32;
        *misses = (*misses).max(NO_MISSES) + 1;
        0
    }
}

/// answers of `next_helper`: the next page has the rest of the loop, or something else
pub static mut NEXT: [u32; 2] = [0; 2];

/// Does the page behind the one of the pc have the `n` instructions at NEXT_AT, which the module has as the rest of a
/// loop? Then the cell gets the address of the loop. If the page has others, the interpreter runs the loop, until there
/// is a module without them.
extern "C" fn next_helper(r: *mut crate::Regs, cell: u32, n: i32) -> i32 {
    unsafe {
        let pc = (*r).pc;
        let page = (pc >> 12) + 1;
        let e = (*mmu::XTLB).add(page as usize & mmu::XTLB_MASK);
        if (*e).x != page && (page >> 36 != 0 || mmu::walk(page << 12, crate::ACC_EXEC).is_null()) {
            // it is not mapped: the interpreter gets the fault, if the loop comes to it
            return 0;
        }
        let words = crate::layout::NEXT_AT as *const u32;
        let host = ((page << 12) as u32).wrapping_add((*e).addend);
        let same = || (0..n as usize).all(|k| (host as *const u32).add(k).read_volatile() == *words.add(k));
        if same() {
            // as in `inline_helper`
            let s = pages::get(host);
            (*pages::meta(s)).flags |= pages::PAGE_INL;
            #[cfg(feature = "smp")]
            core::sync::atomic::fence(core::sync::atomic::Ordering::SeqCst);
            if !cfg!(feature = "smp") || same() {
                // a new mapping of the next page alone makes it invalid, too
                mmu::cell_for(page << 12, true);
                *(cell as *mut u64) = mmu::cell_for(pc, true) ^ leaf_mark(words, n as u32);
                NEXT[0] = NEXT[0].wrapping_add(1);
                return 1;
            }
        }
        NEXT[1] = NEXT[1].wrapping_add(1);
        if let Some(slot) = find(r, pc) {
            let (pm, i) = (pages::meta(slot), (pc as usize & 0xffc) >> 2);
            (*pm).flags |= pages::PAGE_ALONE | pages::PAGE_OWN;
            (*pm).hot = u32::MAX / 2;
            *(pages::ops(slot).add(i) as *mut u64) = hot::prepare(*(((*pm).key - 1) as *const u32).add(i), i as u32);
            hot::join(pages::ops(slot), 0, 1024);
            mmu::renew();
        }
        0
    }
}

/// An instruction that cannot bail and is no jump
fn stays(op: Op) -> bool {
    matches!(op, Op::Nop | Op::Adr | Op::Adrp | Op::Extr32 | Op::Extr64)
        || [(Op::AddI32, Op::SubsI64), (Op::AndI32, Op::AndsI64), (Op::Movn32, Op::Movk64), (Op::Sbfm32, Op::Ubfm64), (Op::And32, Op::Bics64), (Op::AddR32, Op::SubsX64), (Op::Adc32, Op::Sbcs64), (Op::CcmR32, Op::CcmI64), (Op::Csel32, Op::Csneg64), (Op::Udiv32, Op::Rorv64), (Op::Rbit32, Op::Cls64), (Op::Madd32, Op::Umulh)]
            .into_iter()
            .any(|(a, b)| fam(op, a, b).is_some())
}

/// Can the function at `words` be compiled in the place of its call: a few instructions without a
/// jump, and a RET? Or, for a BL, a jump through X16 or X17: that is a stub of the PLT, which looks up
/// where a function of another library is. How many they are with it. `room`: how many are in its page,
/// `reg`: the register of a BLR. A bail in the middle of them makes the interpreter run the call and all
/// of them again, so nothing that they read may be written before an instruction that can bail, and no
/// store may come before one.
unsafe fn leaf(words: *const u32, room: usize, reg: Option<u32>) -> Option<u32> {
    // the interpreter reads the register of a BLR again, too
    let (mut written, mut livein, mut stored) = (0u64, reg.map_or(0, |r| 1u64 << r), false);
    for k in 0..room.min(INLINE as usize) {
        let insn = *words.add(k);
        let op = decode(insn);
        if op == Op::Ret {
            return ((insn >> 5) & 31 == 30).then_some(k as u32 + 1);
        }
        if op == Op::Br {
            return (reg.is_none() && matches!((insn >> 5) & 31, 16 | 17)).then_some(k as u32 + 1);
        }
        if reg.is_some() && matches!(op, Op::Adr | Op::Adrp) {
            return None;
        }
        let (r, w, bails, store) = leaf_use(op, insn)?;
        if (r | w) & (1 << 30) != 0 {
            return None;
        }
        livein |= r & !written;
        if bails && (written & livein != 0 || stored) {
            return None;
        }
        stored |= store;
        written |= w;
    }
    None
}

/// A function that a call of a page goes to, in another page or through a register, and that can be
/// compiled in the place of the call
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Callee {
    /// the instruction that calls it, and how many the function has
    from: u32,
    n: u32,
    words: [u32; LEAF as usize],
}
pub const CALLEES: usize = 128;

/// All that a module is made of: the instructions of a page and what the interpreter saw there. The
/// compiler reads nothing else that changes while programs run, so that another thread can have it
/// (`ahead.rs`).
#[repr(C)]
pub struct Source {
    /// for `ahead.rs`: the number of the question, what it wants, and `hash` of the code
    pub id: u32,
    pub slot: u32,
    pub ask: u32,
    pub hash: u32,
    pub code: [u32; 1024],
    /// a bit per instruction: it ran (the others are not compiled), a jump went there
    ran: [u32; 32],
    marks: [u32; 32],
    /// The rest of a loop that begins at `head` and goes on in the next page: `tail` instructions, 0: there is none
    head: u32,
    tail: u32,
    next: [u32; REST],
    #[cfg(not(feature = "smp"))]
    maps: [u32; MAPS],
    /// the address of the page
    #[cfg(feature = "prof")]
    page: u32,
    callees: u32,
    callee: [Callee; CALLEES],
}
/// the value of `ask` for a page that programs with flush to zero run (the other values: `ahead.rs`)
pub const FLUSH: u32 = 3;
// SAFETY: a value of zeroes is one of every field
pub static mut SOURCE: Source = unsafe { core::mem::zeroed() };

impl Source {
    /// the bytes of it that say something
    pub fn len(&self) -> usize {
        core::mem::size_of::<Source>() - (CALLEES - self.callees as usize) * core::mem::size_of::<Callee>()
    }
    /// The instructions have numbers from 0 to this one: the ones of the page, and from 1024 on the rest of the loop
    fn end(&self) -> usize {
        1024 + self.tail as usize
    }
    fn word(&self, i: usize) -> u32 {
        if i < 1024 { self.code[i] } else { self.next[i - 1024] }
    }
    fn ran(&self, i: usize) -> bool {
        if i < 1024 { bit(&self.ran, i) } else { i < self.end() }
    }
}

/// A module, and what the CPU has to know of it
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Made {
    /// its bytes. len 0: the page cannot be compiled
    pub start: u32,
    pub len: u32,
    /// PAGE_FP if it has floats, and PAGE_FZ if they may be flushed to zero, or 0
    pub fp: u32,
    /// the map of its blocks + 1, 0: it has none
    pub map: u32,
    /// calls that are compiled as the instructions of their target
    pub inlined: u32,
    /// a bit per instruction: a block starts there
    pub starts: [u32; 32],
}
pub const NOTHING: Made = Made { start: 0, len: 0, fp: 0, map: 0, inlined: 0, starts: [0; 32] };

fn bit(bits: &[u32], i: usize) -> bool {
    bits[i >> 5] >> (i & 31) & 1 != 0
}

/// Reads the page of a slot for `build`; its virtual address is `va`. It waits twice as long before
/// it is compiled again: most calls of modules in large programs end at an instruction that is no
/// entry of the module of its page yet. False: no instruction of it ran.
pub unsafe fn look(slot: usize, va: u64, src: &mut Source) -> bool {
    let (pm, ops, marks) = (pages::meta(slot), pages::ops(slot), pages::entries(slot));
    let code = ((*pm).key - 1) as *const u32;
    (*pm).hot = 0;
    (*pm).limit = first();
    #[cfg(not(feature = "smp"))]
    {
        free_maps();
        src.maps = MAP_KEY;
    }
    #[cfg(feature = "prof")]
    {
        src.page = code as u32;
    }
    (src.ran, src.marks) = ([0; 32], [0; 32]);
    if FPCR & (fp::FPCR_FZ | fp::FPCR_RMODE) == fp::FPCR_FZ {
        (*pm).flags |= PAGE_FLUSH;
    }
    src.ask = if (*pm).flags & PAGE_FLUSH != 0 { FLUSH } else { 0 };
    let (mut n, mut chance) = (0, false);
    for i in 0..1024 {
        let insn = *code.add(i);
        src.code[i] = insn;
        if (*ops.add(i)).kind == hot::k::Fresh && !FORCE {
            continue;
        }
        src.ran[i >> 5] |= 1 << (i & 31);
        src.marks[i >> 5] |= ((*marks.add(i) == pages::JUMPED) as u32) << (i & 31);
        chance |= *marks.add(i) == pages::CHANCE;
        // where a call goes: out of the page, or where the interpreter saw it go
        let (to, reg) = match decode(insn) {
            Op::Bl => match jump_target(insn, i) {
                Some(t) if !(0..1024).contains(&t) => (va.wrapping_add(t as u64 * 4), None),
                _ => continue,
            },
            Op::Blr => {
                let (at, rn) = (ops.add(i) as u32, insn >> 5 & 31);
                let seen = CALLS[at as usize >> 3 & (NCALLS - 1)];
                if seen.0 != at || rn >= 30 {
                    continue;
                }
                (seen.1, Some(rn))
            }
            _ => continue,
        };
        let e = (*mmu::XTLB).add((to >> 12) as usize & mmu::XTLB_MASK);
        if (*e).x != to >> 12 || to & 3 != 0 || i == 1023 || n == CALLEES {
            continue;
        }
        let host = (to as u32).wrapping_add((*e).addend);
        // a copy: another CPU may write them now
        let mut words = [0; LEAF as usize];
        let room = words.len().min((4096 - (host as usize & 0xfff)) / 4);
        core::ptr::copy_nonoverlapping(host as *const u32, words.as_mut_ptr(), room);
        let words = words.as_ptr();
        let Some(len) = leaf(words, room, reg) else {
            continue;
        };
        let c = &mut src.callee[n];
        (c.from, c.n) = (i as u32, len);
        c.words[..len as usize].copy_from_slice(core::slice::from_raw_parts(words, len as usize));
        n += 1;
    }
    src.callees = n as u32;
    let jumps = jumps_to(src);
    find_tail(slot, va, src, &jumps);
    if chance {
        for i in (0..1024).filter(|&i| *marks.add(i) == pages::CHANCE && bit(&src.ran, i)) {
            src.marks[i >> 5] |= (!in_loop(src, &jumps, i) as u32) << (i & 31);
        }
    }
    src.ran != [0; 32]
}

/// Does the page end in the middle of a loop that can be one block? Then the source gets the rest of it.
unsafe fn find_tail(slot: usize, va: u64, src: &mut Source, jumps: &[u32; 32]) {
    (src.head, src.tail, src.next) = (0, 0, [0; REST]);
    if !read_tail(slot, va, src, jumps) {
        // the same page gives the same source
        (src.head, src.tail, src.next) = (0, 0, [0; REST]);
    }
}
unsafe fn read_tail(slot: usize, va: u64, src: &mut Source, jumps: &[u32; 32]) -> bool {
    let e = (*mmu::XTLB).add(((va >> 12) + 1) as usize & mmu::XTLB_MASK);
    if (*pages::meta(slot)).flags & pages::PAGE_ALONE != 0 || !bit(&src.ran, 1023) || (*e).x != (va >> 12) + 1 {
        return false;
    }
    let host = (va as u32 & !0xfff).wrapping_add(4096).wrapping_add((*e).addend);
    let Some(ops) = pages::find(host).map(|s| pages::ops(s)) else {
        return false;
    };
    for k in 0..REST {
        let insn = (host as *const u32).add(k).read_volatile();
        if (*ops.add(k)).kind == hot::k::Fresh {
            return false;
        }
        src.next[k] = insn;
        let op = decode(insn);
        match jump_target(insn, 1024 + k) {
            Some(t) if op != Op::Bl && (0..1024).contains(&t) => {
                let head = t as usize;
                (src.head, src.tail) = (head as u32, k as u32 + 1);
                return bit(&src.ran, head)
                    && (head + 1..1024).all(|i| bit(&src.ran, i) && !starts(src, jumps, i))
                    && (head + 1..src.end()).all(|i| !full(src, i - head, i));
            }
            None if !matches!(op, Op::Blr | Op::Br | Op::Ret | Op::Svc | Op::Udf) => {}
            Some(_) if !matches!(op, Op::B | Op::Bl) => {}
            _ => return false,
        }
    }
    false
}

/// Where the jumps in the page go, a bit per instruction: the ones that are seen in its code, and `marks`
unsafe fn jumps_to(src: &Source) -> [u32; 32] {
    let mut to = src.marks;
    for i in (0..1024).filter(|&i| bit(&src.ran, i)) {
        if let Some(t) = jump_target(src.code[i], i).filter(|t| (0..1024).contains(t)) {
            to[t as usize >> 5] |= 1 << (t & 31);
        }
    }
    to
}

/// Does a block start here, whatever the interpreter marks?
unsafe fn starts(src: &Source, jumps: &[u32; 32], i: usize) -> bool {
    i == 0 || bit(jumps, i) || !bit(&src.ran, i - 1) || matches!(decode(src.code[i - 1]), Op::B | Op::Bl | Op::Blr | Op::Br | Op::Ret | Op::Svc | Op::Udf)
}

/// Is the instruction in the middle of a loop that is one block? With an entry there it would be two: each
/// turn would go through the dispatch, with all registers in memory. Without one, the interpreter runs the
/// rest of a turn when it comes here.
unsafe fn in_loop(src: &Source, jumps: &[u32; 32], i: usize) -> bool {
    if src.tail != 0 && i > src.head as usize {
        return true;
    }
    let starts = |i| starts(src, jumps, i);
    if starts(i) {
        return false;
    }
    let first = (0..i).rfind(|&k| starts(k)).unwrap_or(0);
    // (a longer one is several blocks anyway)
    let last = (i + 1..1024).find(|&k| !bit(&src.ran, k) || starts(k) || full(src, k - first, k)).unwrap_or(1024);
    (i..last).any(|k| decode(src.code[k]) != Op::Bl && jump_target(src.code[k], k) == Some(first as i64))
}

struct Jit {
    p: *mut u8,
    src: *const Source,
    /// what `pcrel` adds: the distance of the instruction that is compiled in the place of
    /// the current one
    pcadj: i64,
    /// calls that are not compiled as the code of their target
    noinl: [bool; 1024],
    /// open blocks inside the code of a basic block
    extra: u32,
    /// labels between the code of this block and the label of the default block
    outer: u32,
    /// the map of the blocks, if the module has one
    map: Option<usize>,
    /// X and V registers that were read, that were written (to look at an instruction)
    xread: u32,
    xwritten: u32,
    vread: u32,
    vwritten: u32,
    /// registers that are in their locals here
    loaded: u32,
    vloaded: u32,
    /// the last move between V registers of this block (to, from), if both still have the value
    vcopy: (u32, u32),
    /// So many bytes of a V register may not be zero, and is each of its lanes a finite number,
    /// as singles, as doubles?
    low: [u8; 32],
    finite: [u32; 2],
    /// `flush_done`
    normal: [u32; 2],
    /// The result of this instruction is not rounded if it is about as small as the smallest normal number.
    exact: bool,
    /// V registers whose four words are in locals too (the register, 32: none, the locals)
    lanes: [(u32, [u32; 4]); 2],
    /// V registers whose value is not in their local but in another form (`crypto_code::L_*`, 0: it is there)
    kept: [u8; 32],
    /// V registers that are in locals as a key of AESE and of AESD, and with the bits of each half reversed. A local
    /// has one meaning in a block, because what is there before a loop is there in each turn.
    keys: [u32; 2],
    reversed: u32,
    /// tables of `crypto` that are in locals
    tabs: u64,
    /// the block is a loop: a jump to its start is a jump to the label around it
    in_loop: bool,
    /// first instruction of the block and the instruction that is compiled now
    start: usize,
    cur: usize,
    fl: Fl,
    /// may the flags be read before they are written, from an instruction on
    live: [bool; PLACES],
    /// The same at the start of a loop that goes on in the next page, for its jumps back. In front of it they always may be:
    /// the next page can have other instructions (`ask_next_page`).
    turn_live: bool,
    fp: bool,
    /// the module is for programs with flush to zero, too, and this instruction does what that needs
    fz: bool,
    flushes: bool,
    leader: [u8; PLACES],
    /// the number of the block that starts at an instruction, and of the one compiled now
    bidx: [u16; 1024],
    k: u32,
    /// for a block that jumps of the page can go to: the open blocks around its label for them
    inner: [u16; 1024],
    /// groups of accesses: the instruction with the check of the group + 1 (0: none), the
    /// offset of the access from the lowest byte of the group, the bytes of the group
    gl: [u16; PLACES],
    gd: [i16; PLACES],
    gh: [u16; PLACES],
    /// the last group whose check was compiled in this block, for reads and for writes
    led: [u16; 2],
    /// the jump that is compiled now is a call
    call: bool,
    /// the 128 cells of the page, and how many exits have one
    cells: u32,
    ncells: u32,
    /// the local of the module for each local of the JIT (0: not used yet), the types of
    /// the locals of the module and their number with the parameters
    lmap: [u16; N_LOCALS],
    ltype: [u8; N_LOCALS],
    nloc: u16,
    /// calls that are compiled as the instructions of their target
    inlined: u32,
    /// the instruction that is compiled now calls a function of the CPU (2), the function
    /// of the interpreter for it (1)
    helped: u8,
    /// what the instruction that is compiled now does with the registers in memory (`O_*`)
    looks: u8,
    /// the form of the flags as the last instruction that wrote them left it: its locals are as they
    /// were also when `fl` has NZ by now
    left: u16,
    /// registers whose value in memory may be an old one here
    stale: Set,
    /// registers that the instruction writes on each of its ways
    always: Set,
    /// where a window starts: its last instruction + 1, else 0
    windows: [u16; PLACES],
    w: Window,
    /// something is not as `Flow` says: no module like this
    wrong: bool,
    /// The bails of a block that have to store registers go to labels at its end. The code behind one
    /// stores what its bails need more than the ones before them, and goes on with the code of those:
    /// so a register is stored in one place, not after each of its writes.
    owed: [(Set, bool); MAX_OWED],
    /// labels that are open, that are in use, and all registers that their code stores
    owing: usize,
    owes: usize,
    owe: Set,
    /// what may be an old value in memory at the start of the loop
    turn: Set,
    /// what the instruction wrote before its last bail, and how many of its bails found more than
    /// the one before: a call that has the code of its target in its place is several instructions
    grown: (Set, u8),
}

/// Float instructions of a block, and what is between them, with one check for all of their results. A
/// result that is no finite number makes the ones that are computed from it the same, so most of them
/// need no look at all. Until the check, the registers in memory and the flags in FLAGS stay what they
/// are at the first instruction, and each bail goes back to that one: the interpreter runs all of them
/// again. So nothing in between may write to memory. A register that was only in its local at the first
/// instruction, and that the window writes before it reads it, is stored by the bail with the value that
/// it has by then: the right one at a load that faults, and a later one before that. So the
/// interpreter does not stop there (`REPEAT`), and SP never changes in a window. With several CPUs, no
/// load of a window has an address that the window loaded: another CPU may change it in between.
#[derive(Clone, Copy)]
struct Window {
    on: bool,
    first: usize,
    last: usize,
    /// registers that are only in locals at the first instruction
    kept: Set,
    /// registers that have to be in memory behind it
    due: Set,
    /// the labels of `Jit::owed` before it store registers that it writes
    renew: bool,
    /// V registers with results that nothing has checked yet, of singles, of doubles, and is there
    /// something in SUM
    open: [u32; 2],
    sum: [bool; 2],
    /// does a sum have more than the first lane?
    wide: bool,
    /// is there something in TIE?
    tie: bool,
    /// what the instruction hands on to its result: registers, how many of their bytes, and are they
    /// floats of the other size
    on_to: (u32, u8),
    other: bool,
}
const NO_WINDOW: Window = Window { on: false, first: 0, last: 0, kept: 0, due: 0, renew: false, open: [0; 2], sum: [false; 2], wide: false, tie: false, on_to: (0, 0), other: false };

/// registers: X in the low half, V in the high half
type Set = u64;
const fn set_of(x: u32, v: u32) -> Set {
    x as u64 | (v as u64) << 32
}
/// A function reads the registers in memory: all of them have to be there before it.
const O_ALL: u8 = 1;
/// It may leave the module behind what it writes, and stores what is not in memory yet on that way.
const O_EXIT: u8 = 2;
/// It may leave to the interpreter before it writes anything, and the code behind the block stores
/// what is not in memory yet (`Jit::owed`).
const O_BAIL: u8 = 4;

/// It writes to memory before its end, a register or the flags of FPSR
const O_WRITE: u8 = 8;
/// Its last step is the check of a result that has to be finite.
const O_CHECK: u8 = 16;

/// Where the registers are, from block to block. A jump to a later block of the page keeps the
/// registers in their locals, and a register is not stored when each way from there writes it again
/// before something looks at the memory.
struct Flow {
    on: bool,
    /// What an instruction reads before it writes it, what it always writes, what is in locals after
    /// it if nothing was before, and what it writes but leaves in memory only
    reads: [Set; PLACES],
    writes: [Set; PLACES],
    have: [Set; PLACES],
    lost: [Set; PLACES],
    looks: [u8; PLACES],
    /// what it may write
    may: [Set; PLACES],
    /// `Jit::grown`
    more: [u8; PLACES],
    /// what has to be in memory once the instruction wrote it
    need: [Set; PLACES],
    /// For the first instruction of a block: what is in locals when a jump of the page comes here
    /// (all of these jumps come from before it), and what has to be in memory then
    keep: [Set; PLACES],
    mem: [Set; PLACES],
    /// The same for the jump back of a loop, and what is in locals then
    back: [Set; PLACES],
    held: [Set; PLACES],
    /// what may be an old value in memory when such a jump comes
    stale: [Set; PLACES],
    /// The flags (`Fl::form`) that an instruction leaves, 0 if it does not write them; the ones that
    /// all jumps of the page bring to a block, 0 if they are in FLAGS; and are they there too
    sets: [u16; PLACES],
    flags: [u16; PLACES],
    saved: [bool; PLACES],
}
static mut FLOW: Flow = Flow {
    on: false,
    reads: [0; PLACES],
    writes: [0; PLACES],
    have: [0; PLACES],
    lost: [0; PLACES],
    looks: [0; PLACES],
    may: [0; PLACES],
    more: [0; PLACES],
    need: [0; PLACES],
    keep: [0; PLACES],
    mem: [0; PLACES],
    back: [0; PLACES],
    held: [0; PLACES],
    stale: [0; PLACES],
    sets: [0; PLACES],
    flags: [0; PLACES],
    saved: [false; PLACES],
};
/// `a64_jit_config(11, 0)`: each block loads and stores its registers
pub static mut KEEP: bool = true;
/// modules that were made a second time because of `wrong`
pub static mut WRONG: u32 = 0;

struct Group {
    reg: u32,
    write: bool,
    leader: usize,
    /// what was added to the register since the check
    adj: i32,
    min: i32,
    max: i32,
    n: u32,
}

/// A load or store of X registers with a base register and a constant offset: the base,
/// the offset, the bytes, is it a store, what is added to the base after it, and the
/// registers that it loads.
fn mem_form(op: Op, insn: u32) -> Option<(u32, i32, i32, bool, i32, u32)> {
    let rn = (insn >> 5) & 31;
    let rd = insn & 31;
    if let Some(k) = fam(op, Op::St8U, Op::Ls16wPr) {
        let (mode, k) = (k / 13, k % 13);
        let size = match k {
            0..=3 => k,
            4..=7 => k - 4,
            8..=10 => k - 8,
            _ => k - 11,
        };
        let imm9 = (insn << 11) as i32 >> 23;
        let (off, wb) = match mode {
            0 => ((((insn >> 10) & 0xfff) << size) as i32, 0),
            1 => (imm9, 0),
            2 if insn & (1 << 21) == 0 => (0, imm9),
            3 => (imm9, imm9),
            _ => return None,
        };
        let loads = if k >= 4 && rd != 31 { 1 << rd } else { 0 };
        return Some((rn, off, 1 << size, k < 4, wb, loads));
    }
    if let Some(k) = fam(op, Op::Stp32Off, Op::LdpswPre) {
        let (kind, mode) = (k / 3, k % 3);
        let size: i32 = if kind == 2 || kind == 3 { 8 } else { 4 };
        let imm = ((insn << 10) as i32 >> 25) * size;
        let store = kind == 0 || kind == 2;
        let rt2 = (insn >> 10) & 31;
        let (off, wb) = match mode {
            0 => (imm, 0),
            1 => (0, imm),
            _ => (imm, imm),
        };
        let mut loads = 0;
        if !store {
            for r in [rd, rt2] {
                if r != 31 {
                    loads |= 1 << r;
                }
            }
        }
        return Some((rn, off, 2 * size, store, wb, loads));
    }
    None
}

/// what an access adds to the address that `Jit::own` put on the stack
const fn off(at: u32) -> u32 {
    if cfg!(feature = "smp") { at - BASE } else { 0 }
}

/// What the code of an instruction changed, to take it back
struct State {
    p: *mut u8,
    extra: u32,
    regs: [u32; 6],
    fl: Fl,
    fp: bool,
    looks: u8,
    sets: [Set; 3],
    owes: usize,
    wrong: bool,
    low: [u8; 32],
    finite: [u32; 2],
    normal: [u32; 2],
    kept: ([u8; 32], [u32; 2], u32, u64),
}

impl Jit {
    fn state(&self) -> State {
        State {
            p: self.p,
            extra: self.extra,
            regs: [self.xread, self.xwritten, self.loaded, self.vread, self.vwritten, self.vloaded],
            fl: self.fl,
            fp: self.fp,
            looks: self.looks,
            sets: [self.stale, self.always, self.owe],
            owes: self.owes,
            wrong: self.wrong,
            low: self.low,
            finite: self.finite,
            normal: self.normal,
            kept: (self.kept, self.keys, self.reversed, self.tabs),
        }
    }
    fn back(&mut self, s: &State) {
        (self.p, self.extra, self.fl, self.fp, self.looks) = (s.p, s.extra, s.fl, s.fp, s.looks);
        [self.xread, self.xwritten, self.loaded, self.vread, self.vwritten, self.vloaded] = s.regs;
        [self.stale, self.always, self.owe] = s.sets;
        (self.owes, self.wrong) = (s.owes, s.wrong);
        (self.low, self.finite, self.normal) = (s.low, s.finite, s.normal);
        (self.kept, self.keys, self.reversed, self.tabs) = s.kept;
    }
    fn new(src: *const Source) -> Jit {
        // SAFETY: a value of zeroes is one of every field
        let mut j: Jit = unsafe { core::mem::zeroed() };
        j.p = BODY as *mut u8;
        j.src = src;
        j.fl = FL_MEM;
        j.cells = CELLS;
        j.nloc = PARAMS as u16;
        j
    }
    #[inline(always)]
    unsafe fn b(&mut self, v: u8) {
        *self.p = v;
        self.p = self.p.add(1);
    }
    unsafe fn u(&mut self, mut v: u32) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                self.b(b);
                break;
            }
            self.b(b | 0x80);
        }
    }
    unsafe fn s(&mut self, mut v: i64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if (v == 0 && b & 0x40 == 0) || (v == -1 && b & 0x40 != 0) {
                self.b(b);
                break;
            }
            self.b(b | 0x80);
        }
    }
    /// The local of the module for one of the locals above: a module declares only the
    /// ones it uses, in the order of their first use. The baseline compiler of the engine
    /// makes code for every local at the entry of a function, at calls and where paths
    /// meet, and a module runs in that code first.
    #[inline(never)]
    unsafe fn local(&mut self, l: u32) -> u32 {
        if l < L_X {
            return l;
        }
        if l == L_IDX {
            return L_X;
        }
        if self.lmap[l as usize] == 0 {
            self.lmap[l as usize] = self.nloc;
            self.ltype[self.nloc as usize] = if l < NZ {
                0x7e
            } else if l < F0 {
                0x7f
            } else if l < S0 {
                0x7c
            } else if l < L_V {
                0x7d
            } else if l < VT_END {
                0x7b
            } else if l < VT_END + 8 {
                0x7f
            } else if l < VT_END + 16 {
                0x7e
            } else {
                crypto_code::local_type(l)
            };
            self.nloc += 1;
        }
        self.lmap[l as usize] as u32
    }
    unsafe fn get(&mut self, l: u32) {
        self.b(0x20);
        let l = self.local(l);
        self.u(l);
    }
    unsafe fn set(&mut self, l: u32) {
        self.b(0x21);
        let l = self.local(l);
        self.u(l);
    }
    unsafe fn tee(&mut self, l: u32) {
        self.b(0x22);
        let l = self.local(l);
        self.u(l);
    }
    unsafe fn c32(&mut self, v: u32) {
        self.b(0x41);
        self.s(v as i32 as i64);
    }
    unsafe fn c64(&mut self, v: u64) {
        self.b(0x42);
        self.s(v as i64);
    }
    /// a constant of the width
    unsafe fn c(&mut self, v: u64, sf: bool) {
        if sf {
            self.c64(v)
        } else {
            self.c32(v as u32)
        }
    }
    /// an i32 arithmetic opcode, or the i64 one
    unsafe fn ar(&mut self, op: u8, sf: bool) {
        self.b(if sf { op + 0x12 } else { op });
    }
    /// an i32 comparison opcode, or the i64 one
    unsafe fn cmp(&mut self, op: u8, sf: bool) {
        self.b(if sf { op + 0x0b } else { op });
    }
    unsafe fn mem(&mut self, op: u8, align: u32, off: u32) {
        self.b(op);
        self.u(align);
        self.u(off);
    }
    /// an atomic access of 1 << size bytes
    unsafe fn amem(&mut self, op: u8, size: u32) {
        self.b(0xfe);
        self.b(op);
        self.u(size);
        self.u(0);
    }
    unsafe fn simd(&mut self, op: u32) {
        self.b(0xfd);
        self.u(op);
    }
    unsafe fn if_(&mut self) {
        self.b(0x04);
        self.b(0x40);
        self.extra += 1;
    }
    unsafe fn end(&mut self) {
        self.b(0x0b);
        self.extra -= 1;
    }
    unsafe fn br(&mut self, depth: u32) {
        self.b(0x0c);
        self.u(depth);
    }
    /// to the dispatch
    unsafe fn br_top(&mut self) {
        let d = self.extra + self.outer + 4;
        self.br(d);
    }
    unsafe fn br_exit(&mut self, kind: u32) {
        let d = self.extra + self.outer + kind;
        self.br(d);
    }

    // --- registers ---
    /// Before a read of register n. The registers live in memory: a block reads one at its
    /// first use and writes it through, so nothing has to be loaded or stored where modules
    /// and blocks begin and end, most visits of a module are short.
    unsafe fn usex(&mut self, n: u32) {
        let bit = 1 << n;
        if self.loaded & bit == 0 {
            self.xread |= bit;
            self.wrong |= self.stale & bit as Set != 0;
            self.xload(n);
            // inside an if, the load is not there for the code after it
            if self.extra == 0 {
                self.loaded |= bit;
            }
        }
    }
    /// The address of the registers. A constant: on arm64 an access to one is one
    /// instruction then, with an address in a local it is two. (Several CPUs: `own`.)
    unsafe fn regs(&mut self) {
        self.own(crate::layout::REGS);
    }
    /// An address in the memory of this CPU, for an access that adds `off` of it. With several
    /// CPUs a module has the same bytes for all of them (share.rs): the start of that memory is
    /// not a constant there but parameter 0.
    unsafe fn own(&mut self, at: u32) {
        if cfg!(feature = "smp") {
            self.get(0);
        } else {
            self.c32(at);
        }
    }
    /// such an address without an access
    unsafe fn own_ptr(&mut self, at: u32) {
        self.own(at);
        if off(at) != 0 {
            self.c32(off(at));
            self.b(0x6a);
        }
    }
    unsafe fn xload(&mut self, n: u32) {
        self.cnt(0);
        let p0 = self.p;
        self.regs();
        self.mem(0x29, 3, 8 * n);
        self.set(L_X + n);
        sized(0, p0, self.p);
    }
    /// the value on the stack goes to register n
    unsafe fn setx(&mut self, n: u32) {
        self.set(L_X + n);
        self.xwritten |= 1 << n;
        if !self.later(1 << n) {
            self.xstore(n);
        }
        if self.extra == 0 {
            self.loaded |= 1 << n;
        }
    }
    unsafe fn xstore(&mut self, n: u32) {
        self.cnt(1);
        let p0 = self.p;
        self.regs();
        self.get(L_X + n);
        self.mem(0x37, 3, 8 * n);
        sized(1, p0, self.p);
    }
    /// The register of the set gets a value in its local. Can the store wait, for a jump out of the
    /// block that needs it, or for the next value?
    unsafe fn later(&mut self, r: Set) -> bool {
        // behind an if, memory has what it had before, or this value
        if self.extra != 0 {
            self.looks |= O_WRITE;
            self.wrong |= self.w.on;
            return false;
        }
        self.always |= r;
        if self.w.on {
            self.stale |= r;
            self.w.due = self.w.due & !r | FLOW.need[self.cur] & r;
            return true;
        }
        if FLOW.on && FLOW.need[self.cur] & r == 0 {
            self.stale |= r;
            true
        } else {
            self.stale &= !r;
            false
        }
    }
    /// stores the registers of the set whose value in memory may be an old one
    unsafe fn flush(&mut self, which: Set) {
        let old = self.stale & which;
        if old == 0 {
            return;
        }
        self.wrong |= old & !set_of(self.loaded, self.vloaded) != 0;
        for n in 0..32 {
            if old >> n & 1 != 0 {
                self.xstore(n);
            }
            if old >> 32 >> n & 1 != 0 {
                self.vstore(n);
            }
        }
        if self.extra == 0 {
            self.stale &= !old;
        }
    }
    /// A function of the CPU sees the registers in memory from here.
    fn observed(&mut self) {
        self.looks |= O_ALL;
        // SAFETY: only this CPU has it
        unsafe {
            self.wrong |= FLOW.on && FLOW.looks[self.cur] & O_ALL == 0;
        }
    }
    /// Where a bail goes that finds these registers with old values in memory: how many labels it
    /// leaves inside the ones of the exits.
    fn owe(&mut self) -> u32 {
        let (old, here) = (if self.w.on { self.w.kept } else { self.stale }, set_of(self.loaded, self.vloaded));
        self.wrong |= old & !here != 0;
        if self.w.on && old == 0 {
            return 0;
        }
        // what a function wrote is newer in memory by now
        let again = self.owe & !here != 0 || self.w.renew;
        if again || old & !self.owe != 0 {
            if self.owes == self.owing {
                self.wrong = true;
                return 0;
            }
            if again {
                self.owe = 0;
            }
            self.w.renew = false;
            self.owed[self.owes] = (old & !self.owe, again);
            self.owes += 1;
            self.owe |= old;
        }
        if old == 0 && self.owe == 0 {
            0
        } else {
            self.owes as u32
        }
    }
    /// The end of a block with such labels. `falls`: it goes on with the code behind it.
    unsafe fn pay(&mut self, falls: bool) {
        if self.owing == 0 {
            return;
        }
        // the bails have settled what they need
        self.kept = [0; 32];
        if falls {
            self.br(self.owing as u32);
        }
        for i in (0..self.owing).rev() {
            self.b(0x0b);
            self.outer -= 1;
            if i < self.owes {
                let (which, last) = self.owed[i];
                for n in 0..32 {
                    if which >> n & 1 != 0 {
                        self.xstore(n);
                    }
                    if which >> 32 >> n & 1 != 0 {
                        self.vstore(n);
                    }
                }
                if last || i == 0 {
                    self.br(self.outer);
                }
            }
        }
        self.b(0x0b);
        self.outer -= 1;
        self.owing = 0;
    }
    // --- windows ---
    /// Does the window go on over this instruction? It writes registers and nothing else.
    unsafe fn passes(op: Op, insn: u32) -> bool {
        if let Some((_, _, _, store, _, _)) = mem_form(op, insn) {
            return !store;
        }
        match op {
            Op::Simd | Op::Fcmp | Op::Fcsel => true,
            Op::VU | Op::VN | Op::VPo | Op::VPr | Op::VR | Op::VPairOff | Op::VPairPost | Op::VPairPre | Op::VStruct => insn & (1 << 22) != 0,
            _ => stays(op) || fam(op, Op::St8R, Op::Ls16wR).is_some_and(|k| k >= 4),
        }
    }
    /// the registers with what a load read, None if it is no load
    fn loads(op: Op, insn: u32, may: Set) -> Option<Set> {
        if let Some((_, _, _, store, _, x)) = mem_form(op, insn) {
            return (!store).then_some(set_of(x, 0));
        }
        match op {
            // (an X register is the base that moves on)
            Op::VU | Op::VN | Op::VPo | Op::VPr | Op::VR | Op::VPairOff | Op::VPairPost | Op::VPairPre | Op::VStruct => (insn & (1 << 22) != 0).then_some(may & set_of(0, !0)),
            _ => fam(op, Op::St8R, Op::Ls16wR).is_some_and(|k| k >= 4).then_some(may),
        }
    }
    /// Finds the windows of the block at `l`: from an instruction with a check to the last one before
    /// something that must not run twice.
    unsafe fn look_for_windows(&mut self, l: usize, ends: impl Fn(usize) -> bool) {
        let (mut first, mut last, mut n) = (l, l, 0);
        // registers with what the window loaded, or computed from it, and are the flags such a value?
        let (mut loaded, mut flags): (Set, bool) = (0, false);
        let mut i = l;
        loop {
            let looks = FLOW.looks[i];
            let insn = self.word(i);
            let op = decode(insn);
            let passes = looks & (O_ALL | O_EXIT | O_WRITE) == 0 && FLOW.may[i] & set_of(1 << 31, 0) == 0 && Self::passes(op, insn);
            let load = Self::loads(op, insn, FLOW.may[i]);
            let uses = FLOW.reads[i] & loaded != 0 || flags && flag_use(op).0;
            // Another CPU may change a pointer before the interpreter loads it again. Then the load with it
            // may be the first one that faults, where registers have values of a later instruction.
            let ends_before = !passes || cfg!(feature = "smp") && load.is_some() && FLOW.reads[i] & loaded & set_of(!0, 0) != 0;
            if ends_before {
                if n > 1 {
                    self.windows[first] = last as u16 + 1;
                }
                (n, loaded, flags) = (0, 0, false);
            }
            loaded |= if uses { FLOW.may[i] } else { load.unwrap_or(0) };
            flags = if flag_use(op).1 { uses } else { flags };
            if passes && looks & O_CHECK != 0 {
                if n == 0 {
                    (first, loaded, flags) = (i, 0, false);
                }
                (last, n) = (i, n + 1);
            }
            if ends(i) && n > 1 {
                self.windows[first] = last as u16 + 1;
            }
            if ends(i) {
                break;
            }
            i += 1;
        }
    }
    unsafe fn open_window(&mut self, last: usize) {
        self.make_all(!0);
        let first = self.cur;
        let (read, written) = uses(first, last);
        // what it reads and writes has to be there for the way back
        self.flush(read & written);
        self.w = Window { on: true, first, last, kept: self.stale, renew: self.owe & read & written != 0, ..NO_WINDOW };
    }
    /// The check of all that the window computed
    unsafe fn close_window(&mut self) {
        let one = self.w.open[0].count_ones() + self.w.open[1].count_ones() == 1 && self.w.sum == [false; 2];
        let mut first = true;
        for dbl in 0..2 {
            let open = self.w.open[dbl];
            let mut l = SUM + dbl as u32;
            for n in (0..32).filter(|&n| open >> n & 1 != 0) {
                if one {
                    l = L_V + n;
                    self.w.wide = self.low[n as usize] > 4 << dbl;
                } else {
                    self.add_up(n, dbl);
                }
            }
            if !self.w.sum[dbl] && !(one && open != 0) {
                continue;
            }
            if self.w.wide {
                self.overflown(l, dbl != 0);
            } else {
                self.get(l);
                self.not_finite_lane(dbl != 0);
            }
            if !first {
                self.b(0x72);
            }
            first = false;
        }
        if self.w.tie {
            self.get(TIE);
            self.simd(83);
            self.b(0x72);
        }
        self.bail_if();
        let due = self.w.due;
        self.w = NO_WINDOW;
        self.flush(due);
    }
    /// V n leaves the window without a check: its lanes go into a sum
    unsafe fn add_up(&mut self, n: u32, dbl: usize) {
        self.w.open[dbl] &= !(1 << n);
        self.w.wide |= self.low[n as usize] > 4 << dbl;
        self.get(L_V + n);
        if self.w.sum[dbl] {
            self.get(SUM + dbl as u32);
            self.simd([228, 240][dbl]);
        }
        self.set(SUM + dbl as u32);
        self.w.sum[dbl] = true;
    }
    /// V rd = VT0, for a later check
    unsafe fn delay(&mut self, rd: u32, dbl: bool) {
        let (from, bytes) = self.w.on_to;
        for n in (0..32).filter(|&n| from >> n & 1 != 0) {
            if self.low[n] <= bytes {
                self.w.open[(dbl != self.w.other) as usize] &= !(1 << n);
            }
        }
        self.get(VT0);
        self.flushed(dbl);
        self.vset(rd);
        self.flush_done(rd, dbl);
        self.w.open[dbl as usize] |= 1 << rd;
        if self.fz && !self.exact {
            self.get(VF);
            self.simd(if dbl { 236 } else { 224 });
            self.fz_cell(dbl, 1);
            self.simd(if dbl { 71 } else { 65 });
            if self.w.tie {
                self.get(TIE);
                self.simd(80);
            }
            self.set(TIE);
            self.w.tie = true;
        }
    }
    /// The result of this instruction is no finite number in a lane if one of these registers is none
    /// there. Its lanes have so many bytes together.
    fn hands_on(&mut self, regs: &[u32], bytes: u8) {
        self.w.on_to = (regs.iter().fold(0, |s, r| s | 1 << r), bytes);
    }

    /// May the flags be read behind a jump of this block to the one at `t`?
    unsafe fn live_to(&self, t: usize) -> bool {
        let src = &*self.src;
        if src.tail != 0 && t == src.head as usize && self.start == t { self.turn_live } else { self.live[t] }
    }
    /// a jump of the page to the later block at `t`, or to the start of this one
    unsafe fn edge(&mut self, t: usize) {
        if self.live_to(t) {
            if FLOW.on && FLOW.flags[t] != 0 {
                self.wrong |= FLOW.flags[t] != self.left;
                FLOW.saved[t] &= self.fl.saved;
            } else {
                self.save_flags();
            }
        }
        if FLOW.on {
            self.make_all(FLOW.keep[t] | FLOW.held[t] | self.stale);
        }
        if FLOW.on && self.in_loop && t == self.start {
            self.flush(FLOW.back[t]);
            self.wrong |= FLOW.held[t] & !set_of(self.loaded, self.vloaded) | self.stale & !(self.turn | FLOW.back[t]) != 0;
        } else if FLOW.on {
            self.flush(FLOW.mem[t]);
            self.wrong |= FLOW.keep[t] & !set_of(self.loaded, self.vloaded) != 0;
            FLOW.stale[t] |= self.stale & !FLOW.mem[t];
        }
    }
    /// register n or zero, of the width
    unsafe fn rz(&mut self, n: u32, sf: bool) {
        if n == 31 {
            self.c(0, sf);
        } else {
            self.usex(n);
            self.get(L_X + n);
            if !sf {
                self.b(0xa7);
            }
        }
    }
    /// register n or the stack pointer, 64 bits
    unsafe fn rsp(&mut self, n: u32) {
        self.usex(n);
        self.get(L_X + n);
    }
    /// writes the value on the stack to register n; 31 is the zero register
    unsafe fn wz(&mut self, n: u32, sf: bool) {
        if n == 31 {
            self.b(0x1a);
        } else {
            if !sf {
                self.b(0xad);
            }
            self.setx(n);
        }
    }
    unsafe fn wsp(&mut self, n: u32, sf: bool) {
        if !sf {
            self.b(0xad);
        }
        self.setx(n);
    }
    /// V registers are like X registers.
    unsafe fn vget(&mut self, n: u32) {
        self.usev(n);
        self.get(L_V + n);
    }
    unsafe fn usev(&mut self, n: u32) {
        self.make(n);
        let bit = 1 << n;
        if self.vloaded & bit == 0 {
            self.vread |= bit;
            self.wrong |= self.stale & (bit as Set) << 32 != 0;
            self.vload(n);
            if self.extra == 0 {
                self.vloaded |= bit;
            }
        }
    }
    unsafe fn vset(&mut self, n: u32) {
        for dbl in 0..2 {
            if self.w.open[dbl] >> n & 1 != 0 {
                self.add_up(n, dbl);
            }
        }
        self.set(L_V + n);
        self.moved(n);
        self.vwritten |= 1 << n;
        if !self.later(1 << 32 << n) {
            self.vstore(n);
        }
        if self.extra == 0 {
            self.vloaded |= 1 << n;
        }
    }
    unsafe fn vstore(&mut self, n: u32) {
        self.make(n);
        self.cnt(8);
        self.regs();
        self.get(L_V + n);
        self.simd(11);
        self.u(3);
        self.u(288 + 16 * n);
    }
    /// V n has another value now
    fn moved(&mut self, n: u32) {
        if self.vcopy.0 == n || self.vcopy.1 == n {
            self.vcopy = (32, 32);
        }
        self.low[n as usize] = 16;
        self.kept[n as usize] = 0;
        self.keys = self.keys.map(|k| k & !(1 << n));
        self.reversed &= !(1 << n);
        for f in self.finite.iter_mut().chain(&mut self.normal) {
            *f &= !(1 << n);
        }
        for l in &mut self.lanes {
            if l.0 == n {
                l.0 = 32;
            }
        }
    }
    /// All that is not zero in V n is in its low bytes, and `finite`: its lanes are finite numbers of
    /// this size. (Singles that are no NaN and no infinity are none as doubles either.)
    fn known(&mut self, n: u32, bytes: u8, finite: Option<bool>) {
        if self.extra == 0 {
            self.low[n as usize] = bytes;
            if let Some(dbl) = finite {
                self.finite[1] |= 1 << n;
                self.finite[0] |= (!dbl as u32) << n;
            }
        }
    }
    /// has none of these registers an infinity or a NaN?
    fn finite(&self, regs: &[u32], dbl: bool) -> bool {
        regs.iter().all(|&n| self.finite[dbl as usize] >> n & 1 != 0)
    }
    /// are these registers zero above their low bytes?
    fn clean(&self, regs: &[u32], bytes: u8) -> bool {
        regs.iter().all(|&n| self.low[n as usize] <= bytes)
    }
    unsafe fn vload(&mut self, n: u32) {
        self.cnt(7);
        self.regs();
        self.simd(0);
        self.u(3);
        self.u(288 + 16 * n);
        self.set(L_V + n);
    }

    /// Calls the code of the interpreter for one instruction, which reads and writes the
    /// registers in memory: X x (31: none) and V rd if `v`. They are read again at their
    /// next use. The instruction is left to the interpreter if the helper refuses it.
    unsafe fn helper(&mut self, insn: u32, kind: u32, x: u32, v: bool) {
        let rd = insn & 31;
        self.helped |= 1;
        self.observed();
        self.regs();
        self.c32(insn);
        self.c32(kind);
        self.cpu_call(match kind {
            0 => sha3_helper,
            1 => sha2_helper,
            2 => aes_helper,
            _ => crypto_helper,
        });
        self.bail_if();
        if v {
            self.moved(rd);
            self.vwritten |= 1 << rd;
            self.vloaded &= !(1 << rd);
            if self.in_loop {
                self.vload(rd);
                self.vloaded |= 1 << rd;
            }
        }
        if x != 31 {
            self.xwritten |= 1 << x;
            self.loaded &= !(1 << x);
            if self.in_loop {
                self.xload(x);
                self.loaded |= 1 << x;
            }
        }
    }

    /// CRC32[C]{B,H,W,X}, as `interp::crc32`
    unsafe fn crc32(&mut self, insn: u32) {
        let (rn, rm) = ((insn >> 5) & 31, (insn >> 16) & 31);
        let n = 1u32 << ((insn >> 10) & 3);
        let table = &raw const crate::interp::CRC_TABLE[((insn >> 12) & 1) as usize] as u32;
        self.rz(rn, false);
        self.b(0xad);
        self.rz(rm, true);
        self.b(0x85);
        self.set(T1);
        for i in 0..n {
            // the byte times 4
            self.get(T1);
            if i == 0 {
                self.c64(2);
                self.b(0x86);
            } else {
                self.c64(8 * i as u64 - 2);
                self.b(0x88);
            }
            self.b(0xa7);
            self.c32(0x3fc);
            self.b(0x71);
            if cfg!(feature = "smp") {
                self.own(table);
                self.b(0x6a);
                self.mem(0x28, 2, off(table) + (n - 1 - i) * 1024);
            } else {
                self.mem(0x28, 2, table + (n - 1 - i) * 1024);
            }
            if i > 0 {
                self.b(0x73);
            }
        }
        if n < 4 {
            self.rz(rn, false);
            self.c32(8 * n);
            self.b(0x76);
            self.b(0x73);
        }
        self.wz(insn & 31, false);
    }

    // --- leaving ---
    /// The interpreter must run this instruction if the i32 on the stack is not zero.
    #[inline(never)]
    unsafe fn bail_if(&mut self) {
        self.looks |= O_BAIL;
        self.wrong |= FLOW.on && FLOW.looks[self.cur] & O_BAIL == 0;
        if self.always != self.grown.0 {
            self.grown = (self.always, self.grown.1 + 1);
        }
        let (at, again) = if !self.w.on {
            (self.cur, 0)
        } else if self.w.kept == 0 {
            (self.w.first, 0)
        } else {
            (self.w.first, self.w.last + 1 - self.w.first)
        };
        let label = self.owe();
        // registers that these labels store, whose value is still to be made
        let late = if label == 0 { 0 } else { self.unsettled(self.owe) };
        if late != 0 {
            self.if_();
            self.make_all(late);
        }
        self.c32((at | (at - self.start) << IDX_BITS | again << (IDX_BITS + 10)) as u32);
        self.set(L_IDX);
        if late != 0 {
            let d = self.extra + self.in_loop as u32 + self.owing as u32 - label;
            self.br(d);
            self.end();
            return;
        }
        self.b(0x0d);
        let d = self.extra + if label == 0 { self.outer } else { self.in_loop as u32 + self.owing as u32 - label };
        self.u(d);
    }
    /// Another CPU may change two words at H at once: then an atomic instruction for one of them
    /// is for the interpreter (`smp::half`).
    #[cfg(feature = "smp")]
    unsafe fn no_pairs(&mut self) {
        self.get(H);
        self.c32(12);
        self.b(0x76);
        self.c32(crate::share::NPAIRS - 1);
        self.b(0x71);
        self.mem(0x2d, 0, crate::share::PAIRS);
        self.bail_if();
    }
    #[cfg(not(feature = "smp"))]
    unsafe fn no_pairs(&mut self) {}
    /// counts the instructions of the block up to and with the current one
    unsafe fn count(&mut self) {
        let p0 = self.p;
        self.get(L_LEFT);
        self.c32((self.cur + 1 - self.start) as u32);
        self.b(0x6b);
        self.set(L_LEFT);
        sized(7, p0, self.p);
    }
    /// goes on at the instruction `t` of the page (from 1024 on: the next page)
    unsafe fn goto(&mut self, t: usize, check: bool) {
        if t < 1024 && self.leader[t] == 2 {
            let again = self.in_loop && t == self.start;
            let later = self.bidx[t] as u32 > self.k;
            if !again && !later {
                if self.live[t] {
                    self.save_flags();
                }
                self.flush(!0);
            }
            if check {
                // out of budget: leave
                self.get(L_LEFT);
                self.c32(0);
                self.b(0x4c);
                self.if_();
                if again {
                    if self.live_to(t) {
                        self.save_flags();
                    }
                    self.flush(!0);
                }
                self.page_pc(t);
                self.br_exit(X_JUMP);
                self.end();
            }
            if again {
                self.edge(t);
                self.br(self.extra);
            } else if later {
                // its label is one of the open blocks
                self.edge(t);
                let d = self.extra + self.outer - self.inner[t] as u32;
                self.br(d);
            } else {
                self.c32(self.block_at(t));
                self.set(L_IDX);
                self.br_top();
            }
        } else {
            self.save_flags();
            self.page_pc(t);
            self.flush(!0);
            self.leave(if self.call { X_CALL } else { X_JUMP });
        }
    }
    /// what the dispatch takes for the block at the instruction `t`; if there is none, a number that no block has
    fn block_at(&self, t: usize) -> u32 {
        match self.map {
            Some(_) if self.leader[t] == 2 => self.bidx[t] as u32,
            Some(_) => 1023,
            None => t as u32,
        }
    }
    unsafe fn page_pc(&mut self, t: usize) {
        let p0 = self.p;
        self.get(PBASE);
        self.c64(t as u64 * 4);
        self.b(0x7c);
        self.set(NPC);
        sized(6, p0, self.p);
    }
    /// An exit to another page, with its cell: where it went the last time, the pc (with
    /// the number of the address space, see `mmu::XGEN`) and the slot of its module.
    ///
    /// Every module is an instance of its own, and the instance and the memory of the
    /// next module come out of the entry of the table. An index that comes out of the code
    /// TLB makes that one chain of loads from jump to jump (~10 ns). So the index is what
    /// the cell says, at an address that is a constant of the exit, and the rest is only
    /// compared. The cells of a page are found by its bytes: so the bytes of a module do
    /// not depend on where its page is, and the engine keeps the compiled code of a module
    /// for the next module of the same bytes (the next pod of the same image).
    unsafe fn leave(&mut self, kind: u32) {
        self.looks |= O_EXIT;
        self.cnt(9);
        self.cnt(9 + kind as usize);
        let p0 = self.p;
        let mut site = (self.ncells % NCELLS) * 16;
        self.ncells += 1;
        let mut kind = kind;
        if kind == X_CALL {
            if self.cur + 1 < 1024 {
                site |= (self.cur as u32 + 1) << 11 | self.block_at(self.cur + 1) << 21;
            } else {
                // it returns to the next page: a jump, and its return is one
                self.get(L_DEPTH);
                self.c32(64);
                self.b(0x6a);
                self.set(L_DEPTH);
                kind = X_JUMP;
            }
        }
        self.c32(site);
        self.set(SITE);
        self.br_exit(kind);
        sized(3, p0, self.p);
    }
    /// The pc is the i64 on the stack: goes on there, inside the module if it can.
    unsafe fn goto_dyn(&mut self, op: Op) {
        self.set(NPC);
        self.flush(!0);
        // a call and its return are a call and a return of modules, also in one page
        if op == Op::Br || !CHAIN {
            self.get(NPC);
            self.get(PBASE);
            self.b(0x85);
            self.c64(!0xffc);
            self.b(0x83);
            self.b(0x50);
            self.get(L_LEFT);
            self.c32(0);
            self.b(0x4a);
            self.b(0x71);
            self.if_();
            self.get(NPC);
            self.b(0xa7);
            self.c32(2);
            self.b(0x76);
            self.c32(1023);
            self.b(0x71);
            if let Some(m) = self.map {
                self.mem(0x2d, 0, MAPS_AT + m as u32 * 1024);
            }
            self.set(L_IDX);
            self.br_top();
            self.end();
        }
        self.leave(match op {
            Op::Ret => X_RET,
            Op::Blr => X_CALL,
            _ => X_JUMP,
        });
    }
    /// the address of the current instruction plus an offset
    unsafe fn pcrel(&mut self, off: i64) {
        self.get(PBASE);
        self.c64((self.cur as i64 * 4 + self.pcadj + off) as u64);
        self.b(0x7c);
    }
    /// The function that the current instruction calls, if it can be compiled here: its
    /// instructions, how many, and whether a cell has to say that they are the ones at the target.
    /// `off`: the distance of a BL.
    unsafe fn callee(&self, off: Option<i64>) -> Option<(*const u32, u32, bool)> {
        let src = &*self.src;
        if self.cur >= 1023 || self.noinl[self.cur] {
            return None;
        }
        let t = off.map_or(-1, |off| self.cur as i64 + off / 4);
        if (0..1024).contains(&t) {
            let words = src.code.as_ptr().add(t as usize);
            let n = leaf(words, 1024 - t as usize, None)?;
            // the page drops its module when code changes that ran in it
            return (t as usize..t as usize + n as usize).all(|i| bit(&src.ran, i)).then_some((words, n, false));
        }
        let c = src.callee[..src.callees as usize].iter().find(|c| c.from as usize == self.cur)?;
        Some((c.words.as_ptr(), c.n, true))
    }
    /// The code of a call whose target is the function `words`: its instructions in the
    /// place of the call (X30 is written; the target of a BLR is in NPC). For another page
    /// a cell says that the address has these instructions (`inline_helper`); if not, the
    /// call is a call. None: they cannot be compiled, and Done::End if they end with a jump.
    unsafe fn inline(&mut self, to: Option<i64>, words: *const u32, n: u32, ask: bool) -> Option<Done> {
        let (before, cells0) = (self.state(), self.ncells);
        if ask {
            let site = (self.ncells % NCELLS) * 16;
            self.ncells += 1;
            if let Some(off) = to {
                self.pcrel(off);
                self.set(NPC);
            }
            self.cell(site, 0x29, 3, 0);
            self.own(LEAF_XGEN_AT);
            self.mem(0x29, 3, off(LEAF_XGEN_AT));
            self.b(0x85);
            self.get(NPC);
            self.b(0x85);
            self.c64(leaf_mark(words, n));
            self.b(0x52);
            self.if_();
            // not the address of the last time: ask, unless this call goes to other
            // functions all the time
            self.c32(1);
            self.set(INL);
            self.cell(site, 0x28, 2, 12);
            self.c32(INLINE_MISSES);
            self.b(0x49);
            self.if_();
            self.regs();
            self.get(NPC);
            self.mem(0x37, 3, 256);
            for k in 0..n.div_ceil(2) {
                let word = |k: u32| if k < n { *words.add(k as usize) as u64 } else { 0 };
                self.own(LEAF_AT);
                self.c64(word(2 * k) | word(2 * k + 1) << 32);
                self.mem(0x37, 3, off(LEAF_AT) + 8 * k);
            }
            self.regs();
            self.own_ptr(self.cells + site);
            self.c32(n);
            self.cpu_call(inline_helper);
            self.b(0x45);
            self.set(INL);
            self.end();
            self.get(INL);
            self.if_();
            self.dbg(8);
            match to {
                Some(off) => {
                    self.count();
                    self.call = true;
                    self.jump(off);
                    self.call = false;
                }
                _ => {
                    self.save_flags();
                    self.count();
                    self.get(NPC);
                    self.goto_dyn(Op::Blr);
                }
            }
            self.end();
            self.end();
        }
        self.dbg(7);
        for k in 0..n - 1 {
            let w = *words.add(k as usize);
            self.pcadj = to.unwrap_or(0) + 4 * k as i64;
            let done = self.insn(w);
            self.pcadj = 0;
            if done != Done::Next {
                self.back(&before);
                self.ncells = cells0;
                self.noinl[self.cur] = true;
                return None;
            }
        }
        self.inlined += 1;
        self.get(L_LEFT);
        self.c32(n);
        self.b(0x6b);
        self.set(L_LEFT);
        #[cfg(feature = "prof")]
        for _ in 0..n {
            self.prof_add(Some(self.cur as u32 * 8), 0);
        }
        let last = *words.add(n as usize - 1);
        if decode(last) == Op::Br {
            // the call itself: the function there returns behind it
            self.save_flags();
            self.count();
            self.rz((last >> 5) & 31, true);
            self.goto_dyn(Op::Blr);
            return Some(Done::End);
        }
        Some(Done::Next)
    }
    /// Before a loop that goes on in the next page: are its instructions there? A cell says so for the address of the
    /// loop, or `next_helper`. If not, the interpreter goes on.
    unsafe fn ask_next_page(&mut self) {
        let src = &*self.src;
        let (n, words) = (src.tail, src.next.as_ptr());
        let site = (self.ncells % NCELLS) * 16;
        self.ncells += 1;
        self.page_pc(self.start);
        self.cell(site, 0x29, 3, 0);
        self.own(LEAF_XGEN_AT);
        self.mem(0x29, 3, off(LEAF_XGEN_AT));
        self.b(0x85);
        self.get(NPC);
        self.b(0x85);
        self.c64(leaf_mark(words, n));
        self.b(0x52);
        self.if_();
        self.regs();
        self.get(NPC);
        self.mem(0x37, 3, 256);
        for k in 0..n.div_ceil(2) {
            self.own(NEXT_AT);
            self.c64(*words.add(2 * k as usize) as u64 | (if 2 * k + 1 < n { *words.add(2 * k as usize + 1) } else { 0 } as u64) << 32);
            self.mem(0x37, 3, off(NEXT_AT) + 8 * k);
        }
        self.regs();
        self.own_ptr(self.cells + site);
        self.c32(n);
        self.cpu_call(next_helper);
        self.b(0x45);
        self.if_();
        if self.live[self.start] {
            self.save_flags();
        }
        self.flush(!0);
        self.c32(self.start as u32);
        self.set(L_IDX);
        self.br(self.extra + self.outer);
        self.end();
        self.end();
    }
    /// loads a field of the cell of a site
    unsafe fn cell(&mut self, site: u32, op: u8, align: u32, field: u32) {
        if cfg!(feature = "smp") {
            self.own(self.cells);
            self.mem(op, align, off(self.cells) + site + field);
        } else {
            self.c32(site);
            self.mem(op, align, self.cells + field);
        }
    }
    /// a direct jump to pc + off
    unsafe fn jump(&mut self, off: i64) {
        let t = self.cur as i64 + off / 4;
        if (0..1024).contains(&t) && !(self.call && CHAIN) {
            self.goto(t as usize, t as usize <= self.cur);
        } else {
            self.save_flags();
            self.pcrel(off);
            self.set(NPC);
            self.flush(!0);
            self.leave(if self.call { X_CALL } else { X_JUMP });
        }
    }

    /// The taken side of a conditional branch, if the i32 on the stack is not zero. The
    /// block goes on after it.
    unsafe fn side_exit(&mut self, off: i64) {
        self.if_();
        self.count();
        self.jump(off);
        self.end();
        if FLOW.on && self.in_loop && self.cur as i64 + off / 4 == self.start as i64 {
            // behind the loop: what the rest of the block wants in memory
            self.flush(FLOW.need[self.cur]);
        }
    }

    // --- memory ---
    /// An access that may be part of a group: the check of the group covers all of its
    /// bytes, the others only add their offset.
    unsafe fn access_g(&mut self, size: u32, write: bool) {
        let i = self.cur;
        let g = self.gl[i] as usize;
        let d = self.gd[i] as u32;
        if g == i + 1 {
            self.get(T0);
            if d != 0 {
                self.c64(d as u64);
                self.b(0x7d);
            }
            self.set(T3);
            self.access_at(T3, self.gh[i] as u32, write);
            self.get(H);
            self.set(HG + write as u32);
            self.led[write as usize] = g as u16;
        } else if g != 0 && self.led[write as usize] == g as u16 {
            self.cnt(3);
            self.get(HG + write as u32);
            self.set(H);
        } else {
            self.access(size, write);
            return;
        }
        if d != 0 {
            self.get(H);
            self.c32(d);
            self.b(0x6a);
            self.set(H);
        }
    }
    /// The address is in T0: checks the TLB and puts the host address into H.
    unsafe fn access(&mut self, size: u32, write: bool) {
        self.access_at(T0, size, write)
    }
    unsafe fn access_at(&mut self, a: u32, size: u32, write: bool) {
        self.cnt(2);
        let p0 = self.p;
        self.get(TLB);
        self.get(a);
        self.b(0xa7);
        self.c32(12 - 5);
        self.b(0x76);
        self.c32((mmu::TLB_MASK as u32) << 5);
        self.b(0x71);
        self.b(0x6a);
        self.tee(E);
        self.mem(0x29, 3, if write { offset_of!(mmu::TlbEntry, w) } else { offset_of!(mmu::TlbEntry, r) } as u32);
        self.get(a);
        if size > 1 {
            self.c64(size as u64 - 1);
            self.b(0x7c);
        }
        self.c64(12);
        self.b(0x88);
        self.b(0x52);
        self.bail_if();
        if COUNT {
            let w = self.word(self.cur);
            if (w >> 5) & 31 == 31 && w & 0x3b00_0000 != 0x1800_0000 {
                self.cnt(18);
            }
            // an address below the area of mmap and the stacks: the program, its data and brk
            let c = &raw const CNT[19] as u32;
            self.own(c);
            self.own(c);
            self.mem(0x29, 3, off(c));
            self.get(a);
            self.c64(44);
            self.b(0x88);
            self.c64(15);
            self.b(0x52);
            self.b(0xad);
            self.b(0x7c);
            self.mem(0x37, 3, off(c));
            if write {
                self.cnt(16);
            } else {
                // a load from a page that the program may write and has written
                let c = &raw const CNT[17] as u32;
                self.own(c);
                self.own(c);
                self.mem(0x29, 3, off(c));
                self.get(E);
                self.mem(0x29, 3, 8);
                self.get(E);
                self.mem(0x29, 3, 16);
                self.b(0x51);
                self.b(0xad);
                self.b(0x7c);
                self.mem(0x37, 3, off(c));
            }
        }
        self.get(a);
        self.b(0xa7);
        self.get(E);
        self.mem(0x28, 2, offset_of!(mmu::TlbEntry, addend) as u32);
        self.b(0x6a);
        self.set(H);
        sized(2, p0, self.p);
    }

    // --- flags ---
    /// calls a function of the CPU with the three i32 on the stack
    unsafe fn cpu_call(&mut self, f: extern "C" fn(*mut crate::Regs, u32, i32) -> i32) {
        self.helped |= 2;
        self.c32(f as *const () as usize as u32);
        self.b(0x11);
        self.u(1);
        self.u(1);
    }
    /// NZCV is the one of a - b or a + b; a and b are in the locals (T1, T2) or (I0, I1).
    unsafe fn flags_addsub(&mut self, sf: bool, sub: bool) {
        let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
        self.get(a);
        self.set(if sf { FA } else { GA });
        self.get(b);
        self.set(if sf { FB } else { GB });
        self.lazy(if sub { K_SUB } else { K_ADD }, sf);
    }
    /// NZCV of the result of a logical operation, on the stack; leaves it there
    unsafe fn flags_logic(&mut self, sf: bool) {
        self.tee(if sf { FA } else { GA });
        self.lazy(K_LOGIC, sf);
    }
    /// NZCV is from now on what FA and FB (GA and GB) say
    unsafe fn lazy(&mut self, kind: u8, sf: bool) {
        self.fl = Fl { kind, sf, imm: None, saved: false, float: 0 };
    }
    /// NZCV is from now on the value of NZ, which the caller set
    unsafe fn eager(&mut self) {
        self.lazy(K_NZ, true);
    }
    /// The flags leave the block: writes them to FLAGS.
    unsafe fn save_flags(&mut self) {
        let Fl { kind, sf, imm, saved, .. } = self.fl;
        if saved {
            return;
        }
        let at = FLAGS_AT;
        self.cnt(6);
        let p0 = self.p;
        if kind == K_NZ {
            self.own(at);
            self.get(NZ);
            self.mem(0x36, 2, off(at) + 4);
            self.own(at);
            self.c32(0);
            self.mem(0x36, 2, off(at));
        } else {
            for (i, l64, l32) in [(0, FA, GA), (1, FB, GB)] {
                if i == 0 || kind != K_LOGIC {
                    self.own(at);
                    self.get(if sf { l64 } else { l32 });
                    self.mem(if sf { 0x37 } else { 0x36 }, 2, off(at) + 8 + 8 * i);
                }
            }
            if let Some(imm) = imm {
                self.own(at);
                self.c32(imm);
                self.mem(0x36, 2, off(at) + 4);
            } else if kind == K_ADC {
                self.own(at);
                self.get(CIN);
                self.mem(0x36, 2, off(at) + 4);
            }
            self.own(at);
            self.c32(kind as u32 * 2 - !sf as u32);
            if imm.is_some() {
                self.c32(0);
                self.get(CC);
                self.b(0x1b);
            }
            self.mem(0x36, 2, off(at));
        }
        sized(4, p0, self.p);
        if self.extra == 0 {
            self.fl.saved = true;
        }
    }
    /// The flags of FLAGS in the locals of a form. If they cannot have it, the interpreter runs the
    /// first instruction of the block. `depth`: the label for that.
    unsafe fn flags_from_memory(&mut self, l: usize, form: u16, depth: u32) {
        let Fl { kind, sf, imm, .. } = Fl::of(form, true);
        if kind == K_NZ {
            self.need_nz_of_memory();
            return;
        }
        let at = FLAGS_AT;
        self.own(at);
        self.mem(0x28, 2, off(at));
        self.c32(kind as u32 * 2 - !sf as u32);
        self.b(0x47);
        self.b(0x04);
        self.b(0x40);
        self.c32(l as u32);
        self.set(L_IDX);
        self.c32(0);
        self.c32(kind as u32 * 2 - !sf as u32);
        self.c32(0);
        self.cpu_call(flags_as);
        self.b(0x0d);
        self.u(depth + 1);
        self.b(0x0b);
        for (i, l64, l32) in [(0, FA, GA), (1, FB, GB)] {
            if i == 0 || kind != K_LOGIC {
                self.own(at);
                self.mem(if sf { 0x29 } else { 0x28 }, 2, off(at) + 8 + 8 * i);
                self.set(if sf { l64 } else { l32 });
            }
        }
        if imm.is_some() {
            self.c32(1);
            self.set(CC);
        } else if kind == K_ADC {
            self.own(at);
            self.mem(0x28, 2, off(at) + 4);
            self.set(CIN);
            self.carry_out(sf);
        }
    }
    /// a + b + carry of K_ADC on the stack
    unsafe fn adc_sum(&mut self, sf: bool) {
        self.get(if sf { FA } else { GA });
        self.get(if sf { FB } else { GB });
        self.ar(0x6a, sf);
        self.get(CIN);
        if sf {
            self.b(0xad);
        }
        self.ar(0x6a, sf);
    }
    /// CC of K_ADC: the sum is less than a, or the same with a carry in
    unsafe fn carry_out(&mut self, sf: bool) {
        let a = if sf { FA } else { GA };
        self.adc_sum(sf);
        self.get(a);
        self.cmp(0x49, sf);
        self.adc_sum(sf);
        self.get(a);
        self.cmp(0x46, sf);
        self.get(CIN);
        self.b(0x71);
        self.b(0x72);
        self.set(CC);
    }
    unsafe fn need_nz_of_memory(&mut self) {
        for _ in 0..3 {
            self.c32(0);
        }
        self.cpu_call(flags_helper);
        self.set(NZ);
    }
    /// N and Z of the i64 in MR, or'ed to the i32 on the stack, into NZ
    unsafe fn nz_of_mr(&mut self) {
        self.get(MR);
        self.c64(32);
        self.b(0x88);
        self.b(0xa7);
        self.c32(0x8000_0000);
        self.b(0x71);
        self.b(0x72);
        self.get(MR);
        self.b(0x50);
        self.c32(30);
        self.b(0x74);
        self.b(0x72);
        self.set(NZ);
    }
    /// C and V of MA - MB = MR (or MA + MB) as bits 29 and 28, on the stack
    unsafe fn cv_of_mr(&mut self, sub: bool) {
        if sub {
            self.get(MA);
            self.get(MB);
            self.b(0x5a);
        } else {
            self.get(MR);
            self.get(MA);
            self.b(0x54);
        }
        self.c32(29);
        self.b(0x74);
        self.v_of_mr(sub);
    }
    /// the same V, or'ed to the i32 on the stack
    unsafe fn v_of_mr(&mut self, sub: bool) {
        self.get(MA);
        self.get(MB);
        self.b(0x85);
        if !sub {
            self.c64(!0);
            self.b(0x85);
        }
        self.get(MA);
        self.get(MR);
        self.b(0x85);
        self.b(0x83);
        self.c64(63);
        self.b(0x88);
        self.b(0xa7);
        self.c32(28);
        self.b(0x74);
        self.b(0x72);
    }
    /// Makes NZ the flags. A flag operation of 32 bits is the one of 64 bits with the
    /// operands shifted up by 32.
    unsafe fn need_nz(&mut self) {
        let Fl { kind, sf, imm, saved, .. } = self.fl;
        match kind {
            K_NZ => return,
            K_MEM => self.need_nz_of_memory(),
            _ => {
                for (m, l64, l32) in [(MA, FA, GA), (MB, FB, GB)] {
                    if m == MB && kind == K_LOGIC {
                        break;
                    }
                    if sf {
                        self.get(l64);
                    } else {
                        self.get(l32);
                        self.b(0xad);
                        self.c64(32);
                        self.b(0x86);
                    }
                    self.set(m);
                }
                self.get(MA);
                if kind != K_LOGIC {
                    self.get(MB);
                    self.b(if kind == K_SUB { 0x7d } else { 0x7c });
                }
                if kind == K_ADC {
                    self.get(CIN);
                    self.b(0xad);
                    if !sf {
                        self.c64(32);
                        self.b(0x86);
                    }
                    self.b(0x7c);
                }
                self.set(MR);
                if kind == K_LOGIC {
                    self.c32(0);
                } else if kind == K_ADC {
                    self.get(CC);
                    self.c32(29);
                    self.b(0x74);
                    self.v_of_mr(false);
                } else {
                    self.cv_of_mr(kind == K_SUB);
                }
                self.nz_of_mr();
                if let Some(imm) = imm {
                    self.get(NZ);
                    self.c32(imm);
                    self.get(CC);
                    self.b(0x1b);
                    self.set(NZ);
                }
            }
        }
        if self.extra == 0 {
            self.fl = Fl { kind: K_NZ, sf: true, imm: None, saved, float: 0 };
        }
    }
    /// Pushes 1 if the condition holds for the operands of the last flag operation, if that
    /// is a comparison of them.
    unsafe fn simple(&mut self, kind: u8, sf: bool, cond: u32) -> bool {
        let (a, b) = if sf { (FA, FB) } else { (GA, GB) };
        match kind {
            // an FCMP, not of a NaN
            K_SUB if self.fl.float != 0 => {
                let dbl = self.fl.float == 2;
                let op = match cond {
                    0 => 0x5b,
                    1 => 0x5c,
                    3 | 4 | 11 => 0x5d,
                    8 | 12 => 0x5e,
                    9 | 13 => 0x5f,
                    2 | 5 | 10 => 0x60,
                    _ => {
                        self.c32(cond - 6);
                        return true;
                    }
                };
                self.get(if dbl { DA } else { SA });
                self.get(if dbl { DB } else { SB });
                self.b(if dbl { op + 6 } else { op });
            }
            K_SUB if cond != 6 && cond != 7 => {
                self.get(a);
                self.get(b);
                let op = match cond {
                    0 => 0x46,
                    1 => 0x47,
                    2 => 0x4f,
                    3 => 0x49,
                    8 => 0x4b,
                    9 => 0x4d,
                    10 => 0x4e,
                    11 => 0x48,
                    12 => 0x4a,
                    13 => 0x4c,
                    _ => {
                        self.ar(0x6b, sf);
                        self.c(0, sf);
                        if cond == 4 {
                            0x48
                        } else {
                            0x4e
                        }
                    }
                };
                self.cmp(op, sf);
            }
            // the carry: the sum is less than an operand
            K_ADD if matches!(cond, 2 | 3) => {
                self.get(a);
                self.get(b);
                self.ar(0x6a, sf);
                self.get(a);
                self.cmp(if cond == 2 { 0x49 } else { 0x4f }, sf);
            }
            K_ADD if matches!(cond, 0 | 1 | 4 | 5) => {
                self.get(a);
                self.get(b);
                self.ar(0x6a, sf);
                self.c(0, sf);
                self.cmp([0x46, 0x47, 0, 0, 0x48, 0x4e][cond as usize], sf);
            }
            K_ADC if matches!(cond, 0..=5 | 8..=11) => {
                match cond {
                    2 | 3 | 8 | 9 => {
                        self.get(CC);
                        if cond & 1 != 0 {
                            self.b(0x45);
                        }
                    }
                    10 | 11 => {
                        // the sign of the sum, turned around by an overflow
                        for l in [a, b] {
                            self.get(l);
                            self.adc_sum(sf);
                            self.ar(0x73, sf);
                        }
                        self.ar(0x71, sf);
                        self.adc_sum(sf);
                        self.ar(0x73, sf);
                    }
                    _ => self.adc_sum(sf),
                }
                if cond >= 8 && cond < 10 {
                    self.adc_sum(sf);
                }
                if !matches!(cond, 2 | 3) {
                    self.c(0, sf);
                    self.cmp([0x46, 0x47, 0, 0, 0x48, 0x4e, 0, 0, 0x47, 0x46, 0x4e, 0x48][cond as usize], sf);
                }
                if cond == 8 {
                    self.b(0x71);
                } else if cond == 9 {
                    self.b(0x72);
                }
            }
            K_LOGIC => {
                let op = match cond {
                    0 => 0x46,
                    1 => 0x47,
                    4 | 11 => 0x48,
                    5 | 10 => 0x4e,
                    12 => 0x4a,
                    13 => 0x4c,
                    _ => {
                        // C and V are clear
                        self.c32((cond == 3 || cond == 7 || cond == 9) as u32);
                        return true;
                    }
                };
                self.get(a);
                self.c(0, sf);
                self.cmp(op, sf);
            }
            _ => return false,
        }
        true
    }
    /// pushes 1 if the condition holds, else 0
    unsafe fn cond(&mut self, cond: u32) {
        if cond >= 14 {
            self.c32(1);
            return;
        }
        let Fl { kind, sf, imm, .. } = self.fl;
        if self.simple(kind, sf, cond) {
            if let Some(imm) = imm {
                // the CCMP compared, or it set the flags to imm
                self.get(CC);
                if crate::interp::cond_holds(cond, imm) {
                    self.b(0x45);
                    self.b(0x72);
                } else {
                    self.b(0x71);
                }
            }
            return;
        }
        self.need_nz();
        self.get(NZ);
        // the engine does not turn a comparison of a comparison with 0 into one
        let not = cond & 1 != 0;
        match cond >> 1 {
            0 | 1 | 3 => {
                self.c32([0x4000_0000, 0x2000_0000, 0, 0x1000_0000][cond as usize >> 1]);
                self.b(0x71);
                if not {
                    self.b(0x45);
                } else {
                    self.c32(0);
                    self.b(0x47);
                }
            }
            2 => {
                self.c32(0);
                self.b(if not { 0x4e } else { 0x48 });
            }
            4 => {
                self.c32(0x6000_0000);
                self.b(0x71);
                self.c32(0x2000_0000);
                self.b(if not { 0x47 } else { 0x46 });
            }
            5 => {
                // N == V
                self.get(NZ);
                self.c32(3);
                self.b(0x74);
                self.b(0x73);
                self.c32(0);
                self.b(if not { 0x48 } else { 0x4e });
            }
            _ => {
                // Z == 0 and N == V
                self.get(NZ);
                self.c32(3);
                self.b(0x74);
                self.b(0x73);
                self.get(NZ);
                self.c32(1);
                self.b(0x74);
                self.b(0x72);
                self.c32(0);
                self.b(if not { 0x48 } else { 0x4e });
            }
        }
    }

    /// rm shifted by the immediate of a shifted-register operand
    unsafe fn shifted(&mut self, insn: u32, sf: bool) {
        let amount = (insn >> 10) & 63;
        self.rz((insn >> 16) & 31, sf);
        if amount != 0 {
            self.c(amount as u64, sf);
            self.ar([0x74, 0x76, 0x75, 0x78][((insn >> 22) & 3) as usize], sf);
        }
    }
    /// rm of an extended-register operand, 64 bits wide on the stack or 32
    unsafe fn extended(&mut self, insn: u32, sf: bool) {
        let rm = (insn >> 16) & 31;
        let option = (insn >> 13) & 7;
        let shift = (insn >> 10) & 7;
        self.rz(rm, true);
        match option {
            0 => {
                self.c64(0xff);
                self.b(0x83);
            }
            1 => {
                self.c64(0xffff);
                self.b(0x83);
            }
            2 => {
                self.c64(0xffff_ffff);
                self.b(0x83);
            }
            4 => self.b(0xc2),
            5 => self.b(0xc3),
            6 => self.b(0xc4),
            _ => {}
        }
        if shift != 0 {
            self.c64(shift as u64);
            self.b(0x86);
        }
        if !sf {
            self.b(0xa7);
        }
    }
    /// a - b or a + b from the locals into rd, with the flags if asked
    unsafe fn addsub(&mut self, insn: u32, sf: bool, sub: bool, flags: bool, rd_sp: bool) {
        let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
        self.get(a);
        self.get(b);
        self.ar(if sub { 0x6b } else { 0x6a }, sf);
        if flags {
            self.flags_addsub(sf, sub);
        }
        if rd_sp {
            self.wsp(insn & 31, sf)
        } else {
            self.wz(insn & 31, sf)
        }
    }
    /// byte swap of the value in the local (T1 or I0) in groups of `bytes`
    unsafe fn rev(&mut self, sf: bool, bytes: u32) {
        let l = if sf { T1 } else { I0 };
        let m8: u64 = 0x00ff_00ff_00ff_00ff;
        let m16: u64 = 0x0000_ffff_0000_ffff;
        // swap the bytes of every 16 bits
        self.get(l);
        self.c(m8, sf);
        self.ar(0x71, sf);
        self.c(8, sf);
        self.ar(0x74, sf);
        self.get(l);
        self.c(8, sf);
        self.ar(0x76, sf);
        self.c(m8, sf);
        self.ar(0x71, sf);
        self.ar(0x72, sf);
        if bytes >= 4 {
            if sf {
                self.set(l);
                self.get(l);
                self.c64(m16);
                self.b(0x83);
                self.c64(16);
                self.b(0x86);
                self.get(l);
                self.c64(16);
                self.b(0x88);
                self.c64(m16);
                self.b(0x83);
                self.b(0x84);
            } else {
                self.c32(16);
                self.b(0x77);
            }
        }
        if bytes == 8 {
            self.c64(32);
            self.b(0x89);
        }
    }
    /// reverses the bits of every byte of the value in the local
    unsafe fn rbit_bytes(&mut self, sf: bool) {
        let l = if sf { T1 } else { I0 };
        for (m, sh) in [(0x5555_5555_5555_5555u64, 1u64), (0x3333_3333_3333_3333, 2), (0x0f0f_0f0f_0f0f_0f0f, 4)] {
            self.get(l);
            self.c(m, sf);
            self.ar(0x71, sf);
            self.c(sh, sf);
            self.ar(0x74, sf);
            self.get(l);
            self.c(sh, sf);
            self.ar(0x76, sf);
            self.c(m, sf);
            self.ar(0x71, sf);
            self.ar(0x72, sf);
            self.set(l);
        }
    }
    /// the 128 bits of the product of the two values on the stack: the low half, then the high one
    unsafe fn mul_wide(&mut self, signed: bool) {
        self.b(0xfc);
        self.b(if signed { 0x15 } else { 0x16 });
    }
    /// the high 64 bits of T1 * T2 (unsigned) on the stack
    unsafe fn umulh(&mut self) {
        let m: u64 = 0xffff_ffff;
        // T3 = a_hi * b_lo + (a_lo * b_lo >> 32)
        self.get(T1);
        self.c64(32);
        self.b(0x88);
        self.get(T2);
        self.c64(m);
        self.b(0x83);
        self.b(0x7e);
        self.get(T1);
        self.c64(m);
        self.b(0x83);
        self.get(T2);
        self.c64(m);
        self.b(0x83);
        self.b(0x7e);
        self.c64(32);
        self.b(0x88);
        self.b(0x7c);
        self.set(T3);
        // a_hi * b_hi + (T3 >> 32) + ((a_lo * b_hi + (T3 & m)) >> 32)
        self.get(T1);
        self.c64(32);
        self.b(0x88);
        self.get(T2);
        self.c64(32);
        self.b(0x88);
        self.b(0x7e);
        self.get(T3);
        self.c64(32);
        self.b(0x88);
        self.b(0x7c);
        self.get(T1);
        self.c64(m);
        self.b(0x83);
        self.get(T2);
        self.c64(32);
        self.b(0x88);
        self.b(0x7e);
        self.get(T3);
        self.c64(m);
        self.b(0x83);
        self.b(0x7c);
        self.c64(32);
        self.b(0x88);
        self.b(0x7c);
    }
}

#[derive(PartialEq)]
enum Done {
    /// goes on with the next instruction
    Next,
    /// the block ended with a jump
    End,
    Unsupported,
}

#[inline(always)]
fn fam(op: Op, first: Op, last: Op) -> Option<u32> {
    let (o, a, b) = (op as u16, first as u16, last as u16);
    if o >= a && o <= b {
        Some((o - a) as u32)
    } else {
        None
    }
}

/// the instruction of the page where the direct jump at `i` goes
fn jump_target(insn: u32, i: usize) -> Option<i64> {
    let off = match decode(insn) {
        Op::B | Op::Bl => (insn << 6) as i32 >> 6,
        Op::Bcond | Op::Cbz32 | Op::Cbnz32 | Op::Cbz64 | Op::Cbnz64 => (insn << 8) as i32 >> 13,
        Op::Tbz | Op::Tbnz => (insn << 13) as i32 >> 18,
        _ => return None,
    };
    Some(i as i64 + off as i64)
}

fn imm19(insn: u32) -> i64 {
    (((insn << 8) as i32 >> 13) as i64) << 2
}

impl Jit {
    unsafe fn word(&self, i: usize) -> u32 {
        (*self.src).word(i)
    }

    unsafe fn insn(&mut self, insn: u32) -> Done {
        let op = decode(insn);
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        if let Some(k) = fam(op, Op::AddI32, Op::SubsI64) {
            let (sf, sub, flags) = (k >= 4, k & 2 != 0, k & 1 != 0);
            let imm = (((insn >> 10) & 0xfff) as u64) << (if insn & (1 << 22) != 0 { 12 } else { 0 });
            if !flags {
                self.rsp(rn);
                if !sf {
                    self.b(0xa7);
                }
                if imm != 0 {
                    self.c(imm, sf);
                    self.ar(if sub { 0x6b } else { 0x6a }, sf);
                }
                self.wsp(rd, sf);
            } else {
                let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
                self.rsp(rn);
                if !sf {
                    self.b(0xa7);
                }
                self.set(a);
                // a + imm has the flags of a - -imm, and each condition of that is one comparison
                let minus = !sub && imm != 0;
                let imm = if minus { imm.wrapping_neg() } else { imm };
                self.c(imm, sf);
                self.set(b);
                self.addsub(insn, sf, sub || minus, true, false);
            }
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::AndI32, Op::AndsI64) {
            let sf = k >= 4;
            let imm = crate::sys::BITMASK[((insn >> 10) & 0x1fff) as usize];
            self.rz(rn, sf);
            self.c(imm, sf);
            self.ar([0x71, 0x72, 0x73, 0x71][(k & 3) as usize], sf);
            if k & 3 == 3 {
                self.flags_logic(sf);
                self.wz(rd, sf);
            } else {
                self.wsp(rd, sf);
            }
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Movn32, Op::Movk64) {
            let sf = k >= 3;
            let sh = ((insn >> 21) & 3) * 16;
            let imm = (((insn >> 5) & 0xffff) as u64) << sh;
            match k % 3 {
                0 => self.c64(if sf { !imm } else { !imm & 0xffff_ffff }),
                1 => self.c64(imm),
                _ => {
                    self.rz(rd, true);
                    self.c64(!(0xffffu64 << sh) & if sf { !0 } else { 0xffff_ffff });
                    self.b(0x83);
                    self.c64(imm);
                    self.b(0x84);
                }
            }
            self.wz(rd, true);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Sbfm32, Op::Ubfm64) {
            let sf = k >= 3;
            let w = if sf { 64 } else { 32 };
            let (immr, imms) = ((insn >> 16) & 63, (insn >> 10) & 63);
            let kind = k % 3; // 0 signed, 1 insert, 2 unsigned
            let ones = |n: u32| if n >= 64 { !0u64 } else { (1u64 << n) - 1 };
            if imms >= immr {
                let width = imms - immr + 1;
                match kind {
                    0 => {
                        self.rz(rn, sf);
                        self.c((w - 1 - imms) as u64, sf);
                        self.ar(0x74, sf);
                        self.c((w - 1 - imms + immr) as u64, sf);
                        self.ar(0x75, sf);
                    }
                    2 => {
                        self.rz(rn, sf);
                        if immr != 0 {
                            self.c(immr as u64, sf);
                            self.ar(0x76, sf);
                        }
                        if width < w {
                            self.c(ones(width), sf);
                            self.ar(0x71, sf);
                        }
                    }
                    _ => {
                        self.rz(rd, sf);
                        self.c(!ones(width), sf);
                        self.ar(0x71, sf);
                        self.rz(rn, sf);
                        self.c(immr as u64, sf);
                        self.ar(0x76, sf);
                        self.c(ones(width), sf);
                        self.ar(0x71, sf);
                        self.ar(0x72, sf);
                    }
                }
            } else {
                let width = imms + 1;
                let shift = w - immr;
                match kind {
                    0 => {
                        self.rz(rn, sf);
                        self.c((w - width) as u64, sf);
                        self.ar(0x74, sf);
                        self.c((w - width - shift) as u64, sf);
                        self.ar(0x75, sf);
                    }
                    2 => {
                        self.rz(rn, sf);
                        self.c(ones(width), sf);
                        self.ar(0x71, sf);
                        self.c(shift as u64, sf);
                        self.ar(0x74, sf);
                    }
                    _ => {
                        let mask = ones(width) << shift;
                        self.rz(rd, sf);
                        self.c(!mask, sf);
                        self.ar(0x71, sf);
                        self.rz(rn, sf);
                        self.c(shift as u64, sf);
                        self.ar(0x74, sf);
                        self.c(mask, sf);
                        self.ar(0x71, sf);
                        self.ar(0x72, sf);
                    }
                }
            }
            self.wz(rd, sf);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::And32, Op::Bics64) {
            let sf = k >= 8;
            let k = k & 7;
            if k == 2 && rn == 31 && (insn >> 10) & 63 == 0 {
                // MOV
                self.rz(rm, sf);
                self.wz(rd, sf);
                return Done::Next;
            }
            self.rz(rn, sf);
            self.shifted(insn, sf);
            if k & 1 != 0 {
                self.c(!0, sf);
                self.ar(0x73, sf);
            }
            self.ar([0x71, 0x72, 0x73, 0x71][(k >> 1) as usize], sf);
            if k >= 6 {
                self.flags_logic(sf);
            }
            self.wz(rd, sf);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::AddR32, Op::SubsX64) {
            let ext = k >= 8;
            let k = k & 7;
            let (sf, sub, flags) = (k >= 4, k & 2 != 0, k & 1 != 0);
            let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
            if ext {
                self.rsp(rn);
                if !sf {
                    self.b(0xa7);
                }
            } else {
                self.rz(rn, sf);
            }
            if flags {
                self.set(a);
            }
            if ext {
                self.extended(insn, sf);
            } else {
                self.shifted(insn, sf);
            }
            if flags {
                self.set(b);
                self.addsub(insn, sf, sub, true, false);
            } else {
                self.ar(if sub { 0x6b } else { 0x6a }, sf);
                if ext {
                    self.wsp(rd, sf)
                } else {
                    self.wz(rd, sf)
                }
            }
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Adc32, Op::Sbcs64) {
            let (sf, sub, flags) = (k >= 4, k & 2 != 0, k & 1 != 0);
            let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
            // a + b + C, with b inverted for SBC
            self.rz(rn, sf);
            self.set(a);
            self.rz(rm, sf);
            if sub {
                self.c(!0, sf);
                self.ar(0x73, sf);
            }
            self.set(b);
            self.cond(2);
            if flags {
                self.set(CIN);
                for (l, from) in [(if sf { FA } else { GA }, a), (if sf { FB } else { GB }, b)] {
                    self.get(from);
                    self.set(l);
                }
                self.carry_out(sf);
                self.lazy(K_ADC, sf);
                self.adc_sum(sf);
            } else {
                if sf {
                    self.b(0xad);
                }
                self.get(a);
                self.get(b);
                self.ar(0x6a, sf);
                self.ar(0x6a, sf);
            }
            self.wz(rd, sf);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::CcmR32, Op::CcmI64) {
            let sf = k & 1 != 0;
            let sub = insn & (1 << 30) != 0;
            let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
            self.cond((insn >> 12) & 15);
            self.set(CC);
            self.rz(rn, sf);
            self.set(a);
            if k >= 2 {
                self.c(rm as u64, sf);
            } else {
                self.rz(rm, sf);
            }
            self.set(b);
            self.flags_addsub(sf, sub);
            self.fl.imm = Some((insn & 15) << 28);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Csel32, Op::Csneg64) {
            let sf = k >= 4;
            if rn == 31 && rm == 31 && matches!(k & 3, 1 | 2) {
                // CSET, CSETM
                match (insn >> 12) & 15 {
                    14 | 15 => self.c32(0),
                    c => self.cond(c ^ 1),
                }
                if k & 3 == 2 {
                    self.set(I0);
                    self.c32(0);
                    self.get(I0);
                    self.b(0x6b);
                    if sf {
                        self.b(0xac);
                        self.wz(rd, true);
                        return Done::Next;
                    }
                }
                self.wz(rd, false);
                return Done::Next;
            }
            self.rz(rn, sf);
            self.rz(rm, sf);
            match k & 3 {
                1 => {
                    self.c(1, sf);
                    self.ar(0x6a, sf);
                }
                2 => {
                    self.c(!0, sf);
                    self.ar(0x73, sf);
                }
                3 => {
                    self.set(if sf { T1 } else { I0 });
                    self.c(0, sf);
                    self.get(if sf { T1 } else { I0 });
                    self.ar(0x6b, sf);
                }
                _ => {}
            }
            self.cond((insn >> 12) & 15);
            self.b(0x1b);
            self.wz(rd, sf);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Udiv32, Op::Rorv64) {
            let sf = k >= 6;
            let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
            let ty = if sf { 0x7e } else { 0x7f };
            match k % 6 {
                0 | 1 => {
                    self.rz(rn, sf);
                    self.set(a);
                    self.rz(rm, sf);
                    self.tee(b);
                    self.cmp(0x45, sf);
                    self.b(0x04);
                    self.b(ty);
                    self.extra += 1;
                    self.c(0, sf);
                    self.b(0x05);
                    if k % 6 == 1 {
                        self.get(b);
                        self.c(!0, sf);
                        self.cmp(0x46, sf);
                        self.b(0x04);
                        self.b(ty);
                        self.c(0, sf);
                        self.get(a);
                        self.ar(0x6b, sf);
                        self.b(0x05);
                        self.get(a);
                        self.get(b);
                        self.ar(0x6d, sf);
                        self.b(0x0b);
                    } else {
                        self.get(a);
                        self.get(b);
                        self.ar(0x6e, sf);
                    }
                    self.end();
                }
                s => {
                    self.rz(rn, sf);
                    self.rz(rm, sf);
                    self.ar([0x74, 0x76, 0x75, 0x78][s as usize - 2], sf);
                }
            }
            self.wz(rd, sf);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Rbit32, Op::Cls64) {
            let sf = k >= 5;
            let l = if sf { T1 } else { I0 };
            let kind = if sf { k - 5 } else { k }; // 64: rbit rev16 rev32 rev64 clz cls
            match (sf, kind) {
                (_, 0) => {
                    // RBIT; with CLZ of the result after it, it counts trailing zeros
                    let next = if self.cur + 1 < (*self.src).end() { self.word(self.cur + 1) } else { 0 };
                    let clz = if sf { 0xdac0_1000 } else { 0x5ac0_1000 };
                    if next & 0xffff_fc00 == clz && (next >> 5) & 31 == rd && next & 31 == rd && self.leader[self.cur + 1] == 0 && rd != 31 {
                        self.rz(rn, sf);
                        self.ar(0x68, sf);
                        self.cur += 1;
                        self.wz(rd, sf);
                        return Done::Next;
                    }
                    self.rz(rn, sf);
                    self.set(l);
                    self.rbit_bytes(sf);
                    self.rev(sf, if sf { 8 } else { 4 });
                }
                (_, 1) => {
                    self.rz(rn, sf);
                    self.set(l);
                    self.rev(sf, 2);
                }
                (false, 2) | (true, 3) => {
                    self.rz(rn, sf);
                    self.set(l);
                    self.rev(sf, if sf { 8 } else { 4 });
                }
                (true, 2) => {
                    self.rz(rn, sf);
                    self.set(l);
                    self.rev(sf, 4);
                }
                (false, 3) | (true, 4) => {
                    self.rz(rn, sf);
                    self.ar(0x67, sf);
                }
                _ => {
                    self.rz(rn, sf);
                    self.tee(l);
                    self.get(l);
                    self.c(1, sf);
                    self.ar(0x75, sf);
                    self.ar(0x73, sf);
                    self.ar(0x67, sf);
                    self.c(1, sf);
                    self.ar(0x6b, sf);
                }
            }
            self.wz(rd, sf);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Madd32, Op::Umulh) {
            let ra = (insn >> 10) & 31;
            match k {
                0..=3 => {
                    let sf = k >= 2;
                    if ra != 31 {
                        self.rz(ra, sf);
                    }
                    self.rz(rn, sf);
                    self.rz(rm, sf);
                    self.ar(0x6c, sf);
                    if ra != 31 {
                        self.ar(if k & 1 != 0 { 0x6b } else { 0x6a }, sf);
                    } else if k & 1 != 0 {
                        self.set(if sf { T1 } else { I0 });
                        self.c(0, sf);
                        self.get(if sf { T1 } else { I0 });
                        self.ar(0x6b, sf);
                    }
                    self.wz(rd, sf);
                }
                4 | 5 | 7 | 8 => {
                    let ext = if k < 6 { 0xac } else { 0xad };
                    self.rz(ra, true);
                    self.rz(rn, false);
                    self.b(ext);
                    self.rz(rm, false);
                    self.b(ext);
                    self.b(0x7e);
                    self.b(if k == 5 || k == 8 { 0x7d } else { 0x7c });
                    self.wz(rd, true);
                }
                _ if WIDE => {
                    self.rz(rn, true);
                    self.rz(rm, true);
                    self.mul_wide(k == 6);
                    // the high half is on top
                    self.wz(rd, true);
                    self.b(0x1a);
                }
                _ => {
                    self.rz(rn, true);
                    self.set(T1);
                    self.rz(rm, true);
                    self.set(T2);
                    self.umulh();
                    if k == 6 {
                        // signed: minus b if a < 0, minus a if b < 0
                        self.get(T1);
                        self.c64(63);
                        self.b(0x87);
                        self.get(T2);
                        self.b(0x83);
                        self.b(0x7d);
                        self.get(T2);
                        self.c64(63);
                        self.b(0x87);
                        self.get(T1);
                        self.b(0x83);
                        self.b(0x7d);
                    }
                    self.wz(rd, true);
                }
            }
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::St8U, Op::Ls16wR) {
            let (mode, k) = (k / 13, k % 13);
            let size = match k {
                0..=3 => k,
                4..=7 => k - 4,
                8..=10 => k - 8,
                _ => k - 11,
            };
            let imm9 = ((insn << 11) as i32 >> 23) as i64 as u64;
            self.rsp(rn);
            match mode {
                0 => {
                    let off = (((insn >> 10) & 0xfff) as u64) << size;
                    if off != 0 {
                        self.c64(off);
                        self.b(0x7c);
                    }
                }
                1 | 3 => {
                    self.c64(imm9);
                    self.b(0x7c);
                }
                2 => {}
                _ => {
                    self.rz(rm, true);
                    match (insn >> 13) & 7 {
                        2 => {
                            self.c64(0xffff_ffff);
                            self.b(0x83);
                        }
                        6 => self.b(0xc4),
                        _ => {}
                    }
                    if insn & 0x1000 != 0 && size != 0 {
                        self.c64(size as u64);
                        self.b(0x86);
                    }
                    self.b(0x7c);
                }
            }
            self.set(T0);
            if mode < 4 {
                self.access_g(1 << size, k < 4);
            } else {
                self.access(1 << size, k < 4);
            }
            if k < 4 {
                self.get(H);
                self.rz(rd, true);
                self.mem([0x3c, 0x3d, 0x3e, 0x37][size as usize], 0, 0);
            } else {
                self.get(H);
                match k {
                    4..=7 => self.mem([0x31, 0x33, 0x35, 0x29][size as usize], 0, 0),
                    8..=10 => self.mem([0x30, 0x32, 0x34][size as usize], 0, 0),
                    _ => {
                        self.mem([0x2c, 0x2e][size as usize], 0, 0);
                        self.b(0xad);
                    }
                }
                self.set(T1);
            }
            if mode == 3 || (mode == 2 && insn & (1 << 21) == 0) {
                self.get(T0);
                if mode == 2 {
                    self.c64(imm9);
                    self.b(0x7c);
                }
                self.wsp(rn, true);
            }
            if k >= 4 {
                self.get(T1);
                self.wz(rd, true);
            }
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::LdLit32, Op::LdLitSw) {
            self.pcrel(imm19(insn));
            self.set(T0);
            self.access(if k == 1 { 8 } else { 4 }, false);
            self.get(H);
            self.mem([0x35, 0x29, 0x34][k as usize], 0, 0);
            self.wz(rd, true);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Stp32Off, Op::LdpswPre) {
            // (store 32, load 32, store 64, load 64, load 32 signed) x (offset, post, pre)
            let (kind, mode) = (k / 3, k % 3);
            let size: u32 = if kind == 2 || kind == 3 { 8 } else { 4 };
            let imm = ((((insn << 10) as i32 >> 25) as i64) * size as i64) as u64;
            let rt2 = (insn >> 10) & 31;
            self.rsp(rn);
            if mode != 1 {
                self.c64(imm);
                self.b(0x7c);
            }
            self.set(T0);
            let store = kind == 0 || kind == 2;
            self.access_g(2 * size, store);
            if store {
                let st = if size == 8 { 0x37 } else { 0x3e };
                self.get(H);
                self.rz(rd, true);
                self.mem(st, 0, 0);
                self.get(H);
                self.rz(rt2, true);
                self.mem(st, 0, size);
            } else {
                let ld = [0, 0x35, 0, 0x29, 0x34][kind as usize];
                self.get(H);
                self.mem(ld, 0, 0);
                self.set(T1);
                self.get(H);
                self.mem(ld, 0, size);
                self.set(T2);
            }
            if mode != 0 {
                self.get(T0);
                if mode == 1 {
                    self.c64(imm);
                    self.b(0x7c);
                }
                self.wsp(rn, true);
            }
            if !store {
                self.get(T1);
                self.wz(rd, true);
                self.get(T2);
                self.wz(rt2, true);
            }
            return Done::Next;
        }
        match op {
            Op::Nop => {
                if insn == 0xd503_203f || insn == 0xd503_3fdf {
                    self.cnt(13);
                }
                if cfg!(feature = "smp") && crate::interp::is_barrier(insn) {
                    self.b(0xfe);
                    self.b(3);
                    self.b(0);
                }
                Done::Next
            }
            Op::Adr => {
                let imm = (((insn << 8) as i32 >> 11) & !3) as i64 | ((insn >> 29) & 3) as i64;
                self.pcrel(imm);
                self.wz(rd, true);
                Done::Next
            }
            Op::Adrp => {
                let imm = ((((insn << 8) as i32 >> 11) & !3) as i64 | ((insn >> 29) & 3) as i64) << 12;
                self.get(PBASE);
                self.c64((imm + ((self.cur as i64 * 4 + self.pcadj) & !0xfff)) as u64);
                self.b(0x7c);
                self.wz(rd, true);
                Done::Next
            }
            Op::Extr32 | Op::Extr64 => {
                let sf = op == Op::Extr64;
                let lsb = (insn >> 10) & 63;
                let w = if sf { 64 } else { 32 };
                if lsb == 0 {
                    self.rz(rm, sf);
                } else if rn == rm {
                    self.rz(rm, sf);
                    self.c(lsb as u64, sf);
                    self.ar(0x78, sf);
                } else {
                    self.rz(rm, sf);
                    self.c(lsb as u64, sf);
                    self.ar(0x76, sf);
                    self.rz(rn, sf);
                    self.c((w - lsb) as u64, sf);
                    self.ar(0x74, sf);
                    self.ar(0x72, sf);
                }
                self.wz(rd, sf);
                Done::Next
            }
            Op::B | Op::Bl => {
                let off = (((insn << 6) as i32 >> 6) as i64) << 2;
                if op == Op::Bl {
                    self.pcrel(4);
                    self.wz(30, true);
                    if let Some((words, n, ask)) = self.callee(Some(off)) {
                        if let Some(done) = self.inline(Some(off), words, n, ask) {
                            return done;
                        }
                    }
                }
                self.count();
                self.call = op == Op::Bl;
                self.jump(off);
                self.call = false;
                Done::End
            }
            Op::Bcond => {
                self.cond(insn & 15);
                self.side_exit(imm19(insn));
                Done::Next
            }
            Op::Cbz32 | Op::Cbnz32 | Op::Cbz64 | Op::Cbnz64 => {
                let sf = matches!(op, Op::Cbz64 | Op::Cbnz64);
                self.rz(rd, sf);
                self.cmp(0x45, sf);
                if matches!(op, Op::Cbnz32 | Op::Cbnz64) {
                    self.b(0x45);
                }
                self.side_exit(imm19(insn));
                Done::Next
            }
            Op::Tbz | Op::Tbnz => {
                let bit = ((insn >> 31) << 5) | ((insn >> 19) & 31);
                self.rz(rd, true);
                self.c64(1 << bit);
                self.b(0x83);
                self.b(0x50);
                if op == Op::Tbnz {
                    self.b(0x45);
                }
                self.side_exit((((insn << 13) as i32 >> 18) as i64) << 2);
                Done::Next
            }
            Op::Br | Op::Blr | Op::Ret => {
                if op == Op::Blr {
                    if let Some((words, n, ask)) = self.callee(None) {
                        let before = self.state();
                        self.rz(rn, true);
                        self.set(NPC);
                        self.pcrel(4);
                        self.wz(30, true);
                        if let Some(done) = self.inline(None, words, n, ask) {
                            return done;
                        }
                        self.back(&before);
                    }
                }
                self.save_flags();
                self.count();
                self.rz(rn, true);
                if op == Op::Blr {
                    self.set(T0);
                    self.pcrel(4);
                    self.wz(30, true);
                    self.get(T0);
                }
                if op == Op::Br && (rn == 16 || rn == 17) {
                    self.cnt(15);
                }
                self.goto_dyn(op);
                Done::End
            }
            Op::Mrs if insn & 0xffff_ffe0 == 0xd53b_00e0 || insn & 0xffff_ffe0 == 0xd53b_0020 => {
                // DCZID_EL0, CTR_EL0
                self.c64(if insn & 0x80 != 0 { crate::sys::DCZID_EL0 } else { crate::sys::CTR_EL0 });
                self.wz(rd, true);
                Done::Next
            }
            Op::Msr if insn & 0xffff_ffe0 == 0xd51b_d040 => {
                // TPIDR_EL0
                self.regs();
                self.rz(rd, true);
                self.mem(0x37, 3, 272);
                Done::Next
            }
            Op::SysOp if insn & 0xffff_ffe0 == 0xd50b_7420 => {
                // DC ZVA: 64 bytes of zeroes
                self.rz(rd, true);
                self.c64(!63);
                self.b(0x83);
                self.set(T0);
                self.access(64, true);
                for k in 0..4 {
                    self.get(H);
                    self.vconst(&[0; 16]);
                    self.b(0xfd);
                    self.u(11);
                    self.u(0);
                    self.u(16 * k);
                }
                Done::Next
            }
            Op::Mrs if insn & 0xffff_ffe0 == 0xd53b_d040 => {
                // TPIDR_EL0
                self.regs();
                self.mem(0x29, 3, 272);
                self.wz(rd, true);
                Done::Next
            }
            Op::Atomic | Op::Cas => {
                // one CPU and nothing between the instructions of a module: a load and a store
                let size = insn >> 30;
                let o = (insn >> 12) & 15;
                if op == Op::Atomic && !matches!(o, 0..=3 | 8) {
                    return Done::Unsupported;
                }
                let mask = if size == 3 { !0u64 } else { (1u64 << (8 << size)) - 1 };
                self.rsp(rn);
                self.set(T0);
                if size != 0 {
                    // not aligned: a fault of the interpreter
                    self.get(T0);
                    self.c64((1 << size) - 1);
                    self.b(0x83);
                    self.b(0x50);
                    self.b(0x45);
                    self.bail_if();
                }
                self.access(1 << size, true);
                self.no_pairs();
                if cfg!(feature = "smp") {
                    // the access is aligned: one atomic operation
                    self.get(H);
                    self.rz(rm, true);
                    if op == Op::Atomic && o == 1 {
                        self.c64(!0);
                        self.b(0x85);
                    }
                    if size != 3 {
                        self.c64(mask);
                        self.b(0x83);
                    }
                    let base = if op == Op::Cas {
                        self.rz(rd, true);
                        0x49
                    } else {
                        [0x1f, 0x2d, 0x3b, 0x34][(o & 3) as usize]
                    };
                    let base = if op == Op::Atomic && o == 8 { 0x42 } else { base };
                    self.amem(if size == 3 { base } else { base + 3 + size as u8 }, size);
                    self.wz(if op == Op::Cas { rm } else { rd }, true);
                    return Done::Next;
                }
                self.get(H);
                self.mem([0x31, 0x33, 0x35, 0x29][size as usize], 0, 0);
                self.set(T1);
                self.rz(rm, true);
                if size != 3 {
                    self.c64(mask);
                    self.b(0x83);
                }
                self.set(T2);
                let st = [0x3c, 0x3d, 0x3e, 0x37][size as usize];
                if op == Op::Cas {
                    self.rz(rd, true);
                    self.set(T3);
                    self.get(T1);
                    self.get(T2);
                    self.b(0x51);
                    self.if_();
                    self.get(H);
                    self.get(T3);
                    self.mem(st, 0, 0);
                    self.end();
                    self.get(T1);
                    self.wz(rm, true);
                } else {
                    // LDADD, LDCLR, LDEOR, LDSET, SWP
                    self.get(H);
                    self.get(T2);
                    if o == 1 {
                        self.c64(!0);
                        self.b(0x85);
                    }
                    if o != 8 {
                        self.get(T1);
                        self.b([0x7c, 0x83, 0x85, 0x84][o as usize]);
                    }
                    self.mem(st, 0, 0);
                    self.get(T1);
                    self.wz(rd, true);
                }
                Done::Next
            }
            Op::Ldxr | Op::Ldar | Op::Stxr | Op::Stlr => {
                let size = insn >> 30;
                let excl = insn & 0x3f80_0000 == 0x0800_0000;
                let excl_at = &raw const crate::interp::EXCL as u32;
                let (offset, sign) = crate::interp::rcpc2(insn).unwrap_or((0, 0));
                self.rsp(rn);
                if offset != 0 {
                    self.c64(offset as u64);
                    self.b(0x7c);
                }
                self.set(T0);
                if op == Op::Ldxr || op == Op::Ldar {
                    if excl {
                        if size != 0 {
                            self.get(T0);
                            self.c64((1 << size) - 1);
                            self.b(0x83);
                            self.b(0x50);
                            self.b(0x45);
                            self.bail_if();
                        }
                        self.own(excl_at);
                        self.get(T0);
                        self.mem(0x37, 3, off(excl_at));
                    }
                    if cfg!(feature = "smp") {
                        if !excl && size != 0 {
                            // LDAR that is not aligned: the interpreter
                            self.get(T0);
                            self.c64((1 << size) - 1);
                            self.b(0x83);
                            self.b(0x50);
                            self.b(0x45);
                            self.bail_if();
                        }
                        self.access(1 << size, false);
                        self.get(H);
                        self.amem([0x14, 0x15, 0x16, 0x11][size as usize], size);
                        self.set(T1);
                        if excl {
                            let val = &raw const crate::interp::EXCL_VAL as u32;
                            self.own(val);
                            self.get(T1);
                            self.mem(0x37, 3, off(val));
                        }
                        self.get(T1);
                        if sign != 0 {
                            self.b([0xc2, 0xc3, 0xc4][size as usize]);
                        }
                        if sign == 2 {
                            self.c64(0xffff_ffff);
                            self.b(0x83);
                        }
                        self.wz(rd, true);
                        return Done::Next;
                    }
                    self.access(1 << size, false);
                    self.get(H);
                    self.mem([0x31, 0x33, 0x35, 0x29][size as usize], 0, 0);
                    self.wz(rd, true);
                    return Done::Next;
                }
                if excl && size != 0 {
                    // the mark may be of a smaller access
                    self.get(T0);
                    self.c64((1 << size) - 1);
                    self.b(0x83);
                    self.b(0x50);
                    self.b(0x45);
                    self.bail_if();
                }
                if excl {
                    // the mark without the top byte
                    self.own(excl_at);
                    self.mem(0x29, 3, off(excl_at));
                    self.get(T0);
                    self.b(0x85);
                    self.c64(8);
                    self.b(0x86);
                    self.b(0x50);
                    self.if_();
                }
                if cfg!(feature = "smp") && !excl && size != 0 {
                    self.get(T0);
                    self.c64((1 << size) - 1);
                    self.b(0x83);
                    self.b(0x50);
                    self.b(0x45);
                    self.bail_if();
                }
                self.access(1 << size, true);
                self.no_pairs();
                self.get(H);
                if cfg!(feature = "smp") && excl {
                    let val = &raw const crate::interp::EXCL_VAL as u32;
                    self.own(val);
                    self.mem(0x29, 3, off(val));
                    self.rz(rd, true);
                    self.amem([0x4c, 0x4d, 0x4e, 0x49][size as usize], size);
                    self.own(val);
                    self.mem(0x29, 3, off(val));
                    self.b(0x52);
                } else {
                    self.rz(rd, true);
                    if cfg!(feature = "smp") {
                        self.amem([0x1b, 0x1c, 0x1d, 0x18][size as usize], size);
                    } else {
                        self.mem([0x3c, 0x3d, 0x3e, 0x37][size as usize], 0, 0);
                    }
                }
                if excl {
                    if !cfg!(feature = "smp") {
                        self.c32(0);
                    }
                    self.set(I0);
                    self.b(0x05);
                    self.c32(1);
                    self.set(I0);
                    self.end();
                    self.own(excl_at);
                    self.c64(!0);
                    self.mem(0x37, 3, off(excl_at));
                    self.get(I0);
                    self.wz(rm, false);
                }
                Done::Next
            }
            Op::Simd => {
                let save = self.state();
                let fp = core::mem::take(&mut self.fp);
                self.flushes = false;
                let done = self.fpsimd(op, insn);
                if done != Done::Unsupported && self.flushes_all(fp) {
                    return done;
                }
                // what has no code here: the function of the interpreter
                self.back(&save);
                if self.simd_more(insn) {
                    return Done::Next;
                }
                self.back(&save);
                (self.fp, self.flushes) = (false, false);
                if VECTORS && self.vectors(insn) && self.flushes_all(fp) {
                    return Done::Next;
                }
                self.back(&save);
                self.helper(insn, 4, rd, true);
                Done::Next
            }
            // FPCR and FPSR, as the functions of the CPU leave them in memory
            Op::Mrs if VECTORS && insn & 0xffff_ffc0 == 0xd53b_4400 => {
                self.regs();
                self.mem(0x35, 2, 280 + 4 * (insn >> 5 & 1));
                self.wz(rd, true);
                Done::Next
            }
            // the counter, FPCR, FPSR and the ID registers, but not NZCV
            Op::Mrs if insn & 0xffff_ffe0 != 0xd53b_4200 => {
                self.helper(insn, 5, rd, false);
                Done::Next
            }
            // FPSR
            Op::Msr if insn & 0xffff_ffe0 == 0xd51b_4420 => {
                self.helper(insn, 6, 31, false);
                Done::Next
            }
            Op::Crc32 => {
                self.crc32(insn);
                Done::Next
            }
            Op::Fccmp if VECTORS => self.fccmp(insn),
            Op::VStruct if VECTORS => self.structures(insn),
            Op::Fcmp | Op::Fcsel | Op::VU | Op::VN | Op::VPo | Op::VPr | Op::VR | Op::VPairOff | Op::VPairPost | Op::VPairPre | Op::VStruct => self.fpsimd(op, insn),
            _ => Done::Unsupported,
        }
    }
}

const LOW64: [u8; 16] = [255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0];
const LOW32: [u8; 16] = [255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const LOW16: [u8; 16] = [255, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const LOW8: [u8; 16] = [255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
/// add, sub, eq, gt_s, gt_u, ge_s, ge_u, min_s, min_u, max_s, max_u, mul, abs, neg, ne of
/// i8x16, i16x8, i32x4, i64x2 (0: wasm has none)
const LANES: [[u32; 15]; 4] = [
    [110, 113, 35, 39, 40, 43, 44, 118, 119, 120, 121, 0, 96, 97, 36],
    [142, 145, 45, 49, 50, 53, 54, 150, 151, 152, 153, 149, 128, 129, 46],
    [174, 177, 55, 59, 60, 63, 64, 182, 183, 184, 185, 181, 160, 161, 56],
    [206, 209, 214, 217, 0, 219, 0, 0, 0, 0, 0, 0, 192, 193, 215],
];

impl Jit {
    /// The vector on the stack is the result: zeroes above 64 bits if not `q`
    unsafe fn vout(&mut self, rd: u32, q: bool) {
        if !q {
            self.vconst(&LOW64);
            self.simd(78);
        }
        self.vset(rd);
    }
    /// The lanes of the low (or high) half of the vector on the stack, twice as wide
    unsafe fn widen(&mut self, size: u32, u: bool, high: bool) {
        self.simd([135, 167, 199][size as usize] + (u as u32) * 2 + high as u32);
    }

    /// Integer AdvSIMD that crypto, checksums and string code uses: moves of bytes, shifts,
    /// long and wide arithmetic. None of it can bail. False: not one of them.
    unsafe fn simd_more(&mut self, insn: u32) -> bool {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let q = insn & (1 << 30) != 0;
        let u = insn & (1 << 29) != 0;
        let size = (insn >> 22) & 3;
        // EXT
        if insn & 0xbfe0_8400 == 0x2e00_0000 {
            let imm = (insn >> 11) & 15;
            if !q && imm > 7 {
                return false;
            }
            let n = if q { 16 } else { 8 };
            let mut m = [0u8; 16];
            for i in 0..n {
                let j = i + imm;
                m[i as usize] = (if j < n { j } else { 16 + j - n }) as u8;
            }
            self.vget(rn);
            self.vget(rm);
            self.shuffle(&m);
            self.vout(rd, q);
            return true;
        }
        // TBL, TBX
        if insn & 0xbfe0_8c00 == 0x0e00_0000 {
            let regs = ((insn >> 13) & 3) + 1;
            for i in 0..regs {
                self.vget((rn + i) & 31);
                self.vget(rm);
                if i != 0 {
                    // what is below the indexes of this register wraps to over 15
                    self.vconst(&[(16 * i) as u8; 16]);
                    self.simd(113);
                }
                self.simd(14);
                if i != 0 {
                    self.simd(80);
                }
            }
            if insn & 0x1000 != 0 {
                self.vget(rd);
                self.vget(rm);
                self.vconst(&[(16 * regs) as u8; 16]);
                self.simd(38);
                self.simd(82);
            }
            self.vout(rd, q);
            return true;
        }
        // UZP, TRN, ZIP
        if insn & 0xbf20_8c00 == 0x0e00_0800 {
            let bytes = 1usize << size;
            let n = (if q { 16 } else { 8 }) / bytes;
            let odd = (insn >> 14 & 1) as usize;
            if n < 2 || (insn >> 12) & 3 == 0 {
                return false;
            }
            let mut m = [0u8; 16];
            for i in 0..n {
                // lane k of the pair (0..n is rn, n..2n is rm)
                let k = match (insn >> 12) & 3 {
                    1 => 2 * i + odd,
                    2 => (i & !1) + odd + if i & 1 != 0 { n } else { 0 },
                    _ => i / 2 + odd * n / 2 + if i & 1 != 0 { n } else { 0 },
                };
                for b in 0..bytes {
                    m[i * bytes + b] = (if k < n { k * bytes } else { 16 + (k - n) * bytes } + b) as u8;
                }
            }
            self.vget(rn);
            self.vget(rm);
            self.shuffle(&m);
            self.vout(rd, q);
            return true;
        }
        // INS of an element, DUP of an element to a scalar
        if insn & 0xffe0_8400 == 0x6e00_0400 || insn & 0xffe0_fc00 == 0x5e00_0400 {
            let ins = insn >> 29 == 3;
            let imm5 = (insn >> 16) & 31;
            let size = imm5.trailing_zeros();
            if size > 3 {
                return false;
            }
            let (to, from) = if ins { (imm5 >> (size + 1), ((insn >> 11) & 15) >> size) } else { (0, imm5 >> (size + 1)) };
            let mut m = [0u8; 16];
            for i in 0..16u32 {
                m[i as usize] = (if i >> size == to { 16 + (from << size) + (i & ((1 << size) - 1)) } else { i }) as u8;
            }
            if ins {
                self.vget(rd);
            } else {
                self.vconst(&[0; 16]);
            }
            self.vget(rn);
            self.shuffle(&m);
            self.vset(rd);
            return true;
        }
        // FMOV of the upper half from and to a general register
        if insn & 0xffff_fc00 == 0x9eae_0000 {
            self.vget(rn);
            self.simd(29);
            self.b(1);
            self.wz(rd, true);
            return true;
        }
        if insn & 0xffff_fc00 == 0x9eaf_0000 {
            self.vget(rd);
            self.rz(rn, true);
            self.simd(30);
            self.b(1);
            self.vset(rd);
            return true;
        }
        // shifts by an immediate; the scalar forms are the ones of 64 bits
        let scalar = insn & (1 << 28) != 0;
        if (insn & 0x9f80_0400 == 0x0f00_0400 || insn & 0xdf80_0400 == 0x5f00_0400) && (insn >> 19) & 15 != 0 {
            let immhb = (insn >> 16) & 127;
            let size = 31 - ((insn >> 19) & 15).leading_zeros();
            let bits = 8u32 << size;
            let opcode = (insn >> 11) & 31;
            let shl = [107, 139, 171, 203];
            let right = 2 * bits - immhb;
            let left = immhb - bits;
            if opcode == 0x14 && !scalar && size < 3 {
                // SSHLL, USHLL
                self.vget(rn);
                self.widen(size, u, q);
                if left != 0 {
                    self.c32(left);
                    self.simd(shl[size as usize + 1]);
                }
                self.vset(rd);
                return true;
            }
            if matches!(opcode, 0x10 | 0x11) && !u && !scalar && size < 3 {
                // SHRN2, RSHRN, RSHRN2
                let wide = size as usize + 1;
                if q {
                    self.vget(rd);
                }
                self.vget(rn);
                if opcode == 0x11 {
                    let mut c = [0u8; 16];
                    let half = 1u64 << (right - 1);
                    for i in 0..16 {
                        c[i] = (half >> (8 * (i % (2 << size)))) as u8;
                    }
                    self.vconst(&c);
                    self.simd(LANES[wide][0]);
                }
                self.c32(right);
                self.simd(shl[wide] + 2);
                self.narrow(1 << size);
                if q {
                    self.shuffle(&[0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23]);
                }
                self.vset(rd);
                return true;
            }
            if size == 3 && !q && !scalar || size != 3 && scalar {
                return false;
            }
            let q = q && !scalar;
            let base = shl[size as usize];
            let lanes = |v: u64| {
                let mut c = [0u8; 16];
                for i in 0..16 {
                    c[i] = (v >> (8 * (i % (1 << size)))) as u8;
                }
                c
            };
            match (opcode, u) {
                (0 | 2 | 4 | 6, _) => {
                    // SSHR, SSRA, SRSHR, SRSRA and the unsigned ones
                    if u && right == bits && opcode < 4 {
                        self.vconst(&[0; 16]);
                    } else {
                        if right == bits && opcode >= 4 {
                            return false;
                        }
                        self.vget(rn);
                        self.c32(right.min(bits - 1));
                        self.simd(base + if u { 2 } else { 1 });
                    }
                    if opcode & 4 != 0 {
                        self.vget(rn);
                        self.c32(right - 1);
                        self.simd(base + 2);
                        self.vconst(&lanes(1));
                        self.simd(78);
                        self.simd(LANES[size as usize][0]);
                    }
                    if opcode & 2 != 0 {
                        self.vget(rd);
                        self.simd(LANES[size as usize][0]);
                    }
                }
                (8, true) => {
                    // SRI
                    if right == bits {
                        return false;
                    }
                    self.vget(rn);
                    self.c32(right);
                    self.simd(base + 2);
                    self.vget(rd);
                    self.vconst(&lanes(!0 >> (64 - bits) >> right));
                    self.simd(82);
                }
                (10, _) => {
                    // SHL, SLI
                    self.vget(rn);
                    self.c32(left);
                    self.simd(base);
                    if u {
                        self.vget(rd);
                        self.vconst(&lanes(!0 << left));
                        self.simd(82);
                    }
                }
                _ => return false,
            }
            self.vout(rd, q);
            return true;
        }
        if scalar {
            return false;
        }
        // three registers, long and wide: ADDL, ADDW, SUBL, SUBW, ABDL, ABAL, MULL, MLAL, MLSL
        if insn & 0x9f20_0c00 == 0x0e20_0000 && size < 3 {
            let wide = &LANES[size as usize + 1];
            let mul = [156, 188, 220][size as usize] + (u as u32) * 2 + q as u32;
            match (insn >> 12) & 15 {
                o @ 0..=3 => {
                    self.vget(rn);
                    if o & 1 == 0 {
                        self.widen(size, u, q);
                    }
                    self.vget(rm);
                    self.widen(size, u, q);
                    self.simd(wide[(o >> 1) as usize]);
                }
                o @ (5 | 7) => {
                    let t = &LANES[size as usize];
                    self.vget(rn);
                    self.vget(rm);
                    self.simd(t[9 + u as usize]);
                    self.vget(rn);
                    self.vget(rm);
                    self.simd(t[7 + u as usize]);
                    self.simd(t[1]);
                    self.widen(size, true, q);
                    if o == 5 {
                        self.vget(rd);
                        self.simd(wide[0]);
                    }
                }
                o @ (8 | 10 | 12) => {
                    if o != 12 {
                        self.vget(rd);
                    }
                    self.vget(rn);
                    self.vget(rm);
                    self.simd(mul);
                    if o != 12 {
                        self.simd(wide[(o == 10) as usize]);
                    }
                }
                _ => return false,
            }
            self.vset(rd);
            return true;
        }
        // by an element: MUL, MLA, MLS, MULL, MLAL, MLSL
        if insn & 0x9f00_0400 == 0x0f00_0000 && matches!(size, 1 | 2) {
            let (h, l, m) = ((insn >> 11) & 1, (insn >> 21) & 1, (insn >> 20) & 1);
            let (idx, rm) = if size == 1 { (h << 2 | l << 1 | m, (insn >> 16) & 15) } else { (h << 1 | l, (insn >> 16) & 31) };
            let mut all = [0u8; 16];
            for i in 0..16u32 {
                all[i as usize] = ((idx << size) + (i & ((1 << size) - 1))) as u8;
            }
            let opcode = (insn >> 12) & 15;
            let long = matches!(opcode, 2 | 6 | 10);
            let acc = match (opcode, u) {
                (8, false) | (10, _) => None,
                (0, true) | (2, _) => Some(0),
                (4, true) | (6, _) => Some(1),
                _ => return false,
            };
            if acc.is_some() {
                self.vget(rd);
            }
            self.vget(rn);
            self.vget(rm);
            self.vget(rm);
            self.shuffle(&all);
            self.simd(if long { [0, 188, 220][size as usize] + (u as u32) * 2 + q as u32 } else { LANES[size as usize][11] });
            if let Some(k) = acc {
                self.simd(LANES[size as usize + long as usize][k]);
            }
            self.vout(rd, q || long);
            return true;
        }
        // CMTST, MLA, MLS
        if insn & 0x9f20_0400 == 0x0e20_0400 && (size < 3 || q) {
            let t = &LANES[size as usize];
            match ((insn >> 11) & 31, u) {
                (0x11, false) => {
                    self.vget(rn);
                    self.vget(rm);
                    self.simd(78);
                    self.vconst(&[0; 16]);
                    self.simd(t[14]);
                }
                (0x12, _) if matches!(size, 1 | 2) => {
                    self.vget(rd);
                    self.vget(rn);
                    self.vget(rm);
                    self.simd(t[11]);
                    self.simd(t[u as usize]);
                }
                _ => return false,
            }
            self.vout(rd, q);
            return true;
        }
        // CNT
        if insn & 0xbfff_fc00 == 0x0e20_5800 {
            self.vget(rn);
            self.simd(98);
            self.vout(rd, q);
            return true;
        }
        // SADDLP, UADDLP, SADALP, UADALP of 32-bit lanes
        if insn & 0x9fff_bc00 == 0x0ea0_2800 {
            for odd in [false, true] {
                self.vget(rn);
                if !odd {
                    self.c32(32);
                    self.simd(203);
                }
                self.c32(32);
                self.simd(204 + u as u32);
            }
            self.simd(206);
            if insn & 0x4000 != 0 {
                self.vget(rd);
                self.simd(206);
            }
            self.vout(rd, q);
            return true;
        }
        // ADDV and UADDLV of bytes
        if insn & 0xbfff_fc00 == 0x0e31_b800 || insn & 0xbfff_fc00 == 0x2e30_3800 {
            self.vget(rn);
            if !q {
                self.vconst(&LOW64);
                self.simd(78);
            }
            self.simd(125);
            self.simd(127);
            for m in [[8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7], [4, 5, 6, 7, 0, 1, 2, 3, 8, 9, 10, 11, 12, 13, 14, 15]] {
                self.tee(VT0);
                self.get(VT0);
                self.get(VT0);
                self.shuffle(&m);
                self.simd(174);
            }
            self.vconst(if u { &LOW16 } else { &LOW8 });
            self.simd(78);
            self.vset(rd);
            return true;
        }
        // ORR and BIC of an immediate
        if insn & 0x9ff8_1c00 == 0x0f00_1400 && (insn >> 12) & 15 < 12 {
            let cmode = (insn >> 12) & 15;
            let imm8 = ((insn >> 16) & 7) << 5 | ((insn >> 5) & 31);
            let x = if cmode < 8 { imm8 << (8 * (cmode >> 1)) } else { (imm8 | imm8 << 16) << (8 * ((cmode >> 1) & 1)) };
            let mut c = [0u8; 16];
            for i in 0..16 {
                c[i] = (x >> (8 * (i & 3))) as u8;
            }
            self.vget(rd);
            self.vconst(&c);
            self.simd(if u { 79 } else { 80 });
            self.vout(rd, q);
            return true;
        }
        false
    }
}

impl Jit {
    /// The low halves of the lanes of the vector on the stack, as lanes of `bytes` bytes in
    /// the low half of a vector.
    unsafe fn narrow(&mut self, bytes: usize) {
        self.vconst(&[0; 16]);
        let mut m = [16u8; 16];
        for i in 0..8 {
            m[i] = (i / bytes * 2 * bytes + i % bytes) as u8;
        }
        self.shuffle(&m);
    }
    /// i8x16.shuffle of the two vectors on the stack
    unsafe fn shuffle(&mut self, m: &[u8; 16]) {
        self.simd(13);
        for &x in m {
            self.b(x);
        }
    }
    unsafe fn vconst(&mut self, v: &[u8; 16]) {
        self.simd(12);
        for &x in v {
            self.b(x);
        }
    }
    /// Does the code of the instruction do what the module needs? `fp`: there were floats before it.
    fn flushes_all(&mut self, fp: bool) -> bool {
        let all = !self.fz || !self.fp || self.flushes;
        self.fp |= fp;
        all
    }
    /// Flush to zero: the lanes of the vector on the stack that are too small for normal numbers become
    /// zeroes of their sign, if FPCR says so (`flush_to_zero`).
    unsafe fn flushed(&mut self, dbl: bool) {
        self.flushes = true;
        if !self.fz {
            return;
        }
        self.tee(VF);
        self.get(VF);
        self.simd(if dbl { 236 } else { 224 });
        self.fz_cell(dbl, 0);
        self.simd(if dbl { 73 } else { 67 });
        let mut v = [0xff; 16];
        v[3] = 0x7f;
        v[7] = 0x7f;
        v[11] = 0x7f;
        v[15] = 0x7f;
        if dbl {
            (v[3], v[11]) = (0xff, 0xff);
        }
        self.vconst(&v);
        self.simd(78);
        self.simd(79);
    }
    /// The mask on the stack, without the lanes of l that were rounded to the smallest normal number:
    /// the interpreter knows if they were one before.
    unsafe fn no_tie(&mut self, l: u32, dbl: bool) {
        if self.fz {
            self.get(l);
            self.simd(if dbl { 236 } else { 224 });
            self.fz_cell(dbl, 1);
            self.simd(if dbl { 72 } else { 66 });
            self.simd(78);
        }
    }
    unsafe fn fz_cell(&mut self, dbl: bool, tie: u32) {
        self.own(FZ_AT);
        self.simd(0);
        self.u(3);
        self.u(off(FZ_AT) + dbl as u32 * 32 + tie * 16);
    }
    /// the scalar in the vector on the stack with the other sign, and zeroes above it
    unsafe fn negate(&mut self, dbl: bool, from: &[u32]) {
        self.cut((!self.clean(from, 4 << dbl as u8)).then_some(if dbl { &LOW64 } else { &LOW32 }));
        self.vconst(&core::array::from_fn(|i| if i == (4 << dbl as usize) - 1 { 0x80 } else { 0 }));
        self.simd(81);
    }
    /// the scalar in the low bits of V n, an operand of arithmetic
    unsafe fn farg(&mut self, n: u32, dbl: bool) {
        self.varg(n, dbl);
        self.simd(if dbl { 33 } else { 31 });
        self.b(0);
    }
    /// bails unless the value in F0 or S0 is finite (a NaN or an infinity may need flags
    /// or the NaN rules of Arm), then writes it to V rd
    unsafe fn fput(&mut self, rd: u32, dbl: bool, check: bool) {
        let l = if dbl { F0 } else { S0 };
        if check {
            self.looks |= O_CHECK;
        }
        if check && !self.w.on {
            self.fp = true;
            if self.fz {
                self.get(l);
                self.b(if dbl { 0x99 } else { 0x8b });
                self.number(f64::INFINITY, dbl);
                self.b(if dbl { 0x63 } else { 0x5d });
                // rounded to the smallest normal number: was it one before?
                self.get(l);
                self.b(if dbl { 0x99 } else { 0x8b });
                self.own(FZ_AT);
                self.b(if dbl { 0x2b } else { 0x2a });
                self.u(2);
                self.u(off(FZ_AT) + 16 + dbl as u32 * 32);
                self.b(if dbl { 0x62 } else { 0x5c });
                self.b(0x71);
            } else {
                // x - x is 0, or a NaN for infinities and NaNs
                self.get(l);
                self.get(l);
                self.b(if dbl { 0xa1 } else { 0x93 });
                self.number(0.0, dbl);
                self.b(if dbl { 0x66 } else { 0x60 });
            }
            self.b(0x45);
            self.bail_if();
        }
        self.vconst(&[0; 16]);
        self.get(l);
        self.simd(if dbl { 34 } else { 32 });
        self.b(0);
        if check && self.w.on {
            self.set(VT0);
            self.delay(rd, dbl);
        } else {
            if check {
                self.flushed(dbl);
            }
            self.vset(rd);
            if check {
                self.flush_done(rd, dbl);
            }
        }
        self.known(rd, 4 << dbl as u8, check.then_some(dbl));
    }
    /// Is the first lane of the vector on the stack an infinity or a NaN?
    unsafe fn not_finite_lane(&mut self, dbl: bool) {
        let l = if dbl { F0 } else { S0 };
        self.simd(if dbl { 33 } else { 31 });
        self.b(0);
        self.tee(l);
        self.get(l);
        self.b(if dbl { 0xa1 } else { 0x93 });
        self.number(0.0, dbl);
        self.b(if dbl { 0x66 } else { 0x60 });
        self.b(0x45);
    }
    unsafe fn low_lane(&mut self, dbl: bool) {
        let l = if dbl { F0 } else { S0 };
        self.simd(if dbl { 33 } else { 31 });
        self.b(0);
        self.set(l);
        self.vconst(&[0; 16]);
        self.get(l);
        self.simd(if dbl { 34 } else { 32 });
        self.b(0);
    }
    /// V rd = the scalar in the vector on the stack, which is zero above it if these registers are
    unsafe fn scalar(&mut self, rd: u32, dbl: bool, from: &[u32]) {
        if !self.clean(from, 4 << dbl as u8) {
            self.low_lane(dbl);
        }
        self.vset(rd);
        self.known(rd, 4 << dbl as u8, None);
    }
    /// The same for the result of arithmetic, like `fput` with a check
    unsafe fn fresult(&mut self, rd: u32, dbl: bool, from: &[u32]) {
        if !self.clean(from, 4 << dbl as u8) {
            self.low_lane(dbl);
        }
        self.fp = true;
        self.set(VT0);
        if !self.fz && !self.w.on {
            // the comparison of vectors is longer
            self.looks |= O_CHECK;
            self.get(VT0);
            self.not_finite_lane(dbl);
            self.bail_if();
            self.get(VT0);
            self.vset(rd);
        } else {
            self.settle_finite(rd, dbl);
        }
        self.known(rd, 4 << dbl as u8, Some(dbl));
    }
    /// V n as an operand of arithmetic
    unsafe fn varg(&mut self, n: u32, dbl: bool) {
        self.vget(n);
        self.flushes = true;
        if !self.normal(&[n], dbl) {
            self.flushed(dbl);
        }
    }
    /// are these registers as `flush_done` says?
    fn normal(&self, regs: &[u32], dbl: bool) -> bool {
        regs.iter().all(|&n| self.normal[dbl as usize] >> n & 1 != 0)
    }
    /// V n is the result of arithmetic, so none of its lanes is too small for a normal number, or
    /// the program does not flush these to zero.
    fn flush_done(&mut self, n: u32, dbl: bool) {
        if self.extra == 0 {
            self.normal[dbl as usize] |= 1 << n;
        }
    }

    unsafe fn fpsimd(&mut self, op: Op, insn: u32) -> Done {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        if matches!(op, Op::Simd) {
            if insn & 0xffe0_fc00 == 0x4ea0_1c00 && rn == rm {
                // MOV of a vector
                self.vget(rn);
                self.vset(rd);
                self.vcopy = (rd, rn);
                return Done::Next;
            }
            if CRYPTO && self.crypto(insn) {
                return Done::Next;
            }
            // AES and SHA: the code of the interpreter, with the registers it reads in memory
            let kind = if insn & 0xffe0_8c00 == 0x5e00_0000 {
                0
            } else if insn & 0xffff_cc00 == 0x5e28_0800 {
                1
            } else if insn & 0xffff_cc00 == 0x4e28_4800 {
                2
            } else {
                3
            };
            if kind < 3 {
                self.helper(insn, kind, 31, true);
                return Done::Next;
            }
        }
        match op {
            Op::VU | Op::VN | Op::VPo | Op::VPr | Op::VR => {
                let opc = (insn >> 22) & 3;
                let scale = if opc & 2 != 0 { 4 } else { insn >> 30 };
                let imm9 = ((insn << 11) as i32 >> 23) as i64 as u64;
                self.rsp(rn);
                match op {
                    Op::VU => {
                        self.c64((((insn >> 10) & 0xfff) as u64) << scale);
                        self.b(0x7c);
                    }
                    Op::VN | Op::VPr => {
                        self.c64(imm9);
                        self.b(0x7c);
                    }
                    Op::VPo => {}
                    _ => {
                        self.rz(rm, true);
                        match (insn >> 13) & 7 {
                            2 => {
                                self.c64(0xffff_ffff);
                                self.b(0x83);
                            }
                            6 => self.b(0xc4),
                            _ => {}
                        }
                        if insn & 0x1000 != 0 {
                            self.c64(scale as u64);
                            self.b(0x86);
                        }
                        self.b(0x7c);
                    }
                }
                self.set(T0);
                self.access(1 << scale, opc & 1 == 0);
                self.get(H);
                self.vmem(rd, scale, opc & 1 != 0, 0);
                if op == Op::VPr || op == Op::VPo {
                    self.get(T0);
                    if op == Op::VPo {
                        self.c64(imm9);
                        self.b(0x7c);
                    }
                    self.wsp(rn, true);
                }
                Done::Next
            }
            Op::VStruct => {
                // LD1 and ST1 of whole registers
                let n = match (insn >> 12) & 15 {
                    7 => 1,
                    10 => 2,
                    6 => 3,
                    2 => 4,
                    _ => return Done::Unsupported,
                };
                let post = insn & (1 << 23) != 0;
                if insn & (1 << 24 | 1 << 21) != 0 || (!post && rm != 0) {
                    return Done::Unsupported;
                }
                let q = (insn >> 30) & 1;
                let load = insn & (1 << 22) != 0;
                let each = 8 << q;
                self.rsp(rn);
                self.set(T0);
                self.access(n * each, !load);
                for k in 0..n {
                    self.get(H);
                    self.vmem((rd + k) & 31, 3 + q, load, k * each);
                }
                if post {
                    self.get(T0);
                    if rm == 31 {
                        self.c64((n * each) as u64);
                    } else {
                        self.rz(rm, true);
                    }
                    self.b(0x7c);
                    self.wsp(rn, true);
                }
                Done::Next
            }
            Op::VPairOff | Op::VPairPost | Op::VPairPre => {
                let scale = 2 + (insn >> 30);
                let load = insn & (1 << 22) != 0;
                let imm = ((((insn << 10) as i32 >> 25) as i64) << scale) as u64;
                let rt2 = (insn >> 10) & 31;
                self.rsp(rn);
                if op != Op::VPairPost {
                    self.c64(imm);
                    self.b(0x7c);
                }
                self.set(T0);
                self.access(2 << scale, !load);
                self.get(H);
                self.vmem(rd, scale, load, 0);
                self.get(H);
                self.vmem(rt2, scale, load, 1 << scale);
                if op != Op::VPairOff {
                    self.get(T0);
                    if op == Op::VPairPost {
                        self.c64(imm);
                        self.b(0x7c);
                    }
                    self.wsp(rn, true);
                }
                Done::Next
            }
            Op::Fcmp => {
                let dbl = match (insn >> 22) & 3 {
                    0 => false,
                    1 => true,
                    _ => return Done::Unsupported,
                };
                let (a, b) = if dbl { (DA, DB) } else { (SA, SB) };
                let (ne, lt, gt) = if dbl { (0x62, 0x63, 0x64) } else { (0x5c, 0x5d, 0x5e) };
                let zero = insn & 8 != 0;
                self.fp = true;
                let nan = [(a, rn), (b, rm)].map(|(l, r)| !(l == b && zero || self.finite(&[r], dbl)));
                self.farg(rn, dbl);
                self.set(a);
                if zero {
                    self.number(0.0, dbl);
                } else {
                    self.farg(rm, dbl);
                }
                self.set(b);
                for (l, check) in [(a, nan[0]), (b, nan[1])] {
                    if check {
                        self.get(l);
                        self.get(l);
                        self.b(ne);
                    }
                }
                if nan == [true; 2] {
                    self.b(0x72);
                }
                if nan != [false; 2] {
                    self.bail_if();
                }
                // greater - less has the flags of the comparison
                for (l, op) in [(GA, gt), (GB, lt)] {
                    self.get(a);
                    self.get(b);
                    self.b(op);
                    self.set(l);
                }
                self.lazy(K_SUB, false);
                self.fl.float = 1 + dbl as u8;
                Done::Next
            }
            Op::Fcsel => {
                let dbl = match (insn >> 22) & 3 {
                    0 => false,
                    1 => true,
                    _ => return Done::Unsupported,
                };
                self.vget(rn);
                self.vget(rm);
                self.cond((insn >> 12) & 15);
                self.b(0x1c);
                self.b(1);
                self.b(0x7b);
                let (finite, normal) = (self.finite(&[rn, rm], dbl), self.normal(&[rn, rm], dbl));
                self.scalar(rd, dbl, &[rn, rm]);
                self.known(rd, 4 << dbl as u8, finite.then_some(dbl));
                if normal {
                    self.flush_done(rd, dbl);
                }
                Done::Next
            }
            _ => self.simd_op(insn),
        }
    }

    /// loads or stores V n at the host address on the stack plus an offset
    unsafe fn vmem(&mut self, n: u32, scale: u32, load: bool, off: u32) {
        if scale < 2 {
            // 8 and 16 bits: wasm has no load of them that clears the rest
            if load {
                self.mem(if scale == 0 { 0x2d } else { 0x2f }, 0, off);
                self.set(I2);
                self.vconst(&[0; 16]);
                self.get(I2);
                self.simd(if scale == 0 { 23 } else { 26 });
                self.b(0);
                self.vset(n);
                self.known(n, 1 << scale, None);
            } else {
                self.vget(n);
                self.simd(if scale == 0 { 22 } else { 25 });
                self.b(0);
                self.mem(if scale == 0 { 0x3a } else { 0x3b }, 0, off);
            }
            return;
        }
        if load {
            self.b(0xfd);
            self.u(match scale {
                2 => 92,
                3 => 93,
                _ => 0,
            });
            self.u(0);
            self.u(off);
            self.vset(n);
            self.known(n, 1 << scale, None);
        } else {
            self.vget(n);
            match scale {
                2 => {
                    self.simd(27);
                    self.b(0);
                    self.mem(0x36, 0, off);
                }
                3 => {
                    self.simd(29);
                    self.b(0);
                    self.mem(0x37, 0, off);
                }
                _ => {
                    self.b(0xfd);
                    self.u(11);
                    self.u(0);
                    self.u(off);
                }
            }
        }
    }

    unsafe fn simd_op(&mut self, insn: u32) -> Done {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        let ftype = (insn >> 22) & 3;
        let dbl = ftype == 1;
        let (f0, f1) = if dbl { (F0, F1) } else { (S0, S1) };
        let _ = f1;
        // scalar FP, single and double
        if insn & 0x5f20_0000 == 0x1e20_0000 && ftype < 2 {
            if insn & 0xff20_0c00 == 0x1e20_0800 {
                // two sources
                let opcode = (insn >> 12) & 15;
                if matches!(opcode, 0 | 2 | 3 | 8) {
                    // Lanes of zeroes stay zeroes, so the registers are not taken apart: on arm64 a
                    // move to or from a lane takes as long as half of the operation.
                    self.varg(rn, dbl);
                    self.varg(rm, dbl);
                    self.simd(if dbl { 240 } else { 228 } + [2, 0, 0, 1][opcode as usize & 3]);
                    self.hands_on(&[rn, rm], 4 << dbl as u8);
                    self.exact = matches!(opcode, 2 | 3);
                    if opcode == 8 {
                        self.negate(dbl, &[rn, rm]);
                        self.fresult(rd, dbl, &[]);
                    } else {
                        self.fresult(rd, dbl, &[rn, rm]);
                    }
                    return Done::Next;
                }
                let o = match opcode {
                    1 => 0xa3,
                    4 => 0xa5,
                    5 => 0xa4,
                    _ => return Done::Unsupported,
                };
                self.farg(rn, dbl);
                self.farg(rm, dbl);
                self.b(if dbl { o } else { o - 14 });
                self.set(f0);
                if opcode == 1 {
                    self.hands_on(&[rn], 4 << dbl as u8);
                }
                self.fput(rd, dbl, true);
                return Done::Next;
            }
            if insn & 0xff20_7c00 == 0x1e20_4000 {
                // one source
                match (insn >> 15) & 63 {
                    k @ 0..=2 => {
                        // FMOV, FABS, FNEG
                        let (finite, normal, from) = (self.finite(&[rn], dbl), self.normal(&[rn], dbl), &[rn]);
                        self.vget(rn);
                        if k == 1 {
                            self.simd(if dbl { 236 } else { 224 });
                        }
                        if k == 2 {
                            self.negate(dbl, &[rn]);
                        }
                        self.scalar(rd, dbl, if k == 2 { &[] } else { from });
                        self.known(rd, 4 << dbl as u8, finite.then_some(dbl));
                        if normal {
                            self.flush_done(rd, dbl);
                        }
                    }
                    3 => {
                        self.varg(rn, dbl);
                        self.simd(if dbl { 239 } else { 227 });
                        self.hands_on(&[rn], 4 << dbl as u8);
                        self.exact = true;
                        self.fresult(rd, dbl, &[rn]);
                    }
                    // the conversions to the other size
                    4 if dbl => {
                        self.varg(rn, true);
                        self.simd(94);
                        self.cut((!self.clean(&[rn], 8)).then_some(&LOW32));
                        self.hands_on(&[rn], 8);
                        self.w.other = true;
                        self.fresult(rd, false, &[]);
                    }
                    5 if !dbl => {
                        self.varg(rn, false);
                        self.simd(95);
                        self.cut((!self.clean(&[rn], 4)).then_some(&LOW64));
                        self.hands_on(&[rn], 4);
                        self.w.other = true;
                        self.exact = true;
                        self.fresult(rd, true, &[]);
                    }
                    _ => return Done::Unsupported,
                }
                return Done::Next;
            }
            if insn & 0xff20_1fe0 == 0x1e20_1000 {
                // FMOV of an immediate
                let imm = ((insn >> 13) & 0xff) as u64;
                let (sign, b6, low) = (imm >> 7, (imm >> 6) & 1, imm & 0x3f);
                let mut v = [0u8; 16];
                if dbl {
                    let bits = sign << 63 | (if b6 != 0 { 0x3fc } else { 0x400 } | (low >> 4)) << 52 | (low & 15) << 48;
                    v[..8].copy_from_slice(&bits.to_le_bytes());
                } else {
                    let bits = (sign << 31 | (if b6 != 0 { 0x7c } else { 0x80 } | (low >> 4)) << 23 | (low & 15) << 19) as u32;
                    v[..4].copy_from_slice(&bits.to_le_bytes());
                }
                self.vconst(&v);
                self.vset(rd);
                self.known(rd, 4 << dbl as u8, Some(dbl));
                self.flush_done(rd, dbl);
                return Done::Next;
            }
            if insn & 0x7f20_fc00 == 0x1e20_0000 {
                // to and from integers
                let sf = insn >> 31 != 0;
                match (insn >> 16) & 31 {
                    k @ (2 | 3) => {
                        (self.fp, self.flushes) = (true, true);
                        self.rz(rn, sf);
                        self.b(match (dbl, sf) {
                            (true, true) => 0xb9,
                            (true, false) => 0xb7,
                            (false, false) => 0xb2,
                            (false, true) => 0xb4,
                        } + (k - 2) as u8);
                        self.set(f0);
                        self.fput(rd, dbl, false);
                        self.known(rd, 4 << dbl as u8, Some(dbl));
                        self.flush_done(rd, dbl);
                    }
                    k @ (0x18 | 0x19) => {
                        // FCVTZS, FCVTZU; out of range and NaN: the interpreter
                        self.fp = true;
                        self.farg(rn, dbl);
                        self.set(f0);
                        let limit = if sf { 9223372036854775808.0f64 } else { 2147483648.0 };
                        let konst = |j: &mut Jit, x: f64| {
                            if dbl {
                                j.b(0x44);
                                for b in x.to_le_bytes() {
                                    j.b(b);
                                }
                            } else {
                                j.b(0x43);
                                for b in (x as f32).to_le_bytes() {
                                    j.b(b);
                                }
                            }
                        };
                        self.get(f0);
                        if k == 0x18 {
                            self.b(if dbl { 0x99 } else { 0x8b });
                        }
                        konst(self, limit);
                        self.b(if dbl { 0x63 } else { 0x5d });
                        if k == 0x19 {
                            self.get(f0);
                            konst(self, -1.0);
                            self.b(if dbl { 0x64 } else { 0x5e });
                            self.b(0x71);
                        }
                        self.b(0x45);
                        self.bail_if();
                        self.get(f0);
                        self.b(0xfc);
                        self.b((sf as u8) << 2 | (dbl as u8) << 1 | (k & 1) as u8);
                        self.wz(rd, sf);
                    }
                    6 if sf == dbl => {
                        self.vget(rn);
                        self.simd(if sf { 29 } else { 27 });
                        self.b(0);
                        self.wz(rd, sf);
                    }
                    7 if sf == dbl => {
                        self.vconst(&[0; 16]);
                        self.rz(rn, sf);
                        self.simd(if sf { 30 } else { 28 });
                        self.b(0);
                        self.vset(rd);
                        self.known(rd, 4 << dbl as u8, None);
                    }
                    _ => return Done::Unsupported,
                }
                return Done::Next;
            }
            return Done::Unsupported;
        }
        if insn & 0xff00_0000 == 0x1f00_0000 && ftype < 2 {
            // FMADD, FMSUB, FNMADD, FNMSUB: only with a fused multiply-add of the host
            if FUSED == 0 {
                return Done::Unsupported;
            }
            let ra = (insn >> 10) & 31;
            let (o1, o0) = (insn & (1 << 21) != 0, insn & 0x8000 != 0);
            for r in [rn, rm, ra] {
                self.varg(r, dbl);
            }
            if o1 {
                // (the operand, not the result: 6 - 2 * 3 is +0 in all four)
                self.simd(if dbl { 237 } else { 225 });
            }
            self.simd(if dbl { 0x107 } else { 0x105 } + (o0 != o1) as u32);
            self.hands_on(&[rn, rm, ra], 4 << dbl as u8);
            if o1 && !o0 {
                // -0 * 0 - 0 is -0
                self.cut(Some(if dbl { &LOW64 } else { &LOW32 }));
                self.fresult(rd, dbl, &[]);
            } else {
                self.fresult(rd, dbl, &[rn, rm, ra]);
            }
            return Done::Next;
        }
        // SCVTF, UCVTF, FCVTZS, FCVTZU of a scalar in a vector register
        if insn & 0xdfbf_fc00 == 0x5e21_d800 || insn & 0xdfbf_fc00 == 0x5ea1_b800 {
            let dbl = insn & (1 << 22) != 0;
            let u = insn & (1 << 29) != 0;
            let f0 = if dbl { F0 } else { S0 };
            (self.fp, self.flushes) = (true, true);
            if insn & 0x0080_0000 == 0 {
                self.vget(rn);
                self.simd(if dbl { 29 } else { 27 });
                self.b(0);
                self.b(if dbl { 0xb9 } else { 0xb2 } + u as u8);
                self.set(f0);
                self.fput(rd, dbl, false);
                self.known(rd, 4 << dbl as u8, Some(dbl));
            } else {
                if u {
                    return Done::Unsupported;
                }
                self.farg(rn, dbl);
                self.tee(f0);
                self.b(if dbl { 0x99 } else { 0x8b });
                if dbl {
                    self.b(0x44);
                    for b in 9223372036854775808.0f64.to_le_bytes() {
                        self.b(b);
                    }
                    self.b(0x63);
                } else {
                    self.b(0x43);
                    for b in 2147483648.0f32.to_le_bytes() {
                        self.b(b);
                    }
                    self.b(0x5d);
                }
                self.b(0x45);
                self.bail_if();
                self.vconst(&[0; 16]);
                self.get(f0);
                self.b(0xfc);
                self.b(if dbl { 6 } else { 0 });
                self.simd(if dbl { 30 } else { 28 });
                self.b(0);
                self.vset(rd);
            }
            return Done::Next;
        }
        // FABD of scalars
        if insn & 0xffa0_fc00 == 0x7ea0_d400 {
            let dbl = insn & (1 << 22) != 0;
            self.varg(rn, dbl);
            self.varg(rm, dbl);
            self.simd(if dbl { 241 } else { 229 });
            self.simd(if dbl { 236 } else { 224 });
            self.hands_on(&[rn, rm], 4 << dbl as u8);
            self.exact = true;
            self.fresult(rd, dbl, &[rn, rm]);
            return Done::Next;
        }
        // ADDHN, SUBHN: the high halves of the lanes of a sum or a difference
        if insn & 0xff20_dc00 == 0x0e20_4000 && ftype < 3 {
            self.vget(rn);
            self.vget(rm);
            self.simd(LANES[ftype as usize + 1][(insn >> 13 & 1) as usize]);
            self.c32(8 << ftype);
            self.simd([139, 171, 203][ftype as usize] + 2);
            self.narrow(1 << ftype);
            self.vset(rd);
            return Done::Next;
        }
        // SHRN: the low halves of the lanes shifted right
        if insn & 0xff80_fc00 == 0x0f00_8400 && matches!((insn >> 19) & 15, 1..=7) {
            let size = 31 - ((insn >> 19) & 15).leading_zeros();
            let bytes = 1usize << size;
            self.vget(rn);
            self.c32((16 << size) - ((insn >> 16) & 127));
            self.simd([139, 171, 203][size as usize] + 2);
            self.narrow(bytes);
            self.vset(rd);
            return Done::Next;
        }
        // AdvSIMD two-register miscellaneous, integer: compares with zero, ABS, NEG, NOT, REV
        if insn & 0x9f3e_0c00 == 0x0e20_0800 {
            let q = insn & (1 << 30) != 0;
            let u = insn & (1 << 29) != 0;
            let size = ftype as usize;
            let t = &LANES[size];
            let mut ok = true;
            match ((insn >> 12) & 31, u) {
                _ if size == 3 && !q => ok = false,
                (0x08, _) | (0x09, false) => {
                    self.vget(rn);
                    self.vconst(&[0; 16]);
                    self.simd(if insn & (1 << 12) != 0 { t[2] } else if u { t[5] } else { t[3] });
                }
                (0x09, true) | (0x0a, false) => {
                    self.vconst(&[0; 16]);
                    self.vget(rn);
                    self.simd(if u { t[5] } else { t[3] });
                }
                (0x0b, _) => {
                    self.vget(rn);
                    self.simd(t[12 + u as usize]);
                }
                (0x05, true) if size == 0 => {
                    self.vget(rn);
                    self.simd(77);
                }
                (0x00, _) | (0x01, false) if size + (if insn & (1 << 12) != 0 { 2 } else { u as usize }) < 3 => {
                    // REV64, REV32, REV16: the lanes of every 8, 4 or 2 bytes in reverse
                    let group = 8usize >> if insn & (1 << 12) != 0 { 2 } else { u as usize };
                    let bytes = 1usize << size;
                    let mut m = [0u8; 16];
                    for i in 0..16 {
                        let j = i % group;
                        m[i] = (i - j + (group / bytes - 1 - j / bytes) * bytes + j % bytes) as u8;
                    }
                    self.vget(rn);
                    self.vget(rn);
                    self.shuffle(&m);
                }
                _ => ok = false,
            }
            if ok {
                if !q {
                    self.vconst(&LOW64);
                    self.simd(78);
                }
                self.vset(rd);
                return Done::Next;
            }
        }
        // SSHR, USHR, SHL of a vector by an immediate
        if insn & 0x9f80_0400 == 0x0f00_0400 && (insn >> 19) & 15 != 0 {
            let q = insn & (1 << 30) != 0;
            let u = insn & (1 << 29) != 0;
            let immhb = (insn >> 16) & 127;
            let size = 31 - ((insn >> 19) & 15).leading_zeros();
            let esize = 8u32 << size;
            let opcode = (insn >> 11) & 31;
            if (size == 3 && !q) || !(opcode == 0 || (opcode == 0x0a && !u)) {
                return Done::Unsupported;
            }
            let base = [107, 139, 171, 203][size as usize];
            if opcode == 0 {
                let sh = 2 * esize - immhb;
                if u && sh == esize {
                    self.vconst(&[0; 16]);
                    self.vset(rd);
                    return Done::Next;
                }
                self.vget(rn);
                self.c32(sh.min(esize - 1));
                self.simd(base + if u { 2 } else { 1 });
            } else {
                self.vget(rn);
                self.c32(immhb - esize);
                self.simd(base);
            }
            if !q {
                self.vconst(&LOW64);
                self.simd(78);
            }
            self.vset(rd);
            return Done::Next;
        }
        // SADDLP, UADDLP, SADALP, UADALP, and SCVTF, UCVTF of 32-bit lanes
        if insn & 0x9f3e_0c00 == 0x0e20_0800 {
            let q = insn & (1 << 30) != 0;
            let u = insn & (1 << 29) != 0;
            let size = ftype;
            match (insn >> 12) & 31 {
                o @ (2 | 6) if size < 2 => {
                    self.vget(rn);
                    self.simd(if size == 0 { 124 } else { 126 } + u as u32);
                    if o == 6 {
                        self.vget(rd);
                        self.simd(if size == 0 { 142 } else { 174 });
                    }
                }
                0x1d if size == 0 => {
                    (self.fp, self.flushes) = (true, true);
                    self.vget(rn);
                    self.simd(250 + u as u32);
                }
                _ => return Done::Unsupported,
            }
            if !q {
                self.vconst(&LOW64);
                self.simd(78);
            }
            self.vset(rd);
            return Done::Next;
        }
        // MOVI, MVNI, FMOV of an immediate to a vector
        if insn & 0x9ff8_0c00 == 0x0f00_0400 {
            let q = insn & (1 << 30) != 0;
            let op = insn & (1 << 29) != 0;
            let cmode = (insn >> 12) & 15;
            let imm8 = (((insn >> 16) & 7) << 5 | ((insn >> 5) & 31)) as u64;
            let rep = |v: u64, bits: u32| {
                let mut x = 0u64;
                let mut i = 0;
                while i < 64 {
                    x |= v << i;
                    i += bits;
                }
                x
            };
            let mut imm = match cmode {
                0 | 2 | 4 | 6 => rep(imm8 << (8 * (cmode >> 1)), 32),
                8 | 10 => rep(imm8 << (8 * ((cmode >> 1) & 1)), 16),
                12 => rep(imm8 << 8 | 0xff, 32),
                13 => rep(imm8 << 16 | 0xffff, 32),
                14 if !op => rep(imm8, 8),
                14 => {
                    let mut x = 0u64;
                    for i in 0..8 {
                        if imm8 & (1 << i) != 0 {
                            x |= 0xffu64 << (8 * i);
                        }
                    }
                    x
                }
                15 if !op => {
                    let (sign, b6, low) = (imm8 >> 7, (imm8 >> 6) & 1, imm8 & 0x3f);
                    rep(sign << 31 | (if b6 != 0 { 0x7c } else { 0x80 } | (low >> 4)) << 23 | (low & 15) << 19, 32)
                }
                15 if q => {
                    let (sign, b6, low) = (imm8 >> 7, (imm8 >> 6) & 1, imm8 & 0x3f);
                    sign << 63 | (if b6 != 0 { 0x3fc } else { 0x400 } | (low >> 4)) << 52 | (low & 15) << 48
                }
                _ => return Done::Unsupported,
            };
            if op && cmode < 14 {
                imm = !imm;
            }
            let mut v = [0u8; 16];
            v[..8].copy_from_slice(&imm.to_le_bytes());
            if q {
                v[8..].copy_from_slice(&imm.to_le_bytes());
            }
            self.vconst(&v);
            self.vset(rd);
            return Done::Next;
        }
        // DUP, UMOV, INS with a general register, DUP of an element
        if insn & 0x9fe0_8400 == 0x0e00_0400 {
            let q = insn & (1 << 30) != 0;
            let imm5 = (insn >> 16) & 31;
            let size = imm5.trailing_zeros();
            if size > 3 {
                return Done::Unsupported;
            }
            let idx = (imm5 >> (size + 1)) as u8;
            if size == 3 && !q {
                return Done::Unsupported;
            }
            match (insn >> 11) & 15 {
                1 if insn & (1 << 29) == 0 => {
                    self.rz(rn, size == 3);
                    self.simd(15 + size);
                }
                0 if insn & (1 << 29) == 0 => {
                    self.vget(rn);
                    self.simd([22, 25, 27, 29][size as usize]);
                    self.b(idx);
                    self.simd(15 + size);
                }
                7 if insn & (1 << 29) == 0 && (q || size < 3) && (!q || size == 3) => {
                    self.vget(rn);
                    self.simd([22, 25, 27, 29][size as usize]);
                    self.b(idx);
                    self.wz(rd, q);
                    return Done::Next;
                }
                3 if insn & (1 << 29) == 0 && q => {
                    self.vget(rd);
                    self.rz(rn, size == 3);
                    self.simd([23, 26, 28, 30][size as usize]);
                    self.b(idx);
                    self.vset(rd);
                    return Done::Next;
                }
                _ => return Done::Unsupported,
            }
            if !q {
                self.vconst(&LOW64);
                self.simd(78);
            }
            self.vset(rd);
            return Done::Next;
        }
        // AdvSIMD three same, FP: add, sub, mul, div, max, min and the fused FMLA, FMLS
        if insn & 0x9f20_c400 == 0x0e20_c400 {
            let q = insn & (1 << 30) != 0;
            let u = insn & (1 << 29) != 0;
            let dbl = insn & (1 << 22) != 0;
            let a = insn & (1 << 23) != 0;
            if dbl && !q {
                return Done::Unsupported;
            }
            let base = if dbl { 240 } else { 228 };
            let o = match ((insn >> 11) & 31, u, a) {
                (0x1a, false, false) => base,
                (0x1a, false, true) => base + 1,
                (0x1b, true, false) => base + 2,
                (0x1f, true, false) => base + 3,
                (0x1e, false, true) => base + 4,
                (0x1e, false, false) => base + 5,
                (0x19, false, _) if FUSED != 0 => 0,
                _ => return Done::Unsupported,
            };
            self.fp = true;
            self.varg(rn, dbl);
            self.varg(rm, dbl);
            if o == 0 {
                self.varg(rd, dbl);
                self.simd(if dbl { 0x107 } else { 0x105 } + a as u32);
            } else {
                self.simd(o);
            }
            // (0 / 0 is no zero)
            if !q && (o == base + 3 || !self.clean(&[rn, rm, if o == 0 { rd } else { rn }], 8)) {
                self.cut(Some(&LOW64));
            }
            self.set(VT0);
            let bytes = if q { 16 } else { 8 };
            if o == 0 {
                self.hands_on(&[rn, rm, rd], bytes);
            } else if o < base + 3 {
                self.hands_on(&[rn, rm], bytes);
            } else if o == base + 3 {
                self.hands_on(&[rn], bytes);
            }
            self.exact = o != 0 && o != base + 2 && o != base + 3;
            self.settle_finite(rd, dbl);
            self.known(rd, bytes, Some(dbl));
            return Done::Next;
        }
        // SQADD, UQADD, SQSUB, UQSUB of vectors and of scalars, 8 and 16 bits
        if (insn & 0x9f20_0400 == 0x0e20_0400 || insn & 0xdf20_0400 == 0x5e20_0400) && ftype < 2 && matches!((insn >> 11) & 31, 1 | 5) {
            let scalar = insn & (1 << 28) != 0;
            let u = insn & (1 << 29) != 0;
            let sub = insn & (1 << 13) != 0;
            let mask = match (scalar, ftype, insn & (1 << 30) != 0) {
                (true, 0, _) => Some(&LOW8),
                (true, _, _) => Some(&LOW16),
                (false, _, false) => Some(&LOW64),
                _ => None,
            };
            let t = &LANES[ftype as usize];
            self.vget(rn);
            self.vget(rm);
            self.simd(t[sub as usize] + 1 + u as u32);
            self.set(VT0);
            // QC: a lane is not what the operation without the limits gives
            self.vget(rn);
            self.vget(rm);
            self.simd(t[sub as usize]);
            self.get(VT0);
            self.simd(t[14]);
            if let Some(m) = mask {
                self.vconst(m);
                self.simd(78);
            }
            self.simd(83);
            self.qc_if();
            self.get(VT0);
            if let Some(m) = mask {
                self.vconst(m);
                self.simd(78);
            }
            self.vset(rd);
            return Done::Next;
        }
        // AdvSIMD three same, integer
        if insn & 0x9f20_0400 == 0x0e20_0400 {
            let q = insn & (1 << 30) != 0;
            let u = insn & (1 << 29) != 0;
            let size = ftype;
            let opcode = (insn >> 11) & 31;
            if opcode == 3 && u && size != 0 {
                // BSL, BIT, BIF: bits of two registers, chosen by the third
                let (a, b, c) = [(rn, rm, rd), (rn, rd, rm), (rd, rn, rm)][size as usize - 1];
                self.vget(a);
                self.vget(b);
                self.vget(c);
                self.simd(82);
                if !q {
                    self.vconst(&LOW64);
                    self.simd(78);
                }
                self.vset(rd);
                return Done::Next;
            }
            if matches!(opcode, 0x14 | 0x15 | 0x17) && size < 3 && !(opcode == 0x17 && u) {
                // SMAXP, UMAXP, SMINP, UMINP, ADDP: of the pairs of lanes of rn, then of rm
                let bytes = 1usize << size;
                let lanes = (if q { 16 } else { 8 }) / bytes;
                for odd in 0..2 {
                    let mut m = [0u8; 16];
                    for i in 0..lanes * bytes {
                        let p = 2 * (i / bytes) + odd;
                        m[i] = (if p < lanes { p * bytes } else { 16 + (p - lanes) * bytes } + i % bytes) as u8;
                    }
                    self.vget(rn);
                    self.vget(rm);
                    self.shuffle(&m);
                }
                self.simd(LANES[size as usize][match (opcode, u) {
                    (0x14, false) => 9,
                    (0x14, true) => 10,
                    (0x15, false) => 7,
                    (0x15, true) => 8,
                    _ => 0,
                }]);
                if !q {
                    self.vconst(&LOW64);
                    self.simd(78);
                }
                self.vset(rd);
                return Done::Next;
            }
            self.vget(rn);
            self.vget(rm);
            if opcode == 3 {
                // AND, BIC, ORR, ORN, EOR; the selects are not done
                match (u, size) {
                    (false, 0) => self.simd(78),
                    (false, 1) => self.simd(79),
                    (false, 2) => self.simd(80),
                    (false, 3) => {
                        self.simd(77);
                        self.simd(80);
                    }
                    (true, 0) => self.simd(81),
                    _ => return Done::Unsupported,
                }
            } else {
                // per size: add, sub, eq, gt_s, gt_u, ge_s, ge_u, min_s, min_u, max_s, max_u, mul
                const T: [[u32; 12]; 4] = [
                    [110, 113, 35, 39, 40, 43, 44, 118, 119, 120, 121, 0],
                    [142, 145, 45, 49, 50, 53, 54, 150, 151, 152, 153, 149],
                    [174, 177, 55, 59, 60, 63, 64, 182, 183, 184, 185, 181],
                    [206, 209, 214, 217, 0, 219, 0, 0, 0, 0, 0, 0],
                ];
                let k = match (opcode, u) {
                    (0x10, false) => 0,
                    (0x10, true) => 1,
                    (0x11, true) => 2,
                    (0x06, false) => 3,
                    (0x06, true) => 4,
                    (0x07, false) => 5,
                    (0x07, true) => 6,
                    (0x0d, false) => 7,
                    (0x0d, true) => 8,
                    (0x0c, false) => 9,
                    (0x0c, true) => 10,
                    (0x13, false) => 11,
                    (0x0e, _) if size < 3 => {
                        // SABD, UABD: the maximum minus the minimum
                        let t = &T[size as usize];
                        self.simd(t[9 + u as usize]);
                        self.vget(rn);
                        self.vget(rm);
                        self.simd(t[7 + u as usize]);
                        self.simd(t[1]);
                        if !q {
                            self.vconst(&LOW64);
                            self.simd(78);
                        }
                        self.vset(rd);
                        return Done::Next;
                    }
                    _ => return Done::Unsupported,
                };
                let o = T[size as usize][k];
                if o == 0 || (size == 3 && !q) {
                    return Done::Unsupported;
                }
                self.simd(o);
            }
            if !q {
                self.vconst(&LOW64);
                self.simd(78);
            }
            self.vset(rd);
            return Done::Next;
        }
        Done::Unsupported
    }

    /// Header, locals and the loads of the registers in front of the body that ends at
    /// self.p: (start, length) of the module.
    unsafe fn assemble(&mut self, locals: bool) -> (u32, u32) {
        let body_end = self.p;
        // the code first: it may use more locals. The list of these goes below it, two bytes for each at most
        const CODE: u32 = JIT_BUF + 0x1000;
        const _: () = assert!(N_LOCALS * 2 + 8 < 0x1000);
        self.p = CODE as *mut u8;
        if locals {
            // where it leaves if the number is none of a block
            self.get(L_PC);
            self.set(NPC);
            self.get(L_PC);
            self.c64(!0xfff);
            self.b(0x83);
            self.set(PBASE);
            if self.lmap[TLB as usize] != 0 {
                self.own(TLB_AT);
                self.mem(0x28, 2, off(TLB_AT));
                self.set(TLB);
            }
        }
        let code_end = self.p as u32;
        self.p = JIT_BUF as *mut u8;
        let (mut groups, mut i) = (0, PARAMS as usize);
        while i < self.nloc as usize {
            groups += 1;
            let t = self.ltype[i];
            while i < self.nloc as usize && self.ltype[i] == t {
                i += 1;
            }
        }
        self.u(groups);
        i = PARAMS as usize;
        while i < self.nloc as usize {
            let (t, from) = (self.ltype[i], i);
            while i < self.nloc as usize && self.ltype[i] == t {
                i += 1;
            }
            self.u((i - from) as u32);
            self.b(t);
        }
        core::ptr::copy(CODE as *const u8, self.p, (code_end - CODE) as usize);
        self.p = self.p.add((code_end - CODE) as usize);
        let pro = self.p as u32 - JIT_BUF;
        core::ptr::copy(JIT_BUF as *const u8, (BODY - pro) as *mut u8, pro as usize);
        let func = pro + (body_end as u32 - BODY);
        let leb = |v: u32| (32 - (v | 1).leading_zeros() + 6) / 7;
        #[cfg(feature = "prof")]
        const HEAD: [u8; 99] = [
            0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
            1, 17, 2,
            0x60, 5, 0x7f, 0x7e, 0x7f, 0x7f, 0x7f, 1, 0x7f,
            0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f,
            2, 49, 3,
            3, b'e', b'n', b'v', 7, b'm', b'o', b'd', b'u', b'l', b'e', b's', 1, 0x64, 0, 1,
            (TABLE & 127 | 128) as u8, (TABLE >> 7) as u8, (TABLE & 127 | 128) as u8, (TABLE >> 7) as u8,
            3, b'e', b'n', b'v', 5, b't', b'a', b'b', b'l', b'e', 1, 0x70, 0, 0,
            3, b'e', b'n', b'v', 6, b'm', b'e', b'm', b'o', b'r', b'y', 2, 0, 0,
            3, 2, 1, 0,
            5, 3, 1, 0, 1, // a memory of one page for the counters
            7, 9, 2, 1, b'f', 0, 0, 1, b'p', 2, 1, // export "f" and the memory as "p"
            10,
        ];
        #[cfg(not(any(feature = "smp", feature = "prof")))]
        const HEAD: [u8; 91] = [
            0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, // magic, version
            1, 17, 2, // types
            0x60, 5, 0x7f, 0x7e, 0x7f, 0x7f, 0x7f, 1, 0x7f, // 0: a module, (i32, i64, i32, i32, i32) -> i32
            0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, // 1: a function of the CPU, (i32, i32, i32) -> i32
            2, 50, 3, // imports
            3, b'e', b'n', b'v', 7, b'm', b'o', b'd', b'u', b'l', b'e', b's', 1, 0x64, 0, 1, // env.modules: a table of (ref 0)
            (TABLE & 127 | 128) as u8, (TABLE >> 7) as u8, (TABLE & 127 | 128) as u8, (TABLE >> 7) as u8, // of a fixed size
            3, b'e', b'n', b'v', 5, b't', b'a', b'b', b'l', b'e', 1, 0x70, 0, 0, // env.table
            3, b'e', b'n', b'v', 6, b'm', b'e', b'm', b'o', b'r', b'y', 2, 0, 0x80, 2, // env.memory, at least 256 pages: accesses of the CPU's own area are in bounds
            3, 2, 1, 0, // function
            7, 5, 1, 1, b'f', 0, 0, // export "f"
            10, // code
        ];
        #[cfg(all(feature = "smp", not(feature = "prof")))]
        const HEAD: [u8; 93] = [
            0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, // magic, version
            1, 17, 2, // types
            0x60, 5, 0x7f, 0x7e, 0x7f, 0x7f, 0x7f, 1, 0x7f, // 0: a module, (i32, i64, i32, i32, i32) -> i32
            0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, // 1: a function of the CPU, (i32, i32, i32) -> i32
            2, 52, 3, // imports
            3, b'e', b'n', b'v', 7, b'm', b'o', b'd', b'u', b'l', b'e', b's', 1, 0x64, 0, 1, // env.modules: a table of (ref 0)
            (TABLE & 127 | 128) as u8, (TABLE >> 7) as u8, (TABLE & 127 | 128) as u8, (TABLE >> 7) as u8, // of a fixed size
            3, b'e', b'n', b'v', 5, b't', b'a', b'b', b'l', b'e', 1, 0x70, 0, 0, // env.table
            3, b'e', b'n', b'v', 6, b'm', b'e', b'm', b'o', b'r', b'y', 2, 3, 0, 0x80, 0x80, 4, // env.memory, shared
            3, 2, 1, 0, // function
            7, 5, 1, 1, b'f', 0, 0, // export "f"
            10, // code
        ];
        let hlen = HEAD.len() as u32 + leb(1 + leb(func) + func) + 1 + leb(func);
        let start = BODY - pro - hlen;
        self.p = start as *mut u8;
        for x in HEAD {
            self.b(x);
        }
        self.u(1 + leb(func) + func);
        self.b(1);
        self.u(func);
        self.p = body_end;
        #[cfg(feature = "prof")]
        {
            // the list of the instructions as data of the memory of the counters
            let n = crate::prof::list_len() as u32;
            self.b(11);
            self.u(1 + 1 + 1 + 1 + leb(crate::prof::LIST_AT) + 1 + leb(n) + n);
            self.b(1);
            self.b(2);
            self.b(1);
            self.b(0x41);
            self.s(crate::prof::LIST_AT as i64);
            self.b(0x0b);
            self.u(n);
            for i in 0..n as usize {
                self.b(crate::prof::LIST[i]);
            }
        }
        (start, self.p as u32 - start)
    }
}

impl Jit {
    /// (feature prof) adds one to the 64-bit counter at the address on the stack plus `off`,
    /// in the memory of the module
    #[cfg(feature = "prof")]
    unsafe fn prof_add(&mut self, addr: Option<u32>, off: u32) {
        for _ in 0..2 {
            match addr {
                Some(a) => self.c32(a),
                None => {
                    // the instruction that the interpreter must run
                    self.get(L_IDX);
                    self.c32(1023);
                    self.b(0x71);
                    self.c32(3);
                    self.b(0x74);
                }
            }
        }
        self.b(0x29);
        self.u(3 | 0x40);
        self.u(1);
        self.u(off);
        self.c64(1);
        self.b(0x7c);
        self.b(0x37);
        self.u(3 | 0x40);
        self.u(1);
        self.u(off);
    }
    /// With `a64_jit_config(20, 1)` the modules count what they do (`a64_jit_stat(40 + i)`,
    /// in units of 1024): 0 loads and 1 stores of registers, 2 TLB checks, 3 accesses that
    /// share one, 4 blocks, 5 dispatches, 6 saves of the flags, 7 loads and 8 stores of V
    /// registers, 9 exits to another page (10 calls, 11 returns, 12 jumps), 13 YIELD and ISB,
    /// 14 reads of the clock (not in units of 1024), 15 BR x16 or x17; of the TLB checks:
    /// 16 of stores, 17 of loads from pages that the program has written, 18 through SP, 19
    /// to addresses below the area of mmap and the stacks.
    unsafe fn cnt(&mut self, i: usize) {
        if !COUNT {
            return;
        }
        let a = &raw const CNT[i] as u32;
        self.own(a);
        self.own(a);
        self.mem(0x29, 3, off(a));
        self.c64(1);
        self.b(0x7c);
        self.mem(0x37, 3, off(a));
    }
    unsafe fn dbg(&mut self, i: usize) {
        if !cfg!(feature = "dbg") {
            return;
        }
        let a = &raw const DBG[i] as u32;
        self.own(a);
        self.own(a);
        self.mem(0x28, 2, off(a));
        self.c32(1);
        self.b(0x6a);
        self.mem(0x36, 2, off(a));
    }
    /// back to the interpreter (`enter`), with the pc stored
    unsafe fn to_cpu(&mut self) {
        self.regs();
        self.get(NPC);
        self.mem(0x37, 3, 256);
        self.get(L_LEFT);
        self.b(0x0f);
    }
    /// Puts the arguments of the next module and its index in the table on the stack.
    /// Branches to the enclosing block if there is no budget (a bail makes it negative) or
    /// no module for NPC.
    unsafe fn next_module(&mut self, deeper: u32) {
        self.get(L_LEFT);
        self.c32(0);
        self.b(0x4c);
        self.b(0x0d);
        self.u(0);
        // is the next pc the one of the cell?
        self.get(SITE);
        self.c32((NCELLS - 1) * 16);
        self.b(0x71);
        let mut cells = self.cells;
        if cfg!(feature = "smp") {
            self.get(0);
            self.b(0x6a);
            cells -= BASE;
        }
        self.tee(E);
        self.mem(0x29, 3, cells);
        self.own(XGEN_AT);
        self.mem(0x29, 3, off(XGEN_AT));
        self.b(0x85);
        self.get(NPC);
        self.b(0x52);
        self.if_();
        self.dbg(5);
        self.regs();
        self.get(NPC);
        self.mem(0x37, 3, 256);
        self.regs();
        self.get(E);
        self.c32(cells);
        self.b(0x6a);
        self.c32(0);
        self.cpu_call(find_helper);
        self.b(0x45);
        self.b(0x0d);
        self.u(1);
        self.end();
        self.regs();
        self.get(NPC);
        self.get(L_LEFT);
        self.get(L_DEPTH);
        if deeper != 0 {
            self.c32(deeper);
            self.b(0x6a);
        }
        self.get(E);
        self.mem(0x28, 2, cells + 12);
        self.get(E);
        self.mem(0x28, 2, cells + 8);
    }
    /// The code behind the exits: what `turns` does between two modules. A jump of
    /// the program calls the module of its target as a tail call, a call calls it, and a
    /// return returns to the module that called. The label numbers are X_*.
    unsafe fn exits(&mut self) {
        // a call
        self.b(0x0b);
        if CHAIN {
            self.get(L_DEPTH);
            self.c32(MAX_DEPTH);
            self.b(0x49);
            self.if_();
            self.dbg(1);
            self.b(0x02);
            self.b(0x40);
            #[cfg(feature = "prof")]
            {
                self.get(L_LEFT);
                self.set(INL);
                self.regs();
                self.get(NPC);
                self.mem(0x37, 3, 256);
                self.regs();
                self.c32(0);
                self.c32(0);
                self.cpu_call(callee_helper);
                self.b(0x1a);
            }
            self.next_module(1);
            self.b(0x11);
            self.u(0);
            self.u(0);
            // back from the call: go on behind it if that is where the program returned to
            self.tee(L_LEFT);
            self.c32(0);
            self.b(0x4c);
            self.if_();
            self.get(L_LEFT);
            self.b(0x0f);
            self.end();
            self.get(SITE);
            self.c32(21);
            self.b(0x76);
            self.set(L_IDX);
            self.regs();
            self.mem(0x29, 3, 256);
            self.tee(NPC);
            self.get(PBASE);
            self.get(SITE);
            self.c32(9);
            self.b(0x76);
            self.c32(0xffc);
            self.b(0x71);
            self.b(0xad);
            self.b(0x84);
            self.b(0x52);
            self.if_();
            self.dbg(3);
            self.get(L_LEFT);
            self.b(0x0f);
            self.end();
            self.dbg(2);
            #[cfg(feature = "prof")]
            {
                // how many instructions the call took
                for _ in 0..2 {
                    self.get(INL);
                    self.get(L_LEFT);
                    self.b(0x6b);
                    self.tee(I0);
                    self.c32(63);
                    self.get(I0);
                    self.c32(63);
                    self.b(0x49);
                    self.b(0x1b);
                    self.c32(3);
                    self.b(0x74);
                }
                let a = &raw const crate::prof::P.calls as u32;
                self.mem(0x29, 3, a);
                self.c64(1);
                self.b(0x7c);
                self.mem(0x37, 3, a);
            }
            // the dispatch: out of the block, the if, the labels of a return and a jump
            self.br(4);
            self.b(0x0b);
            self.to_cpu();
            self.end();
            self.get(L_DEPTH);
            self.c32(64);
            self.b(0x6a);
            self.set(L_DEPTH);
        }
        self.br(1);
        // a return: the module that called checks where it went
        self.b(0x0b);
        if CHAIN {
            self.get(L_DEPTH);
            self.c32(1);
            self.b(0x6b);
            self.c32(63);
            self.b(0x49);
            self.if_();
            self.dbg(0);
            self.to_cpu();
            self.end();
            self.get(L_DEPTH);
            self.if_();
            self.get(L_DEPTH);
            self.c32(64);
            self.b(0x6b);
            self.set(L_DEPTH);
            self.end();
        }
        // a jump
        self.b(0x0b);
        if TAIL {
            self.dbg(4);
            self.b(0x02);
            self.b(0x40);
            self.next_module(0);
            self.b(0x13);
            self.u(0);
            self.u(0);
            self.b(0x0b);
        }
        self.dbg(6);
        self.to_cpu();
    }
    /// Finds the groups of accesses in the block that starts at `l`. `xw` has the registers
    /// that an instruction writes, `next` if the block goes on after it.
    unsafe fn plan(&mut self, l: usize, ok: &[bool; PLACES], xw: &[u32; PLACES], next: &[bool; PLACES]) {
        const NONE: Group = Group { reg: 0, write: false, leader: 0, adj: 0, min: 0, max: 0, n: 0 };
        let mut gs = [NONE; 4];
        let mut i = l;
        loop {
            self.gl[i] = 0;
            let insn = self.word(i);
            if let Some((rn, off, size, write, wb, loads)) = mem_form(decode(insn), insn) {
                let limit = if rn == 31 { GROUP_SP } else { GROUP };
                let mut joined = false;
                if let Some(k) = gs.iter().position(|g| g.n != 0 && g.reg == rn && g.write == write) {
                    let rel = gs[k].adj + off;
                    let (min, max) = (gs[k].min.min(rel), gs[k].max.max(rel + size));
                    if max - min <= limit {
                        gs[k].min = min;
                        gs[k].max = max;
                        gs[k].n += 1;
                        self.gl[i] = gs[k].leader as u16 + 1;
                        self.gd[i] = rel as i16;
                        joined = true;
                    } else {
                        self.close(&gs[k], i);
                        gs[k].n = 0;
                    }
                }
                if !joined && size <= limit {
                    // a new group, in a free place or in the place of the oldest
                    let mut k = 0;
                    for q in 1..4 {
                        if gs[k].n != 0 && (gs[q].n == 0 || gs[q].leader < gs[k].leader) {
                            k = q;
                        }
                    }
                    if gs[k].n != 0 {
                        self.close(&gs[k], i);
                    }
                    gs[k] = Group { reg: rn, write, leader: i, adj: 0, min: off, max: off + size, n: 1 };
                    self.gl[i] = i as u16 + 1;
                    self.gd[i] = off as i16;
                }
                for g in gs.iter_mut() {
                    if g.n != 0 && loads & (1 << g.reg) != 0 {
                        self.close(g, i + 1);
                        g.n = 0;
                    } else if g.n != 0 && g.reg == rn {
                        g.adj += wb;
                    }
                }
            } else {
                for g in gs.iter_mut() {
                    if g.n != 0 && xw[i] & (1 << g.reg) != 0 {
                        self.close(g, i + 1);
                        g.n = 0;
                    }
                }
            }
            i += 1;
            if !next[i - 1] || i >= (*self.src).end() || !ok[i] || self.leader[i] != 0 {
                break;
            }
        }
        for g in gs.iter() {
            if g.n != 0 {
                self.close(g, i);
            }
        }
    }
    /// The group is complete: its accesses are before `end`.
    unsafe fn close(&mut self, g: &Group, end: usize) {
        let tag = g.leader as u16 + 1;
        for i in g.leader..end {
            if self.gl[i] == tag {
                if g.n < 2 {
                    self.gl[i] = 0;
                } else {
                    self.gd[i] = (self.gd[i] as i32 - g.min) as i16;
                }
            }
        }
        self.gh[g.leader] = (g.max - g.min) as u16;
    }
}

/// Finds the module for the pc of the registers and puts it into a cell; 0 if there is none.
extern "C" fn find_helper(r: *mut crate::Regs, cell: u32, _: i32) -> i32 {
    unsafe {
        let pc = (*r).pc;
        match find(r, pc) {
            Some(slot) => {
                *(cell as *mut u64) = mmu::cell_for(pc, false);
                *((cell + 8) as *mut u32) = slot as u32;
                *((cell + 12) as *mut u32) = number(slot, pc);
                1
            }
            None => 0,
        }
    }
}

/// What the module of the slot takes for the block at the pc (`Jit::block_at`)
#[inline(always)]
unsafe fn number(slot: usize, pc: u64) -> u32 {
    let i = (pc as u32 >> 2) & 1023;
    #[cfg(feature = "smp")]
    let map = crate::share::map_at(slot);
    #[cfg(not(feature = "smp"))]
    let map = MAP_OF[slot] as u32;
    if map == 0 {
        i
    } else {
        *((MAPS_AT + (map - 1) * 1024 + i) as *const u8) as u32
    }
}

/// the slot of the module that has a block at the pc
unsafe fn find(r: *mut crate::Regs, pc: u64) -> Option<usize> {
    let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
    if (*e).x != pc >> 12 || pc & 3 != 0 {
        return None;
    }
    let host = (pc as u32 & !0xfff).wrapping_add((*e).addend);
    let mut s = (*e).slot as usize;
    if s == 0 || (*pages::meta(s - 1)).key != host + 1 {
        s = pages::get(host) + 1;
        (*e).slot = s as u32;
    }
    let slot = s - 1;
    // a module that needs the default FPCR is not entered with another one (a change of
    // FPCR makes the cells invalid)
    ((*pages::ops(slot).add((pc as usize & 0xffc) >> 2)).kind == hot::k::Jit && fits(slot, (*r).fpcr)).then_some(slot)
}

/// Can the module of the page run with this FPCR? One with floats only rounds to the nearest, and
/// flushes to zero only if it was made for that: the page gets one if it asks for it here. (The
/// other bits are for NaNs and half precision, which are the work of the interpreter.)
pub unsafe fn fits(slot: usize, fpcr: u32) -> bool {
    let pm = pages::meta(slot);
    if (*pm).flags & PAGE_FP == 0 || !fp::special_fpcr(fpcr) {
        return true;
    }
    if fpcr & fp::FPCR_RMODE != 0 {
        return false;
    }
    if (*pm).flags & (PAGE_FZ | PAGE_FLUSH) == 0 {
        (*pm).flags |= PAGE_FLUSH;
        (*pm).hot = 0;
        (*pm).limit = first();
    }
    (*pm).flags & PAGE_FZ != 0
}
/// Is a page that is hot in the interpreter one to compile? Not if it has a module, unless that is one
/// that `fits` refuses.
pub fn wanted(flags: u32) -> bool {
    flags & pages::PAGE_JIT == 0 || flags & (PAGE_FP | PAGE_FZ | PAGE_FLUSH) == PAGE_FP | PAGE_FLUSH
}

/// What a module with PAGE_FZ compares floats with, singles and then doubles. A smaller one is flushed to
/// zero: the smallest normal number, or 0. And a result that may have been smaller before it was
/// rounded is the work of the interpreter: that number, or a NaN, which nothing is equal to.
///
/// And what the code for half precision (`jit_half.rs`) leaves to the interpreter: a half as large as
/// infinity, or all if they are flushed to zero.
pub unsafe fn flush_to_zero(fpcr: u32) {
    let on = fpcr & fp::FPCR_FZ != 0;
    *(crate::layout::HALF_AT as *mut [u16; 8]) = [if fpcr & fp::FPCR_FZ16 != 0 { 0 } else { 0x7c00 }; 8];
    let at = crate::layout::FZ_AT as *mut u64;
    let (single, double) = (f32::MIN_POSITIVE.to_bits() as u64 * 0x1_0000_0001, f64::MIN_POSITIVE.to_bits());
    for (i, v) in (if on { [single, single, double, double] } else { [0, !0, 0, !0] }).into_iter().enumerate() {
        *at.add(2 * i) = v;
        *at.add(2 * i + 1) = v;
    }
}

/// NZCV of FLAGS
extern "C" fn flags_helper(_: *mut crate::Regs, _: u32, _: i32) -> i32 {
    unsafe {
        let nz = nzcv();
        set_nzcv(nz);
        nz as i32
    }
}

/// Gives FLAGS another kind with the same NZCV; 1 if it has none.
extern "C" fn flags_as(_: *mut crate::Regs, kind: u32, _: i32) -> i32 {
    // the upper halves of the operands for each NZCV, the lower ones are 0
    const NO: [u32; 2] = [1, !0];
    const N: u32 = 1 << 31;
    const P: u32 = 1 << 30;
    const SUB: [[u32; 2]; 16] = [[0, N | P], NO, [2, 1], [N, P], NO, NO, [0, 0], NO, [0, 1], [P, N], [N | P, 1], NO, NO, NO, NO, NO];
    const ADD: [[u32; 2]; 16] = [[1, 0], NO, [!0, 2], [N, N | 1], [0, 0], NO, [!0, 1], [N, N], [N, 0], [P, P], [N | P, N | P], NO, NO, NO, NO, NO];
    const LOGIC: [[u32; 2]; 16] = [[1, 0], NO, NO, NO, [0, 0], NO, NO, NO, [N, 0], NO, NO, NO, NO, NO, NO, NO];
    // SAFETY: only this CPU has it
    unsafe {
        let nz = nzcv();
        let [a, b] = match (kind + 1) as u8 / 2 {
            K_SUB => &SUB,
            K_LOGIC => &LOGIC,
            _ => &ADD,
        }[nz as usize >> 28];
        if [a, b] == NO {
            return 1;
        }
        let down = 32 - (kind & 1) * 32;
        *FLAGS = Flags { kind, nz: 0, a: (a as u64) << down, b: (b as u64) << down };
        debug_assert!(nzcv() == nz);
        0
    }
}

extern "C" fn sha3_helper(r: *mut crate::Regs, insn: u32, _: i32) -> i32 {
    unsafe { !crate::crypto::sha3(r, insn) as i32 }
}
extern "C" fn sha2_helper(r: *mut crate::Regs, insn: u32, _: i32) -> i32 {
    unsafe { !crate::crypto::sha2(r, insn) as i32 }
}
extern "C" fn aes_helper(r: *mut crate::Regs, insn: u32, _: i32) -> i32 {
    unsafe { !crate::crypto::aes(r, insn) as i32 }
}

/// What a module leaves to the code of the interpreter (the rest of FP and AdvSIMD,
/// system registers): 0, or 1 for an instruction that the interpreter must refuse.
extern "C" fn crypto_helper(r: *mut crate::Regs, insn: u32, kind: i32) -> i32 {
    unsafe {
        let ok = match kind {
            5 => match crate::sys::mrs(r, insn, 0) {
                Some(v) => {
                    if insn & 31 != 31 {
                        (*r).x[(insn & 31) as usize] = v;
                    }
                    true
                }
                None => false,
            },
            6 => {
                let v = if insn & 31 == 31 { 0 } else { (*r).x[(insn & 31) as usize] };
                crate::sys::msr(r, insn, v, &mut 0)
            }
            _ => crate::simd::exec(r, insn),
        };
        !ok as i32
    }
}

/// Asks the host: is there a fused multiply-add in wasm (relaxed SIMD), a multiplication to 128 bits, are there tail calls,
/// and may a module use them?
pub unsafe fn init() {
    #[cfg(feature = "prof")]
    crate::prof::begin(0);
    if PRICE[0] == 0 {
        PRICE = host_price();
    }
    flush_to_zero(0);
    let mut j = Jit::new(core::ptr::null());
    let x = (1.0f64 + 1.0 / (1u64 << 30) as f64).to_le_bytes();
    let y = (-(1.0f64 + 1.0 / (1u64 << 29) as f64)).to_le_bytes();
    let mut v = [0u8; 16];
    v[..8].copy_from_slice(&x);
    v[8..].copy_from_slice(&x);
    j.vconst(&v);
    j.vconst(&v);
    v[..8].copy_from_slice(&y);
    v[8..].copy_from_slice(&y);
    j.vconst(&v);
    j.simd(0x107);
    j.simd(33);
    j.b(0);
    j.b(0x44);
    for _ in 0..8 {
        j.b(0);
    }
    j.b(0x62);
    j.b(0x0b);
    let (start, len) = j.assemble(false);
    FUSED = 0;
    RELAXED = crate::jit(start, len, SLOT_BASE + PROBE_SLOT) != 0;
    if RELAXED {
        FUSED = module(PROBE_SLOT as usize)(core::ptr::null_mut(), 0, 0, 0, 0) as u32;
    }
    // -1 * -1: the high half is 0 with signs, and 2^64 - 2 without
    j.p = BODY as *mut u8;
    for signed in [true, false] {
        j.c64(!0);
        j.c64(!0);
        j.mul_wide(signed);
        j.set(1);
        j.b(0x1a);
        j.get(1);
        if signed {
            j.b(0x50);
        } else {
            j.c64(!1);
            j.b(0x51);
            j.b(0x71);
        }
    }
    j.b(0x0b);
    let (start, len) = j.assemble(false);
    WIDE = crate::jit(start, len, SLOT_BASE + PROBE_SLOT) != 0 && module(PROBE_SLOT as usize)(core::ptr::null_mut(), 0, 0, 0, 0) == 1;
    // tail calls: a module with one that never runs must compile and run
    j.p = BODY as *mut u8;
    j.c32(0);
    j.if_();
    for l in [0, 1, 2, 3, L_IDX] {
        j.get(l);
    }
    j.c32(PROBE_SLOT);
    j.b(0x13);
    j.u(0);
    j.u(0);
    j.b(0x0b);
    j.c32(1);
    j.b(0x0b);
    let (start, len) = j.assemble(false);
    let can = crate::jit(start, len, SLOT_BASE + PROBE_SLOT);
    CHAIN = can != 0 && module(PROBE_SLOT as usize)(core::ptr::null_mut(), 0, 0, 0, 0) == 1;
    // they work, and the page ends at one that goes to another module: only the host knows
    TAIL = CHAIN && can & 2 == 0;
}

/// The table has a new module of the page: the entries of the one before are gone, and the ones of
/// this one, a bit for each instruction, lead into it. `fp` is the one of `Made`.
pub unsafe fn entries(slot: usize, starts: &[u32; 32], fp: u32) {
    let (pm, ops) = (pages::meta(slot), pages::ops(slot));
    let mut new = false;
    if (*pm).flags & pages::PAGE_JIT != 0 {
        // the cells have the numbers of the blocks of the module before
        mmu::renew();
    }
    for i in 0..1024 {
        if bit(starts, i) {
            new |= (*ops.add(i)).kind != hot::k::Jit;
            (*ops.add(i)).kind = hot::k::Jit;
        } else if (*ops.add(i)).kind == hot::k::Jit {
            *(ops.add(i) as *mut u64) = hot::prepare(*(((*pm).key - 1) as *const u32).add(i), i as u32);
        }
    }
    let had = (*pm).flags & (PAGE_FP | PAGE_FZ | pages::PAGE_JIT);
    if fp != 0 && (had == pages::PAGE_JIT || had & !fp & PAGE_FZ != 0) {
        // the cells that lead here did not look at FPCR
        mmu::renew();
    }
    // Each module doubles the price of the next one, so that a page is not compiled for good for instructions
    // that only the interpreter runs. A module with a new entry is another case: an entry comes only once.
    let more = if new && (*pm).flags / pages::PAGE_MODULE >= MADE_BEFORE { 0 } else { pages::PAGE_MODULE };
    (*pm).flags = ((*pm).flags & !(PAGE_FP | PAGE_FZ) | pages::PAGE_SEEN | pages::PAGE_JIT | fp) + more;
    hot::join(ops, 0, 1024);
}

/// Compiles the page of a slot, whose virtual address is `va`.
pub unsafe fn compile(slot: usize, va: u64) {
    #[cfg(feature = "smp")]
    let changes = crate::share::changes_of((*pages::meta(slot)).key - 1);
    #[cfg(feature = "smp")]
    crate::share::learn(slot);
    let src = &mut *(&raw mut SOURCE);
    if !look(slot, va, src) {
        return;
    }
    let made = build(src);
    if !put(slot, &made) {
        return;
    }
    #[cfg(feature = "smp")]
    crate::share::publish(slot, changes, &made, &src.ran);
    entries(slot, &made.starts, made.fp);
}

/// The table of the CPU gets a module of the page of a slot. False: there is none, or it cannot be
/// used.
pub unsafe fn put(slot: usize, made: &Made) -> bool {
    let pm = pages::meta(slot);
    #[cfg(not(feature = "smp"))]
    if made.map != 0 && !claim(made.map as usize - 1, &made.starts) {
        // once more, unless it would get the same place again: two maps with one hash
        if MAP_KEY[made.map as usize - 1] != map(&made.starts).1 {
            (*pm).hot = u32::MAX / 2;
        } else {
            (*pm).limit = u32::MAX;
        }
        return false;
    }
    if made.len == 0 || crate::jit(made.start, made.len, SLOT_BASE + slot as u32) == 0 {
        (*pm).limit = u32::MAX;
        return false;
    }
    MODULES[0] += 1;
    MODULES[1] += made.len;
    INLINED += made.inlined;
    #[cfg(not(feature = "smp"))]
    {
        MAP_OF[slot] = made.map as u16;
    }
    true
}

/// A module that was made for another machine too: `ran` is in it. False: it names a map that is another
/// one here.
#[cfg(not(feature = "smp"))]
pub unsafe fn adopt(slot: usize, made: &Made, ran: &[u32; 32]) -> bool {
    if made.map != 0 && !claim(made.map as usize - 1, &made.starts) {
        return false;
    }
    // They count as ones that ran, so that a change of them is one of the module.
    let (ops, marks, words) = (pages::ops(slot), pages::entries(slot), ((*pages::meta(slot)).key - 1) as *const u32);
    for i in 0..1024 {
        if bit(ran, i) && (*ops.add(i)).kind == hot::k::Fresh {
            *(ops.add(i) as *mut u64) = hot::prepare(*words.add(i), i as u32);
        }
        if bit(&made.starts, i) {
            *marks.add(i) = pages::JUMPED;
        }
    }
    true
}

/// `Flow::flags` while the jumps bring different ones
const MIXED: u16 = !0;

/// Fills `FLOW` for the blocks of a page. All jumps that keep registers in locals go forward, so one
/// way through the page is enough for each of the questions.
unsafe fn flow(j: &Jit, ok: &[bool; PLACES], next: &[bool; PLACES]) {
    let last = (*j.src).end() - 1;
    let f = &mut *(&raw mut FLOW);
    let block = |i: usize| i < 1024 && j.leader[i] == 2;
    // where a jump that is no call goes in the page
    let jump = |i: usize| {
        let insn = j.word(i);
        if decode(insn) == Op::Bl {
            return None;
        }
        jump_target(insn, i).map(|t| if (0..1024).contains(&t) && block(t as usize) { t as usize } else { 1024 })
    };
    let ends = |i: usize| !next[i] || i == last || !ok[i + 1] || j.leader[i + 1] != 0;
    // what is read from an instruction on before it is written (in `need` for now), and the blocks
    // that a jump back or the return of a call goes to
    let (mut direct, mut outside) = ([0u32; 32], [0u32; 32]);
    for i in (0..=last).rev().filter(|&i| ok[i]) {
        let mut after = if next[i] && i < last && ok[i + 1] { f.need[i + 1] } else { 0 };
        if let Some(t) = jump(i) {
            if t < 1024 && t > i {
                after |= f.need[t];
                direct[t >> 5] |= 1 << (t & 31);
            } else if t < 1024 {
                outside[t >> 5] |= 1 << (t & 31);
            }
        }
        f.need[i] = f.reads[i] | after & !(f.writes[i] | f.lost[i]);
        if i < last && matches!(decode(j.word(i)), Op::Bl | Op::Blr) {
            outside[(i + 1) >> 5] |= 1 << ((i + 1) & 31);
        }
    }
    // what is in locals: in `keep` what all jumps to a block have
    let mut covered = [0u32; PLACES.div_ceil(32)];
    let mut came = [0u32; 32];
    f.keep = [!0; PLACES];
    f.stale = [0; PLACES];
    f.back = [0; PLACES];
    f.held = [0; PLACES];
    f.flags = [0; PLACES];
    f.saved = [true; PLACES];
    for l in (0..1024).filter(|&l| block(l)) {
        let (own, _) = before_write(f, l, ends);
        let far = !bit(&outside, l) && (bit(&direct, l) || !bit(&(*j.src).marks, l) || l > 0 && ok[l - 1] && next[l - 1]);
        // a block that is entered from outside loads only what it reads itself
        let want = if far { f.need[l] } else { own };
        f.keep[l] = if bit(&came, l) { f.keep[l] & want } else { 0 };
        let mut have = f.keep[l] | j.repeats(l, ends).map_or(0, |end| before_write(f, l, |i| i == end).0);
        // a block that a jump back goes to finds the flags in memory
        if !bit(&came, l) || bit(&outside, l) || !j.live[l] || f.flags[l] == MIXED {
            f.flags[l] = 0;
        }
        let mut flags = f.flags[l];
        let mut led = [0u16; 2];
        let mut i = l;
        loop {
            let g = j.gl[i];
            if g != 0 {
                let w = mem_form(decode(j.word(i)), j.word(i)).is_some_and(|m| m.3) as usize;
                if g as usize == i + 1 {
                    led[w] = g;
                } else if led[w] == g {
                    covered[i >> 5] |= 1 << (i & 31);
                }
            }
            have = have & !f.lost[i] | f.have[i];
            let op = decode(j.word(i));
            if flag_use(op).1 {
                flags = f.sets[i];
            } else if matches!(op, Op::Bl | Op::Blr) {
                flags = 0;
            }
            let end = ends(i);
            for t in [jump(i), (end && next[i]).then_some(i + 1)].into_iter().flatten() {
                if t > i && block(t) {
                    f.keep[t] &= have;
                    f.flags[t] = if bit(&came, t) && f.flags[t] != flags || flags == 0 { MIXED } else { flags };
                    came[t >> 5] |= 1 << (t & 31);
                }
            }
            if end {
                break;
            }
            i += 1;
        }
    }
    // what has to be in memory: `all` for each way from here, `main` for the way through the block
    for l in (0..1024).rev().filter(|&l| block(l)) {
        let (own, last) = before_write(f, l, ends);
        let to = |t: usize, i: usize, f: &Flow| if t > i && block(t) { f.mem[t] } else { !0 };
        let (mut all, mut main, mut seen, mut lost) = (0, 0, 0, false);
        for i in (l..=last).rev() {
            let t = jump(i);
            if i == last {
                all = match t {
                    _ if next[i] => to(i + 1, i, f),
                    Some(t) => to(t, i, f),
                    _ => !0,
                };
                main = all;
            }
            f.need[i] = main;
            if t == Some(l) {
                // a loop stores what it has to on its ways out: this one is one of them
                main = 0;
            }
            if let Some(t) = t {
                all |= to(t, i, f);
            }
            all &= !f.writes[i];
            main &= !f.writes[i];
            seen &= !f.writes[i];
            if t.is_none() && f.looks[i] & O_EXIT != 0 {
                all = !0;
            }
            if f.looks[i] & O_ALL != 0 {
                (all, main, lost) = (!0, !0, true);
            }
            if f.looks[i] & O_BAIL != 0 && !bit(&covered, i) {
                seen = !0;
            }
        }
        if (*j.src).tail != 0 && l == (*j.src).head as usize {
            // it may leave before its first instruction (`ask_next_page`)
            seen = !0;
        }
        f.mem[l] = all | (own | seen) & !f.keep[l];
        if let Some(end) = j.repeats(l, ends) {
            // what the loop writes is in locals from the start, and only its exits store it, unless a
            // function in it reads the registers in memory
            let writes = if lost { 0 } else { (l..=end).fold(0, |w, i| w | f.writes[i] & f.have[i]) };
            f.held[l] = before_write(f, l, |i| i == end).0 | f.keep[l] | writes & (all | seen);
            f.back[l] = if lost { all | seen } else { (all | seen) & !f.held[l] };
        }
    }
}

/// What the block at `l` reads before it writes it, up to the instruction that `end` names, and that
/// instruction
fn before_write(f: &Flow, l: usize, end: impl Fn(usize) -> bool) -> (Set, usize) {
    let (mut reads, mut written) = (0, 0);
    let mut i = l;
    loop {
        reads |= f.reads[i] & !written;
        written |= f.writes[i];
        if end(i) {
            return (reads, i);
        }
        i += 1;
    }
}

/// What a window reads before it writes it, and what it writes
unsafe fn uses(first: usize, last: usize) -> (Set, Set) {
    let (read, _) = before_write(&*(&raw const FLOW), first, |i| i == last);
    (read, (first..=last).fold(0, |w, i| w | FLOW.may[i]))
}

impl Jit {
    /// the last instruction of the block at `l` that jumps to its start
    unsafe fn repeats(&self, l: usize, ends: impl Fn(usize) -> bool) -> Option<usize> {
        let (mut i, mut found) = (l, None);
        loop {
            if decode(self.word(i)) != Op::Bl && jump_target(self.word(i), i) == Some(l as i64) {
                found = Some(i);
            }
            if ends(i) {
                return found;
            }
            i += 1;
        }
    }
}

/// Makes a module of the blocks of instructions that ran.
pub unsafe fn build(src: &mut Source) -> Made {
    let mut keep = KEEP;
    loop {
        match make(src, keep) {
            Ok(made) if made.len != 0 || src.tail == 0 => return made,
            // the page alone may have room
            Ok(_) | Err(Why::Split) => src.tail = 0,
            Err(Why::Wrong) if keep => {
                WRONG += 1;
                keep = false;
            }
            _ => return NOTHING,
        }
    }
}

/// Why there is no module: the code does not do what `flow` was told, or the loop that goes on in the next page is not one
/// block
enum Why {
    Wrong,
    Split,
}

unsafe fn make(src: &Source, keep: bool) -> Result<Made, Why> {
    let mut j = Jit::new(src);
    let places = src.end();
    // before the first look at the instructions, which tells `flow` what their code does
    j.fz = src.ask == FLUSH;
    FLOW.on = false;
    // the group of cells, found by 64 words of the page
    let mut h = 0x811c_9dc5u32;
    for i in 0..64 {
        h = (h ^ j.word(i * 16 + (i & 15))).wrapping_mul(0x0100_0193);
        h ^= h >> 15;
    }
    j.cells = CELLS + (h >> 10) % CELL_GROUPS * NCELLS * 16;
    let mut dec = [false; PLACES];
    let mut unsup = [false; PLACES];
    let mut xw = [0u32; PLACES];
    let mut next = [false; PLACES];
    let mut ok = [false; PLACES];
    for i in 0..places {
        dec[i] = src.ran(i);
    }
    // leaders: where a jump went, the targets of jumps, what comes after a jump or after
    // an instruction that is not compiled
    for i in (0..places).filter(|&i| dec[i]) {
        if i < 1024 && bit(&src.marks, i) {
            j.leader[i] = 1;
        }
        if let Some(t) = jump_target(j.word(i), i) {
            if (0..1024).contains(&t) && dec[t as usize] {
                j.leader[t as usize] = 1;
            }
        }
    }
    let mut run = 0;
    for i in 0..places {
        if !dec[i] {
            run = 0;
            continue;
        }
        let insn = j.word(i);
        let op = decode(insn);
        // What is known of the values of V registers holds up to the end of a block, here as in the code
        // that is made below: an instruction does the same in both.
        if run == 0 || full(src, run, i) || j.leader[i] != 0 {
            run = 0;
            (j.low, j.finite, j.normal) = ([16; 32], [0; 2], [0; 2]);
        }
        run += 1;
        j.start = i;
        j.cur = i;
        j.p = BODY as *mut u8;
        j.extra = 0;
        j.xread = 0;
        j.xwritten = 0;
        j.loaded = 0;
        j.vread = 0;
        j.vwritten = 0;
        j.vloaded = 0;
        j.always = 0;
        j.grown = (0, 0);
        j.looks = 0;
        j.exact = false;
        j.w = NO_WINDOW;
        j.fl = FL_MEM;
        j.vcopy = (32, 32);
        j.lanes = [crypto_code::NO_LANES; 2];
        (j.kept, j.keys, j.reversed, j.tabs) = ([0; 32], [0; 2], 0, 0);
        let end = match op {
            Op::Udf => Done::Unsupported,
            _ => j.insn(insn),
        };
        xw[i] = j.xwritten;
        FLOW.reads[i] = set_of(j.xread, j.vread);
        FLOW.writes[i] = j.always;
        FLOW.have[i] = set_of(j.loaded, j.vloaded);
        FLOW.lost[i] = set_of(j.xwritten, j.vwritten) & !FLOW.have[i];
        FLOW.looks[i] = j.looks;
        FLOW.may[i] = set_of(j.xwritten, j.vwritten) | j.always;
        FLOW.more[i] = j.grown.1;
        FLOW.sets[i] = j.fl.form();
        next[i] = end == Done::Next;
        if end == Done::Unsupported {
            unsup[i] = true;
            // for `next_use`: it ends the block
            FLOW.reads[i] = !0;
            run = 0;
            if !FORCE && !UNSUP.contains(&insn) {
                UNSUP[UNSUP_N & 63] = insn;
                UNSUP_N += 1;
            }
        }
        if (end != Done::Next || matches!(op, Op::Bl | Op::Blr)) && i + 1 < places && dec[i + 1] {
            j.leader[i + 1] = 1;
        }
    }
    // no block is longer than MAX_BLOCK: the budget is counted per block
    let (mut n, mut run) = (0usize, 0usize);
    for i in 0..places {
        if !dec[i] || unsup[i] {
            j.leader[i] = 0;
            run = 0;
            continue;
        }
        ok[i] = true;
        if run == 0 || full(src, run, i) {
            j.leader[i] = 1;
        }
        if j.leader[i] != 0 {
            j.leader[i] = 2;
            n += 1;
            run = 0;
        }
        run += 1;
    }
    if n == 0 {
        return Ok(NOTHING);
    }
    if src.tail != 0 && (src.head as usize + 1..places).any(|i| j.leader[i] != 0 || !ok[i]) {
        return Err(Why::Split);
    }
    FINAL = false;
    let mut asked = false;
    // may the flags be read after they are here, before an instruction writes them? What is
    // not in this module may read them.
    loop {
        let mut changed = false;
        for i in (0..places).rev() {
            if !ok[i] || j.live[i] {
                continue;
            }
            let after = if i + 1 < places { !ok[i + 1] || j.live[i + 1] } else { true };
            let at = |t: i64| !(0..1024).contains(&t) || !ok[t as usize] || if asked && t == src.head as i64 && i as i64 >= t { j.turn_live } else { j.live[t as usize] };
            let insn = j.word(i);
            let op = decode(insn);
            let (reads, writes) = flag_use(op);
            j.live[i] = reads
                || !writes
                    && match op {
                        Op::Bl | Op::Blr | Op::Br | Op::Ret => true,
                        Op::B => jump_target(insn, i).is_some_and(at),
                        _ => jump_target(insn, i).is_some_and(at) || after,
                    };
            changed |= j.live[i];
        }
        if !changed {
            if src.tail != 0 && !asked {
                (j.turn_live, asked) = (j.live[src.head as usize], true);
                if !j.turn_live {
                    j.live[src.head as usize] = true;
                    continue;
                }
            }
            break;
        }
    }
    for l in 0..1024 {
        if j.leader[l] == 2 {
            j.plan(l, &ok, &xw, &next);
        }
        // (flush to zero looks at each result for more than that)
        if j.leader[l] == 2 && keep && WINDOWS {
            let leader = j.leader;
            j.look_for_windows(l, |i| !next[i] || i + 1 == places || !ok[i + 1] || leader[i + 1] != 0);
        }
    }
    if keep {
        flow(&j, &ok, &next);
    }
    FLOW.on = keep;
    // blocks that get registers in locals have a label for that beside the one of the dispatch
    let two = |l: usize| keep && (FLOW.keep[l] != 0 || FLOW.flags[l] != 0);
    let labels = n + (0..1024).filter(|&l| j.leader[l] == 2 && two(l)).count();
    #[cfg(feature = "prof")]
    crate::prof::begin(src.page);
    FINAL = true;
    j.ncells = 0;
    j.inlined = 0;
    j.fp = false;
    j.lmap = [0; N_LOCALS];
    j.nloc = PARAMS as u16;
    j.p = BODY as *mut u8;
    j.extra = 0;
    // the loop around the dispatch, the blocks of the exits (a jump, a return, a call), the
    // default block, the one before it, one or two blocks per basic block, the dispatch
    for o in [0x03u8, 0x02, 0x02, 0x02, 0x02, 0x02] {
        j.b(o);
        j.b(0x40);
    }
    for _ in 0..labels {
        j.b(0x02);
        j.b(0x40);
    }
    let lo = (0..1024).find(|&i| j.leader[i] == 2).unwrap_or(0);
    let hi = (0..1024).rfind(|&i| j.leader[i] == 2).unwrap_or(0);
    j.cnt(5);
    j.get(L_IDX);
    let mut starts = [0; 32];
    (0..1024).filter(|&i| j.leader[i] == 2).for_each(|i| starts[i >> 5] |= 1 << (i & 31));
    let map = block_map(src, &starts, n);
    j.map = map;
    if map.is_some() {
        // the number of the block: a table of n entries
        SIZE[11] += n as u32;
        j.b(0x0e);
        j.u(n as u32);
        let (mut k, mut label) = (0, 0);
        for i in lo..=hi {
            if j.leader[i] == 2 {
                j.bidx[i] = k as u16;
                j.u(label);
                label += two(i) as u32;
                j.inner[i] = (labels as u32 + 1 - label) as u16;
                label += 1;
                k += 1;
            }
        }
    } else {
        // the table covers the instructions from the first block to the last
        if lo != 0 {
            j.c32(lo as u32);
            j.b(0x6b);
        }
        SIZE[11] += (hi - lo + 1) as u32;
        j.b(0x0e);
        j.u((hi - lo + 1) as u32);
        let (mut k, mut label) = (0, 0);
        for i in lo..=hi {
            if j.leader[i] == 2 {
                j.bidx[i] = k as u16;
                j.u(label);
                label += two(i) as u32;
                j.inner[i] = (labels as u32 + 1 - label) as u16;
                label += 1;
                k += 1;
            } else {
                j.u(labels as u32);
            }
        }
    }
    j.u(labels as u32);
    let mut k = 0;
    // does the block before go on here
    let mut falls = false;
    for l in 0..1024 {
        if j.leader[l] != 2 {
            continue;
        }
        let have = if keep { FLOW.keep[l] } else { 0 };
        if two(l) {
            if falls {
                j.br(1);
            }
            // from the dispatch
            j.b(0x0b);
            if FLOW.flags[l] != 0 {
                j.flags_from_memory(l, FLOW.flags[l], j.inner[l] as u32);
            }
            for n in 0..32 {
                if have >> n & 1 != 0 {
                    j.xload(n);
                }
                if have >> 32 >> n & 1 != 0 {
                    j.vload(n);
                }
            }
        }
        falls = false;
        j.b(0x0b);
        j.cnt(4);
        j.outer = j.inner[l] as u32 - 1;
        j.k = k as u32;
        j.left = if keep { FLOW.flags[l] } else { 0 };
        j.fl = if j.left != 0 { Fl::of(j.left, FLOW.saved[l]) } else { FL_MEM };
        j.loaded = have as u32;
        j.vloaded = (have >> 32) as u32;
        j.stale = if keep { FLOW.stale[l] } else { 0 };
        j.vcopy = (32, 32);
        j.lanes = [crypto_code::NO_LANES; 2];
        (j.kept, j.keys, j.reversed, j.tabs) = ([0; 32], [0; 2], 0, 0);
        (j.low, j.finite, j.normal) = ([16; 32], [0; 2], [0; 2]);
        j.start = l;
        j.led = [0; 2];
        // A block that jumps to its own start is a loop: what it reads is loaded before it.
        let end = j.repeats(l, |i| !next[i] || i + 1 == places || !ok[i + 1] || j.leader[i + 1] != 0);
        j.in_loop = end.is_some();
        (j.owing, j.owes, j.owe) = (0, 0, 0);
        if keep {
            // what the end of a loop may leave
            j.turn = end.map_or(0, |end| (l..=end).fold(j.stale, |s, i| s | FLOW.writes[i] & !FLOW.back[l]));
            let (mut old, mut owe, mut i) = (j.stale | j.turn, 0, l);
            // the last instruction of a window, and what its bails store
            let (mut last, mut kept) = (0, 0);
            loop {
                if j.windows[i] != 0 {
                    last = j.windows[i] as usize - 1;
                    let (read, written) = uses(i, last);
                    old &= !(read & written);
                    kept = old;
                    if owe & read & written != 0 && kept != 0 {
                        owe = 0;
                        j.owing += 1;
                    }
                }
                if FLOW.lost[i] & owe != 0 {
                    owe = 0;
                    j.owing += 1;
                }
                let find = if last != 0 { kept } else { old };
                if FLOW.looks[i] & O_BAIL != 0 && find & !owe != 0 {
                    owe |= find;
                    j.owing += 1;
                }
                j.owing += FLOW.more[i] as usize;
                old = old & !FLOW.writes[i] | FLOW.writes[i] & !FLOW.need[i];
                if last == i {
                    last = 0;
                }
                if jump_target(j.word(i), i) == Some(l as i64) {
                    old &= !FLOW.need[i];
                }
                if !next[i] || i + 1 == places || !ok[i + 1] || j.leader[i + 1] != 0 {
                    break;
                }
                i += 1;
            }
            j.owing = j.owing.min(MAX_OWED);
            if j.owing != 0 {
                for _ in 0..=j.owing {
                    j.b(0x02);
                    j.b(0x40);
                }
                j.outer += j.owing as u32 + 1;
            }
        }
        if src.tail != 0 && l == src.head as usize {
            j.ask_next_page();
        }
        if let Some(end) = end {
            let reads = if keep { FLOW.held[l] } else { before_write(&*(&raw const FLOW), l, |i| i == end).0 };
            for n in 0..32 {
                if reads >> n & 1 != 0 {
                    j.usex(n);
                }
                if reads >> 32 >> n & 1 != 0 {
                    j.usev(n);
                }
            }
            if keep {
                j.stale = j.turn;
            }
            j.before_loop(l, end);
            j.b(0x03);
            j.b(0x40);
            j.outer += 1;
        }
        let mut i = l;
        loop {
            if i >= places || !ok[i] || (i != l && j.leader[i] != 0) {
                j.cur = i - 1;
                j.count();
                if i < 1024 && j.leader[i] == 2 {
                    j.edge(i);
                    falls = true;
                } else {
                    j.goto(i, false);
                }
                break;
            }
            j.cur = i;
            let insn = j.word(i);
            let op = decode(insn);
            if j.live[i] && !j.w.on && !stays(op) && !matches!(op, Op::B | Op::Bcond | Op::Cbz32 | Op::Cbnz32 | Op::Cbz64 | Op::Cbnz64 | Op::Tbz | Op::Tbnz) {
                // the interpreter may go on here
                j.save_flags();
            }
            #[cfg(feature = "prof")]
            j.prof_add(Some((i as u32 & 1023) * 8), 0);
            j.helped = 0;
            j.looks = 0;
            j.exact = false;
            if j.windows[i] != 0 {
                j.open_window(j.windows[i] as usize - 1);
            }
            let old = j.stale;
            let _from = j.p as usize;
            let done = j.insn(insn);
            j.wrong |= j.looks & O_ALL != 0 && old != 0;
            if j.w.on {
                j.wrong |= j.looks & (O_ALL | O_EXIT | O_WRITE) != 0;
                (j.w.on_to, j.w.other) = ((0, 0), false);
                if j.cur >= j.w.last {
                    j.close_window();
                }
            }
            if flag_use(op).1 {
                j.left = j.fl.form();
            }
            #[cfg(feature = "prof")]
            {
                let fl = (i == l) as u8 | (j.in_loop as u8) << 2;
                crate::prof::entry(i & 1023, op as u16, j.helped, fl, j.p as usize - _from, insn);
                for f in i + 1..=j.cur {
                    crate::prof::entry(f & 1023, decode(j.word(f)) as u16, j.helped, 2 | (j.in_loop as u8) << 2, 0, j.word(f));
                }
            }
            // A block can be much longer than what is free behind the limit, an instruction and the end of a
            // block are not
            if j.p as u32 > BODY_LIMIT {
                FINAL = false;
                FLOW.on = false;
                return Ok(NOTHING);
            }
            match done {
                Done::Next => i = j.cur + 1,
                _ => break,
            }
        }
        if j.in_loop {
            j.b(0x0b);
            j.outer -= 1;
        }
        j.pay(falls);
        k += 1;
        if j.wrong && keep {
            FINAL = false;
            FLOW.on = false;
            return Err(Why::Wrong);
        }
        if j.p as u32 > BODY_LIMIT {
            FINAL = false;
            FLOW.on = false;
            return Ok(NOTHING);
        }
    }
    // no block starts where the dispatch should go
    j.b(0x0b);
    j.get(NPC);
    j.b(0xa7);
    j.c32(2);
    j.b(0x76);
    j.c32(1023);
    j.b(0x71);
    j.set(L_IDX);
    // the default: the interpreter runs the instruction at idx
    j.b(0x0b);
    j.extra = 0;
    let p0 = j.p;
    #[cfg(feature = "prof")]
    j.prof_add(None, 8192);
    if j.windows.iter().any(|&w| w != 0) {
        let repeat = &raw const REPEAT as u32;
        j.own(repeat);
        j.get(L_IDX);
        j.c32(IDX_BITS as u32 + 10);
        j.b(0x76);
        j.mem(0x36, 2, off(repeat));
        j.get(L_IDX);
        j.c32((1 << (IDX_BITS + 10)) - 1);
        j.b(0x71);
        j.set(L_IDX);
    }
    j.get(L_LEFT);
    j.get(L_IDX);
    j.c32(IDX_BITS as u32);
    j.b(0x76);
    j.c32(BAILED);
    j.b(0x6a);
    j.b(0x6b);
    j.set(L_LEFT);
    j.get(PBASE);
    j.get(L_IDX);
    j.c32((1 << IDX_BITS) - 1);
    j.b(0x71);
    j.c32(2);
    j.b(0x74);
    j.b(0xad);
    j.b(0x7c);
    j.set(NPC);
    j.to_cpu();
    j.exits();
    sized(5, p0, j.p);
    // the end of the loop and of the function
    j.b(0x0b);
    j.b(0x00);
    j.b(0x0b);
    let (start, len) = j.assemble(true);
    FINAL = false;
    SIZE[8] += len;
    SIZE[9] += (0..1024).filter(|&i| ok[i]).count() as u32;
    SIZE[10] += n as u32;
    Ok(Made { start, len, fp: if j.fp { PAGE_FP | if j.fz { PAGE_FZ } else { 0 } } else { 0 }, map: map.map_or(0, |m| m as u32 + 1), inlined: j.inlined, starts })
}

/// Runs the module of a page from an instruction on that is one of its entries. Modules go on in
/// the modules of other pages by themselves. Returns what is left of the budget; BAIL is set when
/// the instruction at the pc is one for the interpreter.
#[inline(always)]
pub unsafe fn enter(r: *mut crate::Regs, slot: usize, pc: u64, before: i32) -> i32 {
    let mut left = module(slot)(r, pc, before, 0, number(slot, pc));
    if left < -(BAILED as i32 / 2) {
        left += BAILED as i32;
        BAIL = 1;
    }
    STAT[0] += 1;
    STAT[2] += (before - left) as u64;
    #[cfg(feature = "prof")]
    count_exit(r, left);
    left
}

/// Why the modules came back
#[cfg(feature = "prof")]
unsafe fn count_exit(r: *mut crate::Regs, left: i32) {
    let pc = (*r).pc;
    let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
    let why = if BAIL != 0 || left <= 0 {
        (BAIL == 0) as usize
    } else if (*e).x != pc >> 12 || pc & 3 != 0 {
        2
    } else {
        let host = (pc as u32 & !0xfff).wrapping_add((*e).addend);
        let s = pages::get(host);
        let op = (*pages::ops(s).add((pc as usize & 0xffc) >> 2)).kind;
        if (*pages::meta(s)).flags & pages::PAGE_JIT == 0 {
            3
        } else if op == hot::k::Jit {
            if find(r, pc).is_some() { 7 } else { 6 }
        } else if op == hot::k::Fresh {
            5
        } else {
            4
        }
    };
    crate::prof::P.why[why] += 1;
}

/// (feature prof) calls between modules by the function that they call: how many
/// instructions can run in it (16, 32, 64, 128, more), and whether it calls: index
/// 2 * size + calls; 10: its page is not in the TLB of code
#[cfg(feature = "prof")]
pub static mut CALLEE: [u64; 12] = [0; 12];
#[cfg(feature = "prof")]
static mut CALLEE_T: [(u64, u8); 8192] = [(0, 0); 8192];
#[cfg(feature = "prof")]
extern "C" fn callee_helper(r: *mut crate::Regs, _a: u32, _b: i32) -> i32 {
    unsafe {
        let pc = (*r).pc;
        let t = &mut *(&raw mut CALLEE_T[(pc >> 2) as usize & 8191]);
        if t.0 != pc {
            *t = (pc, callee_class(pc));
        }
        CALLEE[t.1 as usize] += 1;
    }
    0
}
#[cfg(feature = "prof")]
unsafe fn callee_class(pc: u64) -> u8 {
    let e = (*mmu::XTLB).add((pc >> 12) as usize & mmu::XTLB_MASK);
    if (*e).x != pc >> 12 {
        return 10;
    }
    let words = ((pc as u32 & !0xfff).wrapping_add((*e).addend)) as *const u32;
    let i0 = (pc as usize & 0xfff) / 4;
    let mut seen = [false; 1024];
    let mut todo = [0u16; 256];
    let (mut nt, mut n, mut calls) = (1usize, 0u32, false);
    todo[0] = i0 as u16;
    while nt > 0 {
        nt -= 1;
        let mut i = todo[nt] as usize;
        loop {
            if i >= 1024 || n > 128 {
                return 8 + calls as u8;
            }
            if seen[i] {
                break;
            }
            seen[i] = true;
            n += 1;
            let insn = *words.add(i);
            let op = decode(insn);
            match op {
                Op::Ret | Op::Br => break,
                Op::Bl | Op::Blr => calls = true,
                Op::B => {
                    let t = jump_target(insn, i).unwrap();
                    if t < i0 as i64 || t >= i0 as i64 + 256 {
                        break;
                    }
                    i = t as usize;
                    continue;
                }
                _ => {
                    if let Some(t) = jump_target(insn, i) {
                        if t >= i0 as i64 && t < i0 as i64 + 256 && nt < 256 {
                            todo[nt] = t as u16;
                            nt += 1;
                        }
                    }
                }
            }
            i += 1;
        }
    }
    let b = if n <= 16 { 0 } else if n <= 32 { 1 } else if n <= 64 { 2 } else { 3 };
    b * 2 + calls as u8
}
