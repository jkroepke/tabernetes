// The container side of the tab node (k8s/tabernetes/v86.go), as host.vm
// of the session of a tab. Every pod with a container image gets its own
// worker (vmworker.js) with an x86 emulator in it. Stopping the pod ends the
// worker, and with it the VM.

import { parseJIT } from "./jit.js";

// The tab compiles v86.wasm once and gives the WebAssembly.Module to the
// worker of every pod. A worker that compiles the file itself starts with
// baseline code, and V8 optimises the hot functions again for every pod
// that starts while no other pod runs (it shares the code only between
// modules that are alive). The Module of the tab keeps the optimised code
// alive. Measured 2026-11-13 in headless Chromium (nginx, one pod after the
// other, each in a new worker, 18 pods per variant on a busy machine): go to
// "started" 180 -> 70 ms, go to the HTTP answer -11 %, and ~0.4 s less CPU
// per pod. compileStreaming also lets the browser keep the code in its
// cache across page loads.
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

// The JIT modules of the kernel (jit.js): compiled once per tab, like
// v86.wasm, and posted to every pod. Without the file, the pods start
// without them.
const jits = new Map(); // URL -> Promise<object | null>
function jitModules(url) {
  if (!url) return Promise.resolve(null);
  if (!jits.has(url)) {
    jits.set(url, (async () => {
      try {
        const res = await fetch(url);
        return res.ok ? await parseJIT(await res.arrayBuffer()) : null;
      } catch {
        return null;
      }
    })());
  }
  return jits.get(url);
}

// prefetchJIT loads, compiles and warms jit.bin in this tab ahead of time.
export function prefetchJIT(url) {
  setTimeout(() => jitModules(url), 0);
}

// postStart posts the start message m to the worker of a pod, with the
// Module of m.wasmURL and the modules of m.jitURL. Only a tab can do that:
// a shared worker cannot post a Module (messageerror), so there the tab
// adds them (relay in bridge.js).
export async function postStart(worker, m, transfer = []) {
  if (m.cpuURL) {
    // the wasm kernel (podRuntime): the kernel and the CPU of user mode
    const [kernelModule, cpuModule] = await Promise.all([wasmModule(m.kernelURL), wasmModule(m.cpuURL)]);
    try {
      worker.postMessage({ ...m, kernelModule, cpuModule }, transfer);
    } catch {
      worker.postMessage(m, transfer);
    }
    return;
  }
  const [module, jit] = await Promise.all([wasmModule(m.wasmURL), jitModules(m.jitURL)]);
  try {
    worker.postMessage(module ? { ...m, wasmModule: module, jit } : m, transfer);
  } catch {
    // the Module does not clone (another agent cluster): without it
    worker.postMessage(m, transfer);
  }
}

// podRuntime chooses what runs the container images of this tab. vm are
// the options of vmAPI for v86, with vm.pod when the page asked for the
// kernel that is compiled to WebAssembly (podRuntime "wasm" of lib.js,
// web/src/wasmvm.js): the URLs of its files. That runtime needs JavaScript
// Promise Integration and its files; without them the pods run in v86, and
// the page does not notice. It resolves to the options of vmAPI.
export async function podRuntime(vm) {
  if (!vm?.pod) return vm;
  const { pod, ...v86 } = vm;
  try {
    if (typeof WebAssembly.Suspending !== "function") throw new Error("no JavaScript Promise Integration in this browser");
    if (!pod.vmURL || !pod.kernelURL || !pod.cpuURL || !pod.initURL) throw new Error("a file of the runtime has no URL");
    const res = await fetch(pod.kernelURL);
    if (!res.ok) throw new Error(`${pod.kernelURL}: ${res.status}`);
    // The Modules of this tab, as with v86.wasm. The kernel compiles while
    // its release is read: the node shows it (uname -r of the pods).
    const copy = res.clone();
    modules.set(pod.kernelURL, WebAssembly.compileStreaming(copy).catch(() => undefined));
    wasmModule(pod.cpuURL);
    const release = kernelRelease(new Uint8Array(await res.arrayBuffer()));
    if (!release) throw new Error(`${pod.kernelURL} is no kernel`);
    return {
      runtime: "wasmkernel", arch: "arm64", version: release, kernelVersion: release,
      workerURL: vm.workerURL, registry: vm.registry,
      vmURL: pod.vmURL, kernelURL: pod.kernelURL, cpuURL: pod.cpuURL, initURL: pod.initURL,
    };
  } catch (e) {
    console.debug("tabernetes: the pods run in v86:", e?.message || e);
    return v86;
  }
}

// kernelRelease reads the release (uname -r) from the banner in the data of
// vmlinux.wasm: "Linux version 7.4.0 (...".
function kernelRelease(bytes) {
  const mark = new TextEncoder().encode("Linux version ");
  for (let i = bytes.indexOf(mark[0]); i >= 0; i = bytes.indexOf(mark[0], i + 1)) {
    if (!mark.every((b, j) => bytes[i + j] === b)) continue;
    let end = i + mark.length;
    while (end < bytes.length && bytes[end] > 32 && bytes[end] < 127) end++;
    if (bytes[end] === 32 && end > i + mark.length) return new TextDecoder().decode(bytes.subarray(i + mark.length, end));
  }
  return "";
}

