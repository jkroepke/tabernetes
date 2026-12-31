# Benchmarks of a64-cpu

What was measured of the CPU of the pods, and how. The design, the rules and one line for each idea that was dropped are
in [AGENTS.md](AGENTS.md). Add new results with the date, the machine, the browser and the number of rounds. The sections
are in the order of the work: an older number is not the speed of today, and "now" and "today" mean the day of the section.

## How to measure

- `../test/pod-bench.mjs` and `../test/app.mjs` run pods and images in Node.js, `../test/browser/run.cjs` in a browser. How
  to call them is in the [benchmarks of the VM](../BENCH.md#how-to-measure).
- `JIT_CONFIG=key=value,...` (`&jit=` in the bench page) calls `a64_jit_config`, so one build compares its own settings.
  `JITSTAT=1` of `app.mjs` prints what the modules did, `JITSTAT=2` of `pod-bench.mjs` the instructions without code.
- `test/micro.mjs` has loops of a few instructions, `test/ops.mjs` the time of each vector and float instruction.
- **Decide with an M4 and real Chrome**, compare medians of alternating runs, each in a new browser with a profile on disk
  (`PROFILE=1`). A cloud machine is good for counts, its times vary by 10 to 40 %.
- Swap the order of the builds every second time: the second browser of a pair is faster.
- Count bails in pods, not with `test/a64user.mjs`: its stack and its mappings share entries of the TLB.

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

Kept: **small functions in the place of their call** (see Design in [AGENTS.md](AGENTS.md#design)). python and the JVM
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
in Chrome; since 2026-12-28 for Firefox, see `AGENTS.md`), and relaxed SIMD (only for the vector code of crypto). A profile-guided
build of the CPU was built later, see "A profile-guided build".

### The second round of the research: other designs

**The table at the top of a module has an entry per block**, the second change. The
`br_table` covered every instruction from the first block of a module to its last: 645
entries for 34 blocks in the modules of an nginx start, 847 for 65 in Python. The baseline
compiler of V8 has no jump table: it makes a tree of compares with a jump per entry (~14
bytes of machine code each), and the optimising compiler makes a block per entry. A test
that made every table 1024 entries long showed that this costs: nginx pods in headless
Chromium +5 % and the CPU of all processes +7 %. Now a map in memory gives the number of the
block (see Design in [AGENTS.md](AGENTS.md#design)): one load more per dispatch, and a table of 34 entries. The modules are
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
pod" in `../BENCH.md`.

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
  one and passed in the other. Both are allowed (see [What is there](AGENTS.md#what-is-there)), but the two must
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

## Fixed addresses (2026-12-26)

Bails, Node.js, one start each (three at random; two for the databases). What was changed is in
[AGENTS.md](AGENTS.md#fixed-addresses-2026-12-26).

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

## Another interpreter (2026-12-26, twelfth session)

Joe asked for other designs instead of small steps, measured on his PC and his M4. The PC is
JOK-PC: a virtual machine (Hyper-V, Linux) with 2 cores and 4 threads of a Ryzen 9 5900X, and
Chrome for Testing 159.0.8154.113 in headless mode. Unless a line says something else, the
numbers here are from there: the bench page with `prewarm=1`, first pods of a new browser with
a profile on disk, the builds in turns, medians of 7-13 visits, `go` to done, CPU time of all
processes of the browser. The M4 ran the finished builds in one go at the end (the same Chrome,
medians of 8 visits, 6 of Java and PostgreSQL). The cloud machine only counted.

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
  knows the host by the sign of its NaN), until [the price of a module](AGENTS.md#the-price-of-a-module-2026-12-27). A fit over these runs with the instructions and
  modules that Node.js counted (nginx, Node.js and Python, at most 11 ms off): a module costs
  the thread of the pod 1.7 ms on JOK-PC and 0.5 ms on the M4, and an interpreted instruction
  2.1 and 1.7 ns more than a compiled one, so a module pays after 800000 and 270000 more
  instructions. Without other load a module costs 2.2 times as much on JOK-PC as on the M4,
  the rest is the optimizer of V8 on the same two cores: an x86 processor with more cores,
  which nobody has measured, may want a limit between the two.

  The warm-up machine of `../api/machine.ts` compiled after 300 jumps. 300, 1600, 10000 and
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

### A state stays in the form of the S-box between two rounds (2026-12-29)

What was built: "Between two rounds" and the points behind it in [AGENTS.md](AGENTS.md#code-for-the-crypto-instructions-2026-12-26). `mise run bench`
in Chrome 159 on an M4, v2.6.0 against the same with this code, medians of 12 values from six tabs, OpenSSL with 16 KiB in MB/s:

| | AES-128-GCM | AES-256-GCM | AES-128-CTR | AES-256-CTR | AES-128-CBC | SHA-256 |
| --- | --- | --- | --- | --- | --- | --- |
| before | 381 | 316 | 606 | 429 | 174 | 444 |
| after | 386 | 463 | 792 | 550 | 254 | 446 |

AES-128-GCM runs at 441 to 449 MB/s in one of six tabs: its loop in the libcrypto of Debian goes on in the next page, and an interrupt can cut it once
more. SHA-256 has two speeds with every build, about 445 and 410, so one tab per build says nothing about it.
CoreMark, RSA, ECDSA, Ed25519, ChaCha20, the starts of nginx, Python and Node.js, CPU time and memory: within 3 %.

The same on an x86 host, Node.js 26 on the cloud machine (4 Xeon cores), two runs of each build in turns:

| | AES-128-GCM | AES-128-CTR | AES-128-CBC | SHA-256 |
| --- | --- | --- | --- | --- |
| before | 163, 172 | 339, 341 | 237, 237 | 308, 308 |
| after | 247, 249 | 488, 490 | 292, 293 | 305, 271 |

The loop of AES-GCM (four blocks) in the machine code of V8 for Arm: 4716 -> 3353 instructions, 2028 -> 1317 of them with vectors. V8 takes less
time to compile the modules of that run (TurboFan, all of them, 120 -> 54 ms), because the blocks have less code; the longest one takes 24 ms, not 15.
a64-cpu.wasm 507 -> 530 KB.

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

## Another thread compiles (2026-12-27)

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

## Pods share their modules (2026-12-27)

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

The steps 1 to 5 are in [AGENTS.md](AGENTS.md#registers-stay-in-locals-2026-12-27).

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

Tried and dropped, for `correlate` and for the CPU time of first pods: registers that stay in locals for a shorter way. M4,
against the CPU as it is, medians of 8 rounds (matrixprod 4, `correlate` 10):

| in locals, if read | stores wait | CPU time, Java / Python | matrixprod | `correlate` |
| --- | --- | ---: | ---: | ---: |
| in the block itself | for later blocks, too | +0.7 / -0.4 % | -4.7 % | -0.6 % |
| in the block itself | in the block and its loop | +0.9 / -0.8 % | -4.4 % | +2.6 % |
| there or in the next block | in the block and its loop | +0.2 / -1.0 % | -0.9 % | |
| anywhere later in the page | in the block and its loop | +1.2 / -0.9 % | +0.5 % | |

## Halves, and flush to zero (2026-12-28)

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

Geekbench in Node.js on the cloud machine (its own numbers need the internet, so there are none): HDR 25 -> 630 million
instructions per second. With two CPUs all 32 tests end, after 50 minutes.

## Floats: one check for many instructions (2026-12-28)

`test/ops.mjs --loops`, ns per call, a cloud machine with 4 cores (x86), headless Chromium 159, medians of 3 runs, before -> after:

| loop | | |
| --- | --- | --- |
| distance of two image patches | 9471 -> 6566 | 1.44x |
| weighted sum of four rows | 2385 -> 1920 | 1.24x |
| matrix product, 4 by 4 floats | 1992 -> 1417 | 1.41x |
| sum of products, floats | 749 -> 709 | 1.06x |
| rays against spheres, floats | 3441 -> 2401 | 1.43x |
| bodies that attract each other, doubles | 3597 -> 3039 | 1.18x |
| a polynomial of each double | 3552 -> 2241 | 1.58x |
| the largest of doubles, with a branch | 4722 -> 4462 | 1.06x |
| requantize, one shift | 3281 -> 2350 | 1.40x |
| requantize, a shift per channel | 24029 -> 4429 | 5.43x |
| shifts left by a count per lane | 18171 -> 1685 | 10.8x |
| sums of products of bytes | 189 -> 190 | the same |
| fixed point of 16 bits | 695 -> 666 | the same |

Chrome 159, headless, `main` and the new build in turns on two machines: thousands of calls per second of the loops, medians of 4 rounds; programs and
first pods, medians of 5 to 16 rounds. The Ryzen 9 5900X runs Windows.

| | M4 | | Ryzen | |
| --- | --- | --- | --- | --- |
| distance of two image patches | 235 -> 275 | +17 % | 121 -> 137 | +13 % |
| the same with flush to zero | 118 -> 130 | +10 % | 67 -> 70 | +4 % |
| weighted sum of four rows | 849 -> 1058 | +25 % | 338 -> 453 | +34 % |
| the same with flush to zero | 545 -> 679 | +25 % | 280 -> 347 | +24 % |
| matrix product | 1222 -> 1434 | +17 % | 517 -> 625 | +21 % |
| sum of products, floats | 2002 -> 2108 | +5 % | 1138 -> 1216 | +7 % |
| rays against spheres | 644 -> 763 | +19 % | 324 -> 380 | +17 % |
| the same with flush to zero | 254 -> 256 | +1 % | 126 -> 139 | +10 % |
| bodies, doubles | 702 -> 782 | +11 % | 274 -> 294 | +7 % |
| a polynomial of each double | 669 -> 850 | +27 % | 371 -> 531 | +43 % |
| the largest of doubles | 472 -> 520 | +10 % | 262 -> 279 | +6 % |
| requantize, one shift | 1315 -> 1316 | the same | 670 -> 736 | +10 % |
| requantize, a shift per channel | 106 -> 732 | 6.9x | 49 -> 278 | 5.7x |
| shifts left by a count per lane | 141 -> 1388 | 9.8x | 59 -> 781 | 13x |
| sums of products of bytes | 8258 -> 8322 | +1 % | 4449 -> 4484 | +1 % |
| fixed point of 16 bits | 2454 -> 2574 | +5 % | 1555 -> 1561 | the same |
| sysbench, its memory test (reads the clock all the time) | 1445 -> 2028 | +40 % | 620 -> 912 | +47 % |
| sysbench, its CPU test | 4641 -> 4852 | +5 % | 2653 -> 3491 | +32 % |
| stress-ng: sieve, explog, double | | +143, +42, +16 % | | +165, +13, +25 % |
| stress-ng: float, fft, rgb | | +13, +12, +15 % | | +13, +25, +3 % |
| Redis, GET and SET | | +15, +9 % | | +13, +9 % |
| zstd -1, unpack | 301 -> 303 MB/s | +1 % | | +1 % |
| first pod of nginx, ms | 81.0 -> 80.6 | the same | 164 -> 163 | the same |
| of Python | 1101 -> 1099 | the same | 3205 -> 3218 | the same |
| of Java | 923 -> 909 | -1 % | 2284 -> 2317 | +1 % |

The CPU time of Chrome for these pods is the same on the M4 (2.06 / 4.53 / 4.99 s). The first 16 rounds of nginx on the Ryzen said +4 %.
42 more, against two copies of `main`, say -0.2 % (95 %: -2.9 to +2.5 %), and the same CPU time: two copies of one build were 3 % apart. `rand` of stress-ng is 26 % slower on the Ryzen in each round, and the
same on the M4 and in the cloud. The two modules in which it runs are byte for byte the ones of `main`, so this comes from where V8 puts their
machine code.

Geekbench 6.7, single core, seconds that a whole test runs (Node.js 26, cloud, both builds at the same time; the other tests are within 8 %):

| test | before | after |
| --- | ---: | ---: |
| Object Remover | 224 | 181 |
| Background Blur | 147 | 120 |
| Asset Compression | 111 | 85 |
| HDR | 94 | 82 |
| Ray Tracer | 84 | 55 |
| Structure from Motion | 80 | 66 |
| Photo Library | 47 | 39 |
| Object Detection | 44 | 36 |
| Photo Filter | 42 | 37 |
| all 16 | 1234 | 1067 |

## A loop stays one block (2026-12-29)

What it is: [AGENTS.md](AGENTS.md#a-loop-stays-one-block-2026-12-29). The real page in Chrome, medians. The Ryzen is a 5900X with Windows.

`sysbench cpu` in a pod that ran CoreMark before, on the M4: `main` 4950 events/s in 17 of 18 runs, with the change 10100 in 9 of 9. Alone in a
new pod, both have ~10300. The Ryzen has no two speeds there: ~4250 with and without the change.

| | M4 | Ryzen |
| --- | ---: | ---: |
| `correlate` of stress-ng | +11 % | +37 to +57 % |
| `dither` of stress-ng | -1.6 % | -12 to -13 % |
| LZ4, unpack | +4.8 % | |
| ECDSA P-384 | +3 to +4 % | |
| 67 programs, four rounds | | +2.6, +0.2, +2.6, -0.6 % |
| first pod of nginx | the same (18 rounds) | -1.7 % time (40 rounds, 95 %: -4.8 to +1.3 %) |
| first pod of Python, time | the same | -0.7 % |
| first pod of Java, time | 949 and 897 (two copies of `main`) -> 922 ms | +0.7 % |

The CPU time of the first pods is the same on both. SHA-256 of OpenSSL lost 8 % on the M4 in this measurement (417 -> 384 MB/s). Since then,
loops of more than 48 instructions keep their entries, and its module is byte for byte the one of `main` again. The final build on the M4:
421 and 422 MB/s for two copies of `main`, 422 with the change, and `sysbench cpu` fast in 4 of 4 pods (`main`: 3 of 8). The other rows are
from the build before.

## The price of a module (2026-12-27)

What it is, and what was dropped: [AGENTS.md](AGENTS.md#the-price-of-a-module-2026-12-27).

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

## Pages that lack an entry, and stubs of the PLT (2026-12-29)

What was built: "Small functions in the place of their call" and "The price of a module" in [AGENTS.md](AGENTS.md). `mise run bench` in
Chrome 159 on an M4, v2.6.0 against the same with both changes, 4 rounds in turns, medians:

| | before | after | |
| --- | ---: | ---: | ---: |
| SQLite, 1/s | 1.264 | 1.441 | +14.0 % |
| WordPress, pages/s | 2.746 | 2.965 | +8.0 % |
| nginx, requests/s | 6385 | 6684 | +4.7 % |
| Node.js, requests/s | 2259 | 2350 | +4.0 % |
| Redis, SET/s and GET/s | 129310, 143198 | 132743, 148148 | +2.7, +3.5 % |
| PostgreSQL, reads and writes, tx/s | 6005, 1587 | 6129, 1631 | +2.1, +2.8 % |
| Python, strings, fannkuch and nbody, 1/s | 1.489, 5.525, 3.248 | 1.541, 5.353, 3.200 | +3.5, -3.1, -1.5 % |
| CoreMark | 15385 | 15464 | +0.5 % |
| starts of nginx, Python, Node.js, ms | 185, 1206, 213 | 185, 1185, 211 | +0.1, +1.8, +0.8 % |
| starts of Java, PostgreSQL, WordPress, ms | 1039, 3788, 2395 | 1107, 3766, 2379 | -6.1, +0.6, +0.7 % |

The values of Java overlap (noise 6 %). CPU time: SQLite -10 %, WordPress -4 %, Node.js -3 %, PostgreSQL +1 %, the starts +1 %.

A Node.js for arm64 under qemu-user compiles a dumped module and prints its machine code (`--no-liftoff --no-wasm-lazy-compilation
--print-wasm-code`), so what V8 makes for an Arm computer can be read without one. A jump to another module is about 80 instructions there, a call
and its return 110 to 160. What did not pay:

- **A shorter check of an address** (9 instead of 11 Arm instructions: `ubfx` for the index, `eor` and `cbnz` for the compare):
  CoreMark -3.5 %, SQLite -1 %, others +1 to +2 %. Fewer instructions, but no shorter chain.
- **Functions of up to 16 instructions with branches in the place of their call**: WordPress and SQLite leave their modules
  as often as before, because most of their small calls were stubs of the PLT.

## A jump hands over the block (2026-12-29)

Until then every module looked up in its map which block starts at the pc, at its start and at each jump of its own. Now who enters it
says the number ("Design" in [AGENTS.md](AGENTS.md)). `mise run bench` in Chrome 159 on an M4, medians, against the build before it:

| | before | after | |
| --- | ---: | ---: | ---: |
| PostgreSQL, reads and writes, tx/s | 6036, 1605 | 6441, 1681 | +6.7, +4.7 % |
| nginx, requests/s | 6710 | 7129 | +6.2 % |
| WordPress, pages/s | 2.962 | 3.028 | +2.2 % |
| Redis, SET/s and GET/s | 130700, 143500 | 132700, 147100 | +1.5, +2.5 % |
| Node.js, requests/s | 2357 | 2413 | +2.4 % |
| SQLite, 1/s | 1.410 | 1.427 | +1.1 % |
| CoreMark | 15580 | 14870 | -4.6 % |
| starts of nginx, Python, Node.js, ms | 185, 1194, 215 | 189, 1185, 214 | -2.2, +0.8, +0.5 % |
| starts of Java, PostgreSQL, WordPress, ms | 1039, 3773, 2344 | 1023, 3656, 2310 | +1.6, +3.2, +1.5 % |

CPU time: nginx -5 %, Redis and SQLite -4 %, the starts -1.5 %, CoreMark +6 %. With 2 CPUs and in a node, CoreMark loses 1 %.

CoreMark runs 4 % fewer Arm instructions than before and takes the dispatch as often, about once per 14 instructions of the program, and is slower
all the same. In a second run (two browsers, 8 values of the build before it, CoreMark within 1 % between tabs) two other forms were no better:

| | CoreMark | nginx |
| --- | ---: | ---: |
| as it is | -3.4 % | +8.6 % |
| a jump inside a page looks the number up | -3.9 % | +5.8 % |
| a module looks its first block up itself | -6.1 % | +5.8 % |

One tab per build is one sample, however many values it has: `luajit-loop` was 14 % apart in two tabs with the same files, and always
within 1 % in one tab.

## A profile-guided build (2026-12-29)

Not kept. `-Cprofile-generate` of rustc 1.97 works for Wasm without the runtime of LLVM (`RUSTC_BOOTSTRAP=1`,
`-Zno-profiler-runtime`, `-Cllvm-args=-disable-vp`): the crate minicov writes the counters into the memory, and its version
must fit the LLVM of rustc (0.3.8 for LLVM 22; with 0.3.9 it traps). The profile came from one start each of nginx, the glibc
text tools, Python, `warm`, `cpu` and `tiny`. "split" has `-hot-cold-split` too. The file grows from 508 to 581 KB (gzip 141
to 148 KB). A second copy of the build of today shows the noise.

Cloud machine, alternating rounds, medians. Headless Chromium with `prewarm=1`, first pod / later pods / CPU of all processes
(nginx 10 rounds, Python only 3 or 4):

| build | nginx, ms | CPU, s | Python, ms | CPU, s |
| --- | --- | --- | --- | --- |
| today | 316 / 274 | 3.39 | 3648 / 2740 | 11.75 |
| today, again | 325 / 279 | 3.44 | 3714 / 2834 | 11.51 |
| profile | 328 / 278 | 3.59 | 3693 / 2645 | 11.94 |
| profile and split | 337 / 272 | 3.56 | 3618 / 2728 | 11.58 |

Node.js, nginx (10 rounds): first pod 182, 183, 183 and 188 ms, later pods 120, 122, 123 and 121 ms (in the order of the
table), and the CPU time of the process for a later pod 213, 212, 263 and 255 ms. The main thread needs the same time, so the
rest is probably V8, which has more code to compile. Without the JIT (`JIT=0`, 6 rounds) a later nginx pod takes 125, 124, 124
and 125 ms: the interpreter itself does not get faster either.

`mise run bench` in Chrome 159 on an M4 (4 rounds) with this profile, with one of the pod kernel (its profile is in
[../BENCH.md](../BENCH.md), "Other builds of the same kernel"), and with both. The mean speed against the build of today, and the
last column is that build once more:

| | CPU | kernel | both | today, again |
| --- | ---: | ---: | ---: | ---: |
| synthetic | 0.0 % | +0.6 % | +0.4 % | +0.3 % |
| applications | +0.2 % | +0.1 % | -0.3 % | +0.6 % |
| real world | +0.2 % | 0.0 % | +0.2 % | +2.1 % |
| CPU time, real world | -0.6 % | -0.3 % | -0.2 % | +0.6 % |

The first nginx pod took 197 ms, 192 with the CPU, 190 with the kernel, 206 with both, and 179 with the build of today again. So
nothing here is more than the noise.

## A loop that looks ahead (2026-12-29, not kept)

One look into the TLB for all turns of a loop that stay in their pages (the design is in [AGENTS.md](AGENTS.md)). `mise run bench` in
Chrome 159 on an M4, two runs of 3 rounds, each with a new browser and another order. The last column is the same build as "before" in a
tab of its own:

| | looks ahead | before, again |
| --- | ---: | ---: |
| loop-product | +26.2, +26.0 % | +0.2, +0.4 % |
| loop-dot | +26.0, +26.3 % | 0.0, -0.7 % |
| loop-largest | +17.9, +18.1 % | -0.4, -0.1 % |
| loop-bytes | +17.5, +18.0 % | -0.4, -0.1 % |
| loop-rows | +13.8, +14.8 % | 0.0, 0.0 % |
| loop-fixed | +9.1, +5.5 % | +1.4, 0.0 % |
| loop-patches | +5.3, +5.9 % | +0.2, +0.5 % |
| loop-bodies | +1.9, +2.1 % | -0.1, +0.4 % |
| loop-rays | -5.6, -5.5 % | -0.3, -2.8 % |
| sysbench-memory | -2.6, -2.5 % | +1.4, -0.9 % |
| lz4-decompress | -0.9, -3.1 % | -0.1, -0.8 % |
| zstd-decompress | -1.1, -1.3 % | -0.4, +0.8 % |
| CoreMark | -1.3, -0.1 % | -0.7, -0.9 % |
| nginx, requests | -1.9, 0.0 % | -1.4, -1.3 % |
| Node.js, requests | +0.3, +0.4 % | +1.5, +0.7 % |

The other loops and `stress-*` moved no more than the build before it did against itself. In Node.js on x86 in the cloud: loop-dot 1.98
times as fast, product 1.39, rows 1.24, bytes 1.22, fixed 1.17, patches 1.15, bodies 1.02, rays 0.99.

## A loop that goes on in the next page (2026-12-30, not kept)

The versions are in [AGENTS.md](AGENTS.md#a-loop-that-goes-on-in-the-next-page-2026-12-30-not-kept). `mise run bench` in Chrome 159 on an M4, 3 rounds
in each new tab, the order of the builds changed. Medians; "again" is a copy of main.

Six tabs of each build:

| | main | every loop | only loops with AES |
| --- | ---: | ---: | ---: |
| AES-128-GCM, MB/s | 387.6 | 449.8 | 450.3 |
| PostgreSQL, read, tx/s | 6533 | 6230 | 6280 |
| PostgreSQL, write | 1728 | 1647 | 1652 |
| SQLite, 1/s | 1.441 | 1.399 | 1.407 |

Four tabs of each build, and one with OpenSSL. In main (`find` called), only that function is no longer inlined:

| | main | main (`find` called) | only loops with AES, `find` inline |
| --- | ---: | ---: | ---: |
| AES-128-GCM, MB/s | 385.6 | | 444.9 |
| PostgreSQL, read, tx/s | 6522 | 6269 | 6440 |
| PostgreSQL, write | 1728 | 1658 | 1706 |

Four tabs of each build, and one with OpenSSL:

| | main | again | only loops with AES, `find` inline | the same, no work for other pages |
| --- | ---: | ---: | ---: | ---: |
| AES-128-GCM, MB/s | 389.7 | | | 450.1 |
| PostgreSQL, read, tx/s | 6564 | 6530 | 6426 | 6427 |
| PostgreSQL, write | 1731 | 1734 | 1693 | 1697 |
| SQLite, 1/s | 1.436 | 1.435 | 1.440 | 1.441 |

AES-256-GCM, CTR, CBC and SHA-256 are the same with all of them.

## More steps in one (2026-12-30, not kept)

60 (main), 120 and 240 joined steps in the loop of the interpreter, "one" is main with a single `match` (the design is in
[AGENTS.md](AGENTS.md)). Starts of `mise run bench` in Chrome 159 on an M4, medians in ms of two runs of 6 rounds. The first run had slow
phases that hit some builds more than others. "again" is the same build as main:

| start | main | again | one | 120 | 240 |
| --- | ---: | ---: | ---: | ---: | ---: |
| nginx | 209, 188 | 194, 188 | 216, 190 | 200, 197 | 200, 186 |
| Node.js | 277, 213 | 215, 217 | 281, 216 | 281, 211 | 242, 215 |
| Python | 1204, 1186 | 1180, 1184 | 1186, 1192 | 1208, 1175 | 1176, 1184 |
| Java | 1074, 1028 | 1017, 1014 | 1040, 997 | 1009, 1006 | 1003, 976 |
| Redis | 236, 224 | 241, 239 | 269, 189 | 263, 203 | 189, 205 |
| PostgreSQL | 3798, 3677 | 3692, 3676 | 3715, 3657 | 3787, 3689 | 3741, 3641 |
| WordPress | 2595, 2318 | 2296, 2330 | 2534, 2362 | 2657, 2287 | 2348, 2292 |

Time in the loop (`hot`), CPU profiles of 3 starts, medians in ms:

| start | M4: main | again | one | 120 | 240 | Ryzen: main | again | 240 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node.js | 100.6 | 106.2 | 97.9 | 92.2 | 92.6 | 194.2 | 200.9 | 198.3 |
| Java | 422.7 | 426.5 | 397.1 | 394.1 | 376.2 | 935.8 | 929.4 | 969.3 |
| Redis | 53.1 | 51.9 | 51.2 | 48.8 | 49.2 | 107.2 | 107.5 | 111.9 |
| Python | 235.9 | 238.0 | 228.8 | 239.6 | 225.9 | 554.9 | 542.5 | 569.2 |

On the Ryzen 9 5900X (Chrome on Windows), 12 rounds against the mean of both main in the same round, with the 95 % range, only what
excludes zero: 240: Java +3.8 % (1.3 to 6.4), nginx +2.2 % (0.4 to 4.0), CPU time +1.3 % (0.1 to 2.6). 120: Java +4.7 % (1.7 to 7.7),
PostgreSQL +2.8 % (1.2 to 4.3), CPU time +1.4 % (0.6 to 2.2). One: WordPress +2.4 % (0.5 to 4.4). Longer is worse.

Where the time of a start goes, on the thread of the pod (M4, main, medians of 3 in ms):

| start | total | busy | CPU (the loop and its helpers) | modules | kernel | JavaScript | V8 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| nginx | 171 | 67 | 39.8 | 8.8 | 8.2 | 11.9 | 0.6 |
| Node.js | 306 | 194 | 130.7 | 36.0 | 8.8 | 18.4 | 0.4 |
| Python | 1276 | 1118 | 323.9 | 752.9 | 15.6 | 29.3 | 0.9 |
| Java | 1162 | 981 | 617.5 | 320.4 | 18.4 | 36.7 | 2.2 |
| Redis | 335 | 121 | 72.7 | 19.6 | 14.3 | 15.9 | 0.2 |
| PostgreSQL | 4028 | 3797 | 1022.7 | 2575.4 | 132.3 | 69.0 | 2.8 |
| WordPress | 2632 | 2432 | 631.4 | 1575.7 | 131.2 | 88.6 | 6.4 |

## Programs with several processes (2026-12-30)

The TLBs and jump cells of 13 address spaces instead of 4, and also with cells of its own for each address space (dropped).
`mise run bench` in Chrome 159 on an M4, medians of two runs of 3 rounds, in opposite order; "again" is the same build as main:

| test | main | again | 13 | 13, own cells |
| --- | ---: | ---: | ---: | ---: |
| postgres-read, tx/s | 6546 | 6484 | 7534 | 7789 |
| postgres-write, tx/s | 1714 | 1728 | 2014 | 2070 |
| nginx-requests, /s | 7263 | 7138 | 7378 | 6860 |
| node-requests, /s | 2587 | 2537 | 2530 | 2450 |
| redis-set, /s | 132600 | 132450 | 129870 | 127800 |
| redis-get, /s | 145120 | 147420 | 146880 | 138420 |
| SQLite, 1/s | 1.435 | 1.432 | 1.439 | 1.301 |
| wordpress-pages, /s | 3.066 | 3.056 | 3.065 | 2.919 |
| nginx-start, ms | 187 | 177 | 179 | 190 |
| node-start, ms | 211 | 208 | 209 | 209 |
| python-start, ms | 1160 | 1163 | 1168 | 1194 |
| java-start, ms | 1001 | 1000 | 1009 | 1005 |
| redis-start, ms | 212 | 172 | 176 | 234 |
| postgres-start, ms | 3637 | 3605 | 3622 | 3708 |
| wordpress-start, ms | 2291 | 2269 | 2263 | 2334 |

The slowest postgres-read with 13 is 7384 tx/s and the fastest of main 6668. CPU time is the same within 1 %, and so is the memory.

`pgbench` alone, 6 s in Node.js (x86 in the cloud, counters): 16,400 switches, 5,200 of them to an address space without a TLB; with 13
none. 17 million calls of `find_helper`, 4 million of them for code without a module.

**The CPUs of a node** kept 4 until then, too. How many of the switches went to an address space that had been on this CPU before and had lost its
place (Chromium in the cloud, one run each; the numbers for 13 are computed from how many others ran in between):

| in the node | 1 CPU, 4 places | 1 CPU, 13 | 4 CPUs, 4 places | 4 CPUs, 13 |
| --- | ---: | ---: | ---: | ---: |
| from Ready until the first nginx pod is | 7 % | 0.1 % | 4 % | 0.1 % |
| pgbench, 4 clients | 34 % | 0.2 % | 1 % | 0.1 % |
| 6 nginx pods at once | 20 % | 0.5 % | 5 % | 0.6 % |
| 10 s idle | 12 % | 3 % | 7 % | 1 % |

A pod with 4 CPUs: 0.2 % with PostgreSQL, none with Node.js and WordPress.

A node (`join --here`) in headless Chrome 159 on an M4, medians of 5 rounds in turns, ms; "again" is the same build as 4 places:

| | 1 CPU, 4 places | again | 13 | 4 CPUs, 4 places | again | 13 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| pgbench, 4 clients read | 2222 | 2188 | 1927 | 980 | 1002 | 934 |
| pgbench, 16 clients read | 2466 | 2465 | 2215 | 785 | 741 | 740 |
| pgbench, 4 clients write | 2194 | 2207 | 1833 | 1060 | 988 | 887 |
| node Ready | 2595 | 2583 | 2582 | 1363 | 1270 | 1324 |
| first nginx answers | 5285 | 5159 | 5251 | 3050 | 3074 | 3073 |
| 6 nginx pods at once | 2058 | 2112 | 1923 | 1252 | 1403 | 1279 |
| 1200 pipelines of a shell | 759 | 760 | 751 | 247 | 244 | 248 |
| first start of PostgreSQL | 2971 | 3059 | 2983 | 3190 | 2925 | 3245 |
| memory of Chrome, MiB | 1937 | 1955 | 1971 | 2173 | 2186 | 2206 |

With one CPU, all three of pgbench were faster in 5 of 5 rounds, in wall time and in CPU time (-10 to -16 %). With 4 CPUs, the CPU time of
"4 clients write" is the same, so that gain is not sure.

On x86 (JOK-PC, Chrome, two runs, medians of 4 values, `mise run bench`), pods with one CPU, in percent against main, in brackets main against itself:
PostgreSQL reads +15.0 (-0.9) and writes +14.3 (-1.2). nginx, Node.js, Redis, SQLite and WordPress are within 2 to 3 % of the second main, the starts and
the CPU time without a clear change. Memory was not measured.

### Processes that share their jumps (2026-12-30)

`mise run bench` in Chrome 159 on an M4, medians of two runs of 6 rounds in opposite order (10 values, because the first round
does not count, and 20 of main, which ran as two builds). "Always a list" is the first version, in a run of its own against the main of then (4 values and 8). The upper bound
(8 values and 16) is one number for all address spaces, which is wrong (dpkg fails):

| test | upper bound | always a list | now | now, lowest and highest | main |
| --- | ---: | ---: | ---: | ---: | ---: |
| postgres-read, tx/s | +15.8 % | +10.5 % | +16.6 % | 9034 to 9253 | 7747 to 8005 |
| postgres-write, tx/s | +12.4 % | +8.6 % | +9.0 % | 2202 to 2300 | 1990 to 2091 |
| postgres-connect, tx/s | | -4.7 % | +0.6 % | 308.5 to 319.6 | 302.2 to 322.2 |
| dpkg, /s | | -2.1 % | +0.5 % | | |
| node-requests, /s | | -2.7 % | +2.2 % | 2543 to 2703 | 2367 to 2717 |
| SQLite, 1/s | | -2.5 % | -0.1 % | 1.466 to 1.495 | 1.460 to 1.517 |
| processes, /s | +3.5 % | -2.4 % | -0.2 % | | |
| pipe, MB/s | +12.7 % | +8.2 % | -1.1 % | | |

postgres-connect (a connection for each query) and dpkg are not in the suite. CPU time and memory are the same. The table for jumps (`TARGETS`) came between the
first version and this one, so their columns have different builds of main below them.

Starts and other servers, the same way (12 values of the starts and 10 of the rest for each build; "again" is the same build as main):

| test | main | again | now |
| --- | ---: | ---: | ---: |
| nginx-start, ms | 187.6 | 180.0 | 187.7 |
| python-start, ms | 1147 | 1156 | 1154 |
| node-start, ms | 210.4 | 209.6 | 212.2 |
| java-start, ms | 1008 | 1019 | 1014 |
| postgres-start, ms | 3566 | 3609 | 3592 |
| wordpress-start, ms | 2245 | 2252 | 2239 |
| nginx-requests, /s | 7698 | 7440 | 7488 |
| nginx-server, /s | 58301 | 58617 | 59365 |
| python-compile | 65.21 | 65.10 | 65.07 |
| wordpress-pages, /s | 3.204 | 3.196 | 3.177 |

The two builds of main differ by 4 % in nginx-start and 3 % in nginx-requests, so a loss of 2 or 3 % there would not be visible.

How many lookups of `find_helper` found a module that another process had used last at that place, with the same target (Node.js, x86 in
the cloud, counters, before `TARGETS`): `/bin/true` in a loop 83 %, a script like `configure` 65 %, `pgbench` 65 %, Python 7 %, dpkg 6 %.
With `TARGETS`, `pgbench` with 4 clients makes 2.2 to 3.0 million cells in 2 s, and 0.1 to 0.5 million with groups.

## Servers under load (2026-12-30)

Where the time goes on the thread of the pod, CPU profiles in Chrome 159 on an M4 before the 13 processes, medians of 3 in ms. "nginx-server" is
nginx with a client of 2 KB in C, one connection. `nginx-requests` of the suite has `curl` as its client, which takes 70 % of the time
(138,000 instructions per request, nginx 19,000), and `node-requests` is mostly the warm-up of V8 in the pod:

| load | busy | modules | CPU (the loop and its helpers) | kernel | JavaScript |
| --- | ---: | ---: | ---: | ---: | ---: |
| nginx-server | 1693 | 838 | 280 | 432 | 120 |
| nginx-requests | 818 | 473 | 233 | 76 | 31 |
| node-requests | 7320 | 5074 | 2016 | 115 | 99 |

The same images in Docker on the same Mac, on one CPU, requests per second:

| load | Docker | pod | |
| --- | ---: | ---: | ---: |
| nginx-server | 101085 | 58493 | 58 % |
| nginx-requests | 37945 | 7174 | 19 % |
| node-requests | 27833 | 2613 | 9 % |
| node-requests after 20,000 | 33164 | 3469 | 10 % |

Three prototypes, `mise run bench`, medians of two runs of 3 rounds in opposite order:

- **cache**: `find_helper` asks a table of the last 4096 targets first.
- **targets**: an exit has a cell for each of its targets (two more operations in the exit).
- **onward**: an instruction that the module leaves to the interpreter does not make all its callers return: a tail call runs it and what
  follows until the next entry.

| test | main | again | cache | targets | onward |
| --- | ---: | ---: | ---: | ---: | ---: |
| nginx-server | 56915 | 58152 | 56926 | 54639 | 61420 |
| nginx-requests | 7193 | 7093 | 7277 | 6646 | 7362 |
| node-requests | 2489 | 2584 | 2560 | 2453 | 2449 |
| postgres-read | 6591 | 6519 | 6234 | 6329 | 6333 |
| postgres-write | 1729 | 1717 | 1649 | 1663 | 1665 |
| SQLite | 1.432 | 1.436 | 1.431 | 1.242 | 1.381 |
| wordpress-pages | 3.080 | 3.065 | 3.018 | 2.827 | 2.983 |

In the build of "onward", the Rust compiler no longer inlined `find` in `find_helper`, which costs PostgreSQL 4 %. Again with that fixed, and with the
tables of 13 processes in all builds. nginx-server gains, but the starts and the CPU time (+1.5 and +2.5 % in the two runs) pay for it:

| test | main | again | onward |
| --- | ---: | ---: | ---: |
| nginx-server, /s | 56276 | 57278 | 61242 |
| nginx-requests, /s | 7218 | 7192 | 7388 |
| node-requests, /s | 2561 | 2538 | 2515 |
| postgres-read, tx/s | 7680 | 7534 | 7537 |
| postgres-write, tx/s | 2074 | 2018 | 2002 |
| SQLite, 1/s | 1.410 | 1.437 | 1.415 |
| wordpress-pages, /s | 3.083 | 3.063 | 3.026 |
| python-start, ms | 1162 | 1168 | 1194 |
| postgres-start, ms | 3628 | 3626 | 3696 |
| wordpress-start, ms | 2268 | 2281 | 2325 |
| java-start, ms | 982 | 987 | 999 |

### Pages without a place in the TLB for code (2026-12-30)

`node-requests` in blocks of 4,000 requests, Node.js 26 in the cloud (x86), one run: 612, 492, 506, 427, 535, 416, 404 and 398 thousand instructions
per request, of which 19.1, 5.0, 3.6, 0.8, 3.0, 0.9, 0.6 and 0.5 % ran in the interpreter. Native Node.js compiles its functions at about the same
requests. So the 1356 ms of the loop in the profile above are mostly the warm-up.

Why modules returned to the interpreter in requests 12,000 to 16,000, per 1000 instructions: an instruction that the module leaves to it 0.51, a page without
a place in the TLB for code 0.42, a page without a module 0.06, no entry 0.04. With the walk in `find`, the second one is 0.

`mise run bench` on an M4 (Chrome 159), medians: "walk" and "constants" (the loop of the interpreter loads constants itself, too). The first three
columns have 12 values, the last one comes from another run with 6, for Node.js 14, in which main had the numbers in brackets:

| test | main | again | walk | walk and constants |
| --- | ---: | ---: | ---: | ---: |
| node-requests, /s | 2548 | 2580 | 2588 | 2671 (2561) |
| node-requests-warm, /s | 3467 | 3485 | 3544 | 3628 (3456) |
| postgres-read, tx/s | 7534 | 7622 | 7914 | 7890 (7549) |
| postgres-write, tx/s | 2032 | 2056 | 2125 | 2116 (2042) |
| wordpress-pages, /s | 3.061 | 3.064 | 3.048 | 3.017 (3.059) |

Constants alone: Node.js 2587 and 3400, WordPress 3.026. All starts are the same. Redis starts in about 170 or 238 ms with every build; 42 starts
with the walk had the slow one 24 times, 84 of main 35 times. In 30 more rounds made only to check that, it was 15 of 30 against 25 of 60, which is chance.

## What warm programs pay for (2026-12-30)

`mise run bench` on an M4 (Chrome 159), two runs of 3 rounds in opposite order, medians of 4 (starts: 6). "targets": the table of the last targets of all
exits, and the address of the TLB as a parameter of the modules. "short": that and the shorter address checks, which is what was merged.

| test | main | again | targets | short |
| --- | ---: | ---: | ---: | ---: |
| python-fannkuch, 1/s | 5.42 | 5.39 | 5.77 | 5.78 |
| python-nbody, 1/s | 3.28 | 3.25 | 3.53 | 3.49 |
| python-strings, 1/s | 1.57 | 1.55 | 1.62 | 1.63 |
| SQLite, 1/s | 1.43 | 1.42 | 1.48 | 1.47 |
| python-compile, files/s | 63.1 | 63.2 | 63.4 | 65.2 |
| node-requests, /s | 2586 | 2595 | 2606 | 2677 |
| node-requests-warm, /s | 3540 | 3610 | 3617 | 3721 |
| wordpress-pages, /s | 3.05 | 3.05 | 3.09 | 3.17 |
| postgres-read, tx/s | 7768 | 7851 | 7864 | 7931 |
| postgres-write, tx/s | 2103 | 2098 | 2079 | 2086 |
| nginx-requests, /s | 7242 | 7325 | 7298 | 7319 |
| redis-get, /s | 147059 | 143369 | 145120 | 147059 |
| CoreMark, it/s | 14874 | 14837 | 14985 | 14881 |
| nginx-start, ms | 163 | 167 | 163 | 165 |
| python-start, ms | 1174 | 1174 | 1174 | 1156 |
| node-start, ms | 212 | 211 | 206 | 211 |
| java-start, ms | 1029 | 1018 | 1017 | 988 |
| postgres-start, ms | 3611 | 3607 | 3632 | 3578 |
| wordpress-start, ms | 2290 | 2293 | 2258 | 2267 |
| all starts, s of CPU | 19.2 | 19.4 | 19.4 | 19.3 |

Instructions and cycles of all processes of Chrome against main, in percent, means of 6:

| pod | targets | short |
| --- | ---: | ---: |
| Python loops | -5.1, -2.7 | -8.6, -2.6 |
| SQLite | -4.9, -1.9 | -7.6, -1.9 |
| WordPress | -4.3, -0.9 | -8.4, -2.8 |
| python-compile | -0.8, +0.2 | -3.6, -1.4 |
| Node.js | -1.3, -0.3 | -2.9, -0.7 |
| PostgreSQL | -2.8, -0.4 | -4.1, +0.2 |

What did not help, in Node.js 26 on the same M4, SQLite and Lua alone, ns per instruction of the program:

| | SQLite | Lua |
| --- | ---: | ---: |
| main | 0.411 | 0.371 |
| targets | 0.401 | 0.363 |
| short | 0.400 | 0.363 |
| short, calls between pages at their place | 0.395 | 0.361 |
| and jumps through a register at their place | 0.394 | 0.372 |

Bounds, measured with builds that are wrong on purpose: without any address check 12 to 15 % less time; every exit with twice its code +8 to +15 %; each store of a
register twice +9 to +11 %, each load of one twice nothing.

**The caches.** The cloud has no M4 with counters, so a plugin of QEMU ran arm64 Node.js with a model of its caches: 192 KB of
instruction cache with 6 ways, 128 KB for data, branch predictors. The thread of the pod, per 1000 instructions of the host:

| | misses of code | misses of data | wrong branches | wrong indirect branches |
| --- | ---: | ---: | ---: | ---: |
| start of Python | 7.4 | 2.0 | 2.5 | 0.9 |
| start of PostgreSQL | 8.1 | | | |
| SQLite alone | 0.75 | | | |
| Lua alone | 0.10 | | | |

In the start of Python, compiled pages are 59 % of the instructions and 76 % of the misses of code. 1.5 MB of their code ran 1000 times or more, 0.7 MB
10,000 times. About half of the instructions in it are address checks, 17 % loads and stores of registers, 6 % constants.

V8 starts the optimized function of nearly every page at the same offset of a memory page, so pages of 16 KB (macOS) could let them fight for the same
sets: the model said 6 instead of 0.75 misses for SQLite. The M4 does not show it. With space of a random size between the functions, SQLite, Lua and Python were as fast
as before, or 1 % slower.

## Less code in compiled pages (2026-12-30)

Large programs are limited by the instruction cache, so this round looked for code that a page does not need. Counted first, per 100 instructions of the
program in modules (Node.js, x86 in the cloud):

| | SQLite | Python | start of PostgreSQL | WordPress |
| --- | ---: | ---: | ---: | ---: |
| address checks | 25.9 | 26.2 | 25.0 | 33.7 |
| of these: the same register was checked in an earlier block, near enough for one group | 1.5 | 1.9 | 2.1 | 4.0 |
| stores of registers | 45 to 49 | | | |
| of these: the register was stored before in this visit of the page | 6.9 | 13.2 | 15.7 | 14.2 |
| of these: only jumps forward between the two | 4.2 | 7.1 | 6.7 | 8.8 |

So registers that stay in locals until the page is left, and groups over several blocks, are worth about 1 % each. Four prototypes; only ent was kept, later (next section):

- **ent**: a block that only jumps forward of its own page reach, or the block before it, has no place in the dispatch and no code that loads its registers.
- **word**: an entry of the TLB has page and host address in one word: 8 instead of 9 Arm instructions for a check, and one load less.
- **groups**: on top of ent, a group of accesses goes on in later blocks and through copies of its register, and a load can use the check of a store.
- **split**: a place where a group on the stack crossed a page 8192 times gets no group, and its page is compiled again at once. "split2": after 2048 times.

Arm instructions per instruction of the program (arm64 Node.js in QEMU):

| | main | ent | word |
| --- | ---: | ---: | ---: |
| Lua | 9.76 | 9.45 | 9.59 |
| SQLite | 10.34 | 10.25 | 10.16 |

groups takes away 2 to 3 % of the address checks of Python, PostgreSQL and WordPress, but only 0.5 to 0.6 % of all instructions of SQLite and Lua, for 250 lines. It was
not measured further.

`mise run bench` in Chrome 159 on an M4, medians of two runs in opposite order (4 values, 8 of main, which ran as two builds; 6 and 12 for starts), in percent
against main, plus is faster:

| test | ent | word | split | split2 |
| --- | ---: | ---: | ---: | ---: |
| SQLite | +0.3 | -3.4 | -11.1 | -12.2 |
| wordpress-pages | +0.5 | +1.1 | -3.5 | -4.4 |
| python-compile | +0.3 | 0.0 | -3.9 | -5.1 |
| python-fannkuch | +0.6 | -3.0 | +1.3 | +2.1 |
| node-requests | +0.9 | -1.3 | -2.7 | -2.0 |
| postgres-read | -0.1 | -1.7 | -1.9 | +0.2 |
| nginx-requests | +2.4 | +1.5 | +0.7 | +2.5 |
| CPU time of all real programs, the two runs | +2.3, +1.7 | -0.7, 0.0 | -1.5, -0.6 | -2.9, -3.0 |

**Stack frames across a page.** With another length of the environment the stack of a program lies elsewhere. SQLite left its modules 3.4 million times in one place
and 22,000 times in another, and was 27 % faster there (x86 in the cloud). The M4 shows much less: of 8 places one is 13 % slower for SQLite, of 4 one is 10 % slower
for WordPress, Redis does not change. split took 6 of 7 such exits away and made SQLite up to 14 % faster in the cloud. On the M4 it is slower at all places, also at the good ones.
Why was not looked into: this was the third form of the same idea, after "a group split where it keeps crossing a page" and "onward".

**CoreMark decided about ent.** A second run on the M4, on main with "Processes that share their jumps", with three tabs for each build in three orders (6 counted values
for a tab, 18 for a build; the rest 12 for programs and 18 for starts):

| | main | ent |
| --- | ---: | ---: |
| CoreMark, lowest and highest | 14577 to 14911 | 13538 to 13850 (-7.2 %) |
| its instructions, cycles | | +3.8 %, +6.1 % |
| CPU time of the starts | | -2.1 %, no overlap |
| CPU time of Node.js, SQLite, PostgreSQL | | -2.3, -1.3, -0.4 % |
| node-requests, SQLite, postgres-read, wordpress-pages | | +2.1, +1.4, +1.4, +0.7 %, inside the spread of the tabs |

The starts take as long as before. The cause is in the next section. CoreMark takes the dispatch as often, has as many blocks and address checks,
and arm64 Node.js in QEMU, which has another V8, runs 1 % fewer instructions with ent, not more. The review of ent found one trap: when modules do not call
each other (`a64_jit_config(3, 0)`), a call back inside the page goes through the dispatch, so its target needs an entry.

## What V8 makes of a module (2026-12-30)

**How to see the code of Chrome for Arm without a Mac.** Google has builds of d8, the shell of V8, for each V8 branch and for arm64 Linux:
`v8-linux-arm64-rel-15.9.128.zip` in `chromium-v8/official/canary` on storage.googleapis.com is the branch of Chrome 159. It runs under
`qemu-aarch64` 9.2 with `--no-sparkplug-plus --no-short-builtin-calls` (without them it crashes at the first call of Wasm), and a plugin of QEMU counts the
instructions. `--perf-prof` writes the machine code of all functions into a file (jitdump), which objdump reads. `--print-wasm-code` does nothing there, because these
builds have no disassembler. Node.js has another V8, and misled us in the round before.

**Why "ent" made CoreMark slower.** d8 showed it at once: 2.5 % more instructions than main with `--no-liftoff`, 3.0 % with the tiers of Chrome (the M4 had
3.8 %). Every jump back went through six more moves: V8 gave the start of the memory and `PBASE` swapped registers where the jumps back meet,
so each turn swapped the two and swapped them back. The last code of the loop, the one after a call of another module, decided that: it read `SITE` first,
which took the register of the memory. This is not special to ent: with main, 28 of 144 modules of SQLite and 17 of 136 of Python had it, with ent 44 of 151 and 47 of
137. The code after a call now reads the memory and `PBASE` first. That costs nothing, and no module has the swap any more.

Arm instructions per instruction of the program (d8 15.9.128 in QEMU, `--no-liftoff`, all code):

| | CoreMark | Lua | SQLite |
| --- | ---: | ---: | ---: |
| main | 7.59 | 15.31 | 14.89 |
| ent | 7.77 | 14.94 | 14.71 |
| main, memory first | 7.46 | 15.23 | 14.74 |
| ent, memory first | 7.38 | 14.78 | 14.53 |

The compiled code of the pages of SQLite went from about 1510 to 1430 KB, of Python from 2580 to 2350 KB.

`mise run bench` in Chrome 159 on an M4, two runs in opposite order, two tabs for each build in each (8 values, 12 for starts), in percent against main, plus is
faster, in brackets the two runs:

| test | memory first | ent, memory first |
| --- | ---: | ---: |
| CoreMark | +0.7 (+0.7, +0.7) | +1.6 (+1.5, +1.8) |
| SQLite | +1.5 (+1.5, +1.2) | +2.8 (+3.2, +2.5) |
| nginx-requests | -0.4 (+2.0, -1.5) | +2.8 (+3.8, +1.9) |
| node-requests | +0.3 (+1.5, -0.5) | +2.3 (+3.2, +1.2) |
| node-requests-warm | +2.0 (+3.8, -1.5) | +3.9 (+4.4, +1.5) |
| postgres-read | -0.4 (-1.2, +0.4) | +1.2 (+1.0, +1.2) |
| postgres-write | +1.4 (+1.6, +1.4) | +2.9 (+3.2, +2.9) |
| wordpress-pages | +0.8 (+0.6, +1.1) | +1.0 (+1.5, +1.0) |
| python-compile | 0.0 (+0.4, -0.4) | +0.9 (+0.7, +1.0) |
| luajit-loop | -4.7 (+5.9, -9.9) | -4.2 (-0.3, -4.2) |
| CPU time of the starts | -0.2 | -3.1 (-3.7, -2.8), no overlap |
| CPU time of Node.js, nginx, SQLite | -1.3, -1.6, -1.0 | -4.2, -3.8, -2.2 |

The single gains are small and partly inside the spread of the tabs, but the second column has the same sign in both runs. The starts take as long as before.

luajit-loop has two speeds with every build, about 3.6 and 4.0, and a tab stays in one of them. In 12 tabs for each build (the runs above and four more), main had the
slow one in 2 and ent in 5, which can be chance (p = 0.37). The medians of the 8 tabs of the four more runs: main 4.00, ent 3.92.

A jump through a register (BR) inside a page to a block that so far only jumps forward reached leaves the module until the page is compiled again: 3646
bails in a program made for it, about as many bails as before in 11 programs.

**Loops of several blocks as loops of Wasm.** A jump back goes through the dispatch and costs about 16 Arm instructions, of which a loop of Wasm would save about 11.
Jumps back per 100 instructions of the program in modules, all of them, and the ones of innermost loops without a call:

| | CoreMark | nginx | PostgreSQL | WordPress | SQLite | Python | Node.js |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| all | 5.73 | 2.48 | 2.35 | 1.73 | 1.62 | 1.36 | 0.79 |
| innermost, no call | 3.59 | 0.49 | 0.64 | 0.28 | 0.20 | 0.19 | 0.31 |

So CoreMark could gain about 5 %, and real programs under 0.5 %, for about 200 lines. Not built.

## Joined pages (2026-12-30)

Design: [AGENTS.md](AGENTS.md#joined-pages-2026-12-30). How often programs change the page, per 100 instructions: SQLite 6.2, WordPress 5.8, the Python compiler 4.7.

A jump alone, by a synthetic test in Chrome 159 on an M4 (ns, all blocks in one random cycle):

| pages x blocks | a module for each page | one module, indirect calls | one module, direct calls |
| --- | ---: | ---: | ---: |
| 8 x 4 | 4.70 | 4.70 | 2.25 |
| 40 x 4 | 16.20 | 4.80 | 2.50 |
| 200 x 4 | 22.25 | 5.25 | 3.40 |
| 40 x 16 | 15.45 | 5.65 | 2.90 |
| 200 x 16 | 38.40 | 20.80 | 24.90 |
| 600 x 16 | 45.05 | 30.30 | 44.45 |

`mise run bench` in Chrome 159 on an M4, two runs in opposite order, two tabs for each build in each (8 values), in percent against main, plus is faster. The
first join after 2 G instructions and 10 M for each page, or after 0.5 G and 2 M:

| test | 2 G | 0.5 G |
| --- | ---: | ---: |
| python-fannkuch, -nbody, -strings | +3.0, +26.7, +10.2 | +12.2, +24.6, +10.1 |
| SQLite | +0.7 | +4.8 |
| python-compile | +0.1 | -11.2 |
| postgres-read, -write | -0.3, -0.6 | -3.0, +1.4 |
| starts of Python, PostgreSQL, WordPress | -0.4, +0.9, +0.7 | -8.0, -3.6, -4.1 |
| CPU time of the starts | -0.4 | +34.2 |

So a join waits. The same with programs that ran for 5 to 40 s before they were measured (2 G and 10 M for each page, 4 tabs for each build):

| test | speed | CPU time of the pod |
| --- | ---: | ---: |
| SQLite | +31.6, no overlap | -9.7 |
| postgres-read, -write | +6.3, no overlap; +1.9 | +10.0 |
| nginx-requests | +5.4, no overlap | +3.9 |
| python-compile | +0.4 | +19.8 |
| wordpress-pages | +0.8 | +13.9 |
| node-requests, -warm | -2.6, -3.2, the tabs overlap | +8.1 |

The CPU time is V8, which compiles the joined pages again (7 ms for each, and python-compile had three joins with 500 pages in all). So the wait grows with the
number of pages now, and only pages that ran lately count: 1 G instructions, and 2000 times the cube of the number of pages. Joins with that rule (Node.js in the
cloud): Python loops after 1 to 2 G instructions (27 to 44 pages), PostgreSQL 5 G (124 pages), nginx 17 G (194 pages), WordPress not within 219 G.

`mise run bench` with that rule in Chrome 159 on an M4, two runs in opposite order (8 values for each build, 12 for starts), against main, plus is faster:

| test | speed | CPU time of the pod |
| --- | ---: | ---: |
| python-fannkuch, -nbody, -strings | -0.5, +23.2, +10.9 | +4.2 (0.15 s, with LuaJIT) |
| SQLite, one run of 0.65 s | +3.2 | +13.0 (0.15 s) |
| nginx-requests, python-compile | -0.6, -0.8 | +0.1, 0.0 |
| node-requests, -warm | -1.8, -0.5, inside the spread | +2.0, inside the spread |
| postgres-read, -write | -0.8, +0.4 | +0.8 |
| wordpress-pages | -0.8 | +0.4 |
| starts: nginx, Python, Node.js, Java, PostgreSQL, WordPress | -0.9, -0.5, +1.5, +0.2, -0.3, -1.3 | +0.4 |

After a while (one value for each of two tabs):

| test | speed | CPU time of the pod | memory |
| --- | ---: | ---: | ---: |
| SQLite | +33.6 | -9.1 | +1.6 |
| nginx-requests | +5.3 | +0.8 | +0.1 |
| postgres-read, -write | +0.3, -1.4 | -0.1 | +1.6 |

So a program that ends soon after its join pays 0.15 s of CPU time for nothing. With the square of the number of all pages, or its cube, only SQLite gained (+32 to +34 %): the
pages of the start counted too, and the others never joined.

### Pages are joined by what ran in them (2026-12-31)

The rule above missed pages whose functions only return, and saw 125 of the 530 pages of PostgreSQL. Joining all pages that run (Chrome 159 on an M4, servers that ran for some
time before, 2 values for each build, in percent against main):

| test | speed, direct calls | speed, indirect calls | CPU time, direct calls |
| --- | ---: | ---: | ---: |
| nginx-requests | +6.4 | -0.7 | +3.2 |
| postgres-read, -write | +4.6, +3.5 | +0.7, +0.9 | +4.4 |
| wordpress-pages | +4.2 | +0.8 | +5.8 |
| python-compile | +2.1 | +0.3 | +12.5 |
| node-requests, -warm | -1.9, +0.1 | -1.3, -4.1 | +13.0 |
| SQLite | +0.3 | -1.1 | -2.8 |

So direct calls gain also with 500 pages, unlike in the synthetic test, but the compiles cost. Pages that have 80, 90, 95, 98 and 99 % of the instructions (samples, Node.js in the cloud):

| program | 80 | 90 | 95 | 98 | 99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| nginx | 11 | 19 | 31 | 46 | 57 |
| SQLite | 18 | 27 | 33 | 40 | 46 |
| Python compiler | 43 | 63 | 84 | 110 | 127 |
| WordPress | 60 | 111 | 182 | 294 | 390 |
| PostgreSQL | 121 | 210 | 313 | 465 | 591 |
| Node.js | 151 | 312 | 507 | 774 | 975 |

Now a page is joined by the instructions that ran in it. The same tests, two runs in opposite order, two tabs for each build in each, against main (the rule with the cube):

| test | speed | CPU time | memory |
| --- | ---: | ---: | ---: |
| SQLite | +3.1, no overlap | -1.8 | +0.2 |
| nginx-requests | +2.3, no overlap | +0.1 | +1.9 |
| postgres-read, -write | +3.4, +1.4 | +1.7 | +1.0 |
| wordpress-pages | +3.2 | +0.3 | +2.1 |
| node-requests, -warm | -0.7, +1.9 | -0.4 | +0.5 |
| python-compile | +1.2 | +8.2 | +4.1 |

The usual suite (8 values): SQLite +6.4 % with 8.8 % less CPU time (no overlap), starts -2.3 to +1.6 % with the same CPU time, python-nbody -3.9 and -fannkuch +5.7 % (both have two
speeds with each build), python-compile -0.3.

On x86 (Ryzen 9 5900X, Windows, the same tests) large programs do not gain: WordPress -3 % with 5 % more CPU time (no overlap), nginx -2 and 4 % more (no overlap), python-compile -1
and 3 % more (no overlap), Node.js +1 to +3, PostgreSQL reads -5 (main varied by 15), SQLite +4, starts and short programs -1 to +2. So no more than 48 pages are joined there: that leaves SQLite (44 pages)
and the Python loops (44), and WordPress, PostgreSQL, Node.js and the Python compiler as they were without joins. luajit-loop has a rare slow state with every build, also without joins (Node.js in the cloud, 30 runs
each: main 1.45 to 2.72, new 1.98 to 2.57).

Dropped: the same price for each page however many there are (python-compile +12.7 % CPU time, WordPress +4.8, from repeated joins; WordPress 1.7 points faster), and
20 M instructions for a page instead of 10 M (nbody -8.8 %, strings -5.3).

## Cheaper joins, and calls inside a page (2026-12-31, not kept)

Counted on a cloud machine (x86, Node.js, with the limits of an Arm host). Nothing here ran on the M4, because the counts left no gain to measure.

**Each join compiles all its pages again**, 6 to 9.5 ms of TurboFan per page. SQLite joins 26, 21, 43, 50 and 55 pages in a long run, and
Python that compiles 86 and 143. About half of the pages of the later joins are the same as before. The calls to other pages in the module are 2 % of the
compile time, and the phases of TurboFan are flat (registers 39 %, optimizations 36 %), so a page does not get cheaper. The prototype puts only a part of the pages
into a further module beside the first one. "direct" are the calls and jumps between pages that stay in their module, per 100 instructions of the program:

| a join compiles | SQLite, pages | direct | Python, pages | direct |
| --- | ---: | ---: | ---: | ---: |
| all pages (as it is) | 161 | 4.0 | 218 | 1.3 to 1.5 |
| new pages, and modules that are not larger | 110 | 1.7 | 174 | 0.85 |
| new pages, and those with 90 % of the calls to them | 153 | 3.5 | 187 | 1.0 to 1.4 |
| new pages, and those with 70 % of the calls to them | 153 | 2.9 | 229 | 1.0 |

What saves compiles loses the direct calls that a join is for.

**A BL to a function of its own page as a jump inside the module**: its return goes through the dispatch of the page. Per 100 instructions in modules, warm programs:

| | SQLite | Python | nginx | PostgreSQL | Node.js | WordPress |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| calls of a module | 2.13 | 1.64 | 2.67 | 1.77 | 1.46 | 1.55 |
| of these BL inside the page | 0.04 | 0.30 | 0.44 | 0.09 | 0.11 | 0.04 |
| BL to another page | 0.25 | 0.98 | 0.95 | 1.03 | 1.01 | 0.82 |
| BLR, and stubs of the PLT | 1.84 | 0.36 | 1.28 | 0.66 | 0.35 | 0.69 |

A call with its return is about 115 Arm instructions, about 40 of them before the call. In QEMU, the change saved 12.53 -> 12.50 Arm instructions per instruction of the program for SQLite and
14.79 -> 14.78 for Lua, which have 0.11 and 0.16 such calls. By the counts, nginx could gain 2 % at most and the others less. No program calls deeper than the 32 modules.

## Six ideas for joins and address checks (2026-12-31, not kept)

Ideas from outside, counted on a cloud machine (x86, Node.js, with the limits of an Arm host). Nothing here ran on the M4, because the counts left no gain that a
measurement there would show. Counts are per 100 instructions in modules, one run for each program.

**Samples that `sample` loses.** Its page has no valid `tag` in the TLB for code when `find` had just walked the page tables, or when the entry belongs to another page
or none. Lost, in percent of the instructions, while the programs are warm:

| | SQLite | nginx | Python compiler | PostgreSQL | WordPress | Node.js |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| after a walk | 0.0 | 0.1 | 0.1 | 1.4 | 2.0 | 2 to 3 |
| entry of another page, or none | 0.0 | 0.0 | 0.5 | 2.5 | 3.0 | 10 |

With all samples counted, more pages have 10 M instructions, but those pages run little: PostgreSQL 200 instead of 188 with 1.4 % of the instructions, WordPress 217 instead of 196
with 1.5 %, Node.js 254 instead of 189 with 6.7 %. A join of more pages also waits longer (the price grows with the square of their number), and Node.js gained nothing from joins on the M4.

**One check for vector accesses, too** (LDR, STR, LDP and STP of Q, D and S registers in the groups of `plan`): address checks 21.98 -> 21.45 in nginx, 26.17 -> 25.98 in Python,
24.35 -> 24.19 in PostgreSQL, 33.70 -> 33.56 in WordPress, 26.27 -> 26.17 in Node.js, no fewer in SQLite. Without any check these programs would be 12 to 15 % faster, so that is 0.3 % for nginx and
0.1 % for the others. With groups of 128 instead of 48 bytes on top, 1.9 to 3.3 % of the checks go, at most 0.5 %.

**The direct calls of a join**, with a limit of 64 targets for a page and not 16. "Used" are the targets that a call or a jump of the page went to later. (PostgreSQL joined
sooner than usual here, with 2 M instructions for each page.)

| | SQLite | nginx | Python compiler | PostgreSQL | WordPress |
| --- | ---: | ---: | ---: | ---: | ---: |
| pages | 55 | 60 | 141 | 529 | 331 |
| direct calls and jumps | 4.12 | 2.13 | 1.33 | 2.07 | 2.92 |
| of these in pages with one target | 0.012 | 0.000 | 0.003 | 0.002 | 0.000 |
| of these to targets that the limit of 16 leaves out | 0.00 | 0.00 | 0.04 | 0.11 | 0.42 |
| places with a direct call, for calls and for jumps, limit of 16 | 778 | 686 | 3224 | 9862 | 6598 |
| used | 409 | 358 | 1858 | 3008 | 2000 |

- A comparison instead of the `br_table` for pages with one target: there are hardly any, because all exits of a page share one call and one jump.
- Own targets for calls and for jumps: 40 to 70 % of these places go away, but they never run. TurboFan needs 6 % less time for WordPress
  (6.06 -> 5.67 ms for a page) and 0 to 1 % less for SQLite, nginx and Python. The code gets 1 to 6 % smaller.
- 64 instead of 16 targets: 0.4 more direct calls in WordPress and 0.1 in PostgreSQL. All 2.5 direct calls of WordPress were worth 3.4 % on the M4, so this is about 0.6 % for one program.

**Pods that share a joined module.** Two pods in one process, with the library of modules: SQLite joined 26 to 54 pages, nginx 43 and 45. No list of pages was the same twice, nginx had 41 pages in common.
The samples and the slots differ. V8 itself shares the code of modules with the same bytes, if there were any.

**A price by the bytes of the pages** instead of their number. That is the better estimate: TurboFan needs 0.29 to 0.32 ms for each KB of Wasm in all four programs, but
2.97 ms for a page of nginx (10.3 KB), 3.94 of SQLite (13.4), 6.06 of WordPress (18.9) and 6.91 of Python (22.6). It only moves a join: nginx would join about a third sooner, Python as much later, with the same joins in a long run. By calculation
that is some 15 ms, once for each join.

A trap: `--no-liftoff` makes V8 put joined pages into each other, with three times the code and up to four times the time. With the usual tiers it does not: the code of SQLite's joins has the same size with
`--no-wasm-inlining`. So compile joined modules alone only with that flag.

## The first numbers (2026-12-24)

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
