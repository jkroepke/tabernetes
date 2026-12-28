# The VM

Each pod in a tab, and the node of `join --here`, runs on a Linux kernel that is compiled to WebAssembly. It is
in the directory [`vm/`](https://github.com/jkroepke/tabernetes/tree/main/vm) of the repository, and works without
Kubernetes too. How a pod uses it is in [Pods in the tab](Pods#the-vm).

It needs a browser with JavaScript Promise Integration (Chrome 137, Firefox 153 or Safari 27), or Node.js 24.20 for the
tests and to try an image without a browser. A page needs no cross-origin isolation for a machine with one CPU.

The other ports of Linux to Wasm run programs that were compiled to Wasm. This one has the user ABI of arm64, so
`linux/arm64` images run unchanged.

## How it works

```mermaid
flowchart LR
  page["page or worker<br>vm/host/ and vm/api/"] -->|"boot, files, packets, commands"| kernel["vmlinux.wasm<br>Linux with arch/wasm"]
  kernel -->|"run user code"| cpu["a64-cpu.wasm<br>interpreter and JIT"]
  cpu -->|"system calls, page faults"| kernel
  cpu --- image["programs of the<br>linux/arm64 image"]
```

- **The kernel is a Wasm module.** Linux 7.3 with a new architecture, `arch/wasm`, compiled with
  stock clang. The browser compiles it like any other Wasm, so kernel code is not emulated.
- **Only the programs of the image are emulated.** They are arm64 code, and `a64-cpu.wasm` runs
  them: first in an interpreter, and a JIT turns hot pages of code into Wasm modules, on a thread
  of its own while the program goes on. A system call or a page fault returns to the kernel.
- **The kernel has the user ABI of arm64** (system calls, signals, ptrace, the vdso), which is why
  images need no change.
- **Every task of the kernel has a stack of the engine.** A task switch suspends one stack and
  resumes another, with JavaScript Promise Integration.
- **No PC around it.** There is no BIOS, no PCI and no disk. Files come from the layers of the
  image through tabfs, a file system of our own: the kernel has the names and attributes, and file
  data is read from the host when a program needs it. The network card ends in a TCP/IP stack in
  JavaScript (`vm/host/tcpip.mjs`).
- **init starts the containers.** PID 1 (`vm/init/init.c`) gets its commands from the page over a
  control line, gives every container its namespaces and reports what happens.
- A machine has one CPU, and up to 1 GiB of memory unless the page asks for more. It takes the memory only when a program needs it. With the kernel of a node (`node/vmlinux.wasm`) it can have up to eight CPUs, if the page is cross-origin isolated.

## What runs

About 65 popular images of Docker Hub were tried, unmodified, in Node.js on a cloud machine
(often three at a time, one run each). The time is from the start of the container until the
program is ready:

| ready after | images |
| --- | --- |
| up to 2 s | Adminer, Bun, Caddy, CoreDNS, `curl`, Deno, Drupal, GCC, HAProxy, Memcached, Mosquitto, NATS, Node.js, node_exporter, PHP, Redis, Registry, Telegraf, Temurin, Valkey, the distributions |
| up to 10 s | Consul, Elixir, Haskell (compiles and runs a program), InfluxDB, Julia, Perl, Prometheus, Python, Ruby, Rust, Swift, Tomcat, Traefik, Vault |
| up to 1 minute | CockroachDB, Dart, Gradle, Kong, MariaDB, Maven, PostgreSQL, RabbitMQ, Varnish (compiles its configuration with GCC), ZooKeeper |
| 1 to 2 minutes | Ghost, Grafana, Jenkins, Kafka |
| about 3 to 5 minutes | Cassandra, Neo4j, Solr, `go run` of a small program |
| 10 minutes | Elasticsearch |

## The CPU

It is an emulator of our own for AArch64 at EL0, written in Rust (`no_std`) and compiled to WebAssembly. No code of
QEMU or of another emulator is in it. The contract with the kernel is `vm/cpu/include/a64_cpu.h`.

- **An interpreter first.** `vm/cpu/src/hot.rs` decodes an instruction once, into an operation of 8 bytes
  with its operands ready to use, and runs up to four of them in one step. What is rare runs in
  `vm/cpu/src/interp.rs`, which has a function for every instruction and is the reference.
- **A JIT for hot code.** Once the interpreter ran some 100,000 instructions of a page of code,
  `vm/cpu/src/jit.rs` compiles the blocks of that page that ran into one Wasm module. The browser compiles the module, and from then on
  the code of the page runs as Wasm. Small functions are compiled into the place of their call,
  and a module calls the module of the next page itself.
- **Another thread can compile** (`vm/cpu/src/ahead.rs`, `vm/host/ahead.mjs`), while the program goes on in the
  interpreter. One worker does that for all pods of a tab.
- **Memory through a TLB.** The kernel owns the page tables, the CPU walks them and keeps what it
  found in a TLB. A load or a store in compiled code is one compare and the access.
- **The kernel decides.** `a64_run()` runs user code until a system call, a fault or the end of a
  time slice and returns that to the kernel. The registers stay in the memory of the kernel.
- **One memory, no threads in it.** The module imports the memory of the kernel and never grows it. The thread that
  compiles has an instance and a memory of its own, and gets what it needs as a message. A
  machine with several CPUs has an instance for each, all in one shared memory (`vm/cpu/build-smp.sh`).

### What it emulates

ARMv8.0-A in user mode (EL0) with floating point and AdvSIMD, and these extensions: CRC32, AES,
PMULL, SHA1, SHA2, SHA512, LSE atomics, RDM, DotProd, FP16, LRCPC, JSCVT and FCMA. A program sees
exactly that in its hwcaps and in the ID registers, except for FP16: Wasm has no halves, so a program
that asks gets to use singles, which are much faster.

Not there: SVE, SME, MTE, MOPS, SHA3, SM3 and SM4. Pointer
authentication and BTI are NOPs. The inexact and underflow flags of the FPSR are not always set,
and floating point exceptions do not trap. The full list is in [AGENTS.md](https://github.com/jkroepke/tabernetes/blob/main/vm/cpu/AGENTS.md#what-is-there).

## Try an image

Without a browser and without Docker, in Node.js:

```sh
vm/test/pull.sh nginx:1.29 /tmp/nginx          # the layers of the image, from Docker Hub
INIT=vm/dist/init node vm/test/app.mjs /tmp/nginx --http 80/
```

`app.mjs` runs the entrypoint of the image, or the command after the directory, and prints the
console. `--mem` sets the memory in MiB, `--env K=V` adds a variable, `--until` ends the run at a
line of the console. `REGISTRY` of `pull.sh` names a mirror that needs no token.

In a browser, `e2e/page.mjs` serves a build of tabernetes with a stand-in for the registry
mirror, and `e2e/check.cjs` runs the list of what a pod must do, in Chromium or Firefox.

## The runtime API

`vm/api/` runs containers without knowing Kubernetes: machines, containers, processes, volumes,
TCP connections and an image store. tabernetes is its only user so far, and it is experimental:
it may change with every release. The types and their comments are in `vm/api/index.d.mts` (a page) and
`vm/api/worker.d.mts` (code beside the kernel); `vm/api/index.check.ts` is an example.

```js
const modules = await load({ kernel: "vm/vmlinux.wasm", cpu: "vm/a64-cpu.wasm", init: "vm/init" });
const images = await openImageStore({ worker, registry: "https://mirror.example.com" });
const machine = await boot({ modules, worker });
const { process } = await machine.run({ image: await images.pull("busybox"), args: ["echo", "hi"] });
console.log(await process.stdout.text(), await process.exited);
```

`vm/test/browser/api.cjs` checks the API of the page.

Not there: containers that see the processes of one other container (`target` of
`Machine.create`; `sharePID` of `configure` is for all of them), the signal that ended a process and an OOM kill in
its exit status, `env` and `user` of an exec, progress of a pull, networks with names.

## Build and run

```sh
mise run vm                      # dist/: the released kernel, the CPU and init (Docker)
mise run test-vm                 # all tests in Node.js (vm/test/setup.sh gets what they need)
```

`vm/Dockerfile` pins a kernel release of `jkroepke/linux` by its checksum
(`tabernetes/README.md` on the branch `tabernetes/7.3-wasm` says how to build one). To
try another kernel or CPU, put it into `dist/`:

```sh
cp <jkroepke/linux>/vmlinux.wasm vm/dist/
vm/cpu/build.sh          # dist/a64-cpu.wasm, needs cargo
node vm/test/mkinitramfs.mjs <busybox, static, linux/arm64> /tmp/initramfs.cpio
node vm/host/run.mjs --cpu vm/dist/a64-cpu.wasm \
    --vmlinux vm/dist/vmlinux.wasm --initrd /tmp/initramfs.cpio
BUSYBOX=<busybox> node --test vm/test/k1.test.mjs vm/test/boot.test.mjs \
    vm/test/k3.test.mjs vm/test/snapshot.test.mjs
```

Node.js 24.20 or newer (JSPI; from 24.0 with `--experimental-wasm-jspi`). `vm/test/init.test.mjs` runs init on the host (exec, attach, stdin,
ttys, exit codes), `vm/test/containers.test.mjs` the containers of a pod on the kernel (PID namespaces),
`vm/test/net.test.mjs` the TCP/IP of the page without a kernel, `vm/test/podnet.test.mjs` the network
between two kernels and
`vm/test/host.test.mjs` what the devices do when something is short. `vm/test/mkroot.mjs` makes an initramfs from the tar of a root
file system (a minirootfs of Alpine, a `docker export`). `vm/test/k3.test.mjs` says which
files its tests need: an Alpine root (musl), a Debian root (glibc) with `vm/test/user/ktest.c`
(mmap, mprotect, COW, signal frames, threads, futexes, TLS, ptrace with single step) and
the Go program `vm/test/user/gotest` (goroutines on threads, signals, preemption by `SIGURG`,
the network poller). All pass, with no warning of the kernel.

### Test the CPU

In `vm/cpu`:

```sh
./build.sh                    # ../dist/a64-cpu.wasm (cargo, target wasm32-unknown-unknown)
test/build.sh                 # test/bin: prog, difftest (aarch64-linux-gnu-gcc), busybox (Alpine)
node --test test/run.test.mjs test/difftest.test.mjs
node test/difftest.mjs --n 2000 --seed 11            # against qemu-aarch64 (apt: qemu-user)
node test/difftest.mjs --n 1000 --seed 77 --jit force
node test/bench.mjs --n 5 [--only sha256,gzip] [--jit 0]
node test/bench-browser.mjs --n 5                    # headless Chromium, a dedicated worker
cargo build --release --features prof,dbg            # the build that counts (vm/cpu/AGENTS.md)
node --import ./test/prof.mjs ../test/app.mjs <image> ...   # its report at the exit
```

`vm/cpu/test/a64user.mjs` is a tiny kernel in JavaScript (page tables, demand paging, the system
calls of a static busybox); the tests run `vm/cpu/test/prog.c` and the static busybox of Alpine
with it.

The tests compare the CPU with QEMU and with real hardware: `vm/cpu/test/difftest.mjs` runs random
instructions of 89 classes with random and special operands, in the interpreter and forced through
the JIT, and `vm/cpu/test/run.test.mjs` runs a test program and the busybox of Alpine.

## More to read

- [AGENTS.md of `vm/`](https://github.com/jkroepke/tabernetes/blob/main/vm/AGENTS.md) and
  [of `vm/cpu/`](https://github.com/jkroepke/tabernetes/blob/main/vm/cpu/AGENTS.md): the design in detail, and what
  was tried and dropped. All measurements are in the `BENCH.md` beside each of them.
- [`jkroepke/linux`](https://github.com/jkroepke/linux/tree/tabernetes/7.3-wasm/tabernetes): the kernel, and how to
  build one.
