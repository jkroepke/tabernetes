// The API for a page (types and docs: index.d.mts). The kernel runs in a worker of its own
// (worker.mjs); this side only sends calls. The bytes of processes and connections go over ports
// (channel.mjs), so another thread can take them without this one.
//
// No Node.js API in here.
import { Connection, RemoteProcess, openConnection, signalNumber } from "./channel.mjs";
import { WebtuxError, unpackError } from "./errors.mjs";

export { openConnection, WebtuxError };

/** What this browser lacks to run a machine. */
export function checkSupport() {
  const missing = [];
  if (typeof WebAssembly !== "object" || typeof WebAssembly.Suspending !== "function") missing.push("JavaScript Promise Integration for WebAssembly (Chrome 137, Firefox 153, Safari 27)");
  return missing.length ? { supported: false, missing } : { supported: true };
}

/** Loads and compiles the kernel once; the result can be posted to other threads. */
export async function load({ kernel, cpu, init }) {
  const get = async (url) => {
    const r = await fetch(url);
    if (!r.ok) throw new WebtuxError("load-failed", `${url}: ${r.status} ${r.statusText}`);
    return r;
  };
  // compileStreaming lets the browser keep the code in its cache
  const compile = async (url) => {
    try {
      return await WebAssembly.compileStreaming(get(url));
    } catch {
      return WebAssembly.compile(await (await get(url)).arrayBuffer()); // the MIME type is not application/wasm
    }
  };
  const [k, c, i] = await Promise.all([compile(kernel), compile(cpu), get(init).then((r) => r.arrayBuffer())]);
  return { kernel: k, cpu: c, init: new Uint8Array(i) };
}

// The calls to a worker and its questions back.
class Remote {
  constructor(worker, events) {
    this.worker = worker;
    this.calls = new Map();
    this.next = 0;
    this.error = null;
    worker.onmessage = async ({ data: m }) => {
      if (m.event) {
        const value = await events[m.event]?.(m);
        if (m.ask) worker.postMessage({ answer: m.ask, value }, value instanceof MessagePort ? [value] : []);
        return;
      }
      const c = this.calls.get(m.id);
      this.calls.delete(m.id);
      if (m.error) c.reject(unpackError(m.error));
      else c.resolve(m.result);
    };
    worker.onerror = (e) => { e.preventDefault(); this.end(new WebtuxError("worker-failed", `the worker failed: ${e.message || "it did not start"}`)); };
  }

  call(op, args = {}, transfer = []) {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      this.calls.set(++this.next, { resolve, reject });
      this.worker.postMessage({ id: this.next, op, ...args }, transfer);
    });
  }

  end(error) {
    if (this.error) return;
    this.error = error;
    for (const c of this.calls.values()) c.reject(error);
    this.calls.clear();
    this.worker.terminate();
    this.onend?.(error);
  }
}

class Container {
  constructor(remote, id, name, signal) {
    this.remote = remote;
    this.id = id;
    this.name = name;
    this.stopSignal = signal;
    this.process = undefined;
  }

