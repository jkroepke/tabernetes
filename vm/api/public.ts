// The types of the API of the pod runtime: a Linux kernel in a worker that runs linux/arm64 images in the
// browser. Experimental; tabernetes is its only user so far.
//
//   index.ts    any thread of a page: load, boot, containers, processes, network, images
//   worker.ts   the worker of the kernel (serve), with room for code of your own
//   machine.ts  the same machine without messages, for code that lives in that worker
//
// Bytes that arrive here are yours: nothing in this file is a view of the memory of a machine.

// ---- once per page --------------------------------------------------------------------------

/** The compiled modules. Load them once and use them for every machine, also in other threads. */
export interface Modules {
  readonly kernel: WebAssembly.Module;
  readonly cpu: WebAssembly.Module;
  readonly init: Uint8Array;
}

// ---- a machine: one kernel in one worker ----------------------------------------------------

export interface BootOptions {
  modules: Modules;
  /**
   * The worker for the kernel, or what starts one: worker-main.ts, or a script of yours that calls serve().
   * A function also starts one worker for all machines of the page, which compiles the hot code of their programs
   * while they go on.
   */
  worker: Worker | (() => Worker);
  /** Bytes of RAM. Default: 1 GiB. The machine takes it from the browser only when a program needs it. */
  memory?: number;
  /** Runs typical code in a second kernel after the boot, so that the browser optimises it. For the first machine of a page. */
  warm?: boolean;
  /** Messages of the kernel. The output of containers is at their processes. */
  onKernelLog?: (text: string) => void;
}

export interface Machine extends AsyncDisposable {
  readonly network: Network;
  /** Resolves after close(), rejects when the kernel or its worker failed. */
  readonly closed: Promise<void>;
  /** Before the first container starts. */
  configure(options: MachineOptions): Promise<void>;
  /** Makes a container without starting it. The containers of a machine share the network and /proc. */
  create(options: ContainerOptions): Promise<Container>;
  /** create and start. */
  run(options: ContainerOptions): Promise<Container>;
  /** Writes the volumes back that have a store. */
  sync(): Promise<void>;
  /**
   * Changes the RAM, also while programs run: up to 1 GiB, or the memory of boot() if that is more.
   * Rejects with "out-of-memory" for more than that, and for less than what programs use.
   */
  setMemory(bytes: number): Promise<void>;
  stats(): Promise<{ memory: number; /** of the programs, not of the kernel */ instructions: number; /** seconds that its CPUs worked */ cpu: number }>;
  /** Writes the volumes back (unless sync is false) and ends the kernel. */
  close(options?: { sync?: boolean }): Promise<void>;
}

export interface MachineOptions {
  hostname?: string;
  network?: NetworkOptions;
  /** Path -> file, in the root of every container. /etc/hosts and /etc/resolv.conf are made without it. */
  files?: Record<string, FileSpec>;
  /** By the name that the mounts of the containers use. */
  volumes?: Record<string, VolumeSpec>;
  /** The size of the root file system that df shows, in bytes. */
  storage?: number;
  /** The containers see the processes of each other. Without it, the program of each is PID 1. */
  sharePID?: boolean;
  /** Kernel parameters, as sysctl(8) names them: { "net.ipv4.ip_unprivileged_port_start": "0" } */
  sysctls?: Record<string, string>;
}

export type FileSpec =
  | string
  | Uint8Array
  | { data: string | Uint8Array; mode?: number; uid?: number; gid?: number }
  | { symlink: string }
  | { directory: true; mode?: number; uid?: number; gid?: number };

/** group: a volume whose files belong to this group, which may write them. */
export type VolumeSpec = { group?: number } & (
  /** An empty directory, or one with these files. It ends with the machine. */
  | { files?: Record<string, FileSpec> }
  /** size: bytes */
  | { tmpfs: true; size?: number }
  /** The files of an image. The containers must mount it read-only. */
  | { image: Image }
  /** Kept by a store of the worker (ServeOptions.volumes); name: its name there. */
  | { store: string; name?: string });

// ---- containers and processes ---------------------------------------------------------------

export interface ContainerOptions {
  image: Image;
  name?: string;
  /** Replaces the entrypoint of the image, and drops its arguments. */
  entrypoint?: string[];
  /** Replaces the arguments of the image. */
  args?: string[];
  env?: Record<string, string> | string[];
  cwd?: string;
  /** user[:group], names or numbers */
  user?: string;
  /** More groups of its processes, beside those of /etc/group in the image. */
  groups?: number[];
  /** What root may do in it ("NET_ADMIN", "CAP_CHOWN"). Without it: everything. */
  capabilities?: string[];
  /** No program gets more rights than the one that starts it (setuid, sudo). */
  noNewPrivileges?: boolean;
  /** The root file system is read-only. The volumes, /dev and /proc are not. */
  readOnly?: boolean;
  /** A terminal; stdout and stderr are one stream then. */
  tty?: boolean | TerminalSize;
  /** Without it, stdin is /dev/null. */
  stdin?: boolean;
  mounts?: Mount[];
}
export interface TerminalSize { rows: number; cols: number }
export interface Mount { volume: string; path: string; subPath?: string; readOnly?: boolean }

