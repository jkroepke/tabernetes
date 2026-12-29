// The API of the npm package (web/npm, `mise run npm`): createCluster starts the
// cluster, puts its terminal into an element of the page if it names one, and gives the
// page calls to run commands. The tabernetes.js of a release has it too (index.ts).
//
// The binary, the workers and the VM are files of their own (the assets of
// the package), served by the page from one directory: assets is its URL.
import "./wasm_exec.js";
import { startTerminal, type RunningTerminal, type StartedTerminal } from "./terminal.ts";
import { joinNodes } from "./join.ts";
import { guestPage, invitation } from "./guest.ts";
import { realNode } from "./realnode.ts";
import { proxyBuiltins } from "./proxy.ts";
import { proxyHost } from "./proxyhost.ts";
import { framesURL, opener } from "./open.ts";
import { isolatedWorkers } from "../../ctab/isolated.ts";
import { DEFAULT_STUN, turnOption } from "./relay.ts";
import { askForLocal } from "../../ctab/gateway.ts";
import { connections } from "./outgoing.ts";
import { findExtension as find, useExtension } from "../../ctab/extension.ts";
import { clusterFetch, clusterWebSocket } from "./fetch.ts";
import { API_SERVER, apiFetch, apiWebSocket } from "./api.ts";
import { vncBuiltins } from "./vnc.ts";
import { connectCluster } from "./tabs.ts";
import { packed } from "../../ctab/packed.ts";
import { dropWorker, preload, unsupported } from "../../ctab/vm.ts";
import { linked } from "./tour.ts";
import { running } from "./running.ts";
import { storage } from "./usage.ts";
import { waitFor } from "./wait.ts";
import { unpackFile } from "./unpacker.ts";
import type { AssetName, Builtin, Cluster, ClusterEvents, ClusterOptions, ExecResult, Extension, JoinedNode, JoinOptions, LocalJoinOptions, LocalNode, RemoteJoinOptions, WaitOptions } from "./public.ts";
import type { ProxyHost } from "./proxyhost.ts";
import type { Pods, VMFiles } from "./types.ts";
export type * from "./public.ts";

/** the URL of an asset, undefined for one that the page leaves out */
type AssetURL = (name: AssetName) => string | undefined;

/** The files of the assets directory, by the names that `files` takes. */
export const assetFiles: Readonly<{
  wasm: string;
  unzstd: string;
  gpuWorker: string;
  cluster: string;
  vmWorker: string;
  vmKernel: string;
  vmCPU: string;
  vmInit: string;
  vmNodeKernel: string;
  css: string;
  proxyWorker: string;
}> = Object.freeze({
  wasm: "tabernetes.wasm.zst",
  unzstd: "unzstd.js",
  gpuWorker: "gpuworker.js",
  cluster: "cluster.js",
  vmWorker: "vmworker.js",
  vmKernel: "vm/vmlinux.wasm.zst",
  vmCPU: "vm/a64-cpu.wasm",
  vmInit: "vm/init",
  vmNodeKernel: "vm/node/vmlinux.wasm",
  css: "xterm.css",
  proxyWorker: "proxy-sw.js",
});

// The build of the package names its assets (`mise run npm`): a new build
// gets new URLs, so the browser caches them for good, and its shared worker
// is a cluster of its own, apart from tabs that still run the old build.
const BUILD = typeof TABERNETES_BUILD === "string" ? TABERNETES_BUILD : "";
const WASM_SIZE = typeof TABERNETES_WASM_SIZE === "number" ? TABERNETES_WASM_SIZE : 0;

// The globals of the control plane (globalThis.tabernetes*) are one per
// page, and so is the cluster.
let created = false;
let left: Promise<void> = Promise.resolve(); // the end of the cluster that the page had before (destroy)

// terminalOf returns the option terminal, after the checks of the calls that start something.
function terminalOf(who: string, options: ClusterOptions, needed?: boolean) {
  // until v2.4 the element was an argument of its own
  if (options instanceof Element) throw new TypeError(`${who}: the element is an option now: ${who}({ terminal: element, ... })`);
  const { terminal } = options;
  // null is an element that the page did not find
  if ((needed || terminal !== undefined) && !(terminal instanceof Element)) throw new TypeError(`${who}: terminal must be a DOM element`);
  if (created) throw new Error(`${who}: a page runs one cluster or node at a time (destroy of the cluster ends it)`);
  return terminal as HTMLElement | undefined;
}

