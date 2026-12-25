// The worker of a pod on a tab node that runs a container image (vm.js,
// k8s/tabernetes/vm.go). It pulls the linux/arm64 variant of the image from
// the registry mirror, unpacks the layers into the image store of the
// browser (layers.js) and boots the kernel of the pod (podvm.js) with the
// merged layers as its root file system. The files stay outside the memory
// of the VM.
//
// The VM boots while the image is pulled (~30 ms). init waits in an
// initramfs for the pod (wasmkernel/init/init.c).
//
// Docker Hub sends no CORS headers, so the page cannot pull from it. The
// mirror is a pull-through cache of Docker Hub that does. The unpacked
// layers stay in the browser: a second pull finds the image "already present
// on machine", in every tab and after a reload.
import { PodVM } from "./podvm.js";
import { openStore, imageFSCapacity } from "./layers.js";
import { SHA256 } from "./sha256.js";
import { openVolume, saveVolume } from "./volumes.js";
import { filesIndex, modes } from "../../wasmkernel/host/tabfs.mjs";
import { HOST, PORT, UDP } from "../../wasmkernel/host/flows.mjs";

const post = (m, transfer) => self.postMessage(m, transfer || []);
const CACHE = "tabernetes-images-arm64"; // the configs of the images, small JSON blobs
// The images of older versions: linux/386, for an x86 emulator.
for (const name of ["tabernetes-images", "tabernetes-configs"]) caches.delete(name).catch(() => {});
const PLATFORM = { os: "linux", architecture: "arm64" };
const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
// Layers that download at once, the default of containerd.
const PULL_PARALLEL = 3;
// A layer up to this size (compressed) is kept in memory while it streams
// in and hashed by crypto.subtle at the end, which is native and runs off
// the thread of the worker. Larger layers are hashed as they stream by, in
// JavaScript (sha256.js). The JavaScript hash took ~400 ms of the ~1.3 s
// pull of nginx (64 MB in 7 layers) on the only thread that also unpacks.
const SUBTLE_HASH_MAX = 64 * 2 ** 20;

// MiB, of the VM of a pod: its memory limit, or 256 MiB without one. The
// files of the image are not in it, only what the container runs and writes
// to tmpfs, plus the page cache. Every pod has a worker and a wasm memory of
// its own, which the browser backs with RAM only where the pod wrote.
const MIN_MEMORY = 128, DEFAULT_MEMORY = 256, MAX_MEMORY = 2048;

class PullError extends Error {}
// The image is not there and the pull policy is Never.
class NeverPullError extends PullError {}

