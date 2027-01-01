# Benchmarks of the pod VM

What was measured of the kernel, its devices, the runtime API and the node in the tab, and how. The design, and what
follows from these numbers, is in [AGENTS.md](AGENTS.md); the CPU and its JIT are in [cpu/](cpu/AGENTS.md).
Add new results with the date, the machine, the browser and the number of rounds.

"v86" and "pod VM" are the runtime of the pods until tabernetes v1.29, an emulated PC with an i386 kernel. "Wasm
kernel, i386" is the first version of the kernel, before it ran arm64 programs.

## How to measure

In `vm/`:

```sh
test/pull.sh nginx $IMAGES/nginx                # layers from Docker Hub, no Docker
IMAGES=... INIT=dist/init node test/pod-bench.mjs nginx 4
IMAGES=... INIT=... node test/app.mjs $IMAGES/nginx --http 80/      # any image
IMAGES=... INIT=... node test/net-check.mjs     # the network and its hooks
node test/browser/server.mjs &                  # then, with NODE_PATH for playwright:
node test/browser/run.cjs nginx 5 4 "read=opfs&prewarm=1"
```

- To compare two builds of the page, use `e2e/firstpod.cjs` and `e2e/netbench.cjs`, see the
  [benchmarks of the page](../web/BENCH.md).
- Compare medians of alternating rounds, each in a new process or a new browser: V8 shares compiled code inside of
  one. A cloud machine varies by up to 40 %, an M1 by about 3 %.
- The traces of a first pod say where its time goes, see "Traces of a first pod".

## Kernel

### The kernel against v86 (2026-12-24)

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
  second), against the JIT of v86; with the JIT see "With the JIT, against v86".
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

### Where the time of the kernel goes (2026-12-24)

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

### Other builds of the same kernel (2026-12-25)

Headless Chromium on the cloud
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

Measured again on 2026-12-29 with the whole benchmark suite on an M4 (kernel 7.3.11, `-O2` with a profile of seven workloads, no
split): no gain, the numbers are in [cpu/BENCH.md](cpu/BENCH.md), "A profile-guided build". The file grows from 4.23 to 4.38 MB. To
record: clang 20 writes the address of the counters + 16 into the records of the profile on Wasm, where the format has the
distance from the record.

With LTO (2026-12-30, `-flto` for all C files, one link of 65 s more): no gain either, alone or with the profile. The suite in Chrome on the M4,
all tests within 2 % of main, CPU time of the starts 19.26 against 19.27 s. The download (zstd) grows from 1.26 to 1.36 MB, with
the profile to 1.44 MB. With both, LLVM inlined so much that stack frames grew to 12.8 KB of the 16 KB (`page_cache_ra_unbounded`), and
programs hung; `-inline-max-stacksize=192` and `-hot-callsite-threshold=600` for the link avoid that.

## Network

### Packets of 64 KiB with an MTU of 1500

The MTU stays 1500, as `ip addr` shows it with a real network plugin, although both
directions carry up to 64 KiB per packet. Host to pod in headless Chromium (256 MiB, a program
that reads 64 KiB at a time, 5 alternating rounds): 328 MB/s with packets of the MTU, 619 MB/s
with 44 segments in one (`segment` in `tcpip.ts`), 650 MB/s with an MTU of 65000. Pod to host:
831, 765 and 767 MB/s, one packet of 64 KiB in all three.

### Large transfers between pods (2026-12-25)

What changed is in [AGENTS.md](AGENTS.md#network-large-transfers-2026-12-25).

Headless Chromium on 4 cores, nginx:alpine and `curl`, 512 MiB from the page cache in pieces of
64 MiB on one connection, 4 alternating rounds in new browsers (`e2e/netbench.cjs`),
medians, before -> after: through a Service 529 -> 1034 MB/s, to the pod IP 676 -> 1226 MB/s,
both at ~1.9 cores as before; a `fetch()` of the pod from outside 336 -> 393 MB/s. A small
request on an open connection is 1.1 -> 1.0 ms. A transfer between the pods of two tabs gains
little (308 -> 377 MB/s, as much as the rounds differ): they are two renderer processes, and
the browser copies the bytes between them. Now the receiver is the limit: its worker is busy
all the time.

### Network of one pod, and of two kernels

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

## Start of a pod

### With the JIT, against v86 (M1, 2026-12-24)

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

### nginx from `go` of init to the first HTTP answer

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
`api/layers.ts`). The real page in Firefox, nginx, 5 alternating rounds: first pod of a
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

