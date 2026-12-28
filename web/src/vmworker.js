// The worker of a pod on a tab node that runs a container image (vm.js,
// k8s/tabernetes/vm.go): the side of the kubelet beside the kernel of the
// pod. The runtime is vm/api: it pulls the linux/arm64 variant of an
// image from the registry mirror into the image store of the browser
// (images.mjs), and boots a machine (machine.mjs) that runs the containers
// with the layers as their root file systems. This file knows what a pod is:
// the pull policy, the files of its volumes, its messages to Go. It runs in
// the worker of the kernel, so nothing of the pod passes one more thread.
//
// The VM boots while the image is pulled (~30 ms).
//
// Docker Hub sends no CORS headers, so the page cannot pull from it. The
// mirror is a pull-through cache of Docker Hub that does. The unpacked
// layers stay in the browser: a second pull finds the image "already present
// on machine", in every tab and after a reload.
import { WebtuxError } from "../../vm/api/errors.mjs";
import { mirrorFor, openImages, unpackLayerFor } from "../../vm/api/images.mjs";
import { imageFSCapacity, layerFile } from "../../vm/api/layers.mjs";
import { Machine, exercise } from "../../vm/api/machine.mjs";
import { browserOf } from "./browser.js";
import { Gateway } from "./gateway.js";
import { podLinks } from "./links.js";
import { nodeImages } from "./nodeimages.js";
import { openVolume } from "./volumes.js";
import { unpackStream } from "./zstd.js";
import { compileFor } from "../../vm/host/ahead.mjs";
import { HOST, ICMP, PORT, TCP, UDP } from "../../vm/host/flows.mjs";
import { run as runCPU } from "../../vm/host/kernelworker.mjs";
import { Router } from "../../vm/host/router.mjs";

// What this worker says goes to the one that runs vm.js: the tab, or the
// shared worker of the control plane through a port of its own ("port"
// below), which the tab would only pass on. The tab still starts the layer
// workers (toTab).
let direct = null;
const toTab = (m, transfer) => self.postMessage(m, transfer || []);
const post = (m, transfer) => (direct ? direct.postMessage({ m }, transfer || []) : toTab(m, transfer));
// The images of older versions: linux/386, for an x86 emulator.
for (const name of ["tabernetes-images", "tabernetes-configs"]) caches.delete(name).catch(() => {});

// Bytes, of the VM of a pod without a memory limit (vmMemory in
// k8s/tabernetes/resize.go). The files of the image are not in it, only what
// the container runs and writes to tmpfs, plus the page cache. Every pod has a
// worker and a wasm memory of its own, which the browser backs with RAM only
// where the pod wrote, and the kernel takes it only when the pod needs it.
const DEFAULT_MEMORY = 2 ** 30;

// The release for lscpu. "dev" is none: programs read a number there.
const RELEASE = typeof TABERNETES_VERSION === "string" && /^v\d/.test(TABERNETES_VERSION) ? TABERNETES_VERSION.slice(1) : undefined;

// ---- images ----

let registry; // the mirrors, from the start message
const storage = { directory: "tabernetes", zstd: unpackStream };
const images = openImages({
  ...storage,
  cache: "tabernetes-images-arm64", // the configs of the images, small JSON blobs
  registry: (ref) => mirrorFor(registry, ref),
  spawnUnpacker: () => helper("layers"),
});

// The image is not there and the pull policy is Never.
class NeverPullError extends Error {}

// MountError says which persistent volume the storage of the browser did not open.
class MountError extends Error {
  constructor(volume, cause) {
    super(`the storage of the browser: ${cause?.message || cause}`, { cause });
    this.volume = volume;
  }
}

// pullImage pulls an image, or finds it present. policy is the
// imagePullPolicy of the container: with IfNotPresent and Never, an image
// that a pull of the same reference left complete is used without asking
// the registry, as the kubelet does.
// fetching() is called when something of the image is missing. anyPlatform is
// for a volume: its files are only data.
async function pullImage(image, policy, fetching, { later, anyPlatform, onProgress } = {}) {
  if (policy !== "Always") {
    const img = await images.get(image, { anyPlatform });
    if (img) return img;
    if (policy === "Never") throw new NeverPullError(`Container image "${image}" is not present with pull policy of Never`);
  }
  return images.pull(image, { onDownload: fetching, onProgress, later, anyPlatform, parts: true });
}