/**
 * The fixed words of the lists in the option `outgoing`: `{ images: [Outgoing.Backend, Outgoing.Node] }` is
 * `{ images: ["backend", "node"] }`.
 */
export const Outgoing = Object.freeze({
  /** The server of the option `backend`. */
  Backend: "backend",
  /** The browser extension of the visitor, only for images. */
  Extension: "extension",
  /** A node of `join` (Docker) while one is connected. */
  Node: "node",
} as const);

/**
 * Boots the cluster (or joins the one that another tab of the page runs)
 * and puts its terminal into the element of the option `terminal`, if there is one.
 * A page runs one cluster at a time: `destroy` ends it.
 */
export function createCluster(options: ClusterOptions = {}): Cluster {
  const element = terminalOf("createCluster", options);
  const url = urls(options);
  // these throw before anything starts
  framesURL(options.frames);
  connections(options);
  created = true;
  return start(element, options, url, options.size ?? (options.files?.wasm ? 0 : WASM_SIZE));
}

/**
 * Tells before `createCluster` whether it will boot a cluster (`null`) or join the
 * one that runs already: `tabs` is the number of tabs that are in it, 0 in the moment
 * after the last one closed. It starts nothing. Pass the same options.
 */
export async function runningCluster(options: ClusterOptions = {}): Promise<{ readonly tabs: number } | null> {
  return options.sharedWorker === false ? null : running(urls(options)("cluster"));
}

/**
 * The browser extension that gets images for this page, or `null` without one: it is not installed, or the visitor did
 * not allow this site in it. With `wait: true` it resolves once there is one, for a page that asks
 * the visitor to install it. It works before `createCluster` too.
 */
export const findExtension = (options: { wait?: boolean } = {}): Promise<Extension | null> => find(options);

// urls returns the URL of an asset by its name.
function urls({ files = {}, assets: base }: ClusterOptions): AssetURL {
  return (name) => {
    const f = files[name];
    if (f === false || f === null) return undefined;
    if (f) return new URL(f, location.href).href;
    if (base == null) throw new TypeError(`createCluster: assets (the URL of the assets) or files.${name} is required`);
    const u = new URL(assetFiles[name], new URL(String(base).replace(/\/?$/, "/"), location.href));
    if (BUILD) u.searchParams.set("v", BUILD);
    return u.href;
  };
}

/**
 * Whether this page was opened with the link of `join({ remote: true })`. The page
 * calls `createNode` then instead of `createCluster`.
 */
export const invited = (): boolean => !!invitation(location.hash);

// The browser downloads no control plane for it (guest.ts).
/**
 * Shows in the element of `terminal` that this browser can be a node of a cluster in another
 * browser, asks, and runs the pods. It takes the options of `createCluster` and uses
 * `assets`, `files`, `stun` and `turn` (or the one of `backend`). Throws when the page is not `invited()`.
 */
export function createNode(options: ClusterOptions & { terminal: HTMLElement }): void;
export function createNode(options: ClusterOptions = {}) {
  const element = terminalOf("createNode", options, true)!;
  if (!invited()) throw new Error("createNode: the address of the page has no invitation");
  startNode(element, options, urls(options));
  created = true;
}

/** createNode after the checks, for index.ts. @internal */
export function startNode(element: HTMLElement, options: ClusterOptions, url: AssetURL) {
  const { turn, images } = connections(options);
  useExtension(images);
  const vm = vmFiles(url);
  let isolated: ReturnType<typeof isolatedOf>; // made for a real node only: it needs the service worker of proxy
  guestPage(element, invitation(location.hash)!, {
    stun: options.stun ?? DEFAULT_STUN,
    turn: turnOption(turn),
    vm,
    realNode: (m, o) => realNode(m, { ...o, vm: { ...vm, isolated: (isolated ??= isolatedOf(proxyOf(options, url))) } }),
  });
}

// proxyOf returns proxyHost for the options: undefined without proxy, null when the browser has no
// service workers.
const proxyOf = (options: ClusterOptions, url: AssetURL, signal?: AbortSignal) => {
  const proxy = options.proxy === false ? undefined
    : options.proxy ?? (url("proxyWorker") && { worker: url("proxyWorker"), scope: new URL("proxy/", url("proxyWorker")!).pathname });
  return proxy ? proxyHost({ ...proxy, signal }) : undefined;
};

