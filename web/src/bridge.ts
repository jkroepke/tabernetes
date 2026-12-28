// The session of a tab in the shared worker (k8s/tabernetes/session.go):
// the shell, kubectl and the kubelet of the tab run in the Go of the
// control plane, the tab only shows the terminal. One MessagePort per tab
// carries both directions:
//
//   tab -> worker   the calls of the terminal (shell, complete, key, ...),
//                   the output of the builtins of the terminal, dial
//   worker -> tab   the output of the shell, calls of the builtins of the
//                   terminal, status lines, and the workers of the pods
//
// A shared worker cannot start workers, so the VMs (podworker.js) and the
// language models (gpuworker.ts) of the pods of a tab run in workers of the
// tab. The worker asks the tab to start one ("spawn") and talks to it
// through a MessagePort that the tab relays. vm.js and gpu.ts run in the
// shared worker unchanged, with spawn in place of new Worker. The worker
// of a pod gets a second MessagePort, which the tab hands to it: what the
// two say to each other does not pass through the tab then.

import { vmAPI, postStart, severalWorker, takeWorker, workerError } from "../../ctab/vm.js";
import { gpuAPI } from "./gpu.ts";
import { readFile, writeFile } from "./files.ts";
import { controlPlane } from "./usage.ts";
import type { GoSession, GuestInfo, Isolated, OnOutput, Output, Pods, Proxy as TabProxy, SessionHost, ShellBuiltin, ShellContext } from "./types.ts";

/** A Worker, as far as vm.js and gpu.ts use one: a real one, or one of the tab (remoteWorker). */
export interface PageWorker {
  onmessage: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  postMessage(m: any, transfer?: Transferable[]): void;
  terminate(): void;
}
export type Spawn = (url: string, options?: { direct?: boolean; several?: string }) => PageWorker;

/** A call that waits for its answer. */
interface Call { resolve(v: any): void; reject(e: Error): void }

// ---- the shared worker ----

