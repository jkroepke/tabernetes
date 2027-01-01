// The types of the API of the npm package (lib.ts), with the documentation that a user of it reads. The
// index.d.ts of the package is made from this file and lib.ts (web/npm/types.mjs).
import type { assetFiles } from "./lib.ts";

export type AssetName = keyof typeof assetFiles;

/**
 * A command of the shell, written in JavaScript (`addCommand`, `builtins`). It gets the arguments
 * and writes its output with `write`; its result is the exit status, 0 without one. When it throws, the
 * shell shows the message and the exit status is 1. It can call the cluster, such as `cluster.get`.
 */
export type Builtin = (
  args: string[],
  ctx: {
    write(text: string): void;
    /**
     * Runs a command line as a part of this command: its output goes where the one of `write` goes. Resolves to
     * its exit status. `cluster.exec` gives you the output instead.
     */
    exec(command: string): Promise<number>;
    /** Reads a line from the keyboard. Rejects on Ctrl-C, and when the command does not run in the terminal. */
    ask(prompt: string): Promise<string>;
    /** What the command reads, such as the output of the command before it in a pipe. */
    readonly stdin: string;
    /** The working directory. */
    readonly dir: string;
    /** Aborts on Ctrl-C: for `fetch`, `cluster.exec` and `cluster.wait`. */
    readonly signal: AbortSignal;
    /** Whether the command line of this call still runs (Ctrl-C ends it). */
    active(): boolean;
  },
) => void | number | Promise<void | number>;

/** A pull-through mirror of a registry. */
export interface RegistryMirror {
  url: string;
  /** Sent with every request to the mirror. */
  headers?: Record<string, string>;
}

/** A server that has mirrors at `/mirror/<registry>/`, as a backend has them (`backend/` of the repository). */
export interface MirrorServer {
  /** Its address. A login in it, `https://user:password@host`, goes only there. */
  url: string | URL;
  /** The registries that it mirrors. Default: docker.io, ghcr.io, quay.io and registry.k8s.io. */
  registries?: string[];
}

/**
 * A connection to the images of the pods (`outgoing.images`):
 *
 * - `"backend"`: the server of the option `backend`.
 * - `"extension"`: the browser extension of Tabernetes, or another one with the same protocol ("Browser Extension" in the
 *   wiki), if the visitor has it and allowed this site in it. It asks the registry itself. `findExtension` tells
 *   whether there is one.
 * - `"node"`: a node of `join` (Docker) while one is connected. It asks the registry itself, and the pulls
 *   count for the limits of its address.
 * - a `URL`, or `{ url, registries }`: another server with the paths of a backend.
 * - mirrors by the name of their registry in an image, `{ "docker.io": "https://..." }`: any CORS proxy or
 *   pull-through mirror that sends CORS headers, such as `registry:3` behind a proxy that adds them.
 */
export type ImageConnection = "backend" | "extension" | "node" | URL | MirrorServer | Record<string, string | URL | RegistryMirror>;

/**
 * A connection of the pods to the internet (`outgoing.pods`):
 *
 * - `"backend"`: the gateway of the option `backend`, if that has a `token`.
 * - `"node"`: a node of `join` (Docker) while one is connected.
 * - a `URL`, or `{ url, token }`: another gateway.
 */
export type PodConnection = "backend" | "node" | URL | GatewayOptions;

/**
 * A connection of `git clone` to the archives of GitHub (`outgoing.git`):
 *
 * - `"backend"`: the server of the option `backend`.
 * - a `URL`, or `{ url }`: a CORS proxy with the path `/git` of a backend, such as the Cloudflare Worker of Tabernetes.
 */
export type GitConnection = "backend" | URL | { url: string | URL };

