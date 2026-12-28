// The container side of the tab node (k8s/tabernetes/vm.go), as host.vm
// of the session of a tab. Every pod with a container image gets its own
// worker (podworker.js) with a Linux kernel in it. Stopping the pod ends the
// worker, and with it the VM.

import { Gateway } from "./gateway.js";
import { atomics } from "./isolated.js";
import { peer } from "./links.js";
import { nodeGateway } from "./nodegateway.js";
import { machine } from "./usage.js";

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
const modules = new Map(); // URL -> Promise<WebAssembly.Module | undefined>
function wasmModule(url) {
  if (!modules.has(url)) {
    modules.set(url, (async () => {
      try {
        return await WebAssembly.compileStreaming(fetch(url));
      } catch {
        // no streaming (the MIME type, an old browser): the worker loads the file
        return undefined;
      }
    })());
  }
  return modules.get(url);
}

// preload loads and compiles the kernel and the CPU ahead of the first pod.
export function preload({ kernelURL, cpuURL }) {
  if (unsupported) return;
  wasmModule(kernelURL);
  wasmModule(cpuURL);
}

// postStart posts the message m (start or warm) to the worker of a pod, with
// the Modules of the kernel and the CPU. Only a tab can do that: a shared
// worker cannot post a Module (messageerror), so there the tab adds them
// (relay in bridge.ts).
export async function postStart(worker, m, transfer = []) {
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
export function workerError(e) {
  if (!e.message) return "the script of the VM worker did not load";
  return e.filename ? `${e.message} (${e.filename.split("/").pop()}:${e.lineno}:${e.colno})` : e.message;
}

// compileWorker is the worker that compiles the hot code of the programs of all
// pods of this tab (vm/host/ahead.mjs), so its memory (~8 MiB) does not
// grow with each pod. It stays when a pod ends. Without it, a pod compiles its
// code itself.
let compiler = null; // {worker, failed: a function for each machine that uses it}
function compileWorker(url) {
  if (compiler) return compiler;
  const c = (compiler = { worker: new Worker(url, { name: "compile" }), failed: new Set() });
  c.worker.onerror = (e) => {
    e.preventDefault();
    if (compiler === c) compiler = null; // the next pod tries it again
    c.worker.terminate();
    for (const failed of c.failed) failed();
  };
  return c;
}

// podWorker makes the worker of a pod. It answers its messages about helpers
// (helper in podworker.js), and nobody else sees them: the workers that unpack
// the layers of the image and the ones of further CPUs are workers of the tab
// too, and end with the worker of the pod. The one that compiles does not.
function podWorker(url) {
  const worker = new Worker(url), helpers = new Map();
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
// (podworker.js "warm" with exercise). The tab makes it itself, also when the
// kubelet runs in the shared worker: that one is busy for seconds after the
// prompt, and a message to it and back made the worker 1-3 s late.
// takeWorker hands it to the first pod: to vmAPI in this tab, or to relay
// (bridge.ts) when the shared worker asks for a worker.
let prepared = null; // {url, worker}
export function prepareWorker({ workerURL, kernelURL, cpuURL, initURL }) {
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

// takeWorker returns the prepared worker of url, or a new worker.
export function takeWorker(url) {
  const p = prepared;
  if (!p || p.url !== url) return podWorker(url);
  prepared = null;
  p.worker.onerror = null;
  return p.worker;
}

// severalWorker is the worker of a machine with more than one CPU: a node
// (vmnode.js), or a pod that may use them. kernelURL is the kernel for that, which
// brings its CPUs. Its workers must be able to share memory: a page that is not
// isolated has them in a frame that is (isolated.js). Where that does not work, it is the
// worker that usual() makes, and the machine has one CPU. The messages wait until the
// worker is there. several: a promise of what the start message needs for more
// than one CPU, null without them.
export function severalWorker(url, kernelURL, isolated, usual) {
  let worker = null, ended = false;
  const w = {
    onmessage: null,
    onerror: null,
    postMessage(m, transfer = []) { order = order.then(() => worker.postMessage(m, transfer)); },
    terminate() { ended = true; worker?.terminate(); },
  };
  const failed = (e) => w.onerror?.({ message: e.message, filename: e.filename, lineno: e.lineno, colno: e.colno, preventDefault() {} });
  w.several = (async () => {
    let several = null;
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
  let order = w.several;
  return w;
}

// frameWorker is a worker in the isolated frame, or null without one. A
// MessagePort carries its messages.
async function frameWorker(url, kernelURL, isolated, failed) {
  const { port1, port2 } = new MessageChannel();
  const end = await isolated?.(url, kernelURL, port2, failed);
  if (!end) return null;
  const w = {
    onmessage: null,
    postMessage: (m, transfer) => port1.postMessage({ m }, transfer),
    terminate() { port1.close(); end(); },
  };
  port1.onmessage = ({ data }) => w.onmessage({ data: data.m });
  return w;
}

// spawn starts the worker. In the shared worker it is a worker of the tab
// (bridge.ts), since a shared worker cannot start workers.
// severalURL: the kernel for more than one CPU, which brings its CPUs. several:
// this browser may have them (lib.ts).
// node: the VM of a node (vmnode.js), always with that kernel: neither the
// prepared worker of the first pod nor a spare one is for it.
// isolated: what isolatedWorkers returned (isolated.js).
// internet: the gateway for what the pods open outside the cluster, if the page has one (gatewayOption in
// gateway.js). Without it, a node of join --docker is one while it is connected (nodegateway.js), unless it is false.
// tab: the tab that should carry the connections to that node.
// noSpare: no VM ahead of the next pod, for a phone or tablet with little memory (guest.ts).
/**
 * @param {{version: string, unsupported: string, workerURL: string, kernelURL: string, cpuURL: string, severalURL?: string,
 *   several?: boolean, initURL: string, registry?: any, internet?: {url: string, token: string} | false, tab?: string,
 *   spawn?: (url: string, options?: {direct?: boolean, several?: string}) => any, node?: boolean,
 *   isolated?: ReturnType<typeof import("./isolated.js").isolatedWorkers>, noSpare?: boolean}} o
 */
export function vmAPI({ version, unsupported, workerURL, kernelURL, cpuURL, severalURL, several, initURL, registry, internet, tab, spawn, node, isolated, noSpare }) {
  const abs = (u) => new URL(u, location.href).href;
  const url = abs(workerURL), severalKernel = abs(severalURL);
  const files = { kernelURL: node ? severalKernel : abs(kernelURL), cpuURL: node ? undefined : abs(cpuURL), initURL: abs(initURL) };
  const newWorker = () => (spawn ? spawn(url, { direct: true }) : takeWorker(url));
  // the worker of a machine that may use more than one CPU
  const newSeveral = () => (spawn ? spawn(url, { direct: true, several: severalKernel }) : severalWorker(url, severalKernel, isolated, () => (node ? podWorker(url) : takeWorker(url))));
  // A spare worker boots the VM of the next pod ahead of time (podworker.js
  // "warm"): it is made 2 s after a pod of this tab has started, and the
  // next pod takes it. That saves the start of the worker and the boot of
  // the VM.
  let spare = null;
  const warmUp = () => {
    const w = newWorker();
    w.onerror = (e) => { e.preventDefault(); if (spare === w) spare = null; };
    const m = { type: "warm", ...files };
    if (spawn) w.postMessage(m);
    else void postStart(w, m);
    spare = w;
  };
  // Not while the pod that just started needs the CPU most.
  let timer = 0;
  const warmSoon = () => {
    if (spare || timer || node || noSpare) return;
    timer = setTimeout(() => { timer = 0; if (!spare) warmUp(); }, 2000);
  };
  const byNode = internet === undefined;
  const gateway = node || internet === false ? undefined : new Gateway(internet ?? (() => nodeGateway.connect(tab)));
  const stopping = new Set(); // promises of machines that write back their volumes
  const running = new Map(); // the handles of the VMs whose first container runs -> their name
  return {
    version, // of the kernel, for the node
    /** what each of the machines uses (usage.js) */
    usage: async () => (await Promise.all([...running].map(([handle, name]) => machine(handle, name)))).filter(Boolean),
    /** resolves once the machines that were told to stop have written back their volumes */
    stopped: () => Promise.all(stopping),
    unsupported, // why this browser runs no containers, or ""
    registry,
    // asks for the names outside the cluster (k8s/tabernetes/clusternet.go); without it, fetch() stands for them
    get internet() { return byNode && !nodeGateway.available ? undefined : gateway; },

    // start pulls the images and boots the VM. opts: containers (index, name,
    // image, pullPolicy, command, args, env as "NAME=value", workingDir, ...),
    // start (the indexes that start at once), several (the pod has more than
    // one container), early (image, pullPolicy: containers that add brings
    // later), hostname, ip, gateway, memory (bytes, 0 for automatic), reserve (bytes that setMemory can reach), cpus (how many it may use). on: pulling(), progress({loaded, total}: bytes of the image, only of a node), pulled(info), started(info),
    // console(text), exit(code, message: why the entrypoint did not start,
    // log, oom: it was killed for lack of memory), memory(bytes, message: why
    // the VM did not get the limit),
    // error(message, pull, never: not present with the pull policy Never),
    // dial(id, proto, ip, port, via: the pod opens a TCP connection into the
    // cluster network, or sends the first packet of a UDP flow or a ping;
    // answer with forward, outside, accept, answer, refuse or drop. via: the
    // "ip:port" where a UDP flow went until now), dns(query, reply(answer)).
    start(opts, on) {
      const worker = node || opts.cpus > 1 && several ? newSeveral() : spare || newWorker();
      if (worker === spare) spare = null;
      const conns = new Map();
      const asked = []; // the calls of cpuTime that wait
      let next = 1;
      // persistent volumes: the worker writes them back before it ends
      const hasPV = (c) => Object.values(c?.volumes || {}).some((v) => v.pv);
      let pv = hasPV(opts.config), flushed = null, flushing = null;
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
          case "dial": on.dial?.(m.id, m.proto, m.ip, m.port, m.via); break;
          case "dns": on.dns?.(m.query, (answer) => send({ type: "dns", id: m.id, answer })); break;
        }
      };
      worker.onerror = (e) => { e.preventDefault(); on.error(workerError(e), false, false, -1, ""); };
      const start = {
        type: "start",
        ...opts,
        registry,
        internet: byNode ? { node: nodeGateway.available } : internet,
        ...files,
      };
      // With spawn, the tab adds the Modules when it passes the message on.
      // Without, this is the tab: what follows waits for the start message.
      let order = spawn ? Promise.resolve(worker.postMessage(start)) : postStart(worker, start);
      const send = (m, transfer = []) => { order = order.then(() => worker.postMessage(m, transfer)); };
      const unwatch = byNode ? nodeGateway.watch((available) => send({ type: "internet", available })) : () => {};
      // A TCP connection: write(data), end() sends a FIN, close() ends it,
      // read(n) tells that n bytes of onData are read (for a connection with
      // flow: the pod waits for a reader that falls behind). What Go writes
      // in one run goes to the worker as one message: each one costs the
      // worker a wake-up. owned: the caller does not use data again.
      const conn = (id) => {
        let parts = [], size = 0;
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
            parts.push(owned ? data : data.slice());
            size += data.length;
          },
          read(n) { if (conns.has(id)) send({ type: "read", id, n }); },
          end() { flush(); if (conns.has(id)) send({ type: "end", id }); },
          close() { flush(); if (conns.delete(id)) send({ type: "close", id }); },
        };
      };
      const handle = Object.assign(peer(send), {
        // setMemory changes the memory limit (on.memory tells the end).
        setMemory(bytes) { send({ type: "memory", bytes }); },
        // cpuTime resolves with the seconds that the threads of its CPUs worked, or never when it is gone
        cpuTime() { return new Promise((resolve) => { asked.push(resolve); send({ type: "cpu time" }); }); },
        // recheck: the endpoints of a Service with UDP changed. The flows
        // through Services ask again (on.dial with via).
        recheck() { send({ type: "recheck" }); },
        // connect opens a TCP connection to port of the pod, from the
        // gateway. onEnd: the pod sent a FIN, onClose: the connection is gone.
        // flow: the reader calls read() of the connection. to: another
        // address of the pod than its own (127.0.0.1).
        connect(port, onConnect, onData, onEnd, onClose, flow = false, to = undefined) {
          const id = next++;
          conns.set(id, { onConnect, onData, onEnd, onClose });
          send({ type: "connect", id, port, flow, to });
          return conn(id);
        },
        // accept completes a connection that the pod opened (on.dial).
        accept(id, onData, onEnd, onClose, flow = false) {
          conns.set(id, { onConnect() {}, onData, onEnd, onClose });
          send({ type: "accept", id, flow });
          return conn(id);
        },
        // uplink: the way of a node to Go for its flows (nodePeer in links.js)
        uplink(port) { send({ type: "uplink", port }, [port]); },
        // egress tells whether the pod may reach names outside the cluster
        // (a NetworkPolicy, k8s/tabernetes/netpol.go).
        egress(allowed) { send({ type: "egress", allowed }); },
        // serviceIPs names the addresses of Services outside opts.clusterCIDRs
        // (k8s/tabernetes/clusternet.go).
        serviceIPs(ips) { send({ type: "serviceIPs", ips }); },
        // config gives the env and the volumes, when the start had none. skip: the containers
        // that do not start with them, a part of their env is missing
        config(c) { pv ||= hasPV(c); send({ type: "config", config: c }); },
        // update replaces the files of a volume with files in the running pod
        update(name, volume) { send({ type: "update", name, volume }); },
        // command sends a line to init: start <i>, kill <i> <signal>
        command(line) { send({ type: "command", line }); },
        // add brings a container into the running pod: one behind the init containers when it
        // is its turn (opts.early named its image), one with a new image, kubectl debug
        add(c) { send({ type: "add", container: c }); },
        // stop ends the VM. It returns a promise: done once the persistent
        // volumes are written back, or the worker says nothing for 9 s.
        stop() {
          const end = () => {
            running.delete(handle);
            unwatch();
            handle.leave();
            worker.terminate();
            for (const c of conns.values()) c.onClose();
            conns.clear();
          };
          if (!pv) { end(); return Promise.resolve(); }
          const stopped = new Promise((resolve) => {
            let t;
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
      });
      return handle;
    },
  };
}