// parseRef normalizes an image reference as Docker does: nginx is
// docker.io/library/nginx:latest.
export function parseRef(image) {
  let rest = image, domain = "docker.io";
  const slash = rest.indexOf("/");
  if (slash > 0) {
    const first = rest.slice(0, slash);
    if (first.includes(".") || first.includes(":") || first === "localhost") {
      domain = first;
      rest = rest.slice(slash + 1);
    }
  }
  let digest = "";
  const at = rest.indexOf("@");
  if (at >= 0) { digest = rest.slice(at + 1); rest = rest.slice(0, at); }
  let tag = "";
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  if (domain === "docker.io" && !rest.includes("/")) rest = "library/" + rest;
  if (domain === "index.docker.io" || domain === "registry-1.docker.io") domain = "docker.io";
  if (!tag && !digest) tag = "latest";
  const name = `${domain}/${rest}` + (tag ? `:${tag}` : "") + (digest ? `@${digest}` : "");
  return { domain, repo: rest, reference: digest || tag, name };
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(bytes) {
  return "sha256:" + hex(await crypto.subtle.digest("SHA-256", bytes));
}

// Pull fetches manifests and blobs, the config through the Cache Storage.
class Pull {
  constructor(registry, ref) {
    this.registry = registry;
    // no mirror (the option registry of the npm package): only images that
    // are present start
    this.base = registry ? registry.replace(/\/+$/, "") + "/v2/" + ref.repo : "";
    this.ref = ref;
    this.fetched = 0; // bytes that came over the network
    this.cache = caches.open(CACHE).catch(() => null);
  }

  async manifest(reference, types) {
    const r = await fetch(`${this.base}/manifests/${reference}`, { headers: { Accept: types.join(",") } }).catch((e) => {
      throw new PullError(`failed to resolve reference "${this.ref.name}": ${e.message} (registry mirror unreachable)`);
    });
    if (r.status === 404) throw new PullError(`failed to resolve reference "${this.ref.name}": ${this.ref.name}: not found`);
    if (!r.ok) throw new PullError(`failed to resolve reference "${this.ref.name}": unexpected status from GET request to ${r.url}: ${r.status} ${r.statusText}`);
    const body = await r.arrayBuffer();
    return { digest: r.headers.get("Docker-Content-Digest") || (await sha256(body)), json: JSON.parse(new TextDecoder().decode(body)) };
  }

  // cached tells whether the blob is in the Cache Storage.
  async cached(digest) {
    const c = await this.cache;
    return !!(c && (await c.match(this.blobURL(digest))));
  }

  // resolved returns what the last pull of this reference resolved it to:
  // the image ID and the manifest of the linux/arm64 variant, or null.
  async resolved() {
    const c = await this.cache;
    const hit = c && (await c.match(this.refURL()).catch(() => null));
    return hit ? hit.json().catch(() => null) : null;
  }

  async remember(imageID, manifest) {
    const c = await this.cache;
    if (c) await c.put(this.refURL(), new Response(JSON.stringify({ imageID, manifest }))).catch(() => {});
  }

  refURL() {
    return new URL(`/tabernetes-refs/${encodeURIComponent(this.ref.name)}`, self.location.href).href;
  }

  blobURL(digest) {
    // registry-independent, so that a new mirror finds the old blobs
    return new URL(`/tabernetes-blobs/${digest}`, self.location.href).href;
  }

  // layer streams the blob of a layer and hashes it on the way. verify()
  // throws once the stream ended when the digest is wrong. size is the one
  // of the descriptor in the manifest.
  layer(digest, size) {
    // in memory and crypto.subtle, or streamed through sha256.js
    let buf = crypto.subtle && size > 0 && size <= SUBTLE_HASH_MAX ? new Uint8Array(size) : null;
    let hash = buf ? null : new SHA256();
    let at = 0;
    let got = "";
    const fetchLayer = async () => {
      const r = await fetch(`${this.base}/blobs/${digest}`).catch((e) => {
        throw new PullError(`failed to copy: httpReadSeeker: failed open: ${e.message} (registry mirror unreachable)`);
      });
      if (!r.ok) throw new PullError(`failed to copy: httpReadSeeker: failed open: unexpected status code ${r.url}: ${r.status} ${r.statusText}`);
      // A broken connection fails the stream with a PullError, so that the
      // pull does not report it as an unpack error.
      const body = r.body.getReader();
      return new ReadableStream({
        pull: async (c) => {
          let chunk;
          try {
            chunk = await body.read();
          } catch (e) {
            throw new PullError(`failed to copy: read ${digest}: ${e.message}`);
          }
          if (chunk.done) {
            got = "sha256:" + (buf ? hex(await crypto.subtle.digest("SHA-256", buf.subarray(0, at))) : hash.hex());
            buf = null;
            c.close();
            return;
          }
          if (buf && at + chunk.value.length > buf.length) {
            // more than the descriptor says: the digest cannot match, but
            // the error should be the one of a wrong digest
            hash = new SHA256().update(buf.subarray(0, at));
            buf = null;
          }
          if (buf) buf.set(chunk.value, at);
          else hash.update(chunk.value);
          at += chunk.value.length;
          this.fetched += chunk.value.length;
          c.enqueue(chunk.value);
        },
        cancel: (why) => body.cancel(why),
      });
    };
    const verify = () => {
      if (got !== digest) throw new PullError(`failed commit on ref "layer-${digest}": unexpected commit digest ${got}, expected ${digest}`);
    };
    return { fetch: fetchLayer, verify };
  }

  // blob fetches a small blob (the config) through the Cache Storage.
  async blob(digest) {
    const c = await this.cache;
    const hit = c && (await c.match(this.blobURL(digest)));
    if (hit) return new Uint8Array(await hit.arrayBuffer());
    const r = await fetch(`${this.base}/blobs/${digest}`);
    if (!r.ok) throw new PullError(`failed to copy: httpReadSeeker: failed open: unexpected status code ${r.url}: ${r.status} ${r.statusText}`);
    const body = new Uint8Array(await r.arrayBuffer());
    this.fetched += body.length;
    if ((await sha256(body)) !== digest) throw new PullError(`failed commit on ref "layer-${digest}": unexpected commit digest, expected ${digest}`);
    if (c) await c.put(this.blobURL(digest), new Response(body)).catch(() => {});
    return body;
  }
}

let store; // the image store (layers.js), once per worker
// pullImage pulls an image, or finds it present. policy is the
// imagePullPolicy of the container: with IfNotPresent and Never, an image
// that a pull of the same reference left complete is used without asking
// the registry, as the kubelet does.
// fetching() is called when something of the image is missing.
async function pullImage(registry, image, policy, fetching) {
  const ref = parseRef(image);
  if (ref.domain !== "docker.io") {
    throw new PullError(`failed to resolve reference "${ref.name}": the tab node pulls from Docker Hub only (through the registry mirror of this page)`);
  }
  const p = new Pull(registry, ref);
  // the image store and the last resolution of the reference, at once
  const resolved = policy !== "Always" ? p.resolved() : null;
  store ??= await openStore();
  if (policy !== "Always") {
    const hit = await resolved;
    const img = hit?.manifest?.layers && (await presentImage(p, ref, hit.imageID, hit.manifest));
    if (img) return img;
    if (policy === "Never") throw new NeverPullError(`Container image "${image}" is not present with pull policy of Never`);
  }
  if (!registry) {
    throw new PullError(`failed to resolve reference "${ref.name}": no registry mirror: the page sets none for the tab nodes (Docker Hub sends no CORS headers)`);
  }
  return pullFromRegistry(p, ref, fetching);
}

// pullFromRegistry resolves the reference at the registry and pulls what is
// missing of the image.
async function pullFromRegistry(p, ref, fetching) {
  let { digest, json: m } = await p.manifest(ref.reference, [...INDEX_TYPES, ...MANIFEST_TYPES]);
  const imageID = `${ref.domain}/${ref.repo}@${digest}`;
  let matched = false; // the manifest of linux/arm64 in an index
  if (m.manifests) {
    const d = m.manifests.find((x) => x.platform?.os === PLATFORM.os && x.platform?.architecture === PLATFORM.architecture);
    if (!d) throw new PullError(`failed to pull and unpack image "${ref.name}": no match for platform in manifest: not found (the tab node runs ${PLATFORM.os}/${PLATFORM.architecture} images, ${ref.name} has ${[...new Set(m.manifests.map((x) => x.platform && `${x.platform.os}/${x.platform.architecture}`).filter((x) => x && !x.startsWith("unknown")))].join(", ")})`);
    m = (await p.manifest(d.digest, MANIFEST_TYPES)).json;
    matched = true;
  } else if (m.config) {
    // a single-platform image: it must be linux/arm64 itself
  } else {
    throw new PullError(`failed to pull and unpack image "${ref.name}": unsupported manifest`);
  }
  const img = await unpackImage(p, ref, imageID, m, { fetching, matched });
  await p.remember(imageID, m);
  return img;
}

// presentImage returns the image if all of it is in the browser, else null.
const presentImage = (p, ref, imageID, m) => unpackImage(p, ref, imageID, m);

// unpackImage fetches and unpacks what is missing of the image with the
// manifest m. Without fetching, it returns null if something is missing.
// matched tells that an index chose m for linux/arm64.
async function unpackImage(p, ref, imageID, m, { fetching, matched = false } = {}) {
  const size = m.layers.reduce((n, l) => n + (l.size || 0), 0) + (m.config.size || 0);
  await Promise.all(m.layers.map((l) => store.use(l.digest)));
  const indexes = await Promise.all(m.layers.map((l) => store.index(l.digest)));
  const present = (await p.cached(m.config.digest)) && indexes.every(Boolean);
  // The layer workers start while the config comes (~50 ms each). Not
  // for an image that is present: kubectl run of a :latest image asks the
  // registry on every start, and the workers would only cost CPU.
  let pool = null;
  if (!present) {
    if (!fetching) return null;
    fetching();
    pool = Array.from({ length: Math.min(PULL_PARALLEL, indexes.filter((x) => !x).length) }, layerWorker);
  }
  const config = p.blob(m.config.digest).then((b) => {
    const c = JSON.parse(new TextDecoder().decode(b));
    if (c.architecture && c.architecture !== PLATFORM.architecture) {
      throw new PullError(`failed to pull and unpack image "${ref.name}": no match for platform in manifest: not found (the tab node runs ${PLATFORM.os}/${PLATFORM.architecture} images, this one is ${c.os}/${c.architecture})`);
    }
    return c;
  });
  config.catch(() => {});
  // A manifest that an index chose for linux/arm64 has its layers for it:
  // they download while the config comes, a round trip to the mirror less.
  // Else the config must tell first.
  if (!matched) await config;
  const missing = m.layers.map((l, i) => i).filter((i) => !indexes[i]);
  const n = Math.min(PULL_PARALLEL, missing.length);
  const workers = pool ? pool.slice(0, n) : [];
  for (const w of pool?.slice(n) ?? []) w?.terminate();
  // Up to PULL_PARALLEL layers download and unpack at once, as containerd
  // does (max_concurrent_downloads = 3). It saves the round trips and the
  // time the mirror needs to fetch a blob from Docker Hub. The order of the
  // layers matters only for the root file system, not for the download.
  // Each of them unpacks in a layer worker of its own (see layerWorker).
  let next = 0, failed = false;
  try {
    await Promise.all([config.catch((e) => { failed = true; throw e; }), ...workers.map(async (w) => {
      while (!failed && next < missing.length) {
        const i = missing[next++];
        try {
          await (w && !w.broken ? inWorker(w, p, m.layers[i]) : unpackLayer(p, m.layers[i]));
          indexes[i] = await store.index(m.layers[i].digest);
          if (!indexes[i]) throw new Error(`layer ${m.layers[i].digest} is gone`);
        } catch (e) {
          failed = true; // start no more layers, the pull fails anyway
          throw e;
        }
      }
    })]);
  } finally {
    for (const w of workers) w?.terminate();
  }
  const layers = m.layers.map((l, i) => ({ id: l.digest, index: indexes[i] }));
  return { present, size, imageID, config: (await config).config || {}, layers };
}

// unpackLayer fetches a layer, checks its digest and unpacks it into the
// image store.
async function unpackLayer(p, l) {
  const { fetch, verify } = p.layer(l.digest, l.size);
  try {
    await store.add(l.digest, fetch, verify, l.mediaType);
  } catch (e) {
    if (e instanceof PullError) throw e;
    const why = e?.name === "QuotaExceededError" ? "no space left on device" : e?.message || String(e);
    throw new PullError(`failed to extract layer ${l.digest}: write /var/lib/containerd/io.containerd.snapshotter.v1.overlayfs: ${why}`);
  }
}

// A layer worker is a worker of its own (this script again) that unpacks
// layers into the image store. The browser unpacks gzip on the
// thread that reads the stream, and hashing (crypto.subtle), writing to OPFS
// and the tar index run there too: with all layers in the worker of the pod,
// the two large layers of nginx shared one thread, and the VM of the pod
// waited for it. A pull of nginx from a local mirror took ~1.1 s of that
// thread. Without OPFS (the layers must stay in the memory of this worker),
// or when a layer worker fails, the layers unpack here as before.
//
// The tab makes them (podWorker in vm.js) and gives them the other end of a
// MessageChannel. This worker could make them itself, but in Firefox (seen in
// 162) that froze it for good in some first pods: new Worker() in a worker
// waits until the main thread has registered the debugger of the
// new worker, on the condition variable on which the new worker waits for
// its events, and the wake-up can go to the wrong one.
const layerWorkers = new Map(); // id -> what layerWorker returned
let layerSeq = 0;
function layerWorker() {
  if (!store.persistent) return null;
  const { port1, port2 } = new MessageChannel();
  const id = ++layerSeq;
  const w = {
    onmessage: null,
    onerror: null,
    broken: false,
    postMessage: (m) => port1.postMessage(m),
    terminate() {
      layerWorkers.delete(id);
      port1.close();
      post({ type: "layerEnd", id });
    },
  };
  port1.onmessage = (e) => w.onmessage?.(e);
  layerWorkers.set(id, w);
  post({ type: "layerWorker", id, port: port2 }, [port2]);
  return w;
}

// layerFailed: the tab could not start the layer worker id, or it crashed.
function layerFailed(id) {
  const w = layerWorkers.get(id);
  if (!w) return;
  w.broken = true;
  w.onerror?.();
}

// inWorker unpacks the layer l in the layer worker w, or here if w fails
// (a browser that does not start it, for example).
function inWorker(w, p, l) {
  return new Promise((resolve, reject) => {
    w.onmessage = ({ data }) => (data.error != null ? reject(new PullError(data.error)) : resolve());
    w.onerror = () => {
      w.onerror = w.onmessage = null;
      unpackLayer(p, l).then(resolve, reject);
    };
    w.postMessage({ registry: p.registry, image: p.ref.name, layer: { digest: l.digest, size: l.size, mediaType: l.mediaType } });
  });
}

// layerJob is the side of the layer worker.
async function layerJob(port, m) {
  try {
    store ??= await openStore();
    await unpackLayer(new Pull(m.registry, parseRef(m.image)), m.layer);
    port.postMessage({});
  } catch (e) {
    port.postMessage({ error: e instanceof PullError ? e.message : `failed to pull and unpack image "${m.image}": ${e?.message || e}` });
  }
}

// containerSpec merges the image config with the container of the pod, as
// the kubelet does: command replaces the entrypoint, args the cmd.
function containerSpec(img, c) {
  const entrypoint = c.command?.length ? c.command : img.Entrypoint || [];
  const cmd = c.command?.length ? c.args || [] : c.args?.length ? c.args : img.Cmd || [];
  const env = [...(img.Env || [])];
  for (const e of c.env || []) {
    const i = env.findIndex((x) => x.startsWith(e.split("=")[0] + "="));
    if (i >= 0) env[i] = e;
    else env.push(e);
  }
  return { args: [...entrypoint, ...cmd], env, cwd: c.workingDir || img.WorkingDir || "/", user: img.User || "" };
}

let vm = null; // the VM of the pod that runs
const conns = new Map();

const enc = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);
const fetchBytes = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const memoryOf = (m) => Math.min(MAX_MEMORY, Math.max(MIN_MEMORY, m.memory ? Math.ceil(m.memory / 2 ** 20) : DEFAULT_MEMORY)) * 2 ** 20;

