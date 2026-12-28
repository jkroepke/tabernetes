# AGENTS.md of a64-cpu

Notes for agents and humans who change the CPU of the pods: the design in detail, every step of
the JIT with its numbers, what was tried and dropped, and how to measure. [The VM](../../docs/The%20VM.md#the-cpu)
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
- **TLB** (`src/mmu.rs`): 4 address spaces keep their TLB over a switch. The data TLB has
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
  page that runs gets them all) the page becomes one Wasm module with one function `f(regs, pc, budget, depth)`: a
  `br_table` over its blocks, then the blocks in the order of the page. The number of the
  block that an instruction starts comes out of a map in memory, a byte per instruction
  (`BLOCK_MAPS`, 1024 maps; modules with the same blocks share one, and a module with more
  than 255 blocks or without a free map has a table over all instructions between its first
  and its last block, as every module had until the tenth session; `a64_jit_config(5, 0)`).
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
  address with the ones that the module has (`jit::LEAVES`, the list of these functions;
  the number alone is not enough, see "A function in the place of its call that changes")
  and fills it, a change of that page (`PAGE_INL`) gives both a new number, and
  a call that goes to other functions 64 times is a call from then on. A bail inside makes
  the interpreter run the call and the function again, so `leaf` takes only functions
  where that gives the same: nothing that they (or the BLR) read is written before an
  instruction that can bail, no store comes before one, X30 is not used.
- **Calls between modules**: a module calls the module of the next page itself, with the
  pc, the budget and the depth as parameters. A jump is a tail call
  (`return_call_indirect`), a call of the program (BL, BLR, also inside the page) is a
  call of the module of its target up to 32 deep, and RET returns from the module; the
  caller goes on if the pc is the instruction after its call, else it returns too.
  Deeper calls are jumps and are counted, so that their returns are jumps as well. Which
  module that is says a cell of the exit: the address where it went the last time and the
  slot of its module. The address is stored xor the number of the state of the address
  space (`mmu::XGEN`); a flush of a page with cells, a change of a page with a module and
  a change of FPCR give the state a new number, so one compare is the check of all of
  it. The number is a random one of 64 bits, because a program can jump to any 64 bits: until
  2026-12-28 it was a small one in the bits 48 and up, `n << 48` fitted an empty cell, and any
  program could end its machine that way. A look at those bits at every exit closed that as
  well, and made a jump between two modules slower (120 million of them, Node.js in the cloud,
  median of 6: 667 -> 828 ms); the random number costs nothing there. A cell that does not fit calls `find_helper`, which looks into the code TLB. The
  modules are in a table of their own with a fixed size whose entries are typed function
  references that are never null (`../host/jit.mjs`), so the engine does not check the
  type (V8 still compares the bounds). A module has the code of its exits once, not at every exit. A
  bail takes 2^30 off the budget that the module returns, so no module reads a flag for
  it. When there is no module, or on a host without tail calls (a probe at
  `a64_init()`), the module returns to `turns`.
- **Crypto** (`src/jit_crypto.rs`): AES, PMULL, SHA1, SHA2 and SHA512 have code of their own in a
  module, see "Code for the crypto instructions".
- **The rest of FP and AdvSIMD that programs use** (`src/jit_simd.rs`): see "Code for the vector
  instructions of numeric code".
- **What the JIT leaves to the interpreter's code**: MRS (not of NZCV, FPCR and FPSR),
  MSR of FPSR and every FP and AdvSIMD instruction without code in the JIT call the
  function of the interpreter through the table (`helper`). FP in a module is the
  arithmetic of Wasm with a check that the result is finite (else bail: NaNs, infinities
  and flags are the work of the soft float), and only while FPCR rounds to nearest. Flush to zero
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
  PMULL of bytes, CLZ and CLS of vectors, SUQADD and USQADD, FRECPE and FRSQRTE, shifts by a register with a
  count per element, and the other rare FP and AdvSIMD instructions without code are a call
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
  pieces of the code of busybox in them. Each one runs in eight ways: one instruction at a
  time, the handlers alone, `hot` without sequences, `hot`, only modules, both with a low
  limit, and two of these with budgets of 1 to 200 instructions. All must end with the same
  registers, flags and memory and have the same faults at the same places. After a change of
  `hot.rs`, `interp.rs` or `jit.rs`: `node test/fuzz.mjs --seed 1 --count 20`. `node --test` runs
  three programs.
- `test/ops.mjs [--n 3] [--only regex] [--browser] [build ...]`: ns per instruction for each group of vector and
  float instructions (`test/ops.S`), one column per build. For a new group, add a line there first.
- Real hardware (Linux on an M1, 2 x 174000 cases, seeds 11 and 2024): 98.3 % the same. The
  rest is what this CPU does not have on purpose or what no compiler emits: extensions that
  HWCAP does not report (pointer authentication hints, LDAPUR/STLUR, LDLAR/STLLR, FMLAL,
  FRINT64), the alignment check of SP as a base register (SA0; here an unaligned SP just
  works), and exclusives with reserved fields.

## Steps of the JIT (2026-12-24)

Measured with `../test/pod-bench.mjs` on an M1 MacBook Air (Node.js 24 in a Linux VM,
`PREWARM=1`, a new process per run, alternating, medians of 3-7): first pod ms (CPU of
the process with the threads of V8), later pods ms.

| workload | before | after |
| --- | --- | --- |
| nginx | 220 (805), 129 | 184 (531), 125 |
| nginx:alpine | 253 (993), 117 | 191 (615), 109 |
| warm | 257 (845), 150 | 202 (535), 137 |
| glibc text tools | 1567 (2682), 1405 | 1027 (1505), 944 |
| CPU | 2876 (3659), 2715 | 1944 (2264), 1872 |

Kept, in this order (first pod ms):

- Lazy NZCV, a `br` for jumps forward, a `br_table` of only the entries, one shared exit
  for bails, a 32-bit TLB hash: Wasm of an nginx:alpine start 640 -> 566 KB; nginx 225 ->
  197, alpine 281 -> 209, warm 278 -> 230, glibc 1616 -> 1501, CPU 2943 -> 2745.
- One TLB check for the accesses of a block through one base register: 566 -> 521 KB,
  CPU 2745 -> 2680, the others within the noise.
- Only the registers of short loops in locals for the whole call (a jump back over at
  most 5 instructions): CPU with 0 / 5 / 8 / 12 / 24 / any 2390 / 2325 / 2361 / 2453 /
  2495 / 2683; nginx 197 -> 190; busybox AWK 395 -> 332, seq 603 -> 502, mem 513 -> 440.
- LD1/ST1, SHRN, CMxx with zero, UMAXP and its kind, BSL/BIT/BIF, saturating adds, the
  LSE atomics, DC ZVA: glibc 1351 -> 1145, CPU 2290 -> 1916.
- A page forgets after half of its jumps what ran in it: Wasm of nginx 351 -> 275 KB,
  alpine 586 -> 478 KB; nginx 190 -> 184 (process 579 -> 527), alpine 203 -> 197, glibc
  1175 -> 1146 (process 1813 -> 1608), CPU 1933 -> 1957.
- Modules call the next module (94-99 % of the exits go to a compiled block of another
  page): calls from `run_modules` in an nginx start 327k -> 109k; glibc 1127 -> 1065,
  CPU 1958 -> 1940, nginx, alpine and warm the same; busybox gzip 493 -> 450, AWK 304 ->
  276, seq 497 -> 466, int 91 -> 81, the shell loop 232 -> 240 ms. v86 found tail calls
  slower in Node.js 22; in Node.js 24 they pay.
- AES and SHA through the function of the interpreter: glibc 1060 -> 1027.

Tried and dropped:

- Forgetting after a quarter of the jumps instead of half: no better than half.
- The first recompile of a page sooner (at the same count, or twice instead of 4 times
  the count): within the noise for all five workloads then. Twice is the rule since the
  eleventh session: it pays for PostgreSQL on the M4.
- The counters of `run_modules` (budget, pending) in locals of its loop: glibc 1121
  against 1128, CPU 1979 against 2044: noise, and less to gain since modules chain.
- The threshold again with the smaller modules, 15000 / 30000 / 50000 jumps: nginx first
  pod 184 / 180 / 180 and later pods 113 / 123 / 133, alpine 200 / 194 / 193 and 102 /
  113 / 121, warm 206 / 207 / 218 and 132 / 145 / 158. 30000 stays.

Large programs (2026-12-24, third session; Node.js 24 on a 4-core cloud machine that
others use, `../test/app.mjs` with `JITSTAT=1`, medians of 2-4 alternating runs, wall
time): `mysqld --initialize-insecure` (5.7-7.7G instructions, it varies with the timing
of its threads), `mongod` to "Waiting for connections" (173M), `npm --version` (370M).

Where their instructions ran before: MySQL 354M in pages without a module and 111M in
compiled pages after an instruction without code (CRC32C of InnoDB, CNT + ADDV, TBL,
MRS CNTVCT_EL0 in its spin loops), 173M entries of modules of 35 instructions each;
mongod 66M of 183M and npm 227M of 370M in pages without a module: a large program runs
thousands of pages a few times, and the interpreter needs 10-15 ns per instruction
there (npm with `JIT=0`: 5.6 s, with the JIT 5.0 s).

- 4096 slots and freeing the cold pages instead of all (npm dropped everything 4 times,
  mongod twice, MySQL once in some runs), the helper call for CRC32 and the rest of FP and
  AdvSIMD: npm 5.0 -> 4.4 s (instructions in modules 124M -> 194M), mongod 3.1 -> 2.6 s,
  MySQL 41.0 -> 37.3 s on a busy machine (main thread 39.7 -> 36.5 s; 500 instead of 670
  modules, 11M instead of 19M entries from the interpreter).
- `IC IVAU` of code that never ran drops nothing: npm flushed 18354 lines, all of them
  new code; before, each one dropped the page with the counters and the module of the
  functions that were there. MRS and MSR FPSR through the helper: the only instruction
  of a MySQL start that is left to the interpreter is SVC.
- All of it against the start of the session: MySQL 32.2 -> 28.8 s (main thread 31.6 ->
  28.4 s), the whole entrypoint of the image to "ready for connections" 58.3 -> 55.8 s
  (one run each; 760 instead of 1330 modules, the base dropped all pages 4 times), npm
  5.0 -> 4.6 s, mongod 2.8 -> 2.3 s, `node -e` with one hash 0.92 -> 0.94 s. The small
  pods compile the same modules as before (nginx 26 modules of 280 KB, glibc 78, CPU
  52), and their times were within the noise of that machine.

Tried and dropped (third session):

- A lower threshold for large programs: MySQL with 30000 / 8000 / 2000 jumps 29.8 / 28.0
  / 28.5 s (2 runs each, within its noise), npm 4.8 / 5.0 / 7.1 s. With 2000, npm
  compiles 2400 modules of 10 KB: `new WebAssembly.Module` 0.25 ms each and 2 s more in
  the engine (first calls, tier-up), which is what the interpreter needed for that code.
- V8 tiers: `node --liftoff-only` MySQL 70 s instead of 35 s, so the modules run as
  optimised code; a 10 times lower `--wasm-tiering-budget` 38 s (noise); `--no-liftoff`
  npm 8.0 s instead of 4.9 s.

What a jump between two modules costs (2026-12-24, fourth session; `test/micro.S` and
`test/micro.mjs`, loops of 6-7 instructions, an M1 with Node.js 24; the cloud machine
shows the same shape at 12-15 ns):

| loop | ns per instruction | ns per jump |
| --- | --- | --- |
| in one page, registers in locals | 0.15 | - |
| an indirect jump inside the page (through the `br_table`, registers in memory) | 0.55 | 2.4 |
| a direct jump to another page and back | 3.4 | 9.7 |
| an indirect jump to another page | 3.4 | 9.9 |
| a call and a return across pages | 3.0 | 10 |
| a dispatch through a table to 8 pages | 2.7 | 9.3 |
| the same without chaining (`a64_jit_config(3, 0)`: back to `run_modules`) | 2.9-3.9 | 11.5 |
| the interpreter | 3.6-5.0 | - |

So code that leaves its page every 6 instructions is no faster in modules than in the
interpreter, and python (its eval loop is 15 pages, one indirect jump per bytecode: a
loop of `s += i*i % 7` runs 4.7G instructions at 2.5 ns on the cloud machine) and the
C++ of MySQL (35 instructions per entry) are bound by the jumps, not by the code of
V8: TurboFan makes ~130 instructions of x86 for an exit, the checks of the chain, the
tail call and the entry (`node --print-wasm-code --print-wasm-code-function-index=0`
prints them), but that count is not the cost. Two Wasm modules that only tail call each
other through the table take 2.4 ns per call on the M1, as much as a direct tail call
in one module: that is one store and load of the same address per round, ~10 cycles.
What the 40 cycles of a jump most likely are: every module is an instance of its own,
the callee loads its memory base from its instance, and the instance comes out of the
table entry, whose index comes out of loads that need the memory base of the caller
(the pointer of the code TLB, its entry, then the table and the instance of V8). That
is one chain of 6-7 loads from jump to jump which the CPU cannot overlap.

Tried and dropped (fourth session):

- NZCV not built at the exit of a module: the kind and the two operands of the lazy
  flags are stored and the next module loads them, `run_modules` builds the bits after
  the last one (~35 instructions and three branches less per jump). M1: direct jump
  1366 -> 1335 ms, call and return 1415 -> 1369 ms, table dispatch 1243 -> 1267 ms;
  pods glibc 1016 -> 1030, CPU 1898 -> 1907, nginx 179 -> 180 ms. Noise.
- The pc as a parameter of the module instead of a load of the stored pc (no store and
  load of the pc between two modules): direct jump 1330 -> 1300 ms, the others the same.
- Chaining off: see the table; the tail call is worth ~15 % of a jump, the rest is the
  same with a call from `run_modules`.

What follows from it: fewer jumps between instances, not cheaper ones. Code of several
pages in one Wasm function (a region: the pages that jump to each other, counted at the
exits; one `br_table` over the entries of all its pages; a jump to another page of the
region checks the code TLB entry of the target against the slot it was compiled for and
is a `br`) would make a jump cost what the indirect jump inside a page costs, 2.4 ns
and less with the registers of the region in locals. Not built. The other way, all
modules as functions of one instance, needs a module that is compiled again with
every new page, or a host that links them (`WebAssembly.Module` per batch of pages).

What is left for large programs: the time in modules (MySQL: ~3 ns per instruction
against ~1 in a loop; registers are read from memory in every block and written
through, 35 instructions per entry of a module), and cold code in the interpreter.

What is left of an nginx first pod (profile, ~225 ms of CPU on the main thread): the
interpreter 82 ms, JIT modules ~20 ms. The pages below the threshold are the cost now,
not the compiled code.

## The interpreter (2026-12-24, fifth session)

Before, the interpreter was one loop with all kinds in one function. V8 (TurboFan) made
119 KB of x86 of it with 86 locals and a frame of 500 bytes: the head of the loop alone
loaded and stored a dozen of them (`node --print-wasm-code
--print-wasm-code-function-index=<n>` prints it). Now `hot` has what a taken branch and
217 frequent kinds need and no call, so that nothing is spilled around one.

`test/micro.S` with the JIT off, ns per instruction on an M1 (Node.js 24), before / after:
a loop of 5 instructions 3.6 / 2.6, 50 instructions without a jump 3.8 / 2.5, with loads
and stores 3.8 / 2.4, one kind only 3.2 / 1.8, a call and a return across pages 5.0 / 4.2,
a dispatch through a table to 8 pages 4.8 / 3.9.

Pods on the M1 (`../test/pod-bench.mjs`, `PREWARM=1`, a new process per run, alternating,
medians of 3-4; first pod ms, later pods ms): nginx 181 / 122 -> 169 / 108, nginx:alpine
187 / 108 -> 177 / 98, warm 201 / 131 -> 195 / 125, glibc text tools 1027 / 951 -> 1036 /
949 (noise); with `JIT=0` nginx 185 / 160 -> 156 / 129. `app.sh python` 3.36-3.40 ->
3.37 s, the python loop 5.59 -> 5.61 s: no change, their interpreted instructions are
few at a time between two modules, and that way (module, `run_modules`, `run`, the loop,
the entry of the next module) costs what it did. a64-cpu.wasm 191 -> 275 KB (217 kinds
are there twice).

What an nginx start does in the interpreter (30M instructions, 17M of them interpreted):
1.0M jumps to another page (0.86M of them direct or through a register, which stay in
the loop now when the page is in the TLB of code and is not compiled just then), 145k first runs of an instruction
(decode), 112k entries of modules, and 0.33M instructions of kinds that the loop does not
have: FP and AdvSIMD 101k (plus 110k loads and stores of V registers, in the loop now),
REV, CLZ, UDIV and UMADDL 135k (in the loop now), MRS 34k, SYS 13k, atomics and
exclusives 22k.