/** The connections out of the page, in the order in which it uses them. One that is not there is left out. */
export interface OutgoingOptions {
  /**
   * The connections to the images of the pods in the browser. When one does not give an image, the next one is asked,
   * unless the registry says that there is no such image. The last one is always the registry itself: that works
   * only if it sends CORS headers and needs no login, and Docker Hub sends none.
   *
   * With an index in the `backend`, pods start before their whole image is there (in Chromium), also when a
   * mirror of this list brings the image. Default: `["backend", "extension", "node"]`.
   */
  images?: readonly ImageConnection[];
  /**
   * The connections of the pods in the browser to the internet: any TCP connection, UDP, ping, and names with their real
   * addresses. The node of `join --here` has them too. The pods use the first one that is there: a server always
   * is, a node only while it is connected. Without one, a pod reaches only HTTP servers that allow the page
   * (CORS), through the `fetch` of the browser. Default: `["backend", "node"]`.
   */
  pods?: readonly PodConnection[];
  /**
   * What `git clone`, `git pull` and kustomize in the terminal use when GitHub has no more answers for the visitor:
   * its API allows 60 requests per hour and address, and a clone takes two. Before that, the browser always asks
   * GitHub itself. Only public repositories of github.com. Default: `["backend"]`.
   */
  git?: readonly GitConnection[];
}

/** A browser extension that gets images for the page (`findExtension`). */
export interface Extension {
  readonly name: string;
  readonly version: string;
  /** The registries that it knows: `["docker.io", "ghcr.io", ...]`. */
  readonly registries: readonly string[];
}

/** The gateway of a backend (`backend/` of the repository), which gives the pods the internet. */
export interface GatewayOptions {
  /**
   * Its address, `wss://backend.example.com/gateway`. A page with `https:` can use `ws:` only for
   * `localhost`. A relative URL is one on the server of the page.
   */
  url: string | URL;
  /**
   * The token that the server asks for. Everyone who can open the page can read it, and
   * reach with it what the server lets its clients reach.
   */
  token?: string;
}

/** A server of `backend/` of the repository. */
export interface BackendOptions {
  /**
   * Its address, `https://backend.example.com`. A relative URL is one on the server of the page. A login of the
   * reverse proxy in front of it, `https://user:password@backend.example.com`, goes to the mirror, the index
   * and `/turn`; the relay and the gateway cannot send one. Everyone who can open the page can read it.
   */
  url: string | URL;
  /**
   * The token of its gateway, which gives the pods the internet. Without it, the page does not use
   * the gateway. Everyone who can open the page can read it.
   */
  token?: string;
  /**
   * The registries that the backend mirrors (its `REGISTRY_MIRROR`). Default: docker.io, ghcr.io,
   * quay.io and registry.k8s.io, as in the backend.
   */
  registries?: string[];
  /**
   * The parts of the backend that the page uses, for one that runs without some of them (its
   * `FEATURES`). Default: all. A backend without a TURN server or a gateway needs no change here.
   */
  features?: ("mirror" | "index" | "relay" | "gateway" | "turn" | "git")[];
}