// Helpers are workers with this script again: the ones that unpack layers
// ("layers"), one for each further CPU of a machine ("cpu"), and the one that
// compiles the hot code of the programs of all pods of the tab ("compile"). The tab
// makes them (podWorker in vm.js) and gives them the other end of a
// MessageChannel. This worker could make them itself, but in Firefox (seen in
// 162) that froze it for good in some first pods: new Worker() in a worker
// waits until the main thread has registered the debugger of the
// new worker, on the condition variable on which the new worker waits for
// its events, and the wake-up can go to the wrong one. In the isolated frame of a tab
// (isolated.js) it does: nobody there would answer, and only Chrome has such frames.
const helpers = new Map(); // id -> what helper returned
let helperSeq = 0;
let alone = false; // in such a frame
let frameKernel, gotKernel; // what the frame says about the kernel for several CPUs: {module} or {error}
function helper(role) {
  const { port1, port2 } = new MessageChannel();
  const id = ++helperSeq;
  let own = null;
  const w = {
    onmessage: null,
    onerror: null,
    broken: false,
    postMessage: (m, transfer = []) => port1.postMessage(m, transfer),
    terminate() {
      helpers.delete(id);
      port1.close();
      if (own) own.terminate();
      else toTab({ type: "helperEnd", id });
    },
  };
  port1.onmessage = (e) => w.onmessage?.(e);
  helpers.set(id, w);
  if (alone) {
    own = new Worker(self.location.href, { name: role });
    own.onerror = (e) => { e.preventDefault(); helperFailed(id); };
    own.postMessage({ type: role, port: port2 }, [port2]);
  } else toTab({ type: "helper", role, id, port: port2 }, [port2]);
  return w;
}

// helperFailed: the tab could not start the helper id, or it crashed.
function helperFailed(id) {
  const w = helpers.get(id);
  if (!w) return;
  w.broken = true;
  w.onerror?.();
}

// ---- the machine ----

const fetchBytes = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status} ${r.statusText}`);
  return new Uint8Array(await r.arrayBuffer());
};
let initFile = null; // the program, fetched once per worker

// The tab compiled the kernel and the CPU (postStart in vm.js); without its
// Modules the worker loads the files. In an isolated frame, the frame compiled the
// kernel for several CPUs, which brings them; if it could not, the machine has one CPU.
async function modulesOf(m) {
  const load = (url) => WebAssembly.compileStreaming(fetch(url)).catch(() => fetchBytes(url));
  initFile ??= fetchBytes(m.initURL);
  const frame = await frameKernel;
  if (frame?.module) m = { kernelModule: frame.module };
  else if (frame) console.warn("tabernetes: one CPU, without the kernel for several:", frame.error);
  const [init, kernel, cpu] = await Promise.all([initFile, m.kernelModule || load(m.kernelURL), m.cpuModule || (m.cpuURL && load(m.cpuURL))]);
  return { init, kernel, cpu };
}

const spawnCompiler = () => helper("compile");

// bootVM boots the kernel of the pod (~30 ms), without the files of the pod.
async function bootVM(m, memory) {
  return new Machine({
    modules: await modulesOf(m), memory, reserve: m.reserve, cpus: Math.min(m.cpus || 1, navigator.hardwareConcurrency || 1), spawnCPU: () => helper("cpu"), spawnCompiler,
    release: RELEASE, product: `tabernetes in ${browserOf()}`,
    onFail: (message) => { flushConsole(); post({ type: "error", message }); },
    onVolumeError: (volume, e) => post({ type: "unsaved", volume, message: e.message }),
  }).boot();
}

// A spare worker (vm.js) gets "warm" before there is a pod for it: it boots
// a VM, which then waits for the memory limit, the address and the
// root file system of the next pod, and opens the image store. The first one
// of a tab warms the code of the kernel too (exercise).
let warm = null; // promise of the VM
let exercising = null;
function warmUp(m) {
  warm = bootVM(m, DEFAULT_MEMORY);
  warm.then(async () => {
    if (!m.exercise) return;
    const modules = await modulesOf(m);
    if (warm) exercising = exercise(modules, DEFAULT_MEMORY, spawnCompiler);
  }, () => {});
  images.open().catch(() => {});
}

// ---- the pod ----

let vm = null; // the machine of the pod
let started = null; // resolves once the containers are there
const conns = new Map();
let podSettled = () => {};

const hostsFile = (m) => `# Kubernetes-managed hosts file.\n127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n${m.ip ? `${m.ip}\t${m.hostname || ""}\n` : ""}`;

// The volumes of the pod for the machine. Files of a ConfigMap, Secret,
// downward API or projected volume are laid out like the atomic writer of the
// kubelet does: the data in a directory with a time stamp, ..data links to it,
// and each entry is a link through ..data. An emptyDir is an empty directory,
// or a tmpfs (medium Memory). A persistent volume keeps its files in the
// storage of the browser (volumes.js). An image volume has the layers of an image.
const volumeStore = {
  async open(pv) {
    const files = await openVolume(pv).catch((e) => { throw new MountError(pv, e); });
    const { data } = files, write = data.write.bind(data), flush = data.flush.bind(data);
    data.write = (...args) => { stillFlushing(); return write(...args); };
    // nothing can be said meanwhile, and a slow disk may have much to write
    data.flush = () => { if (flushing) post({ type: "flushing", ms: 60000 }); flush(); if (flushing) post({ type: "flushing" }); };
    return files;
  },
};

// The page waits for the last write-back as long as it hears once per second that it goes on (stop in
// vm.js). A timer alone cannot say it: the kernel may write for seconds without giving the thread away.
let flushing = 0; // when the page heard it last, 0: no write-back that it waits for
function stillFlushing() {
  if (!flushing || performance.now() - flushing < 1000) return;
  flushing = performance.now();
  post({ type: "flushing" });
}
async function flush() {
  flushing = performance.now();
  const timer = setInterval(stillFlushing, 500);
  try {
    await vm?.sync();
  } catch {
    // onVolumeError said it
  }
  clearInterval(timer);
  flushing = 0;
  post({ type: "flushed" });
}