Tried and dropped:

- Threaded code, one function per kind that ends with `return_call_indirect` of the next
  (the five values as parameters): 9.5 ns per instruction against 6.5 before on the cloud
  machine, 2.55 / 5.7 / 4.6 ns for the first, fifth and sixth loop above on the M1 with
  `hot` in front of it. V8 loads the instance of the callee from the table entry at every
  indirect call, and the memory base from the instance: handler to handler that is a
  chain of loads (memory base, kind, table entry, instance) that nothing can overlap. The same finding as for the jumps between modules. LLVM also makes a
  `return_call` only of a call right before the only `ret` of a function (the Wasm
  backend does not duplicate the `ret`), so a handler needs one exit: the ways out were
  handlers too.
- The same with `hot` calling the handlers of the rare kinds as tail calls and they
  `hot`: 5.7 against 5.45 ns for the call and return across pages with plain calls and
  returns, the rest the same. Plain calls need no tail calls in the build.

Not done: the dispatch is a `br_table`, which is three taken branches per instruction in
the arm64 code of V8 and ~8 cycles even for one kind of instruction without operands that
depend on each other. Fewer dispatches (one kind for compare and branch, for ADRP and ADD,
for the pairs of a function entry) are the next step; the kinds of a page would need the
second instruction marked as run for the JIT. MRS of TPIDR_EL0 and the atomics in the loop.

## Calls between modules (2026-12-24, fifth session)

`test/hop-gen.mjs` and `test/hop.mjs` are two "pages" in bare Wasm that jump to each
other with the checks of the chain (ns per jump, Node.js 24 on the M1 / on the cloud
machine / Chrome 159 on the cloud machine, which is busy):

| how the next page is called | M1 | cloud | Chrome |
| --- | --- | --- | --- |
| a module per page, `return_call_indirect` with the slot out of the code TLB (the JIT before) | 9.5 | 12.5 | 16.7 |
| the same with both pages in one module (one instance) | 9.3 | 12.5 | 13.7 |
| the slot is a constant, the code TLB is only compared with it | 3.7 | 10.5 | 9.1 |
| the slot comes out of a cell at a constant address | 6.7 | 9.6 | 11.6 |
| a call and its return (`call_indirect`, constant slot), per pair | 4.0 | 10.0 | 8.0 |
| one module, a direct `return_call` behind the compare | 2.8 | 5.3-6.2 | 7.7 |
| one function, a `br` behind the compare | 2.2 | 3.7-4.0 | 3.6 |

So the cost was the chain of loads from jump to jump: the instance and the memory of
the callee come out of the entry of the table, and its index came out of loads that need
the memory of the caller. One instance alone does not help (the engine takes the
instance out of the table entry anyway); an index that does not depend on the loads
does, and a return does (the caller has its instance in its frame). With the chain
gone, a jump is bound by its instructions: every check that was taken out of the exit
showed (a flag for bails, the key of the slot, FPCR: m1 1047 -> 929 ms).

Kept (M1, Node.js 24, medians of alternating runs; `micro.S` ms, apps s, pods first /
later ms):

| | before | after |
| --- | --- | --- |
| m1 direct jump to another page and back | 1366 | 1047 |
| m2 indirect jump to another page | 1378 | 1054 |
| m4 call and return across pages | 1416 | 818 |
| m5 dispatch through a table to 8 pages | 1243 | 1216 |
| m6 the same in one page | 1723 | 234 |
| m1 with `node --liftoff-only` | 7755 | 3432 |
| python loop (`x += i % 7`, 3M times) | 5.66 | 5.1 |
| python with imports | 3.38 | 3.31 |
| postgres first start (CPU of the process) | 5.85 (9.75) | 5.91 (10.4) |
| glibc text tools | 1016 / 937 | 973 / 892 |
| CPU | 1903 / 1827 | 1892 / 1819 |
| nginx | 180 / 124 | 182 / 129 |
| nginx:alpine | 185 / 108 | 187 / 113 |
| warm | 200 / 137 | 201 / 143 |

- An indirect jump inside a page (BR, BLR, RET) counts as a jump into the page and
  marks its target, like a direct one: a dispatch through a table inside one page was
  never compiled (m6 6.99 -> 0.93 ns per instruction on the cloud machine).
- Cells: 1024 groups of 256 (1 MiB), the group from 64 words of the page, the cell from
  the instruction. The address is a constant of the module. An address computed from
  the pc at runtime puts the cell back into the chain (m1 1375 ms, as before); the slot
  of the target as a constant of the module is fastest (m1 929 ms) but makes the bytes
  of a module depend on the order in which pages ran, and the engine then compiles the
  modules of the next pod of the same image again (nginx later pods 123 -> 140 ms).
- Calls as calls: a python loop does 102M calls, 102M returns and 81M jumps between
  modules in 4.9G instructions; 99.8 % of the calls come back to their caller. Calls
  inside a page have to be calls too: with a `br` for them, a function that jumps on to
  another page returned to the wrong module (9 % of the calls of python).
- Locals: a module declared 100 locals (136 with vectors) and the baseline compiler
  of V8 makes code for all of them: a jump between two modules took 58 ns in baseline
  code, 25 ns with only the used locals declared. Modules run in that code until
  TurboFan is done.
- `cargo build --release --features dbg` counts the kinds of exits (`a64_jit_stat(20..26)`:
  returns to a caller, calls, calls that came back, that did not, jumps, exits that
  the cell did not predict, returns to `run_modules`).

Not solved in that session (the next section is about it):

- The later pods of the small images are 4 % slower (nginx 124 -> 129, alpine 108 ->
  113, warm 137 -> 143 ms) and the modules are 8 % larger (nginx 280 -> 302 KB, npm
  3.87 -> 4.21 MB; postgres +6 % CPU of the process): the exit has the code of the
  call, of the return and of the cell. Which part costs the later pods was not found.
- Large programs gain little (python 2 %, postgres nothing) although a jump in the
  micro benchmark costs half: their jumps were not bound by the chain of loads, the
  work around them overlaps it. What they pay is the instructions of an exit and an
  entry (NZCV built and stored, registers through memory, the checks) every 16-35
  instructions, and code of the baseline compiler. Regions (several pages in one
  function) remove the exits instead of making them cheaper; not built.
- A python loop interprets 250M of its 4.9G instructions with few bails. It is not the
  start of python (74M instructions) and not the indirect jumps inside a page; the
  interpreter is 5 % of the profile of that loop, the modules are the rest.

## Less code per exit (2026-12-24, sixth session)

A module of a large program is visited for ~30 instructions (python: 45M visits, 32M of
them calls), and V8 made ~70 bytes of x86 per instruction of the program, most of it at
the exits, the entries and the memory accesses. The time of such code follows its size.
Each step made it smaller:

- flags leave a block as the operands of what set them, and only if they may be read;
- one check of a cell (`mmu::XGEN`) instead of the page in the code TLB, its slot, its
  key, FPCR and `pending`; `pending` is looked at when the budget is used up;
- a typed table of a fixed size for the modules, which takes the checks of the signature
  and the bounds out of a call;
- the code of the exits once per module, conditional branches as side exits;
- the pc as a parameter, no hash in the index of the TLB;
- no registers in locals for the whole call: their loads and stores were at every entry
  and exit, and only loops gained from them. Those are Wasm loops now.

Node.js 24 on the cloud machine, before / after, alternating runs (it is a noisy
machine: the minimum for the short ones, medians for the pods and programs):

| | before | after |
| --- | --- | --- |
| `micro.S` 1: direct jump to another page and back, ms | 1864 | 898 |
| 2: indirect jump to another page | 1973 | 1316 |
| 4: call and return across pages | 1575 | 724 |
| 5: dispatch through a table to 8 pages | 2165 | 2213 |
| 6: the same in one page | 946 | 385 |
| python: `compile()` of a module, ms | 46.6 | 35.2 |
| python: objects, lists, dictionaries, ms | 103.7 | 65.8 |
| first pod: glibc text tools, ms (process CPU) | 2460 (3496) | 1716 (2430) |
| first pod: CPU | 3709 (4465) | 2523 (3047) |
| first pod: nginx | 432 (1108) | 429 (934) |
| MongoDB until it listens, s | 1.75 (3.56) | 1.55 (3.10) |
| PostgreSQL, first start, s | 16.5 (27.3) | 11.4 (18.3) |

What did not matter: the size of the data TLB (10, 12 or 14 bits), and whether the
registers of loops live in locals for the call or for the loop (noise; the second is less
code in the JIT).

What is left in a profile of python: modules 50 %, the interpreter 20 % (code below the
threshold and what follows a bail), `find_helper` and `run_modules` 5 %. In the modules
the time is flat: the TLB check and the two memory accesses of a guest load.

## Simple forms and pairs (2026-12-24, seventh session)

42 % of the first nginx pod is `hot`, for code that runs about a hundred times: 17M
instructions, ~28 host cycles each on the cloud machine. 17 % of its samples are at the
start of an arm (the mispredicted dispatch), 16 % in the head of the loop, 39 % right after
a load. Counted over nginx, node, python and the glibc text tools, the 160 most frequent
pairs are 42 % of all steps (60 pairs 32 %, 300 pairs 52 %): a comparison and its B.cond,
ADRP and LDR of the PLT, loads and moves in a row.

M1, Node.js 24, nginx, alternating runs of new processes, medians of 9-14, before / 150
pairs / 160 pairs with the simple forms: first pod 159 / 153 / 153 ms, later pods 98 / 94 /
94 ms; with `JIT=0` first 153 / 143 / 141 ms, later 117 / 109 / 107 ms. Cloud machine,
`JIT=0`, later pods 282 / 285 / 271 ms. glibc text tools 789 -> 786 ms (they run in
modules). a64-cpu.wasm 298 -> 379 KB (gzip 78 -> 87 KB).

The test "random code gives the state of a single step" runs 60000 random instructions
with nearly all pairs and compares with single steps, which know neither forms nor pairs.

The threshold of the JIT does not matter for this pod (30000, 12000, 6000 and 3000 jumps:
the same time, process CPU 878, 1078, 1295 and 1543 ms).

Not kept (2026-12-25): a threshold of 60000 or 120000 jumps saves CPU of other threads
(process CPU of the first nginx pod 859 -> 578 -> 524 ms, wall time the same), but the glibc
text tools take 17 % and 56 % longer. A higher threshold only while the pod is young: the
same trade. PostgreSQL with 12000 and ZooKeeper with 6000 instead of 30000: no change (38.1
and 38.6 s, process CPU 63 and 56 s).

Where the time of a JVM goes (ZooKeeper until its web server runs, 4.6-5.2G instructions,
38 s): JIT modules 52 % (5.8 ns per instruction, twice as much as MariaDB), the hot loop of
the interpreter 22 %, the rest of the CPU 13 %, the kernel and the host 10 %. ~19
instructions per jump between modules, 17 % of these jumps are not the predicted ones. It is
not code that the JVM writes (56 of 1017 modules dropped).
Nothing is lost in the setup of the JVM either: it uses its class archive, 32-bit compressed
pointers and the serial collector. Other shapes of the TLB check in the modules and
transparent huge pages on the host for the memory of the pod did not make it faster.

How much the TLB checks cost at all (2026-12-25): modules without any check, on a toy
kernel with a linear map (an upper bound, no real kernel can do that): AWK 494 -> 519 ms, a
shell loop 575 -> 541 ms, `gzip` 1256 -> 561 ms in the first and 898 -> 561 ms in a later
run. Interpreters gain nothing, so the check is not what makes them slow.

## Regions: several pages in one function (2026-12-24, not kept)

The idea: hot code that spans several pages becomes one Wasm function, so that the jumps,
calls and returns between its pages stay inside. It was built and measured, and it does
not pay. The code is on the branch `wk-cpu-regions` (off by default there: `RLIMIT=0`),
not here.

How many exits a region would keep (dbg trace of every exit of a module, simulated
regions grown along the most used edges):

| workload | instructions | exits | calls and returns | kept inside with 2 / 4 / 8 / 16 / 32 pages |
| --- | --- | --- | --- | --- |
| pyloop | 4820M | 287M (1 per 17) | 72-80 % | 29 / 58 / 79 / 89 / 99.6 % |
| python | 1465M | 74M (1 per 20) | | 30 / 44 / 59 / 66 / 77 % |
| postgres | 2363M | 97M (1 per 24) | | 35 / 50 / 60 / 67 / 70 % |
| npm | | 8M (1 per 45) | | 35 / 49 / 58 / 62 / 64 % |

Only 11-28 % of the exits are plain jumps: a region must keep calls and returns inside.

What was built: one function `main(regs, idx, left, ret, gk)` for up to 32 pages with one
`br_table` over the leaders of all pages; a wrapper per page in the table of the CPU
(element segments of the module, no change of the host); a jump or call to another page
of the region checks the TLB of code (page, slot, the ID of the region) and branches; BR,
BLR and RET look the target up the same way; calls inside a region are jumps, and a RET
returns from a Wasm frame only when its target is the address that the frame waits for
(a fourth parameter of every module). A page that changes, leaves its slot or is compiled
alone ends its region (an ID per slot). Regions grow from samples: a module whose budget
ends at an exit leaves its page (no cost in the hot path, ~1 sample per 100K
instructions), and after `RLIMIT` samples of a page the pages it exchanges exits with
become one function.

Numbers (M1, Node.js, `app.sh`; base = 6ef00a1):

- micro.S (best of 3, first version with a counter per exit): m1 1064 -> 298 ms, m2
  1067 -> 413, m4 831 -> 393, m5 1224 -> 397. Two small pages that call each other in a
  loop are 2.5-3.5 times faster as one function.
- pyloop (3M rounds / 9M rounds / seconds per 1M rounds between them; one run each, the
  noise of the slope is ~5 %): base 5.04 / 13.99 / 1.49; the new module ABI alone 4.93 /
  14.07 / 1.52; sampling without regions 4.94 / 15.04 / 1.68; regions of up to 4 pages
  5.19 / 13.35 / 1.36 (process CPU 6.81 against 5.94 s at 3M); 8 pages 5.37 / 13.86 /
  1.42 (7.51 s); 8 pages with the loop registers in locals 5.56 / 15.16 / 1.60; 16 pages
  5.60 / 15.76 / 1.69 (9.07 s). An earlier round gave 4.93 / 13.28 / 1.39 for 8 pages
  against 4.95 / 15.17 for the base. So: 5-9 % in the steady state at best, nothing or a
  loss for the first 5 seconds.
- python (3 alternating runs, wall / process CPU): base 3.40, 3.37, 3.31 s / 6.3 s; ABI
  alone 3.43, 3.39, 3.36 s; 4 pages 4.49, 4.24, 4.29 s / 12.1-12.6 s; 8 pages 6.22, 6.75,
  6.01 s / 21.5-24.8 s.
- postgres (2 alternating runs): base 5.92, 5.81 s / 10.3 s; ABI alone 5.85, 5.82 s; 4
  pages 7.10, 7.22 s / 18.2-18.5 s.

Why:

- TurboFan needs more than linear time for a large function: a page of 23 KB of Wasm
  25-31 ms, 2 pages (60-90 KB) 125-195 ms, 4 pages (100-130 KB) 230-450 ms, 8 pages
  (180-220 KB) 0.95-1.6 s, 16 pages (390-400 KB) 3.5-5.3 s (Liftoff: 21-31 ms for all).
  Until it is done the region runs Liftoff code, and the threads share the cores.
- The code gets worse with the size: machine code per Wasm byte 1.4-1.7 for a page, 1.8-1.9
  for 2 pages, 2.1 for 8, 2.2 for 16; moves from and to the stack are 7.6 % of the
  instructions of a page and 21.6 % of a region of 2 pages (the registers of loops in
  locals over the whole function make it worse, see above).
- The calls between modules are cheap already (cells, Wasm calls and returns), so what a
  region saves per exit is small, and every instruction more in the exit path costs:
  pyloop takes 57M exits per second. A counter per exit with a shadow stack of return
  addresses +9 %, a sample every 4096 exits +5 %, the wrappers ~5 %.
- Concatenation alone (8 pages in one function, every exit still through the cells) is
  21 % slower than modules of one page (1.99 against 1.65 s per 1M rounds).
- Calls as jumps and returns as Wasm returns do not mix: a return landed in the wrong
  frame and unwound all of them (+26 %); hence the return address as a parameter.

Not tried: regions of single functions of the program (a few hot blocks of each page
instead of whole pages), which would keep the Wasm function small.

## Large programs: where the time goes (2026-12-25, eighth session)

Python (`import http.server, ssl, sqlite3, json`), PostgreSQL (first start with initdb),
`npm --version`, `mysqld --initialize` and a JVM (ZooKeeper until its web server runs)
with `../test/app.mjs`, Node.js 24. The cloud machine has 4 shared x86 cores (times vary
by 10-20 %), the M1 is quiet.