let initFile = null; // the program, fetched once per worker

// newVM makes the VM. The tab compiled the kernel and the CPU (postStart in
// vm.js); without its Modules the worker loads the files.
async function newVM(m, memory, jitThreshold = 0) {
  initFile ??= fetchBytes(m.initURL);
  const [init, kernel, cpu] = await Promise.all([initFile, m.kernelModule || fetchBytes(m.kernelURL), m.cpuModule || fetchBytes(m.cpuURL)]);
  return new PodVM({ kernel, cpu, init, memory, jitThreshold, ip: m.ip, gateway: m.gateway });
}

// bootVM boots the kernel of the pod (~30 ms), without the files of the pod.
// It resolves once init waits for them.
async function bootVM(m, memory) {
  const v = await newVM(m, memory);
  const ready = new Promise((resolve, reject) => {
    v.onLine = (l) => {
      if (l === "ready") resolve();
      else if (l.startsWith("fail ")) reject(new Error(`the VM did not boot: ${l.slice(5)}`));
    };
    v.done.then((how) => reject(new Error(`the kernel stopped: ${how}`)), reject);
  });
  await v.boot();
  await ready;
  // the kernel stops only when it fails: init never ends
  v.done.then((how) => `the kernel stopped: ${how}`, (err) => `the kernel failed: ${err?.message || err}`)
    .then((message) => { if (v.running) post({ type: "error", message }); });
  return v;
}

