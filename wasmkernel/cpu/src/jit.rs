// SPDX-License-Identifier: MIT
//! The JIT: one wasm module per physical page of code, made of the basic blocks that the
//! interpreter saw run. The guest registers that the page uses are wasm locals, a memory
//! access checks the TLB inline with one compare, and whatever is not the fast path leaves
//! the module ("bail"): the interpreter runs that instruction. A module has no call in it.
//!
//!   f(regs, index of the first instruction, budget) -> budget left
//!
//! The module reads the pc (for the address of its page) and NZCV from the registers and
//! writes them back at its one exit.

use crate::interp::{decode, Op};
use crate::layout::*;
use crate::mmu;
use crate::pages::{self, PAGE_FP};

/// Jumps into a page until it is compiled. A module costs ~1.5 ms of the main thread (check,
/// Liftoff) and ~40 ms of TurboFan on other threads, so it pays after a few 100k instructions.
pub const DEFAULT_THRESHOLD: u32 = 30000;
pub static mut THRESHOLD: u32 = DEFAULT_THRESHOLD;
pub static mut ENABLED: bool = true;
/// compile a page at its first entry, all of it (for tests)
pub static mut FORCE: bool = false;
/// 1: f64x2.relaxed_madd exists and is fused
pub static mut FUSED: u32 = 0;
/// set by a module that left at an instruction that the interpreter must run
pub static mut BAIL: u32 = 0;
/// A module that bails takes this off the budget that it returns: no module goes on
/// then, and none has to look at BAIL.
const BAILED: u32 = 0x4000_0000;
/// calls of modules, bails, instructions that ran in modules
pub static mut STAT: [u64; 3] = [0; 3];
pub static mut MODULES: u32 = 0;
/// a module calls the module of the next page itself (a tail call)
pub static mut CHAIN: bool = false;
/// the last instructions that were not compiled (to see what is missing)
pub static mut UNSUP: [u32; 64] = [0; 64];
static mut UNSUP_N: usize = 0;
pub static mut MODULE_BYTES: u32 = 0;
pub static mut DBG: [u32; 8] = [0; 8];
/// Exits through one cell until the pages around it become a region (0: no regions), the
/// pages of a region at most, and the count of a cell that makes its target a candidate.
const fn env_or(v: Option<&str>, d: u32) -> u32 {
    match v {
        None => d,
        Some(s) => {
            let (b, mut i, mut n) = (s.as_bytes(), 0, 0);
            while i < b.len() {
                n = n * 10 + (b[i] - b'0') as u32;
                i += 1;
            }
            n
        }
    }
}
pub const DEFAULT_RLIMIT: u32 = env_or(option_env!("RLIMIT"), 0);
pub static mut RLIMIT: u32 = DEFAULT_RLIMIT;
pub static mut RMAX: u32 = env_or(option_env!("RMAX"), 16);
/// experiments: 1 direct jumps inside a region, 2 jumps through registers, 4 registers of loops in locals
/// samples of an exit between two pages that put them into one region
pub static mut RMIN: u32 = env_or(option_env!("RMIN"), 2);
pub static mut RMODE: u32 = env_or(option_env!("RMODE"), 7);
/// set by a module whose exit got hot: the address of its page
pub static mut WANT: u64 = 0;

/// triggers, regions made, their pages, their bytes, not made, nothing new
pub static mut RSTAT: [u32; 8] = [0; 8];
static mut NEXT_RID: u32 = 1;
pub const MAX_PAGES: usize = 32;
/// how often a page is compiled into a region at most
const RTRIES: u16 = 4;

/// The region of a page slot: its id (0: none), the number of the page in it * 1024, and
/// how often the page was compiled into a region.
#[repr(C)]
pub struct Reg {
    pub rid: u32,
    pub gk: u16,
    pub tries: u16,
}
#[inline(always)]
pub unsafe fn reg(slot: usize) -> *mut Reg {
    (REG_TAB as usize + slot * 8) as *mut Reg
}

/// What the analysis found in a page.
#[repr(C)]
struct Ana {
    /// 2: a block starts at the instruction
    leader: [u8; 1024],
    /// the number of that block in the module
    bidx: [u16; 1024],
    dec: [bool; 1024],
    unsup: [bool; 1024],
    /// the block goes on after the instruction
    next: [bool; 1024],
    ok: [bool; 1024],
    /// the registers that the instruction writes
    xw: [u32; 1024],
}
#[inline(always)]
unsafe fn ana(k: usize) -> *mut Ana {
    (REG_ANA as usize + k * core::mem::size_of::<Ana>()) as *mut Ana
}
const _: () = assert!(core::mem::size_of::<Ana>() * MAX_PAGES <= (REG_EDGES - REG_ANA) as usize);

/// a page of the module that is made
#[derive(Clone, Copy)]
struct RPage {
    slot: u16,
    /// host address of the page
    host: u32,
    cells: u32,
    /// where the page is in the address space that runs (regions only)
    vbase: u64,
}

/// first slot of the modules in the table of the CPU
pub const SLOT_BASE: u32 = 4096;
const PROBE_SLOT: u32 = SLOT_BASE + pages::SLOTS as u32;
const MAX_BLOCK: usize = 48;
const BODY: u32 = JIT_BUF + 0x2000;
const BODY_LIMIT: u32 = if cfg!(feature = "dbg") { 0x00f0_0000 } else { JIT_BUF_END } - 0x1_0000;

// locals
const L_R: u32 = 0;
const L_IDX: u32 = 1;
const L_LEFT: u32 = 2;
const L_X: u32 = 3;
const T0: u32 = 35;
const T1: u32 = 36;
const T2: u32 = 37;
const T3: u32 = 38;
const FA: u32 = 39;
const FB: u32 = 40;
const NPC: u32 = 41;
const PBASE: u32 = 42;
const MA: u32 = 43;
const MB: u32 = 44;
const MR: u32 = 45;
const NZ: u32 = 46;
const TLB: u32 = 47;
const E: u32 = 48;
const H: u32 = 49;
const I0: u32 = 50;
const I1: u32 = 51;
const I2: u32 = 52;
const GA: u32 = 53;
const GB: u32 = 54;
/// first instruction of the block that runs
const BS: u32 = 55;
/// what NZCV is: 0 the value in NZ, else K_* * 2 - 1 (32 bits, operands in GA and GB) or
/// K_* * 2 (64 bits, FA and FB)
const FK: u32 = 56;
/// host address of the lowest byte of a group of reads, of writes
const HG: u32 = 57;
/// how the module leaves: 0 a jump, RK_RET a return, RK_CALL a call that returns to RI
const RK: u32 = 59;
/// the slot + 1 where this exit went the last time, and the cell that holds it (at an
/// exit: its number among the cells of the page)
const PRED: u32 = 60;
const CELL: u32 = 61;
/// modules below this one that wait for a return of the program, and from bit 6 the calls
/// of the program above them that were jumps
const DEPTH: u32 = 62;
const RI: u32 = 63;
const F0: u32 = 64;
const F1: u32 = 65;
const S0: u32 = 67;
const S1: u32 = 68;
const L_V: u32 = 70;
const VT0: u32 = 102;
/// regions: the number of the current page * 1024 (an i32)
const GK: u32 = 104;
/// the fourth parameter: the address that the module below waits for (the return address
/// of the call of the program that called this module), 0 if none waits
const RETP: u32 = 105;
const N_LOCALS: usize = (RETP + 1) as usize;
const RK_RET: u32 = 1;
const RK_CALL: u32 = 2;
/// A call of the program is a call of the module of its target up to this depth, so that
/// the return is a return: the engine and the CPU predict it, and the caller has its
/// instance and its memory at hand again. Deeper calls are jumps, and they are counted, so
/// that their returns are jumps too.
const MAX_DEPTH: u32 = 32;

/// NZCV of a - b, of a + b, of a (the result of a logical operation)
/// Accesses of a block through the same base register are checked once, as one access of
/// all their bytes, if those are not more than this (the stack pointer, another register).
/// A group that crosses a page leaves the module where its parts would not: the more
/// bytes, the more often.
const GROUP_SP: i32 = 256;
const GROUP: i32 = 48;

/// A jump back over at most this many instructions is a loop whose registers stay in
/// locals for the whole call of the module.
const LOOP_SPAN: i64 = 5;

const K_SUB: u8 = 1;
const K_ADD: u8 = 2;
const K_LOGIC: u8 = 3;

struct Jit {
    p: *mut u8,
    /// host address of the page
    page: u32,
    /// open blocks inside the code of a basic block
    extra: u32,
    /// labels between the code of this block and the label of the default block
    outer: u32,
    /// registers that the module reads or writes
    xmask: u32,
    xwritten: u32,
    /// registers that live in locals for the whole module, and the others that are in
    /// their local in the block that is compiled now
    global: u32,
    loaded: u32,
    vmask: u32,
    vwritten: u32,
    /// first instruction of the block and the instruction that is compiled now
    start: usize,
    cur: usize,
    /// what set the flags in this block: (kind, 64 bits)
    fl: Option<(u8, bool)>,
    fp: bool,
    leader: [u8; 1024],
    /// the number of the block that starts at an instruction, and of the one compiled now
    bidx: [u16; 1024],
    k: u32,
    /// groups of accesses: the instruction with the check of the group + 1 (0: none), the
    /// offset of the access from the lowest byte of the group, the bytes of the group
    gl: [u16; 1024],
    gd: [i16; 1024],
    gh: [u16; 1024],
    /// the last group whose check was compiled in this block, for reads and for writes
    led: [u16; 2],
    /// the jump that is compiled now is a call
    call: bool,
    /// the 256 cells of the page
    cells: u32,
    /// the local of the module for each local of the JIT (0: not used yet), the types of
    /// the locals of the module and their number with the parameters
    lmap: [u8; N_LOCALS],
    ltype: [u8; N_LOCALS],
    nloc: u8,
    /// parameters of the function
    np: u8,
    /// the module is a region: its id, its pages and the one that is compiled now
    rid: u32,
    nk: usize,
    kcur: usize,
    pg: [RPage; MAX_PAGES],
}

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