export interface Container {
  readonly name: string;
  /** The main process of the last start. */
  readonly process: Process | undefined;
  /** Starts it, or starts it again after it exited; its files stay. */
  start(): Promise<Process>;
  /** Runs one more program in it. Rejects with "exec-failed" when it does not start, and `errno` "ENOENT" when there is no such program. */
  exec(command: string[], options?: { tty?: boolean | TerminalSize; stdin?: boolean }): Promise<Process>;
  /** SIGTERM or the StopSignal of the image, and SIGKILL after timeoutMs (default 10000). */
  stop(options?: { timeoutMs?: number }): Promise<ExitStatus>;
}

/**
 * stdout and stderr share one window of 1 MiB: a program waits when nobody reads its output. Read
 * both, or cancel() the one that you do not need.
 */
export interface Process {
  readonly stdin: Writer;
  readonly stdout: Reader;
  readonly stderr: Reader;
  readonly exited: Promise<ExitStatus>;
  /** Default: SIGTERM. */
  kill(signal?: Signal): Promise<void>;
  resize(size: TerminalSize): void;
}
/** 128 + the signal when one ended it, as in a shell. */
export interface ExitStatus { code: number }
export type Signal = "SIGHUP" | "SIGINT" | "SIGQUIT" | "SIGKILL" | "SIGUSR1" | "SIGUSR2" | "SIGTERM" | "SIGCONT" | "SIGSTOP" | "SIGWINCH" | number;

// ---- bytes ----------------------------------------------------------------------------------

export interface Reader extends AsyncIterable<Uint8Array> {
  /** null at the end */
  read(): Promise<Uint8Array | null>;
  /** Gives the buffer of a chunk back, which saves the browser a new one. Do not use the chunk after it. */
  release(chunk: Uint8Array): void;
  /** The rest, as one array or as text. */
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  /** Drops what comes from now on. */
  cancel(): void;
  readonly stream: ReadableStream<Uint8Array>;
}
export interface Writer {
  /** Resolves when there is room for more. transfer: takes the whole buffer of data instead of a copy. */
  write(data: Uint8Array<ArrayBuffer> | string, options?: { transfer?: boolean }): Promise<void>;
  end(): Promise<void>;
  readonly stream: WritableStream<Uint8Array<ArrayBuffer>>;
}

// ---- network --------------------------------------------------------------------------------

export interface NetworkOptions {
  ip: string;
  gateway: string;
  /** HTTP on port 80 to other addresses goes out with fetch(). Default: true. */
  egress?: boolean;
  /** TCP connections of the machine to these addresses are yours; the first match counts. */
  routes?: Route[];
  /** Answers a DNS query (the message without a header of UDP). undefined: the answer without this function. */
  resolveDNS?: (query: Uint8Array<ArrayBuffer>) => Promise<Uint8Array | undefined>;
}
export interface Route {
  cidr: string;
  /**
   * The port of a connection (Network.connect with a channel, or serveConnection in a worker): the
   * bytes go there without this thread. "refuse" resets, "drop" lets the client time out.
   */
  connect(to: { ip: string; port: number }): Promise<MessagePort | "refuse" | "drop">;
}
export interface ConnectOptions {
  /** The address of the client that the machine sees. Default: the gateway. */
  from?: string;
}
export interface Network {
  /** Opens a TCP connection to a port of the machine. Rejects with "connection-refused" when nothing listens. */
  connect(port: number, options?: ConnectOptions & { signal?: AbortSignal }): Promise<Connection>;
  /**
   * The same with the bytes on your port: openConnection takes the other end, in any thread. This
   * promise does not wait for the connection; opened of the other end does.
   */
  connect(port: number, options: ConnectOptions & { channel: MessagePort }): Promise<void>;
  setEgress(allowed: boolean): void;
}
export interface Connection {
  readonly readable: Reader;
  readonly writable: Writer;
  /** Resolves when the other side accepted. */
  readonly opened: Promise<void>;
  /** Resolves when both directions ended, or one side reset it. */
  readonly closed: Promise<void>;
  abort(): void;
}

// ---- images ---------------------------------------------------------------------------------

/** What a container starts from: the image of an ImageStore, or one that you made. */
export interface Image {
  /** config of the OCI image configuration */
  readonly config: ImageConfig;
  /** The lowest layer first. */
  readonly layers: readonly Layer[];
}
export interface ImageConfig {
  Entrypoint?: string[] | null; Cmd?: string[] | null; Env?: string[] | null;
  WorkingDir?: string; User?: string; StopSignal?: string; Labels?: Record<string, string>;
}
/** The unpacked tar of a layer and the index of its files. The worker of the kernel opens them. */
export interface Layer {
  readonly id?: string;
  readonly data: FileSystemFileHandle | Blob | Uint8Array;
  readonly index: FileSystemFileHandle | Blob | Uint8Array;
  /** The directory of the store that has it: a machine keeps the store from deleting the layer. */
  readonly store?: string;
}