// podWorker makes the worker of a pod. It answers its messages about layer
// workers (layerWorker in vmworker.js), and nobody else sees them: the
// workers that unpack the layers of the image are workers of the tab too,
// and end with the worker of the pod.
function podWorker(url) {
  const worker = new Worker(url), layers = new Map();
  worker.addEventListener("message", (e) => {
    const m = e.data;
    if (m.type === "layerWorker") {
      const failed = () => worker.postMessage({ type: "layerFailed", id: m.id });
      try {
        const w = new Worker(url, { name: "layer" });
        w.onerror = (err) => { err.preventDefault(); failed(); };
        layers.set(m.id, w);
        w.postMessage({ type: "layers", port: m.port }, [m.port]);
      } catch {
        failed();
      }
    } else if (m.type === "layerEnd") {
      layers.get(m.id)?.terminate();
      layers.delete(m.id);
    } else {
      return;
    }
    e.stopImmediatePropagation();
  });
  const terminate = worker.terminate.bind(worker);
  worker.terminate = () => {
    for (const w of layers.values()) w.terminate();
    layers.clear();
    terminate();
  };
  return worker;
}

// The first pod of a tab gets a worker that is made at the prompt
// (prepareWorker): its VM is restored (or booted) by then, like the VM of the
// spare worker of later pods, and it has warmed the emulator (vmworker.js
// "warm" with exercise). The tab makes it itself, also when the kubelet runs
// in the shared worker: that one is busy for seconds after the prompt, and a
// message to it and back made the worker 1-3 s late. takeWorker hands it to
// the first pod: to vmAPI in this tab, or to relay (bridge.js) when the
// shared worker asks for a worker.
let prepared = null; // {url, worker, build}
export function prepareWorker({ workerURL, registry, ...files }) {
  if (prepared) return;
  try {
    const url = new URL(workerURL, location.href).href;
    const worker = podWorker(url);
    const p = (prepared = { url, worker, build: "" });
    worker.onmessage = ({ data: m }) => { if (m.type === "build") p.build = m.build; };
    worker.onerror = (e) => { e.preventDefault(); if (prepared === p) prepared = null; };
    // files: the version of v86 and the URLs of what the VM needs
    postStart(worker, { type: "warm", exercise: true, build: "", ...files });
  } catch {
    // no worker: the pod makes its own
  }
}

// takeWorker returns the prepared worker of url ({worker, build}; build is
// the ID that it reported, or ""), or a new worker.
export function takeWorker(url) {
  const p = prepared;
  if (!p || p.url !== url) return { worker: podWorker(url), build: "" };
  prepared = null;
  p.worker.onmessage = null;
  p.worker.onerror = null;
  return p;
}

