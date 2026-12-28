# AGENTS.md of vm

Notes for agents and humans who change the kernel of the pods, its hosts, init or the runtime
API: the design in detail, what was measured and how, what was tried and dropped, and the pitfalls.
The [readme](README.md) says what this is and how to build and run it; the rules of the
repository are in the [AGENTS.md](../AGENTS.md) at its root. Read the part that you are about to
change or measure before you start, and add what you learn to it in the same pull request.

Before, a pod was a whole PC in [v86](https://github.com/jkroepke/v86): an emulated i386 CPU
ran an i386 kernel, and that kernel ran the programs of a `linux/386` image. "v86" and "pod
VM" in the tables below are that runtime, in tabernetes v1.28. "Wasm kernel, i386" is the
first version of this one (wasm32, the i386 ABI, v86 as the CPU of user mode), which is only
in the history of both repositories.

## Design

- **A 64-bit kernel in a 32-bit memory.** The kernel is compiled for wasm64 with stock
  clang and wasm-ld of LLVM 20, so `long` and pointers have 64 bits as on arm64 and the
  structures of the arm64 ABI need no compat layer. Then `wasm-opt --memory64-lowering
  --table64-lowering` of Binaryen 134 makes it a module with a 32-bit memory and table
  (`arch/wasm/boot/link.sh`): a 64-bit memory costs a bounds check per access in the
  engines and shuts out older browsers. Pointers stay i64 in the code, with an
  `i32.wrap_i64` (free on a 64-bit host) at each access: `strlen` is an i64 add, a wrap
  and an `i32.load8_u` per byte. Imports take pointers as `u32` (`wasm_ptr_t`); the three
  exports take i64 (a BigInt in JavaScript, three calls per boot plus one per new task).
  `wasm-opt -O2` and `-O3` on top make the module 16-18 % smaller, take 75-110 s and are
  not faster (boot, getpid, fork, faults, pipes, mmap: within the noise or slower, 7
  alternating rounds in Node.js; the first pods in Chromium: see "Tried and dropped"
  below): not used.
- **Stock tools.** wasm-ld has no linker scripts: the start and stop symbols of
  the sections that the kernel walks (initcalls, `__setup`, parameters, scheduling
  classes) come from two objects that are linked first and last
  (`arch/wasm/kernel/sections.h`), and `link.sh` links `vmlinux.a` whole and in its order.
- **The user ABI of arm64.** The generic system call table (`scripts/syscall.tbl`) with
  the ABIs of arm64, the uapi headers of arm64 (`pt_regs`, `sigcontext` with
  `fpsimd_context` and `esr_context`, `ucontext`, hwcaps), `EM_AARCH64` with `AT_HWCAP`
  and `AT_HWCAP2` from the CPU, signal frames as on arm64 with a `[sigpage]` mapping for
  the return (`mov x8, #139; svc 0`; glibc and musl have no restorer), TLS in `TPIDR_EL0`,
  the regsets of ptrace (`NT_PRSTATUS`, `NT_PRFPREG`, `NT_ARM_TLS`, `NT_ARM_SYSTEM_CALL`),
  single step, seccomp filters, `uname -m` and `/proc/cpuinfo` as on arm64, except for the
  name of the CPU (below). A wrapper per system call takes the arguments from `pt_regs` (an
  indirect call in Wasm traps when the type of the function differs).
- **`lscpu` shows whose CPU it is** (Joe, 2026-12-27): vendor `jkroepke`, model name
  `tabernetes`, and as the model the release of tabernetes, which the page gives to the kernel
  (`wasm.release=2.3.0`, `release` of `Machine`). `/proc/cpuinfo` has `vendor_id` and `revision`
  instead of `CPU implementer` and `CPU revision` of arm64: with both, the `lscpu` of
  util-linux 2.41 shows two kinds of CPUs. gcc (`-march=native`) ignores the features of a CPU
  without an implementer, so there is a line `implementer`, which `lscpu` does not know. Go
  programs read the revision as a number (gopsutil), so a build that is no release gives none.
  `MIDR_EL1` is still that of a Cortex-A76, because programs choose their code by it.
- **The names of the computer** are in `/sys/class/dmi/id` (`sys_vendor`, `product_name`,
  `product_version`, `board_vendor`, `board_name`; Joe, 2026-12-28): Geekbench showed "N/A" as its
  model and mainboard. The page puts its browser into the product (`wasm.product="tabernetes in
  Chrome 159 on macOS"`, `product` of `Machine`), so a pod can see which browser runs it. The vendor
  stays `jkroepke`: programs find out by these files in which cloud they run. The files of upstream
  need the tables of a firmware. `/sys/firmware/devicetree`, the other place on arm64, is hidden
  from containers by containerd and Docker.
- **A vdso with the clock** (`arch/wasm/kernel/vdso/`): the image is a program for arm64,
  built with the same clang (`--target=aarch64`) and the ELF linker of LLVM (`ld.lld`, in
  the package of `wasm-ld`), and mapped into every process after a page of data
  (`[vvar]`, `[vdso]`, `AT_SYSINFO_EHDR`). `__kernel_clock_gettime`, `__kernel_gettimeofday`
  and `__kernel_clock_getres` (the names and the version `LINUX_2.6.39` that glibc, musl
  and Go look up) read `CNTVCT_EL0` of the CPU, which is the clock source of the kernel
  (both are `now()` of the host in nanoseconds), and what the timekeeper wrote into the
  page (`update_vsyscall()`: base, multiplier and shift as the kernel computes them, so the
  vdso and the system call agree to the nanosecond). Other clocks go on to the system call.
  Signal handlers still return through `[sigpage]`.
- **The contract with the CPU** is `cpu/include/a64_cpu.h` (the kernel has a copy in
  `arch/wasm/include/asm`: change both, and release the kernel first). The registers of a task are its `pt_regs` in the layout of
  `struct a64_regs` and are passed by pointer: nothing is copied per system call.
- **A real MMU for user space, none for the kernel.** A process has page tables in our
  own format (4 levels, 4 KiB pages, 48 bits: `TASK_SIZE` is 2^48 as tcmalloc expects),
  and the CPU walks them (its TLB, its accessed and dirty bits). Address spaces have
  ASIDs (`arch/wasm/mm/tlb.c`): a task switch flushes nothing, and an address space that
  dies is not flushed page by page. Code is invalidated like on arm64: `set_ptes` tells
  the CPU about an executable page once (`PG_arch_1`). The kernel is not mapped in the
  page tables: physical addresses are addresses of the linear memory (`PAGE_OFFSET` 0),
  `vmalloc` is `kmalloc` (`CONFIG_VMALLOC_FLAT`), and `copy_from_user` and friends walk
  the page tables in software and call `handle_mm_fault` where the entry does not allow
  the access (`arch/wasm/mm/uaccess.c`).
- **One memory, two modules.** `a64-cpu.wasm` has its statics below 16 MiB
  (`A64_CPU_END`); the kernel image is linked there (at 64 MiB for
  [several CPUs](#several-cpus-2026-12-26), each of which has such a part); the RAM is the linear memory from 0,
  and the kernel reserves what is below the end of its image. Behind the RAM are 32 MiB that
  the kernel does not know: there the CPU keeps the instructions that it decoded
  (`a64_tables()`, called by `host/kernel.mjs`). Only what is written takes memory.
- **A stack of the engine per task.** `__switch_to` calls one import that suspends
  (JavaScript Promise Integration); the host resumes the stack of the next task or starts
  a new one in the export `wasm_task_entry`. Only `switch_to`, `idle` and `yield` suspend.
- **User mode is a loop** (`wasm_user_loop` in `arch/wasm/kernel/traps.c`):
  `a64_run(regs, budget)`, handle the event (system call, fault, undefined instruction,
  `brk`, step), signals, rescheduling. A slice is 100000 instructions; then the clock
  and the interrupts are polled. Every 5 ms the host gets a turn of its event loop (a
  MessageChannel, not `setTimeout`).
- **Interrupts are polled.** The host sets bits of `wasm_irq_pending`; the kernel looks at
  them at the end of a slice, in the idle task and in `cpu_relax()`. The clock is
  `performance.now()`, the timer a deadline that is compared with it. The polled tick
  passes registers (`set_irq_regs`): without them `tick_nohz_handler()` skips
  `update_process_times()`, and a task that never sleeps saw no timer wheel, no scheduler
  tick and no CPU accounting. That was the "entropy problem" of the first version (the
  RNG waited for a timer that never ran). The host still seeds the RNG at boot, because
  the kernel collects one bit per tick on its own (2.6 s to 256 bits).
- **The console** is `/dev/hvc0` (`arch/wasm/kernel/console.c`).
- **The configuration** is `allnoconfig` plus `arch/wasm/configs/pod.config`: what images
  need (threads, futexes, epoll, eventfd, signalfd, timerfd, inotify, memfd, Unix, IPv4
  and IPv6, namespaces, tmpfs, proc, sysfs, devtmpfs, devpts, seccomp), no
  SMP, no block layer, no cgroups; tabfs, the network device and the control line are below.
  The kernel of a node adds `node.config` and `smp.config`.

## Numbers (2026-12-24)

`test/bench.mjs`: the same initramfs on all sides (busybox-static 1.37.0 of Alpine 3.22
for aarch64 and for x86, and `test/user/kbench.c`, static with musl, built by `zig cc`),
256 MiB. The pod VM is the kernel of tabernetes v1.28.2 in full-system v86 (release
build, direct kernel boot, console on ttyS0). Node.js 24.24 on a 4-core sandbox
that other jobs share, medians of 5 alternating rounds, each in a new process. Times are
wall time between marker lines that `/init` prints.

| | Wasm kernel, arm64 | Wasm kernel, i386 | pod VM (v86, i386 kernel) |
| --- | --- | --- | --- |
| start to the first line of `/init` | 141 ms | 182 ms | 544 ms |
| `getpid` x 1000000, per call | 134 ns | 148 ns | 1235 ns |
| fork + exec + wait of `/bin/true` x 300, per round | 317 us | 556 us | 3452 us |
| page faults on new anonymous memory x 102400, per fault | 1104 ns | 1617 ns | 7985 ns |
| pipe ping-pong of two processes x 20000, per round trip | 7.5 us | 11.3 us | 57.8 us |
| mmap + munmap x 100000, per pair | 2703 ns | 2662 ns | 24372 ns |
| user code with memory accesses (`kbench work 30000000`) | 2512 ms | 657 ms | 676 ms |
| shell loop to 20000 | 3363 ms | 1875 ms | 1875 ms |
| `sha256sum` of 4 MB through a pipe | 642 ms | 481 ms | 592 ms |
| `gzip` of 2 MB through pipes | 2852 ms | 1054 ms | 1491 ms |
| CPU time of the process, all of it | 12662 ms | 7146 ms | 16397 ms |

- What enters the kernel is 5-10 times faster than in the pod VM, and faster than the
  i386 variant where the address space matters (fork, exec, faults, switches: ASIDs
  instead of a TLB flush, no copy of the registers).
- User code is the interpreter of `a64-cpu.wasm` here (~40-90 million instructions per
  second), against the JIT of v86; with the JIT see below.
- **Where the boot goes** (`start` is the call of `boot()` with compiled modules; no
  initramfs, to the panic for the missing root): the first boot of a process takes
  69 ms, the second and third with the same `WebAssembly.Module` 19-24 ms. So the kernel
  boots in ~20 ms, and ~50 ms are V8 compiling the functions of the boot on their first
  call (lazy compilation; `--no-wasm-lazy-compilation` gives the same total). Reading the
  files is 3-7 ms, `WebAssembly.compile` of both 20 ms. So a tab compiles the kernel
  once and posts the Module to the worker of every pod.
  The initcalls are 21 ms with `initcall_debug` (158 calls, most of the time is the
  printing): `wasm_hvc_init` 8.1 ms (it prints the log again on the new console; ~0 with
  `quiet`), `inet_init` 2.8, `inet6_init` 2.2, `slab_late_init` 1.5, `chr_dev_init` 1.5,
  `param_sysfs_builtin_init` 0.7, `pty_init` 0.4 ms. Nothing to cut that is worth a
  change of the kernel.
- A profile of the fork, pipe, mmap and fault loops (`node --cpu-prof`) is flat in the
  kernel: `handle_mm_fault` with the clearing of the page (`memory.fill`) 19 %, the CPU
  16 %, the page allocator 3 %, the maple tree 5 %; `a64_set_space` 1.3 %, the software
  walk of `copy_to_user` 0.4 %.
- JSPI in Node.js 24 (micro benchmark): suspend and resume of a stack 0.18 us, a new stack
  that suspends once and ends 2.2 us, one that is unwound by an exception 7.9 us. The
  stack of a task that exits is unwound (`host.switch_last`).

## A snapshot of the booted kernel

A boot is ~20 ms of kernel code plus the compiles of the engine at the first call of every
function, and the init of a pod comes on top. A snapshot
starts a pod where its init waits. The memory is easy; the stacks are not: a task that
does not run is suspended in `host.switch_to` on a stack of the engine, which cannot be
saved. `arch/wasm/kernel/snapshot.c` and `host/kernel.mjs` (`onSnapshot`, `snapshot`) do
it like this, and `test/snapshot.test.mjs` starts three kernels from one snapshot:

- **When.** A system call of our own (number 244, the first of the range for the
  architecture), handled in `do_syscall` before the table, from PID 1. At that point the
  task holds no lock and its only frames are `wasm_user_loop` and `wasm_task_entry`. Like
  `fork`, the call returns in another world: it returns 1 in every kernel that starts
  from the snapshot. The kernel that took it ends (it gave up its threads, next point).
- **The other tasks** have no stack in the snapshot. Each must be a kernel thread that
  sleeps in the main loop of its thread function, where calling the function again is
  what a wake-up does: `kthreadd`, an idle `worker_thread` (it starts at `woke_up`),
  rescuers, `smpboot_thread_fn` (ksoftirqd), `kthread_worker_fn`, `kswapd`, `oom_reaper`,
  `khvcd`, and the idle task. Before the memory is saved they are made to look like new
  tasks: the next switch to one starts a new stack in `wasm_task_entry`, which calls
  `schedule_tail()` and then the function. kdevtmpfs makes its mount before its loop and
  skips that the second time (`arch_kthread_restarted()`, the one change outside of
  `arch/wasm` besides the RNG). A second user task or a worker in the middle of a work
  item makes the system call fail with `EBUSY`.
- **What pointed into the old stacks** (the entry of `wait_event` in a wait queue, the
  timer of `schedule_timeout`) must stay valid memory: such a thread gets a new kernel
  stack and the old one is never freed (16 KiB per thread, 20 threads after a boot). A
  wake-up through such an entry wakes the right task once more than needed, which every
  sleeper of the kernel allows for.
- **What is saved.** The pages above `A64_CPU_END` that are not zero (8.4 MiB of 256 with
  a busybox initramfs) and the clock. The CPU is not in it: it starts fresh (`a64_init`,
  an empty TLB, no compiled code); the contract did not change.
- **Start.** The host instantiates both modules, copies the pages over the data segments
  of the kernel and calls the export `wasm_resume` on a new stack. The kernel sets up the
  CPU, forgets which address space the CPU had, reseeds the RNG with bytes of the host
  (`add_vmfork_randomness`: every start gets its own random numbers; the test checks it)
  and sets the wall clock. The monotonic clock goes on where the snapshot stopped (the
  host adds an offset to `performance.now()`).
- **Numbers** (Node.js 24, the test, compiled modules): a boot to the first line of init
  116-126 ms the first time in a process and 26-37 ms the second time; a start from the
  snapshot to the first line of a shell that init runs then 14-32 ms. In a new process
  each: ~138 ms against ~110 ms (medians of 5, noisy). So the snapshot saves the boot
  (~20 ms), but not the first-call compiles of a new process; those go away with a
  `WebAssembly.Module` that the tab shares with the workers of its pods. The gain grows
  with what init does before the snapshot (stage 0 of `init/init.c`).
  tabernetes does not use it.
- **Not done:** a file format (the test keeps the snapshot as an object), devices (the
  state of a driver in the host, such as the pages that tabfs stored, is not in the memory: take the
  snapshot before the devices are used, or teach them to reconnect), user threads other
  than PID 1, and a build step that ships it. A snapshot fits one build of the kernel
  (table indices of functions are in the memory) and one memory size.
- Rejected: Asyncify of Binaryen would put the stacks into the memory, but the kernel
  that resumes must be the transformed one (larger and slower everywhere).

## Where the kernel stands, and what was tried (2026-12-24, evening)

Profiles of the main thread (`PROF=` of `test/app.mjs` and `test/pod-bench.mjs`; the name
section of `vmlinux.wasm` gives the functions), split by module: the kernel, the CPU with
its compiled modules, JavaScript (the host; the root file system was still the 9p server of
v86 then, with the tree of the image in JavaScript).

| workload | busy time | kernel | CPU and its modules | JavaScript | the largest parts of the kernel |
| --- | --- | --- | --- | --- | --- |
| nginx, a later pod (M1, with the boot) | 203 ms | 20 ms (10 %) | 103 ms | 80 ms (33 of it the profiler) | page faults 6.4 ms, boot 3.6 ms (1.9 of it `a64_init`, 1.2 the memory map), execve 2.7 ms |
| python: `import http.server, ssl, sqlite3, json` | 7.5 s | 0.14 s (1.8 %) | 7.0 s | 0.36 s | page faults 36 ms, the tick 24 ms, stat and open |
| `npm --version` | 4.3 s | 0.15 s (3.4 %) | 3.8 s | 0.36 s | page faults 65 ms |
| mongo to "Waiting for connections" | 3.1 s | 0.61 s (19 %) | 1.4 s | 1.1 s | `pwrite` through netfs 268 ms (the journal), page faults 151 ms |
| postgres, first start with initdb | 26.6 s | 1.5 s (5.6 %) | 23.2 s | 1.9 s | page faults 354 ms, open 204 ms, write 151 ms, close 94 ms, the tick 105 ms |

(All but the first line on the cloud sandbox, under the profiler.) The kernel is flat and
small: what a pod start costs today is user code in the CPU, then the file system and
JavaScript around it. An idle kernel wakes up twice per second (22 calls of `idle` and 17
context switches in 10 s with a shell that sleeps). Idle time is not lost either: mongo
and postgres slept 9 and 150 ms in timers of the host during their starts, as asked.

Steps:

- **The vdso** (above). One million calls, Node.js 24 on the M1, a static glibc program,
  system call -> vdso: `clock_gettime(CLOCK_MONOTONIC)` 222 -> 198 ns, `gettimeofday`
  233 -> 190 ns, `CLOCK_MONOTONIC_COARSE` 96 -> 64 ns; `getppid` is 104 ns. Reading the
  clock is the cost on both ways: `MRS CNTVCT_EL0` and `ktime_get()` are a call of
  `performance.now()` in the host, ~120 ns in Node.js. A cheaper precise clock would have to
  come from the CPU or the host. Pod starts did not change (M1, 3 alternating runs, first /
  later pod: nginx 180 / 124 -> 181 / 123 ms, busybox tools 201 / 130 -> 199 / 134 ms).
  `test/user/ktest.c` checks every clock against its system call (the vdso before and after
  it), `clock_getres`, `gettimeofday`, three threads and a child.
- **ethtool for `eth0`** (`wasm_net`: driver name, link, six counters): mongod warned at
  every start that it cannot get the driver information of the interface.

`vmlinux.wasm` is 4.70 MB (1.69 MB gzip; 5.24 and 1.90 MB with 9p, netfs, erofs, overlayfs
and the block layer). Most of the code is networking (`net/ipv4`, `net/core` and `net/ipv6`
1.3 MB), `fs`, `mm`, `lib` and `kernel` are 0.2-0.4 MB each, `arch/wasm` 17 KiB, the names
of the functions 0.4 MB. `WebAssembly.compile` of it takes ~20 ms (Node.js 24: the functions
are compiled at their first call), so its size is a matter of the download only.
`strip.mjs` drops the names from the copy in `dist/vm` (1.69 -> 1.56 MB gzip, the kernel of a
node 2.86 -> 2.65); `vm/dist` keeps them, because a profile needs them.

Tried and dropped:

- **Not clearing pages that were never used.** New linear memory is zero, so the page
  allocator kept a bit per page frame (set when a page is freed, and for what memblock took
  back) and skipped the clearing of `__GFP_ZERO` for pages that came straight from the
  boot; anonymous faults and shmem went through it. It works (the tests pass, a program
  that reads all of 128 MiB of new memory sees zeroes), and the profile shows the clearing
  gone (`handle_mm_fault` self 97 -> 26 ms for 98000 new pages, the later rounds clear in the allocator), but the time does not change:
  32768 new pages, read and then written, took 64.9-80.7 ms without and 64.7-66.5 ms with
  it, and 55 ms in both when the pages are used a second time. What a fresh page costs is
  its first touch in the host (the page fault of the host and its own clearing), and that
  moves from `memory.fill` in the kernel to the first write of the program. `memory.fill`
  of 4 KiB over 128 MiB of memory that is in use, page after page, is 450-800 ns per page
  on the cloud sandbox: bound by the memory, 512 `i64.store` take the same. The
  patch is in the notes of the project (`results/fresh-pages-zero.patch`).
- **Files of `/sys/kernel/mm/transparent_hugepage`** for mongod: it logs that it cannot
  read them, as on every kernel without THP. Files that claim THP would be a lie, and
  mongod 8 warns about "never" as well.
- **Other builds of the same kernel** (2026-12-25, headless Chromium on the cloud
  sandbox). First the ceiling: the kernel is 12 % of the CPU time of an nginx start, 18 %
  of a shell script that starts many programs and 31 % of reading all files of an image,
  and it is flat. The builds: `wasm-opt -O3` after the link; clang `-O3` (`-O2` today); a
  profile of clang (`-fprofile-generate`, recorded from nginx, the shell script, the glibc
  text tools and the file reader, the counters read from the linear memory); the same
  profile with `-mllvm -hot-cold-split`. Time in the kernel (CPU profiles, medians of 5
  alternating rounds with 2 pods each, a new browser per round):

  | workload | `-O2` | clang `-O3` | profile | profile and split |
  | --- | --- | --- | --- | --- |
  | nginx | 198 ms | 180 ms | 198 ms | 189 ms |
  | shell script | 232 ms | 244 ms | 230 ms | 223 ms |
  | file reader | 834 ms | 889 ms | 834 ms | 778 ms |
  | glibc text tools | 376 ms | 383 ms | 351 ms | 331 ms |

  The best of them saves 4-12 % of the kernel, but a pod does not get it (without the
  profiler, medians of 8-10 rounds, `-O2` -> profile and split): first pod nginx 533 -> 539
  ms, script 453 -> 472 ms, file reader 821 -> 858 ms; CPU of all processes 8.65 -> 8.87,
  5.05 -> 5.24 and 9.14 -> 9.21 s. The module grows from 4.74 to 5.26 MB. `wasm-opt -O3`:
  nginx 442 -> 449 ms, script 391 -> 482 ms and 4.17 -> 4.89 s of CPU. A profile would also
  have to be recorded again for every kernel.
- **`wasm-opt` only in releases** (2026-12-28, Binaryen 134, v2.3.0): kernels with `-O2`, CPU
  with `-O3`, without names: gzip 1.69 -> 1.37 MB, the kernel of a node 2.86 -> 2.41, the CPU 132
  -> 123 KB, 75 s more in CI. All tests pass, but on the M4 (Chrome 159, the real page, 12
  alternating rounds) the first nginx pod takes 928 -> 948 ms of CPU, more in 11 of 12 rounds, at
  the same wall time (325 -> 324 ms). 0.2 MB beyond `strip.mjs` are not worth that. The first
  module of the control plane through `-O2` takes 5.6 minutes, and its download stays 14.36 MB.
- Faster copies of a few bytes (`get_user`, `put_user`) and names compared a word at a time
  (`DCACHE_WORD_ACCESS`) were not built: all of these functions together are < 0.3 % of an
  nginx start and ~1 % of the shell script and of the file reader (same profiles).
- Not built, because the profiles above leave nothing for them to win: mapping several
  anonymous pages per fault (all page faults are 1-3 % of a start, half of them file
  pages), cheaper context switches (mysqld `--initialize` does 166000 in 28 s at ~2 us
  each, 1 %: a pipe round trip with two switches is 5 us; the others do 200-7000), a smaller tick (26 us per tick at 100 Hz: 0.3 %), and
  options of the build (`allnoconfig` plus `pod.config` is 196 options).

## Pitfalls that cost time

- `PTRACE_GETREGSET` is only there with `HAVE_ARCH_TRACEHOOK`; the page for the return of
  signal handlers only with the macro `ARCH_HAS_SETUP_ADDITIONAL_PAGES` in `asm/elf.h`;
  `copy_from_kernel_nofault` goes through the user access functions without
  `HAVE_GET_KERNEL_NOFAULT` (the names in `/proc/self/maps` were `xxxx`).
- The uapi `bitsperlong.h` of arm64 says 32 unless the compiler is one for aarch64.
- wasm-opt comes from the npm package of Binaryen: distributions have older releases,
  and 134 is the first whose lowering of the 64-bit memory is right for this kernel.
- `tar` in a sandbox may store symbolic links as files: `test/tarroot.mjs` reads the tar
  of a root file system itself.
- Kernel code that loops until a timer ran never sees it run: nothing interrupts Wasm.
  Every 256th time that interrupts are enabled, the clock is looked at
  (`asm/irqflags.h`), and the handler of the tick must get registers (see the design).
- A MessageChannel keeps Node.js alive and an unref'ed one does not wake it: `ref()` it
  only while a turn is awaited.
- `--whole-archive` for `vmlinux.a`: the order of the objects is the order of the
  initcalls of a level.
- The assembler of clang for Wasm crashes on `.weak` + `.set` aliases (`cond_syscall`)
  and has no `.pushsection`: `COND_SYSCALL` is a weak C function, `EXPORT_SYMBOL` is empty.
- arm64 needs `CLONE_BACKWARDS`: without it `clone()` takes the TLS and the child tid the
  other way round. glibc uses `clone3` and Go sets no TLS, so only node crashed.
- A test file of `mise run test-vm` that fails as a whole (`test/volume.test.mjs`, "test
  failed", no failed test and no message) is probably a crash of Node.js 26.15.1 on the arm64
  runners of GitHub (2026-12-28): SIGILL in 2 of 430 runs of the five files with `CPUS=4`, none in
  1674 runs of the volume test alone. In both core dumps the instruction in memory was a valid one of
  V8's compiled code, at the start of a cache line: the core ran older bytes from its instruction
  cache. Not our code; run the job again. Never seen in a browser, but there it would end the page.

## State

Runs in Node.js: static and dynamic programs of musl and glibc (Alpine and Debian roots
from an initramfs), threads, Go, signals, ptrace, `/proc`, `/sys`, devtmpfs, tmpfs,
loopback networking.

Not there yet: cgroups, core dumps, SVE and the other optional register sets of
ptrace, hardware breakpoints. The devices and pod starts in Node.js
and Chromium are below.

## Devices of a pod (2026-12-24)

Drivers of the kernel (`jkroepke/linux`, `tabernetes/7.3-wasm`), each with its own host
imports (`WASM_HOSTDEV`, `asm/hostdev.h`) and one bit of `wasm_irq_pending`. Addresses
cross as 64-bit fields of a segment list (`{__le64 addr; __le32 len; __le32 pad}`).

| driver | host module | what |
| --- | --- | --- |
| `fs/tabfs` | `host/tabfs.mjs` | all file systems of a pod: the metadata is in the kernel, file data goes straight into the pages of the page cache (its own section below) |
| `drivers/net/wasm_net.c` (`eth0`) | `host/net.mjs` | transmit is one call with the fragments of the skb, checksum offload and TSO; receive through IRQ 3 and NAPI, a segment of TCP of up to 64 KiB in one packet, whatever the MTU is |
| `drivers/tty/hvc/hvc_wasm_pod.c` (`/dev/hvc1`) | `host/podline.mjs` | the control line of `init/init.c` |

The other end of the network card is `host/tcpip.mjs`: ARP, DNS, ICMP and TCP for one pod in
JavaScript, made from the network adapter of v86. `host/http.mjs` makes a `fetch()` of what
the pod sends to port 80 of a host outside. The page decides about the rest with hooks:
`claimTCP` (a connection of the pod to a pod IP or a Service), `claimFlow` (the first packet of
a UDP flow, or a ping), `resolveDNS`, and `connect()` for a connection into the pod. The link
loses nothing: a frame that the kernel has no memory for stays in the queue of `net.mjs`, and a
writer with a lot of data waits for `room()`. But the kernel may drop a packet that it took: for a
rule of its firewall, for a program that is late with `accept()`, or in conntrack ("A start that
took 100 s" below). So `tcpip.mjs` sends again what the pod does not acknowledge, after 0.5 s and
then twice as long each time, and gives the pod up after two minutes.

What goes to another pod ends nowhere in JavaScript: the page answers a claim with
`forward(ip, port, link)`, and from the first packet on the kernels of the two pods talk to
each other. `host/flows.mjs` does what the netfilter of a node does in between: it remembers
the flow, writes the address of the endpoint into the packets and the address of the Service
into the answers (also into the packet that an ICMP error quotes), takes another source port
when two flows would look the same to the server, and forgets a flow with the timeouts of
nf_conntrack. A link is a function that takes frames, a `MessagePort` between two workers in
the page. TCP brings its own flow control: what is on the way is the receive window. UDP has
none, so a pod that does not read loses datagrams after 1000 frames (`netdev_max_backlog`).
The kernel cuts a datagram that is larger than the MTU into fragments; `tcpip.mjs` puts them
together, and the other kernel takes the whole one.

The MTU stays 1500, as `ip addr` shows it with a real network plugin, although both
directions carry up to 64 KiB per packet. Host to pod in headless Chromium (256 MiB, a program
that reads 64 KiB at a time, 5 alternating rounds): 328 MB/s with packets of the MTU, 619 MB/s
with 44 segments in one (`segment` in `tcpip.mjs`), 650 MB/s with an MTU of 65000. Pod to host:
831, 765 and 767 MB/s, one packet of 64 KiB in all three.

### Network: large transfers (2026-12-25)

What a large transfer between two pods cost was not the kernels but what is around a packet
(CPU profiles of both workers, headless Chromium, 1 GiB from the page cache of nginx to `curl`):

- **A message per packet.** Each one costs both threads ~40 us, more than a kernel needs for a
  packet of 64 KiB, and sender and receiver took turns: a packet, its acknowledgement, the
  next packet. A device now gets `defer(fn)` from `boot()`: fn runs when the kernel gives its
  thread away (`idle`, `yield`), or 0.2 ms later while it stays busy (the kernel reads the
  clock all the time, and that looks at it). The page uses it to send the packets of one run
  as one message (`link` in `web/src/vmworker.js` of tabernetes), but only in a large
  transfer: a request or an answer that waits for the end of the run made small requests
  10 % slower, because the two kernels then work one after the other.
- **New memory per packet.** A frame was a new `Uint8Array`: the engine clears it, and the
  first write to each of its pages is a page fault. Per GiB in 64 KiB frames, a micro
  benchmark in Chromium: 688 ms for new buffers, 120 ms into one that is used again; from
  worker to worker 1900 MB/s with new buffers and 3650 MB/s with buffers that come back. So a
  frame above 16 KiB lives in a buffer of a fixed size (`Network.frame`), `net_rx` hands it
  back after the copy into the kernel (`recycle`), and a link returns the buffers that it got
  more of than it sent. The "(program)" time of the sender in the profile: 868 -> 304 ms per
  GiB.
- **The buffers of a TCP socket.** Linux sizes `tcp_rmem` and `tcp_wmem` by the memory of the
  machine, 1.9 MB at most for 256 MiB, and the receive window was full all the time. A pod
  has the limits of a node with a few GiB (6 MB and 4 MB, `sysctl.` arguments in the command
  line of `api/machine.mjs`): they are limits, a socket takes the memory only while data
  waits. In one session ~780 -> ~900 MB/s; the limit of the receiver is what counts.

Headless Chromium on 4 cores, nginx:alpine and `curl`, 512 MiB from the page cache in pieces of
64 MiB on one connection, 4 alternating rounds in new browsers (`e2e/netbench.cjs`),
medians, before -> after: through a Service 529 -> 1034 MB/s, to the pod IP 676 -> 1226 MB/s,
both at ~1.9 cores as before; a `fetch()` of the pod from outside 336 -> 393 MB/s. A small
request on an open connection is 1.1 -> 1.0 ms. A transfer between the pods of two tabs gains
little (308 -> 377 MB/s, as much as the rounds differ): they are two renderer processes, and
the browser copies the bytes between them. Now the receiver is the limit: its worker is busy
all the time.

Tried and dropped: every packet waits for the end of the run (small requests +10 %); only a
lone first packet of a run goes at once (the same); one timer for the idle task that stays
instead of one per wait (no difference); reno instead of cubic (none). A `SharedArrayBuffer`
between the workers needs a cross-origin isolated page, which GitHub Pages cannot be. BIG TCP
(packets above 64 KiB) is out with the decision for 64 KiB.

### Network: bugs of the driver and its host (2026-12-28)

From a bug hunt in `wasm_net.c`, `net.mjs`, `tcpip.mjs` and `router.mjs`. Rules that came out of it:

- **Checksums between two kernels are not there.** `net.mjs` does not compute what the sender leaves out.
  The driver took such packets as checked, which is wrong as soon as this kernel passes them on: a node sent
  them to another node (VXLAN) or to a TUN device with a wrong checksum, and 3 of 3 SYNs were dropped there.
  Now `wasm_net.c` makes them `CHECKSUM_PARTIAL`, like those of a socket of the machine. `Router.toWire`
  still writes full checksums, that costs little for packets of 1450 bytes.
- **The size of the segments in a large packet travels in the urgent pointer**, which means nothing without
  the flag `URG`: `net_tx` writes it, `net_rx` of the other kernel reads and clears it, and so does `toWire`.
  Before, the receiver took its own MTU. A node could not cut such packets for its pods (MTU 1450): 4 MB to a
  pod were not done after 20 s, with 237 times "fragmentation needed"; 32 MB in both directions take 6 s now.
  The checksum field was the first idea, but a packet below the MTU can have a real one there.
- **Only TCP has DF.** An answer of the page to a UDP packet or a ping above 1422 bytes never reached a pod
  behind a node.
- **A connection that nobody reads any more ends with `end()`, not `close()`.** `close()` is only our FIN: the
  program in the pod went on to send (35 MB in the 2 s after the end of a `kubectl port-forward`), or it hung
  on a closed window. After `end()` its next data gets a RST, as from Linux.
- **ARP**: the gateway answers for all addresses but the one of the pod, also not for a probe of it (`arping -D`
  always found a duplicate), and it learns a new MAC address of `eth0`.
- **`idle` with several CPUs serves the other CPUs a last time before CPU 0 sleeps**, and what that puts off
  (`defer`) has to run, too. Otherwise 4 of 50 packets to another pod waited for the next timer, up to 0.9 s.

Tests: `net.test.mjs`, `router.test.mjs`, and `podnet.test.mjs` with `test/user/nettest.c`. No bug found with
400 random connections between `tcpip.mjs` and the kernel (0 to 5 % of the packets lost, one CPU and four): no wrong
byte, no hang. `head -c` and `wc -c` of busybox read byte by byte and look like a slow network (1 s for 16
MiB): use `dd bs=64k`.

    test/pull.sh nginx $IMAGES/nginx                # layers from Docker Hub, no Docker
    IMAGES=... INIT=dist/init node test/pod-bench.mjs nginx 4
    IMAGES=... INIT=... node test/app.mjs $IMAGES/nginx --http 80/      # any image
    IMAGES=... INIT=... node test/net-check.mjs     # the network and its hooks
    node test/browser/server.mjs &                  # then, with NODE_PATH for playwright:
    node test/browser/run.cjs nginx 5 4 "read=opfs&prewarm=1"

### With the JIT, against v86 (M1)

`test/pod-bench.mjs` and `tools/pod-bench` of jkroepke/v86 (saved state, 100 warmed kernel
JIT modules, `PREWARM=init`, `readInto`) with the same workloads, Node.js 24 in a Linux VM on
an M1 MacBook Air, which repeats within ~3 % (the cloud sandbox: 40 %). `go` of init to HTTP
or to the exit, a new process per run, alternating, medians; ms, in brackets the CPU time of
the process with the threads of V8.

| workload (runs) | v86 first pod | Wasm kernel first pod | v86 later pods | Wasm kernel later pods |
| --- | --- | --- | --- | --- |
| nginx (7) | 270 (840) | 183 (529) | 237 (500) | 125 (230) |
| nginx:alpine (7) | 244 (770) | 187 (613) | 215 (490) | 110 (181) |
| warm: busybox httpd, wget, gzip, find (5) | 462 (1000) | 203 (540) | 439 (800) | 139 (228) |
| glibc text tools (5) | 2174 (3430) | 1056 (1542) | 2114 (3010) | 963 (1109) |
| CPU: shell loop, gzip, sha256 (5) | 4184 (4960) | 1950 (2269) | | |

Both sides in the same session of 2026-12-24, after the work on the JIT in `cpu/AGENTS.md`
("Steps of the JIT"). Before that work the first pods of the Wasm kernel took 228, 287, 261,
1640 and 2940 ms.

- **When the JIT compiles** (`price` in `cpu/src/jit.rs` today, a number of jumps into a page then):
  the first choice, 300, compiled 358 pages for the 30M instructions of an nginx start. Each
  module costs the main thread ~1.3 ms (check, Liftoff at the first call) and TurboFan
  ~10-40 ms on other threads. First / later pods of nginx with 300, 3000, 10000, 30000,
  100000 and without the JIT: 880 / 232, 514 / 121, 371 / 118, 233 / 132, 208 / 152 and
  195 / 166 ms. glibc 1751 (3000), 1676, 1616 (30000), 1790 ms (100000); CPU the same with
  all of them. 30000 was the default until 2026-12-26, about the 200k instructions per page of
  v86. Then the interpreter counted the instructions of the page (`cpu/AGENTS.md`, twelfth session), and since
  2026-12-27 the number grows with the module: "The price of a module" there.

### A pod start: nginx from `go` of init to the first HTTP answer

v86 is `tools/pod-bench` of jkroepke/v86 with a saved state, 100 kernel
JIT modules (warmed), `PREWARM=init` and `readInto`, linux/386. The Wasm kernel has the
arm64 interpreter (before the JIT ran in it), linux/arm64. "done" is `go` -> HTTP; "total" adds the VM
(v86: constructor and restore; Wasm kernel: the tree of the image in JavaScript, ~40-100 ms
that tabernetes pays outside of the benchmark of v86, and the boot of the kernel, ~30 ms).
Medians of alternating runs on a machine that other work shares; ms.

| Node.js 24, 4 x 4 rounds | first pod done / total | later pods done / total | main thread CPU, later |
| --- | --- | --- | --- |
| nginx (Debian), v86 386 | 896 / 975 | 770 / 850 | 753 |
| nginx (Debian), Wasm kernel arm64, after `warm` | 517 / 602 | 435 / 555 | 550 |
| nginx (Debian), Wasm kernel arm64, cold process | 525 / 766 | 465 / 584 | 567 |
| nginx:alpine, v86 386 | 859 / 957 | 660 / 739 | 618 |
| nginx:alpine, Wasm kernel arm64, after `warm` | 569 / 624 | 433 / 478 | 432 |
| nginx:alpine, Wasm kernel arm64, cold process | 480 / 688 | 355 / 418 | 413 |

| headless Chromium, a new browser per run, 5 x 4 rounds, layers in memory | first pod done | later pods done |
| --- | --- | --- |
| nginx (Debian), v86 386 (`tools/pod-bench/chromium`) | 842 (in the earlier series 723) | ~510 (~620) |
| Wasm kernel arm64, after `warm` | 483 (total 548) | ~390 (total ~450) |
| Wasm kernel arm64, cold | 623 (total 808) | ~420 (total ~490) |
| Wasm kernel i386 with the CPU of v86, after `warm` | 616 | ~390 |
| Wasm kernel i386, cold | 1063 | ~340 |

In Chromium the two modules compile in 80-190 ms (`compileStreaming`, kernel 5.2 MB and
CPU 0.12 MB; once per tab, the Modules are posted to the workers). The renderer had
240 MiB (echo) to 310 MiB (nginx) resident after 2-3 pods of 256 MiB with the last one
running. An echo pod takes 45-60 ms from the boot of the kernel to its exit. Where the
time of an nginx start goes (CPU profile of the worker over CDP, `test/browser/prof.cjs`):
the interpreter of the CPU ~75 % of the busy time, the kernel ~12 % (page faults first),
the tree of the image in JavaScript ~6 %, the 9p server ~3 %. The pod needs JSPI and
nothing else: no cross-origin isolation, no SharedArrayBuffer.

Differences from Node.js: OPFS of an incognito context (what Playwright opens by default)
is in memory and a read with a sync access handle takes ~1 ms (200 reads of an nginx
start: 220-350 ms instead of 10 ms): measure with a profile on disk (`PROFILE=1`), then
OPFS reads cost what memory costs. Without `readInto` (Blobs) every read completes
through the interrupt: nginx 374 -> 643 ms, the pod is idle ~320 times for a turn of the
event loop. Firefox (162) has no shared sync access handles, so the first pod with a layer
takes the one handle of its file and later pods read Blobs (`openData` in
`api/layers.mjs`). The real page in Firefox, nginx, 5 alternating rounds: first pod of a
fresh visitor 1215 -> 1113 ms (CPU 2730 -> 2510 ms), of a return visit 518 -> 499 ms (910
-> 850 ms). `FileReaderSync` is no way out: 1.7 ms per read there.

### Traces of a first pod (2026-12-25)

Charts over time instead of totals: `test/browser/trace.cjs <workload> <dir>` records one first pod
(after `warm`) in headless Chromium with a profile on disk: the CPU time of every thread of the
browser (`/proc`), a CPU profile of the worker of the pod (a sample every 0.2 ms) and the trace events
of V8 for every function that it compiles. `test/heat-pod.mjs` runs the same pod in Node.js with the
counting build of the CPU (`--features prof,dbg`) and writes which pages of guest code ran when, in
the interpreter or in a JIT module (`test/heat.mjs`). `test/browser/charts.mjs` joins the two into the
data of the charts and names each page by the file of the image and the symbol that its bytes are in.
Workloads beside the old ones: `busybox`, `node`, `java` (`test/user/Hello.java`), `postgres`, `mysql`.

Headless Chromium 159 on a cloud machine with 4 cores, one run each; the time is from `go` to the end
of the workload, the shares are of the time of the thread of the pod:

| workload | first pod | JIT modules | interpreter | interpreted instructions | V8 compiles on the thread of the pod | CPU of all threads | of it TurboFan |
| --- | --- | --- | --- | --- | --- | --- | --- |
| nginx start | 300 ms | 10 % | 47 % | 52 % | 14 % | 0.56 s | 45 % |
| busybox shell loop | 4.2 s | 91 % | 3.5 % | 0.5 % | 1 % | 4.6 s | 6 % |
| Python, imports of a web server | 4.7 s | 56 % | 24 % | 6 % | 6 % | 7.3 s | 34 % |
| Node.js, a server and a request | 1.3 s | 12 % | 60 % | 47 % | 8 % | 2.1 s | 35 % |
| Java, a small program | 5.2 s | 25 % | 46 % | 28 % | 9 % | 9.1 s | 40 % |
| PostgreSQL, first start | 9.9 s | 43 % | 31 % | 10 % | 5 % | 14.1 s | 27 % |
| MySQL, first start | 55 s | 60 % | 15 % | 4 % | 2 % | 64 s | 13 % |

- The interpreter is small in instructions and large in time: an instruction costs 9-12 ns there and
  about 2 ns in a module. Most of them are in pages on their way to the threshold of the JIT, not in
  pages that never get hot (nginx: 27 % of all instructions in pages that never get a module, 22 %
  before the module of their page; Python 0.8 and 3.8 %; Java 7 and 13 %). Another threshold does not
  help: first pods with 3000, 10000, 60000 and 120000 instead of 30000 (6 browsers each in turns):
  nginx 412 / 319 / 274 / 246 ms against 310 and 262 ms, Node.js 1442 / 1256 / 1025 / 1306 ms against
  1194 and 1092 ms, Python 4429 (10000) / 4072 / 4490 ms against 4045 ms, and the lower ones take
  8-40 % more CPU. (With the interpreter of 2026-12-26 a higher one does: `cpu/AGENTS.md`, twelfth
  session.)
- V8 compiles on the thread of the pod: a JIT module costs ~0.35 ms when it is made (validation) and
  ~1 ms at its first call (Liftoff, the baseline compiler: V8 compiles every Wasm function at its
  first call). Compilation hints, which would move that to another thread, are behind a flag. Since 2026-12-27 a
  worker of the tab does both for all pods, and a pod goes on meanwhile: "Another thread compiles" in
  `cpu/AGENTS.md`.
- TurboFan, the optimising compiler, then compiles nearly every module again on other threads: a
  third of the CPU of a start. It does not slow the pod while cores are free.
- A start is a few libraries: the dynamic linker is a third of the instructions of an nginx start and
  OpenSSL a fifth; half of the Java start is code that the JVM made itself, 12 % of the MySQL start is
  OpenSSL making keys.
- The first pod of a tab also compiled 580 functions of the kernel and the CPU that `warm` of init
  had never called: 22 of the 300 ms of nginx. They were the start of a pod itself (the mount of
  tabfs and its reads, the moves of `/dev`, `/proc` and `/sys`, the new root, the namespaces, the
  first packet and its ARP) and the system calls of a server (epoll, Unix sockets, sendfile, writev,
  poll, signals, threads, rename). `warm` now starts a pod of its own in a child (`warm_pod` in
  `init.c`; `exercise` gives its machine a root with init as the program) and its program makes those
  calls (`warm_calls`). The first nginx pod then compiles 68 functions of the kernel instead of 533
  (3.7 instead of 24 ms). 16 browsers each in turns: `go` to the end 231 -> 215 ms, with the boot 269
  -> 251 ms; the CPU of the browser is the same (1.95 and 1.97 s), `warm` takes 310 instead of 290 ms.
  A Node.js pod (1 s) does not show it (937 and 965 ms, 8 each). The real page does not show it
  either, and later pods do not pay: one round of a pod there varies by ~45 ms. `kubectl run` of
  nginx to its first HTTP answer, the same Go binary with the old and the new warm-up in turns, fresh
  visitors, 50 rounds each in five series: first pod 1209 -> 1180, 1212 -> 1182, 1219 -> 1208, 1164
  -> 1170 and 1151 -> 1102 ms, second pod 313 -> 368, 322 -> 362, 366 -> 374, 309 -> 315 and 318 ->
  303 ms (means of the last three, 34 rounds: 328 -> 329, 327 -> 321 and 362 -> 361 ms, CPU 626 ->
  608, 599 -> 584 and 638 -> 622 ms). The first two series of 8 rounds looked like a second pod that
  is 40-55 ms slower; a trace of the second pod has the same work in both (45 compiles of TurboFan,
  166 ms, 3 and 5 functions compiled at their first call), and 34 more rounds do not have it. Do not
  judge a change of this size by 8 rounds of the real page. What is left needs a program with a
  dynamic linker or a connection from outside. To see what a pod still compiles: the events
  `wasm.CompileLazy` of a trace have the index of the function, the name section has its name.

Pitfalls: the CPU profiler of V8 does not walk the stacks of JSPI, so the profile is flat (functions,
no callers). Chromium allows about 125 Wasm memories per process, and the counting build of the CPU
has one per JIT module: it stops compiling there, so the page counters come from Node.js. The times of
a trace, of a CPU profile and `process.hrtime` are one clock.

### Why not 9p or a block device

The first versions had the 9p server of v86 behind a transport of this kernel (one host
call per request), and for comparison the image as erofs (metadata only, the data stays in
the layer tars as a second device) under overlayfs on a small block driver. 5 x 4
alternating rounds, Node.js, later pods, ms of the main thread: nginx 534 with both,
nginx:alpine 526 with 9p and 395 with erofs, glibc text tools 3003 and 2850, `cat` of every
file of the Debian image 1393 and 992. A 9p open is six requests of ~10 us in JavaScript
(walk, clone, open, getattr, read, clunk; 31661 calls for the last one against 4355), and
the tree of the image in JavaScript is 35-330 ms per pod. erofs needs an image format,
overlayfs, the block layer, and cannot do volumes. tabfs has what both are good at, and
the kernel lost 9p, netfs, erofs, overlayfs and the block layer.

### tabfs: the file systems of a pod without 9p (2026-12-24)

`fs/tabfs` of the kernel and `host/tabfs.mjs`. A kernel that lives in the memory of its host
needs no protocol for names: the host copies an index per layer of the image into the
memory of the kernel at mount (48 bytes per entry and the names; nginx 334 KiB, MySQL
1.9 MiB), and that is all the metadata that ever crosses.

- **An index per layer, merged in the kernel.** `layerIndex(entries)` makes it from the tar
  index of a layer, once (in the page: at the pull, kept beside the layer). A mount names
  the layers of a pod, the top one first; the files of the pod (its JSON for init,
  `/etc/hosts`, volumes) are one more layer on top (`filesIndex`). Nothing is built per pod:
  the tree of the image in JavaScript and its conversion for the 9p server were 35-75 ms
  for nginx and 200-330 ms for MySQL per pod here.
- **Directories on first use.** The children of a directory are a range of entries per
  layer. When a directory is first looked into, the ranges of its layers are merged (an
  upper name hides the lower ones, a whiteout too, an opaque directory ends the list; a
  directory in several layers keeps the ranges of all) and become dentries and inodes.
  From then on it is a directory of libfs like in ramfs, so create, rename, unlink, links,
  locks, inotify, sockets and FIFOs are the generic code and need no call of the host.
  An image of 26000 files costs nothing for the directories that the pod never opens.
- **Only file data crosses.** `tabfs_read(blob, offset, segments)` fills up to 64 pages of
  the page cache in one call (readahead 256 KiB; one read of the layer per call, then the
  pages). A layer that can only answer with a promise (Blobs) completes through IRQ 6.
- **Written pages can be reclaimed.** Writeback hands dirty pages to the store of the
  mount (`tabfs_put`, up to 64 pages per call), and pages that are not in the page cache
  come back with `tabfs_get`, a whole readahead window per call. `tabfs_cut` drops the pages
  of a file from a page on (truncate, the last close of a deleted file). The store of a
  mount is the memory of the worker (`memoryStore`, chunks of 64 KiB by inode and page)
  unless the host gives it another one (`stores` of `tabfs()`: a persistent volume, below).
  fsync does nothing: the store lives as long as the kernel. O_DIRECT is taken and goes
  through the page cache. `fallocate` only sets the size. A host without the three calls
  (they came with `v7.4.0-tabernetes-wasm.5`) gets the calls of before, one store for all
  mounts in memory.
- **Writeback only when memory is short.** A written page that goes to the store in the
  memory of the worker is a copy that nobody needs while the kernel has room, and fsync
  does nothing anyway. init turns the periodic writeback off and lets it start at half of
  the memory (`vm.dirty_writeback_centisecs=0`, `dirty_background_ratio=50`,
  `dirty_ratio=70`; a pod spec may set others). A volume does not wait for that: init
  syncs its mounts every 3 s.
- `df`: the size comes with the index (`filesIndex(files, size)`, else the memory), used is
  the sum of the file sizes of all layers plus what the pod wrote. Nothing enforces it,
  as before.

`test/fs.test.mjs` runs `test/user/fstest.c` as the container of a pod (sync and promise
reads): new and changed files, a file of the image changed in place and
cut, sparse files, hard links, symlinks, rename over an open file, unlinked open files,
directories of the image (rmdir, rename, readdir), shared mmap, exec, O_DIRECT, inotify,
flock and fcntl locks, sockets and FIFOs, statfs, and 96 MiB written and read back in a
pod of 192 MiB. tabfs passes all of it.
9p with the server of v86 failed three: `fallocate`, reading a file of the image through a descriptor
after a rename replaced it, and an fcntl lock beside a flock.

Measured in the cloud sandbox (shared, noisy), `PREWARM=1`, layers read with pread, the
kernel that still had both file systems, 9p -> tabfs:

| workload | host calls | time in them | done | total |
| --- | --- | --- | --- | --- |
| nginx (Debian), first pod, 3 alternating sets | 908 -> 156 | 36-74 -> 12-18 ms | 524, 439, 538 -> 426, 347, 418 ms | 609, 509, 623 -> 451, 375, 446 ms |
| nginx (Debian), later pods (medians of 3 per set) | 908 -> 156 | 20-31 -> 11-16 ms | 324, 287, 375 -> 283, 331, 312 ms | 401, 354, 459 -> 309, 360, 340 ms |
| nginx:alpine, first / later pod (1 set) | 723 -> 103 | 123 / 21 -> 28 / 7 ms | 717 / 277 -> 583 / 243 ms | 787 / 325 -> 618 / 280 ms |
| busybox tools (`warm`), later pods | 3175 -> 46 | 34 -> 2 ms | 339 -> 362 ms | 384 -> 394 ms |
| glibc text tools over many files, later pods | 6561 -> 255 | 88 -> 9 ms | 2110 -> 1698 ms | 2194 -> 1747 ms |
| `cat` of every file of the Debian image (`files`), later pods | 31425 -> 4077 | 387 -> 110 ms | 1276 -> 578 ms | 1351 -> 607 ms |

"total" has the tree of the image (9p) or nothing (tabfs: the indices of the layers exist,
`layerIndex` took 26 ms for the layers of nginx and 106 ms for MySQL, once per image) and
the boot of the kernel. The big images of `apps.sh`, one run each: host calls python
2267 -> 204, node 483 -> 386, npm 2778 -> 639, mongo 2944 -> 758, postgres first start
30644 -> 546 reads and 12379 stored pages, `mysqld --initialize-insecure` 35806 -> 495
reads and 44955 stored pages; context switches postgres 7627 -> 1029, mongo 2647 -> 1050,
python 841 -> 187, MySQL 167203 -> 115769. Their time is the emulated CPU, and one run
on this machine shows no more than that it is not slower: python 12.1 -> 8.5 s,
postgres 15.9 -> 15.2 s, MySQL 29.9 -> 28.0 s, mongo 2.8 -> 2.3 s, node 1.9 -> 1.6 s
(npm, with the first version of tabfs, 6.4 -> 6.5 s). The time in the calls of these
runs is mostly the first read of the layer files from the disk of the sandbox. Numbers
on a quiet machine are missing.

In the page (`web/src/vmworker.js`):

- **The index of a layer is a file of the image store** (`<digest>.tabfs` beside the tar
  and its JSON index, `api/layers.mjs`): written at the pull (in the layer worker; the
  entries of the tar index do not go to the worker of the pod anymore), or at the first use
  of a layer that has none. The kernel reads it through a read-only sync access handle
  straight into its memory (`{size, into}` instead of `index` in a layer of `mounts`), so
  the worker of a pod holds no metadata of the image: no tree, no JSON, no index.
  An index of an older version is made again from the headers of the tar beside it
  (`reindex`, ~90 ms once for the 81 MB layer of nginx in Node.js), without a new pull.
- **Mounts.** Mount 0 is the root of the pod: its files (the JSON for init, ConfigMap,
  Secret and token volumes in the layout of the AtomicWriter, emptyDir directories) over
  the layers of the image. In a pod with several containers every container is a mount of
  its own at `/.tabernetes/c/<n>` (`fs` in the config of init: path and options), and
  `kubectl debug` pushes two more while the kernel runs (the image, and the JSON of the
  container; `mount <options> <path>` on the line of init).
- **A persistent volume** is a mount with the option `export` whose store is a file
  (`api/volume.mjs`, next section): at every `syncfs` of the mount (init does one every 3 s
  and at the stop of the pod) the kernel has written the dirty pages to the store and then
  hands over the tree of the mount (`tabfs_export`: path, mode, owner, time, size, inode
  and where the bytes are), which becomes the next index of the volume. A kernel that dies
  hands over nothing more: the volume keeps what the last sync saw.
- An inode of the image with several names is kept while it has a name. A directory may
  have any number of whiteouts.
- `e2e/check.cjs` has checks for it (the root is tabfs, a volume with
  deletes, renames, modes, owners and a file changed in place over three pods, an emptyDir
  shared by two containers with a 20 MiB file, a file of 192 MiB in a pod of 128 MiB);
  node, python, httpd, mongo, postgres and MySQL start in the page.

Not done, and what to watch:

- Extended attributes are in the memory of the kernel, like the ones of tmpfs, so a volume has none:
  they would be gone in the next pod. From an image come only the capabilities of its files
  (`security.capability`, in hex in the names of the index), which a layer pulled before 2026-12-27
  does not have. No ACLs, and no device nodes from the image.
- An inode with several names from the image whose known names are all deleted while
  another name was never looked at loses its changed attributes, and its data if the
  page cache drops it before the other name is first used.
- The dentries and inodes of a directory that was looked into stay in memory (~0.9 KiB
  per entry), like in ramfs; `find /` of the Debian image is ~5 MiB.
- The link count of a directory is 1 until somebody looks into it. The one of a file of the image
  also counts names that an upper layer hides, as in overlayfs.
- A directory of the image that has no entry of its own (some builders leave it out) and lies over a
  symbolic link of a lower layer hides the link. containerd would follow it. None of 32 popular images has that.
- A name is a string in JavaScript. A byte that is not UTF-8 is a lone surrogate there (`nameOf` in
  `host/tabfs.mjs`), so that two such names stay two.

### Volumes and written pages (2026-12-25)

What a pod reads and writes on tabfs runs at the speed of memory (`test/user/iobench.c`,
workload `io`; headless Chromium with a profile on disk, a pod of 512 MiB): 128 MiB
written in blocks of 1 MiB in 81 ms and read back in 48 ms, 20000 random writes of 8 KiB
in 100 ms, 5000 small files made in 47 ms. A file of 117 MiB of an image: 80 ms with the
sync access handle, 520 ms with Blobs. OPFS itself is not a cost in Chromium (400 MiB in
pieces of 256 KiB: 83 ms; a write of 4 KiB: 9 us; a flush: ~30 ms). Two things were:

- **A persistent volume was a copy in memory.** The worker read every file of the volume
  into one blob at the start of the pod, written pages lived in the store in memory, and
  a changed file went to OPFS whole, every 3 s. Now a volume is three files of OPFS
  (`api/volume.mjs`, opened by `web/src/volumes.js`): `data` is slots of one page, and
  `index-0` and `index-1` are written in turn (a header with a generation and a checksum,
  the tree as JSON, and per file the runs of its pages: page, slot, count). The kernel
  mounts the tree with a blob whose reads go to the slots, so a file is read when the pod
  reads it, and the store of the mount writes each page of the writeback to a slot. A
  slot that the index on disk names is never written again (the page gets a new slot); a
  slot that only this session wrote is. The commit runs inside the `tabfs_export` call:
  flush `data`, write the other index, flush. So the index on disk always names pages
  that are on disk, and a pod that dies keeps the last sync. A file that leaves the tree
  gives its slots back at the commit after the kernel dropped the inode (`tabfs_cut` with
  the place where the file had its data); the free tail of `data` is cut off. A write
  that OPFS refuses (the quota) keeps the pages in memory and stops the commits, with one
  warning in the log of the pod, until a commit finds room for them. When neither index can be read,
  the pod does not start: with a new tree, the files would be gone. Two names of one file stay one file. A volume in the
  format of before (`index-N.json` and one file per file) is taken over at its first use.
  The handles are exclusive: a volume has one pod at a time (Kubernetes side:
  `volumeUsers`), and a second one gets "the volume is in use by another pod or tab".
- **Written pages were kept twice.** With the writeback of Linux (every 5 s, pages older
  than 30 s, or 10 % of the memory dirty) most pages of a large write went to the store in
  the memory of the worker while the page cache still had them. See "Writeback only when
  memory is short" above.

Headless Chromium, a PersistentVolumeClaim through the page, a file of 400 MiB written
by one pod and read (md5sum) by the next, 3 alternating rounds, before -> after:

| | before | after |
| --- | --- | --- |
| memory of the browser after the write | +1055 MiB | +250-330 MiB |
| longest pause of a loop of small writes beside it | 260 ms | 10-30 ms |
| small writes in 5 s | 1318-1397 | 1432-1743 |
| the write itself | 3401, 3412, 3879 ms | 3294, 3065, 3550 ms |
| start of the next pod with the volume | 2694, 2674, 721 ms | 211, 203, 210 ms |
| md5sum of the file in that pod | 1848, 1860, 1833 ms | 2711, 1833, 1935 ms (2588 was seen before, too) |

With 100 MiB: memory +322 -> +121 MiB, the next pod 2216 -> 181 ms. The writeback
settings, same browser, `io` in a pod of 512 MiB with a file of 128 MiB, 3 alternating
rounds: pages copied to the host 91707 -> 32768, 1 MiB writes 98 -> 63 ms, 4 KiB writes
114 -> 77 ms, random 8 KiB writes 112 -> 84 ms, the `sync` at the end 8 -> 60 ms; in a
pod of 192 MiB 152 -> 100 ms and 170 -> 118 ms, 111k -> 66k pages. The first pod did not
change (`firstpod.cjs`, 6 alternating rounds: fresh visitor 985 -> 999 ms and 2510 ->
2420 ms of CPU, return visit 539 -> 548 ms and 1240 -> 1240 ms).

**The tree at a sync is the volume of one moment** (2026-12-28). The next pod finds it after a crash of the tab,
and programs count on the order of what they did: write a file, then rename it over the old one. Before,
`tabfs_export()` walked the tree while programs went on. With 4 CPUs, about half of the syncs beside a program that
renames files had lost one of them or had it twice, and a log could end with 17 MB of zeroes, because the size was
newer than the pages. Now the directories are locked from the top down, then writes and truncates wait, then the tree
goes to the host. That is the order of everybody else (directory, file, data): the other way round, a write, an
`unlink` of the same file and a sync wait for each other. A sync of a volume with 10000 files takes 16 ms as before.

**The tree goes to the host in parts of 8 KiB** (`tabfs_export_part`, the last one with `tabfs_export`, 2026-12-28), and
the list of its dentries is in small pieces too (genradix). In one block, a volume with many files was silently no
longer saved: the memory of a pod in use has no large block. 8,000 files in a pod of 64 MiB with a used page cache
were enough, and 30,000 in 256 MiB. 30,003 entries take about 50 ms per save. A tree that still cannot go ends with
`tabfs_export_fail`. That, and storage that takes no more, is an error of `sync()` and `onVolumeError` of the machine;
the pod gets the event `VolumeSaveFailed`, again every minute while it lasts.

**An index whose flush failed may be on the disk** all the same, as the newest one. So its slots stay as they are, like
those of the one before it, until a later index is written.

The buffer of the tree is allocated at the mount. With 32 KiB per sync, a pod whose free memory is in single pages
(35 MB, no page cache) lost a program to the OOM killer: the kernel has no compaction, and a sync comes every 3 s.

The last sync of a pod takes as long as its storage needs: `sync()` of the machine waits while pages are still being
written, and the worker tells the page once per second that it goes on, also from inside a write (the kernel does
not give the thread away before it is done). Before, the page ended the worker after a fixed time.

`test/volume.test.mjs`: the format against a model of the kernel (also random, with full storage and a
"crash" after every sync), and pods on the real kernel: `test/user/fsx.c` does random operations and checks each
against a copy in memory, and with `busy` five programs write, rename and delete beside the syncs.
`test/machine.test.mjs` has storage that is slow, full or broken. `test/merge.test.mjs` makes random layers and
compares what the kernel shows with a model of containerd (`MERGE_CASES=400 MERGE_SEED=<n>` for more of them).

Not done: a store in OPFS for the written pages of other mounts (the root of a pod, an
emptyDir), which would take a write-heavy pod out of the memory of the tab;
`sync_file_range` (PostgreSQL) still starts a writeback into the store in memory.

### Network (`test/net-check.mjs`, Node.js)

HTTP to a name outside through `fetch()`, a cluster name answered by `resolveDNS`, a
ClusterIP taken with `claimTCP` and accepted later, a UDP flow that `claimFlow` takes and the
page refuses, ARP for a neighbour, `connect()` from another address: all pass. 4 MiB from
the pod 100-190 MB/s, to the pod 50-75 MB/s (the md5sum in the pod included, on a busy
machine).

`test/podnet.test.mjs` connects two kernels like two pods of the page: UDP (`test/user/udptest.c`:
unconnected and connected sockets, 64 KiB datagrams, errors, 200 sockets at once), TCP both
ways, and a pod that reaches itself through its Service. A round trip of a datagram takes
160-210 us there with both kernels in one thread, 0.2-0.3 ms in Chromium between two pods of
a tab, 0.65 ms between two tabs.

## The runtime API

What it is and an example are in the [readme](README.md#the-runtime-api). The rules behind it:

- **Two ways in.** `machine.mjs` is the machine as function calls in the worker of the kernel:
  tabernetes uses it, so the API adds no message to a pod. `index.mjs` is the same for a page,
  over messages to `worker.mjs`.
- **Who copies what.** File data goes from OPFS into the memory of the kernel, whoever pulled the
  image: the page only passes file handles. The output of a process and the data of a
  connection are views of the memory of the kernel (or of a frame) in the worker, and are copied
  once into a buffer that is transferred to the reader. Never post such a view: a structured clone
  copies the whole memory of the machine. The buffers have their own MessagePort per process or
  connection, so another worker, or another machine, can take them past the page.
- **Slow readers.** At most 1 MiB per port is under way. Then the worker closes the TCP window,
  and the program in the container waits. Only the log of a container of a pod does not wait: it
  comes over the console, as before (`onOutput`).
- **Buffers** have 64 KiB. Collecting up to 256 KiB while the reader is busy made no difference in
  alternating runs (output to the page 152-174 against 167-169 MiB/s, 8.3 against 8.0-8.9 ms of CPU
  per MiB), windows of 4 and 16 MiB neither.
- **The main process** of a container starts with an attach (`start` in the request, `stream` in the
  config of init), so that the reader gets its output from the first byte.
- **One more worker compiles** the hot code of the programs of all machines
  ([why](cpu/AGENTS.md#another-thread-compiles-2026-12-27)): `spawnCompiler` of `machine.mjs` is the way to it, and
  `boot()` of `index.mjs` starts it when `worker` is a function. A machine works without it.

Costs in headless Chromium (`test/browser/api.cjs bench`, 4 noisy cores, the medians of several runs of 4-6
rounds; the CPU time is that of all processes of the browser with the boot of the machine):

| | in the worker | to or from the page |
| --- | --- | --- |
| 256 MiB of output | 172-206 MiB/s, 6.8-7.4 ms of CPU per MiB | 139-169 MiB/s, 8.0-10.3 ms |
| 128 MiB to stdin | 63-86 MiB/s, 14-21 ms of CPU per MiB | 60-76 MiB/s, 19-21 ms |
| boot / first container to its first output | | 47 / 21 ms |
| exec of `true` / connect and echo of a byte | | 2.5 / 2.9 ms |

The pods of tabernetes did not change (`firstpod.cjs`, headless Chromium, 10 alternating rounds, v1.30.0 ->
the API, medians, wall / CPU time): fresh visitor, first pod 1151 / 3060 -> 1194 / 3060 ms, second
390 / 930 -> 393 / 920 ms; return visit 662 / 1560 -> 648 / 1470 and 528 / 1000 -> 480 / 910 ms. 16 more
rounds of the first pod of a fresh visitor alone: ~1145 -> ~1140 ms.

`test/browser/api.cjs` checks the API of the page, `check.cjs` the pods on top of it.

## Several CPUs (2026-12-26)

The kernel of [a real node](#a-real-node-2026-12-25) runs on several CPUs: Linux with `CONFIG_SMP`. A pod
gets it with a CPU limit of 2 or more (`podCPUs` in `k8s/tabernetes/resize.go`). All others keep the kernel for
one: the start of nginx, Node.js or PostgreSQL is one thread after the other, every CPU starts with cold code,
and the frame below has to come first ("Numbers"). What the kernel does differently is in
`tabernetes/README.md` of `jkroepke/linux`, "Several CPUs", what the emulator does in
[`cpu/AGENTS.md`](cpu/AGENTS.md#several-cpus-2026-12-26).

- **A worker per CPU**, with an instance of the kernel and one of the emulator, all in one shared memory
  (`host/kernelworker.mjs`; `smp` of `boot` and `new Machine`). CPU 0 is in the worker of the machine and has
  the devices. A call of another CPU for one waits in a box until CPU 0 has run it (`serve` in
  `host/kernel.mjs`). Arguments that are i64 are a BigInt there.
- **One file for a node** (`smp.mjs`, `dist/node/vmlinux.wasm`, 7.8 -> 8.3 MB, with gzip 2.8 -> 2.9): the kernel; its
  data in the custom section `data`, because every instance would write its data segments again; and the emulator
  in `cpus`, behind the number of CPUs that the image of the kernel leaves memory for. All CPUs are instances of
  this one module (`cpu/anycpu.mjs`), also when a machine has only one.
- **A task that sleeps in the kernel stays on its CPU**: its stack belongs to the engine of that worker
  (JSPI). It can move before its first run and between two slices of user code. It took two fixes
  to live with that: `taskset` moves a task when it returns to user code, and the rescuer of a
  workqueue starts again on the CPU of its pool. Without the second one, 2 of 36 runs of the network
  tests on a busy computer crashed or stood still.
- **One clock.** `performance.now()` of two workers has two starts, and `performance.timeOrigin` tells them
  apart by some 5 us only: a program that moves would see the time go back. Each CPU asks CPU 0 at
  its start (`clockSkew`). On a busy computer both threads may have the same core: 200 questions took 4 s
  then, and the clocks were up to 0.15 ms apart. So the threads sleep when an answer takes long, and ask until
  the time is known to 2 us (0.5 s at most).
- **CPU 0 looks for interrupts after the last call**, not only before it: the call of another CPU that it runs on
  its way to sleep may be a packet to which the page answers at once. Until 2026-12-27 that answer waited for
  the next timer: 11 of 50 transfers of 64 MiB to a pod had a pause of up to 0.5 s (Node.js, 4 CPUs), now none.
- **Any CPU may end the machine.** CPU 0 then has to give up its timers and what it waits for, else
  Node.js does not exit (`halt` in `host/kernel.mjs`).
- **The memory of a node** is all that a Wasm memory can have, 4 GiB; its kernel takes it only when it needs
  it ("RAM on demand"). Its image starts at 128 MiB, behind eight CPUs of 16 MiB: with the same memory
  it has 112 MiB less than the kernel for one CPU, so `Machine` adds them (`modulesOf` in `api/machine.mjs`).
  A node has all 4 GiB already, and loses them.
- **It has memory cgroups**, which the kernel of a pod has not: the OOM killer ends one process, as on a node.
  A task that is in the root cgroup counts as one of a container that is only a PID namespace, so
  that this kernel can run a pod too: then the container ends.

**In the page.** A browser gives several workers one memory only in a page that is cross-origin isolated.
That takes headers, which GitHub Pages does not send, and which would forbid the page around the
terminal much of what it has. `Document-Isolation-Policy` isolates one frame without a reload,
whatever the page around it is, and the service worker of `proxy` can send it (`web/src/isolated.js`,
`isolated` in `web/proxy-sw.js`). What to know:

- Only Chrome and Edge have it, since 137. In Firefox and Safari (unless the page itself is isolated), in a
  page whose policy forbids the frame (`frame-src`), and without a service worker, a machine has one
  CPU (`severalWorker` in `web/src/vm.js`). A pod has the kernel for one then, a node the same as elsewhere:
  Chromium 159 and Firefox 162 give one worker a shared memory without isolation. Not tried in Safari.
- Chrome shows an error page in a frame that the policy forbids, and says `load`. Firefox says `error`: a node
  waited there forever at first. `node.cjs` has such a page for its second node.
- The frame is 1 x 1 pixel and not hidden: Chrome gives the process of a frame that it does not draw the
  priority of a background app.
- A `WebAssembly.Module` cannot be posted to that frame, which is another agent cluster: the frame compiles
  the kernel and gives it to its workers. Storage (OPFS) is the same in the frame.
- All machines of a page with several CPUs run in one frame, which stays for a minute after the last one: only
  the first of them waits for the frame and its kernel ("Numbers").
  If the process of the frame ends, for example for lack of memory, all of them end, and their pods start
  again in a new one.
- `TextDecoder` and others refuse a view of a shared memory in a browser: copy first.
- **A computer with Arm needs LSE** for more than one CPU (Armv8.1): V8 compiles an atomic operation to
  LDAXR and STLXR without it, and that is no full barrier. Every Mac and every Arm computer with Windows 11 has
  it, a Raspberry Pi 4 has not, and a page cannot ask. So a node gets one CPU on an Arm computer with
  another system (`atomics` in `web/src/isolated.js`). `navigator.platform` is "Linux x86_64" in Chromium on
  every Linux, only `userAgentData` tells the architecture.

**Tests.** `CPUS=<n>` runs the kernel tests on the kernel of a node with n CPUs, `test/user/smptest.c` checks what
several CPUs share, `e2e/node.cjs` the node in the page. x86 hides mistakes in the order of memory,
because it keeps loads and stores in order: the runner of CI is an arm64 machine, a cloud machine mostly is
not. To test how the kernel uses the numbers of address spaces again, set `ASID_BITS` in
`arch/wasm/mm/tlb.c` to 4.

**The kernel and this repository belong together**: the kernel of a node needs the host code, `smp.mjs`
and the emulator of its time. `test-vm` runs the tests on it with 4 CPUs and with one, so that
Renovate does not merge a release of the fork that does not fit. A change of what they share goes into both,
and the pin of the new release into the same pull request.

### Numbers

An M4 (4 fast cores, 6 slow ones), headless Chrome 159, medians of 4 rounds in turns: wall time / CPU time of all
processes of the browser.

| A node in the page | 1 CPU | 2 CPUs | 4 CPUs |
| --- | --- | --- | --- |
| Ready after `join --here` | 8.7 / 12.2 s | 7.7 / 13.6 s | 7.9 / 15.1 s |
| CoreDNS runs | 13.3 / 15.2 s | 12.8 / 16.2 s | 11.6 / 17.3 s |
| its first pod | 1.06 / 0.70 s | 0.83 / 0.81 s | 0.81 / 0.82 s |
| one busy shell | 1.11 / 1.20 s | 1.08 / 1.21 s | 1.08 / 1.24 s |
| four busy shells | 3.45 / 3.51 s | 1.72 / 3.38 s | 0.93 / 3.59 s |
| idle, CPU per second | 140 ms | 176 ms | 194 ms |
| memory of the browser | 1823 MiB | 1888 MiB | 2003 MiB |

| A pod with a CPU limit of | none | 2 | 4 |
| --- | --- | --- | --- |
| nginx until HTTP, first pod of a tab | 345 / 1029 ms | 425 / 1463 ms | 425 / 1540 ms |
| third pod | 106 / 203 ms | 140 / 279 ms | 149 / 321 ms |
| one busy shell | 1.49 / 1.68 s | 1.49 / 1.66 s | 1.53 / 1.79 s |
| four busy shells | 5.05 / 5.26 s | 2.74 / 5.56 s | 1.53 / 6.23 s |
| Python, `Pool(4)`, with its imports | 3.82 / 4.84 s | 2.86 / 5.01 s | 2.27 / 5.41 s |
| Node.js, four workers | 7.48 / 8.39 s | 4.40 / 9.37 s | 2.37 / 9.90 s |
| PostgreSQL, first start | 2.51 / 3.83 s | 2.57 / 3.92 s | 2.63 / 4.13 s |
| memory of the browser, three idle pods | 925 MiB | 1076 MiB | 1132 MiB |

| 8 busy threads, 4 or 8 CPUs | a pod with 4 | with 8 | a node with 4 | with 8 |
| --- | --- | --- | --- | --- |
| busy shells | 2.23 / 8.8 s | 1.61 / 12.2 s | 4.59 / 9.7 s | 3.58 / 12.8 s |
| Node.js, eight workers | 4.32 / 17.9 s | 3.14 / 23.9 s | 6.63 / 19.0 s | 5.64 / 24.6 s |
| Python, `Pool(8)` | 2.98 / 8.0 s | 2.56 / 10.3 s | 5.61 / 9.1 s | 4.61 / 11.2 s |

- The kubelet looks once per second whether a pod ended, so the times on a node are rough. 8 instead of 4 CPUs cost a node
  272 MiB of the browser (2141 -> 2413), 126 MiB of its own memory, ~50 ms of CPU per second while it is idle (207 -> 255,
  the rounds go from 164 to 270) and nothing until it is Ready; ten nginx pods at once took 1.84 -> 1.96 s. 6 CPUs brought
  next to nothing. So a node has 4 unless somebody asks for more (`join --here --cpus 8`).
- A pod without a limit is as fast as before pods could have several CPUs (8 rounds in turns): first pod 354 -> 351 ms,
  1031 -> 1035 ms of CPU.
- Behind a pod with one CPU, the first one with several pays for the frame and cold code: 299 instead of 161 ms, 952
  instead of 354 ms of CPU.
- An idle pod costs the same with one CPU and with four.

A cloud machine with 4 cores (x86), one run each unless it says more: good inside a table only.

| Node.js 24, seconds | kernel of a pod | 1 CPU | 2 CPUs | 4 CPUs |
| --- | --- | --- | --- | --- |
| nginx, first answer | 0.18 | 0.23 | 0.23 | 0.30 |
| Java (`Main.java`) | 1.86 | 2.50 | 1.45 | 1.47 |
| four shell loops | 3.92 | 4.33 | 3.74 | 2.47 |
| Node.js, four workers | 32.6 | 35.5 | 26.5 | 12.9 |
| Python, `Pool(4)`: most of it is the imports | 5.40 | 4.51 | 5.31 | 5.08 |
| the work of such a pool alone, medians of 3 | 4.23 | 4.66 | 2.68 | 1.61 |
| PostgreSQL, first start | 5.27 | 6.53 | 6.13 | 6.24 |
| containerd and 8 pods | | 13.8 | 10.4 | 10.1 |

- A program that keeps one core busy gains nothing.
- **More CPUs than free cores cost a lot**: who waits for a lock or for another CPU keeps its core busy, and the one
  that it waits for may need that core. Since 2026-12-27 a wait that lasts gives the core back for 50 us at a time, in
  the kernel (`smp_cond_load_relaxed` in `asm/barrier.h` of the fork) and in the emulator (`nap`). 600 pipelines of a
  shell, wall time / CPU time, before -> after: one machine with 4 CPUs 0.84 / 2.5 -> 0.83 / 2.4 s, two at once 2.6 / 9.7
  -> 1.4 / 5.0 s, four at once 10.3 / 40.9 -> 3.4 / 13.2 s. The M4 with its 10 cores has some to spare: four pods with 4
  CPUs, 1200 pipelines in each at once, 485 / 4107 -> 480 / 4015 ms, everything else the same (Chrome, 6 rounds, medians).
  A test-and-set lock in place of the ticket lock of the kernel, as other guests of a hypervisor have it, brought
  nothing on top of that.
- 30 pods of a node on 4 CPUs made 1808 JIT modules when each CPU compiled its own, and 404 since they share
  them (48 -> 37 s of CPU; one CPU: 30 s).
- A request to flush the translations of another CPU takes ~40 us, to wake its worker ~25 us.

**When a task changes its CPU** decides more than anything else, because a program that arrives on another
CPU decodes its code and makes its modules there again. containerd and 8 pods on 4 CPUs, Node.js, medians of 3 to 6:

| Rule | Result |
| --- | --- |
| a child starts on an idle CPU, as upstream | a round trip over a pipe 47 us, on the CPU of its parent 5.6 |
| who waited behind user code goes after 0.5 / 2 / 5 / 20 ms | 10.1 / 10.5 / 10.8 / 11.0 s: 0.5 ms |
| only tasks wait that cannot move: the running one goes after 0.5 / 4 ms | 10.4 -> 10.9 and 9.4 -> 10.3 s: no |
| the same after 100 ms | no cost, and two threads that spin with `sched_yield` get apart |
| locks spin before they sleep | 10.4 -> 9.8 s |
| a page fault takes the lock of its mapping only | 10.2 -> 9.6 s |
| `rcupdate.rcu_expedited=1` | 9.98 -> 9.79 s, noise, not kept |

**For the scheduler, each CPU is a socket of its own** with no cache that it shares, so a task that wakes up looks for an
idle CPU only in two places: its last CPU and the one that wakes it. A kernel with all CPUs in one socket behind one cache
(`SCHED_MC`, `asm/topology.h`), where it looks at all of them, was measured and dropped (M4, headless Chrome 159, 6 rounds
in turns, medians, 2026-12-27): Python, Node.js, Java and PostgreSQL in pods with 4 CPUs 0.4 to 1.3 % sooner, which is
noise. On a node: Ready 1083 -> 1214 ms and the first nginx 3046 -> 3157 ms, both later in all rounds, CoreDNS 3929 ->
3677 ms, sooner in all rounds, 6 nginx pods at once 1347 -> 1372 ms. An idle node costs the same.

**Not done.** One CPU less than cores, for the shared worker and the compiler of the engine.

### The prototype (2026-12-25)

Two ways were built and measured for pods. In A only user code ran on several CPUs: Linux stayed on one, and
every system call and page fault went back to it. B is what the node has now, without its
later rules for moving tasks and without shared modules. A is gone.

Headless Chrome 159 (`test/browser/index.html`), a new browser per run, medians of 8 (nginx) or
4 runs: wall time / CPU time of all processes of the browser in seconds.

| Mac | workload | kernel of a pod | B, 2 CPUs | B, 4 CPUs |
| --- | --- | --- | --- | --- |
| M1 | nginx, first pod | 0.195 / 2.9 | 0.241 / 3.1 | 0.285 / 3.5 |
| M1 | Python, imports | 2.51 / 10.1 | 2.48 / 10.0 | 2.52 / 10.2 |
| M1 | four shell loops | 3.97 / 6.8 | 2.41 / 7.8 | 1.51 / 8.7 |
| M1 | Python, Pool(4) | 7.79 / 15.4 | 5.83 / 16.8 | 4.64 / 18.1 |
| M1 | Java (Main.java) | 9.31 / 19.0 | 7.08 / 26.0 | 7.43 / 35.8 |
| M4 | nginx, first pod | 0.133 / 2.1 | 0.167 / 2.3 | 0.190 / 2.6 |
| M4 | Python, imports | 1.56 / 6.6 | 1.60 / 6.7 | 1.63 / 6.8 |
| M4 | four shell loops | 2.70 / 4.7 | 1.45 / 4.4 | 0.88 / 5.2 |
| M4 | Python, Pool(4) | 5.29 / 10.4 | 3.59 / 10.6 | 2.87 / 11.4 |
| M4 | Java (Main.java) | 6.27 / 12.9 | 3.81 / 14.7 | 4.12 / 20.9 |

A against B in Node.js (cloud machine with 4 cores, wall time in seconds):

| workload | one CPU | A, 2 CPUs | A, 4 CPUs | B, 2 CPUs | B, 4 CPUs |
| --- | --- | --- | --- | --- | --- |
| four shell loops | 5.47 | 3.24 | 2.41 | 3.02 | 1.98 |
| python, Pool(4) | 9.08 | 7.05 | 5.82 | 6.77 | 5.65 |
| Java (Main.java) | 17.0 | 12.6 | 15.8 | 10.8 | 11.9 |
| go run | 104 | 84 | 77 | 62 | 72 |

Without shared memory every CPU has its own memory. A round trip between two workers is
~50 us, with a 4 KiB page ~60 us, and every system call and page fault would be one or more.
Threads of one process cannot work that way. Not built.

## In tabernetes

- The worker of a pod (`web/src/vmworker.js`) uses the [runtime API](#the-runtime-api) by
  function calls. Pull policies, the layout of ConfigMap volumes, exec and port-forward for
  the kubelet, the cluster network and the probes are above it.
- The tab compiles `vmlinux.wasm` and `a64-cpu.wasm` once and posts the Modules with the
  start message of every pod. A pod boots the kernel (no saved state). The worker of the
  first pod is made at the prompt and runs `warm` of init in a kernel that is thrown away
  (a page is compiled there after 10000 instructions). `warm` runs a program and starts a pod of its own, so that the
  first pod finds the code of both compiled ("Traces of a first pod"). One worker compiles the hot code of all
  pods (`compileWorker` in `web/src/vm.js`).
- Without JSPI no pod starts, and its event says which browser it needs
  (`unsupported` in `web/src/vm.js`).
- `vm.halt()` of `host/kernel.mjs` ends a kernel: no call of the host returns anymore.
- `e2e/page.mjs` serves `dist/` with a page and a stand-in of
  the registry mirror (with a cache on disk); `check.cjs [name ...]` runs the list of pod
  features through the real page in headless Chromium, `firstpod.cjs [rounds] [URL ...]`
  measures the first pod of a tab, of several builds in turns. With `FIREFOX=<path of firefox>` both use a stock
  Firefox (`tab.cjs`). `netbench.cjs [rounds] [URL ...]` measures the network the same way:
  between pods (large transfers, small requests, new connections, two tabs), from outside,
  and from the terminal (`wget`, port-forward, exec).
- The kernel needs `CONFIG_LRU_GEN`: with the classic LRU, a pod at its memory limit
  did not get to the OOM killer. Reclaim dropped the file pages of the image, read them
  again and never gave up (`super_cache_count`, `shrink_slab` and `shrink_node`
  were 60 % of a profile), and since the kernel did not return to the host, the worker
  of the pod took no message anymore. With it, `tail /dev/zero` in a pod of 160 MiB is
  killed after ~2 s (OOMKilled, exit code 137).
  It was not enough (2026-12-28): an instruction needs a few pages at the same time, and reclaim
  can drop one of them for the other one forever, so Python and a C program of 15 lines hung a pod at its
  limit. `do_stuck` (`arch/wasm/kernel/traps.c`) calls the OOM killer after 1000 faults in a row
  without a single instruction in between. Do not set `/sys/kernel/mm/lru_gen/min_ttl_ms` for this: files come at the
  speed of memory here, so the whole cache of a small pod is younger than that. 1000 ms killed every pod
  of 64 to 256 MiB that read or wrote a large file, 10 ms still Python with 32 MiB of data and a file in 72 MiB.
- The first pod of a tab in the real page (`e2e/firstpod.cjs`, headless Chromium
  in a noisy sandbox, `kubectl run web --image=nginx` 3 s after the prompt to the first
  HTTP answer, medians of 6 alternating rounds, v86 with its shipped state and kernel JIT
  modules -> the Wasm kernel with tabfs): a fresh visitor (the image is pulled from a local
  stand-in) 4313 -> 1990 ms, a return visit 2138 -> 1147 ms, a second pod 993 -> 640 ms
  (fresh) and 1143 -> 698 ms (return); the prompt is the same within the noise.
- Memory and idle CPU of nginx pods in one tab (headless Chromium, PSS of all processes of
  the browser with 0, 1, 4 and 8 pods, two runs): 918 / 967 / 1073 / 1248 MiB, v86 978 /
  1073 / 1200 / 1475 MiB, so ~41 instead of ~61 MiB per further pod. An idle pod costs no
  CPU that can be measured, one in v86 ~6 ms per second.
- Firefox 162 (headless, 2026-12-25) passes the same checks. The first pod took 6.8 s
  there at first: the layers were written to OPFS in chunks of 16 KiB (`batched` in
  `api/layers.mjs`), 2.5 s since then. And some first pods never started: Firefox can
  freeze a worker that starts a worker (`podWorker` in `web/src/vm.js`), 4 of ~35 first
  visits before, none of 50 since the tab starts them.
- Large images (`test/pull.sh`, `test/app.mjs`, Node.js in a noisy sandbox, unmodified arm64
  images, none of them has a 386 variant): `node:24-slim` answers HTTP after 1.6 s,
  `mongo:8` waits for connections after 4.2 s, `mysql:8.4` is ready after 106 s (its first
  start makes the data directory, starts a temporary server and loads the time zones, which
  alone takes ~45 s and which `MYSQL_INITDB_SKIP_TZINFO` skips; 16.5G instructions, 89 % of
  the time in user mode).

### RAM on demand (2026-12-26)

`CONFIG_RAM_ON_DEMAND` of the kernel (`mm/mm_init.c` in `jkroepke/linux`). A kernel writes
a `struct page` for each page of its RAM at boot, so a machine of 2 GiB booted ~20 ms later
and took ~25 MiB more than one of 256 MiB. Linux can defer that
(`DEFERRED_STRUCT_PAGE_INIT`), but does it in threads after the boot. Here it happens in
`deferred_grow_zone()`, 32 MiB at a time, when an allocation finds no free page. Boot time
and memory do not depend on the size anymore (`new Machine` with 256 MiB, 1 and 2 GiB in
Node.js: the same within the noise).

- The deferred pages count as free RAM everywhere (`ram_on_demand_left`): MemTotal, MemFree,
  MemAvailable.
- `ram=` on the command line and the sysctl `vm.ram_limit` (bytes) say how much of the RAM the
  kernel may use. init sets it for `memory <bytes>` and tells `memory <bytes> [<error>]`.
  A lower limit takes free pages back from the allocator (`ram_take`, like a balloon) and
  drops cache for it. It fails with EBUSY when the programs use more.
- The browser never gets RAM back. A cache of files would take all of it in time, so above
  256 MiB the kernel drops cache that nobody maps while that is more than half of its RAM.
  The limits for dirty pages count the same way (`ram_on_demand_cache_left`).
- The command line and the initramfs are behind the kernel image, not at the end of the RAM.
- The hash tables have the size of a machine with 256 MiB.
- When the OOM killer takes a process, PID 1 of its PID namespace ends too: the kubelet
  sets `memory.oom.group`, and this kernel has no memory cgroups. init says `oom <n>` before
  `exit <n> 137`.
- Where the browser cannot reserve the memory (Windows counts it in full), `boot` tries three quarters of it, and so on.

### A real node (2026-12-25)

`join --here` runs the node image (Alpine, kubelet 1.38, containerd 2.4, crun 1.31, the CNI
plugins, kube-proxy, flannel, CoreDNS, all unmodified) on a kernel with
`arch/wasm/configs/node.config` on top of `pod.config`. `e2e/node.cjs` checks it with a
node in each of two tabs.

What fits: cgroup v2 with the controllers `cpu`, `memory`, `pids` and `cpuset`, the device cgroup
(BPF), namespaces, overlayfs on tmpfs, veth, bridge, VXLAN, conntrack and NAT, nftables and
the legacy iptables. `CPUSETS` needed a change to build without SMP.

What does not, or what it needs:

- overlayfs makes device nodes in its upper directories, and tabfs has none. So `/var/lib/containerd` is
  a tmpfs, and what the containers write is in the memory of the VM (4 GiB, until 2026-12-26 3000 MiB). So
  were the images, until 2026-12-27 (below). `initrd` was placed wrong above 2 GiB of memory.
- The MTU behind flannel is 1450: `host/tcpip.mjs` must honour the MSS of the other side. Before,
  CoreDNS never got its first large answer of the kube-apiserver.
- The kubelet and containerd are large Go programs, emulated, and share the CPU with the pods. Since
  2026-12-26 a node has [several](#several-cpus-2026-12-26) in Chrome and Edge.
- `localStorageCapacityIsolation` is off for nodes in Docker, where the kubelet does not find the file system of its
  files. In a VM it does, but it was off there too until 2026-12-27. Then the kubelet knows no file system at all: the
  node offered no ephemeral storage, so a pod that asks for some stayed Pending (many Helm charts do), `stats/summary`
  was an error, and the eviction manager gave up every 10 s, also about memory. Now a pod above its limit is evicted
  after about a minute. An idle node takes 158 -> 167 ms of CPU per second (cloud machine, 7 windows side by side), its
  start as long as before.

With one CPU, headless Chromium, cloud machine with 4 cores, registry on the same machine, one or two runs
each: node Ready 30-34 s after the command (the image: 177 MB, pulled and
unpacked in 4 s), CoreDNS Ready after ~60 s, 51 s of CPU until the node is Ready. A pod with a
present image is Ready after 1.6 s, `nginx:alpine` with its pull after ~10 s. Memory of the browser
1188 -> 2633 MiB, an idle node with CoreDNS costs ~190 ms of CPU per second (a tab pod: ~0).
Ping between two nodes through VXLAN 2.3-2.5 ms, 8 MiB over HTTP in 0.39 s.

**The start of a node** (2026-12-25 to 2026-12-27). Most of the time until a node is Ready, nothing ran: one
program waited for another one, for a timer or for the download. Now:

1. The VM starts before the image is complete. What the kubelet does not need for its start is in the last layers, 94
   of 141 MB (and since 2026-12-27 the 21 MB of kube-network-policies): the images of kube-proxy, CoreDNS and flannel, `crictl` and `runc`. The label `io.tabernetes.late-layers` says
   how many these are. The image mirror of the agent asks the page for a blob that is not on its disk yet
   (`http://node-image.tabernetes`, `lateFile` in `vmworker.js`), and once all are there, the agent mounts them for
   `crictl` and `runc` (`linkLate` in `node/agent/vm.go`).
2. containerd and the kubelet start at once. The kubelet needs containerd, but not in the half second before it reads
   its configuration. So that file is a pipe, and the agent writes to it when the socket of containerd is there
   (`holdFile`). It pulls `pause` and the images of flannel then: the kubelet asks for the second one of flannel only
   when the first container has ended.
3. The agent gets the client certificate of the kubelet meanwhile (`node/agent/bootstrap.go`). The kubelet asks for its
   node before it has one, tries again after 0.8 to 1.6 s, and looks only once per second whether it has its node
   (`WaitForAPIServerSyncPeriod`) before it asks for its pods. So all pods came a second later in most starts.
4. The node registers and gets its pod CIDR, and the agent writes what the pod of flannel would write: the
   configuration of the network plugin and `subnet.env` (`node/agent/cni.go`, from the ConfigMap of flannel in the token
   of the join). The node is Ready. The agent of k3s writes these files too. Before, a node waited for two init
   containers and for flanneld, which looks once per second whether it has the list of the nodes.
5. One second after its start, the kubelet asks for its pods. That is what is left, and the start of the programs.

What is easy to break:

- containerd gets the file of flannel only when `subnet.env` is there. With one but not the other (2026-12-26) the node
  was Ready, and its first pods failed and tried again after 10 to 15 s.
- The init container of flannel writes the plugin to `/opt/cni/bin`, and a pod that starts at this moment fails the
  same way ("text file busy"). So the node image has the plugin once more, in a directory of its own.
- The kubelet looked once per second whether a container has ended. With the feature gate `EventedPLEG` (alpha),
  containerd tells it. In Kubernetes 1.38 such an event only makes the kubelet look at this pod at once, and it still
  looks at all of them every second. Check again at a new containerd: when it sets `Timestamp` in its answer to
  `PodSandboxStatus` (2.4.2 does not), `GetPodStatus` of the kubelet leaves `ActiveContainerStatuses` empty, and init
  containers would start again.
- Pods start before kube-proxy and flanneld have their rules, which also give the packets of pods the address of the
  node. Until then the page answers for the Service kubernetes (`10.96.0.1:443`), and to the address that asked
  (`tcpip.mjs`): the first connection of CoreDNS got no answer once and waited 30 s, on an M4 in 8 of 8 rounds. What a pod
  sends to the cluster DNS, another Service or a pod is refused (`nodeNetwork` in `vmworker.js`), or the page would
  answer it as the internet. To see this on every machine, let flanneld start later (`sleep 9` in front of it).

What is left on an M4, in seconds since the start of the agent: containerd listens at 0.24 (0.1 of it for the question
which features the runtime has, `runc features`, no option against it), the node is registered at 0.58 and Ready at 0.64.
The kubelet asks for its pods at 1.39 (step 5) and starts them at 1.72, because it looks every 0.3 s whether the volumes
of a pod are there (upstream constants). nginx runs at 2.6 and CoreDNS at 2.9. Not kept or not tried:

- The image of the node in parts, as for pods (`parts` of a mirror): a start reads 45 of the 52 MB of its programs, so there
  is little to leave out. 50 Mbit/s and 30 ms, cloud machine, 2 rounds, medians, node Ready and CoreDNS Ready: whole
  19.6 and 28.6 s, whole with gzip, which parts need, 22.4 and 31.6 s, in parts 21.6 and 31.9 s, in parts with the learned
  list of the first ones 19.1 and 28.5 s.
- A proxy for the socket of containerd, so that the kubelet can start before it: every call of the kubelet would cost more.

M4, headless Chrome 159, a node with 4 CPUs, medians, wall time / CPU time of all processes of the browser. "No polls" has
the event of containerd, the `subnet.env` of the agent, and its watch instead of a poll:

| | before (8 rounds) | no polls (6) | all of it (6) |
| --- | --- | --- | --- |
| node Ready | 7.7 / 13.2 s | 3.9 / 9.9 s | 1.3 / 4.8 s |
| nginx that starts right then answers | | 5.2 / 14.0 s | 3.3 / 12.0 s |
| CoreDNS Ready | 8.6 / 13.6 s | 6.0 / 14.5 s | 4.0 / 13.0 s |
| second visit, node Ready | | 3.1 / 6.7 s | 1.0 / 3.1 s |
| second visit, nginx answers | | 4.2 / 9.7 s | 2.9 / 8.4 s |
| 50 Mbit/s and 30 ms (4 rounds), node Ready | | 21.3 / 13.8 s | 9.1 / 5.7 s |
| nginx answers | | 38.3 / 24.2 s | 26.7 / 17.2 s |
| CoreDNS Ready | | 40.9 / 25.8 s | 28.0 / 18.7 s |

**crun starts the containers** (2026-12-27), as in CRI-O, and runc only on nodes in Docker. runc is a Go program of
8 MB, and a container takes four starts of it (`create`, `init` in the container, `start`, `delete`). On the cloud
machine, a start of such a program takes 13 ms before it does anything, one of crun 3 to 5 ms, and `run` of a small
container went from 110 to 35 ms. 23 checks of what pods see gave the same with both (user, capabilities, seccomp, user namespaces,
limits, OOM, resize, mounts, probes, hooks, exec, attach, `kubectl debug`), except:

- the text of errors: `executable file 'nope' not found in $PATH: No such file or directory`, without `exec: "nope":`;
- `/` comes after `/proc` and `/sys` in `/proc/self/mountinfo`, the masked files are read-only, and there is `/dev/core`.

| M4, Chrome 159, medians, time / CPU of Chrome | runc | crun |
| --- | --- | --- |
| busybox pod on a warm node, until Ready (40 pods) | 647 / 566 ms | 526 / 445 ms |
| `kubectl exec` (40) | 73 / 104 ms | 61 / 90 ms |
| `join --here` until all pods of the node are Ready (6) | 4.0 / 13.1 s | 4.0 / 12.3 s |

The node is not Ready sooner, and the first nginx pod does not answer sooner.

**CRI-O instead of containerd, and a shim in Rust** (2026-12-27): measured, both not kept. CRI-O 1.37.5 against
containerd, both with the images in the memory of the node, and the node as it is, with the images from the page,
against the same with the shim that the containerd project has in Rust (`containerd-runc-shim` 0.3.0):

| M4, Chrome 159, medians of 6 rounds, time / CPU of Chrome | containerd | CRI-O | as it is | Rust shim |
| --- | --- | --- | --- | --- |
| node Ready | 1.3 / 5.4 s | 1.7 / 8.1 s | 1.2 / 4.7 s | 1.2 / 4.7 s |
| nginx that starts right then answers | 5.8 / 18.8 s | 7.6 / 29.7 s | 3.0 / 11.1 s | 3.0 / 10.9 s |
| busybox pod on a warm node, until Ready | 515 / 561 ms | 485 / 481 ms | 564 / 627 ms | 514 / 501 ms |
| `kubectl exec` | 41 / 76 ms | 29 / 50 ms | 38 / 74 ms | 36 / 59 ms |
| 6 nginx pods at once | 1326 / 2567 ms | 1277 / 2121 ms | 1338 / 2603 ms | 1301 / 2446 ms |
| memory used in the node | 647 MiB | 617 MiB | 211 MiB | 172 MiB |

- CRI-O unpacks every layer twice (70 % of its CPU time in the first 20 s is gzip), and it would need a way of its
  own to the images of the page. It tries TLS on every port first, so the page would have to refuse that on port 80 at
  once. With its pod events (`enable_pod_events`), the kubelet of 1.38 starts init containers again that have ended.
- The Rust shim cannot run pods with `hostUsers: false` (it switches `idmap` off on purpose). And when a container does
  not start, the reason is lost: crun writes its log as JSON over several lines, the shim reads it line by line, and
  the event says `unable to parse log msg: EOF while parsing an object`. Try it again when a newer version does both.

**An idle node** (2026-12-27) with 4 CPUs takes ~200 ms of CPU per second on an M4: its programs look for changes all
the time. On a cloud machine, in ms of guest time per second: kubelet 61, containerd 31, the agent 18, flanneld and
CoreDNS 5 each, ~1000 context switches. containerd asked every container for its CPU time every second, and the agent
for the size of every layer every 10 seconds. With 10 and 60 seconds (`stats_collect_period`, twice in
`node/agent/main.go`) the browser takes 17 % less on an M4, 152 -> 126 ms. Compare two nodes side by side in the same
windows (9 of 20 s): one after the other, the same node takes 160 to 240 ms. Not kept (cloud machine):

- `GOGC=400` for the kubelet and containerd: 187 -> 189 ms, and the node is not Ready sooner (200 and 400, 4 rounds).
- All programs on one CPU: 192 -> 186 ms, noise.
- Timers that may be 4 ms late (`PR_SET_TIMERSLACK`), so that they fire together: 7 % less, but every process
  inherits it, and so the pods.

**The images come from the store of the page** (2026-12-27, `node/agent/snapshots.go`, `web/src/nodeimages.js`).
containerd unpacked every image into its tmpfs, also a layer that the page had for its own pods. Now the
agent is the snapshotter of containerd (a proxy plugin, as stargz and nydus are). Before containerd
downloads a layer, it prepares a snapshot for it, and the agent asks the page
(`http://node-image.tabernetes/layers/<digest>`). The page pulls the image into its store as for a tab pod, in
parts if the mirror has an index, and containerd hears that the snapshot is there. The root of a container
is an overlay: one mount of tabfs with all layers of the image (`share` in `api/machine.mjs` gives its
number, `mount -t tabfs -o index=<n>`) and a directory in the tmpfs. When the page cannot get a layer (no room
in the storage, or an older page), containerd downloads it into the tmpfs, as before.

M4, headless Chrome 159, a node with 4 CPUs, medians of 6 rounds in turns, of 3 for the slow link (50 Mbit/s and 30 ms;
with the fix for parts of an image that share the link). Wall time / CPU time of all processes of the browser:

| | images in the memory of the node | from the store of the page | in parts |
| --- | --- | --- | --- |
| node Ready | 7.65 / 14.8 s | 7.76 / 13.0 s | |
| nginx answers, its image is in the page | 3.48 / 4.08 s | 1.09 / 1.55 s | |
| httpd after it | 1.51 / 1.61 s | 0.89 / 1.07 s | |
| nginx over the slow link | 13.5 / 7.5 s | 11.6 / 5.4 s | 4.5 / 3.3 s |
| httpd after it | 4.3 / 2.5 s | 3.8 / 2.0 s | 3.1 / 2.4 s |
| memory of the browser | 2368 MiB | 1823 MiB | 1868 MiB |
| free in the node, with both pods | 2777 MiB | 3306 MiB | |

- It needs `v7.4.0-tabernetes-wasm.8` or a kernel of 7.3. Before, a signal ended the access of the kernel to a
  page of a file that was not there yet, and `runc`, whose runtime interrupts its threads with signals, was killed in
  its `execve()` (exit code 139, 5 of 10 starts of a node). And tabfs learned extended attributes, the
  capabilities of files (CoreDNS has one for port 53) and mounts with other owners.
- containerd mounts the layers of a pod with a user namespace with other owners, and takes all mounts in
  the directory above along. So every mount of tabfs has a directory of its own.
- Nobody checks `rootfs.diff_ids`, see the comment in `snapshots.go`.
- A private window has little storage: Chrome gives an origin 5 to 7 % of the memory of the computer there, and
  `navigator.storage.estimate()` says 10 GiB. The layers of the node image take 650 MB of it.

**A start that took 100 s** instead of 8 (2026-12-27): 5 of 26 with 4 CPUs on an M4 (54 to 102 s), 1 of 36
on a cloud machine; with the fix 0 of 60. The first rule of the kubelet with `-m conntrack` makes conntrack
look at the packets, while the kubelet already has a connection to the kube-apiserver. When the next two
packets of it come in one batch, each gets an entry of its own, and Linux drops the second one
(`nf_ct_resolve_clash`, column `insert_failed` of `/proc/net/stat/nf_conntrack`). A real server sends it
again, `tcpip.mjs` did not: the kubelet waited 47 s for its certificate, until HTTP/2 gave the connection
up, and then up to 45 s in the back-off of its informers. One CPU does the same when two packets come
together. Besides sending again, a node now takes its packets one by one (`net.core.gro_normal_batch=1` in
`web/src/vmnode.js`), so that this one is not lost: no difference for 64 MiB to a program (Node.js, 5
rounds, 813 -> 910 MB/s with one CPU, 823 -> 816 with 4).

**Alpine instead of Debian** (2026-12-25): the system part of the image is ~6 instead of 26 MB, so the
node starts after 55 instead of 75 MB. containerd is its static build, everything else that we
download is static anyway, and pasta builds with musl. Same setup, two alternating rounds: node
Ready 42.1 / 38.2 -> 35.9 / 33.7 s.

### Popular images (2026-12-25)

The table of the images that were tried is in the [readme](README.md#what-runs).

The programs of the last three rows need 5 to more than 40 billion instructions, nearly all of
them in user mode: the JVM servers and the Go compiler run at ~130-170 million instructions
per second (code that changes the page every ~19 instructions).

What did not work at first, and why:

- An image with a `USER` that is not root (`nginx-unprivileged`, Kong): `/dev/stderr` was not
  its file. init gives the user of a container its stdin, stdout and stderr, like runc, and
  the groups of `/etc/group`, like containerd. This was wrong in the pods of v86 too.
- Varnish: port 80 without root. containerd sets `ip_unprivileged_port_start=0`, the kubelet
  `vm.overcommit_memory=1`; init does both now, and the limits of a node (`set_limits`).
- Redis needs `/proc/self/smaps`, the entrypoint of MariaDB `/proc/self/cgroup`,
  Elasticsearch `/proc/self/coredump_filter`, CockroachDB a `/proc/diskstats` with a line in it.
- Ghost: the index of a layer was larger than the largest block of the kernel (4 MiB, now 32).
- Haskell: file data behind the first 2 GiB of a layer. The offset comes to JavaScript as two
  i32, and the low one is negative there.