function volumeSpecs(volumes, images) {
  const specs = {};
  for (const [name, v] of Object.entries(volumes || {})) {
    if (v.image) { specs[name] = { image: images[name] }; continue; }
    if (v.pv) { specs[name] = { store: volumeStore, name: v.pv, group: v.fsGroup }; continue; }
    const spec = specs[name] = { group: v.fsGroup };
    if (v.medium === "Memory") Object.assign(spec, { tmpfs: true, size: v.sizeLimit });
    // a hostPath (k8s/tabernetes/hostpath.go)
    if (v.host) spec.files = { host: v.host.link ? { symlink: v.host.link } : v.host.file ? { data: v.host.file, mode: 0o644 } : { directory: true, mode: v.host.dir } };
    if (v.files) spec.files = { ...nestedDirs(v), ...atomicFiles(v) };
  }
  return specs;
}

// The directories where a container mounts another volume below this one. A new
// ..<stamp> (the message "update") leaves them alone.
function nestedDirs({ files, dirs = [], fsGroup: gid }) {
  const top = (p) => p.split("/")[0];
  return Object.fromEntries(dirs.filter((d) => !files.some((f) => top(f.path) === top(d))).map((d) => [d, { directory: true, gid }]));
}

function atomicFiles({ files, fsGroup: gid }) {
  const stamp = `..${new Date().toISOString().replace(/[-:]/g, "_").replace("T", "_").replace("Z", "")}`;
  const out = { [stamp]: { directory: true, gid }, "..data": { symlink: stamp } };
  // with an fsGroup, the kubelet lets the group read them
  const read = gid === undefined ? 0 : 0o440;
  for (const f of files) {
    out[`${stamp}/${f.path}`] = { data: f.data, mode: f.mode | read, uid: f.uid, gid };
    const top = f.path.split("/")[0];
    out[top] = { symlink: `..data/${top}` };
  }
  return out;
}

// Go names a volume by its directory in the VM (volDir in podconfig.go).
function mountOf({ src, dst, ro }) {
  const [volume, ...sub] = src.replace("/.tabernetes/v/", "").split("/");
  return { volume, subPath: sub.join("/"), path: dst, readOnly: ro };
}

// The console is stdout and stderr of the first container, and the kernel.
// Batch the bytes. A character of several bytes may be split between two
// batches.
const utf8 = new TextDecoder();
let out = "", outTimer = 0;
function flushConsole() {
  clearTimeout(outTimer);
  outTimer = 0;
  if (out) post({ type: "console", data: out });
  out = "";
}
function onConsole(bytes) {
  out += utf8.decode(bytes, { stream: true });
  if (out.length >= 4096) flushConsole();
  else if (!outTimer) outTimer = setTimeout(flushConsole, 20);
}

// create makes a container of the pod in the machine. i is its index, there
// and in Go.
function create(image, c, i) {
  const text = new TextDecoder();
  return vm.create({
    image, index: i, target: c.target, name: c.name, entrypoint: c.command, args: c.args, env: c.env, cwd: c.workingDir, user: c.user,
    stdin: c.stdin, stdinOnce: c.stdinOnce, tty: c.tty, console: c.console, mounts: (c.mounts || []).map(mountOf),
    groups: c.groups, strictGroups: c.strictGroups, capabilities: c.capabilities, noNewPrivileges: c.noNewPrivileges, readOnly: c.readOnly, terminationLog: c.terminationLog,
    onStart: (identity) => post({ type: "started", i, memory: vm.stats().memory, identity }),
    onExit(code, message, log, oom) {
      if (c.console) flushConsole();
      post({ type: "exit", i, code, message, log, oom });
    },
    onOutput(bytes) {
      const data = text.decode(bytes, { stream: true });
      if (data) post({ type: "log", i, data });
    },
  });
}

// Images of containers whose turn comes later (behind the init containers) are
// pulled when the pod starts, without a word: Go hears of them when it adds the
// container.
const early = new Map(); // image -> {image: promise, downloads, onDownload, ms}
function pullEarly({ image, pullPolicy }) {
  if (early.has(image) || pullPolicy === "Never") return;
  const t0 = Date.now(), p = { downloads: false, onDownload: () => {}, ms: 0 };
  p.image = pullImage(image, pullPolicy, () => { p.downloads = true; p.onDownload(); }).then((img) => {
    p.ms = Date.now() - t0;
    if (!img.present) void makeRoom();
    return img;
  });
  p.image.catch(() => {});
  early.set(image, p);
}