A build with `--features prof,dbg` counts (`src/prof.rs`, report of `test/prof.mjs`):
every instruction that runs, by kind and by how it ran (Wasm code of a module, with a
call of a function of the CPU, through the function of the interpreter, left by a module
to the interpreter, or in the interpreter in a page without a module, half way to one or
with one); why `run_modules` went back to the interpreter; the pages by their dispatches;
per module which instructions ran how often (a second memory of each module holds the
counters and the list of its instructions); the blocks that ran most; and the calls
between modules by the instructions that ran until they came back. The counts add up to
the count of the CPU (python: 1466M and 1466M).

| | python | npm | postgres | ZooKeeper | mysqld |
| --- | ---: | ---: | ---: | ---: | ---: |
| instructions | 1465M | 364M | 2363M | 4.6-5.8G | 6.6-7.3G |
| modules | 190 | 280 | 586 | 1043 | 505 |
| wall time, cloud, s | 6.4 | 3.5 | 10.5-13.6 | 33-39 | 32 |
| CPU of the process, s | 11 | 7 | 16-21 | 48-58 | 41 |
| wall time, M1, s | 2.70 | | 4.85 | | |
| main thread: Wasm code of modules | 61 % | 15 % | 41 % | 51 % | 56 % |
| loop of the interpreter | 14 % | 44 % | 25 % | 23 % | 16 % |
| `run`, handlers, `run_modules`, `find` | 8 % | 12 % | 13 % | 13 % | 9 % |
| interpreted instructions | 98M | 168M | 281M | 600M | 370M |
| of them: page has no module, first half | 42M | 107M | 115M | 342M | 142M |
| page half way | 33M | 46M | 78M | 171M | 97M |
| page has a module | 23M | 15M | 88M | 85M | 131M |
| compiled instructions that ran < 1000 times | 50 % | 75 % | 61 % | 52 % | 47 % |
| calls between modules that came back | 29M | 1.3M | 30M | 73M | 60M |
| of them after <= 4 / <= 8 instructions | 34 / 35 % | 10 / 31 % | 2 / 18 % | 37 / 46 % | 3 / 49 % |

- An interpreted instruction costs 10-20 ns on the cloud machine and 5.5-6.3 ns on the
  M1, one in a module 2.7-4.9 and 1.1-1.4 ns: the 6-17 % of the instructions that are
  interpreted (46 % for npm) are 20-55 % of the main thread.
- Nothing in the modules is slow by its kind: helpers run <= 0.1 % of their
  instructions, modules bail 0.5-1.8M times per program (loads and stores that miss the
  TLB). 90 % of the instructions of modules come from 11-18 % of the compiled bytes;
  blocks are entered for 5.5-8.5 instructions, modules for 17-19.
- python leaves the modules for the interpreter 3.7M times: 2.2M for a page without a
  module, 1.0M for an instruction that its module does not have as an entry, 0.5M bails.
- V8 (perf with `--perf-prof`, python on the cloud machine): its threads (TurboFan) are
  36 % of the samples of the process. On the main thread the modules run in TurboFan code
  (34 % of the process; baseline code 0.5 %), the baseline compiler is 1.3-1.8 %. What the
  engine does on the main thread per module: 100 us + 5.8 ns per byte for `Module`, 40 us
  for the instance, 28 us + 41 ns per byte for the first call (the lazy baseline
  compile): 228 ms of the 7 s of python, ~140 ms of 2.7 s on the M1.
- The interpreter is flat: npm runs 168M instructions in 122M dispatches (38 % pairs)
  with 1.0M first runs; the head of the loop is ~9 % of its samples, the rest is spread
  over the arms.

Kept: **small functions in the place of their call** (see Design). python and the JVM
call one function 10M and 7M times: `bti c; ldr x0, [x0, #8]; ret`, the resolver of TLS
descriptors of glibc, through BLR. python: 9.4M calls run in place, the calls between
modules fall from 31.9M to 22.5M. Alternating runs, base -> with it, medians:

| | cloud (x86) | M1 |
| --- | --- | --- |
| python | 6.45 -> 6.02 s (5 pairs), 6.43 -> 5.47 s (7 pairs, same build off / on) | 2.705 -> 2.69 s (12) |
| postgres | 10.6-13.1 -> 10.2-10.5 s (2) | 4.85 -> 4.83 s (4) |
| npm | 3.69 -> 3.47 s (5) | |
| ZooKeeper, ns per instruction | 7.07 -> 6.85 (4, 5 runs) | |
| first pod / later pods: nginx | | 157 / 94 -> 158 / 93 ms (5) |
| nginx:alpine | | 170 / 88 -> 172 / 90 ms |
| warm | | 153 / 89 -> 155 / 89 ms |
| glibc text tools | | 802 / 712 -> 800 / 716 ms |
| CPU | | 1488 / 1415 -> 1498 / 1424 ms |

It pays on the x86 machine (python -7 to -15 %) and changes nothing on the M1: there a
call of a module and its return cost ~1.6 ns (15 ms for 9.4M), so for that CPU the jumps
between modules are not what a large program waits for. That also answers "regions of
single functions" above: on the M1 there is nothing to gain from fewer jumps. In the JVM
many of these calls go to changing targets (9.4M in place, 12M were calls after all).
a64-cpu.wasm 379 -> 387 KB.

Tried and dropped (the knobs are not in the code any more):

- A lower threshold and less code per module. M1, python, medians of 3-5: threshold
  30000 jumps 2.67-2.75 s, 15000 3.17 s, 8000 2.87 s; a module again after 2x or 1x the
  count instead of 4x: 2.76, 2.79 s. Only the blocks behind entries that 1 of 16 jumps
  marked, without forgetting at half time: 2.79 s with 8000 (process CPU 5.8 against
  5.0 s), 2.93 s with 4000, 2.76 s with 30000. The modules get only 12-20 % smaller
  (91k -> 73-80k instructions) and the exits to the interpreter for an instruction that
  is no entry go from 1.0M to 2.7-3.4M: a program runs in phases, and which code will run
  less than 1000 times cannot be told from the jumps before the compile. npm on the
  cloud machine with 30000 / 15000 / 8000: 3.46 / 3.58 / 3.81 s, 282 / 467 / 688 modules,
  process CPU 6.9 / 8.9 / 10.9 s.
- The JVM drops 3200 pages per start with `IC IVAU` and 2500 of its pages never get a
  module. A page without a module that kept its count of jumps when its code changed:
  the interpreted instructions do not fall (805M, 775M -> 837M, 808M), no change of
  the time.

Not tried: functions with forward branches in the place of their call (mysqld and the
JVM have half of their calls come back within 8 instructions, most of those with a
branch); it could only pay where the first step did. What is left on the M1 is the code
inside the modules (1.2 ns per instruction, ~5 cycles: registers that go through memory
at every block of ~7 instructions) and the interpreter for code that runs a few hundred
times; both need another design, not another step.

## Newer extensions of Arm (2026-12-25)

Would ARMv8.1 to v9.2 make the pods faster? No. An extension helps a real CPU because the
hardware does more per instruction; here it only helps if the programs use it and one Wasm
operation does its work. Node.js 26 on a 4-core cloud machine that others use (noise ~15 %).

What the programs and libraries of 14 images use (nginx with glibc and musl, Python, PostgreSQL,
Node.js, Debian, Redis, httpd, MariaDB, Temurin, Go, Ubuntu, Alpine, busybox; disassembled):

| extension | used by | here |
| --- | --- | --- |
| FlagM, FlagM2, FRINTTS, WFxT | nothing | no |
| CSSC, LRCPC3, RNG | libcrypto (and the BoringCrypto of Go) | no |
| I8MM, BF16, FHM | codecs, the search module of Redis | no |
| SVE, SVE2 | codecs, libmvec, the search module of Redis, libcrypto | no: the vectors of Wasm have 128 bits, like AdvSIMD (not measured) |
| PAC, BTI | every distribution | NOPs, there is nothing to gain |
| SHA512, SHA3 | libcrypto, Go, Node.js, GnuTLS, libgcrypt | SHA512 pays since the JIT has code for it (2026-12-26), SHA3 changes nothing |
| MOPS | memcpy, memmove and memset of glibc 2.39 and newer, libcrypto | tried, below the noise |

- SHA512 and SHA3 (EOR3, RAX1, XAR and BCAX as code of the JIT, SHA512* through the helper):
  `openssl speed` with 8 KiB, SHA-512 72 -> 37 MB/s, because the scalar code is good code for the
  JIT and the instructions are a call each. SHA3-256 76 -> 82 MB/s (noise: OpenSSL does not use
  them there). Not reported, not kept. SHA1 has the same problem: OpenSSL without the
  extension does 90-134 MB/s, with it 39-65. SHA-256 is about the same both ways.
- MOPS (CPYF*, CPY* and SET* with `memory.copy` and `memory.fill`): a memcpy of up to 32 bytes
  takes the same time, 64-256 bytes half, 4 KiB 465 -> 83 ns, 1 MiB 160 -> 52 us. But the copies
  of real programs are small: ~1 % fewer instructions (Python 1497M -> 1485M, PostgreSQL
  2638M -> 2607M, nginx 29.9M -> 29.6M), and no time beyond the noise. It also needs a wider
  `hwcap2` in the interface with the kernel (HWCAP2_MOPS is bit 43). Not kept.

What the search did find: plain ARMv8.0 vector instructions that had no code in the JIT.
Now EXT, TBL/TBX, UZP/TRN/ZIP, INS and DUP of elements, the shifts, the long, wide and
by-element arithmetic, CMTST, CNT, ADDV and the pairwise long sums have some. An
interpreted vector instruction counts as 4 jumps for the compile of its page
(`SIMD_HEAT`), because vector code has long blocks and few jumps: without it, ChaCha20
runs at ~20 MB/s for the first second. PMULL takes 4 bits at a time, and AESMC and AESIMC
work on whole words. Before -> after:

- `openssl speed` with 8 KiB: ChaCha20-Poly1305 4 -> 90-160 MB/s, AES-128-GCM 15 -> 22-42,
  AES-256-CBC 23-27 -> 29-45, SHA-1, SHA-256 and SHA-512 the same.
- Glibc text tools 1624 -> 1275 ms (first pod) and 1200 -> 960 ms (later pods), 3 rounds. The
  standard library of Python (imports of `http.server`, `ssl` and `sqlite3`) 4.3 -> 3.7 s, 6 rounds with
  the order swapped. JSON and string work in Python 3.6 -> 3.1 s, 3 rounds. nginx (370 -> 365 ms) and
  `npm --version` (3.2 -> 3.2 s) are the same.

LDAPUR and STLUR were reported (ILRCPC) but decoded as undefined: programs that use them died
of SIGILL. difftest missed it, because the Cortex-A76 of QEMU does not have them either; the
class runs as a Neoverse V1 now.

## CRC32 (2026-12-26)

An instruction of CRC32 or CRC32C was a call of the interpreter's function, which looked up
one byte after the other in one table. Wasm has no instruction for it. Now there are 8 tables
per polynomial (16 KB for both), so the bytes of an instruction are looked up side by side, and
the JIT has the lookups in the module.

Who runs them (counted by the CPU): PostgreSQL (WAL, 1.0M
until it is ready), MySQL (InnoDB, 17M of 17.6G instructions until it is ready), `hash/crc32` of
Go (so gzip too), `java.util.zip.CRC32` and `CRC32C`, liblzma. None at all: the start of nginx,
Python, Node.js and `java -version`, and gzip and `cksum` of Debian.

Headless Chromium, 4 cloud cores, a new browser per run, medians, before -> after:

| workload | runs | before | after |
| --- | --- | --- | --- |
| loop of CRC32X | 5 | 268 MB/s | 1108 MB/s |
| three streams of CRC32CX | 5 | 379 MB/s | 934 MB/s |
| loop of CRC32B | 5 | 121 MB/s | 286 MB/s |
| Go CRC32 / CRC32C | 5 | 269 / 270 MB/s | 1174 / 1144 MB/s |
| Go gunzip / gzip | 5 | 121 / 61 MB/s | 194 / 76 MB/s |
| Java CRC32 / CRC32C | 5 | 269 / 271 MB/s | 1077 / 1061 MB/s |
| PostgreSQL, first start and a load of 230,000 rows (CPU) | 9 | 12.6 s (21.0) | 12.3 s (20.4), noise |
| MySQL, first start and a load of 65,000 rows (CPU) | 5 | 48.7 s (62.0) | 47.5 s (58.5), noise |
| nginx, first / later pods (CPU) | 30 | 282 / 258 ms (2.92 s) | 281 / 257 ms (2.91 s) |

The same on an M4 (Chrome 159, 5 runs, nginx 12, PostgreSQL 6): CRC32X 410 -> 1777 MB/s, three
streams 1047 -> 3262, CRC32B 240 -> 375, Go CRC32 / CRC32C 412 / 398 -> 1889 / 1636, gunzip / gzip
199 / 107 -> 331 / 139, Java 373 / 395 -> 1817 / 1675 MB/s; PostgreSQL 4644 -> 4415 ms (CPU 8.87 ->
8.65 s); nginx 84 / 75 -> 83 / 75 ms. A C loop with one table and without these instructions got
378 -> 365 MB/s there, slower in all five runs, for no reason that we know; the one with eight
tables stayed the same (1439 -> 1440).

- Not reporting CRC32 (the way of SHA1 until then) would have been faster than the old code, but not than the
  new one: Go 553 MB/s, Java 398 and 517 MB/s.
- The larger tables alone, still behind the old call: Go 743 and 612 MB/s. A call that gets the
  values and not the registers in memory: as fast as the lookups in the module for one stream,
  833 against 1064 MB/s for three streams and 192 against 282 MB/s for CRC32B.

## What the modules wait for (2026-12-25, ninth session)

No change of the CPU came out of this session, only numbers and tools: `JIT_CONFIG=key=value,...`
of `../test/app.mjs` and `../test/pod-bench.mjs` and `&jit=` of the browser page call
`a64_jit_config`, so one build compares its own settings; `pod-bench.mjs` has the workload
`python`; `../test/browser/run.cjs` runs its queries in the other order every second time and
prints the CPU time of all processes of the browser.

Machines: a Ryzen 9 5900X (a Linux VM with 4 cores on a PC that does nothing else, Node.js
24: medians and minima of alternating runs agree within 1-2 %) and the cloud machine (4
shared Xeon cores) for headless Chromium 159 and Firefox 162. The workload is the Python
start of the session before: 1497M instructions, 1340M of them in 192 modules (4.14 MB of
Wasm) and 156M interpreted; on the Ryzen 3.1-3.2 s on the main thread and 5.8-6.0 s of CPU
of the process.

Where the time goes:

- **The modules are bound by the amount of host code, not by what an address waits for.**
  Extra work at each of the 372M TLB checks (rounds of two loads and two rotations: 1, 2
  and 4 rounds) costs +300 / +650 / +1130 ms when its result goes into the address of the
  access, and +280 / +670 / +1070 ms when the result is thrown away. So the host does not
  wait for the address: a check that gives it sooner (a linear map of a part of the
  address space, a page that is predicted) can only pay by being less code. One x86
  instruction at every check is ~43 ms (1.3 % of the main thread), the whole check (~11
  instructions) ~15 %.
- The checks by their base register, loads + stores: sp 28M + 29M, x29 3M + 3M, x19-x28
  74M + 35M, the other registers 122M + 18M, no register with a displacement 50M + 9M. A
  page per register that is compared first would save at most 6 of the 11 instructions,
  for sp and x29 ~1.3 % of the main thread, and one compare has no value for "no page yet"
  that an address cannot have (a load at `0 - 8` must be a SIGSEGV). Not built.
- A call of a module and its return are 18 ns on the Ryzen (without the small functions in
  the place of their call, `JIT_CONFIG=4=0`: 9.4M more of them, +170 ms), between the
  1.6 ns of the M1 and the ~100 ns of the cloud machine. The 20M that are left are ~11 % of
  the main thread there.
- `run`, `find`, `run_modules` and `find_helper`, the way between the interpreter and the
  modules, are 6.3 % of the main thread (8.4 % for the glibc text tools): ~55 ns for each
  of the 3.5M entries of a module from the interpreter. It is not their instructions, the
  profile is spread over loads that miss the caches of the host.
- The interpreter runs these programs at 4.6 ns per instruction (Python with `JIT=0`: 7.5 s;
  the shell loops of `cpu`: 3.8 ns), and its machine code is short: 13 x86 instructions for
  the head of the loop, ~28 for a pair. What costs is the dispatch that the host does not
  predict. One mix of ten simple kinds as a loop of L instructions without a jump inside
  (120M instructions, `JIT=0`, cloud machine): L = 50 and 500 run at 3.2 and 2.8 ns per
  instruction, L = 5000 and 50000 at 11.3 and 12.3 ns: ~8 ns for a dispatch that is new to
  the host. Real code is in between: a table with the kind that followed the last two
  kinds knows the next one in 78 % (Python), 85 % (nginx) and 88 % (nginx with `JIT=0`) of
  the dispatches, and the host knows more than that. Fewer dispatches were the last step
  (pairs); the rest is code that runs for the first few times, and for that the host has
  no history.

