// A machine: one Linux kernel, compiled to WebAssembly, in this worker (../host/kernel.ts), and
// the containers in it. The kernel is a wasm module and no guest: it boots in ~30 ms. Only the
// programs of the images, linux/arm64, run on an emulator (a64-cpu.wasm). There is no emulated
// PC: the kernel calls functions of the host for the console, the network and the files.
//
// This is the API for code in the worker of the kernel: calls are function calls, and bytes come
// as views of the memory of the kernel where the text says so. The page has the same things over
// messages (index.ts, worker.ts).
//
// The machine starts in two steps, so that it can boot before anybody knows what runs in it:
// boot() ends when init (../init/init.c) waits, and the first start of a container sends "go".
// The containers that are there by then come with the configuration of the machine; a machine
// with one container has its image as the root of the machine, which is the fastest start.
//
// No Node.js API in here.
import { boot } from "../host/kernel.ts";
import { cpio } from "../host/cpio.ts";
import { net } from "../host/net.ts";
import { gcm } from "../host/gcm.ts";
import { podline } from "../host/podline.ts";
import { filesIndex, modes, tabfs } from "../host/tabfs.ts";
import { WebtuxError } from "./errors.ts";
import { openSession } from "./session.ts";
import { openVolume } from "./volume.ts";
import type { BootOptions, Kernel } from "../host/kernel.ts";
import type { ExportedFile, FileEntry, LayerBlob, MountLayer, PageStore } from "../host/tabfs.ts";
import type { CompilerPort, ModuleSource } from "../host/types.ts";
import type { LayerIndex } from "./layers.ts";
import type { ContainerOptions, FileSpec, ImageConfig, TerminalSize, VolumeStore } from "./public.ts";
import type { Process, SessionRequest } from "./session.ts";

/** An image, the lowest layer first; index and blob as openIndex and openData of layers.ts return them. */
export interface MachineImage {
  config: ImageConfig;
  layers: { index: LayerIndex; blob: LayerBlob & { ended?(): void } }[];
}
/** VolumeSpec of public.ts for this thread: a store is an object, and the layers of an image are open. */
export interface MachineVolume {
  /** the files belong to this group, which may write them */
  group?: number;
  files?: Record<string, FileSpec>;
  tmpfs?: boolean;
  size?: number;
  image?: Pick<MachineImage, "layers">;
  store?: VolumeStore;
  /** the one in the store */
  name?: string;
}
/** What the machine keeps beside it. */
interface OpenVolume extends MachineVolume {
  opening?: boolean;
  opened?: ReturnType<typeof openVolume> | null;
  /** it was not saved */
  failed?: { message: string; at: number } | null;
  /** of attach: where a program of this container has mounted it */
  mounted?: { container: number; path: string };
}
/** The user of a process. */
export interface Identity { uid: number; gid: number; groups: number[] }
/** The way to the thread that compiles (spawnCompiler). */
type Compiler = CompilerPort & { terminate(): void };
/** What a kernel and its programs run on: the modules, or their bytes. */
export interface MachineModules { kernel: ModuleSource; cpu: ModuleSource; init: Uint8Array }
export interface MachineOptions {
  modules: MachineModules;
  memory?: number;
  reserve?: number;
  cpus?: number;
  spawnCPU?: () => Worker;
  spawnCompiler?: () => Compiler | undefined;
  jitThreshold?: number;
  release?: string;
  product?: string;
  onConsole?: (bytes: Uint8Array) => void;
  onFail?: (message: string) => void;
  onVolumeError?: (volume: string, error: Error) => void;
}
interface Settings {
  hostname?: string;
  files?: Record<string, FileSpec>;
  sharePID?: boolean;
  several?: boolean;
  storage?: number;
  sysctls?: Record<string, string>;
}
export interface ConfigureOptions extends Settings { ip?: string; gateway?: string; volumes?: Record<string, MachineVolume> }
export interface CreateOptions extends Omit<ContainerOptions, "image" | "groups"> {
  image: MachineImage;
  groups?: (number | string)[];
  console?: boolean;
  index?: number;
  target?: number;
  stdinOnce?: boolean;
  strictGroups?: boolean;
  terminationLog?: string;
  onOutput?: (bytes: Uint8Array) => void;
  onStart?: (identity: Identity | undefined) => void;
  onExit?: (code: number, message: string, log: string, oom: boolean | undefined) => void;
}
type State = "new" | "booting" | "ready" | "going" | "running" | "closed";
/** What init reads (../init/init.c). */
interface InitConfig {
  tmpfs: { path: string; options: string }[];
  fs: { path: string; options: string }[];
  containers: object[];
  [name: string]: unknown;
}

// The console is /dev/hvc0. The clock of the kernel is performance.now().
// No sysctl.* here: the kernel mounts /proc for them, and with several CPUs it waits for all of
// them when it unmounts it. Init sets them (sysctls in init/init.c).
const CMDLINE = "console=hvc0 quiet loglevel=3";
// The kernel takes RAM only when a program needs it, and the browser backs only what was written.
const DEFAULT_MEMORY = 2 ** 30;
const CPU_SIZE = 16 << 20; // of ../cpu/src/layout.rs
// where init expects things in the root of the machine
const CONFIG = ".tabernetes/config.json", CONTAINERS = ".tabernetes/c", VOLUMES = ".tabernetes/v", ADD = ".tabernetes/add", UPDATE = ".tabernetes/update";