// pull pulls the image of a container or of a volume, and tells Go about it. onProgress: of
// pullImage, which an early pull does not have.
async function pull(c, later, onProgress) {
  const i = c.index ?? 0, t0 = Date.now(), p = early.get(c.image);
  const fetching = () => post({ type: "pulling", i });
  try {
    let img = null;
    if (p) {
      early.delete(c.image);
      if (p.downloads) fetching();
      p.onDownload = fetching;
      img = await p.image.catch(() => null); // else once more, for its error
    }
    img ??= await pullImage(c.image, c.pullPolicy, fetching, { later, anyPlatform: c.anyPlatform, onProgress });
    post({ type: "pulled", i, present: img.present, size: img.size, imageID: img.digest, stopSignal: img.config.StopSignal, user: img.config.User, ms: Math.max(p?.ms || 0, Date.now() - t0) });
    return img;
  } catch (e) {
    e.container = i;
    e.image = c.image;
    throw e;
  }
}

const pullError = (e) => ({
  type: "error", pull: true, i: e.container, never: e instanceof NeverPullError,
  message: e instanceof NeverPullError || e instanceof WebtuxError ? e.message : `failed to pull and unpack image "${e.image}": ${e.message}`,
});

// openLayers opens the layers of the images for the machine: each takes a few
// file system calls (OPFS).
const blobs = new Map(); // digest -> promise
async function openLayers(img) {
  const layers = await Promise.all(img.layers.map(async ({ id, index, blob }) => {
    if (blob) return { index, blob }; // it is still on its way
    if (!blobs.has(id)) blobs.set(id, images.store.layer(id));
    return { index, blob: await blobs.get(id) };
  }));
  return { config: img.config, layers };
}

// rootOf is the image of c, ready for the machine. When its files cannot be
// opened, that is a failed pull too.
async function rootOf(c, pulled) {
  const img = await pulled;
  try {
    return await openLayers(img);
  } catch (e) {
    for (const { id } of img.layers) blobs.delete(id);
    throw Object.assign(e, { container: c.index ?? 0, image: c.image });
  }
}

// An image that came may need room; the layers of this pod are in use by now.
const makeRoom = () => images.store.gc().catch((e) => console.warn("tabernetes: image garbage collection:", e));

// The config of the pod (env, command and args of each container, the files
// of the volumes) comes with the start message, or a moment later: the
// kubelet side reads ConfigMaps and Secrets and asks for a token while the
// images come.
let gotConfig = () => {};

// start starts the pod: the containers in m.containers now, the ones in m.early
// come later (add). A pod with one container waits for its image, and ends
// without it. With m.several, the VM goes on as soon as one of them has its
// image, or none can have it: the others follow when theirs is there, and Go
// adds the ones whose pull failed again.
async function start(m) {
  const t0 = Date.now();
  exercising?.stop();
  registry = m.registry;
  started = new Promise((r) => (podSettled = r));
  const memory = m.memory || DEFAULT_MEMORY;
  const configReady = m.config !== undefined ? Promise.resolve(m.config) : new Promise((r) => (gotConfig = r));
  // The VM of a spare worker, or one that boots while the image is pulled.
  let booted;
  if (warm && memory <= DEFAULT_MEMORY && !(m.cpus > 1)) {
    booted = warm.then(async (v) => { await v.setMemory(memory); return v; }).catch(() => bootVM(m, memory));
  } else {
    warm?.then((v) => v.close(), () => {});
    booted = bootVM(m, memory);
  }
  warm = null;
  const drop = () => booted.then((v) => v.close(), () => {});
  booted.catch(() => {});
  const { containers, several } = m, imageVolumes = m.imageVolumes || [];
  const late = m.node ? lateLayers : undefined;
  const onProgress = m.node ? (loaded, total) => post({ type: "progress", loaded, total }) : undefined;
  const pulls = containers.map((c) => pull(c, late, onProgress)), volumePulls = imageVolumes.map((v) => pull({ ...v, anyPlatform: true }));
  for (const c of m.early || []) pullEarly(c);
  void Promise.allSettled([...pulls, ...volumePulls]).then((all) => { if (all.some((r) => r.value && !r.value.present)) void makeRoom(); });
  const roots = containers.map(async (c, i) => {
    try {
      return await rootOf(c, pulls[i]);
    } catch (e) {
      if (!several) throw e;
      post(pullError(e));
      return null;
    }
  });
  let volumeRoots;
  try {
    [volumeRoots] = await Promise.all([Promise.all(imageVolumes.map((v, i) => rootOf(v, volumePulls[i]))), ...(several ? [] : roots)]);
  } catch (e) {
    drop();
    post(pullError(e));
    return;
  }
  const cfg = await configReady, skip = cfg.skip || []; // without a part of their env
  for (const c of containers) Object.assign(c, cfg.containers?.[c.name]);
  const volumeImages = Object.fromEntries(imageVolumes.map(({ name }, i) => [name, volumeRoots[i]]));

  const v = await booted;
  if (m.node) nodeNetwork(v, m, await pulls[0]);
  else clusterNetwork(v.network, m);
  const files = {}, volumes = volumeSpecs(cfg.volumes, volumeImages);
  if (m.nodeFiles) volumes[".node"] = { files: m.nodeFiles }; // nodeVolume in podconfig.go
  else files["etc/hosts"] = hostsFile(m);
  if (m.resolvConf) files["etc/resolv.conf"] = m.resolvConf;
  v.configure({
    hostname: m.hostname, ip: m.ip, gateway: m.gateway, sharePID: m.sharePID, several, sysctls: m.sysctls, files, volumes,
    // the size of the root file system for df
    storage: await imageFSCapacity(),
  });
  try {
    await v.openVolumes();
  } catch (e) {
    drop();
    post({ type: "error", message: String(e?.message || e), volume: e?.volume });
    return;
  }
  // the ones that can start; with root once their image is there
  const wanted = containers.map((c, i) => ({ c, coming: roots[i], root: null })).filter(({ c }) => !skip.includes(c.name));
  await Promise.any(wanted.map(async (w) => {
    w.root = await w.coming;
    if (!w.root) throw new Error("no image");
  })).catch(() => {});
  vm = v;
  vm.onConsole = onConsole;
  const starts = new Set((m.start || []).map(Number));
  const make = (c, root) => {
    const container = create(root, c, c.index ?? 0);
    if (starts.has(container.index)) container.start();
  };
  for (const { c, coming, root } of wanted) {
    if (root) make(c, root);
    else adding.set(c.index, coming.then((r) => { if (r) make(c, r); }).catch((e) => post({ type: "error", i: c.index, message: e.message })));
  }
  // none is there yet
  if (!vm.containers.length) vm.up().catch((e) => post({ type: "error", message: e.message }));
  podSettled();
  post({ type: "booted", ms: Date.now() - t0 });
}