// serveTab opens the session of a tab on port. cfg is what the tab can run:
// cfg.vm (the options of vmAPI, with absolute URLs) and cfg.gpu (the URL of
// gpuworker.ts), both optional. cfg.guest: the pods run in a browser elsewhere (guest.ts). It resolves to the session (session.go).
// tab: the id of the tab that has the workers of the pods, or the connection to the guest (cluster.ts).
export async function serveTab(port: MessagePort, cfg: Pods & { guest?: GuestInfo }, tab?: string) {
  let seq = 0;
  const calls = new Map<number, Call>(); // calls to the tab
  const builtinCalls = new Map<number, Call & Pick<ShellContext, "write">>(); // builtins of the terminal that run
  let next = 0;
  const call = (m: string, ...a: unknown[]) => new Promise<any>((resolve, reject) => {
    calls.set(++seq, { resolve, reject });
    port.postMessage({ t: "hcall", seq, m, a });
  });
  const spawn: Spawn = (url, options) => remoteWorker(port, url, options);
  const host: SessionHost = { status: (s) => port.postMessage({ t: "status", s }) };
  if (cfg?.vm) host.vm = vmAPI({ ...cfg.vm, spawn, tab });
  if (cfg?.gpu) host.gpu = gpuAPI(cfg.gpu, { spawn, adapter: () => call("gpuAdapter") });
  if (cfg?.guest) host.guest = cfg.guest;
  const session = await globalThis.tabernetes.openTab(host) as GoSession & { stopped(): Promise<unknown> | undefined };

  // out sends the output of the shell (bytes, or true/false/null for the tty
  // mode, tty.go) to the tab. Go writes line by line, so it collects the
  // bytes until Go gives the event loop back (a microtask), or 64 KiB:
  // "seq 1 1000000" was one message per line, and the tab needed ~0.5 ms
  // for each.
  // e: the bytes are stderr, which Go tells apart for the npm package.
  let pending: Uint8Array[] = [], size = 0, isError = false;
  const flush = () => {
    if (!size) return;
    const b = new Uint8Array(size);
    let at = 0;
    for (const c of pending) { b.set(c, at); at += c.length; }
    pending = []; size = 0;
    port.postMessage({ t: "out", s: b, e: isError }, [b.buffer]);
  };
  const out = (s: Output, e = false) => {
    if (!(s instanceof Uint8Array)) { flush(); port.postMessage({ t: "out", s }); return; }
    if (e !== isError) { flush(); isError = e; }
    if (!size) queueMicrotask(flush);
    pending.push(s); size += s.length;
    if (size >= 64 << 10) flush();
  };
  const ret = (seq: number, v: unknown, transfer: Transferable[] = []) => { flush(); port.postMessage({ t: "ret", seq, v }, transfer); };
  const fail = (seq: number, e: any) => { flush(); port.postMessage({ t: "ret", seq, e: String(e?.message ?? e) }); };
  port.onmessage = async ({ data: d }) => {
    switch (d.t) {
      case "call": {
        try {
          if (d.m === "proxy") {
            const r = await globalThis.tabernetes.proxy(...(d.a as Parameters<TabProxy>));
            ret(d.seq, r, r.body ? [r.body.buffer] : []);
          } else if (d.m === "readFile") {
            const b = await readFile(...(d.a as Parameters<typeof readFile>));
            ret(d.seq, b, [b.buffer]);
          } else if (d.m === "writeFile") ret(d.seq, writeFile(...(d.a as Parameters<typeof writeFile>)));
          else if (d.m === "usage") ret(d.seq, { controlPlane: controlPlane(), machines: await host.vm?.usage() ?? [] });
          else ret(d.seq, await (session as any)[d.m](...d.a));
        } catch (e) { fail(d.seq, e); }
        break;
      }
      case "shell": {
        // The builtins of the terminal run in the tab: a stub for each.
        const builtins: Record<string, ShellBuiltin> = {};
        for (const name of d.names) {
          builtins[name] = (args, ctx) => new Promise((resolve, reject) => {
            const id = ++next;
            builtinCalls.set(id, { resolve, reject, write: ctx.write });
            flush(); // the output before the builtin comes first
            port.postMessage({ t: "bi", id, name, args: [...args], stdin: ctx.stdin, dir: ctx.dir });
          });
        }
        session.shell(d.src, out, builtins, d.stdin).then((v) => ret(d.seq, v), (e) => fail(d.seq, e));
        break;
      }
      case "biw": builtinCalls.get(d.id)?.write(d.s); break;
      case "ack": session.ack(d.n); break;
      case "bir": {
        const c = builtinCalls.get(d.id);
        builtinCalls.delete(d.id);
        if (c) "e" in d ? c.reject(new Error(d.e)) : c.resolve(d.v);
        break;
      }
      case "serve": globalThis.tabernetes.serve(d.r, d.p); break;
      case "api": globalThis.tabernetes.api(d.r, d.p); break;
      case "dial": {
        // a TCP connection to localhost:<port> of the Go (dial.go), for vnc
        const p = d.p;
        globalThis.tabernetes.dial(d.port, (b) => p.postMessage(b, [b.buffer]), () => { p.postMessage(null); p.close(); }).then((conn) => {
          p.onmessage = ({ data }: MessageEvent) => (data == null ? conn.close() : conn.send(new Uint8Array(data)));
          ret(d.seq, true);
        }, (e) => { p.close(); fail(d.seq, e); });
        break;
      }
      case "hret": {
        const c = calls.get(d.seq);
        calls.delete(d.seq);
        if (c) "e" in d ? c.reject(new Error(d.e)) : c.resolve(d.v);
        break;
      }
    }
  };
  // stopped resolves once the pods that were told to end have written back their volumes
  session.stopped = () => host.vm?.stopped();
  return session;
}