// init runs programs for connections to this port (session.ts)
const EXEC_PORT = 60250;

// The persistent volumes go back to their store this often while containers run.
const WRITE_BACK_MS = 3000;
// how long a write-back waits for a kernel that writes nothing
const SYNC_WAIT_MS = 3000;
// how often a volume that cannot be saved is reported
const NOT_SAVED_MS = 60000;
const EIO = 5, ENOMEM = 12;
const exportError = (errno: number) => new Error(errno === ENOMEM ? "the machine has too little free memory to hand over the list of its files" : `the kernel could not hand over its files (errno ${errno})`);

const utf8 = new TextDecoder();
const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (x) => x.charCodeAt(0));

// A kernel for several CPUs has their module in its file, behind the number of CPUs that its image
// leaves memory for (../smp.mjs). That of a pod leaves it for one: room is the difference.
async function modulesOf({ kernel: file, cpu }: MachineModules, n: number, worker?: () => Worker): Promise<Pick<BootOptions, "vmlinux" | "cpu" | "smp"> & { room?: number }> {
  const kernel = file instanceof WebAssembly.Module ? file : await WebAssembly.compile(file);
  const [own] = WebAssembly.Module.customSections(kernel, "cpus");
  if (!own) return { vmlinux: kernel, cpu };
  const [most] = new Uint32Array(own, 0, 1);
  return { vmlinux: kernel, cpu: await WebAssembly.compile(new Uint8Array(own, 4)), smp: { cpus: worker ? Math.min(n, most) : 1, worker }, room: (most - 1) * CPU_SIZE };
}

const now = () => Math.floor(Date.now() / 1000);

const file = (data: string | Uint8Array, mode = 0o644, uid = 0, gid = 0, mtime = now()): FileEntry => ({ mode: modes.S_IFREG | mode, uid, gid, mtime, data });
const dir = (mode: number, extra?: Partial<FileEntry>): FileEntry => ({ mode: modes.S_IFDIR | mode, mtime: now(), ...extra });
const link = (target: string): FileEntry => ({ mode: modes.S_IFLNK | 0o777, mtime: now(), target });

// The entry of tabfs for a FileSpec (public.ts).
function fileEntry(f: string | Uint8Array | { data?: string | Uint8Array; symlink?: string; directory?: boolean; mode?: number; uid?: number; gid?: number }) {
  if (typeof f === "string" || f instanceof Uint8Array) return file(f);
  if (f.symlink !== undefined) return link(f.symlink);
  if (f.directory) return dir(f.mode ?? 0o755, { uid: f.uid, gid: f.gid });
  return file(f.data ?? "", f.mode, f.uid, f.gid);
}

// A file of a volume with a group, as the kubelet does it for fsGroup: the group may do what the
// owner may, and what is new in a directory belongs to it too.
function toGroup(e: FileEntry, gid: number) {
  e.gid = gid;
  const kind = e.mode & modes.S_IFMT;
  if (kind === modes.S_IFDIR) e.mode |= 0o2770;
  else if (kind === modes.S_IFREG) e.mode |= 0o660;
}

/**
 * The initramfs: init, and /dev/console, which init needs open before anything else (the kernel
 * has no built-in initramfs that brings it).
 */
const initramfs = (init: Uint8Array) => cpio([{ name: "dev", dir: true }, { name: "dev/console", dev: [5, 1] }, { name: "newroot", dir: true },
  { name: "init", mode: 0o755, data: init }]);

// linux/capability.h, by number
const CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "DAC_READ_SEARCH", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID", "SETPCAP",
  "LINUX_IMMUTABLE", "NET_BIND_SERVICE", "NET_BROADCAST", "NET_ADMIN", "NET_RAW", "IPC_LOCK", "IPC_OWNER", "SYS_MODULE", "SYS_RAWIO",
  "SYS_CHROOT", "SYS_PTRACE", "SYS_PACCT", "SYS_ADMIN", "SYS_BOOT", "SYS_NICE", "SYS_RESOURCE", "SYS_TIME", "SYS_TTY_CONFIG", "MKNOD",
  "LEASE", "AUDIT_WRITE", "AUDIT_CONTROL", "SETFCAP", "MAC_OVERRIDE", "MAC_ADMIN", "SYSLOG", "WAKE_ALARM", "BLOCK_SUSPEND", "AUDIT_READ",
  "PERFMON", "BPF", "CHECKPOINT_RESTORE"];

// The capabilities as a number for init, a bit each: undefined for all of them.
const capabilityBits = (names: string[] | undefined) => names?.reduce((bits, name) => {
  const i = CAPABILITIES.indexOf(name.toUpperCase().replace(/^CAP_/, ""));
  if (i < 0) throw new WebtuxError("invalid-options", `unknown capability ${name}`);
  return Math.floor(bits / 2 ** i) % 2 ? bits : bits + 2 ** i;
}, 0);