// command runs a line of Go: "start <i>", "kill <i> <signal>". A container that
// starts again has the files of its image, and what it wrote is gone.
async function command(line) {
  await started;
  const [word, i, signal] = line.split(" ");
  await adding.get(+i);
  const c = vm.containers[i];
  if (word === "start") c?.start({ clean: true });
  else if (word === "kill") c?.kill(Number(signal));
}

// setMemory gives the running VM another memory limit.
async function setMemory(bytes) {
  await started;
  await vm.setMemory(bytes).then(() => post({ type: "memory", bytes }), (e) => post({ type: "memory", bytes, message: e.message }));
}

// add pulls the image of a container that comes after the start and adds it
// to the running VM: an ephemeral container of kubectl debug, which starts at
// once, or a container whose image changed.
const adding = new Map(); // index -> promise
async function add(c) {
  let img;
  try {
    img = await pull(c);
  } catch (e) {
    post(pullError(e));
    return;
  }
  const added = Promise.all([openLayers(img), started]).then(([root]) => create(root, c, c.index));
  adding.set(c.index, added);
  const container = await added;
  if (c.start) container.start();
}

// wire passes the events of a TCP connection of the network to the
// page: connect, data, eof (the pod sent a FIN) and close (it is gone).
// A reader that says how much it has read (the message "read"; Go does,
// vmconn.go) holds the pod back: with CONN_HIGH bytes on their way, the
// window of the pod is closed until CONN_LOW are left. A pod writes many
// times faster than kubectl takes it, and what waits would fill the memory
// of Go.
const CONN_HIGH = 2 << 20, CONN_LOW = 1 << 20;
const readers = new Map(); // id of a connection -> {flow, unread, held}
function wire(id, c, flow = false) {
  conns.set(id, c);
  const r = { flow, unread: 0, held: false };
  readers.set(id, r);
  // The network hands over one TCP segment (up to 64 KiB) at a time. Each message costs the tab, the shared worker and Go a wake-up,
  // so the segments of one run of the kernel go out as one message.
  let parts = [], size = 0;
  const flush = () => {
    if (!size) return;
    // one segment: its frame goes on as it is, nobody else has it (tcpip.mjs)
    const data = parts.length === 1 ? parts[0] : new Uint8Array(size);
    if (parts.length > 1) { let o = 0; for (const p of parts) { data.set(p, o); o += p.length; } }
    parts = []; size = 0;
    post({ type: "conn", id, event: "data", data }, [data.buffer]);
  };
  c.on("connect", () => post({ type: "conn", id, event: "connect" }));
  c.on("data", (d) => {
    if (!size) queueMicrotask(flush);
    parts.push(d);
    size += d.length;
    if (!r.flow) return;
    r.unread += d.length;
    if (!r.held && r.unread > CONN_HIGH) { r.held = true; c.pause(); }
  });
  // the pod closed its side
  c.on("shutdown", () => { flush(); post({ type: "conn", id, event: "eof" }); });
  // the pod reset the connection
  c.on("close", () => { flush(); unwire(id); post({ type: "conn", id, event: "close" }); });
}
function unwire(id) {
  conns.delete(id);
  readers.delete(id);
}
// the reader of a connection has read n bytes
function took(id, n) {
  const r = readers.get(id);
  if (!r) return;
  r.unread -= n;
  if (r.held && r.unread < CONN_LOW) { r.held = false; conns.get(id)?.resume(); }
}

function connect(id, port, flow, to) {
  if (!vm) { post({ type: "conn", id, event: "close" }); return; }
  wire(id, vm.connect(port, undefined, to), flow);
}

const ip4 = (s) => new Uint8Array(s.split(".").map(Number));

