# AGENTS.md of vm

Notes for agents and humans who change the kernel of the pods, its hosts, init or the runtime
API: the design in detail, what was tried and dropped, and the pitfalls. How to measure and all results are in
[BENCH.md](BENCH.md).
[The VM](../docs/The%20VM.md) says what this is and how to build and run it; the rules of the
repository are in the [AGENTS.md](../AGENTS.md) at its root. Read the part that you are about to
change or measure before you start, and add what you learn to it in the same pull request.

Before, a pod was a whole PC in [v86](https://github.com/jkroepke/v86): an emulated i386 CPU
ran an i386 kernel, and that kernel ran the programs of a `linux/386` image. "v86" and "pod
VM" are that runtime, in tabernetes v1.28. "Wasm kernel, i386" is the first version of this one
(wasm32, the i386 ABI, v86 as the CPU of user mode), which is only in the history of both repositories.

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
  dies is not flushed page by page (`tlb_flush`: only without `mm_users`, because the
  generic code sets `fullmm` for two overlapping unmaps of a living process as well).
  Code is invalidated like on arm64: `set_ptes` tells the CPU about an executable page once (`PG_arch_1`). The kernel is not mapped in the
  page tables: physical addresses are addresses of the linear memory (`PAGE_OFFSET` 0),
  `vmalloc` is `kmalloc` (`CONFIG_VMALLOC_FLAT`), and `copy_from_user` and friends walk
  the page tables in software and call `handle_mm_fault` where the entry does not allow
  the access (`arch/wasm/mm/uaccess.c`).
- **One memory, two modules.** `a64-cpu.wasm` has its statics below 16 MiB
  (`A64_CPU_END`); the kernel image is linked there (at 64 MiB for
  [several CPUs](#several-cpus-2026-12-26), each of which has such a part); the RAM is the linear memory from 0,
  and the kernel reserves what is below the end of its image. Behind the RAM are 32 MiB that
  the kernel does not know: there the CPU keeps the instructions that it decoded
  (`a64_tables()`, called by `host/kernel.ts`). Only what is written takes memory.
- **A stack of the engine per task.** `__switch_to` calls one import that suspends
  (JavaScript Promise Integration); the host resumes the stack of the next task or starts
  a new one in the export `wasm_task_entry`. Only `switch_to`, `idle` and `yield` suspend.
  The engine keeps a suspended stack for good, also when nothing can resume it anymore. So `task_free` rejects the
  promise of a stack that waits: a thread that changed its CPU left one of 984 KiB (addresses) behind (2026-12-28).
- **User mode is a loop** (`wasm_user_loop` in `arch/wasm/kernel/traps.c`):
  `a64_run(regs, budget)`, handle the event (system call, fault, undefined instruction,
  `brk`, step), signals, rescheduling. A slice is 100000 instructions; then the clock
  and the interrupts are polled. Every 5 ms the host gets a turn of its event loop (a
  MessageChannel, not `setTimeout`). A system call counts as 500 instructions, but some take milliseconds. So since
  2026-12-28 the clock ends a slice, too, and gives the host its turn, also inside a long call (`cond_resched()`): with
  two `cp` of 100 MB, network and terminal waited up to 172 ms before.
- **Interrupts are polled.** The host sets bits of `wasm_irq_pending`; the kernel looks at
  them at the end of a slice, in the idle task, in `cpu_relax()`, where interrupts are enabled, and in
  `need_resched()` and `cond_resched()`. A loop in the kernel that has none of these holds the CPU until it ends, and
  soon the others: one read of 1 GiB from `/dev/urandom` did it for 2.2 s until 2026-12-28. The clock is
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

## Numbers that decided something

All of them are in [BENCH.md](BENCH.md).

- What enters the kernel is 5-10 times faster than in the pod VM of v86 (`getpid` 134 instead of 1235 ns), because
  only the programs are emulated.
- The kernel boots in ~20 ms. The first boot of a process takes ~50 ms more, in which V8 compiles the functions of the
  boot at their first call. So a tab compiles the kernel once and posts the Module to the worker of every pod.
- The initcalls (21 ms with `initcall_debug`, most of it the printing) and the profile of the kernel are flat: nothing
  to cut there is worth a change of the kernel.
- JSPI is cheap: 0.18 us to suspend and resume a stack, 2.2 us for a new one. The stack of a task that exits is
  unwound (`host.switch_last`, 7.9 us).

## A snapshot of the booted kernel

A boot is ~20 ms of kernel code plus the compiles of the engine at the first call of every
function, and the init of a pod comes on top. A snapshot
starts a pod where its init waits. The memory is easy; the stacks are not: a task that
does not run is suspended in `host.switch_to` on a stack of the engine, which cannot be
saved. `arch/wasm/kernel/snapshot.c` and `host/kernel.ts` (`onSnapshot`, `snapshot`) do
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

The kernel is flat and small: 2 to 6 % of the time of Python, npm and PostgreSQL, 10 % of an nginx start, 19 % of mongod
([BENCH.md](BENCH.md)). What a pod start costs is user code in the CPU, then the file system and JavaScript around it.
An idle kernel wakes up twice per second.

Steps:

- **The vdso** (above). One million calls, Node.js 24 on the M1, a static glibc program,
  system call -> vdso: `clock_gettime(CLOCK_MONOTONIC)` 222 -> 198 ns, `gettimeofday`
  233 -> 190 ns, `CLOCK_MONOTONIC_COARSE` 96 -> 64 ns; `getppid` is 104 ns. Reading the
  clock is the cost on both ways: `MRS CNTVCT_EL0` and `ktime_get()` are a call of
  `performance.now()` in the host, ~120 ns in Node.js. Since 2026-12-28 the host keeps the object `performance` in a constant:
  in headless Chromium, to get it from the global object took half of the time of a read (170 -> 82 ns, in Node.js 68 -> 53).
  A cheaper precise clock would have to come from the CPU or the host. Pod starts did not change (M1, 3 alternating runs, first /
  later pod: nginx 180 / 124 -> 181 / 123 ms, busybox tools 201 / 130 -> 199 / 134 ms).
  `test/user/ktest.c` checks every clock against its system call (the vdso before and after
  it), `clock_getres`, `gettimeofday`, three threads and a child.
- **ethtool for `eth0`** (`wasm_net`: driver name, link, six counters): mongod warned at
  every start that it cannot get the driver information of the interface.

`vmlinux.wasm` is 4.23 MB (1.53 MB gzip; before the end of 2026-12-28 4.72 and 1.70 MB, 5.24 and 1.90 MB with 9p, netfs, erofs, overlayfs
and the block layer). Most of the code is networking (`net/ipv4`, `net/core` and `net/ipv6`
1.3 MB), `fs`, `mm`, `lib` and `kernel` are 0.2-0.4 MB each, `arch/wasm` 17 KiB, the names
of the functions 0.4 MB. `WebAssembly.compile` of it takes ~20 ms (Node.js 24: the functions
are compiled at their first call), so its size is a matter of the download only.
`strip.mjs` drops the names from the copy in `dist/vm` (1.53 -> 1.41 MB gzip; the kernel of a
node with its CPUs has 2.51 MB then); `vm/dist` keeps them, because a profile needs them.

`link.sh` of the kernel takes out the functions that nothing calls (`--remove-unused-module-elements`
of Binaryen, since `wasm.16`): 2864 of 13314 in the kernel of a pod. The code of the others is the same as
before, so it cost nothing on the M4 (Chrome 159, 16 alternating rounds: first nginx pod 322 ms, +4 +- 4 ms;
CPU time up to 3 s after the prompt 5400 ms, -21 +- 20 ms).

The log of the kernel of a pod has 16 KB since `wasm.17` (`CONFIG_LOG_BUF_SHIFT=14`): the boot has 55 lines and
fills 4 KB, so nine later messages pushed its start out of `dmesg`; now it takes 197. It costs 54 KiB of memory per pod
(the text and 512 descriptors) and 0.2 KB of the download.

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
- **Other builds of the same kernel** (2026-12-25): clang `-O3`, `wasm-opt -O3`, a profile of clang, and the profile
  with `-hot-cold-split`. The best one saves 4-12 % of the time in the kernel, but no pod starts sooner (first nginx
  pod 533 -> 539 ms), the module grows from 4.74 to 5.26 MB, and a profile has to be recorded again for every
  kernel.
- **Small waits** (2026-12-31, cloud):
  - Waits of less than a millisecond for the CPUs after the first (`wasm_timer_sleep_ms` rounds up). A CPU has 30 to
    55 waits of up to 1 ms in the 12 to 17 s of PostgreSQL and of WordPress, of 500 waits in all: at most 0.4 % of
    the time, for a change of the kernel. Not counted in a node.
  - An exec whose client went away: init looks at its socket until the process has ended, which is 2 rounds of the loop.
  - Two containers of a pod that pull the same image share its pull: nothing (1156 and 1161 ms, 6 rounds, Chromium).
    The second one waits for the lock of each layer and finds it, so no layer comes twice.
  - The worker of a pod with several CPUs starts before its kernel is compiled, on a page that is isolated itself: at most
    the 65 ms that the kernel takes, of 1030 ms of the first such pod. The blog has the frame, which does it already.
- **`wasm-opt` only in releases** (2026-12-28, Binaryen 134, v2.3.0): kernels with `-O2`, CPU
  with `-O3`, without names: gzip 1.69 -> 1.37 MB, the kernel of a node 2.86 -> 2.41, the CPU 132
  -> 123 KB, 75 s more in CI. All tests pass, but on the M4 (Chrome 159, the real page, 12
  alternating rounds) the first nginx pod takes 928 -> 948 ms of CPU, more in 11 of 12 rounds, at
  the same wall time (325 -> 324 ms). 0.2 MB beyond `strip.mjs` are not worth that. The first
  module of the control plane through `-O2` takes 5.6 minutes, and its download stays 14.36 MB.
- **A newer clang for the kernel** (2026-12-28, kernel of `v7.3.11-tabernetes-wasm.16`; speed in Node.js 26 in the cloud,
  not on the M4). It stays at LLVM 20: 22.1.8, 23.1.8 and a snapshot of 24 build it and pass the tests of the pods, but
  the code grows by 7 % (gzip without names 1.41 -> 1.45 MB). 23 builds as fast as 20, and an nginx start takes the same
  time (116 ms); `mmap` + `munmap` takes 1515 -> 1614 ns. The kernel of a node was only built (20 and 23), not run. Why:
  the kernel has `-fno-strict-overflow`, which stands for `-fwrapv-pointer` too. LLVM 20 still marks the address of a
  struct field as one that does not overflow, newer ones do not, so its offset is an `i64.add` of its own and not a part
  of the load. If LLVM 20 has to go: `wasm-opt --low-memory-unused --optimize-added-constants` before the lowering in
  `link.sh` takes 4 s and brings most of it back (1.43 MB, 1546 ns), and assumes only that nothing uses the first KiB.
  `-fno-wrapv-pointer` makes it smaller than today (1.40 MB, 1506 ns), but lets clang drop checks for an overflow of
  pointers, which upstream does not want.
- **A patched wasm-ld with linker scripts** (2026-12-29): not taken. `sections.h` does that with the stock linker, and
  the other thing such patches repair, weak functions with another prototype than the real one, does not occur: no kernel
  has a `signature_mismatch` stub. We would have to build LLVM ourselves, and nothing in it makes the code smaller.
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
- **`uncaught exception` in Firefox when the worker of a pod ends** (`terminate()`, 2026-12-29, Firefox 162): the worker
  stops anywhere, and Firefox reports each promise that was rejected and had no handler by then. `Object { dead }` was
  ours: `.then(taskEntry).catch(fail)` gives the promise of a task its handler a microtask late, and the next task runs
  before that. `undefined` is Firefox: a function of `WebAssembly.promising` was in its first run, up to its first
  suspension, so nobody has its promise yet (20 of 20 with an endless loop of Wasm and nothing else). The page gets no
  event of either, only the console and the `pageerror` of a test shows them; `e2e/tab.cjs` leaves out the second one.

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
| `fs/tabfs` | `host/tabfs.ts` | all file systems of a pod: the metadata is in the kernel, file data goes straight into the pages of the page cache (its own section below) |
| `drivers/net/wasm_net.c` (`eth0`) | `host/net.ts` | transmit is one call with the fragments of the skb, checksum offload and TSO; receive through IRQ 3 and NAPI, a segment of TCP of up to 64 KiB in one packet, whatever the MTU is |
| `drivers/tty/hvc/hvc_wasm_pod.c` (`/dev/hvc1`) | `host/podline.ts` | the control line of `init/init.c` |
| `drivers/crypto/wasm_gcm.c` | `host/gcm.ts` | AES-GCM by Web Crypto, for kernel TLS ("Kernel TLS" below) |

The other end of the network card is `host/tcpip.ts`: ARP, DNS, ICMP and TCP for one pod in
JavaScript, made from the network adapter of v86. `host/http.ts` makes a `fetch()` of what
the pod sends to port 80 of a host outside. The page decides about the rest with hooks:
`claimTCP` (a connection of the pod to a pod IP or a Service), `claimFlow` (the first packet of
a UDP flow, or a ping), `resolveDNS`, and `connect()` for a connection into the pod. The link
loses nothing: a frame that the kernel has no memory for stays in the queue of `net.ts`, and a
writer with a lot of data waits for `room()`. But the kernel may drop a packet that it took: for a
rule of its firewall, for a program that is late with `accept()`, or in conntrack ("A start that
took 100 s" below). So `tcpip.ts` sends again what the pod does not acknowledge, after 0.5 s and
then twice as long each time, and gives the pod up after two minutes.

What goes to another pod ends nowhere in JavaScript: the page answers a claim with
`forward(ip, port, link)`, and from the first packet on the kernels of the two pods talk to
each other. `host/flows.ts` does what the netfilter of a node does in between: it remembers
the flow, writes the address of the endpoint into the packets and the address of the Service
into the answers (also into the packet that an ICMP error quotes), takes another source port
when two flows would look the same to the server, and forgets a flow with the timeouts of
nf_conntrack. A link is a function that takes frames, a `MessagePort` between two workers in
the page. TCP brings its own flow control: what is on the way is the receive window. UDP has
none, so a pod that does not read loses datagrams after 1000 frames (`netdev_max_backlog`).
The kernel cuts a datagram that is larger than the MTU into fragments; `tcpip.ts` puts them
together, and the other kernel takes the whole one.

The MTU stays 1500, as `ip addr` shows it with a real network plugin, although both
directions carry up to 64 KiB per packet (`segment` in `tcpip.ts`): 619 MB/s from the host to a pod, against 328 MB/s
with packets of the MTU and 650 MB/s with an MTU of 65000.

### Network: large transfers (2026-12-25)

What a large transfer between two pods cost was not the kernels but what is around a packet
(CPU profiles of both workers, headless Chromium, 1 GiB from the page cache of nginx to `curl`):

- **A message per packet.** Each one costs both threads ~40 us, more than a kernel needs for a
  packet of 64 KiB, and sender and receiver took turns: a packet, its acknowledgement, the
  next packet. A device now gets `defer(fn)` from `boot()`: fn runs when the kernel gives its
  thread away (`idle`, `yield`), or 0.2 ms later while it stays busy (the kernel reads the
  clock all the time, and that looks at it). The page uses it to send the packets of one run
  as one message (`link` in `ctab/podworker.ts` of tabernetes), but only in a large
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
  has the limits of a node with a few GiB (6 MB and 4 MB, `sysctls` in `init/init.c`): they are
  limits, a socket takes the memory only while data waits. In one session ~780 -> ~900 MB/s; the limit of the receiver is what counts.

Together, a transfer through a Service went from 529 to 1034 MB/s, one to a pod IP from 676 to 1226 MB/s. Between the
pods of two tabs it gains little (308 -> 377 MB/s): they are two renderer processes, and the browser copies the bytes
between them. Now the receiver is the limit: its worker is busy all the time.

Not worth it (2026-12-30, Node.js, cloud): remembering the last flow, to save the string that is its key (`flows.ts`). A lookup takes 0.18 us,
that is 0.3 % of a core at 1226 MB/s and about as much with 2000 small requests per second.

Tried and dropped: every packet waits for the end of the run (small requests +10 %); only a
lone first packet of a run goes at once (the same); one timer for the idle task that stays
instead of one per wait (no difference); reno instead of cubic (none). A `SharedArrayBuffer`
between the workers needs a cross-origin isolated page, which GitHub Pages cannot be. BIG TCP
(packets above 64 KiB) is out with the decision for 64 KiB.

### Network: bugs of the driver and its host (2026-12-28)

From a bug hunt in `wasm_net.c`, `net.ts`, `tcpip.ts` and `router.ts`. Rules that came out of it:

- **Checksums between two kernels are not there.** `net.ts` does not compute what the sender leaves out.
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
400 random connections between `tcpip.ts` and the kernel (0 to 5 % of the packets lost, one CPU and four): no wrong
byte, no hang. `head -c` and `wc -c` of busybox read byte by byte and look like a slow network (1 s for 16
MiB): use `dd bs=64k`.

### Kernel TLS (2026-12-30)

A program with OpenSSL that turns `KTLS` on gives its connections to `net/tls` of the kernel, and
`wasm_gcm.c` gives the records to Web Crypto. For users: "Faster HTTPS" in
[Pod network](../docs/Pod%20Network.md); numbers: "Kernel TLS" in [BENCH.md](BENCH.md).

- **Why the kernel, and not the CPU**: Web Crypto takes whole messages and answers later. The CPU sees
  single AES instructions, and to know the functions of OpenSSL we would have to follow its versions. The
  kernel has whole records and can wait. So only programs that turn kernel TLS on gain.
- The driver is asynchronous: `gcm_crypt` copies the message, the promise writes the answer into the memory of the
  kernel and raises IRQ 7, and `gcm_done` tells which requests are done. The memory cannot go away in between:
  `net/tls` waits for its requests before it frees anything.
- **Shorter messages than 2 KiB** (`wasm_gcm.min`, also in `/sys/module/wasm_gcm/parameters`) stay in the kernel, as do
  AES-192 (Chrome has none) and what the host refuses. Without a secure context there is no Web Crypto and
  no driver, and the AES code of the kernel does all.
- **An answer needs a turn of the event loop.** While requests are on the way (`wasm_host_owes`), a program that keeps the
  CPU busy gives one every 500 us, not every 5 ms: nginx waits for each record of an answer that it writes, and 8 MB took
  2.6 s beside an endless loop in Firefox, now 0.65 s. In Chrome the promise is done in a microtask, so one CPU never had
  this. Not the task that asked itself (`wasm_host_asker`): the extra turns cost a lone nginx 4 % with a large file on the M4. A turn in Node.js is `setImmediate`, because Node.js handles up to 1000 messages of a `MessageChannel` first, and
  the answers came after 5 s.
- `test/tls.test.mjs`: nginx sends and receives, also beside a busy program. Of the self-tests of the kernel,
  `CONFIG_CRYPTO_SELFTESTS_FULL` with `wasm_gcm.min=1` tests the driver, and `tools/testing/selftests/net/tls.c` tests
  `net/tls`. One of its tests fails with `min=1` (`12_aes_gcm.bad_in_large_read`): after a forged record
  `recv()` drops the good ones before it, as with every asynchronous cipher.

### The start of a pod

Numbers against v86 and the traces are in [BENCH.md](BENCH.md#start-of-a-pod): with the JIT, the first nginx pod took 183
instead of 270 ms on an M1, a later one 125 instead of 237 ms.

- **Measure with a profile on disk** (`PROFILE=1`): OPFS of an incognito context, what Playwright opens by default, is in
  memory and a read with a sync access handle takes ~1 ms there.
- **File data has to be there at once.** With Blobs instead of `readInto`, every read completes through the interrupt
  and the pod is idle ~320 times: nginx 374 -> 643 ms. Firefox has no shared sync access handles, so the first pod with a
  layer takes the one handle of its file and later pods read Blobs (`openData` in `api/layers.ts`). `FileReaderSync` is
  no way out: 1.7 ms per read there.
- **The interpreter is small in instructions and large in time**: 9-12 ns per instruction, about 2 ns in a module.
- **V8 compiles on the thread of the pod**: a JIT module costs ~0.35 ms when it is made and ~1 ms at its first call. So a
  worker of the tab does both for all pods: "Another thread compiles" in `cpu/AGENTS.md`. TurboFan then takes a third of
  the CPU of a start on other threads, which does not slow the pod while cores are free.
- **`warm` starts a pod of its own** in a child (`warm_pod` in `init.c`; `exercise` gives its machine a root with init as
  the program), and its program makes the system calls of a server (`warm_calls`). So the first nginx pod compiles 68
  functions of the kernel instead of 533 (3.7 instead of 24 ms). What is left needs a program with a dynamic linker or
  a connection from outside.
- Do not judge a change of 50 ms by 8 rounds of the real page: one round of a pod there varies by ~45 ms.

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

`fs/tabfs` of the kernel and `host/tabfs.ts`. A kernel that lives in the memory of its host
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

Against 9p, an nginx start makes 156 calls of the host instead of 908, and `cat` of every file of the Debian image takes
578 instead of 1276 ms ([BENCH.md](BENCH.md#files)).

In the page (`ctab/podworker.ts`):

- **The index of a layer is a file of the image store** (`<digest>.tabfs` beside the tar
  and its JSON index, `api/layers.ts`): written at the pull (in the layer worker; the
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
  (`api/volume.ts`, next section): at every `syncfs` of the mount (init does one every 3 s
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
  `host/tabfs.ts`), so that two such names stay two.

### Volumes and written pages (2026-12-25)

What a pod reads and writes on tabfs runs at the speed of memory: 128 MiB written in 81 ms and read back in 48 ms. OPFS
itself is not a cost in Chromium (a write of 4 KiB: 9 us, a flush: ~30 ms). Two things were:

- **A persistent volume was a copy in memory.** The worker read every file of the volume
  into one blob at the start of the pod, written pages lived in the store in memory, and
  a changed file went to OPFS whole, every 3 s. Now a volume is three files of OPFS
  (`api/volume.ts`, opened by `ctab/volumes.ts`): `data` is slots of one page, and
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

A file of 400 MiB on a volume ([BENCH.md](BENCH.md#files)): the memory of the browser grows by 250-330 instead of 1055
MiB, and the next pod with the volume starts after 0.2 instead of up to 2.7 s.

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

**A sync of a volume that nobody changed** (2026-12-30, Node.js, cloud, ms of CPU, one every 3 s): 0.8 with 100 files, 2.4 with
1000, 18 with 10000, so below 0.1 % of a core for a database. Not worth a counter of changes in the kernel, where a change that it
misses (`mmap`, metadata) would be lost data. Nor the holes of large files (2026-12-31): the index of a volume with a
hole of 1 GiB takes 2.6 ms to write, with 1 GiB of data 3.5, and only after a change. The garbage collection of images
could read fewer files (45 -> 18 ms for 60 layers), but it runs only after a pull, in the background.

Not done: a store in OPFS for the written pages of other mounts (the root of a pod, an
emptyDir), which would take a write-heavy pod out of the memory of the tab;
`sync_file_range` (PostgreSQL) still starts a writeback into the store in memory.

## The runtime API

What it is and an example are in the [wiki](../docs/The%20VM.md#the-runtime-api). The rules behind it:

- **Two ways in.** `machine.ts` is the machine as function calls in the worker of the kernel:
  tabernetes uses it, so the API adds no message to a pod. `index.ts` is the same for a page,
  over messages to `worker.ts`.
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
  ([why](cpu/AGENTS.md#another-thread-compiles-2026-12-27)): `spawnCompiler` of `machine.ts` is the way to it, and
  `boot()` of `index.ts` starts it when `worker` is a function. A machine works without it.

The page as the reader costs little: 256 MiB of output come at 139-169 MiB/s, in the worker at 172-206 MiB/s. The pods of
tabernetes did not get slower with the API ([BENCH.md](BENCH.md#runtime-api)).

`test/browser/api.cjs` checks the API of the page, `check.cjs` the pods on top of it.

## Several CPUs (2026-12-26)

The kernel of [a real node](#a-real-node-2026-12-25) runs on several CPUs: Linux with `CONFIG_SMP`. A pod
gets it with a CPU limit of 2 or more (`podCPUs` in `k8s/tabernetes/resize.go`). All others keep the kernel for
one: the start of nginx, Node.js or PostgreSQL is one thread after the other, every CPU starts with cold code,
and the frame below has to come first ("Numbers"). What the kernel does differently is in
`tabernetes/README.md` of `jkroepke/linux`, "Several CPUs", what the emulator does in
[`cpu/AGENTS.md`](cpu/AGENTS.md#several-cpus-2026-12-26).

- **A worker per CPU**, with an instance of the kernel and one of the emulator, all in one shared memory
  (`host/kernelworker.ts`; `smp` of `boot` and `new Machine`). CPU 0 is in the worker of the machine and has
  the devices. A call of another CPU for one waits in a box until CPU 0 has run it (`serve` in
  `host/kernel.ts`). Arguments that are i64 are a BigInt there.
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
  apart by some 5 us only: a program that moves would see the time go back. Each CPU asks CPU 0 before
  the kernel starts (`clockSkew`). On a busy computer both threads may have the same core: 200 questions took 4 s
  then, and the clocks were up to 0.15 ms apart. So the threads sleep when an answer takes long, and ask until
  the time is known to 2 us (0.5 s at most).
- **CPU 0 looks for interrupts after the last call**, not only before it: the call of another CPU that it runs on
  its way to sleep may be a packet to which the page answers at once. Until 2026-12-27 that answer waited for
  the next timer: 11 of 50 transfers of 64 MiB to a pod had a pause of up to 0.5 s (Node.js, 4 CPUs), now none.
- **What costs nothing** (2026-12-30): new typed arrays for the box of each CPU in `serve`. A node had at most 300 calls per second at its
  start, and two arrays take 28 ns.
- **Any CPU may end the machine.** CPU 0 then has to give up its timers and what it waits for, else
  Node.js does not exit (`halt` in `host/kernel.ts`).
- **With little to do, all tasks run on CPU 0** (2027-01-01), because waking a worker costs more than most of them:
  "An idle node".
- **The memory of a node** is all that a Wasm memory can have, 4 GiB; its kernel takes it only when it needs
  it ("RAM on demand"). Its image starts at 128 MiB, behind eight CPUs of 16 MiB: with the same memory
  it has 112 MiB less than the kernel for one CPU, so `Machine` adds them (`modulesOf` in `api/machine.ts`).
  A node has all 4 GiB already, and loses them.
- **It has memory cgroups**, which the kernel of a pod has not: the OOM killer ends one process, as on a node.
  A task that is in the root cgroup counts as one of a container that is only a PID namespace, so
  that this kernel can run a pod too: then the container ends.

**In the page.** A browser gives several workers one memory only in a page that is cross-origin isolated.
That takes headers, which GitHub Pages does not send, and which would forbid the page around the
terminal much of what it has. `Document-Isolation-Policy` isolates one frame without a reload,
whatever the page around it is, and the service worker of `proxy` can send it (`ctab/isolated.ts`,
`isolated` in `web/proxy-sw.js`). What to know:

- Only Chrome and Edge have it, since 137. In Firefox and Safari (unless the page itself is isolated), in a
  page whose policy forbids the frame (`frame-src`), and without a service worker, a machine has one
  CPU (`severalWorker` in `ctab/vm.ts`). A pod has the kernel for one then, a node the same as elsewhere:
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
  another system (`atomics` in `ctab/isolated.ts`). `navigator.platform` is "Linux x86_64" in Chromium on
  every Linux, only `userAgentData` tells the architecture.

**Tests.** `CPUS=<n>` runs the kernel tests on the kernel of a node with n CPUs, `test/user/smptest.c` checks what
several CPUs share, `e2e/node.cjs` the node in the page. x86 hides mistakes in the order of memory,
because it keeps loads and stores in order: the runner of CI is an arm64 machine, a cloud machine mostly is
not. To test how the kernel uses the numbers of address spaces again, set `ASID_BITS` in
`arch/wasm/mm/tlb.c` to 4.

**Memory of `vmalloc`, and `process_vm_writev`** (PR 19 of the kernel fork, 2026-12-28). Memory of the flat `vmalloc`
has no refcount: it must not be mapped to user space or go to `free_pages()`. The rings of `tcpdump` did both when
no large block was free (128 MiB, full of cached files: 5 to 7 of 40 rings not mapped, 10 to 20 MiB lost). Large blocks can
still be missing, as the kernel has no compaction: `__GFP_RETRY_MAYFAIL` for the rings brought no more of them. And
`process_vm_writev` marks its pages as changed after the copy, too: with 4 CPUs, one that ran a page before its
copy kept the old code. Known and left: `wasm_sync_icache()` drops the code before it marks the page as clean, so
a CPU that decodes it in between, by another mapping, can keep old code.

**The kernel and this repository belong together**: the kernel of a node needs the host code, `smp.mjs`
and the emulator of its time. `test-vm` runs the tests on it with 4 CPUs and with one, so that
Renovate does not merge a release of the fork that does not fit. A change of what they share goes into both,
and the pin of the new release into the same pull request.

### Numbers

The tables are in [BENCH.md](BENCH.md#several-cpus). What they decided:

- **A node has 4 CPUs** unless somebody asks for more (`join --here --cpus 8`): four busy shells take 0.93 instead of
  3.45 s, and CoreDNS runs after 11.6 instead of 13.3 s. 8 CPUs cost 272 MiB more of the browser, and 6 brought next to
  nothing.
- **A pod without a limit has one**: with 4 CPUs, the first nginx pod of a tab takes 425 instead of 345 ms.
- Behind a pod with one CPU, the first one with several pays for the frame and cold code: 299 instead of 161 ms.
- An idle pod costs the same with one CPU and with four.
- A program that keeps one core busy gains nothing.
- **More CPUs than free cores cost a lot**: who waits for a lock or for another CPU keeps its core busy, and the one
  that it waits for may need that core. Since 2026-12-27 a wait that lasts gives the core back for 50 us at a time, in
  the kernel (`smp_cond_load_relaxed` in `asm/barrier.h` of the fork) and in the emulator (`nap`). 600 pipelines of a
  shell, wall time / CPU time, before -> after: one machine with 4 CPUs 0.84 / 2.5 -> 0.83 / 2.4 s, two at once 2.6 / 9.7
  -> 1.4 / 5.0 s, four at once 10.3 / 40.9 -> 3.4 / 13.2 s. The M4 with its 10 cores has some to spare: four pods with 4
  CPUs, 1200 pipelines in each at once, 485 / 4107 -> 480 / 4015 ms, everything else the same (Chrome, 6 rounds, medians).
  A test-and-set lock in place of the ticket lock of the kernel, as other guests of a hypervisor have it, brought
  nothing on top of that.
  The ticket lock is fair, so three or more CPUs in its row waited for each other's 50 us: four threads that take
  signals at once got 7,000 per second (2026-12-28; one thread 1 million). Since then an unlock wakes who sleeps
  (`asm/spinlock.h`), and a nap comes after 2000 looks instead of 1000: ~900,000, and four machines at once are as fast as
  before. Longer looks alone (20,000) were as good for the lock, but took 25 % more time with four machines at once.
- **A new process stays on the CPU of its parent while that may wait for it** (kernel wasm.22, 2027-01-01,
  `wasm_new_task_left` in `kernel/sched/sched.h` of the fork). It never ran, so its wait counted from 0, and an idle CPU
  that looked for work took it at once. Now one may take it when its parent does not run anymore, or after about 0.1 ms.
  fork and exec, M4, Chrome, 10 rounds, medians: 82.7 -> 71.5 us with 2 CPUs, 84.5 -> 71.3 with 4; two children side by
  side 8.07 -> 7.98 ms, shells the same. A fixed wait of 0.5 ms was as fast, but the second of two children started
  that much later.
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

**The boot** (#220; M4, headless Chrome, 6 rounds in turns, medians, 2026-12-29), from the first line of the kernel until
init: a node 74.5 -> 37.3 ms, a pod with 4 CPUs 22.3 -> 7.6 ms, and nginx in it answers after 204 instead of 223.5 ms. A
node is Ready after 1260 instead of 1269 ms: it waits for other things. No `sysctl.` argument belongs on the command line
of the kernel: it mounts `/proc` for them, and the unmount waits for all CPUs. These numbers include a kernel that starts
its CPUs side by side (`HOTPLUG_PARALLEL`), which was dropped: with it and #220, that step took 1.7 instead of 2.5 ms on a node
and 1.3 instead of 1.9 ms in a pod.

**Cache lines of 64 or 128 bytes** in the kernel (`L1_CACHE_SHIFT`, now 32 bytes) were measured in the same runs and
dropped. With 128 a node was Ready ~107 ms later than with 32, with 64 the 1200 pipelines of a shell took 186 instead of
176 ms (slower in all rounds).
Python, Node.js, Java, PostgreSQL and httpd gained nothing clear with either.

**A CPU that looks for work for a moment before it sleeps**, because it takes ~25 us to wake its worker, was measured and
dropped. It did so only if work had come that soon the last times, as the haltpoll governor of Linux (M4, headless Chrome
159, medians, 2026-12-29). For up to 0.1 ms (6 rounds in turns): 500 MB from `dd` to `cat` 183 -> 87 ms, but httpd took 7.7 %
and pgbench with 4 clients 4.7 % more CPU time in all rounds and were not clearly faster. For up to 0.04 ms (10 rounds): the pipe
204 -> 77 ms and httpd as before, but pgbench with 4 clients that write took 719 -> 872 ms of CPU, more in all rounds. Short
pipelines of a shell and a node gained nothing clear with either, nor did Python, Node.js and Java with the first. Why pgbench
pays for it is not known.

**Not done.** One CPU less than cores, for the shared worker and the compiler of the engine.

### The prototype (2026-12-25)

Two ways were built and measured for pods. In A only user code ran on several CPUs: Linux stayed on one, and
every system call and page fault went back to it. B is what the node has now, without its
later rules for moving tasks and without shared modules. B was faster in every case (four shell loops with 4 CPUs
1.98 against 2.41 s, [BENCH.md](BENCH.md#several-cpus)), so A is gone.
| go run | 104 | 84 | 77 | 62 | 72 |

Without shared memory every CPU has its own memory. A round trip between two workers is
~50 us, with a 4 KiB page ~60 us, and every system call and page fault would be one or more.
Threads of one process cannot work that way. Not built.

## In tabernetes

- The worker of a pod (`ctab/podworker.ts`) uses the [runtime API](#the-runtime-api) by
  function calls. Pull policies, the layout of ConfigMap volumes, exec and port-forward for
  the kubelet, the cluster network and the probes are above it.
- The page loads `vmlinux.wasm.zst` (`pack.mjs`, 1.16 MB; gzip 1.41), because no browser has zstd in
  `DecompressionStream` (Chrome 159). It has to compile the unpacked bytes, so the browser keeps no code of the
  kernel in its cache for the next visit.
  M4, Chrome 159, 20 alternating rounds against gzip: the first nginx pod takes as long (327 -> 330 ms), and the CPU
  time up to 3 s after the prompt is not higher, if the workers that unpack the control plane unpack the kernel too
  (`web/src/unpacker.ts`). A worker of its own cost ~40 ms more than that. The first pod of a third visit takes
  ~15 ms more CPU time.
- The tab compiles `vmlinux.wasm` and `a64-cpu.wasm` once and posts the Modules with the
  start message of every pod. A pod boots the kernel (no saved state). The worker of the
  first pod is made at the prompt and runs `warm` of init in a kernel that is thrown away
  (a page is compiled there after 10000 instructions). `warm` runs a program and starts a pod of its own, so that the
  first pod finds the code of both compiled ("The start of a pod"). One worker compiles the hot code of all
  pods (`compileWorker` in `ctab/vm.ts`).
- Without JSPI no pod starts, and its event says which browser it needs
  (`unsupported` in `ctab/vm.ts`).
- `vm.halt()` of `host/kernel.ts` ends a kernel: no call of the host returns anymore.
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
- Against v86 in the real page ([BENCH.md](BENCH.md#pods-in-the-page)): the first pod of a fresh visitor 4313 -> 1990 ms,
  ~41 instead of ~61 MiB per further nginx pod, and an idle pod costs no CPU that can be measured.
- Firefox 162 (headless, 2026-12-25) passes the same checks. The first pod took 6.8 s
  there at first: the layers were written to OPFS in chunks of 16 KiB (`batched` in
  `api/layers.ts`), 2.5 s since then. And some first pods never started: Firefox can
  freeze a worker that starts a worker (`podWorker` in `ctab/vm.ts`), 4 of ~35 first
  visits before, none of 50 since the tab starts them.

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
  drops cache for it. It fails with EBUSY when the programs use more, and looks for that first (2026-12-28): it took
  the last free page before, and the OOM killer ended the pod. Free pages in the lists of the CPUs do not count as
  free, so it empties these once. A higher limit is not checked; it can only fail when other CPUs take the last pages
  in the moment when a block that was too large goes back.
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
- BPF arrays with `BPF_F_MMAPABLE` are refused with EINVAL, as by kernels before 5.5: their pages come from the flat
  `vmalloc` and have no refcount. Until 2026-12-28 a program without privileges that mapped one stopped the kernel.
  Ring buffers and arenas cannot be created either. libbpf and `cilium/ebpf` do without the flag for global data.
- BPF programs run in the interpreter, and after a tail call the next program has the stack of the first one. Upstream gives
  the first one only what it uses itself, and the next one writes over the kernel: it stopped (`jkroepke/linux#26`). `ktest bpf` has a check.
- The MTU behind flannel is 1450: `host/tcpip.ts` must honour the MSS of the other side. Before,
  CoreDNS never got its first large answer of the kube-apiserver.
- The kubelet and containerd are large Go programs, emulated, and share the CPU with the pods. Since
  2026-12-26 a node has [several](#several-cpus-2026-12-26) in Chrome and Edge.
- `localStorageCapacityIsolation` is off for nodes in Docker, where the kubelet does not find the file system of its
  files. In a VM it does, but it was off there too until 2026-12-27. Then the kubelet knows no file system at all: the
  node offered no ephemeral storage, so a pod that asks for some stayed Pending (many Helm charts do), `stats/summary`
  was an error, and the eviction manager gave up every 10 s, also about memory. Now a pod above its limit is evicted
  after about a minute. An idle node takes 158 -> 167 ms of CPU per second (cloud machine, 7 windows side by side), its
  start as long as before.

With one CPU and before the work below, a node was Ready after 30-34 s on a cloud machine
([BENCH.md](BENCH.md#a-real-node-in-the-tab)).

**Does a node cost more CPU after hours? No** (2026-12-30, headless Chromium, cloud). A node with nginx, probes, a logger
and a CronJob every minute took 1074 ms per second after 12.1 hours, a fresh one beside it 1060. Its clock ran 6 times as
fast: a few lines in front of `cluster.js`, `vmworker.js` and `tabernetes.js` scale `Date`, `performance`, the timers and
the timeout of `Atomics.wait`. After 640 pods that came and went, an idle node took 172 ms, an untouched one 181 (real
time). An open shell, `top` in it and `usage()` every 2 s cost nothing that could be measured. Compare with a fresh node
at the same time: the machine alone made one node 8 % dearer within three hours, and cheaper again later.

**The start of a node** (2026-12-25 to 2026-12-27). Most of the time until a node is Ready, nothing ran: one
program waited for another one, for a timer or for the download. Now:

1. The VM starts before the image is complete. What the kubelet does not need for its start is in the last layers, 94
   of 141 MB (and since 2026-12-27 the 21 MB of kube-network-policies): the images of kube-proxy, CoreDNS and flannel, `crictl` and `runc`. The label `io.tabernetes.late-layers` says
   how many these are. The image mirror of the agent asks the page for a blob that is not on its disk yet
   (`http://node-image.tabernetes`, `lateFile` in `nodenet.ts`), and once all are there, the agent mounts them for
   `crictl` and `runc` (`linkLate` in `node/agent/vm.go`).
2. containerd and the kubelet start at once. The kubelet needs containerd, but not in the half second before it reads
   its configuration. So that file is a pipe, and the agent writes to it when the socket of containerd is there
   (`holdFile`). It pulls `pause` and the image of flannel then, before the kubelet asks for them.
3. The agent gets the client certificate of the kubelet meanwhile (`node/agent/bootstrap.go`). The kubelet asks for its
   node before it has one, tries again after 0.8 to 1.6 s, and looks only once per second whether it has its node
   (`WaitForAPIServerSyncPeriod`) before it asks for its pods. So all pods came a second later in most starts.
4. The node registers and gets its pod CIDR, and the agent writes what the pod of flannel would write: the
   configuration of the network plugin and `subnet.env` (`node/agent/cni.go`, from the ConfigMap of flannel in the token
   of the join). The node is Ready. The agent of k3s writes these files too. Before, a node waited for two init
   containers and for flanneld, which looks once per second whether it has the list of the nodes.
5. One second after its start, the kubelet asks for its pods. That is what is left, and the start of the programs.

Two waits were timers (2026-12-30): the agent looked every 50 ms whether there is a configuration of the network, also for its own one,
and the promise `ready` of `cluster.join({ here: true })` looked every 250 ms for the line of the agent. Now both are told.

What is easy to break:

- containerd gets the file of flannel only when `subnet.env` is there. With one but not the other (2026-12-26) the node
  was Ready, and its first pods failed and tried again after 10 to 15 s.
- The init container of flannel writes the plugin to `/opt/cni/bin`, and a pod that starts at this moment fails the
  same way ("text file busy"). So the node image has the plugin in a directory of its own. Since 2026-12-31 the init
  container `install-cni` copies it from there, for nodes in Docker: the container `install-cni-plugin` of the upstream
  manifest is gone, with its image. M4, headless Chrome,
  10 rounds in turns, medians, with one read of the image list in the agent instead of three: the start takes 13.4 -> 12.7 s of
  CPU, and the pod of flannel is Ready after 2.87 -> 2.64 s, both in all rounds. The other pods are Ready as before.
- The kubelet looked once per second whether a container has ended. With the feature gate `EventedPLEG` (alpha),
  containerd tells it. In Kubernetes 1.38 such an event only makes the kubelet look at this pod at once, and it still
  looks at all of them every second. Check again at a new containerd: when it sets `Timestamp` in its answer to
  `PodSandboxStatus` (2.4.2 does not), `GetPodStatus` of the kubelet leaves `ActiveContainerStatuses` empty, and init
  containers would start again.
- Pods start before kube-proxy and flanneld have their rules, which also give the packets of pods the address of the
  node. Until then the page answers for the Service kubernetes (`10.96.0.1:443`), and to the address that asked
  (`tcpip.ts`): the first connection of CoreDNS got no answer once and waited 30 s, on an M4 in 8 of 8 rounds. What a pod
  sends to the cluster DNS, another Service or a pod is refused (`nodeNetwork` in `nodenet.ts`), or the page would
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

On an M4 with 4 CPUs, a node is Ready after 1.3 instead of 7.7 s, and after 1.0 s at a second visit.

**The start of a pod in a node** (2026-12-29, M4, Chrome, a node that is idle, images there, from the creation to the first answer or
to `Completed`, 3 rounds): nginx 0.6 to 0.9 s, Node.js 0.7, Redis 1.1 to 1.3, Python 2.2 to 2.9. In a pod of the tab, nginx takes 0.2.
30 to 70 % of that are waits of the kubelet, where nothing runs:

- 0.3 s, sometimes 0.6, until it looks again whether the volumes are there (`podAttachAndMountRetryInterval`; the mount takes 5 to
  40 ms). Every pod has one, for its ServiceAccount.
- 0.3 to 0.6 s after the program has ended, until it looks at all containers again (`genericPlegRelistPeriod`, see above).

Both are constants without an option, so only a kubelet of our own would be faster, and that is not worth it. The rest is the
program. The CNI plugins, the shim and crun take 90 ms together (flannel with bridge and host-local 46, portmap 12, shim 17, crun 8).

**crun starts the containers** (2026-12-27), as in CRI-O, and runc only on nodes in Docker. runc is a Go program of
8 MB, and a container takes four starts of it (`create`, `init` in the container, `start`, `delete`). On the cloud
machine, a start of such a program takes 13 ms before it does anything, one of crun 3 to 5 ms, and `run` of a small
container went from 110 to 35 ms. 23 checks of what pods see gave the same with both (user, capabilities, seccomp, user namespaces,
limits, OOM, resize, mounts, probes, hooks, exec, attach, `kubectl debug`), except:

- the text of errors: `executable file 'nope' not found in $PATH: No such file or directory`, without `exec: "nope":`;
- `/` comes after `/proc` and `/sys` in `/proc/self/mountinfo`, the masked files are read-only, and there is `/dev/core`.

A pod on a warm node is Ready after 526 instead of 647 ms (M4). The node is not Ready sooner, and the first nginx pod does
not answer sooner.

**CRI-O instead of containerd, and a shim in Rust** (`containerd-runc-shim` 0.3.0 of the containerd project), both
2026-12-27, measured and not kept. With CRI-O 1.37.5 the node is Ready after 1.7 instead of 1.3 s and the first nginx
answers after 7.6 instead of 5.8 s. The Rust shim makes a pod on a warm node Ready after 514 instead of 564 ms.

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
- All programs on one CPU: 192 -> 186 ms, noise. But see "Waking up the CPUs" below.
- Timers that may be 4 ms late (`PR_SET_TIMERSLACK`), so that they fire together: 7 % less, but every process
  inherits it, and so the pods.

Again on 2026-12-29 (v2.5.0, cloud machine, nodes side by side): flanneld started iptables about 4 times per second to
check its rules. With a check every 60 instead of 5 s (`--iptables-resync` in `addons/flannel.yaml`) the browser takes
9 % less on an M4, 122 -> 111 ms per second (means of 18 windows of 20 s, lower in 14), and 15 to 17 % less on the cloud
machine (two windows of 50 s, without the drawing of the page). Rules that somebody deletes come back after up to a minute. What is left, in ms of guest time per second:
kubelet 40 to 49, containerd 15 to 18, CoreDNS 4 to 6. The loops of the kubelet have fixed periods: its volume manager looks at all pods 10 times
per second (17 % of its profile), the garbage collector of Go takes 12 %, the eviction manager 10 %, the list of the
cgroups of all pods every 2 s 10 %, cAdvisor 10 %, the list of all containers every second 8 %. Not kept:

- CoreDNS asked for its readiness every 10 instead of 2 s, and without its plugin `health`, which asks itself every
  second: no difference.
- The feature gate `PodAndContainerStatsFromCRI` (2026-12-31), which turns the container discovery of cAdvisor off: 172
  and 177 -> 197 and 163 ms per second, noise, because containerd reads the same files then. And
  `/metrics/cadvisor` loses the series of pods and the pressure, and has CPU time in whole seconds only.
- In the kubelet itself, so only with a build of our own (2026-12-31, profile of 95 s): it reads the directories of its
  pods six times, once for each cgroup controller, which takes 0.9 % of its time, and its volume manager looks for ended pods
  once per volume, 4.6 %. Together at most ~1 ms per second.

To see what runs: `kubectl get --raw "/api/v1/nodes/node-1/proxy/debug/pprof/profile?seconds=50"` for the kubelet (`trace?seconds=10`
shows every goroutine), and for containerd `[plugins.'io.containerd.server.v1.debug']` with `address = '127.0.0.1:6061'`. The CPU
time of programs that end at once is in that of their parent only (`cutime` in `/proc/<pid>/stat`).

**Waking up the CPUs** (2027-01-01, v3.4.0). The programs of a node stayed on the CPUs where its start had left them, and
woke each other there: an idle node woke the workers of its four CPUs 400 times per second. Now the kernel sees that
all CPUs together have little to do, and gathers the tasks on CPU 0 until there is more (`arch/wasm/kernel/quiet.c` in
`jkroepke/linux`): 130 times per second. M4: the browser takes 92.7 -> 81.1 ms of CPU per second (lower in 22 of 24 windows), an
nginx pod on that node is Ready as soon as before, and its start takes 351 -> 319 ms of CPU. All numbers:
[BENCH.md](BENCH.md#an-idle-node-2027-01-01). What to know:

- **A move must not lose a signal.** A task moves at the end of a system call. If a signal has ended that call and another
  thread has taken the signal since, only `TIF_SIGPENDING` says that the call has to start again, and `schedule_tail()` cleared it: the
  program saw errno 512. The check `ended` of `smptest` is for that.
- **Work after a quiet time must not stay on one CPU.** Two threads that started to compute shared CPU 0 for half a second,
  until the average of the load knew. So 20 ms with a task that waits end the quiet time at once (`wasm_spread()`, check `apart`).
- **The tick stopped one wake-up too late**: Linux keeps it for the first sleep after some work, in case that there is more soon.
  In both kernels it stops at once now if the last sleep was a long one (`arch_cpu_idle_enter`). A pod of the tab gains
  more: with one CPU, the last millisecond before a timer is a busy loop (`idle` in `host/kernel.ts`), and a program that
  sleeps for 20 ms in a loop went through the event loop 1266 times per second, now 56 times.
- **Late timers were not worth it.** With timers of the node's daemons that may be 50 ms late, and so fire together, it woke 50 times
  per second, but the M4 saw no difference (81.1 and 82.6 ms). And there is always somebody who needs the time: late
  timeouts of `epoll` made a pod start 130 ms slower (the kubelet looks at its volumes every 100 ms), and with late
  futexes the kubelet took 20 % more instructions, because the garbage collector of Go ends a race between two threads
  with a timeout of 100 us, and one of them spins until then.
- **CPU 1 instead of CPU 0** blocks its thread to sleep, which costs half of what CPU 0 pays in the event loop (23 and 50 us). The M4
  saw 3 ms per second less, within the noise, and pods were Ready 13 ms later, because CPU 0 has the devices.
- **The turns of the event loop are not worth it either.** For a timer that is less than 2 ms away, CPU 0 blocks for up to 0.2 ms and
  then lets the event loop run, 60 times per second. With 8 of these turns the browser took 106.5 -> 105.5 ms per second, noise
  (cloud, two nodes of each kind, 13 windows of 15 s).
- What is left is work: of 52 ms per second on CPU 0, 28 are compiled code of the programs (most of it the kubelet, which
  wakes up 48 times per second), 8 the interpreter, 5 the kernel, and 6 the sleep itself. Pages of code are still compiled for the
  first time after 15 minutes, one every two seconds.
- A perf map of V8 has stale names: a new function at the address of an old one may have the name of that one.

**The images come from the store of the page** (2026-12-27, `node/agent/snapshots.go`, `ntab/nodeimages.ts`).
containerd unpacked every image into its tmpfs, also a layer that the page had for its own pods. Now the
agent is the snapshotter of containerd (a proxy plugin, as stargz and nydus are). Before containerd
downloads a layer, it prepares a snapshot for it, and the agent asks the page
(`http://node-image.tabernetes/layers/<digest>`). The page pulls the image into its store as for a tab pod, in
parts if the mirror has an index, and containerd hears that the snapshot is there. The root of a container
is an overlay: one mount of tabfs with all layers of the image (`share` in `api/machine.ts` gives its
number, `mount -t tabfs -o index=<n>`) and a directory in the tmpfs. When the page cannot get a layer (no room
in the storage, or an older page), containerd downloads it into the tmpfs, as before.

nginx, whose image the page has already, answers after 1.09 instead of 3.48 s, and the browser takes 1823 instead of 2368
MiB (M4).

- It needs `v7.4.0-tabernetes-wasm.8` or a kernel of 7.3. Before, a signal ended the access of the kernel to a
  page of a file that was not there yet, and `runc`, whose runtime interrupts its threads with signals, was killed in
  its `execve()` (exit code 139, 5 of 10 starts of a node). And tabfs learned extended attributes, the
  capabilities of files (CoreDNS has one for port 53) and mounts with other owners.
- containerd mounts the layers of a pod with a user namespace with other owners, and takes all mounts in
  the directory above along. So every mount of tabfs has a directory of its own.
- Nobody checks `rootfs.diff_ids`, see the comment in `snapshots.go`.
- One lock for all snapshots, also while the page is asked for a mount (5 to 24 ms, once per image), is enough
  (2026-12-31): in the start of a node one of its snapshots waited for it, 11 ms, and with three nginx pods at once
  two waited 4 ms, for the mount that they need too.
- A private window has little storage: Chrome gives an origin 5 to 7 % of the memory of the computer there, and
  `navigator.storage.estimate()` says 10 GiB. The layers of the node image take 650 MB of it.

**A start that took 100 s** instead of 8 (2026-12-27): 5 of 26 with 4 CPUs on an M4 (54 to 102 s), 1 of 36
on a cloud machine; with the fix 0 of 60. The first rule of the kubelet with `-m conntrack` makes conntrack
look at the packets, while the kubelet already has a connection to the kube-apiserver. When the next two
packets of it come in one batch, each gets an entry of its own, and Linux drops the second one
(`nf_ct_resolve_clash`, column `insert_failed` of `/proc/net/stat/nf_conntrack`). A real server sends it
again, `tcpip.ts` did not: the kubelet waited 47 s for its certificate, until HTTP/2 gave the connection
up, and then up to 45 s in the back-off of its informers. One CPU does the same when two packets come
together. Besides sending again, a node now takes its packets one by one (`net.core.gro_normal_batch=1` in
`ntab/vmnode.ts`), so that this one is not lost: no difference for 64 MiB to a program (Node.js, 5
rounds, 813 -> 910 MB/s with one CPU, 823 -> 816 with 4).

**Alpine instead of Debian** (2026-12-25): the system part of the image is ~6 instead of 26 MB, and the node is Ready
~5 s sooner. containerd is its static build, everything else that we download is static anyway, and pasta builds with
musl.

### Popular images (2026-12-25)

The table of the images that were tried is in the [wiki](../docs/The%20VM.md#what-runs).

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
