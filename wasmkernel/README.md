# wasmkernel: Linux compiled to WebAssembly as the kernel of a pod

An experiment (2026-12-24). Today a pod of a tab is a whole PC in v86: an emulated i386
CPU runs an i386 Linux kernel, and that kernel runs the programs of the image. Here the
kernel is a WebAssembly module itself (`arch/wasm`, Linux 7.4), and v86 is only the CPU of
user mode: it runs the i386 programs of the image and returns to the kernel for system
calls and page faults. Kernel code runs as wasm that V8 compiled, not as emulated x86.

It is our own port, not a copy of another one. The other ports of Linux to wasm run
programs that were compiled to wasm; this one keeps the i386 user ABI, so the `linux/386`
images of today run unchanged.

## Design

- **wasm32, one CPU, stock tools.** clang and wasm-ld of LLVM 20 from the distribution; no
  patched LLVM. wasm-ld has no linker scripts: the start and stop symbols of the sections
  that the kernel walks (initcalls, `__setup`, parameters, scheduling classes) come from
  two objects that are linked first and last (`arch/wasm/kernel/sections.h`), and
  `arch/wasm/boot/link.sh` links `vmlinux.a` whole and in its order.
- **The i386 user ABI.** `unsigned long` is 32 bits as on i386. The system call table is the
  one of i386, with a wrapper per system call that takes the arguments from `pt_regs`
  (an indirect call in wasm traps when the type of the function differs). clang aligns
  `long long` to 8 bytes on wasm32 and i386 to 4: `__u64`, `__s64`, `loff_t` and
  `time64_t` are typedefs with `aligned(4)` (`__kernel_ll_attr`), so `stat64`,
  `epoll_event` and the others have the i386 layout without a compat layer. Signal frames,
  `sigreturn`, `set_thread_area` and the ELF loader are those of i386.
- **A real MMU for user space, none for the kernel.** A process has page tables in the
  format of i386 without PAE, and v86 walks them (its TLB, its accessed and dirty bits).
  The kernel is not mapped in them: physical addresses are addresses of the linear memory
  (`PAGE_OFFSET` 0), `vmalloc` is `kmalloc` (`CONFIG_VMALLOC_FLAT`), and
  `copy_from_user` and friends walk the page tables in software and call
  `handle_mm_fault` where the entry does not allow the access (`arch/wasm/mm/uaccess.c`).
- **One memory, two modules.** `v86-user.wasm` (v86 linked with `--import-memory`) has
  its statics in the first 17.2 MiB; the kernel image is linked at 18 MiB; the RAM is the
  linear memory from 0, and the kernel reserves what is below the end of its image. The
  kernel calls v86 through imports (`user_run`, `user_set_cr3`, `user_invlpg`, ...) and
  reads and writes the registers at their fixed addresses.
- **A stack of the engine per task.** `__switch_to` calls one import that suspends
  (JavaScript Promise Integration); the host resumes the stack of the next task or starts
  a new one in the export `wasm_task_entry`. Only `switch_to`, `idle` and `yield` suspend.
- **User mode is a loop** (`wasm_user_loop` in `arch/wasm/kernel/traps.c`): load the
  registers, `user_run(budget)`, handle the system call or the exception, signals,
  rescheduling. A slice is 100000 instructions; then the clock and the interrupts are
  polled. Every 5 ms the host gets a turn of its event loop (a MessageChannel, not
  `setTimeout`).
- **Interrupts are polled.** The host sets bits of `wasm_irq_pending`; the kernel looks at
  them at the end of a slice, in the idle task and in `cpu_relax()`. The clock is
  `performance.now()`, the timer a deadline that is compared with it.
- **The console** is `/dev/hvc0` (`arch/wasm/kernel/console.c`).

## Build and run

    V86_DIR=<jkroepke/v86, branch feat/project-thread-ak6d2e> wasmkernel/build.sh
    node wasmkernel/test/mkinitramfs.mjs <busybox, static, linux/386> /tmp/initramfs.cpio
    node wasmkernel/host/run.mjs --v86 wasmkernel/dist/v86-user.wasm \
        --vmlinux wasmkernel/dist/vmlinux.wasm --initrd /tmp/initramfs.cpio
    BUSYBOX=<busybox> node --test wasmkernel/test/boot.test.mjs