// clusterNetwork hands what the pod sends into the cluster network to the
// page (Go, clusternet.go): the first packet of each TCP connection, UDP
// flow or ping to a pod IP or a ClusterIP, and the DNS queries. Go says
// where it goes. When that is another pod in a browser, the packets go on
// from this worker to the one of that pod (link), without the page. The rest stays
// with the network (HTTP through fetch(), vm/host/http.mjs). When the page has a gateway,
// Go decides about the addresses outside the cluster too, and the names have their real ones.
// Without one, a node of join --docker is the gateway while it is connected (nodegateway.js).
let internet = null, online = false, told = null;
// setInternet: option is what vm.js sends, a gateway or {node: whether one is connected}
function setInternet(option, net) {
  online = !!option && (told ?? option.node !== false); // a message may have come before the network
  internet = option ? new Gateway("node" in option ? nodeChannel : option, net) : null;
}
const channelWaits = [];
const nodeChannel = () => new Promise((resolve) => { channelWaits.push(resolve); post({ type: "gateway" }); });
const FETCH = "192.168.87.1"; // fetchAdapterIP in clusternet.go, OUTSIDE in tcpip.mjs
let outbound = 0; // ids of what the pod opens: negative
// may the pod reach names outside the cluster (a NetworkPolicy)? Go tells
// it once the policies are known; until then it may.
let egress = true;
function setEgress(allowed) { egress = !!allowed; egressSet = true; }
let egressSet = false;
const dnsWaits = new Map();
let dnsNext = 0;
// addresses of Services outside m.clusterCIDRs: externalIPs and the ones of a
// ServiceCIDR that was added. Go names them again after each change.
let serviceIPs = null;
function clusterNetwork(net, m) {
  if (!m.clusterCIDRs?.length) return;
  const nets = m.clusterCIDRs.map((c) => {
    const [ip, bits] = c.split("/");
    const mask = bits === "0" ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return [(ip4u(ip4(ip)) & mask) >>> 0, mask];
  });
  serviceIPs ??= new Set(m.serviceIPs);
  const inCluster = (a) => { const u = ip4u(a); return nets.some(([n, mask]) => ((u & mask) >>> 0) === n) || serviceIPs.has(a.join(".")); };
  // an egress message may have come before the network
  if (!egressSet && m.egress != null) egress = !!m.egress;
  setInternet(m.internet, net);
  // what fetch() is there for
  const byFetch = (ip) => !online || ip === FETCH;
  const ask = (o, proto, ip, via) => {
    post({ type: "dial", id: outbound, proto, ip, port: o.port, via });
    return true;
  };
  // A NetworkPolicy denies names outside the cluster: no answer, and the
  // next packet is checked again.
  const deny = (o) => { queueMicrotask(() => o.drop()); return true; };
  net.claimTCP = (c) => {
    // HTTP through fetch()
    const ip = c.ip.join(".");
    if (!inCluster(c.ip) && byFetch(ip)) return egress ? false : deny(c);
    wire(--outbound, c);
    return ask(c, "TCP", ip, "");
  };
  net.claimFlow = (flow) => {
    // The gateway answers itself. DNS goes to resolveDNS below, but not the
    // one of another name server in the cluster.
    const dns = flow.proto === UDP && flow.port === 53, ip = ip4(flow.ip);
    if (flow.ip === m.gateway || (dns && flow.ip === m.clusterDNS)) return false;
    if (!inCluster(ip) && byFetch(flow.ip)) return egress || dns ? false : deny(flow);
    conns.set(--outbound, flow);
    return ask(flow, flow.proto === UDP ? "UDP" : "ICMP", flow.ip, flow.via);
  };
  // Go answers all names: the cluster domain, and which other names stand
  // for fetch() (clusternet.go)
  net.resolveDNS = (q) => {
    if (qname(q) == null) return undefined;
    return new Promise((resolve) => {
      const id = ++dnsNext;
      dnsWaits.set(id, resolve);
      post({ type: "dns", id, query: q }, [q.buffer]);
      setTimeout(() => { if (dnsWaits.delete(id)) resolve(null); }, 5000);
    });
  };
}

// outside sends what the pod opened to the gateway.
function outside(id) {
  const c = conns.get(id), tcp = readers.has(id);
  unwire(id);
  if (!c) return;
  if (!online) c.reset(HOST); // the node left meanwhile
  else if (tcp) internet.connect(c);
  else internet.forward(c);
}

// The ways to the workers of other pods: vm.js gives their other ends to those.
let router = null; // of a node: its pods are behind it (nodeNetwork)
const links = podLinks(() => router ?? vm?.network);

// answered takes what the pod waits for (clusterNetwork) out of conns.
function answered(id) {
  const c = conns.get(id);
  conns.delete(id);
  return c;
}

// The images that the node image brings (flannel, kube-proxy, CoreDNS) are more
// than half of it, and the kubelet starts without them. They are in its last
// layers, as many as this label says (node/Dockerfile). The VM starts once the
// other layers are there, and the agent asks this host for the files of the
// late ones (nodeimages.js).
const LATE_LAYERS = "io.tabernetes.late-layers", NODE_IMAGE = "node-image.tabernetes";
const lateLayers = (config) => Number(config.Labels?.[LATE_LAYERS]) || 0;