export interface ClusterOptions {
  /**
   * The URL of the directory with the assets of the package
   * (`npx tabernetes-assets <dir>` copies them there). It must be on the
   * origin of the page: the control plane runs in a SharedWorker.
   */
  assets?: string | URL;
  /** Other URLs for single assets; `false` leaves an optional one out (css, proxyWorker). */
  files?: Partial<Record<AssetName, string | URL | false>>;
  /**
   * One server that you run for what a browser cannot do itself ("Backend" in the wiki): it passes on
   * the images of registries, lets pods start before their whole image is there (in Chromium), is the
   * relay of `join`, and with a `token` gives the pods the internet. With a TURN server, `join` also connects
   * computers that have no direct way. `relay` and `turn` win over it. A backend on `localhost` is no relay,
   * because other computers do not reach it. Default: none, and there is no public one.
   */
  backend?: string | URL | BackendOptions;
  /**
   * Which connections the images and the pods use out of the page, and in which order ("Outgoing connections" in the
   * wiki): `{ images: [new URL("https://mirror.example.com"), "backend", "extension", "node"], pods: ["node"] }`. Everyone who
   * can open the page can read a login or a token in it. Docker nodes (`join`) use the network of their
   * computer. Default: first the `backend`, then the browser extension (only images), then a Docker node.
   */
  outgoing?: OutgoingOptions;
  /**
   * The element that gets the terminal of the cluster (xterm.js); give it a height. Without it the page
   * has only the API: `exec`, `kubectl`, `api`, `join` and the others work the same, and
   * `ready` and `onStop` tell what the terminal would show.
   */
  terminal?: HTMLElement;
  /** An element for the status line: the nodes, the forwarded ports and the load balancers. */
  status?: HTMLElement;
  /** The host name of the prompt. Default: tabernetes. */
  hostname?: string;
  /** Adds a link to the stylesheet of a terminal (assets/xterm.css) to the page, once there is one. Default: true. */
  css?: boolean;
  /**
   * Pods on the tab nodes: `linux/arm64` images on a Linux kernel that is
   * compiled to WebAssembly. They need a browser with JavaScript Promise
   * Integration (Chrome 137, Firefox 153, Safari 27); in an older one the
   * cluster runs, but its pods do not start. `false`: no pods run in the
   * tab. Default: true.
   */
  pods?: boolean;
  /**
   * The service worker of `proxy` and of the links in the status line that
   * open a forwarded port or a load balancer, and its scope. Default: the
   * proxy-sw.js of the assets, scope `<assets>/proxy/`. `false`: no proxy.
   */
  proxy?: { worker?: string; scope?: string } | false;
  /**
   * The URL of a directory on another origin than the page, with the files that
   * `npx tabernetes-assets --frames <dir> <origin of the page>` writes. With
   * it, the pages that `Cluster.open` shows may run scripts. Default: none, and
   * they run no scripts.
   */
  frames?: string | URL;
  /**
   * Run the control plane in a SharedWorker, so every tab of the page is a
   * node of one cluster. `false`: each tab runs a cluster of its own.
   * Browsers without SharedWorker always do. Default: true.
   */
  sharedWorker?: boolean;
  /** The node image that `join` prints. Default: the image of this release. */
  nodeImage?: string;
  /**
   * Start a real node in this tab at the first prompt, like `join --here`:
   * the unmodified kubelet, containerd, kube-proxy and flannel in a Linux VM.
   * `Cluster.node` tells when it is Ready, about 20 seconds after its image
   * (~180 MB) is there. It takes about 1.5 GB of memory, up to 4 GB, and CPU time
   * that the first pods would like to have. It has up to four CPU cores in Chrome and
   * Edge, if the policy of the page allows `frame-src 'self'`, else one; `{ cpus: 8 }`
   * instead of `true` allows more. Every tab of the page starts one, and
   * `reset` a new one. Needs a browser that runs pods, and a way to
   * its image in `outgoing.images`. Default: false.
   */
  node?: boolean | Omit<LocalJoinOptions, "here">;
  /**
   * The STUN server of `join`, which tells both sides their public address. An empty string for none.
   * Default: `stun:stun.l.google.com:19302`, the one of Google.
   */
  stun?: string;
  /**
   * The TURN server of `join`: two computers without a direct way reach each other through it. Either
   * the server with its login, `{ urls: "turn:turn.example.com:3478", username, credential }`, or a list of
   * them; everyone who can open the page can read that login. Or a URL that answers with servers and a
   * login, `{ iceServers: RTCIceServer[] }`: `join` asks it before each connection. `false` for none.
   * Default: the one of `backend`, else none.
   */
  turn?: RTCIceServer | RTCIceServer[] | string | URL | false;
  /** The ntfy server that `join --keep` and `join --remote` signal through. Default: the one of `backend`, else https://ntfy.sh */
  relay?: string;
  /** The page that another browser opens (`join --remote`). Default: this one, without its query. */
  joinPage?: string | URL;
  /** The size of the binary in bytes, for the progress bar. The package knows its own. */
  size?: number;
  /**
   * Take the commands of a link to the page, `#run=kubectl+get+nodes`, as the command
   * `share` makes them: the terminal puts them on the prompt, and nothing runs before the
   * visitor presses Enter. They leave the address of the page. Default: false.
   */
  links?: boolean;
  /** The first listener of the event `nodes` of `Cluster.on`. */
  onNodes?: (nodes: readonly JoinedNode[]) => void;
  /** The first listener of the event `progress`. */
  onProgress?: (progress: Progress & { readonly cached: boolean }) => void;
  /** The first listener of the event `busy`. */
  onBusy?: (busy: boolean) => void;
  /** The first listener of the event `stop`. */
  onStop?: (how: "shutdown" | "poweroff" | "reboot") => void;
  /**
   * The command `doom` of the terminal: the game [KubeDoom](https://github.com/storax/kubedoom), in which every
   * monster is a pod of the namespace `default`. **Shooting a monster deletes its pod.** The command creates the
   * namespace `kubedoom` and a Deployment `monsters` with five pods to shoot at, and shows the game on top of the
   * terminal.
   *
   * It needs the option `terminal` and a real node, from `join` or the option `node`: the game (a 126 MB image)
   * does not run on the tab nodes. `false`: the terminal has no such command, and `help`, the greeting, the tour
   * and the completion do not name it. Default: false.
   */
  doom?: boolean;
  /**
   * The command `llm [model]` of the terminal: runs a language model on the GPU of the visitor, with
   * [WebLLM](https://webllm.mlc.ai). It creates the Deployment `llm`, whose pod serves the chat API of OpenAI on
   * port 8000, and `kubectl exec -it deploy/llm -- chat` talks to the model. No server is involved.
   *
   * It needs WebGPU (Chrome or Edge on a machine with a GPU) and the asset `gpuWorker`. The first start downloads
   * the model from huggingface.co, about 1 GB for the default one (Qwen2.5 1.5B), and the browser keeps it until
   * `forget` or `reset`. `false`: the terminal has no such command, and `help`, the greeting, the tour and the
   * completion do not name it. Default: false.
   */
  llm?: boolean;
  /** The first commands of `Cluster.addCommand`, by name. */
  builtins?: Record<string, Builtin>;
}