What V8 does (Node.js 24, x64, `--print-wasm-code`):

- 190 of the 192 modules of Python are compiled again by TurboFan: 2.7 s on other threads,
  ~0.65 us per byte of Wasm, and more per byte for a larger function. The baseline code
  counts down a budget (13M) by the size of the code that ran, at returns and at jumps back
  in a loop: a function of 21 KB is optimised after ~620 visits, a small one later. Baseline
  code is ~2.3 times slower (`--liftoff-only`: 7.1 against 3.1 s).
- A module starts with ~24 x86 instructions (two stack checks and the `br_table` of its
  entries). `call_indirect` and `return_call_indirect` through the typed table of a fixed
  size still compare the bounds and multiply the index by the size of an entry, then load
  the instance and jump through the table of code pointers; only the check of the type is
  gone.
- A load that is folded into a compare, XOR or SUB is emitted twice (the second one dead).
- A typed table of 65537 entries costs ~7 ms per pod at the start, one of 4097 under 1 ms.

Tried and dropped (not in the code):

- **Several functions per page**, one per run of blocks (2 to 16 per page, 16 slots of the
  table per page), so that TurboFan compiles less and smaller functions. Ryzen, Python,
  main thread / process CPU in ms: one function 3170 / 5960, 8 functions 3190 / 5395, 16
  functions 3490 / 5700; in a later series 4 functions 3380 / 5660 against 3100 / 5760.
  The process saves 5-10 % and the main thread pays for it: small functions stay in
  baseline code for longer (with a budget of a tenth, 16 functions are as fast as one:
  3230 and 3260 ms). Pods, first / later ms (process CPU of the first): nginx 218 / 144
  (461) -> 210 / 158 (381), glibc text tools 821 / 718 (1154) -> 843 / 768 (1122). Even
  with one function per page that build was slower for pods (nginx later pods 145 -> 157
  ms) by the larger table and the slot of an entry that has to be looked up.
- **Calls of modules at the place of the call.** A BL whose cell fits calls the module
  there (`call_indirect`), checks that the pc came back and branches to the block behind
  the call; everything else falls to the code of the exits as before. That spares the way
  through the shared code and gives the host one indirect call per place. +75 bytes of
  Wasm per call, modules of Python 4.14 -> 4.51 MB. Same build off / on, Ryzen, Node.js,
  main thread / process CPU in ms, three series of alternating runs: Python 3070 /
  5800 -> 2975 / 6005, 3040 / 5845 -> 2990 / 5975, 3055 / 5785 -> 2980 / 5955; pods first /
  later: `cpu` 1415 / 1399 -> 1390 / 1354, glibc text tools 785 / 708 -> 778 / 695, nginx
  194 / 138 -> 199 / 139 (process CPU of the first pod 406 -> 426). Cloud machine, Node.js:
  Python 3355 -> 3250 ms (8 runs, process 6070 -> 6345), first start of PostgreSQL 5.93 ->
  5.84 s (3 runs). Headless Chromium 159 on the cloud machine: Python 4460 -> 4420 ms, CPU
  of all processes 9.47 -> 9.84 s; nginx with the warm-up, first / later pods 440 / 399 ->
  447 / 415 ms, CPU 3.83 -> 4.07 s; Firefox 162: Python 4.87 -> 4.89 s. So 2-3 % of the
  main thread for programs with many calls, where a quiet machine can show it, for 3-4 %
  more CPU of the process, and nothing for the first pod. Not kept. The tests of the CPU
  and `e2e/check.cjs` in Chromium and Firefox passed with it.
- **The same for jumps** (B and BR to another page as a `return_call_indirect` at the
  place): Python on the Ryzen 3040 ms without, 2990 with the calls, 3125 with the calls
  and the jumps through a register, 3065 with all jumps; modules 4.14 / 4.51 / 4.53 / 4.96
  MB. The loop of the Python interpreter jumps to another target each time, so the cell
  does not fit.
- **The threshold again, on x86**: 15000 jumps instead of 30000, Python on the Ryzen
  3130 / 6190 against 3100 / 5760 ms.

A pitfall of the measurement: `run.cjs` ran its queries in a fixed order, and the second
browser of a pair was faster. Python looked 6 % faster with the calls at the place (6 of 6
pairs); with the order swapped every second time it is 1 %.

What is left is what the session before said, now with numbers for x86: the code inside
the modules (the TLB check ~15 %, registers through memory), the calls between them (~11 %,
of which the place of the call gets 2-3 %) and the interpreter for code that is new to the
host. None of them is one step.

## What an instruction costs, and ideas from outside (2026-12-25, tenth session)

Two research sessions collected ideas (other Arm64 emulators and papers; fast Rust and Wasm
code, V8), and this one measured them. Two changes of the CPU came out of it: it does not
report SHA1 and SHA2 any more, and the table at the top of a module has an entry per block
instead of one per instruction (both below). What also stays is a tool: `JIT_CONFIG=20=1` makes the modules count what they do, and `JITSTAT=1` of
`../test/app.mjs` prints the counts and the bytes of Wasm by what they are for. Times are
from Node.js 24 on a Ryzen 9 5900X (a VM with 4 cores on a PC that was in use: medians of
alternating runs of new processes; under ~3 %, and ~5 % for an nginx pod, is noise).

What the modules of a Python start do (`import http.server, ssl, sqlite3, json`: 1341M
instructions in 192 modules, 3.3 s of main thread), per 100 instructions: 38 loads and 65
stores of registers, 26 TLB checks and 10 accesses that share one, 12 blocks, 5.4 dispatches
at the top of a module, 4.7 saves of the flags, 3.8 exits to another page (1.65 calls, 1.7
returns, 0.5 jumps). The first start of PostgreSQL (2486M) and `mysqld --initialize` (6991M)
have 20 and 19 TLB checks, 55 and 77 stores, 39 and 33 loads, 14 and 9 blocks per 100. Of the
4.14 MB of Wasm of Python (45.6 bytes per instruction, 7.4 instructions per block) the TLB
checks are 26 %, the stores of registers 14 %, their loads 7 %, the flags 6 %, the exits with
their pc and the shared code 6 %, the budget 4.5 %.

- **An instruction more costs 0.15-0.2 ns, wherever it is.** Junk at every TLB check (354M
  per start), main thread: nothing 3295 ms; a chain of 1, 2 and 4 loads with a rotate whose
  result goes into the host address 3460, 3505 and 3830 ms; the same chain beside the
  address 3335, 3510 and 3945 ms; 4 stores 3495 ms. (Junk that only computes is removed by
  TurboFan.) So the modules are bound by the number of host instructions, about 9 per
  instruction of the program. By the counts and V8's machine code: the TLB checks are ~32 %
  of them, the ways between modules ~23 %, loads and stores of registers ~11 %, the work of
  the instructions ~20 %.
- **The TLB check is 11 x86 instructions** and 10 are needed: copy, shift, mask and add for
  the entry, add and shift for the page of the last byte, compare with the tag in memory,
  branch, load of the addend, add. The eleventh is a load of the tag that nothing uses: V8
  folds the load into the compare and emits it once more (a Wasm load can trap). A load into
  a local that is compared then is the same count.
- **A call of a module and its return are ~110 x86 instructions** (the 18 ns of the ninth
  session): ~45 before the call (the cell and its compare, the bounds of the table, two loads
  of the entry, five arguments, and three spills and five reloads around the call of
  `find_helper` that does not run), ~27 in the callee (frame, two stack checks, dispatch), ~15
  for the return, ~24 after it (compare of the pc, dispatch).

What the ideas can give, by these counts:

- One TLB check for several blocks: 13 % of the checks of Python go through a base register
  that had a check with the same value in the same visit of the module (PostgreSQL 8 %,
  MySQL 19 %). That is the upper bound, 3-6 % of the time in modules, before the cost of the
  bookkeeping. Not built.
- PLT stubs compiled at the call: 2.5M of the 51.7M exits of Python are a `BR x16` or
  `BR x17`. Under 1 %.
- Loops of several blocks as Wasm loops, and registers that stay in locals from block to
  block: 16M of the 73M dispatches are jumps back inside a page, and a block loads ~3
  registers. ~1 % each.
- Branch hints (`metadata.code.branch_hint`, Chrome 137): the rare paths with a call cost
  the 8 spills and reloads of a call above, under 1 %; v86 found none either. Built and
  measured in the eleventh session (below): no gain.
- Spin-wait hints that end the time slice, and a clock from the count of instructions:
  Python and PostgreSQL run no YIELD or ISB and read the clock 500 and 3400 times.
  `mysqld --initialize` runs 34M hints in 7.7G instructions (under 2 %, and the kernel would
  have to yield) and reads the clock 384k times.
- The build: an interpreted nginx pod (`JIT=0`, first / later pods, ms) with Rust 1.100
  204 / 184, Rust 1.97 (the one of the release) 210 / 187, nightly 219 / 185, LLVM's hot-cold
  splitting 223 / 188, `wasm-opt -O3` 208 / 184; partial inlining, and `wasm-opt` with
  `--low-memory-unused -tnh --converge` or `--flatten --rereloop`, were no faster either. All
  noise.

The interpreter:

- Junk in the loop, 6, 10 and 18 host instructions more per instruction: nginx with `JIT=0`,
  later pods 183 -> 202, 215 and 224 ms, first pod 219 -> 221, 224 and 253 ms; with the JIT,
  first pod 233 -> 228 and 227 ms (6 and 10 more). Python with `JIT=0` 8700 -> 9375 and
  9605 ms: 0.07 ns per instruction more. The first pod does not wait for the instructions of
  the interpreter.
- Operands decoded ahead (built): a decoded instruction of 8 bytes (kind, rd, rn and the
  word) instead of 2, so that a handler reads rd and rn as bytes and never the code of the
  program. V8's code of `ADD Xd, Xn, #imm` goes from 14 to 11 instructions and the head of
  the loop from 13 to 11. Python with `JIT=0` 8110 -> 7920 and 8700 -> 8845 ms (two series),
  nginx with `JIT=0` first pod 219 -> 221, later pods 198 -> 205 ms; with the JIT 224 -> 238
  and 173 -> 160 ms. Noise, for four times the memory per page of code (the test had 1024
  pages; 4096 would need more than the 16 MiB of the CPU). Not kept.
- The kinds of the next two instructions read before the current one runs, so that the jump
  to the next handler has its target sooner: V8 keeps both on the stack. Python with `JIT=0`
  8470 -> 8930 ms, later nginx pods 219 -> 233 ms. Not kept.

In headless Chromium 159 (the cloud machine, `../test/browser/run.cjs`, every run in a new
browser; `&cpu=name` of the page takes another build):

- Operands decoded ahead, nginx, 16 runs: first pod 462 -> 476 ms, later pods 423 -> 424 ms,
  CPU of all processes 5.36 -> 5.28 s. The next kinds read ahead, 12 runs: 406 -> 410 ms and
  374 -> 386 ms. No gain there either.
- Several functions per page (the build of the ninth session, 1 / 4 / 16 functions), the
  Python start, 6 runs: first pod 5060 / 5065 / 5163 ms, later pods 4313 / 4301 / 4448 ms, CPU
  of all processes 15.5 / 15.7 / 15.5 s. Chromium does not save the 5-10 % of compiler time
  that Node.js 24 saved, so a loop that makes V8 optimise a function at once (a hot and a cold
  function per page) has nothing to win.

**SHA1 and SHA2 are not reported any more**, the one change of the CPU (they are again since
2026-12-26, see "Code for the crypto instructions"). An instruction of
them does the work of four rounds in a helper, so it cannot be faster than the code that a
program has for a CPU without them, and the call comes on top. `openssl speed` with 8 KiB in
MB/s (Ryzen, Node.js 24), and a Go program (`crypto/*` of Go 1.27):

| reported | SHA-1 | SHA-256 | AES-128-GCM | AES-128-CTR | AES-128-CBC | Go SHA-1 | Go SHA-256 | Go AES-GCM |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| all (before) | 90-97 | 66-71 | 46-48 | 81 | 84 | 81-88 | 69-75 | 51 |
| not SHA1, SHA2 (now) | 210 | 123 | 46 | 83 | 83 | 87 | 64-66 | 53 |
| not AES | 99 | 68 | 69 | 182 | 140 | 87 | 73 | 12 |
| not AES, PMULL | 94 | 68 | 55 | 172 | 127 | | | |
| none of the four | 204 | 124 | 54 | 178 | 110 | | | |

OpenSSL (Python, Node.js, nginx, PostgreSQL, cURL, the `sha*sum` of Debian) has assembly and
NEON code for both ways. Go has only table code for AES, so AES and PMULL stay reported.
Headless Chromium 159, 128 MiB through `hashlib` of Python, 6 runs: SHA-1 first pod 2733 ->
1701 ms, later pods 2412 -> 1429 ms, CPU of all processes 8.3 -> 6.2 s; SHA-256 3159 -> 2396
ms, 2838 -> 1957 ms and 9.8 -> 8.0 s. The instructions still run for a program that does not
ask.

Not built, from the research: wide arithmetic (`i64.mul_wide` for UMULH: not on by default
in Chrome), relaxed SIMD (only for the vector code of crypto), and a profile-guided build of
the CPU: it moves blocks and decides about inlining in the interpreter and the helpers, V8
lays the code out again, and the first pod neither got faster with 3 host instructions less
per instruction nor slower with 6 more.

### The second round of the research: other designs

**The table at the top of a module has an entry per block**, the second change. The
`br_table` covered every instruction from the first block of a module to its last: 645
entries for 34 blocks in the modules of an nginx start, 847 for 65 in Python. The baseline
compiler of V8 has no jump table: it makes a tree of compares with a jump per entry (~14
bytes of machine code each), and the optimising compiler makes a block per entry. A test
that made every table 1024 entries long showed that this costs: nginx pods in headless
Chromium +5 % and the CPU of all processes +7 %. Now a map in memory gives the number of the
block (see Design): one load more per dispatch, and a table of 34 entries. The modules are
4-5 % smaller. Same build, old table (`jit=5=0`) -> new, first pod / later pods / CPU of all
processes:

| headless Chromium 159, cloud machine | first pod, ms | later pods, ms | CPU of all processes, s |
| --- | --- | --- | --- |
| nginx (16 runs of 3 pods) | 494 -> 475 | 480 -> 457 | 5.30 -> 4.92 |
| glibc text tools (8) | 1597 -> 1469 | 1509 -> 1419 | 9.50 -> 8.48 |
| Python start (6) | 4827 -> 4499 | 4682 -> 4375 | 27.2 -> 23.5 |

These browsers had the incognito context of Playwright, whose OPFS is in memory: every read
of a layer took ~1 ms, a constant in all of these times. With a profile on disk
(`PROFILE=1`, as a real tab), 6 browsers each in turns, old table -> new: first nginx pod
329 -> 310 ms, a Node.js server 1295 -> 1194 ms; CPU of all processes 2.58 -> 2.44 and 4.66
-> 4.21 s. Where the time of seven first pods goes, as charts over time: "Traces of a first
pod" in `../AGENTS.md`.

The prototype before it (maps in statics) gave the same in two more series of nginx (535
-> 500 and 509 -> 492 ms, CPU 5.56 -> 5.08 and 5.28 -> 4.98 s) and one of Python (4619 ->
4330 ms, 26.7 -> 22.7 s). Node.js 24 on the Ryzen: nginx first pod 365 -> 354 ms, later pods
144 -> 143 ms, CPU of the process for the first pod 776 -> 682 ms (10 runs); Python 3090 ->
3040 ms, main thread 3070 -> 3030 ms, process 5610 -> 4590 ms (5 runs). So the gain is what
V8 does not have to compile: the main thread of a machine with free cores hardly changes,
and the 4 shared cores of the cloud machine give the time back. A map is freed when no
module of a page uses it any more, at the next compile that finds none free: pages are
compiled by the interpreter, when no module runs. A build with 12 maps (frees and the old
table all the time) ran Python and PostgreSQL.

What the research asked to count first, and what came out:

