// The container side of the tab node (k8s/tabernetes/vm.go), as host.vm
// of the session of a tab. Every pod with a container image gets its own
// worker (podworker.ts) with a Linux kernel in it. Stopping the pod ends the
// worker, and with it the VM.

import { Gateway } from "./gateway.ts";
import { toExtension } from "./extension.ts";
import { atomics } from "./isolated.ts";
import { peer, type Peer } from "./links.ts";
import { nodeGateway, nodeMirror } from "./nodegateway.ts";
import { mirrorsIn } from "./connections.ts";
import { packed } from "./packed.ts";
import { machine } from "./usage.ts";
import type { Bytes, Conn, ConnEvents, Handle, MachineUse, PodConfig, PodEvents, PodWorker, Send, StartOptions, VMOptions, WorkerFailure } from "./types.ts";

// The kernel waits for the host in the middle of a system call: that needs
// JavaScript Promise Integration. Without it the cluster runs, but no pods
// with a container image.
export const unsupported = typeof WebAssembly.Suspending === "function" ? ""
  : "this browser is too old to run containers: they need Chrome 137, Firefox 153 or Safari 27, or newer";

// The tab compiles the kernel and the CPU once and gives the
// WebAssembly.Modules to the worker of every pod. A worker that compiles the
// files itself starts with baseline code, and V8 optimises the hot functions
// again for every pod that starts while no other pod runs (it shares the
// code only between modules that are alive). The Modules of the tab keep the
// optimised code alive. compileStreaming also lets the browser keep the code
// in its cache across page loads.
const modules = new Map<string, Promise<WebAssembly.Module | undefined>>(); // URL -> Promise<WebAssembly.Module | undefined>
function wasmModule(url: string) {
  if (!modules.has(url)) {
    modules.set(url, (async () => {
      try {
        if (packed(url)) return await WebAssembly.compile(await unpack!(url));
        return await WebAssembly.compileStreaming(fetch(url));
      } catch {
        // no streaming (the MIME type, an old browser), or no decoder: the worker loads the file
        return undefined;
      }
    })());
  }
  return modules.get(url)!;
}

// unpack loads such a file and unpacks it in a worker of the page (web/src/unpacker.ts).
let unpack: ((url: string) => Promise<Bytes>) | undefined;

// preload loads and compiles the kernel and the CPU ahead of the first pod.
export function preload({ kernelURL, cpuURL }: { kernelURL: string; cpuURL: string }, unpackFile: typeof unpack) {
  if (unsupported) return;
  unpack = unpackFile;
  void wasmModule(kernelURL);
  void wasmModule(cpuURL);
}

// postStart posts the message m (start or warm) to the worker of a pod, with
// the Modules of the kernel and the CPU. Only a tab can do that: a shared
// worker cannot post a Module (messageerror), so there the tab adds them
// (relay in bridge.ts).
export async function postStart(worker: PodWorker, m: any, transfer: Transferable[] = []) {
  const several = await worker.several; // severalWorker
  if (several) { worker.postMessage({ ...m, ...several }, transfer); return; }
  m = { ...m, cpus: 1 };
  // a node is one of a kind: its worker compiles its kernel itself
  if (m.node) { worker.postMessage(m, transfer); return; }
  const [kernelModule, cpuModule] = await Promise.all([wasmModule(m.kernelURL), wasmModule(m.cpuURL)]);
  try {
    worker.postMessage({ ...m, kernelModule, cpuModule }, transfer);
  } catch {
    // the Modules do not clone (another agent cluster): without them
    worker.postMessage(m, transfer);
  }
}

// workerError describes the error event of a worker: an exception that nothing caught, and where
// it was thrown, or a script that did not load (without a message).
export function workerError(e: WorkerFailure) {
  if (!e.message) return "the script of the VM worker did not load";
  return e.filename ? `${e.message} (${e.filename.split("/").pop()}:${e.lineno}:${e.colno})` : e.message;
}