## Files

### tabfs against 9p (2026-12-24)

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

### Volumes and written pages (2026-12-25)

What a pod reads and writes on tabfs runs at the speed of memory (`test/user/iobench.c`,
workload `io`; headless Chromium with a profile on disk, a pod of 512 MiB): 128 MiB
written in blocks of 1 MiB in 81 ms and read back in 48 ms, 20000 random writes of 8 KiB
in 100 ms, 5000 small files made in 47 ms. A file of 117 MiB of an image: 80 ms with the
sync access handle, 520 ms with Blobs. OPFS itself is not a cost in Chromium (400 MiB in
pieces of 256 KiB: 83 ms; a write of 4 KiB: 9 us; a flush: ~30 ms). Two things were:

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

## Kernel TLS

nginx 1.29 in a pod with one CPU, HTTP/1.1 on one connection, TLS 1.3, the client is JavaScript that counts the bytes and does
not decrypt them. Headless Chrome 159 on an M4, 2026-12-30, medians. "OpenSSL" is TLS in the program, "kernel" is
kernel TLS with Web Crypto.

5 rounds, records of 1 KiB and more go to Web Crypto:

| | HTTP | OpenSSL, AES-128 / 256 | kernel, AES-128 / 256 |
| --- | --- | --- | --- |
| file of 128 MiB, MB/s | 6046 | 301 / 274 | 1215 / 1308 |
| the same, ms of CPU per MB | 0.25 | 3.50 / 3.85 | 1.14 / 1.15 |
| 128 KiB, requests/s | 21645 | 2091 / 1943 | 6909 / 6760 |
| 16 KiB | 34247 | 10331 / 10135 | 19531 / 19405 |
| 4 KiB | 46440 | 18496 / 18029 | 20979 / 21127 |
| 1 KiB | 46875 | 26042 / 23885 | 22523 / 21676 |

From which size on Web Crypto is worth it: AES-128-GCM, 3 rounds of 6000 requests, two passes, requests/s:

| answer | OpenSSL | from 1 KiB | from 2 KiB | from 4 KiB | from 8 KiB |
| --- | --- | --- | --- | --- | --- |
| 1 KiB | 25800 | 25381, 23557 | 24896, 24661 | 24480, 25359 | 25773, 25795 |
| 2 KiB | 24000 | 24019, 23943 | 23392, 23041 | 22198, 21794 | 21614, 21231 |
| 4 KiB | 19950 | 23015, 24370 | 23603, 23392 | 23247, 22497 | 17794, 17704 |
| 8 KiB | 16030 | 22582, 21583 | 23594, 22091 | 22684, 23015 | 22280, 22116 |

A record has the header of the answer, too, so an answer is a little longer than its file. The first answer of nginx in a new
browser: 192 ms with the kernel before, 194 ms with this one (10 each), which is 43 KB larger (gzip).
In Firefox 162 on a cloud machine the file has 65 -> 233 MB/s.

The release has a limit of 2 KiB, and a busy program gives the host more turns for its answers (`WASM_OWED_NS`). The file
of 128 MiB with it, AES-128-GCM, 6 passes of 6 rounds per kernel, in turns. Why all of them are faster than the 1215 MB/s
above, was not looked into:

| extra turns, every 500 us | MB/s | ms of CPU per MB |
| --- | --- | --- |
| none | 1489 (1287 to 1607) | 1.04 |
| always while an answer is on the way (another run, 12 rounds, none: 1459, 1.04) | 1394 (1270 to 1506) | 1.11 |
| only when another task than the one that asked runs (the release) | 1505 (1283 to 1598) | 1.04 |
| TLS in nginx | 298 | 3.52 |

## Runtime API

### Costs of the API (2026-12-25)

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

## Several CPUs

### A node and pods with several CPUs (2026-12-26)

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

## Pods in the page

### The first pod, memory and large images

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

- Large images (`test/pull.sh`, `test/app.mjs`, Node.js in a noisy sandbox, unmodified arm64
  images, none of them has a 386 variant): `node:24-slim` answers HTTP after 1.6 s,
  `mongo:8` waits for connections after 4.2 s, `mysql:8.4` is ready after 106 s (its first
  start makes the data directory, starts a temporary server and loads the time zones, which
  alone takes ~45 s and which `MYSQL_INITDB_SKIP_TZINFO` skips; 16.5G instructions, 89 % of
  the time in user mode).