// exercise boots a second VM, which runs the "warm" command of init
// (wasmkernel/init/init.c) and is thrown away. V8 optimises the hot
// functions of the kernel and the CPU only after they ran for a while. Their
// code is shared by all workers of the tab (vm.js), so the first pod of a
// tab ran on baseline code. The CPU of this VM compiles a page after 300
// jumps into it instead of 30000, so the compiler of the CPU and the code
// that it calls get warm too. A pod that comes meanwhile ends the exercise.
const WARM_JIT_THRESHOLD = 300;
let exercising = null;
let podCame = false; // no exercise starts anymore
async function exercise(m, memory) {
  let v, timer;
  try {
    v = await newVM(m, memory, WARM_JIT_THRESHOLD);
    if (podCame) return;
    exercising = v;
    const warmed = new Promise((resolve) => {
      v.onLine = (l) => {
        if (l === "ready") v.send("warm");
        else if (l === "warmed" || l.startsWith("fail ")) resolve();
      };
      v.done.then(resolve, resolve);
      timer = setTimeout(resolve, 10000);
    });
    await v.boot();
    if (exercising === v) await warmed;
  } catch (err) {
    console.warn("tabernetes: warm:", err);
  } finally {
    clearTimeout(timer);
    if (exercising === v) exercising = null;
    v?.destroy();
  }
}
function stopExercise() {
  podCame = true;
  const v = exercising;
  exercising = null;
  try { v?.destroy(); } catch {}
}

// A spare worker (vm.js) gets "warm" before there is a pod for it: it boots
// a VM with the default memory, which then waits for the address and the
// root file system of the next pod, and opens the image store.
let warm = null; // {memory, vm}
function warmUp(m) {
  const memory = memoryOf(m);
  warm = { memory, vm: bootVM(m, memory) };
  warm.vm.then(() => { if (m.exercise && warm) exercise(m, memory); }, () => {});
  openStore().then((s) => { store ??= s; }, () => {});
}

