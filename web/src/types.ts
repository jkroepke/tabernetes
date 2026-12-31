// Types that several files share: the calls of the Go program (k8s/tabernetes), and what the terminal
// gives its commands.
import type { Terminal } from "@xterm/xterm";
import type { MachineUse, VMOptions } from "../../ctab/types.ts";

export type { ImageConnections, Internet, Isolated, MachineUse, VMFiles, VMOptions } from "../../ctab/types.ts";

/** The Go of wasm_exec.js, with the parts of its inside that a snapshot needs (wasm.ts, hibernate.ts). */
export interface Go {
  env: Record<string, string>;
  importObject: WebAssembly.Imports;
  exited: boolean;
  mem: DataView;
  run(instance: WebAssembly.Instance): Promise<void>;
  _inst: WebAssembly.Instance;
  _values: unknown[];
  _goRefCounts: number[];
  _ids: Map<unknown, number>;
  _idPool: number[];
  _nextCallbackTimeoutID: number;
  _scheduledTimeouts: Map<number, ReturnType<typeof setTimeout>>;
  _exitPromise: Promise<void>;
  _resume(): void;
  _makeFuncWrapper(id: number): (...args: any[]) => any;
  /** the wrappers by their id (trackFuncs in hibernate.ts) */
  _funcIDs: WeakMap<object, number>;
  /** the snapshot of the build, if the binary has one (instantiate in wasm.ts) */
  snapshot?: Snapshot;
}

/** What k8s/snapshot.mjs writes into the binary. */
export interface Snapshot {
  build: string;
  env: Record<string, string>;
  /** JSON */
  constants: string;
  values: (string[] | null)[];
  refs: number[];
  idPool: number[];
  nextTimeout: number;
}

/** What the binary exports (k8s/split.mjs). */
export type GoExports = WebAssembly.Exports & {
  mem: WebAssembly.Memory;
  want?: WebAssembly.Global<"i32">;
  cold: WebAssembly.Global<"i32">;
  tables: WebAssembly.Global<"i32">;
};

/** A port of kubectl port-forward or of a load balancer (forwards.go). */
export interface Forward {
  ip?: string;
  port: number;
  target: string;
}

/** The relay, topic and key through which a tab and a node find each other. */
export interface Pairing {
  name: string;
  relay: string;
  topic: string;
  key: string;
}

/** A node that is about to join (prepareJoin in k8s/tabernetes). */
export interface JoinInfo {
  name: string;
  ip: string;
  token: string;
  ca: string;
  caHash: string;
  flannel?: unknown;
  /** of join --keep and join --kubectl */
  pairing: Pairing;
}

export interface LastJoin {
  token: string;
  port: number;
  name: string;
  paired?: boolean;
}

/** An end of a connection to a node: an RTCDataChannel, a channel of the VM (vmnode.ts) or a MessagePort. */
export type Channel = RTCDataChannel | MessagePort;
/** Opens a connection to a node. */
export type OpenChannel = (label: string) => Promise<Channel>;

/** What Go sends as the answer of a request (proxyport.go), or an error of it. */
export interface ProxyResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array<ArrayBuffer>;
}

/** Gives a request to Go, which answers on the port. gone is called when the control plane ends before. */
export type SendRequest = (request: object, port: MessagePort, gone?: () => void) => (() => void) | void;

export interface Connection {
  send(data: Uint8Array): void;
  close(): void;
}
export type Dial = (port: number, onData: (data: Uint8Array<ArrayBuffer>) => void, onClose: () => void) => Promise<Connection>;
export type Proxy = (target: string | number, method: string, path: string, headers: [string, string][], body: Uint8Array | null) => Promise<ProxyResponse>;

/** globalThis.tabernetes: the calls of main.go. A tab whose control plane is in the shared worker has only some. */
export interface ControlPlane {
  ready: Promise<void>;
  openTab(host: SessionHost): Promise<GoSession>;
  /** open sessions of tabs, and nodes that go: numbers */
  sessions(): number;
  dropping(): number;
  /** saves the last changes of the cluster now, it is resolved once Go gave them to SavedCluster.save */
  saveCluster(): Promise<void>;
  /** bytes from and to the nodes and the internet */
  traffic?(): [number, number];
  proxy: Proxy;
  serve: SendRequest;
  api: SendRequest;
  dial: Dial;
  prepareJoin(open: OpenChannel, relay?: string): Promise<JoinInfo>;
  prepareKubectl(relay: string): Promise<JoinInfo>;
  pairedNodes(): Pairing[];
  restoreNode(name: string, open: OpenChannel): Error | null | undefined;
  nodeNetwork(name: string, peer: object | null): { ip: string; cluster: string } | null;
  unjoin(name: string): Promise<void>;
  attachChannel(channel: Channel): void;
  attachPort(port: MessagePort, label: string): void;
  dropNode(name: string): void;
  nodeAway(name: string, out: boolean): void;
  volumeUnsaved(node: string, volume: string, message: string): void;
  /** of the page: runs a command line outside of the terminal (capture in terminal.ts) */
  shell?: Capture;
}