// Where the machines with more than one CPU run. Only Chromium has such a frame, and only it has
// userAgentData.
const isolatedOf = (host: ProxyHost | null | undefined) => (host && navigator.userAgentData ? isolatedWorkers(host) : undefined);

// vmFiles are the files of the VMs of pods, for vmAPI.
const vmFiles = (url: AssetURL): VMFiles => ({
  unzstdURL: packed(url("vmKernel")!) ? url("unzstd") : undefined,
  version: KERNEL_VERSION,
  unsupported,
  workerURL: url("vmWorker")!,
  kernelURL: url("vmKernel")!,
  severalURL: url("vmNodeKernel")!,
  cpuURL: url("vmCPU")!,
  initURL: url("vmInit")!,
});

/**
 * createCluster after the checks; index.ts calls it with the URLs of the data-* attributes.
 * Without element the terminal is not on the page. @internal
 */
export function start(element: HTMLElement | undefined, options: ClusterOptions, url: AssetURL, size = 0): Cluster {
  const { images, internet, git, relay, ...out } = connections(options), turn = turnOption(out.turn);
  const before = left;
  const gone = new AbortController(); // destroy
  const addCSS = () => {
    if (options.css === false || !url("css") || document.querySelector("link[data-tabernetes]")) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = url("css")!;
    link.dataset.tabernetes = "";
    document.head.append(link);
  };
  if (element) addCSS();
  // What the node of this tab runs. llm: language models with WebGPU
  // (k8s/tabernetes/webllm.go). Every other image runs as a container on a
  // Linux kernel in WebAssembly (vmworker.ts, k8s/tabernetes/vm.go), with the
  // image from a mirror of its registry that sends CORS headers. Without a
  // mirror, a pod on a tab node fails to pull an image of Docker Hub.
  const vm = options.pods !== false && url("vmWorker");
  if (vm) useExtension(images);
  if (internet.server && vm) askForLocal(internet.server);
  const pods: Pods = {
    gpu: url("gpuWorker"),
    vm: vm ? { ...vmFiles(url), images, internet } : undefined,
  };
  if (pods.vm) preload(pods.vm, unpackFile(pods.vm.unzstdURL));
  // The status line: the nodes, then the forwarded ports.
  const status = options.status;
  const nodes = document.createElement("span");
  const ports = document.createElement("span");
  status?.append(nodes, ports);
  // proxy and vnc register listeners of the page: they are made once, not
  // per boot.
  const host = proxyOf(options, url, gone.signal);
  const isolated = isolatedOf(host);
  if (pods.vm) pods.vm.several = !!pods.vm.severalURL && (!!isolated || crossOriginIsolated);
  const open = opener({ host, frames: framesURL(options.frames), signal: gone.signal });
  const pageBuiltins = {
    ...(host !== undefined ? proxyBuiltins({ host, status: status && ports }) : {}),
    ...(element ? vncBuiltins({ box: element.parentElement || element }) : {}),
  };
  const clusterURL = options.sharedWorker === false ? undefined : url("cluster");
  // The command lines of a link (#run=, tour.ts): of the one that opened the
  // page, and of one on the page that is clicked later. The address loses them,
  // so a reload does not bring them again.
  const linkCommands = () => {
    const c = linked(location.hash);
    if (c.length) history.replaceState(history.state, "", location.pathname + location.search);
    return c;
  };
  const links = options.links && element;
  const commands = links ? linkCommands() : [];
  if (links) {
    addEventListener("hashchange", () => {
      const c = linkCommands();
      if (c.length) void globalThis.tabernetesTerminal?.offer?.(c);
    }, { signal: gone.signal });
  }

  const listeners: { [E in keyof ClusterEvents]: Set<{ fn(data: ClusterEvents[E]): void }> } = { nodes: new Set(), progress: new Set(), busy: new Set(), stop: new Set() };
  const on: Cluster["on"] = (event, fn) => {
    if (!Object.hasOwn(listeners, event)) throw new TypeError(`on: there is no event "${event}"`);
    const l = { fn };
    listeners[event].add(l);
    return () => { listeners[event].delete(l); };
  };
  // tell calls the listeners. An error of one is the error of the page, not of the cluster.
  const tell = <E extends keyof ClusterEvents>(event: E, data: ClusterEvents[E]) => {
    if (gone.signal.aborted) return;
    for (const { fn } of [...listeners[event]]) try { fn(data); } catch (e) { reportError(e); }
  };
  if (options.onNodes) on("nodes", options.onNodes);
  if (options.onProgress) on("progress", options.onProgress);
  if (options.onBusy) on("busy", options.onBusy);
  if (options.onStop) on("stop", options.onStop);

  const custom = new Map<string, Builtin>(); // the commands of the page
  const addCommand: Cluster["addCommand"] = (name, fn) => {
    if (!/^[\w.-]+$/.test(name) || typeof fn !== "function") throw new TypeError("addCommand: takes a name of letters, digits, _, . and -, and a function");
    custom.set(name, fn);
    return () => { if (custom.get(name) === fn) custom.delete(name); };
  };
  for (const [name, fn] of Object.entries(options.builtins ?? {})) addCommand(name, fn);

  let nodeList: readonly JoinedNode[] = []; // of join.ts
  let busy = true; // the terminal has no prompt: it boots, or a command line runs
  const setBusy = (now: boolean) => {
    if (busy === now) return;
    busy = now;
    tell("busy", now);
  };
  let stopped = false; // shut down or powered off, in this tab or another one
  let powerOn: (() => void) | null | undefined = null; // of terminal.ts: the boot waits after a shutdown without a shared worker
  let readLogs: ((lines: number) => Promise<string>) | null = null; // of terminal.ts, once the boot started
  let current!: Promise<RunningTerminal>; // the terminal of the running boot: Promise<{term, exec, capture}>
  let life = new AbortController(); // of the running control plane: ends the calls that wait for it
  const over = () => life.abort(new Error("the control plane is gone"));
  let link: ReturnType<typeof connectCluster> | null = null; // to the shared worker
  let stopHere: (() => Promise<void>) | null = null; // ends the control plane of this tab
  // boot connects to the control plane and starts the terminal. reboot, and
  // Enter after a poweroff, boot again in this page (restart): the page may
  // sit behind a start button, which a reload would show again.
  const boot = async (): Promise<RunningTerminal> => {
    stopped = false; // before the first await: start asks for it right after restart
    setBusy(true);
    life = new AbortController();
    stopHere = null;
    await before;
    gone.signal.throwIfAborted();
    link = clusterURL ? connectCluster(clusterURL).catch((e) => { console.warn("tabernetes:", e); return null; }) : null;
    const cluster = await link;
    gone.signal.throwIfAborted();
    cluster?.on("exited", over);
    cluster?.on("failed", over);
    const nodesOf = joinNodes({
      image: options.nodeImage || TABERNETES_IMAGE,
      stun: options.stun ?? undefined,
      turn,
      relay: relay || undefined,
      status: status && nodes,
      onNodes(list) { nodeList = list; tell("nodes", list); },
      cluster,
      // join --here: a node in this tab
      vm: pods.vm && { ...pods.vm, isolated },
      images,
      joinPage: options.joinPage,
    });
    const t: RunningTerminal = await startTerminal(element, {
      cluster,
      pods,
      isolated,
      host: options.hostname,
      commands,
      onBusy: setBusy,
      onProgress: (p) => tell("progress", p),
      custom,
      signal: gone.signal,
      onHere(stop) { stopHere = stop; },
      onLogs(read) { readLogs = read; },
      onOff(how, go) {
        stopped = !!how;
        powerOn = go;
        if (how) tell("stop", how);
      },
      onStop(how) {
        stopped = true;
        setBusy(true);
        tell("stop", how);
      },
      wasmURL: url("wasm")!,
      workerURL: url("unzstd")!,
      wasmSize: size,
      closeNodes: nodesOf.close,
      restart: () => {
        over();
        cluster?.close();
        globalThis.tabernetesForwards?.([]); // of the cluster that is gone
        void run();
      },
      builtins: {
        ...nodesOf.builtins,
        ...pageBuiltins,
      },
      extras: (["doom", "llm"] as const).filter((name) => options[name]),
      git,
    });
    gone.signal.throwIfAborted();
    globalThis.tabernetesTerminal = t;
    if (t.capture) setBusy(false);
    t.nodes = nodesOf.api;
    // also for the page of the blog, which has no cluster object
    t.usage = async () => {
      const [{ controlPlane, machines }, nodes, disk] = await Promise.all([t.session!.usage(), nodesOf.api.usage(), storage()]);
      return { controlPlane, pods: machines, nodes, storage: disk };
    };
    return t;
  };
  const started = (t: RunningTerminal) => {
    if (!t.capture) throw new Error(`the cluster did not start: ${t.error!.message}`);
    return t as StartedTerminal;
  };
  let node: Cluster["node"]; // the one of the option node: Promise<{name, ready}>
  const run = () => {
    node = undefined;
    current = until(boot(), gone.signal).catch((e) => {
      if (gone.signal.aborted) throw e;
      if (element) element.textContent = "Tabernetes failed to start: " + e;
      console.error(e);
      throw e;
    });
    current.catch(() => {}); // it is in the console
    if (options.node) {
      node = current.then((t) => {
        return started(t).nodes.join({ ...(options.node === true ? {} : options.node), here: true }) as Promise<LocalNode>;
      });
      // the cluster runs without it, and the page may never ask for it
      node.catch((e) => { if (!gone.signal.aborted) console.warn("tabernetes: the node in this tab:", e); });
    }
    return current;
  };
  const ready = run().then((t) => { started(t); });
  ready.catch(() => {}); // the caller may never await it

  // up is the terminal of the running cluster, once it has a prompt.
  const up = async () => {
    gone.signal.throwIfAborted();
    if (stopped) throw new Error("the cluster is shut down");
    const t = await current;
    if (stopped) throw new Error("the cluster is shut down");
    return started(t);
  };
  const exec: Cluster["exec"] = async (command, { stdin, signal } = {}) => {
    const t = await until(up(), signal);
    let output = "", stdout = "", stderr = "";
    const exitCode = await until(t.capture(command, (s, isError) => {
      output += s;
      if (isError) stderr += s;
      else stdout += s;
    }, undefined, typeof stdin === "string" ? new TextEncoder().encode(stdin) : stdin, signal), life.signal, signal);
    signal?.throwIfAborted(); // it ended the command line
    return { output, stdout, stderr, exitCode };
  };
  // checked rejects with what a command said when it failed.
  const checked = async (command: string, stdin?: string): Promise<ExecResult> => {
    const r = await exec(command, { stdin });
    if (r.exitCode) throw Object.assign(new Error(r.stderr.trim() || `${command}: exit status ${r.exitCode}`), r);
    return r;
  };
  let ending: Promise<unknown> | null = null; // of a control plane that this page stops
  let destroying: Promise<void> | null = null;
  // The page is free at once, and the next cluster waits for the end of this one (left).
  const destroy = () => {
    if (destroying) return destroying;
    created = false;
    const reason = new Error("the cluster was destroyed");
    gone.abort(reason);
    life.abort(reason);
    nodes.remove();
    ports.remove();
    globalThis.tabernetesTerminal = globalThis.tabernetesForwards = undefined;
    nodeList = [];
    dropWorker();
    left = destroying = (async () => {
      await before;
      await ending?.catch(() => {});
      const shared = await link;
      if (shared) await shared.leave();
      else await stopHere?.();
      dropWorker(); // a pod may have ended in between
    })().catch((e) => console.warn("tabernetes: the end of the cluster:", e));
    return destroying;
  };
  return {
    ready,
    get terminal() { return element && !destroying ? globalThis.tabernetesTerminal?.term : undefined; },
    get node() { return node; },
    get nodes() { return nodeList; },
    get busy() { return busy; },
    exec,
    kubectl: (...args: string[]) => exec(["kubectl", ...args.map(quote)].join(" ")),
    // apply and get throw with the message of kubectl when it fails.
    apply: (manifest: string | object) => checked("kubectl apply -f -", typeof manifest === "string" ? manifest : JSON.stringify(manifest)),
    // get is kubectl get as JSON: a list without a name, the object with
    // one.
    async get(...args: string[]) {
      return JSON.parse((await checked(["kubectl", "get", ...args.map(quote), "-o", "json"].join(" "))).stdout);
    },
    // wait does not need the terminal, which the visitor may use meanwhile.
    async wait(object: string, condition: string | ((o: any) => unknown), { namespace, signal }: WaitOptions = {}): Promise<any> {
      await until(up(), signal);
      const both = AbortSignal.any([life.signal, ...(signal ? [signal] : [])]);
      return until(waitFor((path, init) => apiFetch(globalThis.tabernetes.api, path, init), object, condition, { namespace, signal: both }), both);
    },
    on,
    addCommand,
    destroy,
    // fetch is the fetch of the browser for an address of the cluster.
    async fetch(input: string | URL | Request, init?: RequestInit) {
      await up();
      return clusterFetch(globalThis.tabernetes.serve, input, init);
    },
    // WebSocket is the one of the browser for the same addresses.
    WebSocket: clusterWebSocket(async () => {
      await up();
      return globalThis.tabernetes.serve;
    }),
    // api is the Kubernetes API for the page: the URL of kube-apiserver
    // and a fetch and a WebSocket for it. They do not wait for the terminal.
    api: Object.freeze({
      server: API_SERVER,
      async fetch(input: string | URL | Request, init?: RequestInit) {
        await up();
        return apiFetch(globalThis.tabernetes.api, input, init);
      },
      WebSocket: apiWebSocket(async () => {
        await up();
        return globalThis.tabernetes.api;
      }),
    }),
    // open shows an address of the cluster in an iframe, in a sandbox.
    async open(iframe, address, opts) {
      await up();
      return open(iframe, address, opts);
    },
    // join prepares a docker node, like the command join: the page shows
    // command, and hands the line that the node prints to accept. With keep
    // the node answers through the relay (join --keep). With here the node runs
    // in this tab (join --here) and needs neither.
    async join(opts?: JoinOptions | LocalJoinOptions | RemoteJoinOptions): Promise<any> {
      const t = await up();
      // not with kubectl, which waits for the command line of the terminal
      return t.nodes.join(opts, async (name: string) => {
        const r = await apiFetch(globalThis.tabernetes.api, `/api/v1/nodes/${encodeURIComponent(name)}`).catch(() => null);
        if (!r?.ok) return false;
        return !!(await r.json()).status?.conditions?.some((c: { type: string; status: string }) => c.type === "Ready" && c.status === "True");
      });
    },
    // shell opens a shell on a node in this tab, in a terminal of its own.
    async shell(name, box, opts) {
      const t = await up();
      addCSS();
      return t.nodes.shell(name, box, opts);
    },
    // usage tells what the control plane, the pods and the nodes of this tab use.
    async usage() {
      const t = await up();
      if (!t.usage) throw new Error("the cluster did not start");
      return t.usage();
    },
    // logs does not wait for the prompt: a cluster that does not start has logs too.
    logs: async (lines = 5000) => (await readLogs?.(lines)) ?? "",
    async unjoin(name: string) {
      const t = await up();
      return t.nodes.unjoin(name);
    },
    // reset deletes the cluster with all objects, the files in ~ and the
    // images, like the command reboot, and boots a new one in this page. It
    // resolves at the new prompt. Every tab of the page boots again, or only this
    // one without the shared worker.
    async reset() {
      const t = await up();
      await (ending = t.reboot());
      await up();
    },
    // shutdown stops the control plane and the pods of every tab, like the command
    // shutdown --keep. With purge it deletes the cluster too, like poweroff.
    async shutdown({ purge = false }: { purge?: boolean } = {}) {
      const t = await up();
      await (ending = purge ? t.power(false) : t.shutdown());
    },
    // start boots the cluster again after a shutdown, like Enter in the terminal.
    async start() {
      gone.signal.throwIfAborted();
      powerOn?.();
      const t = await current;
      if (stopped) t.restart();
      await up();
    },
    async type(command: string) {
      if (!element) throw new Error("type needs a terminal: the option terminal of createCluster");
      const t = await up();
      // Ctrl-E and Ctrl-U: what the visitor has typed on the prompt goes first
      t.term.paste((busy ? "" : "\x05\x15") + command.replace(/\n?$/, "\r"));
    },
  };
}

// until settles like p, or rejects as soon as one of the signals aborts.
function until<T>(p: Promise<T>, ...signals: (AbortSignal | undefined)[]): Promise<T> {
  const signal = AbortSignal.any(signals.filter((s) => s !== undefined));
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort);
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// quote makes one shell word of s.
const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