export interface ImageStoreOptions {
  /** Starts a worker for the pulls, and one per layer that is unpacked at the same time. */
  worker: () => Worker;
  /**
   * The mirror of each registry, by its name in an image: `{ "docker.io": "https://...", "ghcr.io":
   * "https://..." }`. A string is the mirror of docker.io. The large registries send no CORS headers,
   * so a page needs mirrors that do, and there is no default. An image of a registry without a
   * mirror comes from there directly, which needs CORS headers and no login. A mirror
   * may have a login (`https://user:password@host`, Basic auth): everyone who can read the page can
   * read it, and the mirror must allow the header `Authorization` by name. A function returns the
   * mirror of one image, or undefined.
   */
  registry?: string | Record<string, string | RegistryEndpoint> | ((image: ImageRef) => RegistryEndpoint | string | undefined | Promise<RegistryEndpoint | string | undefined>);
  /** In OPFS. Default: "webtux". */
  directory?: string;
  /** Layers at once. Default: 3. */
  parallel?: number;
}
export interface RegistryEndpoint { url: string; headers?: Record<string, string>; /** of the image there, if it has another name */ repository?: string }
export interface ImageRef { domain: string; repository: string; /** a tag or a digest */ reference: string; name: string }

export interface ImageStore {
  /** The image as the last pull of this name left it, without a request; null when a part is missing. */
  get(image: string): Promise<StoredImage | null>;
  /** Asks the registry for the image and downloads the layers that are missing. */
  pull(image: string): Promise<StoredImage>;
  /** Removes the images that were not used for longest when the store is too full, and returns the bytes that are free now. */
  prune(): Promise<number>;
  close(): void;
}
export interface StoredImage extends Image {
  /** The digest of the image configuration. */
  readonly id: string;
  readonly name: string;
  readonly digest: string;
  /** Bytes to download, compressed. */
  readonly size: number;
  /** Nothing had to be downloaded. */
  readonly present: boolean;
}

// ---- errors ---------------------------------------------------------------------------------

export type ErrorCode =
  | "unsupported-browser" | "load-failed" | "worker-failed" | "kernel-panic" | "machine-closed" | "store-closed"
  | "invalid-options" | "wrong-state"
  | "exec-failed" | "process-exited"
  | "connection-refused" | "connection-reset" | "connection-closed"
  | "image-not-found" | "no-matching-platform" | "registry-unreachable" | "registry-denied" | "digest-mismatch"
  | "bad-layer" | "no-space" | "out-of-memory";
/** Why a program did not start, by its name in errno(3). */
export type Errno = "ENOENT" | "EACCES" | "EPERM" | "ENOEXEC" | "ENOTDIR" | "EISDIR" | "ELOOP" | "E2BIG" | "ENOMEM";

// ---- the worker of a machine -----------------------------------------------------------------

// worker-main.ts is serve() and nothing else; a script of your own can keep volumes and take connections
// beside the kernel, without a message per byte.

/** A file of a volume: what a FileSystemSyncAccessHandle of the origin private file system has. */
export interface VolumeFileHandle {
  read(buffer: Uint8Array, options: { at: number }): number;
  write(buffer: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}
/**
 * The three files of a volume (volume.ts): `data` has the pages of its files, the two of `index`
 * its tree, written in turn. Empty files are a new volume. The machine holds them until it closes.
 */
export interface VolumeFiles {
  data: VolumeFileHandle;
  index: [VolumeFileHandle, VolumeFileHandle];
}
/**
 * Keeps volumes. The machine reads a page of a file when a program does, writes the pages that
 * changed back as the kernel does, and the tree every few seconds while containers run and at
 * sync(): nothing of a volume is in the memory of the worker.
 */
export interface VolumeStore {
  open(name: string): Promise<VolumeFiles>;
}

/** A TCP connection of the machine in this thread (TCPConnection of ../host/tcpip.ts). */
export interface GuestConnection {
  /** The address and the port that the machine asked for. */
  readonly ip: number[];
  readonly port: number;
  accept(): void;
  reset(): void;
  /**
   * "data" gets a view: use it during the call and never post it, which would copy the memory of
   * the machine. "shutdown": the machine sends no more. "close": the connection is gone.
   */
  on(event: "data", listener: (view: Uint8Array) => void): void;
  on(event: "connect" | "shutdown" | "close", listener: () => void): void;
  /** Copies the data. */
  write(data: Uint8Array): void;
  /** Resolves when there is room for more. */
  room(): Promise<void>;
  /** The machine stops to send, and goes on. */
  pause(): void;
  resume(): void;
  /** Ends this direction. */
  close(): void;
}

export interface ServeOptions {
  /** By the name in `store` of a volume. */
  volumes?: Record<string, VolumeStore>;
  /**
   * Takes TCP connections of the machine before the routes of the page do. The function that it
   * returns calls accept() or reset() of the connection.
   */
  onConnect?: (to: { ip: string; port: number }) => ((connection: GuestConnection) => void) | "refuse" | "drop" | undefined;
  /**
   * For pulls: a function that unpacks a layer with zstd (it may use the memory of a chunk again after
   * write), and the name of the cache of the configurations.
   */
  images?: { zstd?: (chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) => Promise<void>; cache?: string };
}