- **A direct segment instead of the TLB check** (the private memory of a process in one
  block of host memory, so that an access is a subtract, a compare and an add; the kernel
  would copy at fork instead of sharing). The modules count where their checks go
  (`JIT_CONFIG=20=1`): Python 354M checks, 25 % stores and 68 % loads from pages that the
  program has written, 15 % through SP, 22 % below the area of mmap (the data of the program
  and brk); PostgreSQL 497M: 27 %, 57 %, 17 %, 59 %; a shell loop of busybox 1120M: 25 %,
  54 %, 18 %, 1 %. So 79-93 % of the accesses go to private pages (for PostgreSQL the shared
  buffers count too), more than the 70 % that the idea needs, but they are in three areas of
  the address space (brk, mmap between the libraries, stacks), and the libraries would have
  to be copied into the block of every process. The bound is what the junk test says: 6 of
  11 instructions for ~85 % of 26 checks per 100 instructions, ~10 % of the main thread of
  Python, nothing for a first pod. Not started: it is another memory management in the
  kernel for that.
- **Copies of small functions in the module of their caller** (a direct call instead of a
  call between modules). A build with `--features prof` sorts the calls between modules by
  the function that they call (how many instructions can run in it, and whether it calls;
  `callees` of `../test/app.mjs` with `JITSTAT=1`): at most 64 instructions for 30 % of the 22M calls of Python
  (14 % without a call in them), 56 % of the 37M of PostgreSQL (38 %) and 78 % of the 98M
  of a shell loop (28 %). By instructions that ran until the return, 67 %, 75 % and 63 % of
  the calls come back within 62. With ~12 of the 18 ns of a call and return saved, that is
  2-4 % of Python and PostgreSQL on the Ryzen and nothing on an Apple CPU (1.6 ns per call
  and return); a shell loop could gain more. Not built: the copies are more code for V8,
  which is what the dense table just saved.
- **Chained calls from young modules** (in Chromium the baseline code calls a built-in function at
  every `call_indirect`): nginx in headless Chromium with and without chaining
  (`jit=3=0`), 16 runs: first pod 500 and 526 ms, later pods 475 and 477 ms. Chaining does
  not cost the first pod.
- Read in the source of V8 by the research, not measured here: Chrome 159 has the tier-up
  rule of Node.js 24 (a return charges the offset of its machine code), Chrome 160 and 161
  charge less for small functions, and V8 16.2 makes a module of 21 KB wait 2-4 times
  longer for the optimising compiler: measure the thresholds and several functions per page
  again then. The load that V8 repeats after it folded the tag of a TLB check into the
  compare (1 of 11 instructions, x64 only) is not removed for integer compares in any
  version; no shape of the Wasm code avoids it. A call between modules has no check left
  that we could drop (~15 of its ~110 instructions are V8's). V8 inlines no function of
  ours (the limit is ~11 instructions of the program, which `leaf` does itself).

## A review from outside, branch hints, pairs, globals (2026-12-25, eleventh session)

Joe sent four reviews of the CPU by another model (23 points) and asked for branch hints,
multi-value, registers in mutable globals and `wasm-opt`. Five changes came out of it (the
cells that start again, what follows a bail, the wait of a page before its next compile,
more tries for a block map, STLR and the mark of an exclusive load); the rest is counted or
measured and not kept. A sixth fix, the sign of zero of FNMADD and FNMSUB, came up beside it.

Times in this section are from Joe's M4 (Apple M4, 4 + 6 cores, the real Chrome
159.0.8154.113 in headless mode with a profile on disk for every visit, the bench page with
`workers=each&prewarm=1`, first pods, the builds in turns, medians of 8 visits, 12 for
nginx), unless a line names another machine. Joe wants benchmarks only there (2026-12-25).
A process of macOS (`appstoreagent`) used one core during the runs; the samples of a build
lie within 1-2 % of each other all the same. Workloads: nginx to its first answer (first
and second pod), `node -e`, the imports of Python and the shell script of `test/workloads.mjs`
(a loop of the shell, gzip, sha256sum).

| | nginx, first / second pod | Node.js | Python | shell script |
| --- | ---: | ---: | ---: | ---: |
| `main` before this session | 90 / 85 ms | 338 ms | 1397 ms | 1304 ms |
| what follows a bail (kept) | 91 / 85 | 335 | 1370 | 1213 |
| the same build without it | 91 / 85 | 336 | 1385 | 1302 |
| without branch hints in the modules | 86 / 85 | 333 | 1387 | 1217 |
| single results instead of pairs | 91 / 85 | 333 | 1365 | 1214 |
| the Rust build through the text format | 90 / 85 | 336 | 1364 | 1214 |
| and with 2194 branch hints from a profile | 90 / 85 | 332 | 1362 | 1207 |

All rows from the third on have the change of the second row. The first pod of nginx
varies from 83 to 100 ms in every row.

- **What follows a bail** (point 2 of the review, kept). A module that bails sets
  `SKIP_JIT`, so that the interpreter runs the instruction that the module left. Only the
  entry of a module took the flag back. When the instruction was no entry (most bails: a
  load in the middle of a block), the flag stayed until the interpreter came to the next
  entry, which then looked like the instruction of the bail: the interpreter ran it, made
  the instruction behind it an entry and counted the page as hotter. So pages were compiled
  again with entries that no jump goes to, and such an entry in a hot loop splits its block
  (registers and flags go to memory, TLB checks start again). Now an instruction that is no
  entry takes the flag back. The shell script 1302 -> 1213 ms (CPU of all Chrome processes
  3.49 -> 3.37 s), Python 1385 -> 1370 ms (the samples overlap), nginx and Node.js the
  same. Node.js on the cloud machine: the modules of the script are entered as often as
  before (540k times, 3600 bails), three of its 49 modules are smaller; Python has 8M more
  instructions in modules (2816.5M -> 2824.7M) and 4 % more bails (797k -> 828k). Making
  the instruction behind the bail an entry as well was not better (Python in Node.js 4.15
  against 4.11 s). Which loop of the script gains was not looked for.
- **The cells start again** (point 1): a real bug, fixed before. The numbers do not run out
  any more (`mmu::XGEN`).
- **More groups of accesses for one TLB check** (point 3), counted, not built
  (`JIT_CONFIG=20=1` with one more counter): an access loses the check of its group because
  a group of another base register came between in 0.5M of the 354.5M checks of Python,
  1.0M of 323M of the shell script, 0.1M of 10.3M of Node.js. 128M accesses of Python
  already go without a check. A displacement as the offset of the Wasm access is under 1 %.
- **Stores of registers that the next store makes useless** (point 4), counted with every
  bail site, call and branch as a barrier: Python 48.8M of 874.7M stores (in 1343.6M
  instructions in modules), the shell script 90.6M of 808.4M, Node.js 5.6M of 35.7M, nginx
  1.2M of 9.1M. One store is one host instruction of ~9 per instruction: under 1 %. Not
  built.
- **Branch hints in the modules**: built (`unlikely` at every bail, at the budget and at a
  cell that does not match, `likely` at the depth check of a call; 1915 hints in the 31
  modules of an nginx start). V8 of Chrome 159 reads the
  section without a flag and uses it in the optimising compiler only. No gain in any
  workload (row 4 against row 2). Not kept.
- **Branch hints in the Rust build**: rustc has none for Wasm, so a tool counted how each of
  the 6309 conditional branches of `a64-cpu.wasm` went (an instrumented copy; nginx, Python,
  Node.js and the shell script in Node.js) and wrote hints for the 2194 that go one way in
  99 % of at least 200 runs. 64 % of all branch runs are that one-sided. No gain (row 7
  against row 6). Not kept.
- **Multi-value**: rustc cannot make it for Wasm (the ABI of the target has no switch:
  `llvm_abiname is unused on wasm`, also with a target file of our own and `build-std`).
  After LTO only four functions return a pair, at nine call sites, none through memory:
  `Jit::assemble`, `fp::fcmp`, `jit::find` and `interp::pair`. With one result each (a
  value that says "none") the build is 1.2 KB smaller and no faster (row 5). Not kept.
  Registers as results of a module are another question: a module would have to return 31
  of them.
- **Registers in mutable globals** instead of memory, with a benchmark of its own (a module
  that imports 8 globals that another instance exports; 4 loads and 4 stores per block; a
  loop in one module, and a call per block to another instance, as our modules do): Chrome
  on the M4 1.8-1.9 ns per block with memory and 2.0 ns with globals in one module, 3.15
  against 3.3 ns with the call. Headless Chromium on the x86 cloud machine 2.2 against 3.3
  and 3.3 against 4.5 ns; only Node.js 24 has the loop in one module faster with globals
  (1.05 against 2.16 ns), and slower with the call too. An imported global is a pointer
  that V8 loads first, memory has its base in a register. Not built.

The patches and the tools of the points without code (the profile for branch hints, the
benchmark of the globals, the counters of the next two sections) are not in the repository.

### The second review: counted first

Six more points of the same reviewer, each shown with a constructed case. Before any of them
was built, a build with counters ran nginx to its first answer, the shell script, the
imports of Python, `node -e`, a Java hello, and the first start of PostgreSQL and of MySQL
(Node.js on the cloud machine; these are counts, not times):

| | nginx | script | Python | Node.js | Java | PostgreSQL | MySQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| instructions | - | 3.0G | 1.5G | 0.15G | 0.7G | 2.7G | 19.4G |
| modules | 28 | 46 | 189 | 104 | 401 | 593 | 947 |
| calls of modules | 0.15M | 0.54M | 3.5M | 0.8M | 6.2M | 11.2M | 28.1M |
| fills of the code TLB | 6.7k | 0.5k | 14k | 31k | 78k | 260k | 453k |
| of them, the page that the entry lost last | 2.5k | 0 | 12k | 26k | 73k | 230k | 386k |
| `find_helper` finds a module | 3k | 144k | 1.06M | 96k | 1.88M | 1.13M | 7.55M |
| `find_helper` finds none | 143k | 507k | 2.92M | 767k | 3.63M | 9.67M | 23.0M |
| of them, the page has no module | 139k | 297k | 2.0M | 582k | 3.0M | 5.1M | 9.7M |
| flushes of more than 64 pages | 3 | 0 | 13 | 28 | 1 | 27 | 219 |
| modules in the cell group of another one | 0 | 0 | 16 | 3 | 50 | 118 | 290 |
| modules without a block map | 0 | 0 | 0 | 0 | 0 | 2 | 48 |
| BLR sites compiled | 20 | 12 | 1116 | 62 | 2176 | 612 | 2400 |
| of them, the call cache has another site | 0 | 0 | 124 | 0 | 652 | 14 | 656 |

- **A second way for the code TLB** (point 7). Most fills are for a page that the same entry
  held just before, so a second way would catch them, but there is one fill per 5000
  (Node.js) to 40000 instructions. If a walk of the page tables takes 0.1 us (not measured),
  that is 0.5 % of the main thread of PostgreSQL. Not built.
- **Lookups that fail** (point 8). The largest number in the table: most calls of modules
  end in a `find_helper` that finds nothing (83 % in Python, 86 % in PostgreSQL, 82 % in
  MySQL), because the page of the target has no module yet (53 % of them in PostgreSQL, 42 %
  in MySQL, more in the small programs) or the target is no entry of the module of its page
  (the rest: a page waits 4 times longer for its next compile after each one). The same exit
  fails for the same target again and again (64 to 94 % of the failures). And after each of
  them `run_modules` looks the target up once more: with chained modules that lookup found
  a module 0 times in all seven programs. Without that second lookup (a switch of one
  build) nothing is faster on the M4: nginx 85 -> 89 ms, Node.js 335 -> 332 ms, Python
  1378 -> 1364 ms, the shell script 1216 -> 1215 ms, PostgreSQL 2845 -> 2809 ms, all inside
  what the samples vary by. Not kept. What the count did give is the wait of a page before
  its next compile, see below.
- **Flushes of a whole address space** (point 9): 0 to 28 per program, 219 in MySQL. Nothing.
- **Cell groups** (point 10): modules share a group by chance (1024 groups), not because
  their pages look alike. With a group of its own for every module, the exits that a cell
  predicts wrong go from 1.04M to 1.00M in Python and from 1.09M to 1.00M in PostgreSQL:
  what is left are returns and other exits with several targets. Not built.
- **Block maps** (point 11): right, for large programs. Eight tries were not enough while a
  third of the 1024 maps was free: 48 of 947 modules of MySQL got the table over all their
  instructions (52 of 950 in another run). With 64 tries none of 954 does. Kept: the tries
  cost nothing, and the large tables were what the tenth session took away.
- **The cache of BLR targets** (point 12): the index with the page mixed in
  (`(ip >> 2) ^ (ip >> 12)`) gives other collisions, not fewer: Python 124 -> 110 sites,
  PostgreSQL 14 -> 18, Node.js 0 -> 4, and the calls of modules do not go down. Not built.

### The second run on the M4: the wait of a page, `wasm-opt`, entry marks

Same method as the first run (8 visits, 12 for nginx, 6 for PostgreSQL; PostgreSQL is its
first start until it accepts connections), first pod and CPU of all Chrome processes:

| | nginx | Node.js | Python | shell script | PostgreSQL |
| --- | ---: | ---: | ---: | ---: | ---: |
| `main` with the change after a bail | 86 ms, 2.22 s | 337 ms, 2.57 s | 1370 ms, 4.53 s | 1214 ms, 3.38 s | 2823 ms, 6.81 s |
| the same with switches, as it is | 85 ms | 335 ms | 1378 ms | 1216 ms | 2845 ms |
| a page is compiled again after 2 times the jumps, not 4 (kept) | 85 ms | 334 ms | 1375 ms | 1214 ms | 2763 ms, 6.79 s |
| after the same number of jumps | 87 ms | 340 ms | 1381 ms, 4.59 s | 1214 ms | 2718 ms, 6.85 s |

- **The wait of a page after a compile.** A page was compiled again after 4 times the
  jumps of the compile before. Half of the lookups that fail (above) are for an instruction
  that is no entry of the module of its page yet. With twice the count PostgreSQL is 2-3 %
  faster and its CPU the same; the other four do not move. With the same count again
  PostgreSQL gains 1.5 % more, but Node.js is slower in every visit and Python and
  PostgreSQL use more CPU: pages are compiled too often. Twice is kept. On the x86 machines
  of the sessions before, the same two settings were within the noise.
- **`wasm-opt` on the Rust build** (Binaryen 123): `-O3`, `-O4`, `-O3 --monomorphize -O3`
  and `-O3 --optimize-added-constants --low-memory-unused` (the first 16 MiB of the memory
  are never used, so the option is safe here). All four are within 1-2 % of the build
  without it in all five workloads (PostgreSQL 2813 / 2806 / 2823 / 2813 ms against 2823).
  `--fast-math` was not tried: the CPU must give the results of the hardware bit by bit.
  The build stays without `wasm-opt`.
- **No entry marks for direct jumps inside a page** (point 5 of the first review): 2798 ms
  for PostgreSQL, the others the same. Not kept.

### The third review: bails, counted in pods

Six more points (13 to 18), about what makes a module leave to the interpreter. The reviewer
measured with the user-mode harness of the tests; here the same programs ran as pods (Node.js
on the cloud machine, counts only) with a build that stores the address, the sizes and the
instruction of the last TLB check and sorts every bail by them:

| | nginx | script | Python | Node.js | Java | PostgreSQL | MySQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| calls of modules | 145k | 541k | 3.53M | 0.82M | 5.39M | 11.1M | 28.7M |
| bails | 2.5k | 3.6k | 595k | 54k | 1.74M | 1.47M | 5.2M |
| only the group of the access crosses a page | 0.2k | 1.5k | 560k | 32k | 39k | 1.11M | 2.12M |
| a pair crosses a page | 37 | 91 | 4.2k | 90 | 0.7k | 9.3k | 104k |
| a vector access crosses a page | 35 | 5 | 15k | 0.7k | 2.6k | 114k | - |
| another access crosses a page | 2 | 1.1k | 0.1k | 0.4k | 45 | 63k | - |
| a load misses the TLB | 1.3k | 0.1k | 8.6k | 18.5k | 1.68M | 124k | 2.0M |
| a store misses the TLB | 0.9k | 0.9k | 6.5k | 2.3k | 11k | 56k | 822k |
| `svc` in a module | 2.3k | 4.7k | 2.3k | 1k | 1.9k | 87k | 1.36M |
| compiles of the same blocks again | 0 | 0 | 0 | 0 | 7 | 0 | 1 |
| entries refused for FPCR | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

- **The harness is not a pod.** `test/a64user.mjs` puts the stack below 0x7ffff0000000 and
  mappings below 0x7f0000000000, both multiples of 64 MiB, the reach of the data TLB: a page
  of the stack and the page of a mapping at the same distance from the top share an entry.
  The 1.49M bails that the review counted for the loop of the shell are that. The pods
  placed both at random then: 3.6k bails for the whole script. Since 2026-12-26 their addresses
  are fixed, but apart ("Fixed addresses"). Count in pods (`test/app.mjs`), not in the harness.
- **Pairs across a page in the module** (point 14), **`svc` in the module** (17), **entries
  for FPCR** (18): rare, see the table. Loop registers that are loaded for nothing (15) and
  exits that are never taken (16) are under 0.1 % of the time by the numbers of the review
  itself; the code that all exits of a module share is 2.1 % of its bytes (MySQL). None built.
