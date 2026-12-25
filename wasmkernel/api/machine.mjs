// A machine: one Linux kernel, compiled to WebAssembly, in this worker (../host/kernel.mjs), and
// the containers in it. The kernel is a wasm module and no guest: it boots in ~30 ms. Only the
// programs of the images, linux/arm64, run on an emulator (a64-cpu.wasm). There is no emulated
// PC: the kernel calls functions of the host for the console, the network and the files.
//
// This is the API for code in the worker of the kernel: calls are function calls, and bytes come
// as views of the memory of the kernel where the text says so. The page has the same things over
// messages (index.mjs, worker.mjs).
//
// The machine starts in two steps, so that it can boot before anybody knows what runs in it:
// boot() ends when init (../init/init.c) waits, and the first start of a container sends "go".
// The containers that are there by then come with the configuration of the machine; a machine
// with one container has its image as the root of the machine, which is the fastest start.
//
// No Node.js API in here.
import { boot } from "../host/kernel.mjs";
import { cpio } from "../host/cpio.mjs";
import { net } from "../host/net.mjs";
import { podline } from "../host/podline.mjs";
import { filesIndex, modes, tabfs } from "../host/tabfs.mjs";
import { WebtuxError } from "./errors.mjs";
import { openSession } from "./session.mjs";

// The console is /dev/hvc0. The clock of the kernel is performance.now().
// The kernel sizes the largest buffer of a TCP socket by its memory, as if a machine of 256 MiB
// were a node. A pod has the limits of a node with a few GiB: between two pods, sender and
// receiver wait for each other less (wasmkernel/README.md, "Network: large transfers").
const CMDLINE = "console=hvc0 quiet loglevel=3"
  + ' sysctl.net.ipv4.tcp_rmem="4096 131072 6291456" sysctl.net.ipv4.tcp_wmem="4096 16384 4194304"';
const DEFAULT_MEMORY = 256 * 2 ** 20;
// where init expects things in the root of the machine
const CONFIG = ".tabernetes/config.json", CONTAINERS = ".tabernetes/c", VOLUMES = ".tabernetes/v", ADD = ".tabernetes/add";

// init runs programs for connections to this port (session.mjs)
const EXEC_PORT = 60250;

// The persistent volumes go back to their store this often while containers run.
const WRITE_BACK_MS = 3000;
// how long a write-back waits for the kernel
const SYNC_WAIT_MS = 3000;

const now = () => Math.floor(Date.now() / 1000);

const file = (data, mode = 0o644, uid = 0, gid = 0, mtime = now()) => ({ mode: modes.S_IFREG | mode, uid, gid, mtime, data });
const dir = (mode, extra) => ({ mode: modes.S_IFDIR | mode, mtime: now(), ...extra });
const link = (target) => ({ mode: modes.S_IFLNK | 0o777, mtime: now(), target });

// The entry of tabfs for a FileSpec (index.d.mts).
function fileEntry(f) {
  if (typeof f === "string" || f instanceof Uint8Array) return file(f);
  if (f.symlink !== undefined) return link(f.symlink);
  if (f.directory) return dir(f.mode ?? 0o755);
  return file(f.data ?? "", f.mode, f.uid, f.gid);
}

/**
 * The initramfs: init, and /dev/console, which init needs open before anything else (the kernel
 * has no built-in initramfs that brings it).
 */
const initramfs = (init) => cpio([{ name: "dev", dir: true }, { name: "dev/console", dev: [5, 1] }, { name: "newroot", dir: true },
  { name: "init", mode: 0o755, data: init }]);

