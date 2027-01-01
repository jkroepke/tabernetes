# AGENTS.md of a64-cpu

Notes for agents and humans who change the CPU of the pods: the design in detail, the rules, and
what was tried and dropped. How to measure and all numbers are in [BENCH.md](BENCH.md). [The VM](../../docs/The%20VM.md#the-cpu)
says what this is and how to build and test it; the notes about the kernel around it are in
[`../AGENTS.md`](../AGENTS.md), the rules of the repository in the AGENTS.md at its root. Read the
part that you are about to change or measure before you start, and add what you learn to it in the
same pull request.

## Design

- **One memory.** The module imports `env.memory`. Its statics and stack are in
  [64 KiB, 1 MiB), its tables at fixed addresses up to 16 MiB (`src/layout.rs`), and the
  decoded instructions in 32 MiB that the host has behind the RAM (`a64_tables`, before the
  kernel starts); it never grows the memory. Those 32 MiB are addresses, not memory: a page
  of code that runs takes 8 KiB of them.
- **Registers stay with the kernel**: `a64_run()` copies the 800 bytes to the lowest
  addresses of the memory and back at its end, so the interpreter and the modules know the
  address of each register. The flags, the pointer to the TLB and what else each module needs
  come right behind them: an address below 4096 is part of the load on Arm, any other one
  is an instruction or two of its own (compiled pages have about a fifth fewer Arm
  instructions with it). A JIT module keeps the registers in locals from block to block, and
  stores them where something reads them in memory: see "Registers stay in locals".
- **TLB** (`src/mmu.rs`): 13 address spaces keep their TLB over a switch, on each CPU
  ("Programs with several processes"). The data TLB has
  16384 entries of 32 bytes, indexed by the low bits of the page number (a hash of it was
  a multiplication at every access of a module; the kernel puts stack, heap and mappings
  at random pages, so they rarely share entries). One tag per kind of
  access; the check is one compare, `tag == (va + size - 1) >> 12`, which also fails for
  an access that crosses a page, a tagged address and the first write to a clean page.
  Code has a TLB of its own (1024 entries), which also holds the slot of the page.
- **Pages of code** (`src/pages.rs`): 4080 slots by physical page, shared by all address
  spaces. A slot holds 8 bytes per instruction (the prepared operation, 0 = not decoded
  yet), a byte per instruction that says if a jump went there, and a counter. When all slots
  are used, the pages without a module that are not half way to one are freed (a large
  program runs most of its pages a few times at its start); everything is dropped only
  if that frees less than a quarter. `a64_code_changed()` and `IC IVAU` drop the slot
  and its module if an instruction in the range was decoded (a module has only
  instructions that ran); nothing tracks writes. A JIT in the program (V8 of node) fills
  its pages function by function and flushes each one: that drops nothing.
- **Interpreter**, in two parts. `src/interp.rs` has the reference: `exec::<K>` is one
  instruction of kind K (a const generic, so every kind is a function), the fields are read
  from the instruction word, and `run` calls it through a table. `src/hot.rs` has the loop
  that runs 99.7 % of the instructions of the interpreter. An instruction is decoded at its
  first run, with the ones up to the next jump, into an operation of 8 bytes: a kind and the
  operands as the loop needs them (a register as its address, an immediate with its sign,
  both shifts of a bit field, a condition as a mask). What is rare, or needs a call, is the
  kind Table: `hot` returns, and the handler runs it. `kinds!` lists the operations with
  their formats. The rules for the loop, each one measured (twelfth session):
  - One function without a call and with few values: the operation, the budget, the two
    operands of the last comparison and the TLB. All of them come from fixed addresses and
    go back there, not through parameters. The pc and the number of instructions follow from
    the address of the operation.
  - What it uses all the time has to fit into 32 KB of machine code, the instruction cache of
    x86 processors. So what operations have in common is there once: moves, constants,
    addresses and additions are one operation (`Ax`: a = b + imm, where b may be XZR or the
    page), the conditions are one mask over three facts.
  - The next kind is read before the jump to the current one.
  - Up to four operations that often follow each other are one step: `src/seqs.rs` has the
    list, `join` puts the kind of the longest one that fits into the first of them. The others
    keep their own operation, so a jump may go to any of them.
  - The flags are the operands of the last comparison, in `FLAGS`, as in the modules.
  `hot` stays inside for a jump to another page when the TLB for code has that page. It
  returns for everything else with a reason (`R_*`), and `turns` goes on: the way from the
  interpreter into a module and back, which programs go every few hundred instructions.
  `run` does the rest (the end of the budget, a page that is not in the TLB, one instruction
  by its handler, a single step). Faults are precise: nothing is written before the last
  check of an instruction, and in `hot` a check that fails just returns 0.
- **JIT** (`src/jit.rs`): once the interpreter ran so many instructions of a page that a module is worth
  [its price](#the-price-of-a-module-2026-12-27) (counted by samples: every 1024 instructions, the
  page that runs gets them all) the page becomes one Wasm module with one function `f(tlb, pc, budget, depth, block)`: a
  `br_table` over its blocks, then the blocks in the order of the page. A block that only jumps forward of the page
  reach, or the block before it, is not in that table, and has no code that loads its registers (`Flow::entry`). The number of the
  block that an instruction starts comes out of a map in memory, a byte per instruction
  (`BLOCK_MAPS`, 1024 maps; modules with the same blocks share one, and a module with more
  than 255 of them or without a free map has a table over all instructions between its first
  and its last block, as every module had until the tenth session; `a64_jit_config(5, 0)`).
  A module does not read its map: who enters it hands over the number (`number` in `src/jit.rs`), and its own
  jumps and returns have it as a constant. An address without a block has a number without one (in a map how many entries there are), and
  the interpreter goes on there.
  The maps lie between the cells and the buffer of the JIT, and they belong to the modules.
  It did not at first, and a program that changed FPCR 16000 times jumped to wrong blocks
  (the test `gens` of `prog.c`). Only blocks that start at an instruction the interpreter entered, or that a
  direct branch from one reaches, are compiled. At a quarter of the price the page forgets
  what ran in it, so the module has what still runs after that: code that ran once (the
  start of a program) is not in it. A conditional branch does not end a block: its taken
  side is an `if` in the block, so a block has one entry and many exits. A register is
  read from memory at its first use, not where a module or a block begins: most visits of a module
  are ~30 instructions. It stays in its local for the later blocks of the page, and is stored only
  where something may read it in memory (see "Registers stay in locals"). A block that jumps to its
  own start is a Wasm loop with its registers loaded before it. NZCV is not computed: the instruction that sets the flags leaves its
  operands and its kind in locals and the condition is compiled from them (`b.lt` after
  `cmp` is one signed compare). They stay there for a later block of the page, if all jumps to it
  bring the same kind. Where the module ends, or they differ, and something may still read the flags
  (known from the code of the page), the kind and the operands go to `FLAGS` in memory,
  and whoever needs the four bits builds them. The same before an instruction that may
  leave to the interpreter (a load, a store, a helper): the flags are stored only when
  something may read them later, and everything outside the module counts as a reader. So
  at a fault of a load between two instructions that set the flags (`cmp`, `ldr`, `cmp`),
  the state that the kernel saves has the flags of an earlier instruction, with the
  interpreter it has those of the first `cmp`. The program cannot tell after it resumes;
  a signal handler that reads PSTATE from its context, ptrace and a core dump can. In every
  release since v1.30.0, on purpose: storing them before every access is the cost that
  this saves. `test/run.test.mjs` has both cases. A jump to a later block of the page is a
  `br`, only a jump back goes through the `br_table`. A memory access is the one compare
  of the TLB and a load; the loads and stores of a block through one base register with
  constant offsets (the register pairs of a function entry) are checked once, as one
  access of all their bytes (up to 256 bytes from the stack pointer, 48 from another
  register, because such a group leaves the module when it crosses a page and its parts
  would not). A miss, and anything the JIT does not compile, is a bail: the module
  returns, and the interpreter runs that one instruction and goes on to the next entry of
  a module (when that instruction is an entry itself, the one behind it becomes an entry,
  so that a module goes on there). Jumps back check the budget.
- **Small functions in the place of their call**: a BL or BLR whose target is at most 8
  instructions without a jump and a `RET x30` (the resolver of a TLS descriptor, a
  getter) is compiled as these instructions; `a64_jit_config(4, n)` takes shorter ones only,
  0 turns it off. The target of a BL is read through the TLB of code when the page is compiled; for a
  BLR the interpreter notes where each call went the last time (`jit::CALLS`). Code of
  another page is behind a cell of its own, which holds the address xor `LEAF_XGEN` xor a
  number made of the instructions: `inline_helper` compares the instructions at the
  address with the ones that the module has (the number alone is not enough, see
  "A function in the place of its call that changes")
  and fills it, a change of that page (`PAGE_INL`) gives both a new number, and
  a call that goes to other functions 64 times is a call from then on. A bail inside makes
  the interpreter run the call and the function again, so `leaf` takes only functions
  where that gives the same: nothing that they (or the BLR) read is written before an
  instruction that can bail, no store comes before one, X30 is not used.
- **A stub of the PLT is such a function, too** (2026-12-29): a few instructions that end with `BR x16` or `BR x17`.
  Each call of a function in another library goes through one, so a program entered two modules for one call, and
  the stubs of all functions share a page. Now the call has the stub in its place and goes to the function
  itself, with a cell of its own. Only for a BL: what comes back is the return of this call.
- **Calls between modules**: a module calls the module of the next page itself, with the
  pc, the budget, the depth and the number of the block as parameters. A jump is a tail call
  (`return_call_indirect`), a call of the program (BL, BLR, also inside the page) is a
  call of the module of its target up to 32 deep, and RET returns from the module; the
  caller goes on if the pc is the instruction after its call, else it returns too.
  Deeper calls are jumps and are counted, so that their returns are jumps as well. Which
  module that is says a cell of the exit: the address where it went the last time, the
  slot of its module and the number of the block there. The address is stored xor the number of the state of the address
  space (`mmu::XGEN`, which processes with the same code can share: "Processes that share their jumps"); a flush of a page with cells, a change of a page with a module, a new module for a page
  that has one (its blocks have other numbers) and a change of FPCR give the state a new number, so one compare is the check
  of all of it. The number is a random one of 64 bits, because a program can jump to any 64 bits: until
  2026-12-28 it was a small one in the bits 48 and up, `n << 48` fitted an empty cell, and any
  program could end its machine that way. A look at those bits at every exit closed that as
  well, and made a jump between two modules slower (120 million of them, Node.js in the cloud,
  median of 6: 667 -> 828 ms); the random number costs nothing there. A cell that does not fit
  looks into `TARGETS`, a table of copies of cells by the address of the target, which all exits share, and copies the entry
  (since 2026-12-30). Only then it calls `find_helper`, which looks into the code TLB and fills both. The
  modules are in a table of their own with a fixed size whose entries are typed function
  references that are never null (`../host/jit.ts`), so the engine does not check the
  type (V8 still compares the bounds). A module has the code of its exits once, not at every exit. A
  bail takes 2^30 off the budget that the module returns, so no module reads a flag for
  it. When there is no module, or on a host without tail calls (a probe at
  `a64_init()`), the module returns to `turns`.
  Safari 27.0 to 27.2 has tail calls, but on an iPhone or an iPad the page ends without an error at one that
  goes into another instance ([WebKit bug 325447](https://bugs.webkit.org/show_bug.cgi?id=325447); 27.2.1 has it and 27.3 not, says
  [its duplicate](https://bugs.webkit.org/show_bug.cgi?id=330158)). `tailCalls()` of `../host/jit.ts` knows these versions, and `jit()`
  says it with bit 1 of its answer: then only calls go from module to module, and a jump returns to `turns`
  (2026-12-28, not tried on a device). A program that does nothing but jump from page to page took 69 ms with tail
  calls, 163 without them, and 234 when calls return as well (Node.js in the cloud, median of 5).
- **Crypto** (`src/jit_crypto.rs`): AES, PMULL, SHA1, SHA2 and SHA512 have code of their own in a
  module, see "Code for the crypto instructions".
- **The rest of FP and AdvSIMD that programs use** (`src/jit_simd.rs`): see "Code for the vector
  instructions of numeric code".
- **What the JIT leaves to the interpreter's code**: MRS (not of NZCV, FPCR and FPSR),
  MSR of FPSR and every FP and AdvSIMD instruction without code in the JIT call the
  function of the interpreter through the table (`helper`). FP in a module is the
  arithmetic of Wasm with a check that the result is finite (else bail: NaNs, infinities
  and flags are the work of the soft float), and only while FPCR rounds to nearest. Several of them
  share a check, see "Floats: one check for many instructions". Flush to zero
  has code of its own, see "Halves, and flush to zero". FMADD and FMLA use
  relaxed SIMD `madd` if a probe at `a64_init()` shows that it is fused, else they bail.
- **Floating point** (`src/fp.rs`): a soft float for half, single and double precision
  with the semantics of Arm (NaN propagation, default NaN, flush to zero, the rounding
  modes, FPSR). Fast paths on the arithmetic of Wasm for round to nearest with a finite
  result; FMADD of floats through a double with a rounding to odd, of doubles through an
  exact product and sum.

## What is there

ARMv8.0-A at EL0 with AdvSIMD, and CRC32, AES, PMULL, SHA1, SHA2, SHA512, LSE atomics, RDM,
DotProd, FP16, LRCPC (and LDAPUR), JSCVT, FCMA. The hwcaps and the ID registers say exactly
that, but for FP16: it works, and programs are not told, because they are faster with singles.

Not there or different:

- FPSR: IXC (inexact), UFC and IDC are not set on the fast paths and in JIT code; IOC,
  DZC, OFC and QC are right. No trapped FP exceptions, no alternative half precision.
- A store that is not exclusive leaves the mark of an exclusive load, also to the marked
  address and also STLR, in the interpreter as in a module (the architecture leaves it to
  the implementation whether such a store clears the mark of the same CPU).
- No alignment check of SP, of LDAR/STLR and of the LSE atomics. DC CVAC, CVAU, CVAP and CIVAC
  do nothing, also for an address that is not mapped. IC IVAU faults there like a load, as on
  hardware: .NET maps its code twice, and a new mapping has no page table entry yet when .NET
  announces the code in it. Until 2026-12-28 the instruction did nothing then, and the
  program ran what had been in the page before: a program that loads and unloads assemblies
  crashed in 7 of 18 runs.
- The JIT does not compile: SVC, MSR (but FPSR), MRS of NZCV, exclusive pairs, CASP and
  the signed and unsigned maximum and minimum of the LSE atomics. FP16 arithmetic of scalars,
  PMULL of bytes, CLZ and CLS of vectors, SUQADD and USQADD, URECPE and URSQRTE, shifts by a register with a
  count per element (but for the ones of 32 bits), and the other rare FP and AdvSIMD instructions without code are a call
  of the interpreter's function (15-150 ns), which is fine for one of them in a function but not for a loop of them. A block ends before an instruction that is not compiled and the interpreter
  runs it and what follows up to the next entry of a block, so one of them in a loop
  costs far more than itself: the busybox gzip of Alpine spent a tenth of its time around
  `ldr h`, `uqsub h` and `str h`, the string functions of glibc around LD1, CMEQ with
  zero, SHRN, UMAXP and BIT. `JITSTAT=2` of `../test/pod-bench.mjs`
  (`a64_jit_stat(1000..)`) lists the instructions that a run did not compile.
- One module per page: a call of a function in another page is a call through the table of
  the modules. busybox runs 18-40 instructions per call.
- SVE, SME, PAC and BTI (NOPs), MTE, MOPS, SHA3, SM3 and SM4: no.
  Newer extensions bring nothing for the images, see "Newer extensions of Arm".

## Tests

- `test/run.test.mjs`: `prog` (integer, memory, FP, signals of faults) and busybox
  (sh, sha256sum, gzip, AWK, ...) under the JavaScript kernel, interpreter and JIT.
  `prog leaf` calls small functions that the JIT compiles in the place of their call:
  through BL and BLR, in the same and in another page, with loads and stores that miss
  the TLB, and with ones that must stay calls.
  `prog stale` replaces such a function while the module with its call runs: written with
  IC IVAU or with a new mapping, by a function with the same number in the JIT and by another,
  behind a BLR and behind a BL.
  `prog undef` runs words that are no instruction; each one must be a SIGILL. `prog tag`
  branches to a pointer with a tag and uses exclusives through one.
- `test/difftest.mjs`: random instructions of 89 classes with random and special
  operands; `test/difftest.c` is one static binary that runs each case and prints the
  registers, flags, FPSR and memory, under `qemu-aarch64` (8.2, `-cpu cortex-a76`, or
  neoverse-v1 for JSCVT, FCMA and LDAPUR) or on real hardware (`--emit`, `--ref`). Last full
  runs: interpreter 174000 cases (2000 per class, seed 11), forced JIT 60900 (700 per
  class, seed 101), FMADD 20000: no difference. `test/difftest.ref` has 30 cases per
  class for `node --test`, with the interpreter and with every case forced through the
  JIT. Left out of the generator, because QEMU 8.2 differs from the Arm pseudocode
  there: the scalar half precision FCVTZ with a fixed point, flags of FCMLA by element
  on half precision with Q=0, FJCVTZS of a denormal with FZ.
- `test/fuzz.mjs`: random programs of random instructions, with jumps, calls, loops, faults and
  pieces of the code of busybox in them. Each one runs in ten ways: one instruction at a
  time, the handlers alone, `hot` without sequences, `hot`, only modules, modules without windows, both with a low
  limit, and two of these with budgets of 1 to 200 instructions. All must end with the same
  registers, flags and memory and have the same faults at the same places, with the same registers there.
  `--floats 90 --steps 3000` computes with floats most of the time, `--flush 1` with flush to zero, and `--far 150 --steps 4000`
  calls functions in 48 other pages, which call and jump on through a table. After a change of
  `hot.rs`, `interp.rs` or `jit.rs`: `node test/fuzz.mjs --seed 1 --count 20`. `node --test` runs
  eight programs.
- `test/jumps.mjs`: small functions at random addresses that jump to and call each other, while a kernel maps other pages, takes pages
  away, writes code, changes the address space and FPCR, and flushes. It is for the cells of the exits: `node test/jumps.mjs --count 20` after a change
  of them, of `XGEN` or of `flush_range`. It finds each of four planted bugs (no number of the address space in `TARGETS`, a flush or a change of FPCR that keeps
  the cells, a compare of 32 bits), and `run.test.mjs` only one.
- `test/ops.mjs [--n 3] [--only regex] [--browser] [build ...]`: ns per instruction for each group of vector and
  float instructions (`test/ops.S`), one column per build. For a new group, add a line there first. With `--loops`: ns
  per call of inner loops as programs have them (`test/loops.c`). An instruction can be fast in a row of itself and slow there.
- Real hardware (Linux on an M1, 2 x 174000 cases, seeds 11 and 2024): 98.3 % the same. The
  rest is what this CPU does not have on purpose or what no compiler emits: extensions that
  HWCAP does not report (pointer authentication hints, LDAPUR/STLUR, LDLAR/STLLR, FMLAL,
  FRINT64), the alignment check of SP as a base register (SA0; here an unaligned SP just
  works), and exclusives with reserved fields.

## What was tried

One line for each idea, so that nobody builds it again without a new reason. "Session" is the name of a section in
[BENCH.md](BENCH.md), which has all numbers and how they were measured. Many ideas that save instructions or bails gained
nothing. What the numbers say together:

- **The modules are bound by the number of host instructions**, about 9 for each instruction of the program: one more at
  every TLB check costs ~1.3 % of the main thread (ninth and tenth session). Instructions on the way of every access count most.
- **A bail is cheap** on an M4: Java lost 95 % of its bails with another TLB index and did not get faster (third run).
- **More Wasm costs more than it saves**, because V8 compiles it again: lower thresholds, larger modules and copies of code all
  lose there.
- **The order of the code decides which registers V8 takes.** A few moves at each jump back cost CoreMark 7 %, and the Wasm did not
  show them. d8 of the V8 of Chrome under QEMU does, also for Arm: "What V8 makes of a module" in BENCH.md.
- A call of a module and its return cost ~110 x86 instructions, 18 ns on a Ryzen and 1.6 ns on an M1.

Kept, and why it is so:

| What | Gain | Session |
| --- | --- | --- |
| Lazy flags, one TLB check for a group of accesses, code for the vector instructions of glibc | glibc tools 1567 -> 1027 ms | Steps of the JIT |
| 4096 slots of code, only cold pages are freed | npm 5.0 -> 4.4 s | Steps of the JIT |
| Calls between modules as Wasm calls, their target in a cell at a constant address | a call and return 1416 -> 818 ms | fifth |
| The address of a cell comes from the instruction, not from the order of the pages | V8 finds the code of the next pod again | fifth |
| Less code per exit | first start of PostgreSQL 16.5 -> 11.4 s | sixth |
| Small functions in the place of their call | Python -7 to -15 % on x86, nothing on an M1 | eighth |
| CRC32 with 8 tables in the module | 268 -> 1108 MB/s | CRC32 |
| The table at the top of a module has an entry per block | glibc tools 1597 -> 1469 ms, less CPU | tenth |
| A table of the last targets of all exits, for an exit that goes somewhere else than the last time | Python loops +7 %, SQLite +4 % (M4) | What warm programs pay for |
| Address checks of 10 instructions on Arm, not 12 | WordPress, Node.js and compiling in Python +3 % (M4) | What warm programs pay for |
| The TLBs and jump cells of 13 processes, not of 4 | PostgreSQL with 4 clients +16 % | Programs with several processes |
| No place in the dispatch for blocks that only jumps forward of their page reach | SQLite, nginx, Node.js and PostgreSQL writes +2 to +4 %, CPU time of starts -3 % (M4) | What V8 makes of a module |
| After a call, a module reads the memory and `PBASE` before `SITE` | CoreMark -7 % -> +1.6 % with the line above (M4) | What V8 makes of a module |
| An instruction that is no entry takes the mark of a bail back | a shell script 1302 -> 1213 ms | eleventh |
| 64 tries for a block map, not 8 | none of 954 modules of MySQL without one, before 48 | eleventh |

Tried or counted, and dropped:

| Idea | Result | Session |
| --- | --- | --- |
| Several pages in one function (regions) | Python 3.4 -> 4.3 s with 4 pages: TurboFan needs more than linear time | Regions |
| Several functions per page | less CPU in Node.js, none in Chromium, the main thread is slower | ninth, tenth |
| Calls or jumps of modules at the place of the call | 2-3 % of Python for 3-4 % more CPU, nothing for a first pod | ninth |
| Threaded code, a tail call per kind of instruction | 9.5 instead of 6.5 ns per instruction | fifth |
| Flags or the pc handed over between modules another way | noise | fourth |
| Lower thresholds for large programs | npm with 2000 jumps 4.8 -> 7.1 s | third, eighth |
| Only the blocks that ran often in a module | 12-20 % less code, three times the exits | eighth |
| The next kinds read ahead in the old interpreter | Python 8470 -> 8930 ms | tenth |
| `wasm-opt`, partial inlining | noise | tenth, second run |
| A profile-guided build (PGO) of the Rust code | nothing beyond the noise on an M4, also not with one of the kernel; 14 % larger | A profile-guided build |
| Branch hints, in the modules and in the Rust build | noise | eleventh |
| Multi-value results, registers in mutable globals | noise, and slower | eleventh |
| A direct segment instead of the TLB check | bound ~10 % of Python, needs other memory management in the kernel; not built | tenth |
| Useless stores of registers, more groups for one check | bound under 1 %; not built | eleventh |
| A second way for the code TLB, cell groups per module, another index of the BLR cache | counts too small; not built | second review |
| No second lookup after one that failed | noise | second review |
| A TLB index with the bits above folded in | a shell script +6 %, Python +4 % | third run |
| What a module leaves to the interpreter goes on without a return of all callers | nginx +8 %, starts of Python, PostgreSQL and WordPress 2 % later, CPU time +2 % (M4) | Servers under load |
| A cache of 4096 targets in `find_helper` | PostgreSQL -4 % (M4) | Servers under load |
| Loads of constants beside the code in the loop of the interpreter | WordPress -1.3 %, Node.js 0 to 3 % (M4) | Servers under load |
| A cell for each target of an exit | nginx, Node.js and WordPress -4 to -8 %, SQLite -13 % (M4) | Servers under load |
| Calls or jumps of modules at the place of the call, again, for hot pages only | calls 0 to 1.4 %, jumps through a register -3 % (Lua, M4) | What warm programs pay for |
| One check for a load and a store through the same register | 0.2 to 0.8 % fewer instructions | What warm programs pay for |
| Empty space between the compiled pages, so that they share fewer sets of the instruction cache | nothing on the M4 | What warm programs pay for |
| A loop of several blocks as a loop of Wasm, without the dispatch | bound ~5 % of CoreMark, under 0.5 % of real programs; not built | What V8 makes of a module |
| An exit of its own for the end of the budget, so that `SITE` is not alive in a loop | noise in the number of instructions | What V8 makes of a module |
| A TLB entry in one word, 8 instead of 9 Arm instructions for a check | SQLite and a Python loop -3 % (M4) | Less code in compiled pages |
| Groups of accesses that go on in later blocks and through copies of the register | 0.5 % fewer instructions for 250 lines | Less code in compiled pages |
| A group on the stack split where it crossed a page 8192 times, page compiled at once | up to +14 % in the cloud, SQLite -11 % on the M4 | Less code in compiled pages |
| A join that compiles only a part of its pages again | up to a third fewer compiles, but 13 to 58 % fewer direct calls in SQLite (counted) | Cheaper joins |
| A call inside a page as a jump inside the module | bound 2 % for nginx, nothing for SQLite and Lua (counted) | Cheaper joins |
| Every sample of `ahead::sample` counts, also without a valid `tag` | Node.js loses 13 % of them, PostgreSQL and WordPress 4 to 5 %, but in pages that run little (counted) | Six ideas for joins |
| Vector accesses in the groups with one check | 0.1 % of the time, nginx 0.3 % (counted) | Six ideas for joins |
| A comparison instead of the table for a page with one target | at most 0.012 of 4 direct calls per 100 instructions (counted) | Six ideas for joins |
| Own targets for calls and jumps of a joined page, or 64 instead of 16 | WordPress 6 % less compile time, or about 0.6 % faster; the others less (counted) | Six ideas for joins |
| Pods share a joined module | no two joins had the same pages (counted) | Six ideas for joins |
| The price of a join by its bytes | a better estimate, but it moves a join only, some 15 ms once (calculated) | Six ideas for joins |
| No first pass of `make` for simple instructions such as MOV and ADD | all of the first pass is 4 % of the compile time, these are 2 %: under 0.1 % of the CPU time of a WordPress start (counted) | none |
| What is left of a join ends with its pod | at most 0.15 s of the other thread, once, and only for a pod that ends during its join (calculated) | none |
| Smaller or no groups of accesses through SP | fewer bails, pods 1-3 % slower | third run |
| A group split where it keeps crossing a page | nothing faster, Python +7 % with a compile at once | fifth review |
| A page compiled again when one missing entry gets hot | PostgreSQL -2 %, Python +1-2 % and more CPU | fourth run |
| Fewer pairs in the old interpreter, or two more | noise; without any pair Node.js +7 % | fourth run |
| SHA3, MOPS and other newer extensions | the programs do not use them, or below the noise | Newer extensions |

Rules that came out of it:

- An indirect jump inside a page counts as a jump into the page and marks its target. Calls inside a page have to be calls of
  the module: with a `br` for them, a function that jumps on to another page returned to the wrong module.
- Declare only the locals that are used: the baseline compiler of V8 makes code for all of them.
- An interpreted vector instruction counts more for the compile of its page (`SIMD_HEAT` in `src/interp.rs`), because vector
  code has long blocks: without it, ChaCha20 ran at ~20 MB/s for the first second.
- The interpreter and the modules must agree where the architecture leaves a choice, because a loop that starts in the one goes on
  in the other: STLR between LDXR and STXR keeps the mark in both. FNMADD and FNMSUB negate the operands, not the
  result: an exact zero had the wrong sign in a module.

## A function in the place of its call that changes (2026-12-26)

Found in a review. A module that has a small function of another page in the place
of its call asked `inline_helper` whether the address still has that function, and the
helper compared one number of 27 bits made of the instructions (`leaf_hash`). Two functions
can have the same number: `mov w0, #4449; ret` and `mov w0, #13378; ret` do (ten pairs among
the 65536 functions of that shape). When a program replaced the
one by the other, written with IC IVAU or with a new mapping at the address, the module went
on with the old one: 4449 came back instead of 13378, from the second call on. In every
release since v1.30.0. The pair of the report is `movz x0, #127; add x0, x0, #1; ret` and the
same with `#26490`, called through BL: 128 came back instead of 26491.

Now the helper compares the instructions themselves. The module has them: before it asks, it writes them to
`LEAF_AT`, so the path of a call that fits its cell did not change. Until 2026-12-29 they were in a list of
the machine (2048 places, 8192 for several CPUs), and a module passed the place. With the stubs of the PLT
that list was too short: WordPress alone has 761 functions, and from the 16th of 26 programs with 400 stubs
each on, no call was compiled as its target any more. A place that had another function also made the module of
another machine useless here.

Two calls that share a cell (modules share a group of cells by chance) could still take the
address of the other for theirs when the two addresses differ by exactly the xor of the two
numbers. A program that looks for such a pair got a wrong result (2026-12-28). The number has 64 bits now
(`leaf_mark`), so by accident this does not happen, and a program that wants it only fools itself. A second field in the
cell would close it for one load and one compare more at every such call; not done. An exit took such a cell for
its own, too, when a program jumped to the odd address that fitted: the cells of calls have a random number of
their own now (`mmu::LEAF_XGEN`).

## An input denormal beside a NaN, words that are no instruction, pointers with a tag (2026-12-26)

Four findings of a hunt for bugs with random words, bit flips and probes against
`qemu-aarch64` 8.2 (`-cpu max` and `cortex-a76`), all in every release since v1.30.0. None
gave ordinary code a wrong result:

- With FPCR.FZ, a denormal operand sets FPSR.IDC, also when the other operand is a NaN:
  the pseudocode unpacks both operands before it looks for NaNs. `nans2` and `compare` of
  `fp.rs` returned at the NaN, before `unpack`. `flushed` sets the flag there, for single
  and double (half precision has no IDC with FZ16). `prog fp` checks FADD and FCMP(E).
- 19 words ran as an instruction of their neighbourhood instead of a SIGILL: the group of
  the exclusives, LDAR and CAS with bit 24 (`4900058e`), AdvSIMD shifts by immediate with
  bit 23, vector and scalar (`0f9e05b4`, `5f947480`), SHA with three registers and a size
  (`5e4b02b4`; the JIT had the same mask), SYSL (`d52b7435` ran DC ZVA) and SB
  (`d50330ff`, also with a CRm), which ID_AA64ISAR1 does not report. No compiler emits
  them. The checks are in `decode` and in `simd::exec`, so a module gets them too.
- BR, BLR and RET to a pointer with a tag in the top byte were a SIGSEGV. Linux has TBI0
  for code as well (TBID0 is 0), and the pc gets no tag. `exec_page` reports such a pc
  without a fault, and the loop of `run` takes the tag off: nothing on the way of a pc
  that the code TLB has.
- An exclusive store through the plain pointer after a load through the tagged one (or
  the other way round) always failed, so a retry loop of that shape never ended. The mark
  is compared without the top byte (`(EXCL ^ va) << 8 == 0`, in the interpreter and in a
  module).

`prog undef`, `prog tag` and the end of `prog fp` test them. Still different on purpose,
see "Not there or different": IXC, UFC and IDC of the fast paths (FCVTZS of a denormal
with FZ sets no IDC). Seen and left: MRS of the AArch32 ID registers (MVFR0, ID_PFR0) and
of CNTPCT_EL0 gives a value where QEMU's user mode raises SIGILL, and STXP after LDXR
succeeds, which the architecture allows.

## Fixed addresses (2026-12-26)

Joe turned the address randomization of the pods off. init sets `kernel.randomize_va_space` to
0 and `vm.legacy_va_layout` to 1 (`sysctls` in `init/init.c`), so it holds for every container
and for the real node of `join --here`, which starts with the same init.

The second one is there for the TLB. Without randomization the kernel puts the mappings
128 MiB below the top of the stack, twice the reach of the data TLB: the first page of the
stack and the data of the dynamic linker have the same entry, and so on downwards. With the
old layout of Linux the mappings start at a quarter of the address space and go up, so they
have the entries from 0 on and the stack the ones from the end down. With the mappings below the stack, Python had 2.00M
bails instead of 0.5M; now it has 492k, and the first pods take as long as with random addresses
([BENCH.md](BENCH.md#fixed-addresses-2026-12-26)).

- **A larger gap instead** (`stack_guard_gap=` of 152 MiB on the command line, so that the
  mappings start 160 MiB below the stack) has the same bails, but a program that raises its own
  stack limit (GCC does) gets no more than 8 MiB and a segmentation fault.
- The arenas of malloc for threads lie at multiples of 64 MiB, which is where the mappings
  start: a program that does nothing but malloc in four threads has 170k instead of 120k
  bails, for 471M instructions. MySQL with its many threads may have a little of that, too
  (one run).
- Another place for the mappings needs a kernel with another `MIN_GAP`.

## Another interpreter (2026-12-26, twelfth session)

Joe asked for other designs instead of small steps, measured on his PC (JOK-PC, a virtual machine with 2 cores of a Ryzen 9
5900X) and his M4. Together, a Node.js start went from 792 to 559 ms on the PC and from 321 to 272 ms on the M4
([BENCH.md](BENCH.md#another-interpreter-2026-12-26-twelfth-session)).

### What was found

- **The interpreter did not fit into the instruction cache of x86.** TurboFan made 147 KB of
  x86 code of its loop, and a program start used 67 KB of them (counted with callgrind). x86
  processors have 32 KB for it, the M4 has 192 KB. In a loop of up to 1024 instructions an
  interpreted instruction took 2.4-2.9 ns on the Ryzen, in one of 4096 and more 7.1-7.5 ns; in
  a pod 5-6 ns, against 1.9-2.5 ns on the M4. The proof: without any of the 160 pairs, which
  are worth 7 % of Node.js on the M4, pods start 5 % *faster* on the Ryzen (Node.js 804 -> 760
  ms).
- **What a module costs** there: 1-2 ms of the thread of the pod (the check of the bytes, the
  baseline compile at the first call, the code before it is optimised) and about 5 ms of CPU
  in all. TurboFan takes 0.3 ms per KB of module; three quarters of it are the register
  allocator and passes that every shape of the code has to pay.

### What was built

- **`src/hot.rs`**, see "Design": operations of 8 bytes instead of kinds of 2 bytes, and one
  small loop: 29 KB of x86 code, all of it. Operands decoded ahead were tried in the tenth
  session without a gain. They pay with a loop that stays in the cache, and because one
  operation can then stand for many instructions (a move, a constant, an address and an
  addition are all `Ax`).
- **Steps of up to four operations** (`src/seqs.rs`), 60 of them. A trace of the interpreted
  instructions of nginx, nginx:alpine, Java, Python, PostgreSQL and Redis gave the counts. The
  list was built one sequence at a time, each time the one that saves the most steps beside
  those that are there, with a limit per program so that none decides alone, and checked with
  Node.js and Apache, which had no say in it. It has no code of a program or a libc, only
  which kinds of instructions follow each other. A step does 1.5 instructions. With 120 and 200
  sequences there are fewer steps and no gain (Node.js 556 / 544 / 552 ms, on the M4 273 / 269 ms
  with 60 / 120). Tried again with 240: ["More steps in one"](#more-steps-in-one-2026-12-30-not-kept).
- **The registers at fixed low addresses**, with the flags and the pointer to the TLB, for the
  loop and the modules: Python 2989 -> 2925 ms, Node.js 711 -> 684 ms.
- **The addend first in an entry of the TLB**: an instruction less on Arm for each access.
- **A page is compiled after a number of instructions**, counted by samples, not after 30000
  jumps into it (about the same as 260000 instructions). With a faster interpreter a module has
  to run longer until it pays.
  This was 260000 instructions on an Arm host and 600000 elsewhere (`arm_host` in `src/jit.rs` knows the host by the sign
  of its NaN), until [the price of a module](#the-price-of-a-module-2026-12-27).

What it costs: a page of code that runs takes 9 KB of memory instead of 2 (a Node.js pod has about 1200 such pages, so 8 MB),
and the memory of a machine has 32 MB more addresses. In a loop of additions where each one waits for the one before, an
instruction takes 1.1 instead of 0.6 ns (M4).

### Rules for a loop that V8 compiles

Read in the machine code (`--print-wasm-code-function-index`) and measured:

- A value that comes as a parameter is extended to 64 bits at every use as an address, one that
  the loop loaded itself is not. So the state of `hot` is in the memory, at fixed addresses.
- One jump back, at the end. Every other one gets its own check of the stack, and V8 keeps
  fewer values in registers.
- The check of the stack and the bounds of the `br_table` stay in every step. About 12 values
  can be alive on x86 before some go to the stack.
- V8 does not fold the shift of an index into an address, so the operations have the numbers
  of the registers times 8.
- Conditions are `select`s of masks, not branches: a branch in an arm is one more that the host
  has to predict.
- LLVM merges the loads of different arms into one with an extension behind it, and it moves
  constants out of the loop. The comments in `hot.rs` say where the source is written against
  that.
- A Wasm load that is folded into a compare or an extension is emitted twice.

### Tried and dropped

Base -> with it, first pods, JOK-PC:

- A block as a list of calls of the handlers of the interpreter (context threading): 11-19 ns
  per instruction in a loop of 4096 instructions, the interpreter takes 7.
- A module per hot block instead of one per page: Node.js 787 -> 779 / 816 / 839 / 943 ms (for
  limits of 30000 / 10000 / 3000 / 1000 jumps), with other limits 794 -> 801-858 ms. With the
  new interpreter and only the hot blocks of a page in its module: 556 -> 613-659 ms.
- 4 and 16 pages in one module: Node.js 834 -> 844 / 863 ms (CPU 3.82 -> 3.68 / 3.52 s).
- The Module of a page made on another thread, while the pod waits for it: the way there and back takes 0.44
  ms, making it on the thread of the pod 0.37 ms. A pod that goes on meanwhile gains:
  ["Another thread compiles"](#another-thread-compiles-2026-12-27).
- Other rules for the limit of a page (time windows, the size of the code, a second compile
  sooner): Python 3196 -> 3647 ms, 2828 -> 2876-3106 ms.
- Branch hints in the modules: Node.js 782 -> 789 ms, nginx 193 -> 195 ms.
- A stack of return addresses for RET: Python 3207 -> 3159-3219 ms.
- A copy of the frequent operations for each kind before them: nginx 173 -> 194 and 178 -> 191
  ms. Better predictions, more code.
- A smaller TLB for data, 16384 / 8192 / 4096 / 2048 entries: Node.js 670 / 671 / 679 / 678 ms.
- An operation read as one word of 64 bits, with its fields taken out by shifts: 10 % less Arm
  code in the loop, made for the M4. There 0-2 % (nginx 63 -> 62, Node.js 273 -> 272, Java 1048 ->
  1030 ms, Python and PostgreSQL the same), on the Ryzen Node.js 556 -> 627 ms.
- Memory that a pod will need written once at the prompt, so that the first pod finds it mapped:
  10 MB save 8 ms of nginx on JOK-PC, 64 MB nothing on the M4 (nginx 63 = 63, Node.js 272 -> 268
  ms). A first write of a page is only expensive in a virtual machine.
- `turns`, a shorter way between the interpreter and the modules: Node.js 639 -> 635 ms. Kept,
  because it is less code.
- A first module that only the baseline compiler of V8 sees was not built: simulated with the
  costs above it gives 2-12 % on the Ryzen and nothing on the M4.
- A faster decoder was not built: the decoding of an instruction at its first run is 3 % of an
  nginx or Node.js start.

`test/fuzz.mjs` came out of this session: random programs, run in eight ways.

## Code for the crypto instructions (2026-12-26)

An instruction of AES, SHA or PMULL was a call of the interpreter's function, ~15 ns for the work of
a nanosecond. Wasm has nothing like them, but the code for one fits into a module
(`src/jit_crypto.rs`). On an M4, AES-128-GCM went from 97 to 324 MB/s and SHA-256 from 160 to 387; the start of nginx did
not change ([BENCH.md](BENCH.md#code-for-the-crypto-instructions-2026-12-26)). The processor of the host has instructions
for AES, but Wasm has none for them, so a round stays about 30 vector instructions.

- **AES**: the S-box is an inversion in GF(2^8), and with nibbles of a tower field that is a few
  byte shuffles with tables of 16 bytes (`crypto::tables` computes them, the interpreter uses the same).
  AESE and the AESMC behind it are one step, with tables that have the result already multiplied. The
  tables are below address 4096, so a load of one is one instruction of Arm. `relaxed_swizzle` where
  the host has it: every index is below 16 or has bit 7, where it gives the same on every CPU.
- **Between two rounds** (2026-12-29) a state stays in the form that the S-box takes (`T_ENC_KEEP`), and the
  keys get that form once per block, or before the loop (`before_loop`). ShiftRows is part of the shuffles of
  MixColumns. On Arm, V8 makes the mask of a shuffle with constants out of about 10 instructions each time, unless
  it is a pattern that Arm has (`rev32`, `rev64`, `ext`, `zip`, `dup`), and there were three or four in a round. So a
  shuffle is one of those, or a swizzle with a table that is in a local for the whole block (`table`).
- **PMULL**: numbers with three empty bits between any two are multiplied as integers. Karatsuba, twice, makes 9
  multiplications of 16 for the low half, and 9 more with all bits in the other order for the high one. The products
  of GHASH are added before they are reduced: PMULL leaves 18 numbers (`L_SUM`), an EOR of two such sums adds them, and
  only what reads the sum in another way reduces it (`reduce`). A factor with up to four bits, the constant of the
  reduction, is a few shifts (`few_bits`). What could still pay on x86: tables for the key of GHASH; not built, about the same on Arm.
- **A register that is not in its local**: `Jit::kept` says in which form its value is, `make` makes the value of it. Every
  read goes through `usev`, `vstore` or `edge`, and these call it. So it runs in the middle of the code of any instruction, and has
  locals of its own (`MA`, `MW`, ...): with the ones of the other code it overwrote the first operand of SHADD, ST2 and more. A bail makes the values that it has to store in code of its
  own before it leaves, so the registers are right at each fault. To leave out the values that nothing reads after a fault
  would save 3 % of the instructions of the GCM loop; not done, because the fuzzer could not check the registers at faults any more.
- **Blocks with AES or PMULL have up to 240 instructions** (`LONG_BLOCK`), not 48: the loop of AES-GCM in OpenSSL has 175,
  and all that is kept ends with the block. A PMULL is about 760 bytes, and with eleven sums that wait each load has 6 KB, for its bail.
  So `BODY_LIMIT` is checked behind each instruction, not only behind a block: a page that is too large wrote over the memory
  behind the CPU (`test/crypto.test.mjs`).
- **SHA-1 and SHA-256**: the four rounds on 32-bit locals. Two things made more of it (SHA-256 157 ->
  252 -> 303 MB/s, Node.js): SHA256H and the SHA256H2 behind it do the same rounds, so with the move
  between them (`vcopy`) they are compiled once; and the words of the state stay in locals from
  one instruction to the next (`lanes`), because each round waits for the one before and the way
  through a vector costs a few cycles.
- **SHA-512**: the same on 64-bit locals, two rounds. It is reported now. SHA3 is not: OpenSSL does not use it here.
- **The products of GHASH computed together, not kept** (2026-12-29): PMULL kept only its factors, and all products of a sum were
  computed where the sum was read. The loop of AES-256-GCM went from 3295 to 2597 Arm instructions per 64 bytes, and got 9.6 % slower on
  the M4 (six tabs of each, no overlap). Probably the CPU does multiplications beside the shuffles of AES when they are spread over the
  loop. So do not count instructions there, measure.
- **Web Crypto is no way out** (2026-12-29): a call from a worker of Chrome takes 4 us, and 14 us for 16 KiB of AES-128-GCM
  (1200 MB/s, cloud), so it is fast enough. But it takes a whole message and answers later, and the CPU sees single rounds. It would
  need a profile of the functions of each library. The other way is a driver of the kernel, for programs with kernel TLS or `AF_ALG` only.
- Checks: `test/difftest.mjs --class '^(aes|sha2|sha3|sha512.*|v3diff)$'` against QEMU, and
  `crypto()` and `rounds()` of `test/fuzz.mjs` for the pairs, what stays in locals and faults between rounds
  (`--steps 3000 --rounds 60`: most of the program).
  `arm_host` decides one instruction of the code, so run the fuzzer with a build that has it fixed to `true`, too.
  `a64_jit_config(8, 0)` gives the
  calls back. Speed in a browser: the workload `crypto` of `../test/browser/run.cjs`.

## Code for the vector instructions of numeric code (2026-12-26)

After the crypto instructions: what else is a call of the interpreter's function (15-150 ns), or the
end of a block? In whole programs these are 0.25 % of the instructions of Node.js, 1 % of Java, 6.7 % of NumPy, and below
0.05 % of Python, PostgreSQL, MySQL and Redis ([BENCH.md](BENCH.md#code-for-the-vector-instructions-of-numeric-code-2026-12-26)).

A call costs as much as 50-200 other instructions, so 0.25 % is a lot. Now these have code: FP by element,
comparisons, minimum and maximum, FABS, FNEG, FABD, FSQRT, FADDP, FRINT*, all conversions between
floats and integers and between float sizes, FCCMP; narrowing with and without saturation, SQDMULH,
halving and rounding arithmetic, SSHL and USHL with the same count in all elements, SABA, the dot products,
the sums and extremes across a vector, integers in a D register, SMOV; LD1-LD4 and ST1-ST4 in every form; MRS of
FPCR and FPSR. After it, all six programs of the list make no more than 0.15M such calls (CLZ of Pillow).

On an M4, a NumPy program went from 13.0 to 2.8 s, Pillow from 9.0 to 6.3 s and Java from 2.1 to 1.6 s. nginx does not change.

- **Values that need the soft float.** A NaN, an infinity or a flag is still the work of the interpreter. Two
  ways there: `settle_finite` leaves the module (a bail), `settle` calls the interpreter's function in
  place. V8 keeps no value in a register over a call, even one that never happens: with calls everywhere, the
  matrix product took 20-30 % longer. With bails everywhere, comparisons over an array with NaNs took 3.0
  instead of 1.8 ms and `nanmax` 2.9 instead of 2.3 ms (Node.js, 3 runs in turns). So arithmetic bails, and minimum and maximum, rounding and
  conversions call: NaNs are normal data there. Comparisons do neither since 2026-12-28: only the flag IOC depends on a NaN.
- **FRECPE, FRSQRTE, FRECPS, FRSQRTS** (2026-12-28): the table of Arm is the exact result for the middle of an interval, rounded to 8 bits, so
  it is a division and a rounding here (`estimate`). Numbers whose result is no normal one, and zero, bail. A turn of a loop with
  one estimate and two steps, Node.js in the cloud, x86: 1/sqrt(x) of four floats 1144 -> 16 ns, 1/x of one 174 -> 12 ns. FSQRT and FDIV
  take 4 ns for the same, but programs for Arm use the estimates, because these are fast there. The lanes that a scalar does not
  use need a 1: x86 takes 50 ns for the inverse of a number that is nearly zero.
- LD3 and ST3 need two shuffles per register, the others are pairs of `interleaved`.
- No address of a table is in the code, so a module has the same bytes on every CPU.
- Checks: `test/difftest.mjs --jit force` against QEMU, 48 classes of FP and AdvSIMD, 1500 cases each with two seeds: no
  difference. `chain()` of `test/fuzz.mjs` runs them in a row on the same registers.
  `a64_jit_config(9, 0)` gives the calls back.

## Several CPUs (2026-12-26)

The feature `smp` makes the emulator for a machine with up to eight CPUs, which are instances in one
shared memory, each in a worker (`build-smp.sh`, `src/smp.rs`, `src/share.rs`; the kernel and the page
around it: ["Several CPUs"](../AGENTS.md#several-cpus-2026-12-26)). Without the feature, nothing of it is in the
module: a pod does not pay for it.

- **One module for all CPUs, made of the builds for two** (`anycpu.mjs`, 2026-12-27). Registers, statics and tables have
  constant addresses, and each CPU has 16 MiB of its own for them (`BASE` in `src/layout.rs`). So the builds for CPU 1 and
  2 differ only in numbers that are 16 MiB apart, and `anycpu.mjs` adds the base of the CPU to them, a constant that
  the module imports (`env.base`). It ends the build if there is any other difference.
  - **Never compare an address, or `BASE`, with a constant**: the compiler knows the answer for the build and leaves the
    question out, and both builds may agree on the wrong one. `smp::number()` hides the number of the CPU from it.
  - Before, each CPU had a build of its own, and the browser compiled the hot functions of the emulator once for each: with
    4 CPUs a fifth of the time that V8 spent on optimised code until a node was Ready. Node.js on 4 cloud cores,
    medians, wall time / CPU time, a build per CPU -> one module: nginx until HTTP 523 / 1005 -> 494 / 890 ms, 600
    pipelines of a shell 864 / 2480 -> 808 / 2290, a Python pool 4650 / 8420 -> 4681 / 8350 (4 CPUs). An address
    is one addition more now: with 1 CPU nginx took 399 / 635 -> 412 / 655 ms, and a loop that is only interpreted 6 %
    more. The CPU of a pod is still the build with constant addresses.
    Chrome on the M4, 6 rounds, medians: the first pod with 4 CPUs 430 / 1571 -> 419 / 1461 ms, four pods with 1200
    pipelines each at once 480 / 4015 -> 465 / 3895, the CPU time of a node until CoreDNS is Ready 12.9 -> 12.5 s, all
    lower in 5 or 6 of the 6 rounds. A busy shell, Node.js with 4 workers, a Python pool and an idle node: no
    difference.
  - LLVM can make such code by itself (`relocation-model=pic`), but that needs a core library that only a
    nightly Rust builds.
- **What a CPU caches goes on all of them before anyone goes on**: translations, and decoded or compiled
  code. `broadcast` puts a request into a queue of each CPU that can have it (`ASIDS`, `PAGES`: a bit for
  each address space and each page of code), and waits until it is done, or until that CPU runs no user
  code. A CPU looks at its queues before it runs user code and every 16384 instructions, and while it waits.
  There is a queue for translations and one for code: a CPU without user code does not empty them, and when
  one runs over, everything that it is about goes.
- **A wait that lasts naps** (the import `nap` of the host, after 10000 looks): the CPU that this one waits for is
  a thread of the browser, and it may need the core of this one.
- **Compiled pages are for all CPUs** (`src/share.rs`). The CPU that compiles a page leaves the bytes in a ring of 32 MiB,
  and another one makes an instance of them once it ran 4096 instructions of the page. V8 finds the compiled
  code again by the bytes. **So a module must have the same bytes on every CPU.** What is in the memory
  of one CPU (registers, flags, cells, the TLB, the table of CRC32) is addressed through the first parameter:
  `Jit::own(at)`, and `off(at)` as the offset of the access. What a module names by a constant is in the part that all of
  them share (`SHARE`: the maps of blocks). A new static that compiled code reads belongs into one of
  the two, else a CPU runs a module with the address of another one: `test/smp.test.mjs` compares the modules of all
  CPUs.
- **A page that changes** while another CPU compiles it or takes its module: `CHANGES` counts the changes of a
  page, and whoever made or took a module looks at the number again at the end. `share::changed` counts before
  and after it takes the module away: `take` could get the lock between the two and had the old module with the
  new number (2026-12-28; 110 of 9568 changes in a program that writes a function while another CPU takes its
  page, none of 9268 after it; the check `modules` of `../test/user/smptest.c`).
- **Say that you have it, a fence, then read the code.** The CPU that changes code writes it first and looks then who has
  it (`ran_on`). Whoever keeps something of the code marks that first and reads the code again behind a fence, as
  `hot::decoded` and `share::know` do. `inline_helper` marked its page (`PAGE_INL`) after it had compared the function: a
  change between the two reached nobody, and the CPU went on with the old function in the place of its call. That window is some
  nanoseconds: not seen in 1.3 million changes in Node.js, and at the first one when the CPU waits there for the change.
- **The order of memory.** A load or a store without an order is one of Wasm without an order. x86 keeps
  those in order, on an Arm computer they are what the program expects of one. LDAR, STLR, LDAPR, the
  exclusives and the LSE atomics are atomic accesses, which are sequentially consistent in Wasm; DMB, DSB and
  ISB are its fence. LDAPR is the same as LDAR, so stronger than it has to be. LDAPUR, STLUR, LDAR and STLR
  that are not aligned get a fence beside them (`smp::load`, `smp::store`).
- **Exclusives.** STXR is a compare and exchange with what LDXR read. A value that changed and came back
  is not seen, which no program of the images minds.
- **Pairs of 16 bytes** (LDXP, STXP, CASP): Wasm has no atomic access of that size. They hold a lock against each
  other, read both halves until they fit, and write the second half and then the first one, each with a compare
  and exchange; when the first one fails, the second is taken back. An atomic instruction of another CPU for one
  half must not come between the two writes: until it did not wait, additions to both halves in that moment made
  the count wrong (once in 8 million on an M4). So it takes the lock too, but only in a page where pairs change:
  the first pair there sets a byte (`PAIRS`, by the number of the page) and waits until every CPU has seen
  it (`pairs_in`). Compiled code looks at the byte before each atomic instruction, which costs 0 to 2 ns of about
  10, and leaves the instruction to the interpreter in such a page (~35 ns). A plain store to one half is
  not lost, but meanwhile another CPU may see the second half of a pair that is taken back. A plain load may see
  the new second half beside the old first one, never the other way round. Pairs of 8 bytes are one access.
- **What the JIT leaves out**: `a64_code_changed` of another CPU ends a slice late, by up to 16384
  instructions. The CPU that changed the code waits for that.
- **Each CPU compiles its pages itself**, not [another thread](#another-thread-compiles-2026-12-27) (tried and dropped,
  2026-12-27). With one such thread per machine, which got up to 8 pages through the shared memory and left the modules in
  the ring, a real node started no sooner for more CPU time: half of its instructions are interpreted, but in pages that
  never get hot. Pods with 4 CPUs gained little. Chrome on the M4, 6 rounds, without the thread, then the median change
  per round, in brackets that of the CPU time:
  - node Ready 1265 ms, -0.3 % (+2.2 %), the first nginx pod of the node answers 2979 ms, -0.7 % (+2.4 %)
  - first start of PostgreSQL 2498 ms, -4.6 % (+1.8 %), Python 2281 ms, -2.7 % (+2.5 %), Java 675 ms, -2.5 % (+8.5 %),
    first nginx pod 470 ms, -2.1 % (+2.0 %), Node.js with four workers 2359 ms, -0.8 % (+1.2 %)
  - Only one page at a time was no better. A threshold of 300000 or 150000 instead of 600000 did not make the node start
    sooner either (cloud, 889 -> 836 -> 725 of 1900 million instructions interpreted).
- **Tried and dropped: all CPUs count together when a page is worth its compile** (2026-12-27). Each CPU counts for
  itself, so with four of them a page can be interpreted four times as long. With one count per page, 1 to 36 % less was
  interpreted and 4 to 76 % more modules were made, and nothing got faster: wall time and CPU of a Python pool 3.94 /
  7.44 -> 3.85 / 7.32 s, Node.js with workers 2.41 / 7.99 -> 2.50 / 8.26, the first start of PostgreSQL 4.96 / 6.70 ->
  5.00 / 6.77, Java 5.75 / 15.5 -> 5.59 / 16.5 (Node.js on 4 cloud cores, 5 rounds), and an idle node takes 178 -> 184 ms
  of CPU per second (Chromium, two nodes side by side, 7 windows of 20 s). A page is compiled once its interpretation
  cost as much as the compile, so a bit sooner or later is the same.
- **Tried and dropped: one fence for all instructions up to the next jump** in `hot::first_run`, instead of one for each (2026-12-31). It is 4.9
  times fewer, and a node decodes 9.6 million instructions until its first pod answers. A fence is 15 ns on x86 (cloud machine), but 0.24 ns in Chrome
  on the M4. There the node showed no gain in 5 rounds, and `pgbench` with 4 writing clients took 5 to 15 % longer for the same CPU time, maybe by chance.
  The second look at the words must be a single one: a loop until nothing changed held a CPU up for 67 ms and more while another one wrote to the page.
- **Seven ideas from reading the code, counted and dropped** (2026-12-31, cloud machine, x86; the node: `join --here` with 4 CPUs for 50 s, with
  nginx, PostgreSQL, `pgbench` and six more pods). Each would save less than 0.1 % of the time:
  - `flush_range` leaves the entries of other pages alone: 26,400 of code and 7,200 of data in the node were lost for nothing, one walk each.
  - A CPU that waits for another one is woken instead of napping: 2,260 waits in the node came to a nap, which ends 0.06 ms late on average: 0.13 s for 4 CPUs in 50 s.
  - No look at all 4096 records of `share::room` once the ring went round: 9 to 14 us per module, and the node filled only 17 of its 32 MiB.
  - More places in `PAIRS`: no program of the node and of six images changed a pair of 16 bytes.
  - The library of `../host/ahead.ts` tells machines what it dropped: a machine asks for such a page once, a new machine never.
  - No look for a module of another CPU until there is a new one: 6 to 7 ns, 224,000 times in a start of Java (4 CPUs).
  - `jit::entries` goes over the places that changed only: 7 to 18 us per module in all.

Tests: `A64_WASM=<dist/node/vmlinux.wasm>` runs all tests of this directory on CPU 0 of the module for
several CPUs (difftest 86300 cases against QEMU 8.2 and `fuzz.mjs --count 20`: no difference). What only shows with more than
one is in `../test/user/smptest.c`, which `../test/k3.test.mjs` runs: two threads that miss the write of
each other (DMB did nothing in `hot` at first), pairs whose half another CPU changes, code and mappings that change.

## Servers under load (2026-12-30)

nginx alone does 58 % of the requests that it does in Docker on the same M4, Node.js 9 to 10 %. The `nginx-requests` of the suite are mostly `curl` (19 %).
Profiles and numbers are in [BENCH.md](BENCH.md#servers-under-load-2026-12-30). What costs nginx here, and what is left of it:

- **A stack frame that lies across two pages** fails the one TLB check of its group, and the module returns through all of its callers, at the same places
  in each request (29 times). Where the stack is depends on the environment variables: 29,000 to 37,000 requests per second (x86 in the cloud), and up to 9 % on the M4.
  Going on without the return gains 8 % for nginx, but starts pay for the additional code in each module. Another look is worth it only if a page gets that
  code after it ran long enough.
- **A warm Node.js runs in modules**: the interpreter has 19 % of the instructions of the first 4,000 requests (x86, 13 % with the prices of an
  Arm host), and 0.5 to 5 % from then on. Nothing in its modules is special either: counts per instruction are those of Python and WordPress.
- **A page that lost its place in the TLB for code** (1024 entries; the code of Node.js alone has 10,700 pages) made the module and all of its
  callers return, 40 % of all returns in a warm server. Since 2026-12-30 `find` walks the page tables itself (`mmu::code_entry`): PostgreSQL
  +4 %, Node.js 1 to 2 % (M4). Such a walk still comes about 370 times per request; all of them together take 1 % of the time.
- **Loads of constants beside the code** (`LDR` literal, V8) are 60 % of what the loop of the interpreter leaves to the handlers in Node.js.
  With two operations for them in the loop, Node.js gained nothing alone, 3 % more on top of the walk, and pages of WordPress lost 1.3 to 1.6 %. Not kept.
- **Exits with several targets** call `find_helper` about 100 times per request of nginx and 800 times per request of Node.js. That is under 2 % of the time of
  nginx and Node.js on the M4, and both ways to call it less often made other programs slower.

## What warm programs pay for (2026-12-30)

Warm programs run almost only compiled code, 5 to 11 times slower than Docker. The numbers are in [BENCH.md](BENCH.md#what-warm-programs-pay-for-2026-12-30).

- **An exit with several targets** called `find_helper` nearly every time: the jump of an interpreter to its next handler, a function with many callers
  that returns with a jump. Earlier tries gave each exit more cells (more work at every exit) or put a table into `find_helper` (the call
  itself is the cost). Now the exit looks into `TARGETS` when its cell does not fit, in the module, and only then calls. Three of four such exits end there.
- **An address check is half of the compiled code that runs often**: 12 Arm instructions, about 4 checks per 100 instructions of the
  program. A check that costs nothing would make the programs 12 to 15 % faster (measured by leaving them out). Two instructions
  less each came from forms that V8 has a single instruction for (`Jit::access_at`).
- **Loops gain from fewer instructions, large programs from less code.** Loops run 5.5 instructions per
  cycle on the M4, large programs 3.5. A model of the caches (QEMU) says why: 7 to 8 of 1000 instructions of a Python or PostgreSQL start miss
  the instruction cache of 192 KB, three of four of them in compiled pages, where 0.7 MB run often. So an idea that adds code to each
  page has to win more than it looks like in a loop: calls at their place gave Lua 0.4 % and add 8 % misses.
- The shorter check did nothing in SQLite and Lua alone in Node.js. Only the whole suite showed what it is good for.
- `test/jumps.mjs` checks the cells and `TARGETS`.

## A flush of the TLB writes only what is in it (2026-12-27)

A fork, an exec and an address space that takes over the TLB of another one empty it, and that wrote 544 KiB
each time. Now a bit for every 32 entries says which of them were filled since the last flush (`USED` in
`src/mmu.rs`): 14 to 45 KiB. A range of up to 512 pages (64 before) goes page by page. Base -> with it:

- fork + exec + wait of `/bin/true`: 246 -> 155 us (Node.js on a cloud machine, `../test/bench.mjs`, 8 rounds), and
  134 -> 112 us in a pod (M4, Chrome 159, 2000 of them, 6 rounds).
- The first pods on the M4 are the same within the noise: nginx 83 -> 84 ms (16 rounds), Node.js 292 -> 292 (8),
  Python 1198 -> 1202 (10), PostgreSQL 2407 -> 2418 (6), Java 1044 -> 1056 ms (6).

Measured in the same run and dropped: **the code of the modules at different places of a page**. V8 puts the code of
every module at the start of a page, so on Apple computers all of them share a few sets of the instruction
cache. 256 to 504 empty functions in front of the one of a module move its optimized code to another place. That
made everything slower: nginx 83 -> 91 ms, Python 1198 -> 1237, Node.js 292 -> 302, PostgreSQL 2407 -> 2486, Java
1044 -> 1110 ms.

## Programs with several processes (2026-12-30)

An address space that takes over the TLB of another one empties it, and its jump cells (`XGEN`) are gone, too. There were 4 places
for that, and `pgbench` with 4 clients has more processes than that: a third of its switches (5,200 of 16,400 in 6 s) started
with nothing, and searched about 1,200 modules again. Now a CPU has 13, in the 4.5 MiB that only CPU 0 of a machine with
several needs for something else (`SHARE` in `src/layout.rs`). No code of a module changed. On the M4 PostgreSQL reads and writes 16 and 17 % faster,
and nothing else moved: [BENCH.md](BENCH.md), "Programs with several processes".

- A place is written when it gets its first address space: a pod with few processes does not touch the memory.
- The next address space takes a place without entries first (the kernel flushes the one of a process that ends), then the oldest.
- **The kernel of a node**: CPU 0 has the shared code there, so it takes the 4.5 MiB of the last CPU, which has 4 places then. Only a machine
  with 8 CPUs has that one, and the memory of the kernel begins behind all 8, however many there are.
  A node with one CPU (Firefox, or a page that forbids the frame) gains as a pod does: `pgbench` takes 9 to 15 % less time on the M4.
  With 4 CPUs each of them sees few processes, and only 1 to 7 % of the switches found nothing (a pod with 4 CPUs: none).
  So a node with 4 CPUs gains little, and pays 1 to 2 % more memory of Chrome for the same code.
- Dropped: cells of its own for each address space, which adds two operations to each exit. PostgreSQL gained 3 % more, and nginx, Node.js, SQLite,
  WordPress and Python lost 3 to 13 % (M4).

### Processes that share their jumps (2026-12-30)

Decoded instructions and modules go by the physical page, so all processes always shared them. The jump cells did not: each address
space had its own `XGEN`, so the processes of a server that forks took the cells away from each other, and 65 % of the lookups of `pgbench` found the
module that another process had just found. Now address spaces with the same code are a group with one number (`Group` in
`src/mmu.rs`). On the M4 PostgreSQL with 4 clients reads 17 % and writes 9 % faster, and the other tests did not move ([BENCH.md](BENCH.md)). No
code of a module changed, and no kernel. Only with one CPU; with several, each address space is a group of its own.

- **The rule**: a page gets a cell with the number of a group only if all of its address spaces have mapped it, executable and to the same memory.
  A flush of such a page, or of everything, makes the address space leave the group.
- **The page tables of a process that does not run are taboo.** The kernel does not say when a process ends (`tlb_flush` in `asm/tlb.h`
  returns), and its tables are used for something else then. The first version read them, and Node.js crashed. So each address space
  looks in its own tables only: when it joins, and for a new page (`ASKED`) when it runs the next time. Until all have said yes, the page has no cell.
- **A program that is alone must not pay.** The list of the pages is work for each new cell. The version that always had one lost 2 to 5 % in Node.js,
  SQLite, dpkg and new connections to PostgreSQL (M4). Now an address space begins one after 16,384 cells, and only if another one ran within
  the last 12 switches.
- Not gained: a shell loop, `configure`, dpkg. 83 % of the lookups of a `/bin/true` loop repeat the ones of another process, but they are
  3 % of its time, and such a process ends long before it would join. One number for all, which is wrong but the most that is
  possible, gave them nothing beyond the noise.
- A process that sleeps and lacks a new page of the others keeps it without cells until 4,096 were refused; then it has to leave.
- Tests: "processes that run the same pages of code" and "a process that leaves the ones it shares jumps with" in `run.test.mjs`.
  `a64_jit_config(15, n)` changes the 16,384, `a64_jit_stat(18)` counts who joined.

## Another thread compiles (2026-12-27)

A module costs the thread of the pod 0.5 ms on an M4 and more on x86: V8 checks it, and compiles its function at the
first call. A start of Java makes 400 of them, and the program stood still meanwhile. In a tab, a worker does both now
for all of its pods, and the program goes on in the interpreter until the module is there (`src/ahead.rs`,
`../host/ahead.ts`). That costs the pod some 20 us per module.

```mermaid
sequenceDiagram
  participant P as Thread of the pod
  participant C as Thread that compiles
  Note over P: a page is hot
  P->>P: jit::look reads it into a Source
  P->>C: ahead(): 8 to 14 KiB
  Note over P: goes on in the interpreter
  C->>C: jit::build makes the module
  C->>C: V8 compiles it, it runs once
  C->>P: what jit::build says of it, the WebAssembly.Module
  P->>P: ready(), jit::put, jit::entries
```

- **The compiler is the same on both threads.** `jit::build` reads the `Source` and nothing else that changes while
  programs run. The other thread has an instance of this module too, with a memory of its own, and calls only
  `a64_source` and `a64_compile` of it. So the thread of the pod can compile a page itself at any time (`jit::compile`),
  and does when 8 pages are on their way, when an answer takes more than 10 ms, and when the other thread is gone.
- **It knows nothing of a pod but what comes with a page**, so one is enough for all pods of a tab: an instance takes 7
  to 8 MiB of the browser.
- **An answer may be too late**: the code of the page changed, or its slot has another page. `WAITS` has the number of
  the question that a slot waits for, and `forget` drops it.
- **The module runs once over there**, from an instruction that is no entry, so it does nothing. V8 compiles a function at
  its first call, and all threads of a tab share the code of a module.
- **A message arrives only in the event loop**, which a busy program does not reach for up to a time slice. So `ready`
  says when an answer is due (from the mean time of the last ones), and the CPU gives its thread away for a
  turn of the loop (`turn`, with JSPI): 1 to 3 us on the M4, and 2 or 3 of them per module. Without it, the gain
  is about half (the column "no turns" in [BENCH.md](BENCH.md#another-thread-compiles-2026-12-27)).
- **The maps of the blocks** (`BLOCK_MAPS`) are of the pod. The hashes of its maps come with a page, the other thread
  picks the place by them, and `claim` looks whether it is still free. If not, the page is compiled again.
- **Settings do not reach the other thread**: measure the ones of `a64_jit_config` from 3 on with `&compiler=0` in the
  bench page (`../test/browser/index.html`).

First pods on an M4 took 4 to 14 % less time with it, for about the same CPU time
([BENCH.md](BENCH.md#another-thread-compiles-2026-12-27)). Fewer instructions before a compile cost much more CPU time in the
[real page](#the-price-of-a-module-2026-12-27) than in the bench page.

Tests: `test/ahead.test.mjs`. `AHEAD=<n>` runs every test here with a second instance that compiles, and the CPU gets a
module when it asks for the nth time. The tests of `../test` take `AHEAD=1`.

A pitfall: a table that `build` reads has to be there on the other thread too (`a64_source`). Without the one of the
immediates (`sys::init`), every module lacked those instructions: all tests passed, and long programs took up to twice as
long. The test compares the bytes of the modules of both now.

## Joined pages (2026-12-30)

Each page has a module of its own, so a jump to another page changes the instance: V8 loads the addresses of the memory and
of the tables again, about 87 Arm instructions for a jump with its prologue and dispatch. Large programs do that 5 to 6 times per
100 instructions. So when a program has run for a while, the thread that compiles makes one module with the functions
of its pages (`join` in `src/ahead.rs`, `../host/join.ts`), and the CPU puts these into its tables.

- **A jump becomes a direct call** for the targets that the cells of the page had at that time (at most 16). Each function has a number from 1
  on, a cell has the one of its target beside the slot (`LINKED`), and the exit does a `br_table` on it. All other targets take the indirect call
  as before, but in the same instance.
- **The bytes of a page stay as they are** but for the calls at its exits, which `join.ts` finds by the instructions that
  `next_module` writes. Change both together. A call that it does not find stays an indirect one.
- **Numbers of two joins must not meet.** A new module of a page has `LINKED` 0, what changed since the question is left out (`ASKED`), a page that
  only the join before had is dropped, and all cells are renewed. The switch comes between two modules (`arrived`), so no old function is on the stack.
- **It costs CPU time**: V8 compiles each page again, 7 ms on an M4. A small program gets that back after seconds, one with hundreds of pages
  runs 2 to 6 % faster and needs minutes. So pages are joined by what ran in them (2026-12-31).
- **Samples tell where a program runs** (`sample` in `src/ahead.rs`): when the CPU stops because its budget is used up or an interrupt waits, all that ran since
  the last time counts for the page of the pc, 10,000 times in 1 G instructions. Modules stop at jumps, so it is the page of the next target. The kernel gives the same
  budget all the time, and a loop that fits to it always stopped in the same page, so the CPU stops up to 8191 instructions earlier (`earlier`).
- **90 % of the time is in few pages**: 20 of nginx, 27 of SQLite, 63 of the Python compiler, 115 of WordPress, 200 of PostgreSQL, 310 of Node.js; the programs use 2 to 10 times
  as many. A page counts from 10 M instructions on (`JOIN_AFTER`), and with a quarter of that it comes along: short functions take little time, but the program goes to
  them all the time.
- **When**: the first join waits until the hot pages have 80 % of what ran. Each join compiles all pages, so the new ones must have run 10 M instructions for
  every page of the module, and more for each if there are more than 64. A page that got a new module after a join is alone again, and if it is a hot one, that rule brings the next join soon.
- **On x86 no more than 48 pages** (`MOST_ON_X86`): larger programs do not gain there and pay for the compiles, WordPress was 3 % slower.
- Not for a CPU of a node with several: these have no other thread that compiles.

Numbers: [BENCH.md](BENCH.md#joined-pages-2026-12-30). Tests: the ways with "joined pages" of `test/jumps.mjs`, `JOIN=<n>` with
`AHEAD=<n>` for all others (a join after n thousand instructions), `test/ahead.test.mjs` and `../test/host.test.mjs`.

## Pods share their modules (2026-12-27)

Pods of the same image run the same code, and each of them had it compiled again: PostgreSQL makes 480 modules, at every start.
The thread that compiles keeps them now (`library` in `../host/ahead.ts`) and gives them to every pod of the tab that runs the same
code: a second pod, the replicas of a Deployment, a container that starts again.

- **It goes by the code, not by the image.** A page has a number (`hash` in `src/ahead.rs`), and the library compares all of its 1024
  instructions. libc is the same in many images.
- **A pod gets a module before its page is hot.** The library tells every machine the numbers of the pages that it has. A page of
  the program gets warm, at its first look (a quarter of the [price](#the-price-of-a-module-2026-12-27)): if the number is known, the
  machine asks for what there is (`THAT`), and has it after a turn of the event loop, nearly always before it would be hot.
- **A module fits every machine.** Its code has no address of a program, and the tables of the CPU are at the same place in every
  machine. One thing is of the machine: the map of the blocks (`BLOCK_MAPS`) goes by the hashes of the page, and `claim` looks whether
  the place is free. When it has something else, the machine gets a module of its own (`OWN`).
- **The module has what ran in any machine.** When a page gets hot because its module lacks something, the next module has both, and
  all machines get that one from then on.
- **The first pod does not change**: its questions, its modules and their order are the same as without the library.
- **What makes room: the modules that the oldest machine used last**, and never one that the machine used itself that asks now.
  A program asks for its pages in the same order at every start. With the usual rule (what was not used for the longest time
  goes first), a program that has more than there is room for pushes out what its next start asks for first, and finds nothing
  at all. In a simulation of random starts of the ten programs below, a library of 8 MiB had 46 instead of 26 % of the modules
  that a pod could use, one of 16 MiB 61 instead of 50 %, and one without a limit 69 %.
- **Its size** (`KEEP`): 16 MiB of modules and what comes with each (4.6 KiB: the instructions of the page and the answer).
  A first start leaves nginx 0.2, Node.js 0.9, WordPress 1.7, Java 4.1, Python 4.6, PostgreSQL 6.2, MariaDB 7.6, RabbitMQ 8.2,
  Grafana 13.4 and Tomcat 21.4 MiB. A third of the modules of Java programs is code of their own JIT, which no other pod has.
- **After 5 minutes in which no machine asked for a module, all of them go** (`IDLE`). To forget them gave no memory back, because a
  thread that has nothing to do does not collect its garbage. V8 collects it before it says that there is no memory for a buffer, so the
  thread asks for one of 16 GiB (`collect`). Cloud machine, headless Chromium, all processes, one run each, with the pods of the M4 table in
  BENCH.md -> 60 s after they were deleted: 1676 -> 1119 MiB without the library, 1760 -> 1274 with it, 1672 -> 1024 when the modules went
  after 10 s.

On an M4, the second start of a program in a tab takes less time and much less CPU time: Python 2.00 -> 1.80 s and 2.77 -> 2.19
s of CPU, Java 0.93 -> 0.75 and 2.02 -> 1.09 s. With 16 MiB of modules, "again" was faster in every round for every program
([BENCH.md](BENCH.md#pods-share-their-modules-2026-12-27)).

## Registers stay in locals (2026-12-27)

Joe's measure was `stress-ng --cpu 4 --cpu-method matrixprod` in a pod. That method multiplies matrices of `long
double`, which has 128 bits on arm64: it is the soft float of libgcc (`__multf3`, `__addtf3`), integer code with long
carry chains and many short blocks, and no vector code. `--perf` prints nothing, the kernel of the pods has no counters.

On an M4, matrixprod got 43 % faster with one CPU and 47 % with four, 62 values of other programs 24 % in the geometric mean. First
pods take the same time for 1 to 6 % more CPU time: a register that stays in a local from block to block is a longer live range for
TurboFan's register allocation ([BENCH.md](BENCH.md#registers-stay-in-locals-2026-12-27)). What changed, in this order:

1. **Registers from block to block.** A jump to a later block of the page keeps the registers in their locals. Before, each
   block read them from memory again and stored each one at every write.
2. **Cheaper conditions**: an odd condition is the opposite comparison and not a comparison with 0 of one, the carry of a sum is
   one comparison, `adds` and `cmn` with a constant are the subtraction of its negative, CSET is the comparison itself.
3. **Flags from block to block**, like the registers, if all jumps to a block bring the same kind of them (`Fl::form`).
4. **ADCS and SBCS** leave operands like ADDS and SUBS (`K_ADC`, with the carry in `CIN`), and the carry out is the only thing
   that is computed at once: that is what the next one reads.
5. **Stores only on the way out.** A register is not stored if each way from there writes it again before something looks at
   the memory. A bail is such a look, but it is rare. So a bail jumps to code behind the block that stores what is
   missing (`owe`, `pay`), and a loop stores nothing until it ends.

`flow` finds out what may stay where, in one way forward and one back through the page, because only jumps forward keep
something in locals. A jump back, a call and its return, and an entry from another module find everything in memory.
**The rules for new code in the JIT:**

- `make` compiles each instruction twice. The first time tells `flow` what it reads, always writes, writes only
  to memory (a function of the interpreter does that), and if it may bail or leave. So these must not depend on what is
  around the instruction, but for what both times know of the values in the registers (`low`, `finite`, `normal`).
- Read registers with `getx` and `vget`, write them with `setx` and `vset`. Call `observed` before a function that reads or
  writes registers in memory (`helper` does it).
- If the second time does something that the first one did not say, `wrong` is set, and the page is compiled again in the
  old way (`a64_jit_config(11, 0)`: always). `a64_jit_stat(17)` counts these. It must stay 0: `test/fuzz.mjs`
  counts it as a difference, and its loops (`loop()`) are there because they had most of the bugs.
  `JITSTAT=1` of `../test/app.mjs` prints it for a program.

Of the 62 values only `correlate` of stress-ng is clearly slower, 960 -> 923 bogo ops/s (-4 %, M4, medians of 10 rounds), since
steps 1 to 4. The cause is unknown.

Tried and dropped, for `correlate` and for the CPU time of first pods: registers that stay in locals for a shorter way. It
changed the CPU time by about 1 %, and matrixprod lost up to 4.7 %.

Tried and dropped: when jumps to a block bring different kinds of flags, NZCV as the common kind. In `__addtf3` that saves a
call of `flags_helper` (3.7 % of the time), but computing the bits before each such jump takes more (micro benchmark in
Node.js, 512 -> 530 ms).

UMULH and SMULH are one `i64.mul_wide_u` or `i64.mul_wide_s` where the browser has them (`WIDE`, a probe in `init()`): Firefox since 155.
Chrome 162, Safari 27 and Node.js 26 have not, and there the four products of 32 bits stay. In the shell of SpiderMonkey 162 (x86, cloud,
medians of 5 to 7 rounds, 2026-12-28): 1000 times X25519 404 -> 336 ms, a loop that multiplies numbers of 128 bits 235 -> 151 ms,
a chain of UMULH 148 -> 62 ms. As no CI runs this code in Node.js, run "the high half of a product" of `test/run.test.mjs` in that
shell after a change there (`js -m`, bundled with esbuild).

## Halves, and flush to zero (2026-12-28)

Joe ran Geekbench 6 in a pod, and it seemed to hang in Background Blur. It was the interpreter's soft float, with 4 million
instructions per second instead of 500 to 1000 million. The reason was one bit in the hwcaps: programs with neural networks have
code for halves (`FMLA v.8h`), and take it if the CPU has FP16. Wasm has no halves (its proposal is in phase 2, Chrome
159 refuses it).

- **FPHP and ASIMDHP are not in the hwcaps** and not in ID_AA64PFR0. Such a program takes its code for singles then, as on
  a Cortex-A72. The instructions still work, for a program that does not ask.
- **They are calculated with singles**, in the interpreter (`half` in `src/simd.rs`) and as code of the JIT
  (`src/jit_half.rs`): FADD, FSUB, FABD, FMUL, FDIV, FMLA and FMLS of vectors, the last three by element, FCVTL, FCVTN and
  FCVT. A sum, product or quotient of two halves in a single, rounded again, is right, because a single has more than twice
  the digits. FMLA rounds once: that is wrong only if the single is exactly in the middle of two halves and was rounded
  itself, and then the sign of the error decides (`fused`, about 1 in 1000 vectors of random numbers). Infinities, NaNs, a result
  that is too large, FZ16 and other rounding modes are the work of the soft float.
- The conversions matter most. They are ARMv8.0, so programs use them without FP16.

Eight numbers from FP16 to FP32 take 4.8 instead of 137 ns, and a matrix product with FP16 72 instead of 3165 ns. The same with
FP32 takes 34, so FP16 stays hidden ([BENCH.md](BENCH.md#halves-and-flush-to-zero-2026-12-28)). How the code works:

- **Unpack**: `h << 13` and `(h >>s 3) & 0x8fff` are the two words of the single with the value times 2^-112, also for zero and
  subnormal halves. Sums use these numbers as they are, products need one factor 2^127.
- **Round**: add 1.5 * 2^(e + 13), with e the exponent of the single, at least the one of the smallest normal half. The last digit
  of that sum is the one of the half, so the addition of Wasm rounds to even, and the lower 16 bits are the digits.
- **Checks**: an operand or a result from the cell `HALF_AT` on (0x7c00) leaves the module before a register is written, and FCVTL
  and FCVTN call the function (`settle`). With FZ16 the cell is 0, so everything leaves.
- `test/halves.test.mjs` compares numbers that are hard to round with the interpreter, with `QEMU=1` with QEMU. The loops of
  `ops.mjs` flatter this code: they calculate the same numbers again, and V8 leaves that out.
- A subnormal half costs about 40 ns more on that Xeon, because its single is subnormal, too, when it is multiplied. Code that
  avoids this was 3 to 9 operations longer for all numbers.
- Left out, because FP16 is hidden: to remember that a register has only finite halves (2 of about 55 operations per operand),
  and to keep an operand of several FMLA unpacked (about a third of a matrix product).
- BF16 is hidden, too: BFDOT and BFMMLA round each sum to odd and flush subnormals, 3.7 ns against 0.44 ns for
  the FP32 code that programs use instead.

HDR, later in the same benchmark, did not end either: it sets FPCR.FZ, as each program does that GCC links with `-ffast-math` or
`-Ofast`. Modules with floats were only for FPCR = 0. Now a page that runs with FZ gets a module that can do both:

- `PAGE_FLUSH` says that a page wants it, `PAGE_FZ` that its module can do it. The other modules stay as they were, byte for byte.
- Each operand and each result goes through `flushed`: a comparison with the smallest normal number, which lies in memory
  (`FZ_AT`). `flush_to_zero` writes 0 there when a program without FZ runs, so the module is right for both.
- Arm looks at a result before it rounds it. So a result that is exactly the smallest normal number may be one that has to
  be 0: the module bails, and the soft float decides (`no_tie`).
- An instruction with floats that has no code for this calls the function of the interpreter (`flushes_all`).
- `test/flush.c` checks 76 instructions next to that limit against QEMU, random numbers do not find it.

HDR went from 25 to 630 million instructions per second, and with two CPUs all 32 tests of Geekbench end.

## Floats: one check for many instructions (2026-12-28)

Profiles of Geekbench 6 had three kinds of slow code: loops with floats (2.1 to 2.9 ns per instruction, the average was 1.2),
neural networks with integers (5.8 ns), and scalars. The loops of `test/loops.c` are made like these. On an M4 they run 1.4 times as
fast now (geometric mean), the integers up to 10 times, and Geekbench needs 14 % less time in the cloud. First pods did not change
([BENCH.md](BENCH.md#floats-one-check-for-many-instructions-2026-12-28)).

- **Windows** (`struct Window` in `src/jit.rs`). An infinity or a NaN stays one in what is computed from it. So from the first float
  instruction of a block to the last one before a store, a call or a system register, only results that no later one uses are
  added up, and one check at the end looks at the sum. If it fails, the interpreter runs the whole window again. Until then nothing may be
  written to memory, no register and no flag. Without any checks these loops would be 1.2 to 1.6 times as fast as with one
  check for each instruction, and windows get most of that.
- **Nobody may see the registers while the interpreter repeats a window.** Some have a later value by then, if they were only in
  locals and the window writes them before it reads them. At a load that faults they are right. For everything else
  `run` in `src/interp.rs` does not stop before the end of the window (`REPEAT`), not at the end of the budget and not for
  an interrupt. (Not longer than that, and not after other bails: a stop between LDXR and STXR makes the store fail, and
  the test of exclusives counts these.) With several CPUs, a window ends before a load whose address it loaded: another CPU could
  change that pointer before the repetition, and the load that faults would be an earlier one. A signal frame would be written over live data with a wrong SP, so a window never contains a write to SP.
  (The review found this: a handler of SIGSEGV saw a register from later in the block.) To store all these registers at the start of the window is
  right, too, but costs a quarter of the time of a loop with many of them.
- **What the code knows of a register**: how many of its low bytes are used (`low`), and if its lanes are finite numbers (`finite`).
  So scalars are computed as vectors without a move to a lane and back, and FCMP, FMAX and others need no check for a NaN. Both passes of
  `make` have to know the same, so the first one goes through a block in order, too.
- **FCMP** leaves its operands to the condition that follows, and `b.gt` is one comparison of floats.
- **Comparisons of vectors** (FCMGT, FACGE, ...) have no call for NaNs anymore: the result of Wasm is right, and only IOC has to be set.
- **Flush to zero** has windows, too. The result of arithmetic is never too small for a normal number, so it is not flushed again
  as an operand (`normal`). And a sum that is about as small as the smallest normal number is exact, so only products and quotients need the
  check for a result that was rounded to it (`exact`). HDR of Geekbench runs with it.
- **SQRDMULH, SQDMULH, SSHL, USHL, SRSHL, URSHL** of 32-bit lanes without a call. Wasm shifts all lanes by the same count. With a count per lane they are
  multiplications by powers of two, which come from the exponent of a float; a count outside of -31 to 30 is a call.
- `a64_jit_config(12, 0)` gives each float a check of its own again.

What to know:

- The sum of two finite results can be infinite: two of them above 1.7e38 in the same lane of a window cost a bail, about
  250 ns, in each turn of a loop. No program that does this was seen.
- A mask or a constant for each scalar was slower on x86 than the moves that it saved: V8 loads each constant again.
- One loop of Geekbench's Background Blur (32 SDOT by element, no floats) is 1.2 times slower in the cloud (x86) in each new build, 4 of
  1234 s in all. Its Wasm is the same, and a program with only this loop is as fast as before. So it is probably the register allocation of
  V8 for the rest of that page.
- An earlier build of this change unpacked zstd 4.5 % slower than before on the M4, in 11 of 11 rounds, and the final one does not (+1 %). The
  cause was not found. Most modules of zstd are the same in both, so it may be in the code of the CPU itself (`run`, `hot`, a tenth of the
  time of zstd). Measure zstd after a change there. How the low 8 bytes of a vector are stored (as an integer, a double, or a lane) makes no difference.
- Not done: clean upper lanes at the entry of a loop. A sum of scalars over a loop has a move to a lane in each turn, because the block does
  not know what the turn before left there.

## A loop stays one block (2026-12-29)

`sysbench cpu` ran at one of two speeds, by chance, on an M4 4950 or 10100 events/s, and a pod kept its speed until its hot page got
another module. The loop is seven instructions. When an interrupt came in the middle of it, the interpreter went on there, and that
place counted as the target of a jump. So the next module had an entry there and the loop was two blocks: each turn went
through the dispatch with all registers in memory, instead of staying in a Wasm loop. One bail or one page fault did the same.

- `pages::entries` tells two kinds of places apart now: where a jump went (`JUMPED`), and where the interpreter only went on
  (`CHANCE`): after an interrupt, a fault, a system call or a bail.
- `jit::look` leaves out the second kind inside a loop that is one block (`in_loop`). Everywhere else both make an entry, as before.
- Bails that come again and again within 96 instructions of the modules (`SOON`, `OFTEN`) are no chance: there the entry pays,
  because without it the interpreter runs the rest of each turn. Bails of a loop that writes to new pages are further apart. Two in a
  row are not enough, because a page fault at an entry is two bails.
- A loop of more than 48 instructions (`MAX_BLOCK`) is several blocks anyway, so its entries stay. Without them the borders of its
  blocks moved, and SHA-256 of OpenSSL was 8 % slower on the M4.
- On x86, `dither` of stress-ng is 12 % slower as one block (M4: -1.6 %), although it does less in each turn. There, this loop is
  faster when its registers do not stay in locals (`a64_jit_config(11, 0)`), so it is probably V8's register allocation. Left as it is.
- The price: where a loop bails now and then, its page may be compiled again to the same module. Each time costs twice the
  interpreted instructions of the time before, up to 256 times the price, so it gets rare.

Numbers: [BENCH.md](BENCH.md#a-loop-stays-one-block-2026-12-29). "A loop stays one block" in `test/run.test.mjs` counts the blocks.

## A loop that looks ahead (2026-12-29, not kept)

Without any check of addresses, small loops would be 1.6 to 2.8 times as fast (Node.js, x86 in the cloud). Most of their accesses go
through an array: the address moves by the same distance in each turn. So a loop that is one block looked the pages of up to 4 accesses
up at the start of a turn, counted for how many more turns none of them leaves its page, and had no check in these turns. It worked, and
it is not worth its code on the M4:

- Loops that do little else than read arrays gained 14 to 26 %. In the cloud it was up to twice the speed. The M4 seems to run the
  checks beside the work of the loop, so there is less to save.
- No real program gained. Loops of one or two turns pay for the look ahead (about 1 ns), and `memcpy` and LZ4 have many of them:
  sysbench-memory, zstd and lz4 lost 1 to 3 %.
- `loop-rays` lost 5.5 %, although its own loop did not look ahead. With up to 16 accesses, `loop-bodies` lost 14 % too.
- It was 280 lines in the JIT, and a review found three ways to a wrong result that the fuzzer had missed: a second jump back to the
  start, accesses of LD1 to LD4 that write their address back, and the size of LD3 and LD4 of one lane. So `strides()` of
  `test/fuzz.mjs` makes loops over arrays now (`--arrays 300`): it finds each of the three with every seed.

Also slower: a look ahead only from the second or third turn on, and an access that remembers its last page and compares the address
with it instead of asking the TLB (1.0 to 1.25 times as slow, as many instructions as the look into the TLB).

On a Ryzen 9 5900X only `loop-dot` (+53 %) and `loop-bytes` (+32 %) gained more than the noise there, which is up to 10 %, and
no real program did. Numbers: [BENCH.md](BENCH.md#a-loop-that-looks-ahead-2026-12-29-not-kept).

## A loop that goes on in the next page (2026-12-30, not kept)

A module has one page, so a loop over the end of a page is two blocks of two modules: each turn stores all registers, goes through two
cells and loads them again. The loop of AES-128-GCM in the libcrypto of Debian 13 is there by chance, the one of AES-256-GCM is not. With
the rest of the loop in the module of its first page, AES-128-GCM went from 388 to 450 MB/s on the M4 in every tab (+16 %), and nothing else gained.
PostgreSQL lost, in three versions:

| version | PostgreSQL, read / write |
| --- | --- |
| every loop that is one block | -4.6 / -4.7 % |
| only loops with AES or PMULL, the modules of other pages as before | -3.9 / -4.4 % |
| the same, and `find` inline in `find_helper` again | -1.3 / -1.3 % and -2.1 / -2.2 % (two runs) |
| the same, and no work for pages without AES when they are compiled | -2.1 / -1.9 % |

- **Most of the loss was `find`**: the new code called it, too, so the compiler no longer put it into `find_helper`. Main with only that
  change loses 3.9 and 4.0 %. PostgreSQL gets there about 3 million times a second (`pgbench` with 4 clients, Node.js in the cloud), two
  thirds of it because another process used the cell last, with the same target: the cells of a page belong to all processes, and
  each address space had its own `XGEN` (since then: "Processes that share their jumps"). So `find` is `inline(always)` now, and a look at the sizes of the functions belongs to each
  change of the CPU.
- The cause of the last 2 % is not known: the modules of PostgreSQL had the same code as with main, except for addresses.
- The next page can change, so the module has to ask before the loop. A review found three mistakes there: a flush of the next page alone
  has to make the cell of that question invalid, the flags have to be in memory when the module leaves in front of the loop, and
  `find_helper` alone does not bring the next page into the TLB of the code.

The code with its tests is in the commits of [PR 257](https://github.com/jkroepke/tabernetes/pull/257), up to 0c6c0a4. It can be worth
another look when jumps between modules no longer come through `find_helper` that often.
Numbers: [BENCH.md](BENCH.md#a-loop-that-goes-on-in-the-next-page-2026-12-30-not-kept).

## More steps in one (2026-12-30, not kept)

The loop of the interpreter is 52 % of the time that the thread of the pod is busy in a start of Node.js, 42 % with Java and Redis, 39 %
with nginx and about 20 % with Python, PostgreSQL and WordPress (Chrome on the M4). V8 itself, with its compilers, is less than 1 % of
that thread. Two ideas for the loop, and one for fewer interpreted instructions:

- **One `match`.** A sequence costs two jumps through a table, because the `match` with the sequences is in the last arm of the one with the
  single operations. With one `match` for both, the machine code gets 1 KB smaller, and no start gets faster by more than the noise.
- **120 and 240 sequences**, on top of the one `match`, chosen from new counts as the 60 were. With 240, a program start takes 13 to 18 %
  fewer steps, and the machine code grows from 27 to 62 KB. On the M4 the loop takes 4 to 12 % less time, but only Java starts sooner (4 %).
  The Ryzen has 32 KB of instruction cache: Java starts 4 % and nginx 2 % later there, and the CPU time of all starts grows by 1 %.
- **More modules**, made after 1/4 and 1/8 of the instructions, also with a V8 that keeps them in its baseline compiler: Java runs 84 and 89 %
  of its instructions in modules instead of 65 %, and starts no sooner (2.96 / 2.98 / 2.94 s in Node.js, x86 in the cloud) for 38 and 47 %
  more CPU time. The code of the baseline compiler is hardly faster than the interpreter.

What stays is `joined()` of `test/fuzz.mjs`: it makes the sequences of `src/seqs.rs`, and its programs run each of the 60 at least 100
times. Without it, 14 of the 240 never ran. Numbers: [BENCH.md](BENCH.md#more-steps-in-one-2026-12-30-not-kept).

## The price of a module (2026-12-27)

A module pays when the program saves more time with it than it costs. For the thread of the pod it costs next to nothing
since another thread compiles it, but V8 takes CPU time for each KB of it (TurboFan compiles nearly all of them again, on
other threads), and an instruction of the program is some 56 bytes of Wasm. So a page of code is compiled after a number of
interpreted instructions that grows with what its module will have (`worth` in `src/interp.rs`, `price` in `src/jit.rs`):

| interpreted instructions | Arm host | others |
| --- | --- | --- |
| for a module | 32768 | 104000 |
| more for each instruction that it will have | 560 | 960 |

- **A module has only what still runs.** A start runs much code once. At a quarter of the price the page forgets what ran in
  it and counts from zero. What runs from then on is for the module, and says how large it will be.
- **Each module that a page had doubles the price of the next one.** What a module lacks goes on in the interpreter, and once
  that is worth it, the page gets a new module with all that ran. Some instructions run only in the interpreter: without this
  rule they would have their page compiled for good.
- **A module that has an entry which the last one lacks does not raise it above four times the price** (2026-12-29, `entries` in
  `src/jit.rs`). An entry comes only once, so this ends. Until then, a page of which more and more ran had soon a price that no program
  pays, and the thread that compiles gave a page its old module again when only an entry was missing (`hasAll` of `../host/ahead.ts` compared
  what ran). SQLite spent 10 % of its instructions in the interpreter, now 6 %.

With both, and with the stubs of the PLT in the place of their call, SQLite is 14 % faster on the M4, pages of WordPress 8 % and requests to
nginx and Node.js 4 to 5 %. Starts take as long as before ([BENCH.md](BENCH.md#pages-that-lack-an-entry-and-stubs-of-the-plt-2026-12-29)).

Before, the number was the same for every page (260000 and 600000). In the real page, against no other thread and the fixed
number, all pods together take 4.5 % less time and 1.2 % less CPU time on an M4, and 2.9 % less time on a Ryzen
([BENCH.md](BENCH.md#the-price-of-a-module-2026-12-27)).

What else the two numbers could be. A lower second one buys time with CPU time: with 400 instead of 560, all pods on the M4
took 1.5 % less time and 2 % more CPU time (Node.js +12 %). Scans of 20 pairs in the bench page, five programs, 5 or 6 rounds:
no pair was better than its neighbours in both. The rule is no gain by itself there (the fixed number: -337 ms of 4984 and -337 of 20435
ms of CPU time, the pairs around the chosen one -337 to -470 and -408 to -42 ms). It shows in the real page, where four pods share the thread.

Tried and dropped:

- **Half of the fixed number on the M4** (130000), because a module costs the program so little now. In the bench page, that was 10 to
  20 % less time for 3 to 7 % more CPU time. The real page, against no other thread, 8 rounds: Python -5 % time and +9 % CPU
  time, Node.js -6 and +30 %, Java -13 and +18 %, PostgreSQL -9 and +5 %, four Python pods at once -2 and +12 %.
- **A module with only what ran in the last 8192 instructions of the page.** The first modules got smaller, but 105 instead of 37
  pages of Python were compiled a second time.
- **Samples every 256, 512 or 2048 instructions** instead of 1024. The real page on the M4, 8 rounds, all pods: +1.6, +0.4 and
  -0.1 % time, -0.2, -0.4 and +0.5 % CPU time. With 2048, Java is 4 % sooner, and four Python pods at once take 1 % longer.
- **Several modules per page**: when more of a page gets hot, only the new part is compiled. A loop with code in both goes from
  one to the other all the time: a long loop in Python took 13 % longer (Node.js, cloud machine).