- **Groups that cross a page** (point 13) are real. The accesses of a block through the same
  register share one TLB check over their span (up to 256 bytes for SP, 48 for the others),
  and a span that crosses a page bails at the first of them, whichever access runs. That is
  94 % of the bails of Python and 76 % of PostgreSQL, three quarters of them through SP: a
  stack frame that lies across a page stays there for the whole loop (Python: 1562 places in
  155 pages, the top 10 make 157k, the top 200 483k). What the limit of the SP groups does to
  Python, 256 / 128 / 64 / 32 / none / no groups at all: bails 596k / 609k / 556k / 498k /
  172k / 357k, accesses without a check of their own 128M / 128M / 122M / 96M / 50M / 0;
  PostgreSQL with 256 / 64 / none: bails 1.48M / 1.49M / 0.43M, 205M / 186M / 56M accesses
  without a check. Without SP groups the modules are 4.5 % larger, without any group 6.5 %.
  A check that two pages lie side by side in the memory of the host does not help: they do
  in 58k of 559k such bails of Python and 17k of 1.11M of PostgreSQL. Two bases per group
  (three more instructions per access), a full check at every access as the way out (more
  bytes than no groups) and a compile without the group were weighed and not built.

- **Two heaps of glibc share TLB entries.** The largest number of the table is none of the
  six points: a third of the calls of modules of the Java start end at a load whose TLB
  entry holds another page. The index of the data TLB is the low 14 bits of the page number,
  a reach of 64 MiB, and glibc aligns the heap of every thread (an arena of malloc) to
  64 MiB: the same page of two arenas has one entry (2.5M misses at the pages
  0xffffb402a000 and 0xffffd402a000). With the bits above folded in
  (`(page ^ (page >> 14)) & mask`, a shift and an xor more in every check of a module) the
  bails of Java go from 1.74M to 0.09M and the calls of its modules from 5.4M to 3.5M;
  Node.js 54k -> 36k bails, MySQL 5.0M -> 4.1M (its misses are spread over many pages), the
  others the same, and Python gets 43k more conflicts. It is slower all the same, see the
  next run.

### The third run on the M4: what bails cost

The six configurations in turns, 8 visits (12 for nginx, 6 for PostgreSQL), first pod and CPU
of all Chrome processes. New workloads: a Java hello (`eclipse-temurin:21-jre`) and the first
start of MySQL (4 visits, `mem=768`; its visits vary from 13.9 to 17.1 s, so it decides
nothing: 16.6 / 16.4 / 17.1 s for the first three rows).

| | nginx | Node.js | Python | shell script | Java | PostgreSQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| as before (4 times the jumps, 8 tries for a block map) | 89 ms | 338 ms | 1376 ms, 4.50 s | 1217 ms, 3.39 s | 1227 ms, 5.14 s | 2841 ms, 6.79 s |
| 2 times the jumps, 64 tries (kept) | 91 | 334 | 1368, 4.52 | 1213, 3.39 | 1205, 5.16 | 2771, 6.78 |
| and the folded TLB index | 90 | 339 | 1418, 4.60 | 1286, 3.45 | 1199, 5.14 | 2828, 6.88 |
| and SP groups of at most 32 bytes | 90 | 334 | 1383, 4.56 | 1224, 3.40 | 1235, 5.23 | 2786, 6.84 |
| and no SP groups | 88 | 335 | 1380, 4.57 | 1237, 3.41 | 1223, 5.24 | 2798, 6.91 |
| and no groups at all | 90 | 333 | 1381, 4.57 | 1246, 3.41 | 1220, 5.28 | 2816, 6.95 |

- **The wait of a page** holds: PostgreSQL 2.5 % faster with no sample of one row inside the
  other, nothing slower, the same CPU.
- **The folded TLB index is slower**: the shell script by 6 %, Python by 4 %, PostgreSQL by
  2 %, each without an overlap of the samples and with more CPU, and Java, which loses 95 %
  of its bails, gains nothing (1205 -> 1199 ms). So a bail is cheap, and two more
  instructions between the address and the load are not: unlike the compare of the check,
  the index is on the way to the host address of every access. Not kept. A TLB with two
  ways or more entries would have the same shape of cost or more.
- **Groups that cross a page stay as they are.** Without the groups of SP there are far
  fewer bails (numbers above), and the pods are 1-3 % slower with more CPU: the checks that
  the groups save are worth more than the bails they cause. Point 13 is closed with that.

What this session says about the cost model: on the M4 a call of a module that ends in a
bail or in a lookup that fails is too cheap to hunt (Java lost a third of its calls of
modules and did not move); instructions on the path of every access are what counts, and V8
compiling a page again a bit sooner pays where a program has much code (PostgreSQL).

### The fourth review: rare pairs, a missing entry that gets hot, STLR

Points 19 to 23, checked against the build of the release (Rust 1.97, the bytes of CI) and
counted in pods (Node.js, a cloud machine).

- **Point 20, take nine rare pairs out of the interpreter.** The claim: without them the
  optimising compiler of V8 needs 83 instead of 150 MB for `hot`, a sharp step. The 150 MB
  are right for our build in Node.js 24 (`--trace-wasm-compilation-times`: function 349,
  body 124029 bytes, 93-106 ms, 150 MB at most). But without the nine pairs in the list of
  `with_pairs!` it is still 150 MB (body 115725 bytes): the step moves with the way the
  code is cut. Without the 41 pairs that are under 0.2 % of the dispatches of every
  workload: 80 MB and 63 ms; without all 160: 40 MB and 37 ms. And Chromium 159 has no
  such step at all: 24 MB and 69 ms for the same function on the cloud machine, 18 MB and
  63 ms without the 41; the real Chrome on the M4 28 ms, 26 ms without the nine and 22 ms
  without the 41. What the pairs do, counted with a `prof` build: 33-46 % of all dispatches
  of the six workloads are pairs; the nine are 0.03-0.6 %, and one of them
  (`OrrI64Bics64`) never runs.
- **Point 19, compile a page again when one missing entry gets hot.** The claim: 17-40 % of
  the calls of modules end at an instruction that became an entry after the compile. Built
  as a switch: a table of 2048 counters by page and instruction, and after N arrivals at
  the same missing entry the page is compiled again, once per page, beside the limit of
  the page. N = 4096 / 1024, single runs: PostgreSQL 624 -> 652 / 696 modules, 6.5 -> 6.8 /
  7.3 MB of Wasm, calls of modules 9.94M -> 8.91M / 8.82M; Python 197 -> 208 / 230 modules,
  4.2 -> 4.5 / 5.1 MB, calls 3.26M -> 3.13M / 2.95M. That fits the counts of the review.
- **Point 21, pairs of MOVZ and MOVK, and of two MOVK.** With `eclipse-temurin:21-jre` they
  are 2.9 % of the dispatches of the Java hello (140.0M -> 129.0M dispatches), 0.1 % of
  Python and less elsewhere.
- **Point 22, the TLB check of a module as a function of the module**: 14-17 % less Wasm
  for hundreds of millions of calls more. Parked by the review itself, not built.
- **Point 23, STLR between LDXR and STXR.** The interpreter took the mark of the exclusive
  load away at every STLR, a module only at an exclusive store, so the STXR failed in the
  one and passed in the other. Both are allowed (see "What is there"), but the two must
  agree: a loop that starts in the interpreter goes on in a module. The interpreter keeps
  the mark now, which costs nothing. No sequence of the four workloads has it (84 compiled
  STLR, the review). Test: the loop at the end of `atomic` in `test/prog.c`, with the
  interpreter, with the JIT forced and with a threshold of 20.
- **Not from the review: the sign of an exact zero of FNMADD and FNMSUB in a module.** A
  module made the fused multiply-add of the host and negated the result, where the
  instruction negates the operands: `6 - 2 * 3` as FNMSUB (and `-(-6) - 2 * 3` as FNMADD)
  gave -0 in a module and +0 in the interpreter and on a real CPU. Now the module negates
  the addend and picks the other multiply-add. In every release since v1.30.0; found
  while another design of the interpreter was compared with this one. Test: the loop at
  the end of `fp` in `test/prog.c`, in the same three ways.

### The fourth run on the M4: the pairs stay, the early compile is a trade

Eight configurations in turns, 8 visits (12 for nginx, 6 for PostgreSQL), first pod and CPU
of all Chrome processes. All builds are the one of the first row with another list of pairs.
The malware scan of macOS ran at the end of the run (the last two visits of PostgreSQL are
slower in most rows).

| | nginx | Node.js | Python | shell script | Java | PostgreSQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `main` with the STLR change | 88 ms | 335 ms | 1367 ms, 4.54 s | 1215 ms, 3.39 s | 1220 ms, 5.16 s | 2785 ms, 6.79 s |
| again after 4096 arrivals at one missing entry | 86 | 334 | 1398, 4.61 | 1214, 3.39 | 1215, 5.20 | 2738, 6.83 |
| after 1024 arrivals | 90 | 333 | 1385, 4.69 | 1203, 3.39 | 1220, 5.22 | 2723, 6.87 |
| without the nine pairs | 89 | 333 | 1366, 4.53 | 1212, 3.39 | 1230, 5.16 | 2785, 6.82 |
| without the 41 rarest pairs | 90 | 334 | 1366, 4.53 | 1213, 3.38 | 1214, 5.17 | 2784, 6.82 |
| without any pair | 91 | 358 | 1385, 4.53 | 1217, 3.36 | 1262, 5.16 | 2854, 6.85 |
| with the two pairs of MOVZ and MOVK | 90 | 334 | 1368, 4.53 | 1213, 3.40 | 1215, 5.16 | 2778, 6.79 |
| without the 41, with the two | 86 | 335 | 1379, 4.52 | 1215, 3.39 | 1207, 5.15 | 2781, 6.80 |

- **The list of pairs stays as it is.** A smaller `hot` costs the optimising compiler less
  (28 -> 22 ms of one thread, once per tab) and shows nowhere, not in the time of a pod and
  not in the CPU of the browser. The pairs as a whole are worth 7 % of a Node.js start,
  3 % of Java, 2.5 % of PostgreSQL and 1 % of Python (the row without any). The two new
  pairs take 2.9 % of the dispatches of Java away and no time: a dispatch saved in code
  that runs a few times is not what a first pod waits for.
- **The early compile is not kept.** PostgreSQL is 2 % faster (2785 -> 2738 / 2723 ms, the
  samples of 4096 overlap), the shell script 1 % with 1024, and Python is 1-2 % slower with
  2-3 % more CPU, PostgreSQL has up to 1 % more CPU: the modules that come sooner are more
  Wasm for V8, as with a lower threshold. The wait of a page (twice the jumps) already took what was
  cheap here.

### The fifth review: a group split where it keeps crossing a page (2026-12-26)

The idea: a group of accesses with one TLB check bails at its leader when its span crosses
a page, and the places where that happens are few (the top 50 are 85 % of the group bails
of PostgreSQL and 58 % of Python). So count the bails per place, and compile a group whose
leader has many of them as single accesses. Built as a switch on a branch
(`a64_jit_config(29, n)`: mark the place after n bails where the access of the
instruction itself passes its check; `30`: compile the page again at once), not kept.

Counted (Node.js, three runs; bails differ by 10 % between runs because of ASLR), n = 1024:

| | bails | TLB checks | modules |
| --- | ---: | ---: | ---: |
| PostgreSQL | 1.29-1.39M | 533M | 625 |
| marks, the next compile of the page uses them | 1.02-1.04M | +9.5M | 625 |
| marks and a compile at once | 0.51-0.63M | +22M | +90-100, bytes +22 % |
| Python | 582-603k | 358M | 197 |
| marks only | 528-666k | +11M | 197 |
| marks and a compile at once | 332k | +42M | +71, bytes +50 % |

A bail saved costs 28-30 more checks in PostgreSQL and 160 in Python: the marked places
are hot code where 1-3 % of the visits cross a page, not frames that stay across one. A
compile at once also makes a block of every entry seen since, which splits more groups than
the marks do (Python: 42 % more blocks run).

The M4 (real Chrome 159, first pod and CPU of all Chrome processes, 8 visits, 6 for
PostgreSQL):

| | PostgreSQL | Python | Node.js |
| --- | ---: | ---: | ---: |
| the switch off | 2841 ms, 6.90 s | 1411 ms, 4.61 s | 348 ms, 2.72 s |
| marks after 1024 bails | 2852, 6.90 | 1415, 4.62 | 347, 2.71 |
| marks and a compile at once | 2877, 7.09 | 1513, 5.04 | 352, 2.75 |
| the same after 4096 bails | 2842, 6.94 | 1439, 4.72 | 348, 2.72 |

Nothing gets faster, and the compile at once costs Python 7 % and 9 % of CPU. As with the
folded TLB index and the groups of SP before: on the M4 a bail is too cheap to pay for a
check on the way of every access, or for more Wasm. A narrower form (a group cut in two at
the page boundary that was seen, from 10,000 bails and half of the visits) was counted by
the reviewer: 222k bails less in PostgreSQL for 1.16 checks each, a bound of 0.12-0.24 % of
its first pod. Not built.

### A function in the place of its call that changes (2026-12-26)

Found by the same reviewer. A module that has a small function of another page in the place
of its call asked `inline_helper` whether the address still has that function, and the
helper compared one number of 27 bits made of the instructions (`leaf_hash`). Two functions
can have the same number: `mov w0, #4449; ret` and `mov w0, #13378; ret` do (ten pairs among
the 65536 functions of that shape). When a program replaced the
one by the other, written with IC IVAU or with a new mapping at the address, the module went
on with the old one: 4449 came back instead of 13378, from the second call on. In every
release since v1.30.0. The pair of the report is `movz x0, #127; add x0, x0, #1; ret` and the
same with `#26490`, called through BL: 128 came back instead of 26491.

Now the JIT keeps the instructions of every such function in a list (`jit::LEAVES`, 64 KiB:
the number, then the instructions), a module passes the place in the list, and the helper
compares the instructions themselves. The number stays what a cell tells functions apart
by, so the list takes no second function with the number of one that it has: that one stays
a call. The path of a call that fits its cell did not change, so nothing was measured. The
list starts again after all pages were dropped (`pages::flush`), at the next compile: no
module of before is entered then, and none runs. When it is full, new functions of other
pages stay calls. A start has few of them (Node.js, `JITSTAT=1` of `../test/app.mjs`):
Python 1, `node -e` 16, PostgreSQL 57, a Java hello 105; the list has room for 3072.

Two calls that share a cell (modules share a group of cells by chance) could still take the
address of the other for theirs when the two addresses differ by exactly the xor of the two
numbers. A program that looks for such a pair got a wrong result (2026-12-28). The number was in
the bits 1 to 32, where the addresses of two functions differ as well, so 27 bits had to fit by
chance. It is in the bits 16 to 47 now (`leaf_mark`), where the addresses of one library hardly
differ: about 46 bits. A second field in the cell would close it for one load and one compare
more at every such call; not done. An exit took such a cell for its own, too, when a program
jumped to the odd address that fitted: the cells of calls have a random number of their own now
(`mmu::LEAF_XGEN`).

### An input denormal beside a NaN, words that are no instruction, pointers with a tag (2026-12-26)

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

### Fixed addresses (2026-12-26)

Joe turned the address randomization of the pods off. init sets `kernel.randomize_va_space` to
0 and `vm.legacy_va_layout` to 1 (`sysctls` in `init/init.c`), so it holds for every container
and for the real node of `join --here`, which starts with the same init.

The second one is there for the TLB. Without randomization the kernel puts the mappings
128 MiB below the top of the stack, twice the reach of the data TLB: the first page of the
stack and the data of the dynamic linker have the same entry, and so on downwards. With the
old layout of Linux the mappings start at a quarter of the address space and go up, so they
have the entries from 0 on and the stack the ones from the end down. Bails, Node.js, one start
each (three at random; two for the databases):

| | nginx | script | Python | Node.js | Java | PostgreSQL | MySQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| random (before) | 1.3k | 3.5k | 497-561k | 35-45k | 1.2-2.6M | 1.38-1.39M | 4.7-5.0M |
| fixed, mappings below the stack | 68k | 3.5k | 2.00M | 61k | 2.4M | 5.6M | 8.8M |
| fixed, mappings from the bottom up (now) | 1.3k | 3.5k | 492k | 35k | 1.7-2.5M | 1.35M | 5.6M |

The first pod takes as long as before, before -> after, medians in headless Chromium on the
cloud machine with 4 cores. Bench page with the warm-up: nginx 164 -> 164 ms, CPU of all
processes 1.77 -> 1.73 s (12 browsers each); Python 3407 -> 3360 ms, 7.04 -> 7.05 s (16 each).
Real page (`firstpod.cjs`, 7 alternating rounds): fresh visitor 1018 -> 1009 ms, CPU 2550 ->
2510 ms; return visit 445 -> 460 ms, 1010 -> 1030 ms.

