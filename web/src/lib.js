// The API of the npm package (web/npm, `mise run npm`): createCluster puts
// the terminal with its cluster into an element of the page and gives the
// page calls to run commands in it. index.js is the same for the page of
// the blog, configured by data-* attributes.
//
// The binary, the workers and the VM are files of their own (the assets of
// the package), served by the page from one directory: assets is its URL.
import "./wasm_exec.js";
import { startTerminal } from "./terminal.js";
import { joinNodes } from "./join.js";
import { proxyBuiltins } from "./proxy.js";
import { vncBuiltins } from "./vnc.js";
import { connectCluster } from "./tabs.js";
import { podRuntime } from "./vm.js";

// The files of the assets directory, by the names of the options.
export const assetFiles = Object.freeze({
  wasm: "tabernetes.wasm.zst",
  unzstd: "unzstd.js",
  gpuWorker: "gpuworker.js",
  cluster: "cluster.js",
  vmWorker: "vmworker.js",
  vmWasm: "v86.wasm",
  vmKernel: "vm/vmlinux",
  vmInit: "vm/init",
  vmJit: "jit.bin",
  vmState: "vmstate.bin",
  // only with podRuntime "wasm" (`mise run wasmkernel` makes them)
  podVM: "wasm/wasmvm.js",
  podKernel: "wasm/vmlinux.wasm",
  podCPU: "wasm/a64-cpu.wasm",
  podInit: "wasm/init",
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
let pageBuiltins = null;

export function createCluster(element, options = {}) {
  if (!(element instanceof Element)) throw new TypeError("createCluster: element must be a DOM element");
  if (created) throw new Error("createCluster: a page runs one cluster");
  const files = { ...options.files };
  const base = options.assets;
  const url = (name) => {
    const f = files[name];
    if (f === false || f === null) return undefined;
    if (f) return new URL(f, location.href).href;
    if (base == null) throw new TypeError(`createCluster: assets (the URL of the assets) or files.${name} is required`);
    const u = new URL(assetFiles[name], new URL(String(base).replace(/\/?$/, "/"), location.href));
    if (BUILD) u.searchParams.set("v", BUILD);
    return u.href;
  };
  created = true;
  return start(element, options, url, options.size ?? (files.wasm ? 0 : WASM_SIZE));
}

// start is createCluster after the checks; index.js calls it with the URLs
// of the data-* attributes.
export function start(element, options, url, size = 0) {
  if (options.css !== false && url("css") && !document.querySelector("link[data-tabernetes]")) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = url("css");
    link.dataset.tabernetes = "";
    document.head.append(link);
  }
  // What the node of this tab runs. llm: language models with WebGPU
  // (k8s/tabernetes/webllm.go). Every other image runs as a container in
  // v86, an x86 emulator (k8s/tabernetes/v86.go), with the image from a
  // mirror of Docker Hub that sends CORS headers. Without a mirror, a pod
  // on a tab node fails to pull its image (vmworker.js).
  const vm = options.pods !== false && url("vmWorker");
  const pods = {
    gpu: url("gpuWorker"),
    vm: vm ? {
      version: V86_VERSION,
      workerURL: vm,
      wasmURL: url("vmWasm"),
      kernelURL: url("vmKernel"),
      initURL: url("vmInit"),
      // optional: the JIT modules of the kernel (web/jit.mjs, vm.js)
      jitURL: url("vmJit"),
      // optional: the state of a booted pod VM (web/jit.mjs, vmstate.js)
      stateURL: url("vmState"),
      registry: options.registry || undefined,
      // Experimental: the kernel of the pods compiled to WebAssembly, with
      // linux/arm64 images (web/src/wasmvm.js). podRuntime (vm.js) falls
      // back to v86 where the browser cannot run it.
      pod: options.podRuntime === "wasm" ? { vmURL: url("podVM"), kernelURL: url("podKernel"), cpuURL: url("podCPU"), initURL: url("podInit") } : undefined,
    } : undefined,
  };
  // the runtime of the pods is known when the node of the tab registers
  const runtime = podRuntime(pods.vm).then((vm) => ({ ...pods, vm }));
  // The status line: the nodes, then the forwarded ports.
  const status = options.status;
  const nodes = document.createElement("span");
  const ports = document.createElement("span");
  status?.append(nodes, ports);
  // proxy and vnc register listeners of the page: they are made once, not
  // per boot.
  const proxy = options.proxy === false ? null
    : options.proxy ?? (url("proxyWorker") && { worker: url("proxyWorker"), scope: new URL("proxy/", url("proxyWorker")).pathname });
  pageBuiltins ??= {
    ...(proxy ? proxyBuiltins({ ...proxy, status: status && ports }) : {}),
    ...vncBuiltins({ box: element.parentElement || element }),
  };
  const clusterURL = options.sharedWorker === false ? undefined : url("cluster");

  let current; // the terminal of the running boot: Promise<{term, exec, capture}>
  // boot connects to the control plane and starts the terminal. reboot, and
  // Enter after a poweroff, boot again in this page (restart): the page may
  // sit behind a start button, which a reload would show again.
  const boot = async () => {
    const cluster = clusterURL
      ? await connectCluster(clusterURL).catch((e) => { console.warn("tabernetes:", e); return null; })
      : null;
    const nodesOf = joinNodes({
      image: options.nodeImage || TABERNETES_IMAGE,
      stun: options.stun ?? undefined,
      relay: options.relay || undefined,
      status: status && nodes,
      cluster,
    });
    const t = await startTerminal(element, {
      cluster,
      pods: runtime,
      host: options.hostname,
      wasmURL: url("wasm"),
      workerURL: url("unzstd"),
      wasmSize: size,
      restart: cluster && (() => {
        cluster.close();
        globalThis.tabernetesForwards?.([]); // of the cluster that is gone
        run();
      }),
      builtins: {
        ...nodesOf.builtins,
        ...pageBuiltins,
        ...options.builtins,
      },
    });
    globalThis.tabernetesTerminal = t;
    t.nodes = nodesOf.api;
    return t;
  };
  const run = () => {
    current = boot().catch((e) => {
      element.textContent = "Tabernetes failed to start: " + e;
      console.error(e);
      throw e;
    });
    return current;
  };
  const ready = run();
  ready.catch(() => {}); // the caller may never await it

  // up is the terminal of the running cluster, once it has a prompt.
  const up = async () => {
    const t = await current;
    if (!t.capture) throw new Error("the cluster did not start");
    return t;
  };
  const exec = async (command) => {
    const t = await up();
    let output = "";
    const exitCode = await t.capture(command, (s) => { output += s; });
    return { output, exitCode };
  };
  return {
    ready: ready.then(() => {}),
    get terminal() { return globalThis.tabernetesTerminal?.term; },
    exec,
    kubectl: (...args) => exec(["kubectl", ...args.map(quote)].join(" ")),
    async apply(manifest) {
      const text = typeof manifest === "string" ? manifest : JSON.stringify(manifest);
      // a here-document with a delimiter that is not in the manifest
      let eof = "EOF";
      while (text.split("\n").includes(eof)) eof += "_";
      return exec(`kubectl apply -f - <<'${eof}'\n${text.replace(/\n?$/, "\n")}${eof}`);
    },
    // get is kubectl get as JSON: a list without a name, the object with
    // one. It throws with the message of kubectl when it fails.
    async get(...args) {
      const r = await exec(["kubectl", "get", ...args.map(quote), "-o", "json"].join(" "));
      if (r.exitCode) throw Object.assign(new Error(r.output.trim()), r);
      // warnings of kubectl come before the JSON
      return JSON.parse(r.output.slice(r.output.search(/^[{[]/m)));
    },
    // join prepares a docker node, like the command join: the page shows
    // command, and hands the line that the node prints to accept. With keep
    // the node answers through the relay (join --keep).
    async join(opts) {
      const t = await up();
      return t.nodes.join(opts, async (name) => {
        const r = await exec(`kubectl get node ${quote(name)} --ignore-not-found -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}'`);
        return !r.exitCode && r.output.trim() === "True";
      });
    },
    async unjoin(name) {
      const t = await up();
      return t.nodes.unjoin(name);
    },
    // reset deletes the cluster with all objects, the files in ~ and the
    // images, like the command reboot, and boots a new one in this page. It
    // resolves at the new prompt. Every tab of the page boots again.
    async reset() {
      const t = await up();
      if (!t.reboot) throw new Error("reset needs the shared worker: the browser has none, or sharedWorker is false");
      await t.reboot();
      await up();
    },
    async type(command) {
      const t = await up();
      t.term.paste(command.replace(/\n?$/, "\r"));
    },
  };
}

// quote makes one shell word of s.
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