// remoteWorker is a Worker of the tab, as far as vm.js and gpu.ts use one:
// postMessage, onmessage, onerror and terminate.
//
// direct: the worker takes a port of its own (podworker.js "port"), and
// only the messages that the tab has to add something to go through the
// tab (relay): start and warm, which get the Modules there. Through the tab
// a message took two hops and a task of the main thread, which is busy when
// the terminal prints. A message of the tab path has a number, and the
// direct port says after which number its next messages come ("after"), so
// that none of them overtakes a start.
// several: the URL of the kernel for more than one CPU, if the machine in it may
// use them (severalWorker in vm.js).
function remoteWorker(port: MessagePort, url: string, { direct, several }: { direct?: boolean; several?: string } = {}): PageWorker {
  const ch = new MessageChannel(), own = direct ? new MessageChannel() : null;
  port.postMessage({ t: "spawn", url, several, p: ch.port2, d: own?.port2 }, own ? [ch.port2, own.port2] : [ch.port2]);
  const p = ch.port1, d = own?.port1;
  let seq = 0;
  const w: PageWorker = {
    onmessage: null,
    onerror: null,
    postMessage(m, transfer: Transferable[] = []) {
      if (!d) p.postMessage({ m, x: transfer }, transfer);
      else if (m.type === "start" || m.type === "warm") {
        p.postMessage({ m: { ...m, seq: ++seq }, x: transfer }, transfer);
        d.postMessage({ after: seq });
      } else d.postMessage({ m }, transfer);
    },
    terminate() { p.postMessage({ end: true }); p.close(); d?.close(); },
  };
  p.onmessage = ({ data }) => {
    if ("error" in data) w.onerror?.({ message: data.error, preventDefault() {} });
    else w.onmessage?.({ data: data.m });
  };
  if (d) d.onmessage = ({ data }) => w.onmessage?.({ data: data.m });
  return w;
}

// ---- the tab ----

// tabSession is the session of this tab in the shared worker, over port.
// The methods are those of session.go, but all return Promises. host has
// status(text) and isolated (what isolatedWorkers of isolated.js returned).
export function tabSession(port: MessagePort, { status, isolated }: { status(text: string): void; isolated: Isolated }) {
  let seq = 0;
  const calls = new Map<number, Call>();
  let builtins: Record<string, ShellBuiltin> = {}; // of the command line that runs
  let write: OnOutput = () => {};
  const workers = new Set<PageWorker>(); // of the pods of this tab, started for the worker
  const requests = new Set<() => void>(); // of fetch and WebSocket, that still run
  let stopped = false;
  const call = (m: string, a: unknown[], extra = {}, transfer: Transferable[] = []) => new Promise<any>((resolve, reject) => {
    calls.set(++seq, { resolve, reject });
    port.postMessage({ t: "call", seq, m, a, ...extra }, transfer);
  });
  const answer = (seq: number, p: Promise<unknown>) => Promise.resolve(p).then(
    (v) => port.postMessage({ t: "hret", seq, v }),
    (e) => port.postMessage({ t: "hret", seq, e: String(e?.message ?? e) }),
  );
  port.onmessage = ({ data: d }) => {
    switch (d.t) {
      case "ret": {
        const c = calls.get(d.seq);
        calls.delete(d.seq);
        if (c) "e" in d ? c.reject(new Error(d.e)) : c.resolve(d.v);
        break;
      }
      case "out": write(d.s, d.e); break;
      case "status": status(d.s); break;
      case "bi": {
        const fn = builtins[d.name];
        const ctx = { stdin: d.stdin, dir: d.dir, write: (s: string) => port.postMessage({ t: "biw", id: d.id, s: String(s) }) };
        Promise.resolve().then(() => fn(d.args, ctx)).then(
          (v) => port.postMessage({ t: "bir", id: d.id, v: typeof v === "number" ? v : undefined }),
          (e) => port.postMessage({ t: "bir", id: d.id, e: String(e?.message ?? e) }),
        );
        break;
      }
      case "hcall":
        if (d.m === "gpuAdapter") void answer(d.seq, gpuAdapter());
        else void answer(d.seq, Promise.reject(new Error(`unknown call ${d.m}`)));
        break;
      case "spawn": relay(d.several ? severalWorker(d.url, d.several, isolated, () => takeWorker(d.url)) : takeWorker(d.url), d.p, d.d, workers); break;
    }
  };
  const method = (m: string) => (...a: any[]) => call(m, a);
  // A port does not tell that the worker has ended, so stop calls gone, if there is one.
  // Returns what forgets it.
  const request = (t: "serve" | "api", r: object, p: MessagePort, gone?: () => void) => {
    if (stopped && gone) { queueMicrotask(gone); return undefined; }
    if (gone) requests.add(gone);
    port.postMessage({ t, r, p }, [p]);
    return () => requests.delete(gone!);
  };
  return {
    shell(src: string, out: OnOutput, fns: Record<string, ShellBuiltin> = {}, stdin: Uint8Array | undefined = undefined): Promise<number> {
      builtins = fns;
      write = out;
      return new Promise((resolve, reject) => {
        calls.set(++seq, { resolve, reject });
        port.postMessage({ t: "shell", seq, src, names: Object.keys(fns), stdin });
      });
    },
    incomplete: method("incomplete"),
    commands: method("commands"),
    key: method("key"),
    resize: method("resize"),
    complete: method("complete"),
    cwd: method("cwd"),
    cancel: method("cancel"),
    usage: method("usage"),
    typing: method("typing"),
    // ack(n): the terminal has shown n bytes of output (flow control)
    ack(n: number) { port.postMessage({ t: "ack", n }); },
    // stop ends the workers of the pods of this tab: the control plane is
    // gone (poweroff, reboot, a crash), and with it their kubelet.
    stop() {
      for (const w of workers) w.terminate();
      workers.clear();
      stopped = true;
      for (const gone of requests) gone();
      requests.clear();
    },
    proxy: (...a: Parameters<TabProxy>) => call("proxy", a),
    // a request of the proxy command or fetch.ts: the worker answers on p itself
    serve: (r: object, p: MessagePort, gone?: () => void) => request("serve", r, p, gone),
    // a request to kube-apiserver (api.ts), answered the same way
    api: (r: object, p: MessagePort, gone?: () => void) => request("api", r, p, gone),
    // the files of the shell (files.ts): bytes, and the directory of a relative path
    readFile: (dir: string, path: string) => call("readFile", [dir, path]),
    writeFile: (dir: string, path: string, data: Uint8Array<ArrayBuffer>) => call("writeFile", [dir, path, data], {}, [data.buffer]),
    // dial(port, onData, onClose): Promise<{send, close}>, like dial.go
    async dial(p: number, onData: (data: Uint8Array<ArrayBuffer>) => void, onClose: () => void) {
      const ch = new MessageChannel();
      const mine = ch.port1;
      mine.onmessage = ({ data }) => {
        if (data == null) { mine.close(); onClose(); } else onData(data);
      };
      const id = ++seq;
      await new Promise((resolve, reject) => {
        calls.set(id, { resolve, reject });
        port.postMessage({ t: "dial", seq: id, port: p, p: ch.port2 }, [ch.port2]);
      }).catch((e) => { mine.close(); throw e; });
      return {
        send(b: Uint8Array) { const c = b.slice(); mine.postMessage(c.buffer, [c.buffer]); },
        close() { mine.postMessage(null); },
      };
    },
  };
}

