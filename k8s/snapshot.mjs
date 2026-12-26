// node snapshot.mjs <tabernetes.wasm> <wasm_exec.js> <fs.js>
//
// Saves the Go heap after package init into the binary itself, like the
// saved VM states of the pods (web/src/vmstate.js). The init of all the
// Kubernetes packages takes ~0.9 s in the browser, in every tab and in the
// shared worker, half of it for compiling code that runs only once. With the
// snapshot, main runs after a few milliseconds.
//
// How: main sleeps when globalThis.tabernetesSnapshot is set
// (k8s/tabernetes/main.go). The Go scheduler then has nothing to run and
// returns to JavaScript. At that moment all state of the program is in the
// linear memory and the wasm globals, plus the few JavaScript values Go
// holds. This script runs the binary in Node.js up to that point and writes
// a new binary: the memory becomes its data, the globals start with their
// saved values, and a custom section "tabernetes.snapshot" says how
// web/src/wasm.js rebuilds the JavaScript side and resumes the program.
//
// Then the program goes on and boots the control plane, and the binary
// gets the etcd data of that cluster as the custom section "tabernetes.seed"
// (k8s/tabernetes/seed.go): the cluster that a first visit starts from.
//
// The JavaScript values Go holds must be found again by name in the page,
// so the build fails if Go holds anything else (a js.FuncOf, an object it
// created) after init.
import crypto from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { goTables } from "./gotables.mjs";
import { custom, dataSection, HEADER, name, readLEB, readSLEB, section, sections, sLEB, uLEB } from "./wasmbin.mjs";

const [wasmPath, wasmExecPath, fsPath] = process.argv.slice(2);
const SECTION = "tabernetes.snapshot", SEED = "tabernetes.seed";
// Must be the env of web/src/terminal.js and web/src/cluster.js: Go reads it
// during init, and its strings point into the memory of the snapshot.
const ENV = { HOME: "/root", USER: "root", PATH: "/usr/bin" };
// The names under which Go finds the values it holds, in this order.
const NAMES = ["Object", "Array", "Uint8Array", "process", "path", "fs", "fetch", "crypto", "Date", "performance", "TextEncoder", "TextDecoder"];

// globals parses the global section: [{type, mut}].
function globals(body) {
  let [n, p] = readLEB(body, 0);
  const g = [];
  while (n--) {
    const type = body[p], mut = body[p + 1];
    p += 2;
    const op = body[p++];
    if ((type === 0x7f && op !== 0x41) || (type === 0x7e && op !== 0x42)) throw new Error("unexpected global initializer");
    p = readSLEB(body, p)[1];
    if (body[p++] !== 0x0b) throw new Error("unexpected global initializer");
    g.push({ type, mut });
  }
  return g;
}

// ---- run the program up to main ----
const wasm = fs.readFileSync(wasmPath);
const secs = sections(wasm);
if (secs.some((s) => s.name === SECTION)) throw new Error("the binary has a snapshot already");
const gsec = secs.find((s) => s.id === 6);
const types = globals(gsec.body);

// Every global is exported as g<i>: this script reads them here, and the
// page reads and sets them to hibernate the control plane (web/src/hibernate.js).
const exports = (() => {
  const s = secs.find((s) => s.id === 7);
  const [n, p] = readLEB(s.body, 0);
  const extra = types.map((_, i) => Buffer.concat([name(`g${i}`), Buffer.from([3]), uLEB(i)]));
  return Buffer.concat([uLEB(n + types.length), s.body.subarray(p), ...extra]);
})();
const write = (s, body = s.body) => (s.id === 0 ? custom(s.name, body) : section(s.id, body));
const probe = Buffer.concat([HEADER, ...secs.map((s) => write(s, s.id === 7 ? exports : s.body))]);

// A page has no process object: wasm_exec.js puts a stub there and fs.js
// adds to it. Node's own process is read-only in parts, so hide it.
const nodeProcess = process;
Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
vm.runInThisContext(fs.readFileSync(wasmExecPath, "utf8"), { filename: wasmExecPath });
const { installFS } = await import(pathToFileURL(fsPath).href);
let output = "";
installFS((_, text) => { output += text; });
// Files that init leaves open would be missing from the fs of the page.
let open = 0;
for (const [fn, d] of [["open", 1], ["close", -1]]) {
  const f = globalThis.fs[fn];
  globalThis.fs[fn] = (...a) => {
    const cb = a[a.length - 1];
    a[a.length - 1] = (err, ...r) => { if (!err) open += d; cb(err, ...r); };
    return f.apply(globalThis.fs, a);
  };
}
const constants = JSON.stringify(globalThis.fs.constants);