// compileWorker is the worker that compiles the hot code of the programs of all
// pods of this tab (vm/host/ahead.ts), so its memory (~8 MiB) does not
// grow with each pod. It stays when a pod ends. Without it, a pod compiles its
// code itself.
let compiler: { worker: Worker; failed: Set<() => void> } | null = null; // {worker, failed: a function for each machine that uses it}
function compileWorker(url: string) {
  if (compiler) return compiler;
  const c = (compiler = { worker: new Worker(url, { name: "compile" }), failed: new Set<() => void>() });
  c.worker.onerror = (e) => {
    e.preventDefault();
    if (compiler === c) compiler = null; // the next pod tries it again
    c.worker.terminate();
    for (const failed of c.failed) failed();
  };
  return c;
}

// podWorker makes the worker of a pod. It answers its messages about helpers
// (helper in podworker.ts) and to the browser extension, and nobody else sees them: the workers that unpack
// the layers of the image and the ones of further CPUs are workers of the tab
// too, and end with the worker of the pod. The one that compiles does not.
function podWorker(url: string) {
  const worker = new Worker(url), helpers = new Map<number, { terminate(): void }>();
  worker.addEventListener("message", (e) => {
    const m = e.data;
    if (m.type === "helper") {
      const failed = () => worker.postMessage({ type: "helperFailed", id: m.id });
      try {
        let w;
        if (m.role === "compile") {
          const c = compileWorker(url);
          w = c.worker;
          c.failed.add(failed);
          helpers.set(m.id, { terminate: () => c.failed.delete(failed) });
        } else {
          w = new Worker(url, { name: m.role });
          w.onerror = (err) => { err.preventDefault(); failed(); };
          helpers.set(m.id, w);
        }
        w.postMessage({ type: m.role, port: m.port }, [m.port]);
      } catch {
        failed();
      }
    } else if (m.type === "helperEnd") {
      helpers.get(m.id)?.terminate();
      helpers.delete(m.id);
    } else if (m.type === "extension") {
      toExtension(m.registry, m.port);
    } else {
      return;
    }
    e.stopImmediatePropagation();
  });
  const terminate = worker.terminate.bind(worker);
  worker.terminate = () => {
    for (const w of helpers.values()) w.terminate();
    helpers.clear();
    terminate();
  };
  return worker;
}

// The first pod of a tab gets a worker that is made at the prompt
// (prepareWorker): its VM is booted by then, like the VM of the spare worker
// of later pods, and it has warmed the code of the kernel and the CPU
// (podworker.ts "warm" with exercise). The tab makes it itself, also when the
// kubelet runs in the shared worker: that one is busy for seconds after the
// prompt, and a message to it and back made the worker 1-3 s late.
// takeWorker hands it to the first pod: to vmAPI in this tab, or to relay
// (bridge.ts) when the shared worker asks for a worker.
let prepared: { url: string; worker: Worker } | null = null; // {url, worker}
export function prepareWorker({ workerURL, kernelURL, cpuURL, initURL }: { workerURL: string; kernelURL: string; cpuURL: string; initURL: string }) {
  if (prepared || unsupported) return;
  try {
    const url = new URL(workerURL, location.href).href;
    const worker = podWorker(url);
    const p = (prepared = { url, worker });
    worker.onerror = (e) => { e.preventDefault(); if (prepared === p) prepared = null; };
    void postStart(worker, { type: "warm", exercise: true, kernelURL, cpuURL, initURL });
  } catch {
    // no worker: the pod makes its own
  }
}

/** ends the prepared worker: the cluster leaves the page (destroy in web/src/lib.ts) */
export function dropWorker() {
  prepared?.worker.terminate();
  prepared = null;
}

// takeWorker returns the prepared worker of url, or a new worker.
export function takeWorker(url: string) {
  const p = prepared;
  if (!p || p.url !== url) return podWorker(url);
  prepared = null;
  p.worker.onerror = null;
  return p.worker;
}