// The root file systems of the containers of a pod. A pod with one
// container has its image as the root of the VM (the start of most pods
// does not change); with more, each container has its image in
// .tabernetes/c/<n>, and init runs it there.
const CTR_DIR = ".tabernetes/c";
const VOL_DIR = ".tabernetes/v";

// The state of the pod in this worker, for a container that comes later
// (kubectl debug) and for the persistent volumes.
let pod = null; // {m, layers, pvs, pvMounts, size}
let running = false; // init got "go": commands go to it
const queued = []; // commands before that

function command(line) {
  if (running) vm.send(line);
  else queued.push(line);
}

const hostsFile = (m) => m.hosts || `# Kubernetes-managed hosts file.\n127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n${m.ip ? `${m.ip}\t${m.hostname || ""}\n` : ""}`;
const resolvFile = (m) => m.resolvConf || (m.gateway ? `nameserver ${m.gateway}\n` : "");

// The file systems of a pod are tabfs, the file system of our kernel for
// this. A mount is a list of layers, the top one first (`mounts` of
// wasmkernel/host/tabfs.mjs; init mounts them by number). The root of the
// pod is mount 0: the files of the pod (its JSON for init, the volumes) and,
// in a pod with one container, the layers of its image below. With more
// containers each has a mount of its own in .tabernetes/c/<n>: what the
// kubelet puts into every container over the layers of its image. A
// persistent volume is a mount too, with the option export: the kernel hands
// its tree to this worker at every sync.

const tfile = (data, mode = 0o644, uid = 0, gid = 0, mtime = now()) => ({ mode: modes.S_IFREG | mode, uid, gid, mtime, data });
const tdir = (mode, extra) => ({ mode: modes.S_IFDIR | mode, mtime: now(), ...extra });

// containerLayers is the mount of the root of one container.
function containerLayers(m, img, size, files = new Map()) {
  files.set("etc/hosts", tfile(enc.encode(hostsFile(m))));
  const resolv = resolvFile(m);
  if (resolv) files.set("etc/resolv.conf", tfile(enc.encode(resolv)));
  // made when the image has none; else the image says what they are
  for (const d of ["dev", "proc", "sys", "tmp"]) if (!files.has(d)) files.set(d, tdir(d === "tmp" ? 0o1777 : 0o755, { implicit: true }));
  const layers = img.layers.map((l) => ({ size: l.index.size, into: l.index.into, blob: pod.layers.get(l.id) }));
  return [filesIndex(files, size), ...layers.reverse()];
}

// volumeFiles puts the volumes of the pod into .tabernetes/v/<name>. Files
// of a ConfigMap, Secret, downward API or projected volume are laid out
// like the atomic writer of the kubelet does: the data in a directory with
// a time stamp, ..data links to it, and each entry is a link through
// ..data. An emptyDir is an empty directory, or a tmpfs (medium Memory). A
// persistent volume is a mount with the files of its last run (volumes.js).
function volumeFiles(files, volumes, conf, pvs, mounts, size) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "_").replace("T", "_").replace("Z", "");
  for (const [name, v] of Object.entries(volumes || {})) {
    const dir = `${VOL_DIR}/${name}`;
    const pv = pvs.get(name);
    if (pv) {
      const vol = new Map();
      for (const [path, f] of pv.files) {
        const e = { uid: f.uid, gid: f.gid, mtime: f.mtime };
        if (f.type === "dir" || !path) vol.set(path, { ...e, mode: modes.S_IFDIR | (f.mode & 0o7777) });
        else if (f.type === "link") vol.set(path, { ...e, mode: modes.S_IFLNK | 0o777, target: f.target });
        else if (f.type === "file") vol.set(path, { ...e, mode: modes.S_IFREG | (f.mode & 0o7777), data: f.data });
      }
      if (!vol.has("")) vol.set("", tdir(0o777));
      // the kernel has the files now (the blob of the index), not this map
      pv.files = null;
      pod.pvMounts.set(mounts.length, pv);
      conf.fs.push({ path: "/" + dir, options: `index=${mounts.length},export` });
      mounts.push([filesIndex(vol, size)]);
      files.set(dir, tdir(0o755));
      continue;
    }
    files.set(dir, tdir(v.files ? 0o1777 : 0o777));
    if (v.medium === "Memory") conf.tmpfs.push({ path: "/" + dir, options: v.sizeLimit ? `size=${v.sizeLimit}` : "" });
    if (!v.files) continue;
    const data = `..${stamp}`;
    files.set(`${dir}/${data}`, tdir(0o755));
    files.set(`${dir}/..data`, { mode: modes.S_IFLNK | 0o777, mtime: now(), target: data });
    const top = new Set();
    for (const f of v.files) {
      files.set(`${dir}/${data}/${f.path}`, tfile(f.data instanceof Uint8Array ? f.data : enc.encode(f.data ?? ""), f.mode ?? 0o644, 0, v.fsGroup ?? 0));
      top.add(f.path.split("/")[0]);
    }
    for (const t of top) files.set(`${dir}/${t}`, { mode: modes.S_IFLNK | 0o777, mtime: now(), target: `..data/${t}` });
  }
}

// podMounts fills the mounts of the VM for the pod and conf for init.
function podMounts(m, imgs, containers, cfg, conf, pvs, mounts, size) {
  const files = new Map();
  conf.fs = [];
  mounts.length = 1;
  if (containers.length === 1) {
    conf.containers.push(ctrConfig(imgs[0], containers[0], "/"));
  } else {
    imgs.forEach((img, i) => {
      const root = `${CTR_DIR}/${i}`;
      files.set(root, tdir(0o755));
      conf.fs.push({ path: "/" + root, options: `index=${mounts.length}` });
      mounts.push(containerLayers(m, img, size));
      conf.containers.push(ctrConfig(img, containers[i], "/" + root));
    });
    for (const d of ["dev", "proc", "sys", "tmp"]) files.set(d, tdir(d === "tmp" ? 0o1777 : 0o755));
  }
  volumeFiles(files, cfg.volumes, conf, pvs, mounts, size);
  files.set(".tabernetes/config.json", tfile(enc.encode(JSON.stringify(conf))));
  mounts[0] = containers.length === 1 ? containerLayers(m, imgs[0], size, files) : [filesIndex(files, size)];
}