const go = new globalThis.Go();
go.env = ENV;
globalThis.tabernetesSnapshot = true;
const { instance } = await WebAssembly.instantiate(probe, go.importObject);
const t0 = performance.now();
go.run(instance); // returns at the first pause, the sleep in main
const ms = performance.now() - t0;
if (go.exited) throw new Error(`the program exited before main paused\n${output}`);
if (open) throw new Error(`init left ${open} files open`);
// Nothing may run on: the snapshot is the state right now.
for (const t of go._scheduledTimeouts.values()) clearTimeout(t);
if (go._scheduledTimeouts.size !== 1) throw new Error(`expected the one timer of the sleep in main, got ${go._scheduledTimeouts.size}`);

const mem = Buffer.from(instance.exports.mem.buffer.slice(0));
const gvals = types.map((_, i) => instance.exports[`g${i}`].value);

// The JavaScript values Go holds, by the name the page finds them with.
const values = [];
const found = [];
const lookup = (v) => {
  for (const k of NAMES) if (globalThis[k] === v) return [k];
  for (const [p, o] of found) {
    for (const k of Object.getOwnPropertyNames(o)) {
      try { if (o[k] === v) return [...p, k]; } catch { /* a getter that throws */ }
    }
  }
  return null;
};
for (let id = 7; id < go._values.length; id++) {
  const v = go._values[id];
  if (go._idPool.includes(id)) { values.push(null); continue; } // Go let go of it, the slot is free
  const path = lookup(v);
  if (!path) throw new Error(`Go holds a JavaScript value that the page cannot find by name: ${typeof v} ${Object.prototype.toString.call(v)}`);
  if (v && (typeof v === "object" || typeof v === "function")) found.push([path, v]);
  values.push(path);
}
const meta = {
  values,
  refs: go._goRefCounts.slice(7),
  idPool: go._idPool,
  nextTimeout: go._nextCallbackTimeoutID,
  env: ENV,
  constants,
  // A hibernated control plane (web/src/hibernate.js) resumes only in the
  // binary that it ran in.
  build: crypto.createHash("sha256").update(wasm).digest("hex").slice(0, 16),
};

// ---- write the new binary ----
// The linker writes a table of 43 MB to find the function of a PC. On Wasm that
// is the number of the function, and findfunc does not need it (patch.go).
const { findfunctab } = goTables(mem);
mem.fill(0, findfunctab.start, findfunctab.end);
const data = dataSection(mem);
const global = Buffer.concat([uLEB(types.length), ...types.map(({ type, mut }, i) =>
  Buffer.concat([Buffer.from([type, mut, type === 0x7f ? 0x41 : 0x42]), sLEB(gvals[i]), Buffer.from([0x0b])]))]);

const out = [HEADER];
for (const s of secs) {
  let body = s.body;
  if (s.id === 5) {
    // the memory starts as big as the saved one
    const [n, p] = readLEB(body, 0);
    if (n !== 1) throw new Error("expected one memory");
    const flags = body[p];
    const q = readLEB(body, p + 1)[1];
    const max = flags & 1 ? body.subarray(q) : Buffer.alloc(0);
    body = Buffer.concat([uLEB(1), Buffer.from([flags]), uLEB(mem.length / 65536), max]);
  } else if (s.id === 6) body = global;
  else if (s.id === 7) body = exports;
  else if (s.id === 11) body = data.body;
  else if (s.id === 12) body = uLEB(data.count);
  out.push(write(s, body));
}
out.push(custom(SECTION, Buffer.from(JSON.stringify(meta))));
const result = Buffer.concat(out);
await WebAssembly.compile(result); // fails here, not in the browser
console.log(`snapshot: init took ${Math.round(ms)} ms, ${(mem.length / 2 ** 20).toFixed(0)} MiB of memory in ${data.count} segments, Go holds ${values.map((p) => p?.join(".")).join(", ")}`);

// ---- the seed: the cluster of a first visit, see k8s/tabernetes/seed.go ----
// The program goes on from the sleep in main and boots the control plane
// here; Go hands over the etcd data after the addons, before the controllers.
const t1 = performance.now();
const seed = await new Promise((resolve, reject) => {
  globalThis.tabernetesMakeSeed = (a) => resolve(Buffer.from(a));
  go._exitPromise.then(() => reject(new Error("the program exited before it made the seed")));
  setTimeout(() => reject(new Error("no seed after 120 s")), 120_000).unref();
  go._resume();
});
fs.writeFileSync(wasmPath, Buffer.concat([result, custom(SEED, seed)]));
console.log(`seed: the boot took ${Math.round(performance.now() - t1)} ms, ${(seed.length / 1024).toFixed(0)} KiB`);
nodeProcess.exit(0); // the Go program would go on in the background