// severalWorker is the worker of a machine with more than one CPU: a node
// (vmnode.ts), or a pod that may use them. kernelURL is the kernel for that, which
// brings its CPUs. Its workers must be able to share memory: a page that is not
// isolated has them in a frame that is (isolated.ts). Where that does not work, it is the
// worker that usual() makes, and the machine has one CPU. The messages wait until the
// worker is there. several: a promise of what the start message needs for more
// than one CPU, null without them.
export function severalWorker(url: string, kernelURL: string, isolated: VMOptions["isolated"], usual: () => PodWorker): PodWorker {
  let worker: PodWorker | null = null, ended = false;
  const w: PodWorker = {
    onmessage: null,
    onerror: null,
    postMessage(m, transfer = []) { order = order.then(() => worker!.postMessage(m, transfer)); },
    terminate() { ended = true; worker?.terminate(); },
  };
  const failed = (e: WorkerFailure) => w.onerror?.({ message: e.message, filename: e.filename, lineno: e.lineno, colno: e.colno, preventDefault() {} });
  w.several = (async () => {
    let several: object | null = null;
    if (await atomics()) {
      if (!crossOriginIsolated) {
        worker = await frameWorker(url, kernelURL, isolated, failed);
        if (worker) several = {}; // the frame has the kernel
      } else {
        const kernelModule = await wasmModule(kernelURL);
        if (kernelModule) several = { kernelModule, cpuURL: undefined };
      }
    }
    worker ??= usual();
    worker.onmessage = ({ data }) => w.onmessage?.({ data });
    worker.onerror = (e) => { e.preventDefault(); failed(e); };
    if (ended) worker.terminate();
    return several;
  })();
  let order: Promise<unknown> = w.several;
  return w;
}

// frameWorker is a worker in the isolated frame, or null without one. A
// MessagePort carries its messages.
async function frameWorker(url: string, kernelURL: string, isolated: VMOptions["isolated"], failed: (e: WorkerFailure) => void): Promise<PodWorker | null> {
  const { port1, port2 } = new MessageChannel();
  const end = await isolated?.(url, kernelURL, port2, failed);
  if (!end) return null;
  const w = {
    onmessage: null,
    postMessage: (m, transfer) => port1.postMessage({ m }, transfer!),
    terminate() { port1.close(); end(); },
  } as PodWorker;
  port1.onmessage = ({ data }) => w.onmessage!({ data: data.m });
  return w;
}

