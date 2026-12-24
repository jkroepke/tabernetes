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

## State

Boots in Node.js to a busybox shell from an initramfs: fork, exec, wait, pipes, signals,
`/proc`, `/sys`, devtmpfs, tmpfs, timers, the JIT of v86 for user code.

Not there yet: a file system of the host (9p or a simpler transport for the image
layers), a network device, threads were not tested, ptrace single step, core dumps, the
vdso (`AT_SYSINFO`), the browser (the host has no Node.js API, but it was only run in
Node.js).