// gpuAdapter is gpu.ts adapter() in this tab: the shared worker may have no
// WebGPU.
function gpuAdapter() {
  return gpuAPI("", {}).adapter();
}

// relay passes the messages of a worker of this tab and the shared worker on.
// workers holds it while it runs.
export function relay(w: PageWorker, p: MessagePort, direct: MessagePort | undefined, workers: Set<PageWorker>) {
  workers.add(w);
  // from here on the worker of a pod talks to the shared worker itself
  if (direct) w.postMessage({ type: "port", port: direct }, [direct]);
  w.onmessage = ({ data }) => p.postMessage({ m: data }, buffers(data));
  w.onerror = (e) => { e.preventDefault(); p.postMessage({ error: workerError(e) }); };
  // The start message of a pod gets the Modules of the kernel and the CPU
  // of this tab (postStart in vm.js). That takes a moment the first time: the messages
  // keep their order.
  let order: Promise<unknown> = Promise.resolve();
  p.onmessage = ({ data }) => {
    if (data.end) { w.terminate(); workers.delete(w); p.close(); return; }
    const m = data.m;
    order = order.then(() => ((m?.type === "start" || m?.type === "warm") && m.kernelURL ? postStart(w, m, data.x || []) : w.postMessage(m, data.x || [])));
  };
}

// buffers are the ArrayBuffers of a message from a worker of a pod: they
// move on to the shared worker instead of being copied.
function buffers(m: any) {
  const out = new Set<ArrayBuffer>();
  const add = (v: unknown) => {
    if (v instanceof ArrayBuffer) out.add(v);
    else if (ArrayBuffer.isView(v) && v.buffer instanceof ArrayBuffer) out.add(v.buffer);
  };
  if (m && typeof m === "object") Object.values(m).forEach(add);
  add(m);
  return [...out];
}