// ctrConfig is a container for init: its command after the image config,
// its root and its mounts.
function ctrConfig(img, c, root) {
  const spec = containerSpec(img.config, c);
  if (c.user) spec.user = c.user;
  return {
    name: c.name, root, ...spec, console: !!c.console,
    stdin: !!c.stdin, stdinOnce: !!c.stdinOnce, tty: !!c.tty, mounts: c.mounts || [], target: c.target,
  };
}

// pullAll pulls the images of the containers, all at once.
async function pullAll(m, containers) {
  return Promise.all(containers.map(async (c, i) => {
    const t0 = Date.now();
    try {
      const img = await pullImage(m.registry, c.image, c.pullPolicy, () => post({ type: "pulling", i: c.index ?? i }));
      post({ type: "pulled", i: c.index ?? i, present: img.present, size: img.size, imageID: img.imageID, ms: Date.now() - t0 });
      return img;
    } catch (e) {
      e.container = c.index ?? i;
      throw e;
    }
  }));
}

const pullError = (e, image) => ({
  type: "error", pull: true, i: e.container, never: e instanceof NeverPullError,
  message: e instanceof PullError ? e.message : `failed to pull and unpack image "${image}": ${e.message}`,
});

// The config of the pod (env, command and args of each container, the files
// of the volumes) comes with the start message, or a moment later: the
// kubelet side reads ConfigMaps and Secrets and asks for a token while the
// images come.
let configReady = null;
let gotConfig = () => {};

async function start(m) {
  const t0 = Date.now();
  stopExercise();
  const memory = memoryOf(m);
  configReady = m.config !== undefined ? Promise.resolve(m.config) : new Promise((r) => (gotConfig = r));
  // The VM of a spare worker, or one that boots while the image is pulled.
  let booted;
  if (warm?.memory === memory) {
    booted = warm.vm.catch(() => bootVM(m, memory));
  } else {
    warm?.vm.then((v) => v.destroy(), () => {});
    booted = bootVM(m, memory);
  }
  warm = null;
  const drop = () => booted.then((v) => v.destroy(), () => {});
  booted.catch(() => {});
  const containers = m.containers;
  let imgs;
  try {
    imgs = await pullAll(m, containers);
  } catch (e) {
    drop();
    post(pullError(e, containers[e.container]?.image));
    return;
  }
  // The layers of this pod are in use now; a new image may need room.
  if (imgs.some((i) => !i.present)) store.gc().catch((e) => console.warn("tabernetes: image garbage collection:", e));

  // The readers of the layers open while the config comes: each takes
  // a few file system calls (OPFS).
  const ids = new Set(imgs.flatMap((img) => img.layers.map((l) => l.id)));
  const opened = Promise.all([...ids].map(async (id) => [id, await store.layer(id)]));

  const nested = containers.length > 1;
  const cfg = await configReady;
  for (const c of containers) Object.assign(c, cfg.containers?.[c.name]);
  const conf = { hostname: m.hostname, ip: m.ip, gateway: m.gateway, sharePID: !!m.sharePID, start: (m.start || []).map(String), tmpfs: [], containers: [] };
  // the persistent volumes, from the storage of the browser
  const pvs = new Map();
  try {
    for (const [name, v] of Object.entries(cfg.volumes || {})) if (v.pv) pvs.set(name, await openVolume(v.pv));
  } catch (e) {
    drop();
    post({ type: "error", message: `MountVolume.SetUp failed: the storage of the browser: ${e?.message || e}` });
    return;
  }
  const layers = new Map(await opened);

  vm = await booted;
  // the VM of a spare worker booted without a pod
  if (m.ip && m.gateway) vm.network.setAddress(m.ip, m.gateway);
  clusterNetwork(vm.network, m);
  pod = { m, layers, pvs, pvMounts: new Map(), size: m.ephemeralStorage || (await imageFSCapacity()) };
  podMounts(m, imgs, containers, cfg, conf, pvs, vm.tabfs.mounts, pod.size);

  // The console is stdout and stderr of the container. Batch the bytes.
  // A character of several bytes may be split between two batches.
  const utf8 = new TextDecoder();
  let out = "", timer = 0;
  const flush = () => {
    clearTimeout(timer);
    timer = 0;
    if (out) post({ type: "console", data: out });
    out = "";
  };
  vm.onConsole = (bytes) => {
    out += utf8.decode(bytes, { stream: true });
    if (out.length >= 4096) flush();
    else if (!timer) timer = setTimeout(flush, 20);
  };

  // init reports what happens to the containers.
  const errors = new Map();
  const logs = new Map(); // container -> TextDecoder of its "log" lines
  vm.onLine = (l) => {
    const sp = l.indexOf(" "), word = sp < 0 ? l : l.slice(0, sp), rest = sp < 0 ? "" : l.slice(sp + 1);
    const sp2 = rest.indexOf(" "), i = Number(sp2 < 0 ? rest : rest.slice(0, sp2)), arg = sp2 < 0 ? "" : rest.slice(sp2 + 1);
    switch (word) {
      case "started": post({ type: "started", i, memory }); writeBackSoon(); break;
      case "synced": for (const r of syncWaits.splice(0)) r(); break;
      case "error": errors.set(i, arg); break;
      case "exit":
        if (containers[i]?.console || !nested) flush();
        post({ type: "exit", i, code: Number(arg), message: errors.get(i) || "" });
        errors.delete(i);
        break;
      case "log": {
        if (!logs.has(i)) logs.set(i, new TextDecoder());
        const data = logs.get(i).decode(Uint8Array.from(atob(arg), (c) => c.charCodeAt(0)), { stream: true });
        if (data) post({ type: "log", i, data });
        break;
      }
      case "fail": flush(); post({ type: "error", message: rest }); break;
    }
  };
  // the clock and random numbers for the pool of the kernel
  const seed = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  vm.send(`go ${Date.now()} ${seed}`);
  running = true;
  for (const l of queued.splice(0)) command(l);
  post({ type: "booted", ms: Date.now() - t0 });
}