// withLate calls use with the promises of the late layers.
async function withLate(m, image, use) {
  try {
    return await use(image.late);
  } catch (e) {
    // The connection broke, for example: the node asks again, so get what is
    // missing then.
    const again = await images.pull(m.containers[0].image, { later: lateLayers }).catch(() => null);
    if (again) image.late = again.late;
    throw e;
  }
}

// lateFile returns a file of the late layers, once its layer is there.
const lateFile = (m, image, path) => withLate(m, image, async (late) => {
  for (const layer of late) {
    const { data } = await images.store.files((await layer).id);
    const file = await layerFile(data.getFile ? await data.getFile() : data, path);
    if (file) return file;
  }
  return null;
});

// nodeNetwork is the network of a node (vmnode.js): the kube-apiserver is
// 100.80.0.1:6443, which the page connects, and the other addresses of
// 100.80.0.0/24 are the nodes in this and other tabs. Their IP packets go from
// worker to worker, as on a switch.
function nodeNetwork(machine, m, image) {
  const net = machine.network;
  const layers = nodeImages({
    images, machine, open: openLayers,
    file: (path) => lateFile(m, image, path),
    late: () => withLate(m, image, async (late) => ({ layers: await Promise.all(late) })),
  });
  // Services are for kube-proxy. A pod may start before its rules are there, and
  // must not take us for the cluster DNS or for the web server that it asks.
  const elsewhere = (o, ip) => {
    if (!ip.startsWith("10.96.")) return false;
    queueMicrotask(() => o.reset(PORT));
    return true;
  };
  setInternet(m.internet, net);
  const toGateway = (ip) => online && ip !== FETCH && ip !== m.gateway;
  net.claimFlow = (flow) => {
    if (elsewhere(flow, flow.ip)) return true;
    if (!toGateway(flow.ip)) return false;
    queueMicrotask(() => internet.forward(flow));
    return true;
  };
  net.claimTCP = (c) => {
    // The Service kubernetes leaves the node only until kube-proxy has its
    // rules. Without an answer flannel, which starts first, ends and waits for
    // its restart.
    const ip = c.ip.join("."), to = `${ip}:${c.port}`;
    if (to !== `${m.gateway}:6443` && to !== "10.96.0.1:443") {
      if (elsewhere(c, ip)) return true;
      if (!toGateway(ip)) return false;
      queueMicrotask(() => internet.connect(c));
      return true;
    }
    const id = --outbound;
    wire(id, c);
    post({ type: "dial", id, ip: m.gateway, port: 6443 });
    return true;
  };
  // The names that net.fetch below knows keep the address of fetch() (undefined), and there is no IPv6.
  net.resolveDNS = (q) => {
    if (!online) return undefined;
    const name = qname(q), type = name === null ? 0 : q[name.length + 15];
    return name === null || name === NODE_IMAGE || Object.hasOwn(m.mirrors, name) || type === AAAA ? undefined : internet.resolve(q);
  };
  // containerd asks the registries that have a mirror without TLS
  // (writeMirrors in node/agent/vm.go), and the request goes to the mirror.
  // So the node sees neither its address nor its login. A mirror allows a
  // page these headers only, and containerd sends more (User-Agent).
  net.fetch = (url, options) => {
    const asked = new URL(url), { host, pathname, search } = asked;
    if (host === NODE_IMAGE) return layers(asked, options);
    if (pathname.startsWith("/v2/") && Object.hasOwn(m.mirrors, host)) {
      const mirror = m.mirrors[host];
      url = new URL(mirror.url.replace(/\/+$/, "") + pathname + search, self.location.href).href;
      const headers = new Headers(mirror.headers);
      for (const h of ["accept", "range"]) if (options.headers.has(h)) headers.set(h, options.headers.get(h));
      options = { ...options, headers };
    }
    return fetch(url, options);
  };
  const nodes = new BroadcastChannel(`tabernetes-nodes-${m.cluster}`);
  const me = ip4u(ip4(m.ip));
  // flannel has no route to the pods of the tabs and of other browsers, which have no
  // flannel. So the node sends what is for them to its default gateway, us. Go decides about
  // each flow (nodenet.go), and the packets go to the worker of that pod.
  router = new Router({
    gateway: m.gateway,
    deliver: (packet, mayDrop) => net.inject(packet, mayDrop),
    claim(flow, proto, from) {
      const id = --outbound;
      conns.set(id, flow);
      void uplink.then((port) => port.postMessage({ id, proto: PROTOCOLS[proto], from, ip: flow.ip.join?.(".") ?? flow.ip, port: flow.port, via: "" }));
    },
  });
  router.defer = (fn) => net.defer(fn);
  net.claimIP = (packet, to) => {
    const u = ip4u(to), net24 = u >>> 8;
    if (net24 === me >>> 8) { // another node
      if (u === me) return false;
      nodes.postMessage({ to: u, packet: packet.slice() });
      return true;
    }
    if (u >>> 16 !== PODS && net24 !== TABS) return false;
    router.receive(packet);
    return true;
  };
  nodes.onmessage = ({ data }) => { if (data.to === me) net.inject(data.packet); };
}