// vmAPI is the container runtime of a tab. spawn starts the worker: in the shared worker it is a worker of the tab
// (bridge.ts), since a shared worker cannot start workers.
export function vmAPI({ version, unsupported, workerURL, kernelURL, cpuURL, severalURL, several, initURL, images, internet, tab, spawn, node, isolated, noSpare }: VMOptions) {
  const abs = (u: string) => new URL(u, location.href).href;
  const url = abs(workerURL), severalKernel = abs(severalURL!);
  const files = { kernelURL: node ? severalKernel : abs(kernelURL), cpuURL: node ? undefined : abs(cpuURL), initURL: abs(initURL) };
  const newWorker = (): PodWorker => (spawn ? spawn(url, { direct: true }) : takeWorker(url));
  // the worker of a machine that may use more than one CPU
  const newSeveral = (): PodWorker => (spawn ? spawn(url, { direct: true, several: severalKernel }) : severalWorker(url, severalKernel, isolated, () => (node ? podWorker(url) : takeWorker(url))));
  // A spare worker boots the VM of the next pod ahead of time (podworker.ts
  // "warm"): it is made 2 s after a pod of this tab has started, and the
  // next pod takes it. That saves the start of the worker and the boot of
  // the VM.
  let spare: PodWorker | null = null;
  const warmUp = () => {
    const w = newWorker();
    w.onerror = (e) => { e.preventDefault(); if (spare === w) spare = null; };
    const m = { type: "warm", ...files };
    if (spawn) w.postMessage(m);
    else void postStart(w, m);
    spare = w;
  };
  // Not while the pod that just started needs the CPU most.
  let timer: ReturnType<typeof setTimeout> | 0 = 0;
  const warmSoon = () => {
    if (spare || timer || node || noSpare) return;
    timer = setTimeout(() => { timer = 0; if (!spare) warmUp(); }, 2000);
  };
  // for the names that Go asks for; each worker has its own
  const server = !node && internet?.server ? new Gateway(internet.server) : undefined;
  const byNode = !node && internet?.node ? new Gateway(() => nodeGateway.connect(tab)) : undefined;
  const stopping = new Set<Promise<void>>(); // promises of machines that write back their volumes
  const running = new Map<Handle, string>(); // the handles of the VMs whose first container runs -> their name
  const machines = new Set<() => void>(); // what ends each machine at once
  return {
    version, // of the kernel, for the node
    /** what each of the machines uses (usage.ts) */
    usage: async () => (await Promise.all([...running].map(([handle, name]) => machine(handle, name)))).filter(Boolean) as MachineUse[],
    /** resolves once the machines that were told to stop have written back their volumes */
    stopped: () => Promise.all(stopping),
    /** ends all machines at once, without a write-back: the cluster is gone, and its volumes too */
    close() {
      clearTimeout(timer);
      spare?.terminate();
      spare = null;
      for (const end of machines) end();
      server?.close();
      byNode?.close();
    },
    unsupported, // why this browser runs no containers, or ""
    registry: mirrorsIn(images), // for helm
    // asks for the names outside the cluster (k8s/tabernetes/clusternet.go); without it, fetch() stands for them
    get internet() { return byNode && nodeGateway.available ? byNode : server; },

    // start pulls the images and boots the VM.
    start(opts: StartOptions, on: PodEvents): Handle {
      const worker = node || opts.cpus > 1 && several ? newSeveral() : spare || newWorker();
      if (worker === spare) spare = null;
      const conns = new Map<number, ConnEvents>();
      const asked: ((seconds: number) => void)[] = []; // the calls of cpuTime that wait
      let next = 1;
      // persistent volumes: the worker writes them back before it ends
      const hasPV = (c?: PodConfig) => Object.values(c?.volumes || {}).some((v) => v.pv);
      let pv = hasPV(opts.config), flushed: (() => void) | null = null, flushing: ((ms?: number) => void) | null = null;
      worker.onmessage = ({ data: m }) => {
        switch (m.type) {
          // i: the container, by its index in opts.containers (or in add)
          case "pulling": on.pulling(m.i); break;
          case "progress": on.progress?.({ loaded: m.loaded, total: m.total }); break;
          case "pulled": on.pulled(m.i, m); break;
          case "started": if (!handle.ended) running.set(handle, opts.hostname); on.started(m.i, m); warmSoon(); break;
          case "console": on.console(m.data); break;
          case "log": on.log(m.i, m.data); break;
          case "exit": on.exit(m.i, m.code, m.message || "", m.log || "", !!m.oom); break;
          case "memory": on.memory?.(m.bytes, m.message || ""); break;
          // without i: the pod (the VM) failed, or it did not get the persistent volume
          case "error": on.error(m.message, !!m.pull, !!m.never, m.i ?? -1, m.volume || ""); break;
          case "volumes": pv = m.open > 0; break; // of a node (ntab/nodevolumes.ts)
          case "unsaved": on.unsaved?.(m.volume, m.message); break;
          case "conn": {
            const c = conns.get(m.id);
            if (!c) break;
            if (m.event === "connect") c.onConnect();
            else if (m.event === "data") c.onData(m.data);
            else if (m.event === "eof") c.onEnd();
            else { conns.delete(m.id); c.onClose(); }
            break;
          }
          case "flushing": flushing?.(m.ms); break;
          case "flushed": flushed?.(); break;
          case "cpu time": for (const f of asked.splice(0)) f(m.seconds); break;
          case "gateway": void nodeGateway.connect(tab).then((port) => send({ type: "gateway", port }, port ? [port] : [])); break;
          case "mirror": void nodeMirror.connect(tab).then((port) => send({ type: "mirror", port }, port ? [port] : [])); break;
          case "dial": on.dial?.(m.id, m.proto, m.ip, m.port, m.via); break;
          case "dns": on.dns?.(m.query, (answer) => send({ type: "dns", id: m.id, answer })); break;
        }
      };
      worker.onerror = (e) => { e.preventDefault(); on.error(workerError(e), false, false, -1, ""); };
      const start = {
        type: "start",
        ...opts,
        images,
        internet,
        nodeOnline: nodeGateway.available,
        ...files,
      };
      // With spawn, the tab adds the Modules when it passes the message on.
      // Without, this is the tab: what follows waits for the start message.
      let order: Promise<unknown> = spawn ? Promise.resolve(worker.postMessage(start)) : postStart(worker, start);
      const send: Send = (m, transfer = []) => { order = order.then(() => worker.postMessage(m, transfer)); };
      const unwatch = internet?.node ? nodeGateway.watch((available) => send({ type: "internet", available })) : () => {};
      // A TCP connection: write(data), end() sends a FIN, close() ends it,
      // read(n) tells that n bytes of onData are read (for a connection with
      // flow: the pod waits for a reader that falls behind). What Go writes
      // in one run goes to the worker as one message: each one costs the
      // worker a wake-up. owned: the caller does not use data again.
      const conn = (id: number): Conn => {
        let parts: Bytes[] = [], size = 0;
        const flush = () => {
          if (!size) return;
          const b = parts.length === 1 ? parts[0] : new Uint8Array(size);
          if (parts.length > 1) { let o = 0; for (const p of parts) { b.set(p, o); o += p.length; } }
          parts = []; size = 0;
          send({ type: "write", id, data: b }, [b.buffer]);
        };
        return {
          write(data, owned) {
            if (!data.length) return;
            if (!size) queueMicrotask(flush);
            parts.push((owned ? data : data.slice()) as Bytes);
            size += data.length;
          },
          read(n) { if (conns.has(id)) send({ type: "read", id, n }); },
          end() { flush(); if (conns.has(id)) send({ type: "end", id }); },
          close() { flush(); if (conns.delete(id)) send({ type: "close", id }); },
        };
      };
      const handle: Handle = Object.assign(peer(send), {
        setMemory(bytes) { send({ type: "memory", bytes }); },
        cpuTime() { return new Promise((resolve) => { asked.push(resolve); send({ type: "cpu time" }); }); },
        recheck() { send({ type: "recheck" }); },
        connect(port, onConnect, onData, onEnd, onClose, flow = false, to = undefined) {
          const id = next++;
          conns.set(id, { onConnect, onData, onEnd, onClose });
          send({ type: "connect", id, port, flow, to });
          return conn(id);
        },
        accept(id, onData, onEnd, onClose, flow = false) {
          conns.set(id, { onConnect() {}, onData, onEnd, onClose });
          send({ type: "accept", id, flow });
          return conn(id);
        },
        uplink(port) { send({ type: "uplink", port }, [port]); },
        egress(allowed) { send({ type: "egress", allowed }); },
        serviceIPs(ips) { send({ type: "serviceIPs", ips }); },
        config(c) { pv ||= hasPV(c); send({ type: "config", config: c }); },
        update(name, volume) { send({ type: "update", name, volume }); },
        command(line) { send({ type: "command", line }); },
        add(c) { send({ type: "add", container: c }); },
        stop() {
          if (!pv) { end(); return Promise.resolve(); }
          const stopped = new Promise<void>((resolve) => {
            let t: ReturnType<typeof setTimeout> | undefined;
            const done = () => { flushed = flushing = null; clearTimeout(t); end(); resolve(); };
            flushing = (ms = 9000) => { clearTimeout(t); t = setTimeout(done, ms); };
            flushing();
            flushed = done;
            send({ type: "flush" });
          });
          stopping.add(stopped);
          void stopped.then(() => stopping.delete(stopped));
          return stopped;
        },
      } satisfies Omit<Handle, keyof Peer>);
      const end = () => {
        machines.delete(end);
        running.delete(handle);
        unwatch();
        handle.leave();
        worker.terminate();
        for (const c of conns.values()) c.onClose();
        conns.clear();
      };
      machines.add(end);
      return handle;
    },
  };
}