// The layers of an image as tabfs mounts them: the highest one first.
const tabfsLayers = (image: Pick<MachineImage, "layers">): MountLayer[] => image.layers.map((l) => ({ size: l.index.size, into: l.index.into, blob: l.blob })).reverse();

const envList = (env: ContainerOptions["env"]) => (Array.isArray(env) ? env : Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`));

// What runs in a container: its options over the config of the image, as Docker and the kubelet
// do it (an entrypoint of its own drops the Cmd of the image).
function program(image: ImageConfig, o: CreateOptions) {
  const own = o.entrypoint!?.length > 0;
  const entrypoint = own ? o.entrypoint : image.Entrypoint || [];
  const args = own ? o.args || [] : o.args?.length ? o.args : image.Cmd || [];
  const env = [...(image.Env || [])];
  for (const e of envList(o.env)) {
    const i = env.findIndex((x) => x.startsWith(e.split("=")[0] + "="));
    if (i >= 0) env[i] = e;
    else env.push(e);
  }
  return { args: [...entrypoint!, ...args], env, cwd: o.cwd || image.WorkingDir || "/", user: o.user || image.User || "" };
}

const closed = () => new WebtuxError("machine-closed", "the machine is closed");

// A container, from Machine.create.
class Container {
  declare machine: Machine;
  declare index: number;
  declare options: CreateOptions;
  declare root: string;
  declare layers: number;
  declare ran: boolean;
  declare error: string;
  declare oom: boolean | undefined;
  declare identity: Identity | undefined;
  declare waiting: null;

  constructor(machine: Machine, index: number, options: CreateOptions) {
    this.machine = machine;
    this.index = index;
    this.options = options;
    this.root = "/";
    this.layers = 0; // the number of the mount with its image, without the other files of mount 0
    this.ran = false;
    this.error = "";
    this.identity = undefined; // of its first process
    this.waiting = null;
  }

  get streams() { return !this.options.onOutput; }

  // for init
  config() {
    const o = this.options;
    return {
      name: o.name, root: this.root, ...program(o.image.config, o), console: !!o.console, stream: this.streams,
      stdin: !!o.stdin, stdinOnce: this.streams || !!o.stdinOnce, tty: !!o.tty, target: o.target,
      groups: o.groups?.map(String), caps: capabilityBits(o.capabilities), strictGroups: !!o.strictGroups, noNewPrivs: !!o.noNewPrivileges, readOnly: !!o.readOnly,
      terminationLog: o.terminationLog,
      mounts: (o.mounts ?? []).map((m) => {
        const sub = (m.subPath ?? "").split("/").filter((p) => p && p !== ".");
        if (sub.includes("..")) throw new WebtuxError("invalid-options", `the subPath of ${m.path} must not have ..`);
        if (!this.machine.volumes.has(m.volume)) throw new WebtuxError("invalid-options", `the volume ${m.volume} of ${m.path} is not in the configuration of the machine`);
        return { src: `/${[VOLUMES, m.volume, ...sub].join("/")}`, dst: m.path, ro: !!m.readOnly };
      }),
    };
  }

  /**
   * Starts the container, or starts it again after it exited; its files stay. With onOutput, what
   * happens comes to the callbacks and this returns nothing. Without, it resolves with the main
   * process (session.ts), whose output waits for the reader.
   * @param o.clean with onOutput: again with the files of its image, as Kubernetes does
   *   it. Only the volumes keep what it wrote.
   */
  start({ clean = false } = {}): Promise<Process> | undefined {
    const m = this.machine;
    if (!this.streams) {
      if (clean && this.ran) m.renew(this);
      this.ran = true;
      m.start(this);
      return undefined;
    }
    const size = typeof this.options.tty === "object" ? this.options.tty : {};
    return m.up().then(() => this.#session({ attach: true, start: true, stdin: !!this.options.stdin, ...size }));
  }

  /** Runs one more program in the container: {tty, stdin}, both may be left out. */
  async exec(cmd: string[], { tty = false, stdin = false }: { tty?: boolean | TerminalSize; stdin?: boolean } = {}) {
    await this.machine.up();
    const size = typeof tty === "object" ? tty : {};
    return this.#session({ cmd, tty: !!tty, stdin, ...size });
  }

  #session(request: Omit<SessionRequest, "container">) {
    return openSession(this.machine.connect(EXEC_PORT), { container: this.index, ...request });
  }

  kill(signal: number) { this.machine.command(`kill ${this.index} ${signal}`); }
}

export class Machine {
  declare options: MachineOptions;
  declare memory: number;
  declare reserve: number;
  declare bootMemory: number;
  declare room: number;
  declare vm: Kernel | null;
  declare compiler: Compiler | undefined;
  declare state: State;
  declare containers: Container[];
  declare volumes: Map<string, OpenVolume>;
  declare onConsole: (bytes: Uint8Array) => void;
  declare onFail: (message: string) => void;
  declare mounts: (MountLayer[] | null)[];
  declare stores: Map<number, OpenVolume>;
  declare pageStores: PageStore[];
  declare detached: Set<number>;
  declare tabfs: ReturnType<typeof tabfs>;
  declare network: ReturnType<typeof net>["network"];
  declare line: ReturnType<typeof podline>;
  declare devices: NonNullable<BootOptions["devices"]>;
  declare settings: Settings;
  declare first: Container[];
  declare queue: string[];
  declare syncs: (() => void)[];
  declare resizes: ((failure: string) => void)[];
  declare writeBackTimer: ReturnType<typeof setTimeout> | 0;
  declare writing: Promise<void> | null;
  declare again: Promise<void> | null;
  declare failure: Error | null;
  declare closed: Promise<string | number>;
  declare ended: (how: string | number) => void;
  declare failed: (error: unknown) => void;
  declare ready: Promise<this> | undefined;
  declare booted: ((failure?: Error) => void) | undefined;
  declare upping: Promise<void> | undefined;
  declare warmed: ((value?: unknown) => void) | undefined;


  /**
   * @param o.modules
   *   A kernel for several CPUs (../smp.mjs) brings its own cpu.
   * @param o.memory bytes (default 1 GiB)
   * @param o.reserve bytes up to which setMemory can go (default 1 GiB, at least memory)
   * @param o.cpus how many CPUs the machine has (default 1), up to the ones in the file of the kernel
   * @param o.spawnCPU makes the worker of another CPU, which runs run() of
   *   ../host/kernelworker.ts with the first message; the page must be cross-origin isolated
   * @param o.spawnCompiler makes the way to another thread that compiles the hot code of
   *   the programs, a worker or a port with terminate(): compileFor() of ../host/ahead.ts is at the other
   *   end. One thread is enough for all machines. Several CPUs compile their code themselves
   * @param o.jitThreshold how many instructions of a page the CPU interprets until it compiles it (0: its default)
   * @param o.release the version of the program that runs the machine, as 2.3.0: the model of the CPU in lscpu
   * @param o.product the name of the computer in /sys/class/dmi/id, up to 63 bytes (default "tabernetes")
   * @param o.onConsole what the kernel writes, and the container
   *   with `console`
   * @param o.onFail the machine failed after its boot
   * @param o.onVolumeError a volume with a store could not be saved.
   *   The machine tries it again every few seconds, and calls this again after a minute, or for another reason
   */
  constructor(o: MachineOptions) {
    this.options = o;
    this.memory = o.memory ?? DEFAULT_MEMORY;
    this.reserve = Math.max(this.memory, o.reserve ?? DEFAULT_MEMORY); // setMemory goes up to it
    this.room = 0; // of modulesOf: it comes on top of both
    this.vm = null; // of ../host/kernel.ts
    this.compiler = undefined; // of spawnCompiler
    this.state = "new"; // booting, ready, going, running, closed
    this.containers = [];
    this.volumes = new Map(); // name -> spec
    this.onConsole = o.onConsole ?? (() => {});
    this.onFail = o.onFail ?? (() => {});
    // The file systems of the machine. A mount is a list of layers, the top one first; init
    // mounts them by number. Mount 0 is the root.
    this.mounts = [];
    this.stores = new Map(); // mount -> the volume that has a store
    this.detached = new Set(); // the mounts that lost theirs (detach)
    this.pageStores = []; // by mount: where the kernel writes the pages of such a volume back
    this.tabfs = tabfs({ mounts: this.mounts, stores: this.pageStores, onExport: (id, entries) => this.#exported(id, entries), onExportFailed: (id, errno) => this.#notSaved(id, exportError(errno)) });
    const card = net({ ip: "192.168.86.100", gateway: "192.168.86.1" });
    /** the other end of the network card (../host/tcpip.ts), with hooks for connections and DNS */
    this.network = card.network;
    this.line = podline((l) => this.#line(l));
    this.devices = [this.tabfs, card, this.line, gcm()];
    this.settings = {};
    this.first = []; // the containers that start with "go"
    this.queue = []; // commands until then
    this.syncs = [];
    this.resizes = [];
    this.writeBackTimer = 0;
    this.writing = null;
    this.again = null;
    /** resolves with the reason when the kernel ends ("halt", "restart", a panic), rejects when it fails */
    this.closed = new Promise<string | number>((resolve, reject) => { this.ended = resolve; this.failed = reject; });
    this.closed.catch(() => {});
  }

  /** Boots the kernel: resolves once init waits for the containers. */
  boot() { return (this.ready ??= this.#boot()); }

  async #boot() {
    const o = this.options;
    this.state = "booting" as State;
    this.bootMemory = this.memory;
    const ready = new Promise<void>((resolve, reject) => { this.booted = (failure) => (failure ? reject(failure) : resolve()); });
    ready.catch(() => {});
    const { room = 0, ...modules } = await modulesOf(o.modules, o.cpus ?? 1, o.spawnCPU);
    this.room = room;
    if (!modules.smp && this.state !== "closed") this.compiler = o.spawnCompiler?.();
    const vm = await boot({
      ...modules, compiler: this.compiler, memory: this.memory + this.room, reserve: this.reserve + this.room,
      initrd: initramfs(o.modules.init), cmdline: CMDLINE + (o.release ? ` wasm.release=${o.release}` : "") + (o.product ? ` wasm.product="${o.product.replaceAll('"', "")}"` : ""),
      jitThreshold: o.jitThreshold ?? 0,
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

  #stopped(message: string) {
    if (this.state === "closed") return;
    if (this.state === "booting") this.booted!(new WebtuxError("kernel-panic", message));
    else this.onFail(message);
  }

  /**
   * What the machine is, before its first container starts.
   * @param o.ip of eth0, with the gateway; the machine has addresses without it too
   * @param o.files path -> FileSpec, for the root of every container; /etc/hosts and
   *   /etc/resolv.conf are made when they are not in it
   * @param o.volumes name -> VolumeSpec (public.ts); a volume with a
   *   store has it as an object here: {open(name)}, which resolves with the files of the volume (volume.ts)
   * @param o.sharePID the containers see the processes of each other, and PID 1 is the
   *   init of the machine; without it, each has a PID namespace of its own
   * @param o.several more containers come after the start: also a first one that is
   *   alone gets a root beside the one of the machine
   * @param o.storage bytes that df shows as the size of the root file system
   * @param o.sysctls name (with dots) -> value
   */
  configure({ ip, gateway, volumes, ...rest }: ConfigureOptions) {
    if (this.state === "going" || this.state === "running") throw new WebtuxError("wrong-state", "the machine runs already: configure comes before the first start");
    Object.assign(this.settings, rest);
    if (ip && gateway) this.network.setAddress(ip, gateway);
    for (const [name, v] of Object.entries(volumes ?? {})) {
      if (!/^[\w.-]+$/.test(name) || name === "." || name === "..") throw new WebtuxError("invalid-options", `${name} is no name for a volume`);
      this.volumes.set(name, v);
    }
  }

  /**
   * Makes a container without starting it.
   * @param o ContainerOptions (public.ts), and
   * @param o.image
   *   the lowest layer first; index and blob as openIndex and openData of layers.ts return them
   * @param o.console its output is the console of the machine, with the messages of
   *   the kernel (one container at most)
   * @param o.index its number, when the caller counts containers that never came here
   * @param o.target the number of a container whose processes it sees (kubectl debug)
   * @param o.onOutput gets its stdout and stderr, which never wait
   *   for a reader (a log). With console, the output is at onConsole of the machine
   * @param o.strictGroups the groups that the image has for the user in /etc/group do
   *   not count
   * @param o.onStart identity:
   *   of its first process
   * @param o.terminationLog a file in the container; what the program wrote into it
   *   (the first 4 KiB) comes with its exit
   * @param o.onExit message:
   *   why it did not start; log: of terminationLog; oom: the kernel killed it for lack of memory
   */
  create(o: CreateOptions) {
    const c = new Container(this, o.index ?? this.containers.length, o);
    this.containers[c.index] = c;
    if (this.state === "going" || this.state === "running") this.#add(c);
    return c;
  }

  /**
   * Layers that a program of the machine mounts by itself (mount -t tabfs -o index=<the number that this
   * returns>), as the containerd of a node does it. Call it once the machine runs.
   * @param image as the image of create
   */
  share(image: Pick<MachineImage, "layers">) { return this.mounts.push(tabfsLayers(image)) - 1; }

  /**
   * Opens a volume that a program of the machine mounts by itself, while the machine runs (mount -t tabfs
   * -o index=<the number that this returns>,export). It is saved like the volumes of configure.
   * @param store opens the files of the volume
   * @param mounted where the program mounts it, and in which container
   */
  async attach(name: string, store: VolumeStore, mounted: { container: number; path: string }) {
    if (/\s/.test(mounted.path)) throw new WebtuxError("invalid-options", `${mounted.path} is no place for a volume`);
    const handles = await store.open(name), close = () => { for (const h of [handles.data, ...handles.index]) h.close(); };
    if (this.state === "closed") { close(); throw closed(); }
    let opened: ReturnType<typeof openVolume>;
    try {
      opened = openVolume(handles, { onWarn: () => {} }); // as in openVolumes
    } catch (e) {
      close();
      throw e;
    }
    let index;
    try {
      ({ index } = filesIndex(opened.files, this.settings.storage));
    } catch (e) {
      opened.close();
      throw e;
    }
    const id = this.mounts.length;
    this.mounts.push([{ index, blob: opened.blob }]);
    opened.files = null!; // as in #volumes
    this.stores.set(id, { name, opened, mounted });
    this.pageStores[id] = opened.store;
    this.#writeBackSoon();
    return id;
  }

  /**
   * Closes a volume of attach. The program has saved it (syncfs) and unmounted it before. If not, a sync
   * fails from now on; with discard it does not, and what is written goes nowhere.
   */
  detach(id: number, discard = false) {
    const v = this.stores.get(id);
    if (!v?.mounted) return;
    v.opened?.close();
    this.stores.delete(id);
    delete this.pageStores[id];
    if (!discard) this.detached.add(id);
    if (v.opened) this.tabfs.release(v.opened.blob);
    this.mounts[id] = null;
  }

  // ---- the start ----

  // Starts a container with onOutput. The first ones go with the configuration.
  start(c: Container) {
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
      this.onFail((e as Error).message);
    }
  }

  #go() {
    this.state = "going";
    const { hostname, several = false, sharePID = false, sysctls = {} } = this.settings, ip = this.network.ip.join("."), gateway = this.network.gateway.join(".");
    // The configuration has the containers up to the first number that is missing: init counts
    // them. The others come after it.
    const gap = this.containers.findIndex((c) => !c), containers = gap < 0 ? this.containers : this.containers.slice(0, gap);
    const start = this.first.filter((c) => containers.includes(c)).map((c) => String(c.index));
    const conf: InitConfig = { hostname, ip, gateway, sharePID, sysctls: Object.entries(sysctls).map((s) => s.join("=")), memory: this.memory === this.bootMemory ? 0 : this.memory + this.room, start, tmpfs: [], fs: [], containers: [] };
    const files = new Map<string, FileEntry>(), { mounts } = this, alone = containers.length === 1 && !several && gap < 0;
    mounts.length = 1;
    if (!alone) {
      for (const c of containers) {
        c.root = `/${CONTAINERS}/${c.index}`;
        files.set(c.root.slice(1), dir(0o755));
        c.layers = mounts.length;
        conf.fs.push({ path: c.root, options: `index=${c.layers}` });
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
    for (const c of this.containers.slice(containers.length)) {
      if (!c) continue;
      this.#add(c);
      if (this.first.includes(c)) this.start(c);
    }
    for (const l of this.queue.splice(0)) this.line.send(l);
  }

  // The mount of the root of a container: the files of the machine over the layers of its image.
  #layers(c: Container, files = new Map<string, FileEntry>()) {
    const { files: own = {}, hostname, storage } = this.settings, ip = this.network.ip.join(".");
    files.set("etc/hosts", file(`127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n${ip}\t${hostname || "webtux"}\n`));
    files.set("etc/resolv.conf", file(`nameserver ${this.network.gateway.join(".")}\n`));
    for (const [path, f] of Object.entries(own)) files.set(path.replace(/^\/+/, ""), fileEntry(f));
    // made when the image has none; else the image says what they are
    for (const d of ["dev", "proc", "sys", "tmp"]) if (!files.has(d)) files.set(d, dir(d === "tmp" ? 0o1777 : 0o755, { implicit: true }));
    return [filesIndex(files, storage), ...tabfsLayers(c.options.image)];
  }

  // Puts the volumes into .tabernetes/v/<name>, from where init binds them into the containers.
  // One with a store (volume.ts) is a mount of its own with the option export: the kernel reads
  // its files from the store, writes its pages back to it, and hands its tree over at every sync.
  #volumes(files: Map<string, FileEntry>, conf: InitConfig) {
    for (const [name, v] of this.volumes) {
      const path = `${VOLUMES}/${name}`;
      const { group } = v;
      if (v.image) { // like the root of a container, but nothing of the machine is in it
        conf.fs.push({ path: "/" + path, options: `index=${this.mounts.length}` });
        this.mounts.push([filesIndex(new Map(), this.settings.storage), ...tabfsLayers(v.image)]);
        files.set(path, dir(0o755));
        continue;
      }
      if (v.opened) {
        if (!this.vm!.imports.has("tabfs_put")) throw new Error("this kernel cannot keep a volume in a store (it has no tabfs_put)");
        const id = this.mounts.length;
        this.stores.set(id, v);
        if (group !== undefined) for (const f of v.opened.files.values()) toGroup(f, group);
        this.pageStores[id] = v.opened.store;
        conf.fs.push({ path: "/" + path, options: `index=${id},export` });
        this.mounts.push([{ index: filesIndex(v.opened.files, this.settings.storage).index, blob: v.opened.blob }]);
        // the kernel has the tree now, not this map
        v.opened.files = null!;
        files.set(path, dir(0o755));
        continue;
      }
      const root = dir(v.files ? 0o1777 : 0o777);
      if (group !== undefined) toGroup(root, group);
      files.set(path, root);
      if (v.tmpfs) {
        const options = [v.size && `size=${v.size}`, group !== undefined && `gid=${group},mode=3777`];
        conf.tmpfs.push({ path: "/" + path, options: options.filter(Boolean).join(",") });
      }
      for (const [p, f] of Object.entries(v.files ?? {})) files.set(`${path}/${p}`, fileEntry(f));
    }
  }

  /**
   * Opens the volumes with a store. The caller does it before the first start, while it waits for
   * other things: the store opens files.
   */
  async openVolumes() {
    await Promise.all([...this.volumes].map(async ([name, v]) => {
      if (!v.store || v.opening) return;
      v.opening = true;
      const handles = await v.store.open(v.name ?? name);
      if (this.state === "closed") { for (const h of [handles.data, ...handles.index]) h.close(); return; }
      try {
        v.opened = openVolume(handles, { onWarn: () => {} }); // the next write-back says it (#notSaved)
      } catch (e) {
        for (const h of [handles.data, ...handles.index]) h.close();
        throw Object.assign(e as Error, { volume: v.name ?? name });
      }
    }));
  }

  // A container that comes when the machine runs: two more mounts, its root and its JSON for init.
  #add(c: Container) {
    const at = c.layers = this.mounts.length;
    c.root = `/${CONTAINERS}/${c.index}`;
    this.mounts.push(this.#layers(c), [filesIndex(new Map([["ctr.json", file(JSON.stringify(c.config()))]]))]);
    this.command(`mount index=${at} ${c.root}`);
    this.command(`mount index=${at + 1} /${ADD}/${c.index}`);
    this.command(`add ${c.index} /${ADD}/${c.index}/ctr.json`);
  }

  // A new root for a container that exited: one more mount of its layers.
  renew(c: Container) {
    c.layers ||= this.mounts.push(this.#layers(c)) - 1;
    this.command(`renew ${c.index} index=${c.layers} /${CONTAINERS}/${c.index}`);
  }

  /**
   * Replaces the files of a volume with files while the containers run. The top level of files has
   * directories whose names start with ".." and links into them: init adds the directories, then
   * points the links to them, one rename each, and removes what the volume has of both and files
   * does not. So a program sees the old files or the new ones.
   * @param files path -> FileSpec
   */
  updateVolume(name: string, files: Record<string, FileSpec>) {
    if (!this.volumes.has(name)) throw new WebtuxError("invalid-options", `the machine has no volume ${name}`);
    const at = this.mounts.length;
    this.mounts.push([filesIndex(new Map(Object.entries(files).map(([p, f]) => [p, fileEntry(f)])))]);
    this.command(`mount index=${at} /${UPDATE}/${at}`);
    this.command(`update ${at} /${UPDATE}/${at} /${VOLUMES}/${name}`);
  }

  // ---- the line to init ----

  command(line: string) {
    if (this.state === "running") this.line.send(line);
    else this.queue.push(line);
  }

  #line(l: string) {
    if (this.state === "booting") {
      if (l === "ready") this.booted!();
      else if (l.startsWith("fail ")) this.booted!(new WebtuxError("kernel-panic", `the VM did not boot: ${l.slice(5)}`));
      return;
    }
    const end = l.indexOf(" "), word = end < 0 ? l : l.slice(0, end), rest = end < 0 ? "" : l.slice(end + 1), sp = rest.indexOf(" ");
    const c = this.containers[Number(sp < 0 ? rest : rest.slice(0, sp))], arg = sp < 0 ? "" : rest.slice(sp + 1);
    switch (word) {
      case "user": {
        const [uid, gid, groups] = arg.split(" ");
        c.identity = { uid: Number(uid), gid: Number(gid), groups: groups.split(",").map(Number) };
        break;
      }
      case "started": c.options.onStart?.(c.identity); this.#writeBackSoon(); break;
      case "error": c.error = arg; break;
      case "exit": {
        const { error, oom } = c, [code, log = ""] = arg.split(" ");
        c.error = "";
        c.oom = false;
        for (const { blob } of c.options.image.layers) blob.ended?.();
        c.options.onExit?.(Number(code), error, utf8.decode(bytesOf(log)), oom);
        break;
      }
      case "log": c.options.onOutput?.(bytesOf(arg)); break;
      case "updated": this.mounts[rest as unknown as number] = null; break; // init has unmounted it
      case "oom": c.oom = true; break;
      case "memory": this.resizes.shift()?.(arg); break;
      case "synced": this.syncs.shift()?.(); break; // one for each command, also when nobody waits for it anymore
      case "warmed": this.warmed?.(); break;
      case "fail": this.onFail(rest); break;
    }
  }

  // sync(2) in the machine
  #sync() {
    const done = new Promise<void>((r) => this.syncs.push(r));
    for (const { mounted } of this.stores.values()) if (mounted) this.command(`syncfs ${mounted.container} ${mounted.path}`);
    this.command("sync");
    return done;
  }

  // ---- the volumes with a store ----

  #writeBackSoon() {
    if (!this.stores.size || this.writeBackTimer) return;
    this.writeBackTimer = setTimeout(async () => {
      await this.writeBack().catch(() => {}); // #notSaved said it
      this.writeBackTimer = 0;
      if (this.state !== "closed") this.#writeBackSoon();
    }, WRITE_BACK_MS);
  }

  /** Writes what the containers wrote until now to the stores of the volumes. */
  sync() { return this.writeBack(true); }

  // fresh: the containers may have written after the write-back that runs now began, so one more
  // follows it.
  writeBack(fresh?: boolean): Promise<void> {
    if (this.writing && fresh) {
      this.again ||= this.writing.catch(() => {}).then(() => { this.again = null; return this.writeBack(); });
      return this.again;
    }
    this.writing ??= this.#writeBackNow().finally(() => (this.writing = null));
    return this.writing;
  }

  // The volumes go back when the kernel hands over their trees at a sync (#exported). That may take
  // long when a lot was written or the storage is slow. A kernel that does not answer and writes
  // nothing (it died, or it is too busy) hands over nothing: what the last sync kept stays, at most
  // a few seconds old.
  async #writeBackNow() {
    if (!this.stores.size || !this.vm) return;
    this.failure = null;
    const synced = this.#sync().then(() => true);
    const written = () => [...this.stores.values()].reduce((n, v) => n + (v.opened ? v.opened.stats.writes + v.opened.stats.commits : 0), 0);
    for (let seen = -1, n: number; (n = written()) !== seen; seen = n) {
      if (await Promise.race([synced, new Promise((r) => setTimeout(r, SYNC_WAIT_MS))])) break;
    }
    const e = this.failure;
    if (e) { this.failure = null; throw e; }
  }

  // The tree of a mount with the option export, inside a sync of the kernel: the pages that it
  // wrote back are in the store of the volume, and the volume writes its index for this tree.
  #exported(id: number, entries: ExportedFile[]) {
    const v = this.stores.get(id);
    if (!v) return this.detached.has(id) ? EIO : 0;
    try {
      v.opened!.commit(entries);
      v.failed = null;
      return 0;
    } catch (e) {
      this.#notSaved(id, e as Error);
      return EIO;
    }
  }

  // A volume could not be saved. The next write-back tries it again.
  #notSaved(id: number, e: Error) {
    const v = this.stores.get(id);
    if (!v) return;
    this.failure = e;
    if (v.failed?.message === e.message && Date.now() - v.failed.at < NOT_SAVED_MS) return;
    v.failed = { message: e.message, at: Date.now() };
    const name = v.name ?? [...this.volumes].find(([, spec]) => spec === v)![0];
    console.warn(`the volume ${name} is not saved:`, e);
    this.options.onVolumeError?.(name, e);
  }

  // ---- the rest ----

  /**
   * Opens a TCP connection to a port of the machine (TCPConnection of ../host/tcpip.ts).
   * @param from the address that the machine sees, the gateway without it
   * @param to 127.0.0.1 also reaches what listens there only
   */
  connect(port: number, from?: string, to?: string) { return this.network.connect(port, from, to); }

  /** Memory in bytes, and the instructions of user code that ran. */
  stats() { return { memory: this.memory, instructions: this.vm?.icount ?? 0, cpu: (this.vm?.busy() ?? 0) / 1000 }; }

  /**
   * Gives the machine another amount of memory, also while it runs. It rejects when that is more
   * than the reserve of the machine, or less than what is in use.
   */
  async setMemory(bytes: number) {
    if (bytes === this.memory) return;
    if (bytes > this.reserve) throw new WebtuxError("out-of-memory", `a machine that started with ${this.reserve} bytes of memory cannot get more`);
    if (this.state !== "going" && this.state !== "running") { this.memory = bytes; return; } // go sets it
    const failure = await new Promise<string>((resolve) => { this.resizes.push(resolve); this.command(`memory ${bytes + this.room}`); });
    if (failure) throw new WebtuxError("out-of-memory", `the programs use more than ${bytes} bytes of memory (${failure})`);
    this.memory = bytes;
  }

  /** Ends the kernel. sync() comes first when the volumes matter. */
  close() {
    if (this.state === "closed") return;
    this.state = "closed";
    clearTimeout(this.writeBackTimer);
    for (const v of [...this.volumes.values(), ...this.stores.values()]) { v.opened?.close(); v.opened = null; }
    this.onConsole = () => {};
    this.booted?.(closed());
    this.vm?.halt();
    this.vm = null;
    this.compiler?.terminate();
    this.ended("closed");
  }
}