impl Jit {
    fn new() -> Jit {
        const NONE: RPage = RPage { slot: 0, host: 0, cells: CELLS, vbase: 0 };
        Jit { p: BODY as *mut u8, page: 0, extra: 0, outer: 0, xmask: 0, xwritten: 0, global: !0, loaded: 0, vmask: 0, vwritten: 0, start: 0, cur: 0, fl: None, fp: false, leader: [0; 1024], bidx: [0; 1024], k: 0, gl: [0; 1024], gd: [0; 1024], gh: [0; 1024], led: [0; 2], call: false, cells: CELLS, lmap: [0; N_LOCALS], ltype: [0; N_LOCALS], nloc: 4, np: 4, rid: 0, nk: 1, kcur: 0, pg: [NONE; MAX_PAGES] }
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
        if l == RETP {
            return 3;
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
            } else if l < GK {
                0x7b
            } else {
                0x7f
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
    unsafe fn br_top(&mut self) {
        let d = self.extra + self.outer + 1;
        self.br(d);
    }
    unsafe fn br_exit(&mut self) {
        let d = self.extra + self.outer + 2;
        self.br(d);
    }

    // --- registers ---
    /// Before a read or a write of register n. A register that a loop of the page uses
    /// lives in its local from the entry of the module to its exit. The others are read
    /// from the registers in memory at their first use in a block and written through, so
    /// a visit of the module that only passes through a few blocks does not load and
    /// store every register that the page uses.
    unsafe fn usex(&mut self, n: u32, write: bool) {
        let bit = 1 << n;
        if self.global & bit != 0 {
            self.xmask |= bit;
            if write {
                self.xwritten |= bit;
            }
        } else if !write && self.loaded & bit == 0 {
            self.get(L_R);
            self.mem(0x29, 3, 8 * n);
            self.set(L_X + n);
            // inside an if, the load is not there for the code after it
            if self.extra == 0 {
                self.loaded |= bit;
            }
        }
    }
    /// after the local of register n was set
    unsafe fn wrote(&mut self, n: u32) {
        let bit = 1 << n;
        if self.global & bit == 0 {
            self.get(L_R);
            self.get(L_X + n);
            self.mem(0x37, 3, 8 * n);
            if self.extra == 0 {
                self.loaded |= bit;
            }
        }
    }
    /// register n or zero, of the width
    unsafe fn rz(&mut self, n: u32, sf: bool) {
        if n == 31 {
            self.c(0, sf);
        } else {
            self.usex(n, false);
            self.get(L_X + n);
            if !sf {
                self.b(0xa7);
            }
        }
    }
    /// register n or the stack pointer, 64 bits
    unsafe fn rsp(&mut self, n: u32) {
        self.usex(n, false);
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
            self.usex(n, true);
            self.set(L_X + n);
            self.wrote(n);
        }
    }
    unsafe fn wsp(&mut self, n: u32, sf: bool) {
        if !sf {
            self.b(0xad);
        }
        self.usex(n, true);
        self.set(L_X + n);
        self.wrote(n);
    }
    unsafe fn vget(&mut self, n: u32) {
        self.vmask |= 1 << n;
        self.get(L_V + n);
    }
    unsafe fn vset(&mut self, n: u32) {
        self.vmask |= 1 << n;
        self.vwritten |= 1 << n;
        self.set(L_V + n);
    }

    /// Calls the code of the interpreter for one instruction that reads the registers
    /// `xs` and `vs` and writes `rd` (and V[rd] if `v`). The registers that live in locals
    /// are stored before and read after it; the instruction is left to the interpreter
    /// if the helper refuses it.
    unsafe fn helper(&mut self, insn: u32, kind: u32, xs: &[u32], vs: &[u32], rd: u32, v: bool) {
        for (i, &n) in xs.iter().chain(core::iter::once(&rd)).enumerate() {
            if n != 31 && self.global & (1 << n) != 0 && !xs[..i.min(xs.len())].contains(&n) {
                self.usex(n, false);
                self.get(L_R);
                self.get(L_X + n);
                self.mem(0x37, 3, 8 * n);
            }
        }
        for (i, &n) in vs.iter().enumerate() {
            if !vs[..i].contains(&n) {
                self.get(L_R);
                self.vget(n);
                self.simd(11);
                self.u(3);
                self.u(288 + 16 * n);
            }
        }
        self.get(L_R);
        self.c32(insn);
        self.c32(kind);
        self.c32(crypto_helper as *const () as usize as u32);
        self.b(0x11);
        self.u(1);
        self.u(0);
        self.bail_if();
        if v {
            self.get(L_R);
            self.simd(0);
            self.u(3);
            self.u(288 + 16 * rd);
            self.vset(rd);
        }
        if rd != 31 {
            self.usex(rd, true);
            self.get(L_R);
            self.mem(0x29, 3, 8 * rd);
            self.set(L_X + rd);
            if self.global & (1 << rd) == 0 && self.extra == 0 {
                self.loaded |= 1 << rd;
            }
        }
    }

    // --- leaving ---
    /// The interpreter must run this instruction if the i32 on the stack is not zero. The
    /// default block counts the instructions of the block before it.
    unsafe fn bail_if(&mut self) {
        self.c32(self.cur as u32);
        self.set(L_IDX);
        self.b(0x0d);
        let d = self.extra + self.outer;
        self.u(d);
    }
    /// counts the instructions of the block up to and with the current one
    unsafe fn count(&mut self) {
        self.get(L_LEFT);
        self.c32((self.cur + 1 - self.start) as u32);
        self.b(0x6b);
        self.set(L_LEFT);
    }
    /// goes on at the instruction `t` of the page (may be 1024: the next page)
    unsafe fn goto(&mut self, t: usize, check: bool) {
        if t < 1024 && self.leader[t] == 2 {
            if check {
                // out of budget or something pending: leave
                self.get(L_LEFT);
                self.c32(0);
                self.b(0x4c);
                self.c32(&raw const crate::INFO.pending as u32);
                self.mem(0x28, 2, 0);
                self.b(0x72);
                self.if_();
                self.get(PBASE);
                self.c64(t as u64 * 4);
                self.b(0x7c);
                self.set(NPC);
                self.br_exit();
                self.end();
            }
            if self.bidx[t] as u32 > self.k {
                // a later block: its label is one of the open blocks
                let d = self.extra + self.bidx[t] as u32 - self.k - 1;
                self.br(d);
            } else {
                self.c32(t as u32);
                self.set(L_IDX);
                self.br_top();
            }
        } else {
            self.get(PBASE);
            self.c64(t as u64 * 4);
            self.b(0x7c);
            self.set(NPC);
            if self.rid != 0 {
                self.region_jump(t as i64);
            }
            if self.call {
                self.call_exit();
            }
            self.predict();
            self.br_exit();
        }
    }
    /// A jump to the instruction `t` of this page (below 0 or above 1023: of a page before
    /// or after it) of a region, the pc is in NPC. If the target is a block of the region,
    /// and at run time the page there is still the page that was compiled, it is a `br`:
    /// nothing is stored, the registers and the flags stay where they are. Else the code
    /// that follows leaves the module.
    unsafe fn region_jump(&mut self, t: i64) {
        let (d, ti) = (t.div_euclid(1024), t.rem_euclid(1024) as usize);
        let vb = self.pg[self.kcur].vbase;
        if d == 0 || vb == 0 || RMODE & 1 == 0 || (self.call && RMODE & 2 == 0) {
            return;
        }
        let vt = vb.wrapping_add((d * 4096) as u64);
        let Some(kt) = (0..self.nk).find(|&k| self.pg[k].vbase == vt) else { return };
        if (*ana(kt)).leader[ti] != 2 {
            return;
        }
        let tb = (*ana(kt)).bidx[ti] as u32;
        let slot = self.pg[kt].slot as u32;
        // the page is in the TLB of code with its slot, and the slot is still of this region
        self.c32(&raw const mmu::XTLB as u32);
        self.mem(0x28, 2, 0);
        self.get(NPC);
        self.c64(12);
        self.b(0x88);
        self.b(0xa7);
        self.c32(mmu::XTLB_MASK as u32);
        self.b(0x71);
        self.c32(5);
        self.b(0x74);
        self.b(0x6a);
        self.tee(E);
        self.mem(0x29, 3, 16);
        self.get(NPC);
        self.c64(12);
        self.b(0x88);
        self.b(0x51);
        self.get(E);
        self.mem(0x28, 2, 28);
        self.c32(slot + 1);
        self.b(0x46);
        self.b(0x71);
        self.c32(REG_TAB + slot * 8);
        self.mem(0x28, 2, 0);
        self.c32(self.rid);
        self.b(0x46);
        self.b(0x71);
        if tb <= self.k {
            // a jump back: out of budget or something pending leaves
            self.get(L_LEFT);
            self.c32(0);
            self.b(0x4a);
            self.b(0x71);
            self.c32(&raw const crate::INFO.pending as u32);
            self.mem(0x28, 2, 0);
            self.b(0x45);
            self.b(0x71);
        }
        self.if_();
        self.dbg(7);
        self.get(NPC);
        self.c64(!0xfff);
        self.b(0x83);
        self.set(PBASE);
        self.c32((kt as u32) << 10);
        self.set(GK);
        if tb > self.k {
            let d = self.extra + tb - self.k - 1;
            self.br(d);
        } else {
            self.c32(ti as u32);
            self.set(L_IDX);
            self.br_top();
        }
        self.end();
    }
    /// The same for a jump through a register (BR, BLR, RET; the pc is in NPC): the
    /// page of the target is looked up among the pages of the region. A call inside a
    /// region is a jump, so its return is one too.
    unsafe fn region_dyn(&mut self, ret: bool) {
        self.get(L_LEFT);
        self.c32(0);
        self.b(0x4a);
        self.c32(&raw const crate::INFO.pending as u32);
        self.mem(0x28, 2, 0);
        self.b(0x45);
        self.b(0x71);
        if ret {
            // not a return that the module below waits for: that one leaves
            self.get(NPC);
            self.get(RETP);
            self.b(0x52);
            self.b(0x71);
        }
        self.if_();
        // in this page
        self.get(NPC);
        self.get(PBASE);
        self.b(0x85);
        self.c64(!0xffc);
        self.b(0x83);
        self.b(0x50);
        self.if_();
        self.get(NPC);
        self.b(0xa7);
        self.c32(2);
        self.b(0x76);
        self.c32(1023);
        self.b(0x71);
        self.tee(L_IDX);
        self.set(BS);
        self.br_top();
        self.end();
        // another page: in the TLB of code, with a slot of this region, and a block
        // starts at the instruction
        self.c32(&raw const mmu::XTLB as u32);
        self.mem(0x28, 2, 0);
        self.get(NPC);
        self.c64(12);
        self.b(0x88);
        self.b(0xa7);
        self.c32(mmu::XTLB_MASK as u32);
        self.b(0x71);
        self.c32(5);
        self.b(0x74);
        self.b(0x6a);
        self.tee(E);
        self.mem(0x29, 3, 16);
        self.get(NPC);
        self.c64(12);
        self.b(0x88);
        self.b(0x51);
        self.get(NPC);
        self.b(0xa7);
        self.c32(3);
        self.b(0x71);
        self.b(0x45);
        self.b(0x71);
        self.if_();
        self.get(E);
        self.mem(0x28, 2, 28);
        self.tee(H);
        self.if_();
        self.get(H);
        self.c32(3);
        self.b(0x74);
        self.tee(E);
        self.mem(0x28, 2, REG_TAB - 8);
        self.c32(self.rid);
        self.b(0x46);
        self.get(NPC);
        self.b(0xa7);
        self.c32(0xffc);
        self.b(0x71);
        self.c32(1);
        self.b(0x76);
        self.get(H);
        self.c32(11);
        self.b(0x74);
        self.b(0x6a);
        self.mem(0x2f, 1, PAGE_OPS - 2048);
        self.c32(Op::Jit as u32);
        self.b(0x46);
        self.b(0x71);
        self.if_();
        self.dbg(7);
        self.get(E);
        self.mem(0x2f, 1, REG_TAB - 8 + 4);
        self.set(GK);
        self.get(NPC);
        self.c64(!0xfff);
        self.b(0x83);
        self.set(PBASE);
        self.get(NPC);
        self.b(0xa7);
        self.c32(2);
        self.b(0x76);
        self.c32(1023);
        self.b(0x71);
        self.tee(L_IDX);
        self.set(BS);
        self.br_top();
        self.end();
        self.end();
        self.end();
        self.end();
    }
    /// Before an exit to another page: the cell that says where it went the last time.
    /// Every module is an instance of its own, and the instance and the memory of the
    /// next module come out of the entry of the table. An index that comes out of the code
    /// TLB makes that one chain of loads from jump to jump (~10 ns). So the index is
    /// what the cell says, and the exit only compares it with the code TLB. The cell is
    /// found by bytes of the page and by the instruction, and its address is a constant
    /// of the module (an address that is computed from the pc is a part of that chain
    /// again). So the bytes of a module do not depend on where its page is: the engine
    /// keeps the compiled code of a module for the next module of the same bytes (the
    /// next pod of the same image).
    unsafe fn predict(&mut self) {
        if cfg!(feature = "dbg") {
            // the trace of exits: from (page, instruction), to (the pc), the kind of jump
            let kind = match decode(self.word(self.cur)) {
                Op::Ret => 1,
                Op::Bl => 2,
                Op::Br => 3,
                Op::Blr => 4,
                _ => 0,
            };
            self.c32((self.page >> 12) << 10 | self.cur as u32);
            self.get(NPC);
            self.c64(2);
            self.b(0x88);
            self.b(0xa7);
            self.c32(kind);
            self.c32(edge as *const () as usize as u32);
            self.b(0x11);
            self.u(1);
            self.u(0);
            self.b(0x1a);
        }
        self.c32(self.cells + ((self.cur as u32).wrapping_mul(0x9e37_79b1) >> 24) * 4);
        self.set(CELL);
    }
    /// this exit is a call of the program: the module of the target returns here
    unsafe fn call_exit(&mut self) {
        if self.cur + 1 < 1024 {
            self.c32(RK_CALL);
            self.set(RK);
            self.c32(self.cur as u32 + 1);
            self.set(RI);
        }
    }
    /// The pc is the i64 on the stack: goes on there, inside the module if it can.
    unsafe fn goto_dyn(&mut self, op: Op) {
        if self.rid != 0 && RMODE & 2 != 0 {
            self.set(NPC);
            self.region_dyn(op == Op::Ret);
            match op {
                Op::Ret => {
                    self.c32(RK_RET);
                    self.set(RK);
                }
                Op::Blr => self.call_exit(),
                _ => {}
            }
            self.predict();
            self.br_exit();
            return;
        }
        self.tee(NPC);
        self.get(PBASE);
        self.b(0x85);
        self.c64(!0xffc);
        self.b(0x83);
        self.b(0x50);
        self.get(L_LEFT);
        self.c32(0);
        self.b(0x4a);
        self.b(0x71);
        self.c32(&raw const crate::INFO.pending as u32);
        self.mem(0x28, 2, 0);
        self.b(0x45);
        self.b(0x71);
        if CHAIN {
            // a call and its return are a call and a return of modules, also in one page
            match op {
                Op::Ret => {
                    self.get(NPC);
                    self.get(RETP);
                    self.b(0x52);
                    self.b(0x71);
                }
                Op::Blr => {
                    self.b(0x1a);
                    self.c32(0);
                }
                _ => {}
            }
        }
        self.if_();
        self.get(NPC);
        self.b(0xa7);
        self.c32(2);
        self.b(0x76);
        self.c32(1023);
        self.b(0x71);
        self.tee(L_IDX);
        self.set(BS);
        self.br_top();
        self.end();
        match op {
            Op::Ret => {
                self.c32(RK_RET);
                self.set(RK);
            }
            Op::Blr => self.call_exit(),
            _ => {}
        }
        self.predict();
        self.br_exit();
    }
    /// the address of the current instruction plus an offset
    unsafe fn pcrel(&mut self, off: i64) {
        self.get(PBASE);
        self.c64((self.cur as i64 * 4 + off) as u64);
        self.b(0x7c);
    }
    /// a direct jump to pc + off
    unsafe fn jump(&mut self, off: i64) {
        let t = self.cur as i64 + off / 4;
        if (0..1024).contains(&t) && (!(self.call && CHAIN) || (self.rid != 0 && RMODE & 2 != 0 && self.leader[t as usize] == 2)) {
            // (a call inside a page of a region is a jump, as all calls inside a region)
            self.goto(t as usize, t as usize <= self.cur);
        } else {
            self.pcrel(off);
            self.set(NPC);
            if self.rid != 0 {
                self.region_jump(t);
            }
            if self.call {
                self.call_exit();
            }
            self.predict();
            self.br_exit();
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
        self.get(TLB);
        self.get(a);
        self.c64(12);
        self.b(0x88);
        self.b(0xa7);
        self.c32(mmu::TLB_HASH);
        self.b(0x6c);
        self.c32(32 - mmu::TLB_BITS - 5);
        self.b(0x76);
        self.c32((mmu::TLB_MASK as u32) << 5);
        self.b(0x71);
        self.b(0x6a);
        self.tee(E);
        self.mem(0x29, 3, if write { 8 } else { 0 });
        self.get(a);
        if size > 1 {
            self.c64(size as u64 - 1);
            self.b(0x7c);
        }
        self.c64(12);
        self.b(0x88);
        self.b(0x52);
        self.bail_if();
        self.get(a);
        self.b(0xa7);
        self.get(E);
        self.mem(0x28, 2, 24);
        self.b(0x6a);
        self.set(H);
    }

    // --- flags ---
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
        self.c32(kind as u32 * 2 - !sf as u32);
        self.set(FK);
        self.fl = Some((kind, sf));
    }
    /// NZCV is from now on the value of NZ, which the caller sets
    unsafe fn eager(&mut self) {
        self.c32(0);
        self.set(FK);
        self.fl = None;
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
        if let Some((kind, sf)) = self.fl {
            // known here: only that one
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
            match kind {
                K_LOGIC => {
                    self.get(MA);
                    self.set(MR);
                    self.c32(0);
                }
                _ => {
                    self.get(MA);
                    self.get(MB);
                    self.b(if kind == K_SUB { 0x7d } else { 0x7c });
                    self.set(MR);
                    self.cv_of_mr(kind == K_SUB);
                }
            }
            self.nz_of_mr();
            self.c32(0);
            self.set(FK);
            return;
        }
        self.get(FK);
        self.if_();
        self.get(FK);
        self.c32(1);
        self.b(0x71);
        self.if_();
        for (m, l) in [(MA, GA), (MB, GB)] {
            self.get(l);
            self.b(0xad);
            self.c64(32);
            self.b(0x86);
            self.set(m);
        }
        self.b(0x05);
        self.get(FA);
        self.set(MA);
        self.get(FB);
        self.set(MB);
        self.end();
        self.get(FK);
        self.c32(K_SUB as u32 * 2);
        self.b(0x4d);
        self.b(0x04);
        self.b(0x7f);
        self.extra += 1;
        self.get(MA);
        self.get(MB);
        self.b(0x7d);
        self.set(MR);
        self.cv_of_mr(true);
        self.b(0x05);
        self.get(FK);
        self.c32(K_ADD as u32 * 2);
        self.b(0x4d);
        self.b(0x04);
        self.b(0x7f);
        self.extra += 1;
        self.get(MA);
        self.get(MB);
        self.b(0x7c);
        self.set(MR);
        self.cv_of_mr(false);
        self.b(0x05);
        self.get(MA);
        self.set(MR);
        self.c32(0);
        self.end();
        self.end();
        self.nz_of_mr();
        self.c32(0);
        self.set(FK);
        self.end();
    }
    /// pushes 1 if the condition holds, else 0
    unsafe fn cond(&mut self, cond: u32) {
        if cond >= 14 {
            self.c32(1);
            return;
        }
        if let Some((kind, sf)) = self.fl {
            let (a, b) = if sf { (FA, FB) } else { (GA, GB) };
            if kind == K_SUB && cond != 6 && cond != 7 {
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
                return;
            }
            if kind == K_ADD && matches!(cond, 0 | 1 | 4 | 5) {
                self.get(a);
                self.get(b);
                self.ar(0x6a, sf);
                self.c(0, sf);
                self.cmp([0x46, 0x47, 0, 0, 0x48, 0x4e][cond as usize], sf);
                return;
            }
            if kind == K_LOGIC {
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
                        return;
                    }
                };
                self.get(a);
                self.c(0, sf);
                self.cmp(op, sf);
                return;
            }
        }
        self.need_nz();
        self.get(NZ);
        match cond >> 1 {
            0 => {
                self.c32(0x4000_0000);
                self.b(0x71);
                self.c32(0);
                self.b(0x47);
            }
            1 => {
                self.c32(0x2000_0000);
                self.b(0x71);
                self.c32(0);
                self.b(0x47);
            }
            2 => {
                self.c32(0);
                self.b(0x48);
            }
            3 => {
                self.c32(0x1000_0000);
                self.b(0x71);
                self.c32(0);
                self.b(0x47);
            }
            4 => {
                self.c32(0x6000_0000);
                self.b(0x71);
                self.c32(0x2000_0000);
                self.b(0x46);
            }
            5 => {
                // N == V
                self.get(NZ);
                self.c32(3);
                self.b(0x74);
                self.b(0x73);
                self.c32(0);
                self.b(0x4e);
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
                self.b(0x4e);
            }
        }
        if cond & 1 != 0 {
            self.b(0x45);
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

fn imm19(insn: u32) -> i64 {
    (((insn << 8) as i32 >> 13) as i64) << 2
}

impl Jit {
    unsafe fn word(&self, j: usize) -> u32 {
        *((self.page as usize + j * 4) as *const u32)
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
                self.c(imm, sf);
                self.set(b);
                self.addsub(insn, sf, sub, true, false);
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
            let (a, b, r) = if sf { (T1, T2, T3) } else { (I0, I1, I2) };
            // a + b + C, with b inverted for SBC
            self.rz(rn, sf);
            self.set(a);
            self.rz(rm, sf);
            if sub {
                self.c(!0, sf);
                self.ar(0x73, sf);
            }
            self.set(b);
            self.need_nz();
            self.get(a);
            self.get(b);
            self.ar(0x6a, sf);
            self.get(NZ);
            self.c32(29);
            self.b(0x76);
            self.c32(1);
            self.b(0x71);
            if sf {
                self.b(0xad);
            }
            self.ar(0x6a, sf);
            self.set(r);
            if flags {
                // carry: the sum is below a, or equal with a carry in
                let cin = if sf { T0 } else { H };
                self.get(NZ);
                self.c32(29);
                self.b(0x76);
                self.c32(1);
                self.b(0x71);
                if sf {
                    self.b(0xad);
                }
                self.set(cin);
                self.get(r);
                if sf {
                    self.c64(32);
                    self.b(0x88);
                    self.b(0xa7);
                }
                self.c32(0x8000_0000);
                self.b(0x71);
                self.get(r);
                self.cmp(0x45, sf);
                self.c32(30);
                self.b(0x74);
                self.b(0x72);
                self.get(r);
                self.get(a);
                self.cmp(0x49, sf);
                self.get(r);
                self.get(a);
                self.cmp(0x46, sf);
                self.get(cin);
                self.cmp(0x45, sf);
                self.b(0x45);
                self.b(0x71);
                self.b(0x72);
                self.c32(29);
                self.b(0x74);
                self.b(0x72);
                self.get(a);
                self.get(b);
                self.ar(0x73, sf);
                self.c(!0, sf);
                self.ar(0x73, sf);
                self.get(a);
                self.get(r);
                self.ar(0x73, sf);
                self.ar(0x71, sf);
                self.c(if sf { 63 } else { 31 }, sf);
                self.ar(0x76, sf);
                if sf {
                    self.b(0xa7);
                }
                self.c32(28);
                self.b(0x74);
                self.b(0x72);
                self.set(NZ);
                self.eager();
            }
            self.get(r);
            self.wz(rd, sf);
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::CcmR32, Op::CcmI64) {
            let sf = k & 1 != 0;
            let sub = insn & (1 << 30) != 0;
            let (a, b) = if sf { (T1, T2) } else { (I0, I1) };
            self.cond((insn >> 12) & 15);
            self.if_();
            self.rz(rn, sf);
            self.set(a);
            if k >= 2 {
                self.c(rm as u64, sf);
            } else {
                self.rz(rm, sf);
            }
            self.set(b);
            self.flags_addsub(sf, sub);
            self.b(0x05);
            self.c32((insn & 15) << 28);
            self.set(NZ);
            self.eager();
            self.end();
            self.fl = None;
            return Done::Next;
        }
        if let Some(k) = fam(op, Op::Csel32, Op::Csneg64) {
            let sf = k >= 4;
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
                    let next = if self.cur + 1 < 1024 { self.word(self.cur + 1) } else { 0 };
                    let clz = if sf { 0xdac0_1000 } else { 0x5ac0_1000 };
                    if next & 0xffff_fc00 == clz && (next >> 5) & 31 == rd && next & 31 == rd && self.leader[self.cur + 1] == 0 && rd != 31 {
                        self.rz(rn, sf);
                        self.ar(0x68, sf);
                        self.wz(rd, sf);
                        self.cur += 1;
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
            Op::Nop => Done::Next,
            Op::Adr => {
                let imm = (((insn << 8) as i32 >> 11) & !3) as i64 | ((insn >> 29) & 3) as i64;
                self.pcrel(imm);
                self.wz(rd, true);
                Done::Next
            }
            Op::Adrp => {
                let imm = ((((insn << 8) as i32 >> 11) & !3) as i64 | ((insn >> 29) & 3) as i64) << 12;
                self.get(PBASE);
                self.c64(imm as u64);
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
                if op == Op::Bl {
                    self.pcrel(4);
                    self.wz(30, true);
                }
                self.count();
                self.call = op == Op::Bl;
                self.jump((((insn << 6) as i32 >> 6) as i64) << 2);
                self.call = false;
                Done::End
            }
            Op::Bcond => {
                self.count();
                self.cond(insn & 15);
                self.if_();
                self.jump(imm19(insn));
                self.end();
                self.goto(self.cur + 1, false);
                Done::End
            }
            Op::Cbz32 | Op::Cbnz32 | Op::Cbz64 | Op::Cbnz64 => {
                let sf = matches!(op, Op::Cbz64 | Op::Cbnz64);
                self.count();
                self.rz(rd, sf);
                self.cmp(0x45, sf);
                if matches!(op, Op::Cbnz32 | Op::Cbnz64) {
                    self.b(0x45);
                }
                self.if_();
                self.jump(imm19(insn));
                self.end();
                self.goto(self.cur + 1, false);
                Done::End
            }
            Op::Tbz | Op::Tbnz => {
                let bit = ((insn >> 31) << 5) | ((insn >> 19) & 31);
                self.count();
                self.rz(rd, true);
                self.c64(1 << bit);
                self.b(0x83);
                self.b(0x50);
                if op == Op::Tbnz {
                    self.b(0x45);
                }
                self.if_();
                self.jump((((insn << 13) as i32 >> 18) as i64) << 2);
                self.end();
                self.goto(self.cur + 1, false);
                Done::End
            }
            Op::Br | Op::Blr | Op::Ret => {
                self.count();
                self.rz(rn, true);
                if op == Op::Blr {
                    self.set(T0);
                    self.pcrel(4);
                    self.wz(30, true);
                    self.get(T0);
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
                self.get(L_R);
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
                self.get(L_R);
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
                let excl = insn & (1 << 23) == 0;
                let excl_at = &raw const crate::interp::EXCL as u32;
                self.rsp(rn);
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
                        self.c32(excl_at);
                        self.get(T0);
                        self.mem(0x37, 3, 0);
                    }
                    self.access(1 << size, false);
                    self.get(H);
                    self.mem([0x31, 0x33, 0x35, 0x29][size as usize], 0, 0);
                    self.wz(rd, true);
                    return Done::Next;
                }
                if excl {
                    self.c32(excl_at);
                    self.mem(0x29, 3, 0);
                    self.get(T0);
                    self.b(0x51);
                    self.if_();
                }
                self.access(1 << size, true);
                self.get(H);
                self.rz(rd, true);
                self.mem([0x3c, 0x3d, 0x3e, 0x37][size as usize], 0, 0);
                if excl {
                    self.c32(0);
                    self.set(I0);
                    self.b(0x05);
                    self.c32(1);
                    self.set(I0);
                    self.end();
                    self.c32(excl_at);
                    self.c64(!0);
                    self.mem(0x37, 3, 0);
                    self.get(I0);
                    self.wz(rm, false);
                }
                Done::Next
            }
            Op::Simd => {
                let save = (self.p, self.extra, self.xmask, self.xwritten, self.loaded, self.vmask, self.vwritten, self.fl, self.fp);
                let done = self.fpsimd(op, insn);
                if done != Done::Unsupported {
                    return done;
                }
                // what has no code here: the function of the interpreter
                (self.p, self.extra, self.xmask, self.xwritten, self.loaded, self.vmask, self.vwritten, self.fl, self.fp) = save;
                // an element by index has 4 bits for Rm when the elements are of 16 bits
                let mut vs = [rd, rn, rm, rd, rd, rd, rm & 15];
                if insn & 0xff00_0000 == 0x1f00_0000 {
                    vs[3] = (insn >> 10) & 31;
                }
                if insn & 0xbf20_8c00 == 0x0e00_0000 {
                    // TBL and TBX read up to four registers
                    for i in 1..4 {
                        vs[2 + i] = (rn + i as u32) & 31;
                    }
                }
                self.helper(insn, 4, &[rn], &vs, rd, true);
                Done::Next
            }
            // the counter, FPCR, FPSR and the ID registers, but not NZCV: the flags are not in memory
            Op::Mrs if insn & 0xffff_ffe0 != 0xd53b_4200 => {
                self.helper(insn, 5, &[], &[], rd, false);
                Done::Next
            }
            // FPSR
            Op::Msr if insn & 0xffff_ffe0 == 0xd51b_4420 => {
                self.helper(insn, 6, &[rd], &[], 31, false);
                Done::Next
            }
            Op::Crc32 => {
                self.helper(insn, 3, &[rn, rm], &[], rd, false);
                Done::Next
            }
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
    /// the scalar in the low bits of V n
    unsafe fn fget(&mut self, n: u32, dbl: bool) {
        self.vget(n);
        self.simd(if dbl { 33 } else { 31 });
        self.b(0);
    }
    /// bails unless the value in F0 or S0 is finite (a NaN or an infinity may need flags
    /// or the NaN rules of Arm), then writes it to V rd
    unsafe fn fput(&mut self, rd: u32, dbl: bool, check: bool) {
        let l = if dbl { F0 } else { S0 };
        if check {
            self.fp = true;
            self.get(l);
            if dbl {
                self.b(0x99);
                self.b(0x44);
                for x in f64::INFINITY.to_le_bytes() {
                    self.b(x);
                }
                self.b(0x63);
            } else {
                self.b(0x8b);
                self.b(0x43);
                for x in f32::INFINITY.to_le_bytes() {
                    self.b(x);
                }
                self.b(0x5d);
            }
            self.b(0x45);
            self.bail_if();
        }
        self.vconst(&[0; 16]);
        self.get(l);
        self.simd(if dbl { 34 } else { 32 });
        self.b(0);
        self.vset(rd);
    }

    unsafe fn fpsimd(&mut self, op: Op, insn: u32) -> Done {
        let (rd, rn, rm) = (insn & 31, (insn >> 5) & 31, (insn >> 16) & 31);
        if matches!(op, Op::Simd) {
            // AES and SHA: the code of the interpreter, with the registers it reads in memory
            let kind = if insn & 0xff20_8c00 == 0x5e00_0000 {
                0
            } else if insn & 0xffff_cc00 == 0x5e28_0800 {
                1
            } else if insn & 0xffff_cc00 == 0x4e28_4800 {
                2
            } else {
                3
            };
            if kind < 3 {
                for (i, n) in [rd, rn, rm].into_iter().enumerate() {
                    if i < 2 || kind == 0 {
                        self.get(L_R);
                        self.vget(n);
                        self.simd(11);
                        self.u(3);
                        self.u(288 + 16 * n);
                    }
                }
                self.get(L_R);
                self.c32(insn);
                self.c32(kind);
                self.c32(crypto_helper as *const () as usize as u32);
                self.b(0x11);
                self.u(1);
                self.u(0);
                self.bail_if();
                self.get(L_R);
                self.simd(0);
                self.u(3);
                self.u(288 + 16 * rd);
                self.vset(rd);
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
                let (a, b) = if dbl { (F0, F1) } else { (S0, S1) };
                let (eq, lt, ne) = if dbl { (0x61, 0x63, 0x62) } else { (0x5b, 0x5d, 0x5c) };
                self.fp = true;
                self.fget(rn, dbl);
                self.set(a);
                if insn & 8 != 0 {
                    if dbl {
                        self.b(0x44);
                        for _ in 0..8 {
                            self.b(0);
                        }
                    } else {
                        self.b(0x43);
                        for _ in 0..4 {
                            self.b(0);
                        }
                    }
                } else {
                    self.fget(rm, dbl);
                }
                self.set(b);
                self.get(a);
                self.get(a);
                self.b(ne);
                self.get(b);
                self.get(b);
                self.b(ne);
                self.b(0x72);
                self.bail_if();
                self.c32(0x8000_0000);
                self.c32(0x6000_0000);
                self.c32(0x2000_0000);
                self.get(a);
                self.get(b);
                self.b(eq);
                self.b(0x1b);
                self.get(a);
                self.get(b);
                self.b(lt);
                self.b(0x1b);
                self.set(NZ);
                self.eager();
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
                self.vconst(if dbl { &LOW64 } else { &LOW32 });
                self.simd(78);
                self.vset(rd);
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
                let o = match opcode {
                    0 | 8 => 0xa2,
                    1 => 0xa3,
                    2 => 0xa0,
                    3 => 0xa1,
                    4 => 0xa5,
                    5 => 0xa4,
                    _ => return Done::Unsupported,
                };
                self.fget(rn, dbl);
                self.fget(rm, dbl);
                self.b(if dbl { o } else { o - 14 });
                self.set(f0);
                if opcode == 8 {
                    self.fput(rd, dbl, true);
                    self.fget(rd, dbl);
                    self.b(if dbl { 0x9a } else { 0x8c });
                    self.set(f0);
                    self.fput(rd, dbl, false);
                } else {
                    self.fput(rd, dbl, true);
                }
                return Done::Next;
            }
            if insn & 0xff20_7c00 == 0x1e20_4000 {
                // one source
                match (insn >> 15) & 63 {
                    0 => {
                        self.vget(rn);
                        self.vconst(if dbl { &LOW64 } else { &LOW32 });
                        self.simd(78);
                        self.vset(rd);
                    }
                    k @ 1..=3 => {
                        self.fget(rn, dbl);
                        self.b([0x99, 0x9a, 0x9f][k as usize - 1] - if dbl { 0 } else { 14 });
                        self.set(f0);
                        self.fput(rd, dbl, k == 3);
                    }
                    4 if dbl => {
                        self.fget(rn, true);
                        self.b(0xb6);
                        self.set(S0);
                        self.fput(rd, false, true);
                    }
                    5 if !dbl => {
                        self.fget(rn, false);
                        self.b(0xbb);
                        self.set(F0);
                        self.fput(rd, true, true);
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
                return Done::Next;
            }
            if insn & 0x7f20_fc00 == 0x1e20_0000 {
                // to and from integers
                let sf = insn >> 31 != 0;
                match (insn >> 16) & 31 {
                    k @ (2 | 3) => {
                        self.fp = true;
                        self.rz(rn, sf);
                        self.b(match (dbl, sf) {
                            (true, true) => 0xb9,
                            (true, false) => 0xb7,
                            (false, false) => 0xb2,
                            (false, true) => 0xb4,
                        } + (k - 2) as u8);
                        self.set(f0);
                        self.fput(rd, dbl, false);
                    }
                    k @ (0x18 | 0x19) => {
                        // FCVTZS, FCVTZU; out of range and NaN: the interpreter
                        self.fp = true;
                        self.fget(rn, dbl);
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
            self.vget(rn);
            self.vget(rm);
            self.vget(ra);
            self.simd(if dbl { 0x107 } else { 0x105 } + o0 as u32);
            self.simd(if dbl { 33 } else { 31 });
            self.b(0);
            if o1 {
                self.b(if dbl { 0x9a } else { 0x8c });
            }
            self.set(f0);
            self.fput(rd, dbl, true);
            return Done::Next;
        }
        // SCVTF, UCVTF, FCVTZS, FCVTZU of a scalar in a vector register
        if insn & 0xdfbf_fc00 == 0x5e21_d800 || insn & 0xdfbf_fc00 == 0x5ea1_b800 {
            let dbl = insn & (1 << 22) != 0;
            let u = insn & (1 << 29) != 0;
            let f0 = if dbl { F0 } else { S0 };
            self.fp = true;
            if insn & 0x0080_0000 == 0 {
                self.vget(rn);
                self.simd(if dbl { 29 } else { 27 });
                self.b(0);
                self.b(if dbl { 0xb9 } else { 0xb2 } + u as u8);
                self.set(f0);
                self.fput(rd, dbl, false);
            } else {
                if u {
                    return Done::Unsupported;
                }
                self.fget(rn, dbl);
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
            let f0 = if dbl { F0 } else { S0 };
            self.fget(rn, dbl);
            self.fget(rm, dbl);
            self.b(if dbl { 0xa1 } else { 0x93 });
            self.b(if dbl { 0x99 } else { 0x8b });
            self.set(f0);
            self.fput(rd, dbl, true);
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
                    self.fp = true;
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
            self.vget(rn);
            self.vget(rm);
            if o == 0 {
                self.vget(rd);
                self.simd(if dbl { 0x107 } else { 0x105 } + a as u32);
            } else {
                self.simd(o);
            }
            if !q {
                self.vconst(&LOW64);
                self.simd(78);
            }
            self.tee(VT0);
            self.simd(if dbl { 236 } else { 224 });
            let mut inf = [0u8; 16];
            if dbl {
                inf[..8].copy_from_slice(&f64::INFINITY.to_le_bytes());
                inf[8..].copy_from_slice(&f64::INFINITY.to_le_bytes());
            } else {
                for i in 0..4 {
                    inf[4 * i..4 * i + 4].copy_from_slice(&f32::INFINITY.to_le_bytes());
                }
            }
            self.vconst(&inf);
            self.simd(if dbl { 73 } else { 67 });
            self.simd(if dbl { 195 } else { 163 });
            self.b(0x45);
            self.bail_if();
            self.get(VT0);
            self.vset(rd);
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
            self.if_();
            self.get(L_R);
            self.get(L_R);
            self.mem(0x28, 2, 284);
            self.c32(1 << 27);
            self.b(0x72);
            self.mem(0x36, 2, 284);
            self.end();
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
        // the code first: it may use more locals
        const CODE: u32 = JIT_BUF + 0x400;
        self.p = CODE as *mut u8;
        if locals {
            self.get(L_R);
            self.mem(0x29, 3, 256);
            self.c64(!0xfff);
            self.b(0x83);
            self.set(PBASE);
            self.get(L_R);
            self.mem(0x28, 2, 264);
            self.set(NZ);
            self.c32(&raw const mmu::TLB as u32);
            self.mem(0x28, 2, 0);
            self.set(TLB);
            self.c32(CELLS);
            self.set(CELL);
            self.get(L_IDX);
            self.c32(10);
            self.b(0x76);
            self.set(DEPTH);
            self.get(L_IDX);
            self.c32(1023);
            self.b(0x71);
            self.set(L_IDX);
            if self.rid != 0 {
                self.b(0x20);
                self.u(4);
                self.set(GK);
            }
            if self.fp {
                // the code of this module is for the default FPCR
                self.get(L_R);
                self.mem(0x28, 2, 280);
                self.b(0x04);
                self.b(0x40);
                self.get(L_LEFT);
                self.b(0x0f);
                self.b(0x0b);
            }
            for n in 0..32 {
                if self.xmask & (1 << n) != 0 {
                    self.get(L_R);
                    self.mem(0x29, 3, 8 * n);
                    self.set(L_X + n);
                }
                if self.vmask & (1 << n) != 0 {
                    self.get(L_R);
                    self.b(0xfd);
                    self.u(0);
                    self.u(3);
                    self.u(288 + 16 * n);
                    self.set(L_V + n);
                }
            }
        }
        let code_end = self.p as u32;
        self.p = JIT_BUF as *mut u8;
        let (mut groups, mut i) = (0, self.np as usize);
        while i < self.nloc as usize {
            groups += 1;
            let t = self.ltype[i];
            while i < self.nloc as usize && self.ltype[i] == t {
                i += 1;
            }
        }
        self.u(groups);
        i = self.np as usize;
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
        // a region: one function per page behind the code, which calls the first with the
        // number of its page
        self.p = body_end;
        let nw = if self.rid != 0 { self.nk as u32 } else { 0 };
        for k in 0..nw {
            let at = self.p;
            self.b(0);
            self.b(0);
            for l in 0..4 {
                self.b(0x20);
                self.b(l);
            }
            self.c32(k << 10);
            self.b(0x12);
            self.b(0);
            self.b(0x0b);
            *at = (self.p as usize - at as usize - 1) as u8;
        }
        let end = self.p;
        let wrappers = end as u32 - body_end as u32;
        // what is before the code, written at JIT_BUF and then put in front of it
        self.p = JIT_BUF as *mut u8;
        for x in [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0] {
            self.b(x);
        }
        // types: a module (regs, index | depth, budget, return address) -> budget, a
        // function of the CPU (i32, i32, i32) -> i32, and the function of a region, which
        // also gets the number of the page
        for x in [1, if nw == 0 { 16 } else { 25 }, if nw == 0 { 2 } else { 3 }, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7e, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f] {
            self.b(x);
        }
        if nw != 0 {
            for x in [0x60, 5, 0x7f, 0x7f, 0x7f, 0x7e, 0x7f, 1, 0x7f] {
                self.b(x);
            }
        }
        const IMPORTS: [u8; 31] = [
            2, 29, 2, 3, b'e', b'n', b'v', 6, b'm', b'e', b'm', b'o', b'r', b'y', 2, 0, 0, // import env.memory
            3, b'e', b'n', b'v', 5, b't', b'a', b'b', b'l', b'e', 1, 0x70, 0, 0, // and env.table
        ];
        for x in IMPORTS {
            self.b(x);
        }
        if nw == 0 {
            // function, export "f"
            for x in [3, 2, 1, 0, 7, 5, 1, 1, b'f', 0, 0] {
                self.b(x);
            }
        } else {
            self.b(3);
            self.u(nw + 2);
            self.u(nw + 1);
            self.b(2);
            for _ in 0..nw {
                self.b(0);
            }
            for x in [7, 5, 1, 1, b'f', 0, 1] {
                self.b(x);
            }
            // the functions of the pages go into the table of the CPU, at their slots
            // (a slot of the table is 4096..8191: two bytes as a constant)
            self.b(9);
            self.u(1 + nw * 7);
            self.u(nw);
            for k in 0..nw as usize {
                self.b(0);
                self.c32(SLOT_BASE + self.pg[k].slot as u32);
                self.b(0x0b);
                self.b(1);
                self.u(k as u32 + 1);
            }
        }
        self.b(10);
        self.u(1 + leb(func) + func + wrappers);
        self.b(nw as u8 + 1);
        self.u(func);
        let hlen = self.p as u32 - JIT_BUF;
        let start = BODY - pro - hlen;
        core::ptr::copy(JIT_BUF as *const u8, start as *mut u8, hlen as usize);
        self.p = end;
        (start, end as u32 - start)
    }
}

impl Jit {
    unsafe fn dbg(&mut self, i: usize) {
        if !cfg!(feature = "dbg") {
            return;
        }
        let a = &raw const DBG[i] as u32;
        self.c32(a);
        self.c32(a);
        self.mem(0x28, 2, 0);
        self.c32(1);
        self.b(0x6a);
        self.mem(0x36, 2, 0);
    }
    /// At the exit, with the registers stored: what `run_modules` does between two modules.
    /// If the next pc is the entry of a block of another module, calls it: as a tail call
    /// for a jump, as a call for a call of the program, and a return of the program
    /// returns to the module that called.
    unsafe fn chain(&mut self) {
        // A return to the address that the module below waits for: it goes on there. A
        // return to another place (a call inside a region is a jump, a function may
        // return for its caller) is a jump, and the modules below stay.
        self.get(RK);
        self.c32(RK_RET);
        self.b(0x46);
        self.if_();
        self.get(NPC);
        self.get(RETP);
        self.b(0x51);
        self.if_();
        self.dbg(0);
        self.get(L_LEFT);
        self.b(0x0f);
        self.end();
        // (the return of a call that was a jump)
        self.get(DEPTH);
        self.c32(64);
        self.c32(0);
        self.get(DEPTH);
        self.c32(64);
        self.b(0x4f);
        self.b(0x1b);
        self.b(0x6b);
        self.set(DEPTH);
        self.end();
        self.get(CELL);
        self.mem(0x28, 2, 0);
        self.set(PRED);
        // budget left (a bail makes it negative), nothing pending
        self.get(L_LEFT);
        self.c32(0);
        self.b(0x4a);
        self.c32(&raw const crate::INFO.pending as u32);
        self.mem(0x28, 2, 0);
        self.b(0x45);
        self.b(0x71);
        self.if_();
        // the entry of the page in the TLB of code
        self.c32(&raw const mmu::XTLB as u32);
        self.mem(0x28, 2, 0);
        self.get(NPC);
        self.c64(12);
        self.b(0x88);
        self.b(0xa7);
        self.c32(mmu::XTLB_MASK as u32);
        self.b(0x71);
        self.c32(5);
        self.b(0x74);
        self.b(0x6a);
        self.tee(E);
        self.mem(0x29, 3, 16);
        self.get(NPC);
        self.c64(12);
        self.b(0x88);
        self.b(0x51);
        self.get(NPC);
        self.b(0xa7);
        self.c32(3);
        self.b(0x71);
        self.b(0x45);
        self.b(0x71);
        self.if_();
        // Its slot (an entry has it only while it is the slot of that page) is what the
        // exit said: then the index of the call does not wait for these loads, they are
        // only compared. Else the cell learns it.
        self.get(E);
        self.mem(0x28, 2, 28);
        self.tee(H);
        self.get(PRED);
        self.b(0x47);
        self.get(H);
        self.b(0x45);
        self.b(0x72);
        self.if_();
        self.dbg(5);
        self.get(H);
        self.b(0x45);
        self.if_();
        self.get(L_LEFT);
        self.b(0x0f);
        self.end();
        self.get(CELL);
        self.get(H);
        self.mem(0x36, 2, 0);
        self.get(H);
        self.set(PRED);
        self.end();
        // a block starts there (a module that needs the default FPCR looks at it itself)
        self.get(NPC);
        self.b(0xa7);
        self.c32(0xffc);
        self.b(0x71);
        self.c32(1);
        self.b(0x76);
        self.get(PRED);
        self.c32(11);
        self.b(0x74);
        self.b(0x6a);
        self.mem(0x2f, 1, PAGE_OPS - 2048);
        self.c32(Op::Jit as u32);
        self.b(0x46);
        self.if_();
        self.get(RK);
        self.c32(RK_CALL);
        self.b(0x46);
        self.get(DEPTH);
        self.c32(MAX_DEPTH);
        self.b(0x49);
        self.b(0x71);
        self.if_();
        self.dbg(1);
        self.get(L_R);
        self.get(NPC);
        self.b(0xa7);
        self.c32(0xffc);
        self.b(0x71);
        self.c32(2);
        self.b(0x76);
        self.get(DEPTH);
        self.c32(1);
        self.b(0x6a);
        self.c32(10);
        self.b(0x74);
        self.b(0x72);
        self.get(L_LEFT);
        self.get(PBASE);
        self.get(RI);
        self.c32(2);
        self.b(0x74);
        self.b(0xad);
        self.b(0x7c);
        self.get(PRED);
        self.c32(SLOT_BASE - 1);
        self.b(0x6a);
        self.b(0x11);
        self.u(0);
        self.u(0);
        self.set(L_LEFT);
        // back from the call: go on behind it if that is where the program returned to
        self.get(L_LEFT);
        self.c32(0);
        self.b(0x4a);
        self.c32(&raw const crate::INFO.pending as u32);
        self.mem(0x28, 2, 0);
        self.b(0x45);
        self.b(0x71);
        self.get(L_R);
        self.mem(0x29, 3, 256);
        self.get(PBASE);
        self.get(RI);
        self.c32(2);
        self.b(0x74);
        self.b(0xad);
        self.b(0x7c);
        self.b(0x51);
        self.b(0x71);
        self.if_();
        for n in 0..32 {
            if self.xmask & (1 << n) != 0 {
                self.get(L_R);
                self.mem(0x29, 3, 8 * n);
                self.set(L_X + n);
            }
            if self.vmask & (1 << n) != 0 {
                self.get(L_R);
                self.simd(0);
                self.u(3);
                self.u(288 + 16 * n);
                self.set(L_V + n);
            }
        }
        self.get(L_R);
        self.mem(0x28, 2, 264);
        self.set(NZ);
        self.c32(0);
        self.set(FK);
        self.c32(0);
        self.set(RK);
        self.get(RI);
        self.tee(L_IDX);
        self.set(BS);
        self.dbg(2);
        let d = self.extra;
        self.br(d);
        self.end();
        self.dbg(3);
        self.get(L_LEFT);
        self.b(0x0f);
        self.end();
        self.dbg(4);
        self.get(L_R);
        self.get(NPC);
        self.b(0xa7);
        self.c32(0xffc);
        self.b(0x71);
        self.c32(2);
        self.b(0x76);
        self.get(DEPTH);
        self.c32(64);
        self.c32(0);
        self.get(RK);
        self.c32(RK_CALL);
        self.b(0x46);
        self.b(0x1b);
        self.b(0x6a);
        self.c32(10);
        self.b(0x74);
        self.b(0x72);
        self.get(L_LEFT);
        self.get(RETP);
        self.get(PRED);
        self.c32(SLOT_BASE - 1);
        self.b(0x6a);
        self.b(0x13);
        self.u(0);
        self.u(0);
        self.end();
        self.end();
        if RLIMIT != 0 {
            // The budget is used up at this exit: a sample of the exits of modules, taken
            // by the time they use. `run_modules` counts it for the two pages and makes a
            // region of pages that exchange many.
            self.b(0x05);
            self.c32(&raw const WANT as u32);
            self.get(PBASE);
            self.mem(0x37, 3, 0);
        }
        self.end();
    }
    /// Finds the groups of accesses in the block that starts at `l`. `xw` has the registers
    /// that an instruction writes, `next` if the block goes on after it.
    unsafe fn plan(&mut self, l: usize, ok: &[bool; 1024], xw: &[u32; 1024], next: &[bool; 1024]) {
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
            if !next[i - 1] || i >= 1024 || !ok[i] || self.leader[i] != 0 {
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

/// dbg: counts the exits of modules by (page, page of the target, kind) in a hash table
/// that a test tool reads out of the memory.
pub const EDGES: u32 = 0x00f0_0000;
extern "C" fn edge(from: u32, to: u32, kind: i32) -> i32 {
    unsafe {
        // `to` is the pc >> 2 (its low 32 bits; user addresses of 48 bits lose their top)
        let x = mmu::XTLB.add((to >> 10) as usize & mmu::XTLB_MASK);
        let mut tp = 0u32;
        let mut k = kind as u32;
        if (*x).x as u32 & 0x3f_ffff == to >> 10 {
            let host = (to << 2 & !0xfff).wrapping_add((*x).addend);
            tp = host >> 12;
            let s = (*x).pad as usize;
            if s != 0 && (*pages::meta(s - 1)).key == host + 1 && *pages::ops(s - 1).add(to as usize & 1023) == Op::Jit as u16 {
                k |= 8;
            }
        }
        let key = ((from >> 10) as u64) << 24 | (tp as u64) << 4 | k as u64 | 1 << 62;
        let t = EDGES as *mut [u64; 2];
        let mut h = (key.wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 48) as usize;
        loop {
            let e = t.add(h);
            if (*e)[0] == key {
                (*e)[1] += 1;
                break;
            }
            if (*e)[0] == 0 {
                (*e)[0] = key;
                (*e)[1] = 1;
                break;
            }
            h = (h + 1) & 0xffff;
        }
        0
    }
}

/// What a module leaves to the code of the interpreter (AES, SHA, CRC32, the rest of FP
/// and AdvSIMD): 0, or 1 for an instruction that the interpreter must refuse.
extern "C" fn crypto_helper(r: *mut crate::Regs, insn: u32, kind: i32) -> i32 {
    unsafe {
        let ok = match kind {
            0 => crate::crypto::sha3(r, insn),
            1 => crate::crypto::sha2(r, insn),
            2 => crate::crypto::aes(r, insn),
            3 => crate::interp::crc32_regs(r, insn),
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

/// Asks the host: is there a fused multiply-add in wasm (relaxed SIMD), are there tail calls?
pub unsafe fn init() {
    let mut j = Jit::new();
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
    if crate::jit(start, len, PROBE_SLOT) != 0 {
        let f: extern "C" fn(u32, u32, i32, u64) -> i32 = core::mem::transmute(PROBE_SLOT as usize);
        FUSED = f(0, 0, 0, 0) as u32;
    }
    // tail calls: a module with one that never runs must compile and run
    j.p = BODY as *mut u8;
    j.c32(0);
    j.if_();
    j.get(0);
    j.get(1);
    j.get(2);
    j.get(RETP);
    j.c32(PROBE_SLOT);
    j.b(0x13);
    j.u(0);
    j.u(0);
    j.b(0x0b);
    j.c32(1);
    j.b(0x0b);
    let (start, len) = j.assemble(false);
    CHAIN = false;
    if crate::jit(start, len, PROBE_SLOT) != 0 {
        let f: extern "C" fn(u32, u32, i32, u64) -> i32 = core::mem::transmute(PROBE_SLOT as usize);
        CHAIN = f(0, 0, 0, 0) == 1;
    }
}

/// the 256 cells of a page: one of 1024 groups, found by 64 words of the page
unsafe fn cells_of(host: u32) -> u32 {
    let mut h = 0x811c_9dc5u32;
    for i in 0..64 {
        h = (h ^ *((host as usize + (i * 16 + (i & 15)) * 4) as *const u32)).wrapping_mul(0x0100_0193);
        h ^= h >> 15;
    }
    CELLS + ((h >> 10) & 1023) * 1024
}

/// Finds the blocks of page `k` of the module (the instructions that ran, cut at the
/// targets of jumps): their number and the registers of its short loops. Leaves what it
/// found in `ana(k)`.
unsafe fn analyse(j: &mut Jit, k: usize) -> (usize, u32) {
    let slot = j.pg[k].slot as usize;
    let ops = pages::ops(slot);
    let ent = pages::entries(slot);
    let a = &mut *ana(k);
    j.page = j.pg[k].host;
    j.pg[k].cells = cells_of(j.page);
    j.cells = j.pg[k].cells;
    j.leader = [0; 1024];
    j.global = !0;
    let dec = &mut a.dec;
    let unsup = &mut a.unsup;
    let mut xm = [0u32; 1024];
    let xw = &mut a.xw;
    let next = &mut a.next;
    let ok = &mut a.ok;
    for i in 0..1024 {
        dec[i] = FORCE || *ops.add(i) != 0;
        unsup[i] = false;
        xw[i] = 0;
        next[i] = false;
        ok[i] = false;
    }
    // leaders: where a jump went, the targets of jumps, what comes after a jump or after
    // an instruction that is not compiled
    for i in 0..1024 {
        if !dec[i] {
            continue;
        }
        if *ent.add(i >> 3) & (1 << (i & 7)) != 0 {
            j.leader[i] = 1;
        }
        let insn = j.word(i);
        let op = decode(insn);
        let target = match op {
            Op::B | Op::Bl => Some((((insn << 6) as i32 >> 6) as i64) << 2),
            Op::Bcond | Op::Cbz32 | Op::Cbnz32 | Op::Cbz64 | Op::Cbnz64 => Some(imm19(insn)),
            Op::Tbz | Op::Tbnz => Some((((insn << 13) as i32 >> 18) as i64) << 2),
            _ => None,
        };
        if let Some(off) = target {
            let t = i as i64 + off / 4;
            if (0..1024).contains(&t) && dec[t as usize] {
                j.leader[t as usize] = 1;
            }
        }
        j.start = i;
        j.cur = i;
        j.p = BODY as *mut u8;
        j.extra = 0;
        j.xmask = 0;
        j.xwritten = 0;
        let end = match op {
            Op::Udf => Done::Unsupported,
            _ => j.insn(insn),
        };
        xm[i] = j.xmask;
        xw[i] = j.xwritten;
        next[i] = end == Done::Next;
        if j.cur > i {
            xm[j.cur] = j.xmask;
        }
        if end == Done::Unsupported {
            unsup[i] = true;
            if !FORCE && !UNSUP.contains(&insn) {
                UNSUP[UNSUP_N & 63] = insn;
                UNSUP_N += 1;
            }
        }
        if end != Done::Next && i + 1 < 1024 && dec[i + 1] {
            j.leader[i + 1] = 1;
        }
    }
    // no block is longer than MAX_BLOCK: the budget is counted per block
    let (mut n, mut run) = (0usize, 0usize);
    for i in 0..1024 {
        if !dec[i] || unsup[i] {
            j.leader[i] = 0;
            run = 0;
            continue;
        }
        ok[i] = true;
        if run == 0 || run >= MAX_BLOCK {
            j.leader[i] = 1;
        }
        if j.leader[i] != 0 {
            j.leader[i] = 2;
            n += 1;
            run = 0;
        }
        run += 1;
    }
    // the registers of short loops: of the instructions from the target of a jump back to
    // it. They are read at every entry of the module and written at every exit, also when
    // the loop does not run, and most visits of a page are short.
    let mut global = 0;
    for i in 0..1024 {
        if !dec[i] || unsup[i] {
            continue;
        }
        let insn = j.word(i);
        let off = match decode(insn) {
            Op::B => (((insn << 6) as i32 >> 6) as i64) << 2,
            Op::Bcond | Op::Cbz32 | Op::Cbnz32 | Op::Cbz64 | Op::Cbnz64 => imm19(insn),
            Op::Tbz | Op::Tbnz => (((insn << 13) as i32 >> 18) as i64) << 2,
            _ => continue,
        };
        let t = i as i64 + off / 4;
        if t >= 0 && t <= i as i64 && i as i64 - t <= LOOP_SPAN && j.leader[t as usize] == 2 {
            for k in t as usize..=i {
                if dec[k] && !unsup[k] {
                    global |= xm[k];
                }
            }
        }
    }
    a.leader = j.leader;
    (n, global)
}

/// The code of the function, for the pages that `analyse` saw: `n` blocks in all, `global`
/// the registers that live in locals. False if it does not fit.
unsafe fn build(j: &mut Jit, n: usize, global: u32) -> bool {
    j.global = global;
    j.xmask = 0;
    j.xwritten = 0;
    j.vmask = 0;
    j.vwritten = 0;
    j.fp = false;
    j.lmap = [0; N_LOCALS];
    j.nloc = j.np;
    j.p = BODY as *mut u8;
    j.extra = 0;
    // loop again (after a call), block exit, loop top, block default, one block per
    // basic block, the dispatch
    for o in [0x03u8, 0x02, 0x03, 0x02] {
        j.b(o);
        j.b(0x40);
    }
    for _ in 0..n {
        j.b(0x02);
        j.b(0x40);
    }
    // the numbers of the blocks, page by page
    let mut k = 0;
    for p in 0..j.nk {
        let a = &mut *ana(p);
        for i in 0..1024 {
            if a.leader[i] == 2 {
                a.bidx[i] = k;
                k += 1;
            }
        }
    }
    j.get(L_IDX);
    if j.rid != 0 {
        // a region: 1024 entries per page
        j.get(GK);
        j.b(0x72);
        j.b(0x0e);
        j.u(j.nk as u32 * 1024);
        for p in 0..j.nk {
            let a = &*ana(p);
            for i in 0..1024 {
                j.u(if a.leader[i] == 2 { a.bidx[i] as u32 } else { n as u32 });
            }
        }
    } else {
        // the table covers the instructions from the first block to the last
        let a = &*ana(0);
        let lo = (0..1024).find(|&i| a.leader[i] == 2).unwrap_or(0);
        let hi = (0..1024).rfind(|&i| a.leader[i] == 2).unwrap_or(0);
        if lo != 0 {
            j.c32(lo as u32);
            j.b(0x6b);
        }
        j.b(0x0e);
        j.u((hi - lo + 1) as u32);
        for i in lo..=hi {
            j.u(if a.leader[i] == 2 { a.bidx[i] as u32 } else { n as u32 });
        }
    }
    j.u(n as u32);
    let mut k = 0;
    for p in 0..j.nk {
        let a = &*ana(p);
        j.kcur = p;
        j.page = j.pg[p].host;
        j.cells = j.pg[p].cells;
        j.leader = a.leader;
        j.bidx = a.bidx;
        for l in 0..1024 {
            if j.leader[l] != 2 {
                continue;
            }
            j.b(0x0b);
            j.outer = (n - 1 - k) as u32;
            j.k = k as u32;
            j.fl = None;
            j.loaded = 0;
            j.start = l;
            j.led = [0; 2];
            j.plan(l, &a.ok, &a.xw, &a.next);
            j.c32(l as u32);
            j.set(BS);
            let mut i = l;
            loop {
                if i >= 1024 || !a.dec[i] || a.unsup[i] || (i != l && j.leader[i] != 0) {
                    j.cur = i - 1;
                    j.count();
                    if !(i < 1024 && j.leader[i] == 2) {
                        j.goto(i, false);
                    }
                    break;
                }
                j.cur = i;
                match j.insn(j.word(i)) {
                    Done::Next => i = j.cur + 1,
                    _ => break,
                }
            }
            k += 1;
            if j.p as u32 > BODY_LIMIT {
                return false;
            }
        }
    }
    // the default: the interpreter runs the instruction at idx
    j.b(0x0b);
    j.get(L_LEFT);
    j.get(L_IDX);
    j.get(BS);
    j.b(0x6b);
    j.b(0x6b);
    j.c32(BAILED);
    j.b(0x6b);
    j.set(L_LEFT);
    j.get(PBASE);
    j.get(L_IDX);
    j.b(0xad);
    j.c64(2);
    j.b(0x86);
    j.b(0x7c);
    j.set(NPC);
    j.br(1);
    j.b(0x0b);
    j.b(0x0b);
    // the exit
    for r in 0..32 {
        if j.xwritten & (1 << r) != 0 {
            j.get(L_R);
            j.get(L_X + r);
            j.mem(0x37, 3, 8 * r);
        }
        if j.vwritten & (1 << r) != 0 {
            j.get(L_R);
            j.get(L_V + r);
            j.b(0xfd);
            j.u(11);
            j.u(3);
            j.u(288 + 16 * r);
        }
    }
    j.fl = None;
    j.extra = 0;
    j.need_nz();
    j.get(L_R);
    j.get(NZ);
    j.b(0xad);
    j.mem(0x37, 3, 264);
    j.get(L_R);
    j.get(NPC);
    j.mem(0x37, 3, 256);
    if CHAIN {
        j.chain();
    }
    j.dbg(6);
    j.get(L_LEFT);
    j.b(0x0f);
    j.b(0x0b);
    j.b(0x00);
    j.b(0x0b);
    true
}

/// The module is in the table: the entries of page `k` lead into it.
unsafe fn mark(j: &Jit, k: usize) {
    let slot = j.pg[k].slot as usize;
    let ops = pages::ops(slot);
    let a = &*ana(k);
    let host = j.pg[k].host as usize;
    for i in 0..1024 {
        if *ops.add(i) == Op::Jit as u16 {
            *ops.add(i) = decode(*((host + i * 4) as *const u32)) as u16;
        }
        if a.leader[i] == 2 {
            *ops.add(i) = Op::Jit as u16;
        }
    }
    let pm = pages::meta(slot);
    (*pm).flags = (*pm).flags & !PAGE_FP | pages::PAGE_JIT | if j.fp { PAGE_FP } else { 0 };
}

/// Compiles the page of a slot: the blocks of instructions that ran.
pub unsafe fn compile(slot: usize) {
    let pm = pages::meta(slot);
    let mut j = Jit::new();
    j.pg[0].slot = slot as u16;
    j.pg[0].host = (*pm).key - 1;
    (*pm).hot = 0;
    (*pm).limit = (*pm).limit.saturating_mul(4);
    let (n, global) = analyse(&mut j, 0);
    if n == 0 || !build(&mut j, n, global) {
        (*pm).limit = u32::MAX;
        return;
    }
    let (start, len) = j.assemble(true);
    // the old entries are gone, the new ones lead into the module
    let ops = pages::ops(slot);
    for i in 0..1024 {
        if *ops.add(i) == Op::Jit as u16 {
            *ops.add(i) = decode(j.word(i)) as u16;
        }
    }
    (*reg(slot)).rid = 0;
    if crate::jit(start, len, SLOT_BASE + slot as u32) == 0 {
        (*pm).limit = u32::MAX;
        return;
    }
    MODULES += 1;
    MODULE_BYTES += len;
    mark(&j, 0);
}

/// sampled exits of each page since its last region
static mut SAMP: [u16; pages::SLOTS] = [0; pages::SLOTS];
const NEDGES: usize = 8192;
static mut EDGES_USED: usize = 0;

/// The slots of pages were given to other pages: the samples are of the old ones.
pub unsafe fn forget_samples() {
    core::ptr::write_bytes(REG_EDGES as *mut u8, 0, NEDGES * 8);
    EDGES_USED = 0;
    SAMP = [0; pages::SLOTS];
}

/// the slot of the page of code at an address, if the TLB of code has it
unsafe fn slot_at(va: u64) -> Option<usize> {
    let e = mmu::XTLB.add((va >> 12) as usize & mmu::XTLB_MASK);
    if (*e).x != va >> 12 {
        return None;
    }
    if (*e).pad != 0 {
        return Some((*e).pad as usize - 1);
    }
    pages::find((va as u32 & !0xfff).wrapping_add((*e).addend))
}

/// A sampled exit of a module: from the page at `vbase` to `pc`. Counts it for the two
/// pages, and after RLIMIT samples of a page makes a region around it.
#[inline(never)]
unsafe fn sample(vbase: u64, pc: u64) {
    RSTAT[0] += 1;
    if !CHAIN || RMODE & 8 != 0 {
        return;
    }
    let Some(from) = slot_at(vbase) else { return };
    if let Some(to) = slot_at(pc).filter(|&to| to != from) {
        if EDGES_USED > NEDGES / 4 * 3 {
            forget_samples();
        }
        let key = 0x8000_0000 | (from as u32) << 12 | to as u32;
        let t = REG_EDGES as *mut [u32; 2];
        let mut h = (key.wrapping_mul(0x9e37_79b1) >> 19) as usize;
        loop {
            let e = t.add(h);
            if (*e)[0] == key {
                (*e)[1] += 1;
                break;
            }
            if (*e)[0] == 0 {
                *e = [key, 1];
                EDGES_USED += 1;
                break;
            }
            h = (h + 1) & (NEDGES - 1);
        }
    }
    SAMP[from] += 1;
    if SAMP[from] as u32 >= RLIMIT {
        SAMP[from] = 0;
        want(from);
    }
}

/// Makes one function of the page `seed` and the pages that it exchanges jumps and calls
/// with (and they with others), by the sampled exits, the most used first. A page that is
/// in a region already brings its region along.
#[inline(never)]
unsafe fn want(seed: usize) {
    let x = mmu::XTLB;
    if (*pages::meta(seed)).flags & pages::PAGE_JIT == 0 || (*reg(seed)).tries >= RTRIES {
        return;
    }
    let max = (RMAX as usize).clamp(1, MAX_PAGES);
    let mut j = Jit::new();
    let mut n = 0;
    let mut inset = [false; pages::SLOTS];
    let mut cand = [0u32; pages::SLOTS];
    // where a page is in this address space: the entry of the TLB of code with its slot
    let vbase_of = |slot: usize| -> u64 {
        for i in 0..mmu::XTLB_SIZE {
            let e = x.add(i);
            if (*e).pad as usize == slot + 1 && (*e).x >> 36 == 0 {
                return (*e).x << 12;
            }
        }
        0
    };
    macro_rules! add {
        ($s:expr) => {{
            let s: usize = $s;
            j.pg[n] = RPage { slot: s as u16, host: (*pages::meta(s)).key - 1, cells: 0, vbase: vbase_of(s) };
            n += 1;
            inset[s] = true;
        }};
    }
    let members = |rid: u32, out: &mut [u16; MAX_PAGES]| -> usize {
        let mut m = 0;
        for s in 0..pages::used() {
            if (*reg(s)).rid == rid && (*pages::meta(s)).key != 0 {
                if m < MAX_PAGES {
                    out[m] = s as u16;
                }
                m += 1;
            }
        }
        m
    };
    let mut tmp = [0u16; MAX_PAGES];
    let rid = (*reg(seed)).rid;
    if rid != 0 {
        let m = members(rid, &mut tmp);
        if m >= max {
            RSTAT[5] += 1;
            return;
        }
        for i in 0..m {
            add!(tmp[i] as usize);
        }
    } else {
        add!(seed);
    }
    let n0 = n;
    // the sampled exits: (from, to, count)
    let min = RMIN.max(1);
    let edges = REG_ANA as *mut [u32; 2];
    let mut ne = 0;
    for i in 0..NEDGES {
        let [key, w] = *(REG_EDGES as *const [u32; 2]).add(i);
        if w >= min {
            *edges.add(ne) = [(key & 0x00ff_f000) << 4 | key & 0xfff, w];
            ne += 1;
        }
    }
    // a loop that calls into other pages ends its budget at its own jump back: the sample
    // has no other page then, so the last targets of the exits of the seed stand in
    if RMODE & 16 != 0 && !(0..ne).any(|i| { let st = (*edges.add(i))[0]; (st >> 16) as usize == seed || (st & 0xffff) as usize == seed }) {
        let cells = cells_of((*pages::meta(seed)).key - 1) as *const u32;
        for i in 0..256 {
            let v = *cells.add(i) as usize;
            if v != 0 && v <= pages::used() && v - 1 != seed {
                *edges.add(ne) = [(seed as u32) << 16 | (v as u32 - 1), min];
                ne += 1;
            }
        }
    }
    while n < max {
        cand.fill(0);
        for i in 0..ne {
            let [st, w] = *edges.add(i);
            let (s, t) = ((st >> 16) as usize, (st & 0xffff) as usize);
            if inset[s] != inset[t] {
                let o = if inset[s] { t } else { s };
                cand[o] = cand[o].saturating_add(w);
            }
        }
        let mut added = false;
        loop {
            let (mut best, mut bw) = (0, 0);
            for s in 0..pages::used() {
                if cand[s] > bw {
                    bw = cand[s];
                    best = s;
                }
            }
            if bw < min {
                break;
            }
            cand[best] = 0;
            let pm = pages::meta(best);
            if (*pm).key == 0 || (*pm).flags & pages::PAGE_JIT == 0 || (*reg(best)).tries >= RTRIES || vbase_of(best) == 0 {
                continue;
            }
            let rid = (*reg(best)).rid;
            if rid != 0 {
                let m = members(rid, &mut tmp);
                if n + m > max {
                    continue;
                }
                for i in 0..m {
                    add!(tmp[i] as usize);
                }
            } else {
                add!(best);
            }
            added = true;
            break;
        }
        if !added {
            break;
        }
    }
    if (n == n0 || n < 2) && !(max == 1 && rid == 0) {
        RSTAT[5] += 1;
        return;
    }
    j.nk = n;
    j.np = 5;
    j.nloc = 5;
    j.rid = NEXT_RID;
    NEXT_RID += 1;
    let (mut blocks, mut global) = (0, 0);
    for k in 0..n {
        let (b, g) = analyse(&mut j, k);
        blocks += b;
        if RMODE & 4 != 0 {
            global |= g;
        }
        (*reg(j.pg[k].slot as usize)).tries += 1;
    }
    if blocks == 0 || blocks > 60000 || !build(&mut j, blocks, global) {
        RSTAT[4] += 1;
        return;
    }
    let (start, len) = j.assemble(true);
    if crate::jit(start, len, SLOT_BASE + j.pg[0].slot as u32) == 0 {
        RSTAT[4] += 1;
        return;
    }
    RSTAT[1] += 1;
    RSTAT[2] += n as u32;
    RSTAT[3] += len;
    MODULES += 1;
    MODULE_BYTES += len;
    for k in 0..n {
        mark(&j, k);
        let r = reg(j.pg[k].slot as usize);
        (*r).rid = j.rid;
        (*r).gk = (k << 10) as u16;
    }
}

/// Runs the module of a page at the pc, and then the modules of the pages where they
/// leave to, as long as that is the entry of a block and nothing else is to do.
#[inline(never)]
pub unsafe fn run_modules(r: *mut crate::Regs, mut slot: usize, mut left: i32) -> i32 {
    let tlb = mmu::XTLB;
    let mut pc = (*r).pc;
    loop {
        let f: extern "C" fn(*mut crate::Regs, u32, i32, u64) -> i32 = core::mem::transmute(SLOT_BASE as usize + slot);
        let before = left;
        left = f(r, (pc as u32 & 0xffc) >> 2, left, 0);
        if left < -(BAILED as i32 / 2) {
            left += BAILED as i32;
            BAIL = 1;
        }
        STAT[0] += 1;
        STAT[2] += (before - left) as u64;
        if WANT != 0 {
            let w = WANT;
            WANT = 0;
            sample(w, (*r).pc);
        }
        if BAIL != 0 || left <= 0 || crate::INFO.pending != 0 {
            if cfg!(feature = "dbg") {
                RSTAT[if BAIL != 0 { 7 } else if left <= 0 { 6 } else { 5 }] += 1;
            }
            return left;
        }
        pc = (*r).pc;
        let e = tlb.add((pc >> 12) as usize & mmu::XTLB_MASK);
        if (*e).x != pc >> 12 || pc & 3 != 0 {
            return left;
        }
        let host = (pc as u32 & !0xfff).wrapping_add((*e).addend);
        let mut s = (*e).pad as usize;
        if s == 0 || (*pages::meta(s - 1)).key != host + 1 {
            s = pages::get(host) + 1;
            (*e).pad = s as u32;
        }
        slot = s - 1;
        if *pages::ops(slot).add((pc as usize & 0xffc) >> 2) != Op::Jit as u16 {
            return left;
        }
        if (*pages::meta(slot)).flags & PAGE_FP != 0 && (*r).fpcr != 0 {
            return left;
        }
    }
}