- **A larger gap instead** (`stack_guard_gap=` of 152 MiB on the command line, so that the
  mappings start 160 MiB below the stack) has the same bails, but a program that raises its own
  stack limit (GCC does) gets no more than 8 MiB and a segmentation fault.
- The arenas of malloc for threads lie at multiples of 64 MiB, which is where the mappings
  start: a program that does nothing but malloc in four threads has 170k instead of 120k
  bails, for 471M instructions. MySQL with its many threads may have a little of that, too
  (one run).
- Another place for the mappings needs a kernel with another `MIN_GAP`.

## Another interpreter (2026-12-26, twelfth session)

Joe asked for other designs instead of small steps, measured on his PC and his M4. The PC is
JOK-PC: a virtual machine (Hyper-V, Linux) with 2 cores and 4 threads of a Ryzen 9 5900X, and
Chrome for Testing 159.0.8154.113 in headless mode. Unless a line says something else, the
numbers here are from there: the bench page with `prewarm=1`, first pods of a new browser with
a profile on disk, the builds in turns, medians of 7-13 visits, `go` to done, CPU time of all
processes of the browser. The M4 ran the finished builds in one go at the end (the same Chrome,
medians of 8 visits, 6 of Java and PostgreSQL). The cloud machine only counted.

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
  with 60 / 120).
- **The registers at fixed low addresses**, with the flags and the pointer to the TLB, for the
  loop and the modules: Python 2989 -> 2925 ms, Node.js 711 -> 684 ms.