/** How much of a download is there, in bytes. */
export interface Progress {
  readonly loaded: number;
  /** 0 when it is not known. */
  readonly total: number;
}

/** What `Cluster.on` tells, by the name of the event. */
export interface ClusterEvents {
  /** `Cluster.nodes`, each time that one of them has changed. */
  nodes: readonly JoinedNode[];
  /**
   * The progress of the binary of the control plane (~15 MB) while it downloads or comes from the
   * cache of the browser, often: for a bar. There is none when another tab has booted the cluster.
   */
  progress: Progress & { readonly cached: boolean };
  /** `Cluster.busy`, each time that it has changed: for a button that calls `type`. */
  busy: boolean;
  /**
   * The cluster was stopped, here or in another tab: `shutdown` keeps it for the next start,
   * `poweroff` and `reboot` deleted it. After `reboot` in another tab, that one boots a new cluster.
   * `Cluster.start` or Enter in the terminal starts it again in this tab.
   */
  stop: "shutdown" | "poweroff" | "reboot";
}

export interface ExecOptions {
  /** What the commands read from stdin. Default: nothing. */
  stdin?: string | Uint8Array;
  /**
   * Ends the command line, like Ctrl-C, and `exec` rejects with the reason of the signal at once. One that still waits for
   * the terminal does not start.
   */
  signal?: AbortSignal;
}

export interface WaitOptions {
  /** The namespace of the object. Default: `default`. */
  namespace?: string;
  /** Stops waiting. There is no limit without it: `AbortSignal.timeout(60_000)` is one of a minute. */
  signal?: AbortSignal;
}

/** Why `get` or `apply` rejects: the message is the one of kubectl. */
export interface CommandError extends Error, ExecResult {}

export interface ExecResult {
  /** stdout and stderr of the command line in one, as the terminal would show them. */
  output: string;
  stdout: string;
  stderr: string;
  /** The exit status of the command line. */
  exitCode: number;
}

