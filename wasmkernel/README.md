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

## Devices of a pod (2026-12-24)

Drivers of the kernel (jkroepke/linux, `tabernetes/7.4-wasm`), each with its own host
imports (`WASM_HOSTDEV`, `asm/hostdev.h`) and one bit of `wasm_irq_pending`. Addresses
cross as 64-bit fields of a segment list (`{__le64 addr; __le32 len; __le32 pad}`), so the
drivers are the same for any word size and user ABI; they ran on the i386 kernel first.

| driver | host module | what |
|--------|-------------|------|
| `net/9p/trans_wasm.c` (`trans=wasm`) | `host/p9.mjs` | one call per 9p request; the answer is written in place and the data of a read goes into the pages of the page cache; an answer that needs a promise completes later (IRQ 2, `p9_done`) |
| `drivers/net/wasm_net.c` (`eth0`) | `host/net.mjs` | transmit is one call with the fragments of the skb, checksum offload and TSO (the adapter ends TCP in JavaScript); receive through IRQ 3 and NAPI |
| `drivers/tty/hvc/hvc_wasm_pod.c` (`/dev/hvc1`) | `host/podline.mjs` | the control line of `vm/init` (ttyS1 of the pod VM) |
| `drivers/block/wasm_blk.c` (`/dev/wblkN`) | `host/blk.mjs` | bio based, reads into the pages of the bio; only for the comparison below |

`host/p9.mjs` runs the 9p server of v86 (`lib/9p.js`, `FS`) without virtio, over the same
`Tree` and `LayerStorage` (`web/src/rootfs.js`) as a pod of today, so volumes, `df` and
`kubectl debug` keep their code. `host/net.mjs` gives the frames to the fetch adapter of
v86 with its hooks (`claim_tcp`, `dns_resolver`, `arp_subnet`, `connect(port, src_ip)`).
`build.sh` bundles these parts of v86 without their debug code (`dist/v86-host.mjs`).
`vm/init` finds the wasm kernel by `/dev/hvc1` and mounts with `trans=wasm`.

    test/pull.sh nginx $IMAGES/nginx arm64          # layers from Docker Hub, no Docker
    ARCH=arm64 IMAGES=... INIT=<vm/init for arm64> node test/pod-bench.mjs nginx 4
    ARCH=arm64 ... node test/net-check.mjs          # the network and its hooks
    node test/browser/server.mjs &                  # then, with NODE_PATH for playwright:
    node test/browser/run.cjs nginx 5 4 "arch=arm64&read=opfs&prewarm=1"

### A pod start: nginx from `go` of init to the first HTTP answer

The pod VM of today is `tools/pod-bench` of jkroepke/v86 with a saved state, 100 kernel
JIT modules (warmed), `PREWARM=init` and `readInto`, linux/386. The wasm kernel has the
arm64 interpreter (no JIT yet), linux/arm64. "done" is `go` -> HTTP; "total" adds the VM
(v86: constructor and restore; wasm kernel: the tree of the image in JavaScript, ~40-100 ms
that tabernetes pays outside of the benchmark of v86, and the boot of the kernel, ~30 ms).
Medians of alternating runs on a machine that other work shares; ms.

| Node.js 24, 4 x 4 rounds | first pod done / total | later pods done / total | main thread CPU, later |
|--------------------------|------------------------|-------------------------|------------------------|
| nginx (Debian), v86 386 | 896 / 975 | 770 / 850 | 753 |
| nginx (Debian), wasm kernel arm64, after `warm` | 517 / 602 | 435 / 555 | 550 |
| nginx (Debian), wasm kernel arm64, cold process | 525 / 766 | 465 / 584 | 567 |
| nginx:alpine, v86 386 | 859 / 957 | 660 / 739 | 618 |
| nginx:alpine, wasm kernel arm64, after `warm` | 569 / 624 | 433 / 478 | 432 |
| nginx:alpine, wasm kernel arm64, cold process | 480 / 688 | 355 / 418 | 413 |

| headless Chromium, a new browser per run, 5 x 4 rounds, layers in memory | first pod done | later pods done |
|---------------------------------------------------|-----|-----|
| nginx (Debian), v86 386 (`tools/pod-bench/chromium`) | 842 (in the earlier series 723) | ~510 (~620) |
| wasm kernel arm64, after `warm` | 483 (total 548) | ~390 (total ~450) |
| wasm kernel arm64, cold | 623 (total 808) | ~420 (total ~490) |
| wasm kernel i386 with the CPU of v86, after `warm` | 616 | ~390 |
| wasm kernel i386, cold | 1063 | ~340 |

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
OPFS reads cost what memory costs. Without `readInto` (Blobs, the way of Firefox and
Safari) every read completes through the interrupt: nginx 374 -> 643 ms, the pod is idle
~320 times for a turn of the event loop.

### 9p or a block device

The same image as erofs (`mkfs.erofs --tar=i`: metadata only, the data stays in the layer
tars as a second device) under overlayfs with a tmpfs, read with sync host calls into the
pages of the bio (`MOUNT=erofs`, `test/erofs-root.mjs`). i386 kernel, Node.js, 5 x 4
alternating rounds, later pods, `go` -> done / main thread CPU in ms:

| workload | 9p: host calls, time in them | erofs: host calls, time | 9p | erofs |
|----------|-----------|------------|----|-------|
| nginx (Debian) to HTTP | 641, 30-45 ms | 243, 13-25 ms | 562 / 534 | 592 / 534 |
| nginx:alpine to HTTP | | | 551 / 526 | 475 / 395 |
| busybox tools (`warm`) | 3166, 36 ms | | 484 / 513 | 442 / 474 |
| glibc text tools over many files | 6630, 108 ms | | 3047 / 3003 | 2844 / 2850 |
| `cat` of every file of the Debian image (157 MiB, 5000 files) | 31661, 448 ms (133 ms of it the reads) | 4355, 133 ms | 1770 / 1393 | 1138 / 992 |

A pod start is the same on both; a program that opens thousands of files pays six 9p
requests per file (walk, walk of the clone, open, getattr, read, clunk), ~10 us each in
the JavaScript server, and erofs none. The times of erofs leave out mkfs (130 ms for
nginx; the 9p column pays its tree in "total" too). 9p stays: volumes, the write-back to
OPFS, `df` and `kubectl debug` work with it, and it needs no image format. If the scan of
many files matters later, the next step is a 9p server over the `Tree` itself (no `FS` of
v86, no JSON per pod) before a second file system.

The patches of the pod kernel of v86 (`tabernetes/7.4-x86`): the readahead of netfs
collected in the caller and the softirq of tiny RCU without ksoftirqd are in (nginx start:
1008 -> 321 -> 268 context switches, each a switch of the JSPI stack; the time is within
the noise), the readdir buffer too. Large folios for 9p need `TRANSPARENT_HUGEPAGE`,
which this architecture does not have; the answer collected after the notify is what
`trans_wasm` does by design.

### Network (`test/net-check.mjs`, Node.js)

HTTP to a name outside through `fetch()`, a cluster name answered by `dns_resolver`, a
ClusterIP taken with `claim_tcp` and accepted later, `arp_subnet`, `connect()` from
another address: all pass on i386 and arm64. 4 MiB from the pod 100-130 MB/s (TSO: 64 KiB
per call), to the pod 31 MB/s (i386, md5sum in the pod included; frames of the MTU, as
with virtio-net in v86: no large receive).