const envList = (env) => (Array.isArray(env) ? env : Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`));

// What runs in a container: its options over the config of the image, as Docker and the kubelet
// do it (an entrypoint of its own drops the Cmd of the image).
function program(image, o) {
  const own = o.entrypoint?.length > 0;
  const entrypoint = own ? o.entrypoint : image.Entrypoint || [];
  const args = own ? o.args || [] : o.args?.length ? o.args : image.Cmd || [];
  const env = [...(image.Env || [])];
  for (const e of envList(o.env)) {
    const i = env.findIndex((x) => x.startsWith(e.split("=")[0] + "="));
    if (i >= 0) env[i] = e;
    else env.push(e);
  }
  return { args: [...entrypoint, ...args], env, cwd: o.cwd || image.WorkingDir || "/", user: o.user || image.User || "" };
}

const closed = () => new WebtuxError("machine-closed", "the machine is closed");

// A container, from Machine.create.
class Container {
  constructor(machine, index, options) {
    this.machine = machine;
    this.index = index;
    this.options = options;
    this.root = "/";
    this.error = "";
    /** @type {{message: string, code: number, started: boolean} | null} */
    this.waiting = null;
  }

  get streams() { return !this.options.onOutput; }

  // for init
  config() {
    const o = this.options;
    return {
      name: o.name, root: this.root, ...program(o.image.config, o), console: !!o.console, stream: this.streams,
      stdin: !!o.stdin, stdinOnce: this.streams || !!o.stdinOnce, tty: !!o.tty, target: o.target,
      mounts: (o.mounts ?? []).map((m) => {
        const sub = (m.subPath ?? "").split("/").filter((p) => p && p !== ".");
        if (sub.includes("..")) throw new Error(`the subPath of ${m.path} must not have ..`);
        if (!this.machine.volumes.has(m.volume)) throw new Error(`the volume ${m.volume} of ${m.path} is not in the configuration of the machine`);
        return { src: `/${[VOLUMES, m.volume, ...sub].join("/")}`, dst: m.path, ro: !!m.readOnly };
      }),
    };
  }

  /**
   * Starts the container, or starts it again after it exited; its files stay. With onOutput, what
   * happens comes to the callbacks and this returns nothing. Without, it resolves with the main
   * process (session.mjs), whose output waits for the reader.
   */
  start() {
    const m = this.machine;
    if (!this.streams) {
      m.start(this);
      return undefined;
    }
    const size = typeof this.options.tty === "object" ? this.options.tty : {};
    return m.up().then(() => this.#session({ attach: true, start: true, stdin: !!this.options.stdin, ...size }));
  }

  /** Runs one more program in the container: {tty, stdin}, both may be left out. */
  async exec(cmd, { tty = false, stdin = false } = {}) {
    await this.machine.up();
    const size = typeof tty === "object" ? tty : {};
    return this.#session({ cmd, tty: !!tty, stdin, ...size });
  }

  #session(request) {
    return openSession(this.machine.connect(EXEC_PORT), { container: this.index, ...request });
  }

  /** @param {number} signal */
  kill(signal) { this.machine.command(`kill ${this.index} ${signal}`); }
}

export class Machine {
  /**
   * @param {object} o
   * @param {{kernel: WebAssembly.Module | BufferSource, cpu: WebAssembly.Module | BufferSource, init: Uint8Array}} o.modules
   * @param {number} [o.memory] bytes (default 256 MiB)
   * @param {number} [o.jitThreshold] jumps into a page until the CPU compiles it (0: its default)
   * @param {(bytes: Uint8Array) => void} [o.onConsole] what the kernel writes, and the container
   *   with `console`
   * @param {(message: string) => void} [o.onFail] the machine failed after its boot
   */
  constructor(o) {
    this.options = o;
    this.vm = null; // of ../host/kernel.mjs
    this.state = "new"; // booting, ready, going, running, closed
    this.containers = [];
    this.volumes = new Map(); // name -> spec
    this.onConsole = o.onConsole ?? (() => {});
    this.onFail = o.onFail ?? (() => {});
    // The file systems of the machine. A mount is a list of layers, the top one first; init
    // mounts them by number. Mount 0 is the root.
    this.mounts = [];
    this.trees = new Map(); // mount -> its files at the last sync, of a mount with the option export
    this.exports = 0;
    this.tabfs = tabfs({ mounts: this.mounts, onExport: (id, entries) => { this.trees.set(id, entries); this.exports++; } });
    this.stores = new Map(); // mount -> {store, volume}
    const card = net({ ip: "192.168.86.100", gateway: "192.168.86.1" });
    /** the other end of the network card (../host/tcpip.mjs), with hooks for connections and DNS */
    this.network = card.network;
    this.line = podline((l) => this.#line(l));
    this.devices = [this.tabfs, card, this.line];
    this.settings = {};
    this.first = []; // the containers that start with "go"
    this.queue = []; // commands until then
    this.syncs = [];
    this.writeBackTimer = 0;
    this.writing = null;
    this.again = null;
    /** resolves with the reason when the kernel ends ("halt", "restart", a panic), rejects when it fails */
    this.closed = new Promise((resolve, reject) => { this.ended = resolve; this.failed = reject; });
    this.closed.catch(() => {});
  }

  /** Boots the kernel: resolves once init waits for the containers. */
  boot() { return (this.ready ??= this.#boot()); }

  async #boot() {
    const o = this.options;
    this.state = "booting";
    const ready = new Promise((resolve, reject) => { this.booted = (failure) => (failure ? reject(failure) : resolve()); });
    ready.catch(() => {});
    const vm = await boot({
      cpu: o.modules.cpu, vmlinux: o.modules.kernel, memory: o.memory ?? DEFAULT_MEMORY,
      initrd: initramfs(o.modules.init), cmdline: CMDLINE, jitThreshold: o.jitThreshold ?? 0,
      write: (bytes) => this.onConsole(bytes),
      devices: this.devices,
    });
    if (this.state === "closed") { vm.halt(); throw closed(); }
    this.vm = vm;
    // the kernel stops only when it fails: init never ends
    vm.done.then((how) => { this.#stopped(`the kernel stopped: ${how}`); this.ended(how); },
      (e) => { this.#stopped(`the kernel failed: ${e?.message || e}`); this.failed(e); });
    await ready;
    this.state = "ready";
    if (this.first.length) this.#goOrFail();
    return this;
  }

  #stopped(message) {
    if (this.state === "closed") return;
    if (this.state === "booting") this.booted(new WebtuxError("kernel-panic", message));
    else this.onFail(message);
  }

  /**
   * What the machine is, before its first container starts.
   * @param {object} o
   * @param {string} [o.hostname]
   * @param {string} [o.ip] of eth0, with the gateway; the machine has addresses without it too
   * @param {string} [o.gateway]
   * @param {object} [o.files] path -> FileSpec, for the root of every container; /etc/hosts and
   *   /etc/resolv.conf are made when they are not in it
   * @param {Object<string, object>} [o.volumes] name -> VolumeSpec (index.d.mts); a volume with a
   *   store has it as an object here: {open(name), save(volume, entries)}
   * @param {boolean} [o.sharePID] the containers see the processes of each other, and PID 1 is the
   *   init of the machine; without it, each has a PID namespace of its own
   * @param {number} [o.storage] bytes that df shows as the size of the root file system
   */
  configure({ ip, gateway, volumes, ...rest }) {
    if (this.state === "going" || this.state === "running") throw new Error("the machine runs already: configure comes before the first start");
    Object.assign(this.settings, rest);
    if (ip && gateway) this.network.setAddress(ip, gateway);
    for (const [name, v] of Object.entries(volumes ?? {})) {
      if (!/^[\w.-]+$/.test(name) || name === "." || name === "..") throw new Error(`${name} is no name for a volume`);
      this.volumes.set(name, v);
    }
  }

  /**
   * Makes a container without starting it.
   * @param {object} o ContainerOptions (index.d.mts), and
   * @param {{config: object, layers: Array<{index: {size: number, into(dest: Uint8Array): void}, blob: object}>}} o.image
   *   the lowest layer first; index and blob as openIndex and openData of layers.mjs return them
   * @param {boolean} [o.console] its output is the console of the machine, with the messages of
   *   the kernel (one container at most)
   * @param {number} [o.index] its number, when the caller counts containers that never came here
   * @param {number} [o.target] the number of a container whose processes it sees (kubectl debug)
   * @param {(bytes: Uint8Array) => void} [o.onOutput] gets its stdout and stderr, which never wait
   *   for a reader (a log). With console, the output is at onConsole of the machine
   * @param {() => void} [o.onStart]
   * @param {(code: number, message: string) => void} [o.onExit] message: why it did not start
   */
  create(o) {
    const c = new Container(this, o.index ?? this.containers.length, o);
    this.containers[c.index] = c;
    if (this.state === "going" || this.state === "running") this.#add(c);
    return c;
  }

  // ---- the start ----

  // Starts a container with onOutput. The first ones go with the configuration.
  start(c) {
    if (this.state === "going" || this.state === "running") {
      this.command(`start ${c.index}`);
      return;
    }
    this.first.push(c);
    // the caller may start more of them in this turn
    if (this.first.length === 1) queueMicrotask(() => { if (this.state === "ready") this.#goOrFail(); });
  }

  /** Resolves when the machine runs: init takes connections then. */
  up() {
    return (this.upping ??= (async () => {
      await this.boot();
      if (this.state === "ready") this.#go();
      await this.#sync();
    })());
  }

  // nobody waits for the start of a container with onOutput
  #goOrFail() {
    try {
      this.#go();
    } catch (e) {
      this.onFail(e.message);
    }
  }

  #go() {
    this.state = "going";
    const { hostname, sharePID = false } = this.settings, ip = this.network.ip.join("."), gateway = this.network.gateway.join(".");
    const conf = { hostname, ip, gateway, sharePID, start: this.first.map((c) => String(c.index)), tmpfs: [], fs: [], containers: [] };
    const files = new Map(), { containers, mounts } = this, alone = containers.length === 1;
    mounts.length = 1;
    if (!alone) {
      for (const c of containers) {
        c.root = `/${CONTAINERS}/${c.index}`;
        files.set(c.root.slice(1), dir(0o755));
        conf.fs.push({ path: c.root, options: `index=${mounts.length}` });
        mounts.push(this.#layers(c));
      }
      for (const d of ["dev", "proc", "sys", "tmp"]) files.set(d, dir(d === "tmp" ? 0o1777 : 0o755));
    }
    conf.containers = containers.map((c) => c.config());
    this.#volumes(files, conf);
    files.set(CONFIG, file(JSON.stringify(conf)));
    mounts[0] = alone ? this.#layers(containers[0], files) : [filesIndex(files, this.settings.storage)];
    // the clock, and random numbers for the pool of the kernel
    const seed = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.line.send(`go ${Date.now()} ${seed}`);
    this.state = "running";
    for (const l of this.queue.splice(0)) this.line.send(l);
  }

  // The mount of the root of a container: the files of the machine over the layers of its image.
  #layers(c, files = new Map()) {
    const { files: own = {}, hostname, storage } = this.settings, ip = this.network.ip.join(".");
    files.set("etc/hosts", file(`127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n${ip}\t${hostname || "webtux"}\n`));
    files.set("etc/resolv.conf", file(`nameserver ${this.network.gateway.join(".")}\n`));
    for (const [path, f] of Object.entries(own)) files.set(path.replace(/^\/+/, ""), fileEntry(f));
    // made when the image has none; else the image says what they are
    for (const d of ["dev", "proc", "sys", "tmp"]) if (!files.has(d)) files.set(d, dir(d === "tmp" ? 0o1777 : 0o755, { implicit: true }));
    const layers = c.options.image.layers.map((l) => ({ size: l.index.size, into: l.index.into, blob: l.blob }));
    return [filesIndex(files, storage), ...layers.reverse()];
  }

  // Puts the volumes into .tabernetes/v/<name>, from where init binds them into the containers.
  // One with a store is a mount of its own with the option export: the kernel hands its tree over
  // at every sync.
  #volumes(files, conf) {
    for (const [name, v] of this.volumes) {
      const path = `${VOLUMES}/${name}`;
      if (v.opened) {
        const tree = new Map();
        for (const [p, f] of v.opened.files) {
          const e = { uid: f.uid, gid: f.gid, mtime: f.mtime };
          if (f.type === "dir" || !p) tree.set(p, { ...e, mode: modes.S_IFDIR | (f.mode & 0o7777) });
          else if (f.type === "link") tree.set(p, { ...e, mode: modes.S_IFLNK | 0o777, target: f.target });
          else if (f.type === "file") tree.set(p, { ...e, mode: modes.S_IFREG | (f.mode & 0o7777), data: f.data });
        }
        if (!tree.has("")) tree.set("", dir(0o777));
        // the kernel has the files now (the blob of the index), not this map
        v.opened.files = null;
        this.stores.set(this.mounts.length, v);
        conf.fs.push({ path: "/" + path, options: `index=${this.mounts.length},export` });
        this.mounts.push([filesIndex(tree, this.settings.storage)]);
        files.set(path, dir(0o755));
        continue;
      }
      files.set(path, dir(v.files ? 0o1777 : 0o777));
      if (v.tmpfs) conf.tmpfs.push({ path: "/" + path, options: v.size ? `size=${v.size}` : "" });
      for (const [p, f] of Object.entries(v.files ?? {})) files.set(`${path}/${p}`, fileEntry(f));
    }
  }

  /**
   * Opens the volumes with a store. The caller does it before the first start, while it waits for
   * other things: the store reads files.
   */
  async openVolumes() {
    await Promise.all([...this.volumes].map(async ([name, v]) => { if (v.store && !v.opened) v.opened = await v.store.open(v.name ?? name); }));
  }

  // A container that comes when the machine runs: two more mounts, its root and its JSON for init.
  #add(c) {
    const at = this.mounts.length;
    c.root = `/${CONTAINERS}/${c.index}`;
    this.mounts.push(this.#layers(c), [filesIndex(new Map([["ctr.json", file(JSON.stringify(c.config()))]]))]);
    this.command(`mount index=${at} ${c.root}`);
    this.command(`mount index=${at + 1} /${ADD}/${c.index}`);
    this.command(`add ${c.index} /${ADD}/${c.index}/ctr.json`);
  }

  // ---- the line to init ----

  command(line) {
    if (this.state === "running") this.line.send(line);
    else this.queue.push(line);
  }

  #line(l) {
    if (this.state === "booting") {
      if (l === "ready") this.booted();
      else if (l.startsWith("fail ")) this.booted(new WebtuxError("kernel-panic", `the VM did not boot: ${l.slice(5)}`));
      return;
    }
    const [, word, rest = ""] = l.match(/^(\S*) ?([^]*)$/), sp = rest.indexOf(" ");
    const c = this.containers[Number(sp < 0 ? rest : rest.slice(0, sp))], arg = sp < 0 ? "" : rest.slice(sp + 1);
    switch (word) {
      case "started": c.options.onStart?.(); this.#writeBackSoon(); break;
      case "error": c.error = arg; break;
      case "exit": {
        const { error } = c;
        c.error = "";
        c.options.onExit?.(Number(arg), error);
        break;
      }
      case "log": c.options.onOutput?.(Uint8Array.from(atob(arg), (x) => x.charCodeAt(0))); break;
      case "synced": for (const r of this.syncs.splice(0)) r(); break;
      case "warmed": this.warmed?.(); break;
      case "fail": this.onFail(rest); break;
    }
  }

  // sync(2) in the machine
  #sync() {
    const done = new Promise((r) => this.syncs.push(r));
    this.command("sync");
    return done;
  }

  // ---- the volumes with a store ----

  #writeBackSoon() {
    if (!this.stores.size || this.writeBackTimer) return;
    this.writeBackTimer = setTimeout(async () => {
      await this.writeBack().catch((e) => console.warn("writing back the volumes:", e));
      this.writeBackTimer = 0;
      if (this.state !== "closed") this.#writeBackSoon();
    }, WRITE_BACK_MS);
  }

  /** Writes what the containers wrote until now to the stores of the volumes. */
  sync() { return this.writeBack(true); }

  // fresh: the containers may have written after the write-back that runs now began, so one more
  // follows it.
  writeBack(fresh) {
    if (this.writing && fresh) {
      this.again ||= this.writing.catch(() => {}).then(() => { this.again = null; return this.writeBack(); });
      return this.again;
    }
    this.writing ??= this.#writeBackNow().finally(() => (this.writing = null));
    return this.writing;
  }

  // Writes the volumes back from what the kernel hands over at the sync: the tree of each volume,
  // and the data of a file from the layer it came with and the pages that the kernel wrote back
  // since. A kernel that does not answer (it died, or it is too busy) hands over nothing: what the
  // last write-back kept stays, at most a few seconds old.
  async #writeBackNow() {
    if (!this.stores.size || !this.vm) return;
    const t = this.tabfs, before = this.exports;
    await Promise.race([this.#sync(), new Promise((r) => setTimeout(r, SYNC_WAIT_MS))]);
    if (this.exports === before) return;
    const { changed } = t;
    t.changed = new Set();
    for (const [id, v] of this.stores) {
      const list = this.trees.get(id);
      if (!list) continue;
      const entries = new Map();
      for (const f of list) {
        const kind = f.mode & modes.S_IFMT;
        const e = { mode: f.mode & 0o7777, uid: f.uid, gid: f.gid, mtime: f.mtime };
        if (kind === modes.S_IFDIR) entries.set(f.path, { ...e, type: "dir" });
        else if (kind === modes.S_IFLNK) entries.set(f.path, { ...e, type: "link", target: f.target });
        else if (kind === modes.S_IFREG) {
          entries.set(f.path, { ...e, type: "file", size: f.size, sig: `${f.mtime}:${f.size}`, dirty: changed.has(f.ino), read: () => t.file(f) });
        }
      }
      try {
        await v.store.save(v.opened, entries);
      } catch (e) {
        for (const f of changed) t.changed.add(f); // again next time
        throw e;
      }
    }
  }

  // ---- the rest ----

  /**
   * Opens a TCP connection to a port of the machine (TCPConnection of ../host/tcpip.mjs).
   * @param {number} port
   * @param {string} [from] the address that the machine sees, the gateway without it
   */
  connect(port, from) { return this.network.connect(port, from); }

  /** Memory in bytes, and the instructions of user code that ran. */
  stats() { return { memory: this.options.memory ?? DEFAULT_MEMORY, instructions: this.vm?.icount ?? 0 }; }

  /** Ends the kernel. sync() comes first when the volumes matter. */
  close() {
    if (this.state === "closed") return;
    this.state = "closed";
    clearTimeout(this.writeBackTimer);
    this.onConsole = () => {};
    this.booted?.(closed());
    this.vm?.halt();
    this.vm = null;
    this.ended("closed");
  }
}

// The CPU of the machine of exercise compiles a page after 300 jumps into it instead of 30000, so
// its compiler and the code that it calls get warm too.
const WARM_JIT_THRESHOLD = 300;

/**
 * Boots a machine that runs the "warm" command of init (../init/init.c) and is thrown away. V8
 * optimises the hot functions of the kernel and the CPU only after they ran for a while. Their
 * code is shared by all workers that got the same WebAssembly.Modules, so the first container of a
 * tab ran on baseline code.
 * @param {object} modules as for Machine
 * @param {number} [memory]
 * @returns {{done: Promise<void>, stop(): void}} stop it when a container comes: they share the cores
 */
export function exercise(modules, memory) {
  const m = new Machine({ modules, memory, jitThreshold: WARM_JIT_THRESHOLD });
  let timer;
  const done = (async () => {
    try {
      await m.boot();
      const warmed = new Promise((resolve) => {
        m.warmed = resolve;
        m.onFail = resolve;
        timer = setTimeout(resolve, 10000);
        m.closed.then(resolve, resolve);
      });
      m.line.send("warm");
      await warmed;
    } catch (e) {
      if (e?.code !== "machine-closed") console.warn("warming the code of the kernel:", e);
    } finally {
      clearTimeout(timer);
      m.close();
    }
  })();
  return { done, stop: () => m.close() };
}