/** Requests of the page to the kube-apiserver of the cluster. */
export interface KubernetesAPI {
  /** The URL that `fetch` takes: `https://kubernetes.default.svc`. It has no meaning outside of `fetch`. */
  readonly server: string;
  /**
   * The `fetch` of the browser for URLs below `server`, or for a path such as
   * `/api/v1/namespaces`. The user is the admin of the terminal, unless the request has
   * an `Authorization` header with another token. The body streams, for a watch or
   * the log of a pod, and an `AbortSignal` ends the request in the cluster. It waits for
   * `ready`, but not for the terminal. It needs no `this`, so it can be passed on.
   */
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /**
   * The `WebSocket` of the browser for the same URLs, with `wss:` or `https:`: for `exec`,
   * `attach` and `port-forward`. The user is the admin here too, unless a protocol
   * `base64url.bearer.authorization.k8s.io.<token>` names another one. The kube-apiserver
   * needs a protocol, such as `v5.channel.k8s.io`.
   */
  readonly WebSocket: ClusterWebSocket;
}

/**
 * The class `WebSocket` of the browser, for addresses of the cluster. The `error`
 * event has a `message`, which says why the connection did not open.
 */
export type ClusterWebSocket = typeof WebSocket;

export interface OpenOptions {
  /**
   * Gets the address in the cluster of every page that the iframe shows, for
   * example `http://web.example.com/login`: for the address bar.
   */
  onNavigate?: (address: string) => void;
}

/** The parts of the xterm.js terminal that are safe to use. */
export interface Terminal {
  readonly cols: number;
  readonly rows: number;
  focus(): void;
  write(data: string | Uint8Array): void;
  clear(): void;
}

/** A node with Docker, like `join --docker`. */
export interface JoinOptions {
  /** The default, for code that wants to say it. */
  docker?: true;
  /**
   * Pair the node, like `join --keep`: it stays in the cluster after a
   * reload, and it answers through the relay, so there is nothing to paste
   * back. `false`: it joins for this visit and ends with the last tab.
   * Default: false.
   */
  keep?: boolean;
  /** With `keep`: the ntfy server to signal through. Default: `relay` of the cluster. */
  relay?: string;
  /**
   * Docker runs on another machine than the browser: the command publishes
   * the UDP port on all interfaces instead of 127.0.0.1. Default: true with
   * `keep` or `advertise`, else false.
   */
  publish?: boolean;
  /** The IP address of the Docker machine in your network, for one that STUN does not find. */
  advertise?: string;
}

/** A node in this tab instead of one with Docker, like `join --here`. */
export interface LocalJoinOptions {
  here: true;
  /**
   * How many CPU cores the node may use, 1 to 8, and not more than the computer has. Each
   * one takes about 70 MB of memory. Default: 4.
   */
  cpus?: number;
  /** Whether `log` also gets all that the kubelet and containerd log, not only their errors. */
  verbose?: boolean;
  /** Gets the progress of the node image while it downloads. It is not called when the browser has the image. */
  onProgress?: (progress: Progress) => void;
  /** Gets the output of the node while it starts and runs. */
  log?: (text: string) => void;
}

/** A real node in this tab. It ends with the tab or with `unjoin`. */
export interface LocalNode {
  /** The name of the node in the cluster. */
  readonly name: string;
  /** Resolves once the node is Ready in the cluster. Rejects when it ends before. */
  readonly ready: Promise<void>;
}

/** Another browser as a node, on a phone or a computer, like `join --remote`. */
export interface RemoteJoinOptions {
  remote: true;
  /**
   * `virtual` (default): the kubelet stays in the browser of the cluster, and the other one runs only
   * pods, also on a phone. `real`: the other browser runs a whole node like `here`, with the unmodified
   * kubelet and containerd. That needs up to 4 GB of memory there, so a phone or tablet is refused.
   */
  kubelet?: "virtual" | "real";
  /** The page that the other browser opens, which calls `createNode`. Default: `joinPage` of the cluster. */
  page?: string | URL;
  /** The ntfy server to signal through. Default: `relay` of the cluster. */
  relay?: string;
  /** Gets what happens to the other browser. */
  onChange?: (change: RemoteChange) => void;
}