/** What the session of a tab can use of it (session.go). */
export interface SessionHost {
  status(text: string): void;
  vm?: ReturnType<typeof import("../../ctab/vm.ts").vmAPI>;
  gpu?: import("./gpu.ts").GPU;
  guest?: GuestInfo;
  /** the commands doom and llm, if the page turned them on */
  extras?: string[];
  /** servers with archives of repositories (outgoing.git), for git clone */
  git?: string[];
}

/** A browser elsewhere that runs pods (join --remote). */
export interface GuestInfo {
  cpus: number;
  memory: number;
  handheld: boolean;
  browser: string;
}

/** Bytes of the shell, or a change of the terminal: true and false for the tty mode, null when a program takes the keys. */
export type Output = Uint8Array | boolean | null;
export type OnOutput = (chunk: Output, isError?: boolean) => void;

/** What Go gives a command that is written in JavaScript. */
export interface CommandContext {
  write(text: string): void;
  stdin: string;
  dir: string;
}
export interface ShellContext extends CommandContext {
  /**
   * Runs a command line in a child of the shell, which waits for this command (execJS in shell.go). Without
   * out, its output goes where the one of this command goes, and Ctrl-C ends it too.
   */
  exec(src: string, out?: OnOutput, stdin?: Uint8Array): Running;
}
/** A command line of exec above. */
export interface Running {
  done: Promise<number>;
  cancel(): void;
}
/** Its result is the exit status. */
export type ShellBuiltin = (args: string[], ctx: ShellContext) => unknown;

/** What the terminal gives it (terminal.ts). */
export interface BuiltinContext extends CommandContext {
  term: Terminal;
  exec(command: string): Promise<number>;
  ask(prompt: string): Promise<string>;
  active(): boolean;
  signal: AbortSignal;
}
export type TerminalBuiltin = (args: string[], ctx: BuiltinContext) => unknown;
export type TerminalBuiltins = Record<string, TerminalBuiltin>;

type Awaitable<T> = T | Promise<T>;

/**
 * The session of a tab (session.go): its shell, kubectl and its kubelet. In the shared worker, the calls of
 * a tab go there and all return Promises (tabSession in bridge.ts).
 */
export interface Session {
  shell(src: string, out: OnOutput, builtins?: Record<string, ShellBuiltin>, stdin?: Uint8Array): Promise<number>;
  incomplete(src: string): Promise<boolean>;
  commands(): Promise<{ tools: string[]; builtins: string[] }>;
  key(data: string): Awaitable<boolean>;
  ack(shown: number): void;
  resize(cols: number, rows: number): unknown;
  complete(line: string, builtins: string[]): Promise<{ word: string; items: string[]; noSpace: boolean }>;
  cwd(): Awaitable<string>;
  typing(): unknown;
  cancel(): unknown;
}

/** The session as Go makes it. */
export interface GoSession extends Session {
  name: string;
  ip: string;
}

/** The session as the terminal uses it, with the files and the usage of where it runs. */
export interface TabSession extends Session {
  readFile(dir: string, path: string): Promise<Uint8Array<ArrayBuffer>>;
  writeFile(dir: string, path: string, data: Uint8Array<ArrayBuffer>): Promise<unknown>;
  usage(): Promise<{ controlPlane: MachineUse; machines: MachineUse[] }>;
}

/** Runs a command line outside of the terminal, and resolves to its exit status. */
export type Capture = (src: string, write?: (text: string, isError: boolean) => void, builtins?: Record<string, ShellBuiltin>, stdin?: Uint8Array, signal?: AbortSignal) => Promise<number>;

/** What the control plane saves in the browser (clusterState in state.ts). */
export interface SavedCluster {
  load(): Promise<Uint8Array | null>;
  save(bytes: Uint8Array): Promise<void>;
  written(): Promise<void>;
  pause(on: boolean): void;
  drop(): Promise<void>;
}

/** The parts of the binary that the control plane starts without (coldparts.ts). */
export interface PartSink {
  /** the build of the binary, as soon as it is known, and the URL of unzstd.js */
  build?(id: string, workerURL: string): void;
  add(n: number, frame: Uint8Array<ArrayBuffer>): void;
  end(): void;
}
export interface PartSource {
  take(n: number): Promise<BufferSource>;
}

/** What the pods of a tab run on. */
export interface Pods {
  gpu?: string;
  vm?: VMOptions;
}

/** What the tab tells the session in the shared worker. */
export type TabConfig = Pods & Pick<SessionHost, "extras" | "git">;

/** The servers for WebRTC (connection in relay.ts). */
export interface ICE {
  stun?: string;
  /** of turnOption: servers, or the URL that answers with them */
  turn?: RTCIceServer[] | string;
}
