# a64-cpu: AArch64 user mode for the wasm kernel

The CPU of unmodified `linux/arm64` programs in a tab: an emulator of AArch64 at EL0,
written in Rust (`no_std`), compiled to WebAssembly. The wasm kernel (`arch/wasm`) calls
it to run user code and gets back system calls, faults and the end of a time slice. The
contract is `include/a64_cpu.h`. It is our own emulator: no code of QEMU or of another
emulator is in it.

## Build and test

    ./build.sh                    # ../dist/a64-cpu.wasm (cargo, target wasm32-unknown-unknown)
    test/build.sh                 # test/bin: prog (aarch64-linux-gnu-gcc), busybox (Alpine)
    node --test test/run.test.mjs

`test/a64user.mjs` is a tiny kernel in JavaScript (page tables, demand paging, the system
calls of a static busybox); the tests run `test/prog.c` and busybox with it.

## Design

- **One memory.** The module imports `env.memory`. Its statics and stack are in
  [64 KiB, 1 MiB), its tables at fixed addresses up to 16 MiB (`src/layout.rs`).
- **Registers stay with the kernel**: every access goes through the pointer that
  `a64_run()` gets.
- **TLB** (`src/mmu.rs`): direct mapped, 4096 entries, one tag per kind of access. The
  check of an access is one compare, `tag == (va + size - 1) >> 12`, which also fails for
  an access that crosses a page, a tagged address and the first write to a clean page.
  16 TLBs: an address space keeps its TLB over a switch.
- **Interpreter** (`src/interp.rs`): `decode()` gives the kind of an instruction (an
  `Op`), the loop runs it; fields are read from the instruction word.
- **Floating point** (`src/fp.rs`): a soft float for half, single and double precision
  with the semantics of Arm, and fast paths on the arithmetic of wasm for round to
  nearest with a finite result.

See `PROGRESS` notes in the commit history for the state; numbers follow here.