export interface RemoteChange {
  /**
   * `gone`: the browser left or its connection failed; it may come back by itself.
   * `removed`: `close` or `unjoin` ended it, and it does not come back.
   * `refused`: it could not join, `error` says why.
   */
  readonly state: "connecting" | "joined" | "gone" | "removed" | "refused";
  /** The name of the node, once it has one. */
  readonly name?: string;
  readonly error?: string;
}

/** The link for one browser. The node ends with this tab, `close` or `unjoin`. */
export interface RemoteInvitation {
  /** The link to open there. It holds a secret: show it only to the user. */
  readonly url: string;
  /** The QR code of it, the text of an `<svg>` element with a white background. */
  readonly svg: string;
  /** Resolves to the name of the node once it is Ready. Rejects when the browser was refused or removed. */
  readonly ready: Promise<string>;
  /** Drops the link, and the browser if it joined. */
  close(): void;
}

/** A node that joined, or is about to: with `join` here, in the terminal, or in another tab. */
export interface JoinedNode {
  readonly name: string;
  /** Whether it runs in this tab (`join --here`). */
  readonly here: boolean;
  /** Whether it is another browser that joined through this tab (`join --remote`). */
  readonly remote: boolean;
  /** Whether it is paired (`join --keep`): it comes back after a reload. */
  readonly keep: boolean;
  /**
   * The connection of this tab to it. `waiting`: for the answer of the node. `connected`
   * is not Ready yet: `ready` of `join` tells that, or `api.fetch`.
   */
  readonly state: "waiting" | "connecting" | "connected" | "disconnected" | "failed" | "closed";
  /**
   * Why the node in this tab ended, or why the last try to reach a paired node failed (this
   * tab goes on trying): the relay does not take the message, or the node does not answer. Else empty.
   */
  readonly error: string;
}

export interface ShellOptions {
  /** The program and its arguments. Default: bash as a login shell. */
  command?: string[];
}

/** A shell on a node in this tab, with a terminal of its own. */
export interface NodeShell {
  readonly terminal: Terminal;
  /** Resolves with the exit code of the shell; rejects when the node ends before. The terminal stays until `close`. */
  readonly exited: Promise<number>;
  /** Ends the shell and takes its terminal out of the element. */
  close(): void;
}

/** A Docker node that `join` prepared. */
export interface JoiningNode {
  /** The name of the node in the cluster. */
  readonly name: string;
  /** The `docker run` command that starts the node. It holds a secret: show it only to the user. */
  readonly command: string;
  /**
   * Resolves once the node is Ready in the cluster. Rejects when its
   * connection fails, or when it is removed (`unjoin`, `reset`) before. It has no
   * timeout: the user may never run the command.
   */
  readonly ready: Promise<void>;
  /**
   * Takes the `accept ...` line that the node prints and resolves like
   * `ready`. Rejects when the line is not one of a node; try again then. Not with
   * `keep`.
   */
  accept(answer: string): Promise<void>;
}

/** What a machine in the tab uses. `cpu` and the bytes only grow until the machine ends. */
export interface MachineUsage {
  /** The name of the pod, or of the node. */
  readonly name: string;
  /**
   * Seconds that its CPUs worked since it started, as the browser sees it: Linux in the machine counts
   * less when its programs wait often for a moment.
   */
  readonly cpu: number;
  /** Bytes of memory in use, with the kernel. */
  readonly memory: number;
  /** Bytes that its network card received. */
  readonly received: number;
  /** Bytes that its network card sent. */
  readonly sent: number;
}