// The persistent volumes go back to the storage of the browser every few
// seconds while the pod runs, and when it stops (flush). init first writes
// the page cache of the pod back (sync), else the newest data would still
// be in the VM.
const WRITE_BACK_MS = 3000;
const SYNC_WAIT_MS = 3000; // vm.js waits longer for the flush
const syncWaits = [];
let writeBackTimer = 0, writing = null, again = null;

function writeBackSoon() {
  if (!pod?.pvs.size || writeBackTimer) return;
  writeBackTimer = setTimeout(async () => {
    await writeBack().catch((e) => console.warn("tabernetes: writing back the volumes:", e));
    writeBackTimer = 0;
    writeBackSoon();
  }, WRITE_BACK_MS);
}

// writeBack writes the volumes back. fresh: the pod may have written
// after the write-back that runs now began, so one more follows it (the
// stop of the pod).
function writeBack(fresh) {
  if (writing && fresh) {
    again ||= writing.catch(() => {}).then(() => { again = null; return writeBack(); });
    return again;
  }
  if (!writing) writing = writeBackNow().finally(() => (writing = null));
  return writing;
}

// writeBackNow writes the volumes back from what the kernel hands over at
// the sync (tabfs with the option export): the tree of each volume, and
// the data of a file from the layer it came with and the pages that the
// kernel wrote back since. A kernel that does not answer (it died, or the
// pod is too busy) hands over nothing: what the last write-back kept
// stays, at most a few seconds old.
async function writeBackNow() {
  if (!pod?.pvs.size || !vm) return;
  const t = vm.tabfs, before = t.exports;
  const synced = new Promise((r) => syncWaits.push(r));
  command("sync");
  await Promise.race([synced, new Promise((r) => setTimeout(r, SYNC_WAIT_MS))]);
  if (t.exports === before) return;
  const changed = t.device.changed;
  t.device.changed = new Set();
  for (const [id, vol] of pod.pvMounts) {
    const list = t.exported.get(id);
    if (!list) continue;
    const entries = new Map();
    for (const f of list) {
      const kind = f.mode & modes.S_IFMT;
      const e = { mode: f.mode & 0o7777, uid: f.uid, gid: f.gid, mtime: f.mtime };
      if (kind === modes.S_IFDIR) entries.set(f.path, { ...e, type: "dir" });
      else if (kind === modes.S_IFLNK) entries.set(f.path, { ...e, type: "link", target: f.target });
      else if (kind === modes.S_IFREG) {
        entries.set(f.path, { ...e, type: "file", size: f.size, sig: `${f.mtime}:${f.size}`, dirty: changed.has(f.ino), read: () => t.device.file(f) });
      }
    }
    try {
      await saveVolume(vol, entries);
    } catch (e) {
      for (const f of changed) t.device.changed.add(f); // again next time
      throw e;
    }
  }
}

// add pulls the image of a container that comes after the start (kubectl
// debug, an ephemeral container), puts it into the file system of the
// running VM and starts it.
async function add(c) {
  const i = c.index;
  let img;
  try {
    [img] = await pullAll(pod.m, [c]);
  } catch (e) {
    post(pullError(e, c.image));
    return;
  }
  const ids = img.layers.map((l) => l.id);
  for (const id of ids) if (!pod.layers.has(id)) pod.layers.set(id, await store.layer(id));
  // two more mounts: the root of the container, and its JSON for init
  const mounts = vm.tabfs.mounts, at = mounts.length;
  mounts.push(containerLayers(pod.m, img, pod.size));
  mounts.push([filesIndex(new Map([["ctr.json", tfile(enc.encode(JSON.stringify(ctrConfig(img, c, `/${CTR_DIR}/${i}`))))]]))]);
  command(`mount index=${at} /${CTR_DIR}/${i}`);
  command(`mount index=${at + 1} /.tabernetes/add/${i}`);
  command(`add ${i} /.tabernetes/add/${i}/ctr.json`);
  command(`start ${i}`);
}

// wire passes the events of a TCP connection of the network to the
// page: connect, data, eof (the pod sent a FIN) and close (it is gone).
function wire(id, c) {
  conns.set(id, c);
  // The network hands over one TCP segment (up to 64 KiB) at a time. Each message costs the tab, the shared worker and Go a wake-up,
  // so the segments of one run of the kernel go out as one message.
  let parts = [], size = 0;
  const flush = () => {
    if (!size) return;
    const data = parts.length === 1 ? parts[0] : new Uint8Array(size);
    if (parts.length > 1) { let o = 0; for (const p of parts) { data.set(p, o); o += p.length; } }
    parts = []; size = 0;
    post({ type: "conn", id, event: "data", data }, [data.buffer]);
  };
  c.on("connect", () => post({ type: "conn", id, event: "connect" }));
  c.on("data", (d) => {
    if (!size) queueMicrotask(flush);
    parts.push(d.slice());
    size += d.length;
  });
  // the pod closed its side
  c.on("shutdown", () => { flush(); post({ type: "conn", id, event: "eof" }); });
  // the pod reset the connection
  c.on("close", () => { flush(); conns.delete(id); post({ type: "conn", id, event: "close" }); });
}

