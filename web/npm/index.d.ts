// Types of the API of tabernetes (web/src/lib.js). The API is experimental:
// it may change in a minor release.

/** The files of the assets directory, by the names that `files` takes. */
export declare const assetFiles: Readonly<{
  wasm: string;
  unzstd: string;
  gpuWorker: string;
  cluster: string;
  vmWorker: string;
  vmWasm: string;
  vmKernel: string;
  vmInit: string;
  vmJit: string;
  vmState: string;
  css: string;
  proxyWorker: string;
}>;

export type AssetName = keyof typeof assetFiles;

/**
 * A command of the terminal, written in JavaScript. It gets the arguments
 * and writes its output with `write`; its result is the exit status.
 */
export type Builtin = (
  args: string[],
  ctx: {
    write(text: string): void;
    /** Runs a command line in the terminal and resolves to its exit status. */
    exec(command: string): Promise<number>;
    /** Reads a line from the keyboard. Rejects on Ctrl-C. */
    ask(prompt: string): Promise<string>;
    /** Whether the command line of this call still runs (Ctrl-C ends it). */
    active(): boolean;
  },
) => void | number | Promise<void | number>;

export interface ClusterOptions {
  /**
   * The URL of the directory with the assets of the package
   * (`npx tabernetes-assets <dir>` copies them there). It must be on the
   * origin of the page: the control plane runs in a SharedWorker.
   */
  assets?: string | URL;
  /** Other URLs for single assets; `false` leaves an optional one out (vmJit, vmState, css, proxyWorker). */
  files?: Partial<Record<AssetName, string | URL | false>>;
  /**
   * A pull-through mirror of Docker Hub that sends CORS headers, such as
   * `registry:3` behind a proxy that adds them. Docker Hub sends none, so
   * without a mirror pods on the tab nodes start only images that are
   * present; Docker nodes (`join`) pull as usual.
   */
  registry?: string;
  /** An element for the status line: the nodes and the forwarded ports. */
  status?: HTMLElement;
  /** The host name of the prompt. Default: tabernetes. */
  hostname?: string;
  /** Adds a link to the stylesheet of the terminal (assets/xterm.css) to the page. Default: true. */
  css?: boolean;
  /** Pods on the tab nodes (v86). `false`: no pods run in the tab. Default: true. */
  pods?: boolean;
  /**
   * The service worker of `proxy <port>` and its scope. Default: the
   * proxy-sw.js of the assets, scope `<assets>/proxy/`. `false`: no proxy.
   */
  proxy?: { worker?: string; scope?: string } | false;
  /**
   * Run the control plane in a SharedWorker, so every tab of the page is a
   * node of one cluster. `false`: each tab runs a cluster of its own.
   * Browsers without SharedWorker always do. Default: true.
   */
  sharedWorker?: boolean;
  /** The node image that `join` prints. Default: the image of this release. */
  nodeImage?: string;
  /** The STUN server of `join`; an empty string for none. */
  stun?: string;
  /** The ntfy server that `join --keep` signals through. Default: https://ntfy.sh */
  relay?: string;
  /** The size of the binary in bytes, for the progress bar. The package knows its own. */
  size?: number;
  /** More commands of the terminal, by name. */
  builtins?: Record<string, Builtin>;
}

export interface ExecResult {
  /** stdout and stderr of the command line, as the terminal would show them. */
  output: string;
  /** The exit status of the command line. */
  exitCode: number;
}

/** The parts of the xterm.js terminal that are safe to use. */
export interface Terminal {
  readonly cols: number;
  readonly rows: number;
  focus(): void;
  write(data: string | Uint8Array): void;
  clear(): void;
}

export interface Cluster {
  /** Resolves at the first prompt; rejects when the cluster did not start. */
  readonly ready: Promise<void>;
  /** The terminal, once it was created. */
  readonly terminal: Terminal | undefined;
  /**
   * Runs a command line in the shell of the terminal (a POSIX shell with
   * kubectl and small tools) without showing it, and returns its output.
   * It waits for the command line that runs in the terminal, and one typed
   * meanwhile waits for it.
   */
  exec(command: string): Promise<ExecResult>;
  /** kubectl with these arguments, each one word. */
  kubectl(...args: string[]): Promise<ExecResult>;
  /** kubectl apply of YAML or JSON text, or of an object. */
  apply(manifest: string | object): Promise<ExecResult>;
  /**
   * `kubectl get <args> -o json`, parsed: a list without a name, the object
   * with one. Rejects with the message of kubectl when it fails.
   */
  get<T = any>(...args: string[]): Promise<T>;
  /**
   * Deletes the cluster with all its objects, the files in `~` and the
   * images, like the command `reboot`, and boots a new one in this page.
   * Resolves at the new prompt. Every tab of the page boots again. Needs the
   * SharedWorker (rejects without one).
   */
  reset(): Promise<void>;
  /** Types a command line into the terminal and runs it, as if the user did. */
  type(command: string): Promise<void>;
}

/**
 * Boots the cluster (or joins the one that another tab of the page runs)
 * and puts its terminal into element. A page runs one cluster.
 */
export declare function createCluster(element: HTMLElement, options?: ClusterOptions): Cluster;