Node.js 24 or newer (JSPI). `patches/` is the series against Linux v7.4
(`bff023e2cc93`); `build.sh` fetches the tree and applies it.

## Numbers (2026-12-24)

`test/bench.mjs`: the same initramfs on both sides (busybox-static 1.37.0-r24 of Alpine
3.22 x86, and `tests/user/prog.c` of v86 built with `gcc -m32`), 256 MiB. The pod VM is
`vm/vmlinux` of tabernetes v1.28.2 in full-system v86 (same v86 tree, release build,
direct kernel boot with `kernelboot.js`, console on ttyS0). Node.js 24.24 on a 4-core
sandbox, medians of 5 alternating rounds, each in a new process. Times are wall time
between marker lines that `/init` prints.

| | pod VM (v86, i386 kernel) | wasm kernel | |
|---|---|---|---|
| start of the VM to the first line of `/init` | 526 ms | 169 ms | 3.1x |
| `getpid` x 1000000, per call | 1230 ns | 117 ns | 10.5x |
| fork + exec + wait of `/bin/true` x 300, per round | 4174 us | 1238 us | 3.4x |
| `prog work 100000000` (JIT code, memory accesses) | 1458 ms | 1400 ms | 1.0x |
| shell loop to 20000 | 1635 ms | 1638 ms | 1.0x |
| `sha256sum` of 4 MB through a pipe | 586 ms | 475 ms | 1.2x |
| `gzip` of 2 MB through pipes | 1106 ms | 1056 ms | 1.0x |
| CPU time of the process, all of it | 11162 ms | 7817 ms | 1.4x |

- The start of the pod VM is a cold boot of its kernel. A pod of a tab restores a saved
  state instead (~60-80 ms), so the 169 ms (of which ~70 ms are the compile of the two
  modules and the start of v86) are not yet a gain for a pod; a snapshot of the booted
  wasm kernel would be the same idea (the memory and the stack of one task).
- User code is as fast as before: it is the same JIT. What changes is everything that
  enters the kernel.
- A round of fork + exec + wait is ~34000 user instructions, most of them in the
  interpreter of v86 (cold code of a new process): that is what is left of the 1.2 ms.
- JSPI in Node.js 24 (micro benchmark): suspend and resume of a stack 0.18 us, a new stack
  that suspends once and ends 2.2 us, one that is unwound by an exception 7.9 us, one
  that stays parked for the garbage collector 11.8 us. The stack of a task that exits is
  unwound (`host.switch_last`).

## Pitfalls that cost time

- `va_arg(ap, u64)` reads with the alignment of the typedef (4), but the caller stores a
  `long long` aligned to 8: use `long long` in `va_arg` (`net/9p/protocol.c` does that and
  needs a patch when 9p is enabled).
- Kernel code that loops until a timer ran never sees it run: nothing interrupts wasm.
  Every 256th time that interrupts are enabled, the clock is looked at
  (`asm/irqflags.h`). The first read of `/dev/urandom` still collected timer jitter for
  many seconds, so the host seeds the RNG at boot (`add_bootloader_randomness`).
- A MessageChannel keeps Node.js alive and an unref'ed one does not wake it: `ref()` it
  only while a turn is awaited.
- `--whole-archive` for `vmlinux.a`: the order of the objects is the order of the
  initcalls of a level.
- The assembler of clang for wasm crashes on `.weak` + `.set` aliases (`cond_syscall`)
  and has no `.pushsection`: `COND_SYSCALL` is a weak C function, `EXPORT_SYMBOL` is empty.

## State

Boots in Node.js to a busybox shell from an initramfs: fork, exec, wait, pipes, signals,
`/proc`, `/sys`, devtmpfs, tmpfs, timers, the JIT of v86 for user code.

Not there yet: a file system of the host (9p or a simpler transport for the image
layers), a network device, threads were not tested, ptrace single step, core dumps, the
vdso (`AT_SYSINFO`), the browser (the host has no Node.js API, but it was only run in
Node.js).
