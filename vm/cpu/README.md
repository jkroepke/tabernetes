# a64-cpu: AArch64 user mode for the Wasm kernel

The CPU of unmodified `linux/arm64` programs in a tab: an emulator of AArch64 at EL0,
written in Rust (`no_std`), compiled to WebAssembly. The Wasm kernel (`arch/wasm`) calls
it to run user code and gets back system calls, faults and the end of a time slice. The
contract is `include/a64_cpu.h`. It is our own emulator: no code of QEMU or of another
emulator is in it.

## How it works

- **An interpreter first.** `src/hot.rs` decodes an instruction once, into an operation of 8 bytes
  with its operands ready to use, and runs up to four of them in one step. What is rare runs in
  `src/interp.rs`, which has a function for every instruction and is the reference.
- **A JIT for hot code.** Once the interpreter ran some 100,000 instructions of a page of code,
  `src/jit.rs` compiles the blocks of that page that ran into one Wasm module. The browser compiles the module, and from then on
  the code of the page runs as Wasm. Small functions are compiled into the place of their call,
  and a module calls the module of the next page itself.
- **Another thread can compile** (`src/ahead.rs`, `../host/ahead.mjs`), while the program goes on in the
  interpreter. One worker does that for all pods of a tab.
- **Memory through a TLB.** The kernel owns the page tables, the CPU walks them and keeps what it
  found in a TLB. A load or a store in compiled code is one compare and the access.
- **The kernel decides.** `a64_run()` runs user code until a system call, a fault or the end of a
  time slice and returns that to the kernel. The registers stay in the memory of the kernel.
- **One memory, no threads in it.** The module imports the memory of the kernel and never grows it. The thread that
  compiles has an instance and a memory of its own, and gets what it needs as a message. A
  machine with several CPUs has an instance for each, all in one shared memory (`build-smp.sh`).

## What it emulates

ARMv8.0-A in user mode (EL0) with floating point and AdvSIMD, and these extensions: CRC32, AES,
PMULL, SHA1, SHA2, SHA512, LSE atomics, RDM, DotProd, FP16, LRCPC, JSCVT and FCMA. A program sees
exactly that in its hwcaps and in the ID registers, except for FP16: Wasm has no halves, so a program
that asks gets to use singles, which are much faster.

Not there: SVE, SME, MTE, MOPS, SHA3, SM3 and SM4. Pointer
authentication and BTI are NOPs. The inexact and underflow flags of the FPSR are not always set,
and floating point exceptions do not trap. The full list is in [AGENTS.md](AGENTS.md#what-is-there).

## Build and test

```sh
./build.sh                    # ../dist/a64-cpu.wasm (cargo, target wasm32-unknown-unknown)
test/build.sh                 # test/bin: prog, difftest (aarch64-linux-gnu-gcc), busybox (Alpine)
node --test test/run.test.mjs test/difftest.test.mjs
node test/difftest.mjs --n 2000 --seed 11            # against qemu-aarch64 (apt: qemu-user)
node test/difftest.mjs --n 1000 --seed 77 --jit force
node test/bench.mjs --n 5 [--only sha256,gzip] [--jit 0]
node test/bench-browser.mjs --n 5                    # headless Chromium, a dedicated worker
cargo build --release --features prof,dbg            # the build that counts (AGENTS.md)
node --import ./test/prof.mjs ../test/app.mjs <image> ...   # its report at the exit
```

`test/a64user.mjs` is a tiny kernel in JavaScript (page tables, demand paging, the system
calls of a static busybox); the tests run `test/prog.c` and the static busybox of Alpine
with it.

The tests compare the CPU with QEMU and with real hardware: `test/difftest.mjs` runs random
instructions of 89 classes with random and special operands, in the interpreter and forced through
the JIT, and `test/run.test.mjs` runs a test program and the busybox of Alpine.

## More to read

- [AGENTS.md](AGENTS.md): the design in detail, every step of the JIT with its numbers, what was
  tried and dropped, and how to measure. Read it before you change or measure something here.
- [The readme of the kernel](../README.md): what runs around this CPU.
- `include/a64_cpu.h`: the contract with the kernel.
