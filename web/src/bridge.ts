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
// A shared worker cannot start workers, so the VMs (podworker.ts) and the
// language models (gpuworker.ts) of the pods of a tab run in workers of the
// tab. The worker asks the tab to start one ("spawn") and talks to it
// through a MessagePort that the tab relays. vm.ts and gpu.ts run in the
// shared worker unchanged, with spawn in place of new Worker. The worker
// of a pod gets a second MessagePort, which the tab hands to it: what the
// two say to each other does not pass through the tab then.

import { vmAPI, postStart, severalWorker, takeWorker, workerError } from "../../ctab/vm.ts";
import { gpuAPI } from "./gpu.ts";
import { readFile, writeFile } from "./files.ts";
import { controlPlane } from "./usage.ts";
import type { PodWorker, Spawn } from "../../ctab/types.ts";
import type { GoSession, GuestInfo, Isolated, OnOutput, Output, Proxy as TabProxy, SendRequest, SessionHost, ShellBuiltin, ShellContext, TabConfig } from "./types.ts";

/** A call that waits for its answer. */
interface Call { resolve(v: any): void; reject(e: Error): void }

// ---- the shared worker ----

// serveTab opens the session of a tab on port. cfg is what the tab can run:
// cfg.vm (the options of vmAPI, with absolute URLs) and cfg.gpu (the URL of
// gpuworker.ts), both optional. cfg.guest: the pods run in a browser elsewhere (guest.ts). It resolves to the session (session.go).
// tab: the id of the tab that has the workers of the pods, or the connection to the guest (cluster.ts).
export async function serveTab(port: MessagePort, cfg: TabConfig & { guest?: GuestInfo }, tab?: string) {
  let seq = 0;
  const calls = new Map<number, Call>(); // calls to the tab
  const builtinCalls = new Map<number, Call & Pick<ShellContext, "write" | "exec">>(); // builtins of the terminal that run
  const lines = new Map<number, () => void>(); // command lines of these builtins -> what ends them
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
  if (cfg?.extras) host.extras = cfg.extras;
  if (cfg?.git) host.git = cfg.git;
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
            builtinCalls.set(id, { resolve, reject, write: ctx.write, exec: ctx.exec });
            flush(); // the output before the builtin comes first
            port.postMessage({ t: "bi", id, name, args: [...args], stdin: ctx.stdin, dir: ctx.dir });
          });
        }
        session.shell(d.src, out, builtins, d.stdin).then((v) => ret(d.seq, v), (e) => fail(d.seq, e));
        break;
      }
      case "biw": builtinCalls.get(d.id)?.write(d.s); break;
      case "bix": {
        // a command line that the builtin d.id runs
        const fail = (e: any) => port.postMessage({ t: "bixr", run: d.run, e: String(e?.message ?? e) });
        const c = builtinCalls.get(d.id);
        if (!c) { fail("the command has ended"); break; }
        const { done, cancel } = c.exec(d.src, d.capture ? (s, e) => port.postMessage({ t: "bixo", run: d.run, s, e }) : undefined, d.stdin);
        lines.set(d.run, cancel);
        done.finally(() => lines.delete(d.run)).then((v) => { flush(); port.postMessage({ t: "bixr", run: d.run, v }); }, fail);
        break;
      }
      case "bic": lines.get(d.run)?.(); break;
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

