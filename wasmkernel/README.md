# wasmkernel: Linux compiled to WebAssembly as the kernel of a pod

The runtime of the pods on a tab node (since 2026-12-25). The kernel is a WebAssembly module
(`arch/wasm`, Linux 7.4, branch `tabernetes/7.4-wasm` of
[`jkroepke/linux`](https://github.com/jkroepke/linux)), and an emulator is only the CPU of
user mode: `a64-cpu.wasm` (`cpu/`) runs the arm64 programs of the image and returns to the
kernel for system calls and page faults. Kernel code runs as Wasm that the browser compiled,
not as emulated instructions.

| | |
| --- | --- |
| `cpu/` | the AArch64 CPU in Rust: interpreter and JIT, see its [readme](cpu/README.md) |
| `host/` | the page side in JavaScript: `kernel.mjs` (boot, stacks, interrupts), `ahead.mjs` (the thread that compiles hot code), `tabfs.mjs` (files), `net.mjs`, `tcpip.mjs`, `flows.mjs` (pod to pod) and `http.mjs` (network), `podline.mjs` (the control line of init) |
| `api/` | the [runtime API](#the-runtime-api): machines, containers, images |
| `init/` | PID 1 of a pod, in C |
| `test/` | tests and benchmarks in Node.js, `test/browser/` with the real page |
| `Dockerfile` | puts the released kernel, the CPU and init into `dist/` |

It is our own port. The other ports of Linux to Wasm run programs that were compiled to Wasm;
this one has the user ABI of arm64, so `linux/arm64` images run unchanged.

It replaced [v86](https://github.com/jkroepke/v86), an emulated PC with an i386 kernel and
`linux/386` images, in tabernetes v1.30.

## What you need

- A browser with JavaScript Promise Integration: Chrome 137, Firefox 153 or Safari 27. A page
  needs no cross-origin isolation and no SharedArrayBuffer.
- Or Node.js 24 or newer, for the tests and to try an image without a browser.
- Images for `linux/arm64`. They run unchanged.

## How it works

```mermaid
flowchart LR
  page["page or worker<br>host/ and api/"] -->|"boot, files, packets, commands"| kernel["vmlinux.wasm<br>Linux with arch/wasm"]
  kernel -->|"run user code"| cpu["a64-cpu.wasm<br>interpreter and JIT"]
  cpu -->|"system calls, page faults"| kernel
  cpu --- image["programs of the<br>linux/arm64 image"]
```

- **The kernel is a Wasm module.** Linux 7.4 with a new architecture, `arch/wasm`, compiled with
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
  JavaScript (`host/tcpip.mjs`).
- **init starts the containers.** PID 1 (`init/init.c`) gets its commands from the page over a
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

## Build and run

```sh
mise run wasmkernel              # dist/: the released kernel, the CPU and init (Docker)
mise run test-wasmkernel         # all tests in Node.js (test/setup.sh gets what they need)
```

`wasmkernel/Dockerfile` pins a kernel release of `jkroepke/linux` by its checksum
(`tabernetes/README.md` on the branch `tabernetes/7.4-wasm` says how to build one). To
try another kernel or CPU, put it into `dist/`:

```sh
cp <jkroepke/linux>/vmlinux.wasm wasmkernel/dist/
wasmkernel/cpu/build.sh          # dist/a64-cpu.wasm, needs cargo
node wasmkernel/test/mkinitramfs.mjs <busybox, static, linux/arm64> /tmp/initramfs.cpio
node wasmkernel/host/run.mjs --cpu wasmkernel/dist/a64-cpu.wasm \
    --vmlinux wasmkernel/dist/vmlinux.wasm --initrd /tmp/initramfs.cpio
BUSYBOX=<busybox> node --test wasmkernel/test/k1.test.mjs wasmkernel/test/boot.test.mjs \
    wasmkernel/test/k3.test.mjs wasmkernel/test/snapshot.test.mjs
```

Node.js 24 or newer (JSPI). `test/init.test.mjs` runs init on the host (exec, attach, stdin,
ttys, exit codes), `test/containers.test.mjs` the containers of a pod on the kernel (PID namespaces),
`test/net.test.mjs` the TCP/IP of the page without a kernel, `test/podnet.test.mjs` the network
between two kernels and
`test/host.test.mjs` what the devices do when something is short. `test/mkroot.mjs` makes an initramfs from the tar of a root
file system (a minirootfs of Alpine, a `docker export`). `test/k3.test.mjs` says which
files its tests need: an Alpine root (musl), a Debian root (glibc) with `test/user/ktest.c`
(mmap, mprotect, COW, signal frames, threads, futexes, TLS, ptrace with single step) and
the Go program `test/user/gotest` (goroutines on threads, signals, preemption by `SIGURG`,
the network poller). All pass, with no warning of the kernel.

## Try an image

Without a browser and without Docker, in Node.js:

```sh
wasmkernel/test/pull.sh nginx:1.29 /tmp/nginx          # the layers of the image, from Docker Hub
INIT=wasmkernel/dist/init node wasmkernel/test/app.mjs /tmp/nginx --http 80/
```

`app.mjs` runs the entrypoint of the image, or the command after the directory, and prints the
console. `--mem` sets the memory in MiB, `--env K=V` adds a variable, `--until` ends the run at a
line of the console. `REGISTRY` of `pull.sh` names a mirror that needs no token.

In a browser, `test/browser/page.mjs` serves a build of tabernetes with a stand-in for the registry
mirror, and `test/browser/check.cjs` runs the list of what a pod must do, in Chromium or Firefox.

## The runtime API

`api/` runs containers without knowing Kubernetes: machines, containers, processes, volumes,
TCP connections and an image store. tabernetes is its only user so far, and it is experimental:
it may change with every release. The types and their comments are in `api/index.d.mts` (a page) and
`api/worker.d.mts` (code beside the kernel); `api/index.check.ts` is an example.

```js
const modules = await load({ kernel: "vm/vmlinux.wasm", cpu: "vm/a64-cpu.wasm", init: "vm/init" });
const images = await openImageStore({ worker, registry: "https://mirror.example.com" });
const machine = await boot({ modules, worker });
const { process } = await machine.run({ image: await images.pull("busybox"), args: ["echo", "hi"] });
console.log(await process.stdout.text(), await process.exited);
```

`test/browser/api.cjs` checks the API of the page.

Not there: containers that see the processes of one other container (`target` of
`Machine.create`; `sharePID` of `configure` is for all of them), the signal that ended a process and an OOM kill in
its exit status, `env` and `user` of an exec, progress of a pull, networks with names.

## More to read

- [AGENTS.md](AGENTS.md): the design in detail, what was measured, what was tried and dropped, and
  the pitfalls. Read it before you change or measure something here.
- [cpu/README.md](cpu/README.md): the CPU, its interpreter and its JIT, with notes of its own in
  [cpu/AGENTS.md](cpu/AGENTS.md).
- [Pods](../docs/Pods.md) and [Pod Network](../docs/Pod%20Network.md) of the wiki: how
  tabernetes uses all of this for its pods.