  async #process(op, args) {
    const { port1, port2 } = new MessageChannel(), p = new RemoteProcess(port1);
    try {
      await this.remote.call(op, { container: this.id, port: port2, ...args }, [port2]);
    } catch (e) {
      port1.close();
      throw e;
    }
    return p;
  }

  async start() { return (this.process = await this.#process("start", {})); }
  exec(command, options) { return this.#process("exec", { command, options }); }

  async stop({ timeoutMs = 10000 } = {}) {
    const p = this.process;
    if (!p) throw new WebtuxError("wrong-state", "the container was not started");
    await p.kill(this.stopSignal);
    const timer = setTimeout(() => p.kill(9), timeoutMs);
    try {
      return await p.exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

class Network {
  constructor(remote) { this.remote = remote; }

  async connect(port, { from, signal, channel } = {}) {
    signal?.throwIfAborted();
    if (channel) return this.remote.call("connect", { port, from, channel }, [channel]);
    const { port1, port2 } = new MessageChannel(), c = new Connection(port1);
    const abort = () => c.abort();
    signal?.addEventListener("abort", abort);
    try {
      await this.remote.call("connect", { port, from, channel: port2 }, [port2]);
      await c.opened;
    } catch (e) {
      throw signal?.aborted ? signal.reason : e;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    return c;
  }

  setEgress(allowed) { this.remote.call("egress", { allowed }).catch(() => {}); }
}

class Machine {
  constructor(worker, { onKernelLog }) {
    const text = new TextDecoder();
    this.routes = [];
    this.resolveDNS = null;
    this.closed = new Promise((resolve, reject) => { this.end = resolve; this.fail = reject; });
    this.closed.catch(() => {});
    this.remote = new Remote(worker, {
      log: ({ bytes }) => { onKernelLog?.(text.decode(bytes, { stream: true })); },
      failed: ({ message }) => this.remote.end(new WebtuxError("kernel-panic", message)),
      dial: async ({ route, to }) => {
        try {
          return await this.routes[route].connect(to);
        } catch {
          return "refuse";
        }
      },
      dns: ({ query }) => Promise.resolve(this.resolveDNS(query)).catch(() => undefined),
    });
    this.remote.onend = (e) => (e.code === "machine-closed" ? this.end() : this.fail(e));
    this.network = new Network(this.remote);
  }

  configure({ network, ...rest }) {
    if (network) {
      this.routes = network.routes ?? [];
      this.resolveDNS = network.resolveDNS ?? null;
      const { ip, gateway, egress } = network;
      rest.network = { ip, gateway, egress, routes: this.routes.map((r) => r.cidr), dns: !!this.resolveDNS };
    }
    return this.remote.call("configure", rest);
  }

  async create({ name = "", ...options }) {
    let signal = 15;
    try { signal = signalNumber(options.image.config?.StopSignal); } catch { /* none, or one of the real-time signals */ }
    return new Container(this.remote, await this.remote.call("create", { options: { ...options, name } }), name, signal);
  }

  async run(options) {
    const c = await this.create(options);
    await c.start();
    return c;
  }

  sync() { return this.remote.call("sync"); }
  stats() { return this.remote.call("stats"); }
  setMemory(bytes) { return this.remote.call("memory", { bytes }); }

  async close({ sync = true } = {}) {
    if (this.remote.error) return;
    if (sync) await this.sync().catch(() => {});
    this.remote.end(new WebtuxError("machine-closed", "the machine is closed"));
  }

  [Symbol.asyncDispose ?? Symbol.for("asyncDispose")]() { return this.close(); }
}

// One more worker compiles the hot code of the programs for all machines of the page
// (../host/ahead.mjs). A machine without it does that itself.
let compiler = null;
function compilerPort(worker) {
  if (!compiler) {
    const w = (compiler = worker());
    w.onerror = (e) => { e.preventDefault(); w.terminate(); compiler = null; };
  }
  const { port1, port2 } = new MessageChannel();
  compiler.postMessage({ compile: port2 }, [port2]);
  return port1;
}

/** Boots a machine in a worker: a kernel that waits for its first container. */
export async function boot({ modules, worker, memory, warm, onKernelLog }) {
  const support = checkSupport();
  if (!support.supported) throw new WebtuxError("unsupported-browser", `this browser lacks ${support.missing.join(", ")}`);
  const several = typeof worker === "function";
  const m = new Machine(several ? worker() : worker, { onKernelLog });
  try {
    // for the machine, and for the one that warms the code
    const compilers = several ? Array.from({ length: warm ? 2 : 1 }, () => compilerPort(worker)) : [];
    await m.remote.call("boot", { modules, memory, warm, compilers }, compilers);
  } catch (e) {
    m.remote.end(e);
    throw e;
  }
  return m;
}

/** Opens the images of this browser: a worker pulls them and unpacks their layers. */
export async function openImageStore({ worker, registry, directory = "webtux", parallel }) {
  const unpackers = new Map();
  const remote = new Remote(worker(), {
    registry: async ({ ref }) => {
      try {
        return await registry(ref);
      } catch (e) {
        return { error: String(e?.message ?? e) };
      }
    },
    unpacker: ({ unpacker, port }) => {
      const failed = () => remote.worker.postMessage({ unpackerFailed: unpacker });
      try {
        const w = worker();
        w.onerror = (e) => { e.preventDefault(); failed(); };
        w.postMessage({ unpack: port, directory }, [port]);
        unpackers.set(unpacker, w);
      } catch {
        failed();
      }
    },
    unpackerEnd: ({ unpacker }) => { unpackers.get(unpacker)?.terminate(); unpackers.delete(unpacker); },
  });
  await remote.call("images", { directory, parallel, registry: typeof registry === "function" ? true : registry });
  return {
    get: (image) => remote.call("get", { image }),
    pull: (image) => remote.call("pull", { image }),
    prune: () => remote.call("prune"),
    close() { for (const w of unpackers.values()) w.terminate(); remote.end(new WebtuxError("store-closed", "the image store is closed")); },
  };
}