// The networks of the pods and of the nodes that are browsers (k8s/tabernetes/main.go), as
// the start of a number.
const PODS = 10 << 8 | 244, TABS = (100 << 16 | 80 << 8 | 1) >>> 0;
const AAAA = 28; // a type of DNS records
const PROTOCOLS = { [TCP]: "TCP", [UDP]: "UDP", [ICMP]: "ICMP" };

// The way to Go for the flows of a node, a MessagePort with nodePeer (links.js) at its other end.
let setUplink;
const uplink = new Promise((r) => {
  setUplink = (port) => { port.onmessage = ({ data }) => receive(data); r(port); };
});

const ip4u = (a) => ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;

// qname reads the name of the first question of a DNS query, in lower case.
function qname(q) {
  const name = [];
  let i = 12;
  while (i < q.length && q[i]) {
    const n = q[i];
    if (n > 63 || i + 1 + n > q.length) return null;
    name.push(String.fromCharCode(...q.subarray(i + 1, i + 1 + n)));
    i += 1 + n;
  }
  return name.join(".").toLowerCase();
}

// The messages of the direct port, in the order in which they were sent:
// "after" names the message of the tab path (start or warm, with seq) that
// was sent before the ones that follow, and they wait for it.
let seen = 0;
const held = [];
function drain() {
  while (held.length) {
    const d = held[0];
    if (d.after > seen) return;
    held.shift();
    if (d.m) receive(d.m);
  }
}
function fromTab(m) {
  if (m.type === "port") {
    direct = m.port;
    if (m.alone) { // the way to the tab
      alone = true;
      frameKernel = new Promise((r) => (gotKernel = r));
      direct.onmessage = ({ data }) => fromTab(data.m);
    } else {
      direct.onmessage = ({ data }) => {
        if (held.length || data.after) { held.push(data); drain(); } else receive(data.m);
      };
    }
    return;
  }
  if (m.seq) seen = m.seq;
  receive(m);
  drain();
}
self.onmessage = ({ data: m }) => (m.type === "kernel" ? gotKernel(m) : fromTab(m));

function receive(m) {
  switch (m.type) {
    case "warm": warmUp(m); break;
    case "layers": m.port.onmessage = ({ data }) => unpackLayerFor(m.port, data, storage); break;
    case "compile": compileFor(m.port); break;
    case "cpu": m.port.onmessage = ({ data }) => runCPU(data, (answer) => m.port.postMessage(answer)).catch((e) => m.port.postMessage({ error: String(e?.stack || e) })); break;
    case "helperFailed": helperFailed(m.id); break;
    case "start": start(m).catch((e) => post({ type: "error", message: String(e?.message || e) })); break;
    case "config": gotConfig(m.config); break;
    case "command": void command(m.line); break;
    case "memory": void setMemory(m.bytes); break;
    case "cpu time": post({ type: "cpu time", seconds: vm?.stats().cpu ?? 0 }); break;
    // a ConfigMap changed (k8s/tabernetes/volumes.go)
    case "update": started.then(() => vm.updateVolume(m.name, atomicFiles(m.volume))); break;
    case "add": add(m.container).catch((e) => post({ type: "error", i: m.container.index, message: String(e?.message || e) })); break;
    case "connect": connect(m.id, m.port, m.flow, m.to); break;
    // the answers to dial (clusterNetwork)
    case "accept": { const r = readers.get(m.id); if (r) r.flow = !!m.flow; conns.get(m.id)?.accept(); break; }
    case "answer": answered(m.id)?.accept(); break;
    case "refuse": answered(m.id)?.reset(m.noHost ? HOST : PORT); break;
    case "drop": answered(m.id)?.drop(); break;
    case "forward": answered(m.id)?.forward(m.ip, m.port, links.sender(m.link)); break;
    case "outside": outside(m.id); break;
    case "link": links.add(m.link, m.port); break;
    case "unlink": links.remove(m.link); break;
    // a node that is a gateway came, or the last one left; and the answer to nodeChannel
    case "internet": online = told = m.available; break;
    case "gateway": channelWaits.shift()?.(m.port); break;
    case "uplink": setUplink(m.port); break;
    // the endpoints of a Service with UDP changed
    case "recheck": vm?.network.flows.recheck(); break;
    // the pod stops: the persistent volumes go back first
    case "flush": void flush(); break;
    case "egress": setEgress(m.allowed); break;
    case "serviceIPs": serviceIPs = new Set(m.ips); break;
    case "write": conns.get(m.id)?.write(m.data); break;
    case "read": took(m.id, m.n); break;
    // a FIN to the pod; it may still send
    case "end": conns.get(m.id)?.close(); break;
    // nobody reads what the pod still sends
    case "close": conns.get(m.id)?.end(); unwire(m.id); break;
    case "dns": { const r = dnsWaits.get(m.id); if (r) { dnsWaits.delete(m.id); r(m.answer ? new Uint8Array(m.answer) : null); } break; }
  }
}