- **The addend first in an entry of the TLB**: an instruction less on Arm for each access.
- **A page is compiled after a number of instructions**, counted by samples, not after 30000
  jumps into it (about the same as 260000 instructions). With a faster interpreter a module has
  to run longer until it pays:

  | JOK-PC, instructions | nginx, first / second pod, CPU | Node.js, CPU | Python, CPU |
  | --- | --- | --- | --- |
  | 260000 | 166 / 143 ms, 2.81 s | 634 ms | 2841 ms, 6.89 s |
  | 600000 | 146 / 131 ms, 2.56 s | 556 ms, 3.10 s | 2844 ms, 6.41 s |
  | 1000000 | 142 / 126 ms, 2.54 s | 548 ms, 3.09 s | 2918 ms, 6.22 s |
  | 1600000 | 137 / 123 ms, 2.49 s | 537 ms, 2.92 s | 3007 ms, 6.20 s |
  | 2500000 | | 559 ms, 3.00 s | |

  | M4, instructions | nginx, first / second pod, CPU | Node.js | Python | Java | PostgreSQL |
  | --- | --- | --- | --- | --- | --- |
  | 130000 | 70 / 62 ms, 2.19 s | 280 ms, 2.62 s | 1194 ms, 4.47 s | | |
  | 260000 | 63 / 62 ms, 2.16 s | 272 ms, 2.46 s | 1204 ms, 4.35 s | 1048 ms, 4.94 s | 2445 ms, 6.44 s |
  | 600000 | 61 / 64 ms, 2.10 s | 270 ms, 2.35 s | 1265 ms, 4.26 s | 1059 ms, 4.54 s | 2616 ms, 6.29 s |
  | 1000000 | 61 / 58 ms, 2.06 s | 271 ms, 2.32 s | 1328 ms, 4.23 s | | |

  So the limit was 260000 on an Arm host and 600000 elsewhere (`arm_host` in `src/jit.rs`
  knows the host by the sign of its NaN), until [the price of a module](#the-price-of-a-module-2026-12-27). A fit over these runs with the instructions and
  modules that Node.js counted (nginx, Node.js and Python, at most 11 ms off): a module costs
  the thread of the pod 1.7 ms on JOK-PC and 0.5 ms on the M4, and an interpreted instruction
  2.1 and 1.7 ns more than a compiled one, so a module pays after 800000 and 270000 more
  instructions. Without other load a module costs 2.2 times as much on JOK-PC as on the M4,
  the rest is the optimizer of V8 on the same two cores: an x86 processor with more cores,
  which nobody has measured, may want a limit between the two.

  The warm-up machine of `../api/machine.mjs` compiled after 300 jumps. 300, 1600, 10000 and
  600000 instructions give the same first pods (nginx 148 / 146 / 143 / 145 ms), and 300 costs
  0.2 s of CPU at the prompt.

All of it against `main` with PR #109, in the same run:

| | before | after |
| --- | --- | --- |
| nginx, first pod | 190 ms, 2.96 s | 146 ms, 2.58 s |
| nginx, second pod | 190 ms | 130 ms |
| Node.js | 792 ms, 3.80 s | 559 ms, 3.15 s |
| Python | 3207 ms, 7.16 s | 2860 ms, 6.46 s |

The same in the real page (`e2e/firstpod.cjs`, the image from the same machine,
`kubectl run` to the first HTTP answer of nginx, 11 visits in turns, medians): first visit
1030 -> 994 ms and its second pod 337 -> 304 ms, return visit 445 -> 416 ms and its second pod
285 -> 244 ms. The rest of a first visit is the pull of the image.

On the M4, against the same build:

| | before | after |
| --- | --- | --- |
| nginx, first pod | 79 ms, 2.21 s | 63 ms, 2.16 s |
| nginx, second pod | 73 ms | 62 ms |
| Node.js | 321 ms, 2.55 s | 272 ms, 2.46 s |
| Python | 1359 ms, 4.53 s | 1204 ms, 4.35 s |
| Java | 1208 ms, 5.18 s | 1048 ms, 4.94 s |
| PostgreSQL | 2782 ms, 6.79 s | 2445 ms, 6.44 s |

Its cache for instructions was large enough before, and still each part pays there: a loop that
is small, with all pairs of before (nginx 79 -> 72, Node.js 321 -> 293, Python 1359 -> 1310 ms),
the registers at low addresses (65, 288, 1247 ms), the decoded operations (63, 272, 1204 ms).

A Node.js start now spends 55 % of the thread of the pod in the loop of the interpreter and
12 % in modules, Python 60 % in modules and 19 % in the loop (JOK-PC).

What it costs: a page of code that runs takes 9 KB of memory instead of 2 (a Node.js pod has
about 1200 such pages, so 8 MB), and the memory of a machine has 32 MB more addresses.
`a64-cpu.wasm` 411 -> 338 KB. In loops of one kind of instruction one case is slower than before:
additions where each one waits for the one before (M4: 0.6 -> 1.1 ns per instruction). The others
take 0.6-0.9 of the time in a loop of 1024 instructions, and a mix with jumps in one of 4096 half.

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
(`src/jit_crypto.rs`). `openssl speed` of Debian with 8 KiB in MB/s, headless Chromium 159 on the
cloud machine (4 Xeon cores), a new browser per run, 3 runs of each build in turns, medians. Before,
SHA was the code of OpenSSL for a CPU without the instructions:

| | AES-128-GCM | AES-256-GCM | AES-128-CTR | AES-128-CBC | SHA-1 | SHA-256 | SHA-512 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| before | 57 | 45 | 101 | 88 | 237 | 148 | 175 |
| after | 155 | 124 | 329 | 222 | 468 | 295 | 335 |

Go (`crypto/*` of Go 1.27, Node.js 26, one run): AES-128-GCM 68 -> 179, SHA-1 112 -> 548, SHA-256
87 -> 323, SHA-512 148 -> 361 MB/s. Three short commands (SHA-256, AES-256-CTR and AES-128-GCM of 5 MB,
Chromium, 5 runs): 496 -> 340 ms, CPU of all processes 2.43 -> 2.26 s. The first nginx pod does not
change (Chromium, two series of 14 runs each: 238 -> 237 and 271 -> 263 ms, CPU 1.95 -> 1.95 and 2.13
-> 2.12 s). a64-cpu.wasm 344 -> 372 KB, 95 -> 101 KB with gzip.

The same on an Arm host (M4, headless Chrome 159, medians of 5 runs of each build in turns, MB/s):

| | AES-128-GCM | AES-256-GCM | AES-128-CTR | AES-128-CBC | SHA-1 | SHA-256 | SHA-512 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| before | 97 | 77 | 136 | 85 | 279 | 160 | 236 |
| after | 324 | 243 | 576 | 161 | 479 | 387 | 334 |

There too the start of nginx does not change (14 runs: first pod 87 -> 83 ms, second 76 -> 75 ms, CPU
2.23 -> 2.25 s), nor do the glibc text tools (6 runs: 372 -> 356 ms, CPU 2.38 -> 2.36 s).

- **AES**: the S-box is an inversion in GF(2^8), and with nibbles of a tower field that is a few
  byte shuffles with tables of 16 bytes (`crypto::tables` computes them, the interpreter uses the same).
  AESE and the AESMC behind it are one step, with tables that have the result already multiplied. The
  tables are below address 4096, so a load of one is one instruction of Arm. `relaxed_swizzle` where
  the host has it: every index is below 16 or has bit 7, where it gives the same on every CPU.
- **PMULL**: 32 multiplications of numbers with three empty bits between any two, 16 for the
  low half and 16 with all bits in the other order for the high one. ~15 ns on the Xeon, and more
  than half of AES-GCM now. What could still pay on x86: tables for the operand that stays the
  same at a place in the code (the key of GHASH), ~50 instead of ~120 instructions; not built.
- **SHA-1 and SHA-256**: the four rounds on 32-bit locals. Two things made more of it (SHA-256 157 ->
  252 -> 303 MB/s, Node.js): SHA256H and the SHA256H2 behind it do the same rounds, so with the move
  between them (`vcopy`) they are compiled once; and the words of the state stay in locals from
  one instruction to the next (`lanes`), because each round waits for the one before and the way
  through a vector costs a few cycles.
- **SHA-512**: the same on 64-bit locals, two rounds. It is reported now. SHA3 is not: OpenSSL does not use it here.
- Checks: `test/difftest.mjs --class '^(aes|sha2|sha3|sha512.*|v3diff)$'` against QEMU, and
  `crypto()` of `test/fuzz.mjs` for the pairs and what stays in locals. `a64_jit_config(8, 0)` gives the
  calls back. Speed in a browser: the workload `crypto` of `../test/browser/run.cjs`.

## Code for the vector instructions of numeric code (2026-12-26)

After the crypto instructions: what else is a call of the interpreter's function (15-150 ns), or the
end of a block? Counted per instruction with a build that counts them, in whole programs:

| program | instructions | calls of the interpreter's function |
| --- | --- | --- |
| Python standard library, OpenSSL, text tools, PostgreSQL, MySQL, Redis | | below 0.05 % |
| Node.js (numbers, JSON, buffers, zlib) | 4.1G | 0.25 %: FRINTM and FRINTP, LD3, LD4, ST2, ST4 |
| Java, loops over arrays that C2 vectorizes | 2.2G | 1 %: FCVTL, FRINTM, SCVTF of 64 bits, FMAX |
| Pillow (resize, JPEG, WebP, AVIF) | 12.2G | 0.5 %, and 0.3 % LD1 and ST1 of a lane, LD3, LD4 |
| NumPy (OpenBLAS, sort, functions) | 4.8G | 6.7 %: FMLA by element, FCMGT, FMINNM, FCVTZS |

A call costs as much as 50-200 other instructions, so 0.25 % is a lot. Now these have code: FP by element,
comparisons, minimum and maximum, FABS, FNEG, FABD, FSQRT, FADDP, FRINT*, all conversions between
floats and integers and between float sizes, FCCMP; narrowing with and without saturation, SQDMULH,
halving and rounding arithmetic, SSHL and USHL with the same count in all elements, SABA, the dot products,
the sums and extremes across a vector, integers in a D register, SMOV; LD1-LD4 and ST1-ST4 in every form; MRS of
FPCR and FPSR. After it, all six programs of the list make no more than 0.15M such calls (CLZ of Pillow).

`test/ops.mjs` has a loop per group (`test/ops.S`). ns per instruction, headless Chromium 159, 4 cloud
cores, one run, before -> after:

| | | | |
| --- | --- | --- | --- |
| FMLA by element | 107 -> 1.7 | FMUL by element | 63 -> 0.3 |
| FCMGT, FCMGE, FCMEQ | 42 -> 0.5 | FMAXNM, FMINNM | 49 -> 0.8 |
| FRINTM of a double | 21 -> 0.6 | FRINTM of a vector | 84 -> 0.4 |
| FCVTZS, FCVTNS | 58 -> 0.6 | FCVTL, FCVTN | 37 -> 0.6 |
| FCCMP | 21 -> 1.7 | XTN | 47 -> 0.2 |
| SQXTN, SQXTUN, UQXTN | 36 -> 0.5 | SQDMULH, SQRDMULH | 111 -> 0.4 |
| UHADD, URHADD, SHSUB | 90 -> 0.2 | SSHL, USHL, SRSHL | 102 -> 1.0 |
| LD1, ST1 of a lane | 35 -> 1.1 | LD2, ST2 | 66 -> 1.3 |
| LD3, ST3 | 73 -> 5.2 | LD4, ST4 | 99 -> 3.7 |

Programs, same machine and browser, one run, ms: a product of two 200x200 matrices of doubles in
NumPy 276 -> 6.6, floats 406 -> 4.1, `linalg.solve` 392 -> 18, sort of 200,000 doubles 573 -> 40, `floor` 13.5
-> 1.7, `sin` of floats 22.5 -> 2.2; Pillow: JPEG encode 38 -> 17 and decode 67 -> 23, WebP encode 803 -> 218,
AVIF encode 3885 -> 2621 and decode 187 -> 64, blend 22 -> 2.6; Java: `Math.floor` over an array 1290 -> 455,
int to double 470 -> 229; Node.js: `Math.floor` and `Math.round` 380 -> 178, buffers 1569 -> 700. What does not use
them stays the same. The nginx pod (two series, 6 and 14 runs each): first 209 -> 205 and 203 -> 218 ms,
second 192 -> 221 and 200 -> 189 ms, CPU 3.04 -> 3.15 and 3.50 -> 3.48 s: noise. a64-cpu.wasm 375 ->
443 KB, 102 -> 120 KB with gzip.

The same on an M4 (Chrome 159, medians of 5 runs of each build in turns, nginx 20):

| pod | time, ms | CPU of all processes, s |
| --- | --- | --- |
| nginx, first / second pod | 82 / 73 -> 82 / 74 | 2.20 -> 2.21 |
| NumPy | 12994 -> 2786 | 17.07 -> 6.44 |
| Pillow | 9013 -> 6272 | 13.24 -> 10.42 |
| Java | 2079 -> 1597 | 6.05 -> 5.65 |
| Node.js | 2159 -> 1879 | 5.32 -> 5.09 |

Matrix product of doubles 156 -> 2.4 ms, sort of doubles 165 -> 18, WebP encode 369 -> 78, `Math.floor` over a Java
array 490 -> 162. `import numpy` (1.67 s), PNG, and JSON and zlib of Node.js stay the same. Two loops of Java looked
7-8 % slower (`axpy` 150 -> 161, strings 158 -> 171 ms), less than their runs differ. The loops of `ops.mjs` are 17 to 309
times as fast (3 runs), FMLA, which had code before, is the same.

- **Values that need the soft float.** A NaN, an infinity or a flag is still the work of the interpreter. Two
  ways there: `settle_finite` leaves the module (a bail), `settle` calls the interpreter's function in
  place. V8 keeps no value in a register over a call, even one that never happens: with calls everywhere, the
  matrix product took 20-30 % longer. With bails everywhere, comparisons over an array with NaNs took 3.0
  instead of 1.8 ms and `nanmax` 2.9 instead of 2.3 ms (Node.js, 3 runs in turns). So arithmetic bails, and comparisons, minimum and maximum, rounding and
  conversions call: NaNs are normal data there.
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
  them share (`SHARE`: the maps of blocks, `LEAVES`). A new static that compiled code reads belongs into one of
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

Tests: `A64_WASM=<dist/node/vmlinux.wasm>` runs all tests of this directory on CPU 0 of the module for
several CPUs (difftest 86300 cases against QEMU 8.2 and `fuzz.mjs --count 20`: no difference). What only shows with more than
one is in `../test/user/smptest.c`, which `../test/k3.test.mjs` runs: two threads that miss the write of
each other (DMB did nothing in `hot` at first), pairs whose half another CPU changes, code and mappings that change.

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

## Another thread compiles (2026-12-27)

A module costs the thread of the pod 0.5 ms on an M4 and more on x86: V8 checks it, and compiles its function at the
first call. A start of Java makes 400 of them, and the program stood still meanwhile. In a tab, a worker does both now
for all of its pods, and the program goes on in the interpreter until the module is there (`src/ahead.rs`,
`../host/ahead.mjs`). That costs the pod some 20 us per module.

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
  is about half (the column "no turns" below).
- **The maps of the blocks** (`BLOCK_MAPS`) are of the pod. The hashes of its maps come with a page, the other thread
  picks the place by them, and `claim` looks whether it is still free. If not, the page is compiled again.
- **Settings do not reach the other thread**: measure the ones of `a64_jit_config` from 3 on with `&compiler=0` in the
  bench page (`../test/browser/index.html`).

First pods, Chrome on the M4, medians of 8 to 10 rounds, a prototype with one such thread per pod. `today` in ms, then
the change of the time, and in brackets the change of the CPU time of all processes:

| | today | 260000, no turns | 260000 | 130000 | 65000 | 130000 without the thread |
| --- | --- | --- | --- | --- | --- | --- |
| nginx, first pod | 65 | -6 % | -5 % | -12 % (+3 %) | -11 % (+6 %) | +1 % (+2 %) |
| nginx, second pod | 63 | -7 % | -12 % | -17 % | -14 % | -1 % |
| Node.js | 269 | -4 % (0 %) | -7 % (-1 %) | -10 % (+6 %) | -13 % (+14 %) | +3 % (+5 %) |
| Python | 1181 | -6 % (+2 %) | -8 % (0 %) | -10 % (+6 %) | -11 % (+12 %) | -1 % (+4 %) |
| Java | 1030 | -8 % (+2 %) | -14 % (-2 %) | -20 % (-3 %) | -23 % (+8 %) | 0 % (+5 %) |
| PostgreSQL, first start | 2391 | -3 % (+2 %) | -4 % (+2 %) | -10 % (+5 %) | -12 % (+11 %) | -4 % (+2 %) |

The real page is [below](#the-price-of-a-module-2026-12-27): there, fewer instructions before a compile cost much more CPU time
than here.

Tests: `test/ahead.test.mjs`. `AHEAD=<n>` runs every test here with a second instance that compiles, and the CPU gets a
module when it asks for the nth time. The tests of `../test` take `AHEAD=1`.

A pitfall: a table that `build` reads has to be there on the other thread too (`a64_source`). Without the one of the
immediates (`sys::init`), every module lacked those instructions: all tests passed, and long programs took up to twice as
long. The test compares the bytes of the modules of both now.

## Pods share their modules (2026-12-27)

Pods of the same image run the same code, and each of them had it compiled again: PostgreSQL makes 480 modules, at every start.
The thread that compiles keeps them now (`library` in `../host/ahead.mjs`) and gives them to every pod of the tab that runs the same
code: a second pod, the replicas of a Deployment, a container that starts again.

- **It goes by the code, not by the image.** A page has a number (`hash` in `src/ahead.rs`), and the library compares all of its 1024
  instructions. libc is the same in many images.
- **A pod gets a module before its page is hot.** The library tells every machine the numbers of the pages that it has. A page of
  the program gets warm, at its first look (a quarter of the [price](#the-price-of-a-module-2026-12-27)): if the number is known, the
  machine asks for what there is (`THAT`), and has it after a turn of the event loop, nearly always before it would be hot.
- **A module fits every machine.** Its code has no address of a program, and the tables of the CPU are at the same place in every
  machine. Two things are of the machine. The map of the blocks (`BLOCK_MAPS`) goes by the hashes of the page, and `claim` looks whether
  the place is free. The small functions of other pages (`LEAVES`) have a place by their own number now, one of 4 in a row, so
  that it is the same in nearly every machine (`adopt` puts them there). When a place has something else, the machine gets a
  module of its own (`OWN`): 7 of the 480 of PostgreSQL.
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
  thread asks for one of 16 GiB (`collect`). Cloud machine, headless Chromium, all processes, one run each, with the pods of the table with the
  M4 below -> 60 s after they were deleted: 1676 -> 1119 MiB without the library, 1760 -> 1274 with it, 1672 -> 1024 when the modules went
  after 10 s.

Starts one after the other in Node.js (cloud machine): instructions in the interpreter, first start -> second one without and with
the library.

| | first start | second, before | second, now |
| --- | --- | --- | --- |
| nginx | 19.6M | 18.9M | 11.8M |
| Node.js | 76.7M | 74.7M | 50.9M |
| Python | 164.5M | 161.6M | 46.0M |
| Java | 219.3M | 215.3M | 136.2M |
| PostgreSQL, first start | 315.2M | 311.3M | 134.6M |

M4, headless Chrome 159, the real page, 8 rounds in turns, medians, wall time / CPU time of all processes of the browser in ms. The pods ran one
after the other, in this order:

| | without | 8 MiB | 16 MiB |
| --- | --- | --- | --- |
| nginx, the first pod of a tab | 322 / 905 | 317 / 906 | 324 / 909 |
| Python | 2001 / 3013 | 2007 / 3026 | 2010 / 3035 |
| again | 2000 / 2769 | 1798 / 2201 | 1801 / 2185 |
| Node.js | 292 / 591 | 296 / 588 | 291 / 585 |
| again | 300 / 532 | 255 / 334 | 247 / 331 |
| Java | 953 / 2108 | 968 / 2086 | 938 / 2016 |
| again | 932 / 2019 | 766 / 1080 | 753 / 1089 |
| Python once more | 2001 / 2944 | 1991 / 2934 | 1766 / 1856 |
| PostgreSQL, first start | 2238 / 4187 | 2248 / 4182 | 2245 / 4155 |
| again | 2232 / 3997 | 1914 / 2482 | 1886 / 2380 |
| Tomcat | 6258 / 11073 | 6241 / 11164 | 6195 / 10906 |
| again | 6242 / 11073 | 6056 / 9998 | 5775 / 8794 |
| four Python pods at once | 2521 / 12033 | 2469 / 10487 | 2472 / 10495 |
| all of them | 28423 / 57656 | 27445 / 51739 | 26827 / 49075 |
| memory of the browser, MiB | 1081 | 1121 | 1153 |
| 6 s after all pods were deleted | 954 | 987 | 1066 |

With 16 MiB, "again" was faster in every round for every program, and all pods together in every round than with 8. Three replicas of httpd at once
took 270 instead of 268 ms, and 562 instead of 608 ms of CPU time (10 rounds, before).

## Registers stay in locals (2026-12-27)

Joe's measure was `stress-ng --cpu 4 --cpu-method matrixprod` in a pod. That method multiplies matrices of `long
double`, which has 128 bits on arm64: it is the soft float of libgcc (`__multf3`, `__addtf3`), integer code with long
carry chains and many short blocks, and no vector code. `--perf` prints nothing, the kernel of the pods has no counters.

What changed, in this order. M4, Chrome 159, bogo ops/s of matrixprod in a pod, medians of 6 rounds with one CPU (10 s) and of 3
or 4 with four (15 s for steps 1 and 2, else 60 s):

| | 1 CPU | | 4 CPUs | |
| --- | ---: | ---: | ---: | ---: |
| before | 35.1, 35.6 | | 102, 95.3 | |
| step 1 | 45.0 | +28 % | | |
| steps 1 and 2 | 50.8 | +45 % | 140.0 | +37 % |
| steps 1 to 4 | 50.6 | +42 % | 136.6 | +43 % |
| all five | 50.9 | +43 % | 140.2 | +47 % |

The later steps are for other programs. The same pod with one CPU, M4, medians of 3 or 4 rounds, against the CPU before:

| | steps 1 to 4 | all five |
| --- | ---: | ---: |
| 62 values below, geometric mean | +21 % | +24 % |
| OpenSSL: ChaCha20-Poly1305 / MD5 / SHA-512 | +187 / +60 / +9 % | +209 / +60 / +10 % |
| AES-128-GCM, SHA-256 (instructions of their own) | +3 / +2 % | +4 / +2 % |
| RSA-2048 sign / ECDSA P-256 verify / Ed25519 verify | +64 / +101 / +20 % | +64 / +101 / +42 % |
| 7-Zip compress / decompress | +9 / +61 % | +11 / +61 % |
| zstd -1 compress / decompress | +26 / +3 % | +32 / +7 % |
| LZ4 compress / decompress | +14 / +21 % | +14 / +21 % |
| CoreMark / `sysbench cpu` | +10 / -2 % | +14 / +5 % |
| Python (4 programs), SQLite, Redis | 0 to +5 % | 0 to +5 % |
| 29 methods of stress-ng, geometric mean | +18 % | +21 % |

First pods, medians of 6 to 16 rounds, time / CPU time of all processes of Chrome in ms. The times of nginx and Java scatter more
than they differ:

| | before | all five | |
| --- | ---: | ---: | ---: |
| nginx | 80 / 2150 | 81 / 2180 | +1 / +2 % |
| Python | 1121 / 4320 | 1098 / 4470 | -2 / +4 % |
| Node.js | 270 / 2520 | 267 / 2550 | -1 / +1 % |
| Java | 904 / 4690 | 913 / 4980 | +1 / +6 % |
| PostgreSQL, first start | 2266 / 6370 | 2219 / 6570 | -2 / +3 % |

The CPU time is TurboFan's register allocation: a register that stays in a local from block to block is a longer live range.
Node.js on the cloud machine, `--turbo-stats-wasm`, first Java pod: 809 -> 1054 ms of 2240 -> 2571. Our own compiler takes
15 ms there instead of 8, although it goes through each page twice.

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

- `make` compiles each instruction twice. The first time, alone, tells `flow` what it reads, always writes, writes only
  to memory (a function of the interpreter does that), and if it may bail or leave. So these must not depend on what is around the instruction.
- Read registers with `getx` and `vget`, write them with `setx` and `vset`. Call `observed` before a function that reads or
  writes registers in memory (`helper` does it).
- If the second time does something that the first one did not say, `wrong` is set, and the page is compiled again in the
  old way (`a64_jit_config(11, 0)`: always). `a64_jit_stat(17)` counts these. It must stay 0: `test/fuzz.mjs`
  counts it as a difference, and its loops (`loop()`) are there because they had most of the bugs.
  `JITSTAT=1` of `../test/app.mjs` prints it for a program.

Of the 62 values only `correlate` of stress-ng is clearly slower, 960 -> 923 bogo ops/s (-4 %, M4, medians of 10 rounds), since
steps 1 to 4. The cause is unknown.

Tried and dropped, for `correlate` and for the CPU time of first pods: registers that stay in locals for a shorter way. M4,
against the CPU as it is, medians of 8 rounds (matrixprod 4, `correlate` 10):

| in locals, if read | stores wait | CPU time, Java / Python | matrixprod | `correlate` |
| --- | --- | ---: | ---: | ---: |
| in the block itself | for later blocks, too | +0.7 / -0.4 % | -4.7 % | -0.6 % |
| in the block itself | in the block and its loop | +0.9 / -0.8 % | -4.4 % | +2.6 % |
| there or in the next block | in the block and its loop | +0.2 / -1.0 % | -0.9 % | |
| anywhere later in the page | in the block and its loop | +1.2 / -0.9 % | +0.5 % | |

Tried and dropped: when jumps to a block bring different kinds of flags, NZCV as the common kind. In `__addtf3` that saves a
call of `flags_helper` (3.7 % of the time), but computing the bits before each such jump takes more (micro benchmark in
Node.js, 512 -> 530 ms). The multiplication of 64 by 64 bits to 128 (`i64.mul_wide_u`) would help UMULH, but no browser has it yet
(Chrome 159 and Node.js 26 refuse it).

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

ns for 8 numbers in loops over arrays, headless Chromium, cloud (Xeon 2.1 GHz), one run: before, with calls of the function that
uses singles, and as code of the JIT:

| loop | before | calls | code |
| --- | ---: | ---: | ---: |
| FP16 to FP32 | 137 | 32 | 4.8 |
| FP32 to FP16 | 136 | 38 | 6.5 |
| sum of x y, halves in memory, FP32 code | 281 | 66 | 12.7 |
| y += a x, FP16 instructions | 351 | 38 | 11.2 |
| the same, all FP32 | 6.9 | 6.4 | 6.9 |
| matrix product, FP16 (8 FMLA by element) | 3165 | 267 | 72 |
| the same with FP32 (16 FMLA) | 34 | 35 | 34 |

So FP32 is still twice as fast in a matrix product, and FP16 stays hidden. How the code works:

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

Geekbench in Node.js on the cloud machine (its own numbers need the internet, so there are none): HDR 25 -> 630 million
instructions per second. With two CPUs all 32 tests end, after 50 minutes.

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

Before, the number was the same for every page (260000 and 600000, "fixed" below). The real page with Chrome (`old` has no
other thread and the fixed number), medians, time / CPU time of all processes of the browser in ms. The M4 did 8 rounds in
turns, a Ryzen 9 5900X with Windows 10 rounds; do not compare the two, the page of the second one ran at half its speed:

| | M4, `old` | fixed | price | Ryzen, `old` | fixed | price |
| --- | --- | --- | --- | --- | --- | --- |
| nginx, first pod | 327 / 957 | 326 / 963 | 323 / 944 | 657 / 1943 | 649 / 1981 | 655 / 1998 |
| nginx, second pod | 155 / 315 | 155 / 329 | 154 / 333 | 267 / 483 | 275 / 502 | 272 / 503 |
| Python | 2079 / 3028 | 1992 / 3071 | 2022 / 3054 | 5151 / 7859 | 5069 / 7990 | 5041 / 7992 |
| Node.js | 394 / 612 | 375 / 620 | 372 / 601 | 629 / 967 | 619 / 987 | 620 / 1022 |
| Java | 1161 / 2066 | 1034 / 2083 | 1026 / 1983 | 2108 / 3301 | 1987 / 3390 | 2015 / 3409 |
| PostgreSQL, first start | 2404 / 4401 | 2305 / 4416 | 2265 / 4364 | 5553 / 10379 | 5496 / 10572 | 5334 / 10385 |
| four Python pods at once | 2644 / 11767 | 2572 / 12261 | 2560 / 11705 | 6404 / 26175 | 6560 / 27177 | 6432 / 26251 |
| all of them, against `old` | | -4.4 / +2.3 % | -4.5 / -1.2 % | | -1.4 / +3.0 % | -2.9 / +2.4 % |

On the M4 that is less time in all 8 rounds and less CPU time in 7 of them. On the Ryzen it is less time in 7 of 10 rounds, and the
CPU time is noise (less in 4 of 10). The browser takes 2 to 3 % more memory on the M4 (1099 -> 1136 MiB).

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

## Numbers

Before the steps above (they made AWK, seq, gzip and mem 6-20 % faster on the M1; this
table was not measured again): 2026-12-24, a 4-core cloud machine that other builds shared, wall time of the whole
program (start of the process to exit, compile of the modules included), medians of 5
alternating fresh processes. Node.js 24; v86 (jkroepke/v86 in its user mode with the
i386 busybox of `vm/test`) runs the same command.

| workload | instructions | a64 ms | a64 M/s | v86 ms | interpreter only ms (M/s) | Chromium worker ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| hello (busybox echo) | 0.02M | 17 | - | 27 | 13 | 12 |
| shloop (10000 rounds of sh) | 150M | 889 | 169 | 1171 | 2251 (67) | 1130 |
| sha256sum of 4 MiB | 212M | 224 | 949 | 1311 | 1772 (120) | 241 |
| md5sum of 4 MiB | 44M | 167 | 264 | 252 | 523 (84) | 161 |
| gzip of 2 MiB | 399M | 1854 | 215 | 1622 | 3537 (113) | 1328 |
| AWK loop | 259M | 958 | 270 | 1652 | 2635 (98) | 1005 |
| seq 1 200000 | 366M | 1372 | 267 | 1301 | 5850 (63) | 1492 |
| int (C loop) | 81M | 162 | 501 | - | 695 (117) | 191 |
| mem (memcpy, memset, sums) | 473M | 1103 | 429 | - | 5680 (83) | 1172 |
| fp (double loop with FMADD) | 44M | 151 | 291 | - | 896 (49) | 159 |
| neon (intrinsics) | 25M | 110 | 224 | - | 1398 (18) | 185 |

The interpreter column is 3 runs. The gzip of v86 ends with status 1 in the toy kernel after the work. gzip and
seq are where v86 is as fast or faster: code that changes the page every ~20-40
instructions, where the cost is the call of the next module, not the code in it.

Steps that were measured (Node.js, alternating, medians): the decoded kind per page
against decoding every time: sha256sum 59 -> 101, gzip 72 -> 99, int 62 -> 89 M/s. A
code TLB and the hashed data TLB: bails of shloop 1.1M -> 10k. Only the registers of
loops in locals instead of all 32 at every call: int 322 -> 246 ms, seq 2384 -> 2085,
AWK 1683 -> 1559 ms. JIT threshold 50 / 300 / 1500 / 6000 jumps: the same within the
noise here, but not for a pod start (twelfth session). FMADD of doubles without the soft float (interpreter): fp 24 -> 30 M/s.