export interface Usage {
  /**
   * The control plane, which all tabs share: seconds of CPU time since it started, and
   * the bytes of its WebAssembly memory.
   */
  readonly controlPlane: {
    readonly cpu: number;
    readonly memory: number;
    /** Bytes from the nodes (`join`) and of downloads (`helm`, `curl`, `kubectl apply -f <URL>`). */
    readonly received: number;
    /** Bytes to them. */
    readonly sent: number;
  };
  /** The running pods of this tab. */
  readonly pods: readonly MachineUsage[];
  /** The nodes in this tab (`join({ here: true })`). */
  readonly nodes: readonly MachineUsage[];
  /**
   * What the browser stores on the disk for the origin of the page, also what is not of the
   * cluster, in bytes; null if it does not tell. Chromium tells the parts too: `images` with the
   * volumes, the `program`, and the saved `cluster` with the files in ~. What a pod or a node writes outside
   * of a volume is in its memory.
   */
  readonly storage: {
    readonly used: number;
    readonly available: number;
    readonly images?: number;
    readonly program?: number;
    readonly cluster?: number;
  } | null;
}

export interface Cluster {
  /** Calls `listener` at each event, until the function that it returns is called. */
  on<E extends keyof ClusterEvents>(event: E, listener: (data: ClusterEvents[E]) => void): () => void;
  /**
   * Adds a command to the shell, for the terminal and `exec`, or replaces the one that the page added with this name. The commands
   * that the shell has itself, such as `kubectl` and `ls`, come first. It stays after `reset`. Returns a function that removes it.
   */
  addCommand(name: string, command: Builtin): () => void;
  /**
   * Takes the cluster off the page, for a component of React or Vue that goes: its terminal, listeners, pods and
   * nodes in this tab. What still runs in this object rejects. The browser keeps the cluster as when the tab closes, and other tabs go
   * on with it. `createCluster` works again at once and waits for the rest itself; the promise resolves when all has ended.
   */
  destroy(): Promise<void>;
  /** Resolves when commands can run (the first prompt); rejects with the reason when the cluster did not start. */
  readonly ready: Promise<void>;
  /** The terminal, once it was created; undefined without the option `terminal`. */
  readonly terminal: Terminal | undefined;
  /**
   * Runs a command line in the shell of the cluster (a POSIX shell with
   * kubectl and small tools) without showing it, and returns its output.
   * It waits for the command line that runs in the terminal, and one typed
   * meanwhile waits for it.
   */
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  /** kubectl with these arguments, each one word. */
  kubectl(...args: string[]): Promise<ExecResult>;
  /**
   * kubectl apply of YAML or JSON text, or of an object. Rejects with a `CommandError` when it fails; of several
   * objects, those in its `stdout` are applied.
   */
  apply(manifest: string | object): Promise<ExecResult>;
  /**
   * `kubectl get <args> -o json`, parsed: a list without a name, the object
   * with one. Rejects with a `CommandError` when it fails.
   */
  get<T = any>(...args: string[]): Promise<T>;
  /** Resolves once the object is deleted, or at once if there is none. */
  wait(object: string, condition: "delete", options?: WaitOptions): Promise<void>;
  /**
   * Waits for an object, `<type>/<name>` with the types of kubectl, and resolves to it. The condition is the name of
   * one in its status, such as `Available` of a Deployment or `Ready=False` of a pod, or a function
   * that gets the object after each change and tells whether it is right. The object need not exist yet. The terminal stays free
   * meanwhile. Rejects when the cluster has no such type, or stops.
   */
  wait<T = any>(object: string, condition: string | ((object: T) => boolean | Promise<boolean>), options?: WaitOptions): Promise<T>;
  /**
   * `fetch` for an address of the cluster: the host of an Ingress or an
   * HTTPRoute, the address of a Service, a pod or a node port, or
   * `http://localhost:<port>` of a `kubectl port-forward`. It takes what the
   * `fetch` of the browser takes, and there is no CORS. Certificates are not
   * checked, and cookies are kept for all requests and for `proxy`. The body
   * streams, and an `AbortSignal` ends the request in the cluster. With
   * `redirect: "manual"` it returns the redirect itself. Rejects with a
   * TypeError when nothing answers.
   */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /**
   * The `WebSocket` of the browser for the addresses of `fetch`, such as
   * `ws://web.example.com/chat`: `new cluster.WebSocket(url)`.
   */
  readonly WebSocket: ClusterWebSocket;
  /**
   * The Kubernetes API: a `fetch` and a `WebSocket` for the kube-apiserver, with the login
   * of the admin, for example `cluster.api.fetch("/api/v1/namespaces/default/pods")`.
   */
  readonly api: KubernetesAPI;
  /**
   * Shows an address of the cluster (as for `fetch`, or without the scheme) in
   * an iframe of the page. It sets the `sandbox` of the iframe. Without the option
   * `frames` the page in it runs no scripts, because it is on the origin of your page.
   * Resolves once the first page is there, also when it is an error page.
   * Another call for the same iframe takes over, and the one before rejects if
   * it still waits.
   */
  open(iframe: HTMLIFrameElement, address: string | URL, options?: OpenOptions): Promise<void>;
  /**
   * The node of the option `node`, once it starts; undefined without the
   * option. Rejects when it cannot start. After `reset` it is the new one.
   */
  readonly node: Promise<LocalNode> | undefined;
  /** The nodes of `join` that this tab knows, also paired ones of an earlier visit. */
  readonly nodes: readonly JoinedNode[];
  /**
   * Starts a real node in this tab, like `join --here`: see the option `node`.
   * Rejects when the browser or the page cannot run one.
   */
  join(options: LocalJoinOptions): Promise<LocalNode>;
  /** A link, with its QR code, that makes another browser a node, like `join --remote`. */
  join(options: RemoteJoinOptions): Promise<RemoteInvitation>;
  /** Prepares a Docker node, like the command `join`. */
  join(options?: JoinOptions): Promise<JoiningNode>;
  /**
   * Opens a shell on a node in this tab (`join({ here: true })`) in a terminal of its own, which
   * fills the element: root on the node, beside its kubelet and containerd. The node has to run
   * (its state in `nodes` is `connected`), but it need not be Ready.
   */
  shell(node: string, element: HTMLElement, options?: ShellOptions): Promise<NodeShell>;
  /**
   * What the cluster uses in this tab, for a meter: the difference of two calls is
   * the load between them. A machine that does not answer is left out.
   */
  usage(): Promise<Usage>;
  /**
   * The last lines of the control plane logs (kube-apiserver, controllers, scheduler and the
   * kubelets of the tabs), like the command `logs`. It works during the boot and after a crash.
   */
  logs(lines?: number): Promise<string>;
  /** Removes a node of `join`, also a kept one of an earlier visit. */
  unjoin(name: string): Promise<void>;
  /**
   * Deletes the cluster with all its objects, the files in `~` and the
   * images, like the command `reboot`, and boots a new one in this page.
   * Resolves at the new prompt. Every tab of the page boots again. Without a
   * SharedWorker it is the cluster of this tab, and the page does not reload.
   */
  reset(): Promise<void>;
  /**
   * Stops the control plane, the pods and the nodes in the tabs, for every tab of the page, and gives
   * their memory back. The browser keeps the cluster, the files in `~` and the images for
   * `start` or the next visit, as when the last tab closes: a pod without a controller
   * is gone, and a node of `join` too, except for a kept one. With `purge` it deletes all
   * of that, like the command `poweroff`. Without a SharedWorker it reloads the page.
   */
  shutdown(options?: { purge?: boolean }): Promise<void>;
  /** Starts the cluster again after `shutdown`. Resolves at the prompt, at once if it runs. */
  start(): Promise<void>;
  /** Whether the cluster boots, or a command line runs in the terminal: it has no prompt. */
  readonly busy: boolean;
  /**
   * Types a command line into the terminal and runs it, as if the user did. It replaces
   * what is on the prompt. While a command line runs (`busy`), that one gets the keys.
   * Rejects without the option `terminal`.
   */
  type(command: string): Promise<void>;
}