// spawn starts the worker. In the shared worker it is a worker of the tab
// (bridge.js), since a shared worker cannot start workers.
export function vmAPI({ version, workerURL, wasmURL, kernelURL, initURL, jitURL, stateURL, registry, spawn, runtime, arch, kernelVersion, vmURL, cpuURL }) {
  const abs = (u) => new URL(u, location.href).href;
  // what the worker of a pod needs of the runtime: v86, or the wasm kernel (podRuntime)
  const files = runtime
    ? { version, runtime, vmURL: abs(vmURL), kernelURL: abs(kernelURL), cpuURL: abs(cpuURL), initURL: abs(initURL) }
    : { version, wasmURL: abs(wasmURL), kernelURL: abs(kernelURL), initURL: abs(initURL), jitURL: jitURL && abs(jitURL), stateURL: stateURL && abs(stateURL) };
  // The ID of the saved VM states (vmstate.js) of this kernel and init, as
  // the worker of a pod computed it. Later pods look for a state with it
  // first and need not fetch and hash the kernel.
  let build = "";
  const newWorker = () => {
    if (spawn) return spawn(abs(workerURL));
    const p = takeWorker(abs(workerURL));
    build ||= p.build;
    return p.worker;
  };
  // A spare worker boots the VM of the next pod ahead of time (vmworker.js
  // "warm"): it is made 2 s after a pod of this tab has started, and the
  // next pod takes it. That saves the start of the worker and the restore
  // of the VM state.
  let spare = null;
  const warmUp = () => {
    const w = newWorker();
    w.onmessage = ({ data: m }) => { if (m.type === "build") build = m.build; };
    w.onerror = (e) => { e.preventDefault(); if (spare === w) spare = null; };
    const m = { type: "warm", build, ...files };
    if (spawn) w.postMessage(m);
    else postStart(w, m);
    spare = w;
  };
  // Not while the pod that just started needs the CPU most.
  let timer = 0;
  const warmSoon = () => {
    if (spare || timer) return;
    timer = setTimeout(() => { timer = 0; if (!spare) warmUp(); }, 2000);
  };
  return {
    version, // of v86 (or of the wasm kernel), for the container runtime of the node
    registry,
    // only with the wasm kernel: the node tells them (k8s/tabernetes/v86.go)
    runtime, arch, kernelVersion,

    // start pulls the image and boots it. opts: image, container (command,
    // args, env as "NAME=value", workingDir), hostname, ip, gateway, memory
    // (bytes, 0 for automatic). on: pulling(), pulled(info), started(info),
    // console(text), exit(code, message: why the entrypoint did not start),
    // error(message, pull, never: not present with the pull policy Never),
    // dial(id, ip, port: the pod opens a connection into the cluster
    // network; answer with accept, refuse or drop), dns(query, reply(answer)).
    start(opts, on) {
      const worker = spare || newWorker();
      spare = null;
      const conns = new Map();
      let next = 1;
      // persistent volumes: the worker writes them back before it ends
      const hasPV = (c) => Object.values(c?.volumes || {}).some((v) => v.pv);
      let pv = hasPV(opts.config), flushed = null;
      worker.onmessage = ({ data: m }) => {
        switch (m.type) {
          // i: the container, by its index in opts.containers (or in add)
          case "pulling": on.pulling(m.i); break;
          case "pulled": on.pulled(m.i, m); break;
          case "started": on.started(m.i, m); warmSoon(); break;
          case "console": on.console(m.data); break;
          case "log": on.log(m.i, m.data); break;
          case "exit": on.exit(m.i, m.code, m.message || ""); break;
          // without i: the pod (the VM) failed
          case "error": on.error(m.message, !!m.pull, !!m.never, m.i ?? -1); break;
          case "build": build = m.build; break;
          case "conn": {
            const c = conns.get(m.id);
            if (!c) break;
            if (m.event === "connect") c.onConnect();
            else if (m.event === "data") c.onData(m.data);
            else if (m.event === "eof") c.onEnd();
            else { conns.delete(m.id); c.onClose(); }
            break;
          }
          case "flushed": flushed?.(); break;
          case "dial": on.dial?.(m.id, m.ip, m.port); break;
          case "dns": on.dns?.(m.query, (answer) => send({ type: "dns", id: m.id, answer })); break;
        }
      };
      worker.onerror = (e) => { e.preventDefault(); on.error(e.message || "the VM worker failed", false); };
      const start = {
        type: "start",
        ...opts,
        registry,
        build,
        ...files,
      };
      // With spawn, the tab adds the Module when it passes the message on.
      // Without, this is the tab: what follows waits for the start message.
      let order = spawn ? Promise.resolve(worker.postMessage(start)) : postStart(worker, start);
      const send = (m, transfer = []) => { order = order.then(() => worker.postMessage(m, transfer)); };
      // A TCP connection: write(data), end() sends a FIN, close() ends it.
      const conn = (id) => ({
        write(data) {
          const b = data.slice();
          send({ type: "write", id, data: b }, [b.buffer]);
        },
        end() { if (conns.has(id)) send({ type: "end", id }); },
        close() { if (conns.delete(id)) send({ type: "close", id }); },
      });
      return {
        // connect opens a TCP connection to port of the pod, from the
        // address src (another pod) or the gateway. onEnd: the pod sent a
        // FIN, onClose: the connection is gone.
        connect(port, onConnect, onData, onEnd, onClose, src) {
          const id = next++;
          conns.set(id, { onConnect, onData, onEnd, onClose });
          send({ type: "connect", id, port, src: src || "" });
          return conn(id);
        },
        // accept completes a connection that the pod opened (on.dial).
        accept(id, onData, onEnd, onClose) {
          conns.set(id, { onConnect() {}, onData, onEnd, onClose });
          send({ type: "accept", id });
          return conn(id);
        },
        // refuse resets it, as a host where nothing listens.
        refuse(id) { send({ type: "refuse", id }); },
        // drop forgets it without an answer, as a NetworkPolicy drops the
        // packet; the pod may send the SYN again.
        drop(id) { send({ type: "drop", id }); },
        // egress tells whether the pod may reach names outside the cluster
        // (a NetworkPolicy, k8s/tabernetes/netpol.go).
        egress(allowed) { send({ type: "egress", allowed }); },
        // config gives the env and the volumes, when the start had none
        config(c) { pv ||= hasPV(c); send({ type: "config", config: c }); },
        // command sends a line to init: start <i>, kill <i> <signal>
        command(line) { send({ type: "command", line }); },
        // add starts a container in the running pod (kubectl debug)
        add(c) { send({ type: "add", container: c }); },
        // stop ends the VM. It returns a promise: done once the persistent
        // volumes are written back (at most 5 s).
        stop() {
          const end = () => {
            worker.terminate();
            for (const c of conns.values()) c.onClose();
            conns.clear();
          };
          if (!pv) { end(); return Promise.resolve(); }
          return new Promise((resolve) => {
            const done = () => { flushed = null; clearTimeout(t); end(); resolve(); };
            const t = setTimeout(done, 9000); // the sync (3 s) and the writes
            flushed = done;
            send({ type: "flush" });
          });
        },
      };
    },
  };
}