// remoteWorker is a Worker of the tab, as far as vm.ts and gpu.ts use one:
// postMessage, onmessage, onerror and terminate.
//
// direct: the worker takes a port of its own (podworker.ts "port"), and
// only the messages that the tab has to add something to go through the
// tab (relay): start and warm, which get the Modules there. Through the tab
// a message took two hops and a task of the main thread, which is busy when
// the terminal prints. A message of the tab path has a number, and the
// direct port says after which number its next messages come ("after"), so
// that none of them overtakes a start.
// several: the URL of the kernel for more than one CPU, if the machine in it may
// use them (severalWorker in vm.ts).
function remoteWorker(port: MessagePort, url: string, { direct, several }: { direct?: boolean; several?: string } = {}): PodWorker {
  const ch = new MessageChannel(), own = direct ? new MessageChannel() : null;
  port.postMessage({ t: "spawn", url, several, p: ch.port2, d: own?.port2 }, own ? [ch.port2, own.port2] : [ch.port2]);
  const p = ch.port1, d = own?.port1;
  let seq = 0;
  const w: PodWorker = {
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

// openRequests knows the requests of fetch and WebSocket that still run: a MessagePort does not
// tell that the control plane has ended, so end calls their gone.
export function openRequests() {
  const open = new Set<() => void>();
  let ended = false;
  return {
    /** send, whose requests end with the control plane. It returns what forgets the request. */
    track: (send: (r: object, p: MessagePort) => void): SendRequest => (r, p, gone) => {
      if (ended && gone) { queueMicrotask(gone); return undefined; }
      if (gone) open.add(gone);
      send(r, p);
      return () => open.delete(gone!);
    },
    end() {
      ended = true;
      for (const gone of open) gone();
      open.clear();
    },
  };
}

// tabSession is the session of this tab in the shared worker, over port.
// The methods are those of session.go, but all return Promises. host has
// status(text) and isolated (what isolatedWorkers of isolated.ts returned).
export function tabSession(port: MessagePort, { status, isolated }: { status(text: string): void; isolated: Isolated }) {
  let seq = 0;
  const calls = new Map<number, Call>();
  let builtins: Record<string, ShellBuiltin> = {}; // of the command line that runs
  let write: OnOutput = () => {};
  const lines = new Map<number, Call & { out?: OnOutput }>(); // command lines that the builtins run
  const execOf = (id: number): ShellContext["exec"] => (src, out, stdin) => {
    const run = ++seq;
    const done = new Promise<number>((resolve, reject) => { lines.set(run, { resolve, reject, out }); });
    port.postMessage({ t: "bix", id, run, src, capture: !!out, stdin });
    return { done, cancel: () => port.postMessage({ t: "bic", run }) };
  };
  const workers = new Set<PodWorker>(); // of the pods of this tab, started for the worker
  let stopped = false; // no pod may start anymore: its files are deleted meanwhile (poweroff)
  const requests = openRequests();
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
        const ctx = { stdin: d.stdin, dir: d.dir, exec: execOf(d.id), write: (s: string) => port.postMessage({ t: "biw", id: d.id, s: String(s) }) };
        Promise.resolve().then(() => fn(d.args, ctx)).then(
          (v) => port.postMessage({ t: "bir", id: d.id, v: typeof v === "number" ? v : undefined }),
          (e) => port.postMessage({ t: "bir", id: d.id, e: String(e?.message ?? e) }),
        );
        break;
      }
      case "bixo": lines.get(d.run)?.out?.(d.s, d.e); break;
      case "bixr": {
        const c = lines.get(d.run);
        lines.delete(d.run);
        if (c) "e" in d ? c.reject(new Error(d.e)) : c.resolve(d.v);
        break;
      }
      case "hcall":
        if (d.m === "gpuAdapter") void answer(d.seq, gpuAdapter());
        else void answer(d.seq, Promise.reject(new Error(`unknown call ${d.m}`)));
        break;
      case "spawn": if (!stopped) relay(d.several ? severalWorker(d.url, d.several, isolated, () => takeWorker(d.url)) : takeWorker(d.url), d.p, d.d, workers); break;
    }
  };
  const method = (m: string) => (...a: any[]) => call(m, a);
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
      stopped = true;
      for (const w of workers) w.terminate();
      workers.clear();
      requests.end();
    },
    proxy: (...a: Parameters<TabProxy>) => call("proxy", a),
    // a request of the proxy command or fetch.ts: the worker answers on p itself
    serve: requests.track((r, p) => port.postMessage({ t: "serve", r, p }, [p])),
    // a request to kube-apiserver (api.ts), answered the same way
    api: requests.track((r, p) => port.postMessage({ t: "api", r, p }, [p])),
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
export function relay(w: PodWorker, p: MessagePort, direct: MessagePort | undefined, workers: Set<PodWorker>) {
  workers.add(w);
  // from here on the worker of a pod talks to the shared worker itself
  if (direct) w.postMessage({ type: "port", port: direct }, [direct]);
  w.onmessage = ({ data }) => p.postMessage({ m: data }, buffers(data));
  w.onerror = (e) => { e.preventDefault(); p.postMessage({ error: workerError(e) }); };
  // The start message of a pod gets the Modules of the kernel and the CPU
  // of this tab (postStart in vm.ts). That takes a moment the first time: the messages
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