## A real node in the tab

### The first version, with one CPU (2026-12-25)

With one CPU, headless Chromium, cloud machine with 4 cores, registry on the same machine, one or two runs
each: node Ready 30-34 s after the command (the image: 177 MB, pulled and
unpacked in 4 s), CoreDNS Ready after ~60 s, 51 s of CPU until the node is Ready. A pod with a
present image is Ready after 1.6 s, `nginx:alpine` with its pull after ~10 s. Memory of the browser
1188 -> 2633 MiB, an idle node with CoreDNS costs ~190 ms of CPU per second (a tab pod: ~0).
Ping between two nodes through VXLAN 2.3-2.5 ms, 8 MiB over HTTP in 0.39 s.

**Alpine instead of Debian** (2026-12-25): the system part of the image is ~6 instead of 26 MB, so the
node starts after 55 instead of 75 MB. containerd is its static build, everything else that we
download is static anyway, and pasta builds with musl. Same setup, two alternating rounds: node
Ready 42.1 / 38.2 -> 35.9 / 33.7 s.

### The start of a node (2026-12-27)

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

### crun instead of runc (2026-12-27)

| M4, Chrome 159, medians, time / CPU of Chrome | runc | crun |
| --- | --- | --- |
| busybox pod on a warm node, until Ready (40 pods) | 647 / 566 ms | 526 / 445 ms |
| `kubectl exec` (40) | 73 / 104 ms | 61 / 90 ms |
| `join --here` until all pods of the node are Ready (6) | 4.0 / 13.1 s | 4.0 / 12.3 s |

The node is not Ready sooner, and the first nginx pod does not answer sooner.

### CRI-O, and a shim in Rust (2026-12-27)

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

### The images of the pods from the store of the page (2026-12-27)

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

### An idle node (2027-01-01)

M4, headless Chrome 159, v3.4.0 with four kernels for its node, each with 4 CPUs, CoreDNS and flannel, all four nodes at the same time.
"Late sleeps": `nanosleep()` of the node's own daemons may end 50 ms late while the node is quiet. CPU time is that of all
processes of the browser, in 24 windows of 20 s. The pods are `nginx:alpine`, 60 on each node, in turns:

| | before | tasks gather on CPU 0 (kept) | and late sleeps | the same on CPU 1 |
| --- | --- | --- | --- | --- |
| CPU time per second, mean | 92.7 ms | 81.1 ms | 82.6 ms | 79.2 ms |
| median | 89.6 ms | 82.3 ms | 78.2 ms | 76.0 ms |
| difference in the same window, 95 % | | -11.6 +- 3.3 | -10.2 +- 8.2 | -13.5 +- 6.6 |
| windows with less | | 22 of 24 | 15 of 24 | 18 of 24 |
| wake-ups of an idle processor of the Mac, per second (`top`) | 84 | 38 | 31 | 27 |
| context switches per second | 399 | 135 | 117 | 114 |
| "power" of `top` | 13.0 | 9.2 | 8.6 | 8.1 |
| a pod is Ready, median / mean | 490 / 575 ms | 487 / 520 ms | 487 / 513 ms | 500 / 524 ms |
| CPU time of its start, median | 351 ms | 319 ms | 314 ms | 329 ms |

An earlier build had late timeouts of `epoll` and `poll()` too: 80.8 ms of CPU per second against 91.6, 24 wake-ups, but a pod was Ready
after 678 instead of 551 ms, slower in 8 of 8 rounds.

Where the time of the worker of CPU 0 goes (V8 profile of 30 s, tasks on CPU 0 and late sleeps), 52.5 ms per second: compiled code of
the programs 28.2, interpreter 7.7, kernel 4.6, asleep for less than 2 ms or falling asleep 5.9, the rest is JavaScript and calls of the browser.
The control plane takes 10 ms per second in its own worker.

Cloud machine, headless Chromium: the workers of the CPUs woke up 370 to 450 times per second, now 120 to 140 times. One sleep and
wake-up of 5 ms takes 50 us of CPU in the event loop (CPU 0) and 23 us in `Atomics.wait` (the others).

The tick that stops sooner, with the kernel for one CPU (Node.js): a program that sleeps for 20 ms in a loop makes the machine go through the
event loop 1266 -> 56 times per second, one that sleeps for 100 ms 107 -> 23 times.