/**
 * The root file system of a machine that runs "warm": init starts a pod in it as "go" does, with
 * itself as the program, so the kernel runs the code of a pod start before the first pod needs it.
 * @returns a mount for ../host/tabfs.ts
 */
export const warmRoot = (init: Uint8Array) => [filesIndex(new Map([["warm", file(init, 0o755)], ["warm.json", file("{}")]]))];

// The CPU of the machine of exercise compiles a page after 10000 instructions instead of some
// 100000, so its compiler and the code that it calls get warm too (30 pages). With 300 it compiled
// 100, and the first pod was no faster for it.
const WARM_JIT_THRESHOLD = 10000;

/**
 * Boots a machine that runs the "warm" command of init (../init/init.c) and is thrown away. V8
 * optimises the hot functions of the kernel and the CPU only after they ran for a while. Their
 * code is shared by all workers that got the same WebAssembly.Modules, so the first container of a
 * tab ran on baseline code.
 * @param modules as for Machine
 * @param spawnCompiler as for Machine
 * @returns stop it when a container comes: they share the cores
 */
export function exercise(modules: MachineModules, memory: number | undefined, spawnCompiler?: MachineOptions["spawnCompiler"]) {
  const m = new Machine({ modules, memory, spawnCompiler, jitThreshold: WARM_JIT_THRESHOLD });
  m.mounts[0] = warmRoot(modules.init);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = (async () => {
    try {
      await m.boot();
      const warmed = new Promise<unknown>((resolve) => {
        m.warmed = resolve;
        m.onFail = resolve;
        timer = setTimeout(resolve, 10000);
        m.closed.then(resolve, resolve);
      });
      m.line.send("warm");
      await warmed;
    } catch (e) {
      if ((e as WebtuxError | undefined)?.code !== "machine-closed") console.warn("warming the code of the kernel:", e);
    } finally {
      clearTimeout(timer);
      m.close();
    }
  })();
  return { done, stop: () => m.close() };
}