function connect(id, port) {
  if (!vm) { post({ type: "conn", id, event: "close" }); return; }
  wire(id, vm.network.connect(port));
}

const ip4 = (s) => new Uint8Array(s.split(".").map(Number));

// clusterNetwork hands what the pod sends into the cluster network to the
// page (Go, clusternet.go): the first packet of each TCP connection, UDP
// flow or ping to a pod IP or a ClusterIP, and the DNS queries. Go says
// where it goes. When that is another pod in a browser, the packets go on
// from this worker to the one of that pod (link), without the page. The rest stays
// with the network (HTTP through fetch(), wasmkernel/host/http.mjs).
let outbound = 0; // ids of what the pod opens: negative
// may the pod reach names outside the cluster (a NetworkPolicy)? Go tells
// it once the policies are known; until then it may.
let egress = true;
function setEgress(allowed) { egress = !!allowed; egressSet = true; }
let egressSet = false;
const dnsWaits = new Map();
let dnsNext = 0;
function clusterNetwork(net, m) {
  if (!m.clusterCIDRs?.length) return;
  const nets = m.clusterCIDRs.map((c) => {
    const [ip, bits] = c.split("/");
    const mask = bits === "0" ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return [(ip4u(ip4(ip)) & mask) >>> 0, mask];
  });
  const inCluster = (a) => { const u = ip4u(a); return nets.some(([n, mask]) => ((u & mask) >>> 0) === n); };
  // an egress message may have come before the network
  if (!egressSet && m.egress != null) egress = !!m.egress;
  const ask = (o, proto, ip, via) => {
    post({ type: "dial", id: outbound, proto, ip, port: o.port, via });
    return true;
  };
  // A NetworkPolicy denies names outside the cluster: no answer, and the
  // next packet is checked again.
  const deny = (o) => { queueMicrotask(() => o.drop()); return true; };
  net.claimTCP = (c) => {
    // HTTP through fetch()
    if (!inCluster(c.ip)) return egress ? false : deny(c);
    wire(--outbound, c);
    return ask(c, "TCP", c.ip.join("."), "");
  };
  net.claimFlow = (flow) => {
    // The gateway answers itself. DNS goes to resolveDNS below, but not the
    // one of another name server in the cluster.
    const dns = flow.proto === UDP && flow.port === 53, ip = ip4(flow.ip);
    if (flow.ip === m.gateway || (dns && flow.ip === m.clusterDNS)) return false;
    if (!inCluster(ip)) return egress || dns ? false : deny(flow);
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

// link opens the way to the worker of another pod: the port carries IP
// packets of the two kernels (wasmkernel/host/flows.mjs), and vm.js has given
// its other end to that worker.
const links = new Map(); // number (vm.js) -> {port, send}
function link(n, port) {
  const send = (frame) => port.postMessage(frame.buffer, [frame.buffer]);
  port.onmessage = ({ data }) => vm?.network.flows.receive(new Uint8Array(data), send);
  links.set(n, { port, send });
}

// unlink: the other pod is gone.
function unlink(n) {
  const l = links.get(n);
  if (!l) return;
  links.delete(n);
  l.port.close();
  vm?.network.flows.unlink(l.send);
}

// answered takes what the pod waits for (clusterNetwork) out of conns.
function answered(id) {
  const c = conns.get(id);
  conns.delete(id);
  return c;
}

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

self.onmessage = ({ data: m }) => {
  switch (m.type) {
    case "warm": warmUp(m); break;
    case "layers": m.port.onmessage = ({ data }) => layerJob(m.port, data); break;
    case "layerFailed": layerFailed(m.id); break;
    case "start": start(m).catch((e) => post({ type: "error", message: String(e?.message || e) })); break;
    case "config": gotConfig(m.config); break;
    case "command": command(m.line); break;
    case "add": add(m.container).catch((e) => post({ type: "error", i: m.container.index, message: String(e?.message || e) })); break;
    case "connect": connect(m.id, m.port); break;
    // the answers to dial (clusterNetwork)
    case "accept": conns.get(m.id)?.accept(); break;
    case "answer": answered(m.id)?.accept(); break;
    case "refuse": answered(m.id)?.reset(m.noHost ? HOST : PORT); break;
    case "drop": answered(m.id)?.drop(); break;
    case "forward": answered(m.id)?.forward(m.ip, m.port, links.get(m.link)?.send ?? null); break;
    case "link": link(m.link, m.port); break;
    case "unlink": unlink(m.link); break;
    // the endpoints of a Service with UDP changed
    case "recheck": vm?.network.flows.recheck(); break;
    // the pod stops: the persistent volumes go back first
    case "flush": writeBack(true).catch((e) => console.warn("tabernetes: writing back the volumes:", e)).finally(() => post({ type: "flushed" })); break;
    case "egress": setEgress(m.allowed); break;
    case "write": conns.get(m.id)?.write(new Uint8Array(m.data)); break;
    // a FIN to the pod; it may still send
    case "end": conns.get(m.id)?.close(); break;
    case "close": conns.get(m.id)?.close(); conns.delete(m.id); break;
    case "dns": { const r = dnsWaits.get(m.id); if (r) { dnsWaits.delete(m.id); r(m.answer ? new Uint8Array(m.answer) : null); } break; }
  }
};
