// The worker of a pod on a tab node that runs a container image (vm.js,
// k8s/tabernetes/v86.go). It pulls the linux/386 variant of the image from
// the registry mirror, unpacks the layers into the image store of the
// browser (layers.js) and boots v86, an x86 emulator that compiles x86 code
// to WebAssembly, with the merged layers as its root file system over 9p
// (rootfs.js). The files stay outside the memory of the VM.
//
// The VM boots while the image is pulled. init waits in an initramfs for the
// pod (vm/init/init.c): the first VM of each memory size saves its state
// there, and later ones restore it instead of booting (vmstate.js).
//
// Docker Hub sends no CORS headers, so the page cannot pull from it. The
// mirror is a pull-through cache of Docker Hub that does. The unpacked
// layers stay in the browser: a second pull finds the image "already present
// on machine", in every tab and after a reload.
import { V86 } from "v86";
import { Tree, LayerStorage, modes, statRoot } from "./rootfs.js";
import { openStore, imageFSCapacity } from "./layers.js";
import { SHA256 } from "./sha256.js";
import { initramfs } from "./initramfs.js";
import { bootKernel } from "./kernelboot.js";
import { buildID, loadState, saveState, dropState, parseState } from "./vmstate.js";
import { importJIT } from "./jit.js";
import { openVolume, saveVolume } from "./volumes.js";
import { filesIndex } from "../../wasmkernel/host/tabfs.mjs";

const post = (m, transfer) => self.postMessage(m, transfer || []);
const CACHE = "tabernetes-configs"; // the configs of the images, small JSON blobs
// The layers were here before they moved to the image store.
caches.delete("tabernetes-images").catch(() => {});
// The images of the pods: linux/386 for v86, linux/arm64 for the kernel
// that is compiled to WebAssembly (runtime "wasmkernel", wasmvm.js).
const PLATFORM = { os: "linux", architecture: "386" };
const WASM_KERNEL = "wasmkernel";
// The wasm kernel has the root file system of a pod as tabfs: the image
// store keeps an index per layer that the kernel takes as it is (layers.js),
// and this worker builds no tree of the image.
let tabfs = false;
function setRuntime(m) {
  tabfs = m.runtime === WASM_KERNEL;
  PLATFORM.architecture = tabfs ? "arm64" : "386";
}
const platform = () => `${PLATFORM.os}/${PLATFORM.architecture}`;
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
// its own, but v86 gives a VM at most 2 GiB (less 128 KiB). The kernel uses
// all of it (highmem, x86.config of jkroepke/linux), not only the first 896 MiB.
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
  // the image ID and the manifest of the linux/386 variant, or null.
  async resolved() {
    const c = await this.cache;
    const hit = c && (await c.match(this.refURL()).catch(() => null));
    return hit ? hit.json().catch(() => null) : null;
  }

  async remember(imageID, manifest) {
    const c = await this.cache;
    if (c) await c.put(this.refURL(), new Response(JSON.stringify({ imageID, manifest }))).catch(() => {});
  }

  // The resolution is of one platform: the other runtime has its own.
  refURL() {
    const arch = PLATFORM.architecture === "386" ? "" : PLATFORM.architecture + "/";
    return new URL(`/tabernetes-refs/${arch}${encodeURIComponent(this.ref.name)}`, self.location.href).href;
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
// on.fetching() is called when something of the image is missing, and
// on.layers() once the layers download (or when there is nothing to
// download).
async function pullImage(registry, image, policy, on) {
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
  return pullFromRegistry(p, ref, on);
}

// pullFromRegistry resolves the reference at the registry and pulls what is
// missing of the image.
async function pullFromRegistry(p, ref, on) {
  let { digest, json: m } = await p.manifest(ref.reference, [...INDEX_TYPES, ...MANIFEST_TYPES]);
  const imageID = `${ref.domain}/${ref.repo}@${digest}`;
  let matched = false; // the manifest of linux/386 in an index
  if (m.manifests) {
    const d = m.manifests.find((x) => x.platform?.os === PLATFORM.os && x.platform?.architecture === PLATFORM.architecture);
    if (!d) throw new PullError(`failed to pull and unpack image "${ref.name}": no match for platform in manifest: not found (the tab node runs ${platform()} images, ${ref.name} has ${[...new Set(m.manifests.map((x) => x.platform && `${x.platform.os}/${x.platform.architecture}`).filter((x) => x && !x.startsWith("unknown")))].join(", ")})`);
    m = (await p.manifest(d.digest, MANIFEST_TYPES)).json;
    matched = true;
  } else if (m.config) {
    // a single-platform image: it must be linux/386 itself
  } else {
    throw new PullError(`failed to pull and unpack image "${ref.name}": unsupported manifest`);
  }
  const img = await unpackImage(p, ref, imageID, m, { ...on, matched });
  await p.remember(imageID, m);
  return img;
}

// presentImage returns the image if all of it is in the browser, else null.
const presentImage = (p, ref, imageID, m) => unpackImage(p, ref, imageID, m);

// unpackImage fetches and unpacks what is missing of the image with the
// manifest m. Without on.fetching, it returns null if something is missing.
// matched tells that an index chose m for linux/386.
async function unpackImage(p, ref, imageID, m, { fetching, layers: onLayers, matched = false } = {}) {
  const size = m.layers.reduce((n, l) => n + (l.size || 0), 0) + (m.config.size || 0);
  await Promise.all(m.layers.map((l) => store.use(l.digest)));
  const indexes = await Promise.all(m.layers.map((l) => (tabfs ? store.tabfs(l.digest) : store.index(l.digest))));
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
      throw new PullError(`failed to pull and unpack image "${ref.name}": no match for platform in manifest: not found (the tab node runs ${platform()} images, this one is ${c.os}/${c.architecture})`);
    }
    return c;
  });
  config.catch(() => {});
  // A manifest that an index chose for linux/386 has its layers for it:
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
    const all = Promise.all([config.catch((e) => { failed = true; throw e; }), ...workers.map(async (w) => {
      while (!failed && next < missing.length) {
        const i = missing[next++];
        try {
          indexes[i] = await (w && !w.broken ? inWorker(w, p, m.layers[i]) : unpackLayer(p, m.layers[i]));
          if (tabfs) indexes[i] = await store.tabfs(m.layers[i].digest);
        } catch (e) {
          failed = true; // start no more layers, the pull fails anyway
          throw e;
        }
      }
    })]);
    onLayers?.();
    await all;
  } finally {
    for (const w of workers) w?.terminate();
  }
  const layers = m.layers.map((l, i) => (tabfs ? { id: l.digest, tabfs: indexes[i] } : { id: l.digest, entries: indexes[i].entries }));
  return { present, size, imageID, config: (await config).config || {}, layers };
}

// unpackLayer fetches a layer, checks its digest and unpacks it into the
// image store.
async function unpackLayer(p, l) {
  const { fetch, verify } = p.layer(l.digest, l.size);
  try {
    return await store.add(l.digest, fetch, verify, l.mediaType, tabfs);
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
    w.onmessage = ({ data }) => (data.error != null ? reject(new PullError(data.error)) : resolve(data.index));
    w.onerror = () => {
      w.onerror = w.onmessage = null;
      unpackLayer(p, l).then(resolve, reject);
    };
    w.postMessage({ runtime: tabfs ? WASM_KERNEL : "", registry: p.registry, image: p.ref.name, layer: { digest: l.digest, size: l.size, mediaType: l.mediaType } });
  });
}

// layerJob is the side of the layer worker.
async function layerJob(port, m) {
  try {
    setRuntime(m);
    store ??= await openStore();
    port.postMessage({ index: await unpackLayer(new Pull(m.registry, parseRef(m.image)), m.layer) });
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

let emulator;
const conns = new Map();

// The lines that init writes to the second serial port (vm/init).
let onControl = () => {};

const fetchBytes = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());

// tsc=reliable: v86 has no second clock to check the TSC against, and
// without the check the kernel never stops its tick in an idle pod
// (x86.config of jkroepke/linux). highres=off: timers keep the resolution of the tick
// (10 ms). With high resolution timers the short sleeps of the Go runtime
// are real: a Go program ran 10 % more instructions (measured with
// access-log-exporter, start and 50 scrapes).
const KERNEL_CMDLINE = "console=ttyS0 quiet loglevel=3 tsc=reliable highres=off";

// shippedState fetches the state that the build ships (vmstate.js), or
// returns null: none, another memory size or another build.
async function shippedState(m, memory, build) {
  if (!m.stateURL) return null;
  try {
    const res = await fetch(m.stateURL);
    const s = res.ok ? parseState(await res.arrayBuffer()) : null;
    return s && s.memory === memory && (!build || s.build === build) ? s : null;
  } catch {
    return null;
  }
}

// vmOptions are the options of v86 for the VM of a pod.
function vmOptions(m, memory) {
  return {
    wasm_path: m.wasmURL,
    // the tab compiled v86.wasm already (postStart in vm.js)
    ...(m.wasmModule ? { wasm_fn: (env) => WebAssembly.instantiate(m.wasmModule, env).then((i) => i.exports) } : {}),
    // No BIOS: the page starts the kernel itself (kernelboot.js).
    // an empty 9p file system; the tree of the pod comes in before "go"
    filesystem: {},
    memory_size: memory,
    uart1: true,
    autostart: false,
    disable_keyboard: true,
    disable_mouse: true,
    disable_speaker: true,
    // The local APIC: its timer lets an idle kernel sleep for seconds. The
    // kernel has no ACPI; it finds the APIC by CPUID (x86.config of jkroepke/linux).
    acpi: true,
    // The pod has no screen. v86 saves all VGA memory in the state: the
    // smallest size (256 KiB) instead of the default 8 MiB halves every
    // saved state (15.8 -> 7.6 MiB with 256 MiB of RAM).
    vga_memory_size: 256 << 10,
    // the network adapter must learn the MAC of a restored VM
    preserve_mac_from_state_image: true,
    net_device: { type: "virtio", relay_url: "fetch", vm_ip: m.ip, router_ip: m.gateway },
  };
}

// bootVM starts the VM of the pod, without its file system: from a saved
// state, from the state of the build, or by booting the kernel. It resolves
// once init waits for the pod. A restore waits for the promise gate.
async function bootVM(m, memory, gate = null) {
  if (m.runtime === WASM_KERNEL) return bootWasm(m, memory);
  const base = vmOptions(m, memory);
  // Most pods restore a state: v86 compiles its wasm while the state loads.
  const loaded = (v) => new Promise((r) => v.add_listener("emulator-loaded", r));
  let e = new V86(base);
  let ok = loaded(e);
  // The kernel and init are needed for a boot, and for the ID of the saved
  // states, which vm.js keeps once a pod reported it: a pod that restores a
  // state then fetches and hashes neither (4.7 MB).
  let files;
  const fetchFiles = () => (files ??= Promise.all([fetchBytes(m.kernelURL), fetchBytes(m.initURL)]));
  const idOf = async () => {
    const [kernel, init] = await fetchFiles();
    const id = await buildID(m.version || "", kernel, init).catch(() => "");
    if (id) post({ type: "build", build: id });
    return id;
  };
  // Without the ID, jit.bin or the state of the build names it: a pod then
  // fetches neither the kernel nor init (4.7 MB) to hash them.
  let shipped = m.build || m.jit?.build ? null : await shippedState(m, memory, "");
  const build = m.build || m.jit?.build || shipped?.build || (await idOf());
  if (!m.build && build) post({ type: "build", build });
  let state = build && (await loadState(build, memory));
  if (!state) {
    shipped ??= await shippedState(m, memory, build);
    state = shipped?.state;
  }
  if (state) {
    await ok;
    await gate;
    try {
      // The state of the build stays compressed: v86 unpacks it at every
      // restore (~30 ms in Node.js). A spare worker that saved it unpacked
      // to OPFS made the next pod 50-70 ms slower (headless Chromium).
      await e.restore_state(state);
      // the JIT modules of the kernel that the tab compiled (jit.js)
      importJIT(e, m.jit, build);
      return { emulator: e, restored: { state, build } };
    } catch (err) {
      console.warn("tabernetes: the saved state of the VM does not restore, booting:", err);
      if (!shipped) dropState(build, memory).catch(() => {});
      e.destroy();
      e = new V86(base);
      ok = loaded(e);
    }
  }
  // No state: the kernel starts in this VM, which has run nothing yet. The
  // ID that vm.js knew, or that the state of the build named, may be of
  // another kernel (a new release, a state that did not restore).
  const [kernel, init] = await fetchFiles();
  const saveAs = m.build || shipped ? await idOf() : build;
  emulator = e;
  await ok;
  bootKernel(e.v86.cpu, { kernel, initrd: initramfs(init), cmdline: KERNEL_CMDLINE });
  const ready = new Promise((resolve, reject) => {
    onControl = (l) => {
      if (l === "ready") resolve();
      else if (l.startsWith("fail ")) reject(new Error(`the VM did not boot: ${l.slice(5)}`));
    };
  });
  e.add_listener("serial1-output-byte", control);
  e.run();
  await ready;
  if (saveAs && (await opfs())) {
    // init waits for the line, nothing else runs: save the VM for the next pods
    await e.stop();
    const saved = await e.save_state().catch(() => null);
    e.run();
    if (saved) saveState(saveAs, memory, saved).catch((err) => console.warn("tabernetes: save the state of the VM:", err));
  }
  // the kernel has its code in place now (the saved state has no JIT code)
  importJIT(e, m.jit, saveAs);
  return { emulator: e };
}

// The kernel that is compiled to WebAssembly (wasmvm.js): its VM has what
// this file uses of v86. The script is not part of this bundle; the page
// that chose the runtime names it.
let wasmFiles = null; // {WasmVM, init}, once per worker
function loadWasmVM(m) {
  wasmFiles ??= (async () => {
    self.importScripts(m.vmURL);
    return { WasmVM: self.TabernetesWasmVM.WasmVM, init: await fetchBytes(m.initURL) };
  })();
  return wasmFiles;
}

// newWasmVM makes the VM. The tab compiled the kernel and the CPU (postStart
// in vm.js); without its Modules the worker loads the files.
async function newWasmVM(m, memory, jitThreshold = 0) {
  const { WasmVM, init } = await loadWasmVM(m);
  const [kernel, cpu] = await Promise.all([m.kernelModule || fetchBytes(m.kernelURL), m.cpuModule || fetchBytes(m.cpuURL)]);
  return new WasmVM({ kernel, cpu, init, memory_size: memory, jit_threshold: jitThreshold, net_device: { vm_ip: m.ip, router_ip: m.gateway } });
}

// bootWasm boots the kernel of the pod (~30 ms; no saved state). It resolves
// once init waits for the pod.
async function bootWasm(m, memory) {
  const e = await newWasmVM(m, memory);
  const ready = new Promise((resolve, reject) => {
    onControl = (l) => {
      if (l === "ready") resolve();
      else if (l.startsWith("fail ")) reject(new Error(`the VM did not boot: ${l.slice(5)}`));
    };
    e.done.then((how) => reject(new Error(`the kernel stopped: ${how}`)), reject);
  });
  e.add_listener("serial1-output-byte", control);
  await e.boot();
  await ready;
  // the kernel stops only when it fails: init never ends
  e.done.then((how) => `the kernel stopped: ${how}`, (err) => `the kernel failed: ${err?.message || err}`)
    .then((message) => { if (e.is_running()) post({ type: "error", message }); });
  return { emulator: e, wasm: true };
}

// exerciseWasm is exercise for the kernel that is compiled to WebAssembly:
// a second kernel runs the "warm" command of init and is thrown away. Its
// CPU compiles a page after 300 jumps into it instead of 30000, so the
// compiler of the CPU and the code that it calls get warm too.
const WARM_JIT_THRESHOLD = 300;
async function exerciseWasm(m, memory) {
  let e, timer;
  try {
    e = await newWasmVM(m, memory, WARM_JIT_THRESHOLD);
    if (podCame) return;
    exercising = e;
    let l = "";
    const warmed = new Promise((resolve) => {
      e.add_listener("serial1-output-byte", (b) => {
        if (b !== 10) { l += String.fromCharCode(b); return; }
        if (l === "ready") e.serial_send_bytes(1, enc.encode("warm\n"));
        else if (l === "warmed" || l.startsWith("fail ")) resolve();
        l = "";
      });
      e.done.then(resolve, resolve);
      timer = setTimeout(resolve, 10000);
    });
    await e.boot();
    if (exercising === e) await warmed;
  } catch (err) {
    console.warn("tabernetes: warm:", err);
  } finally {
    clearTimeout(timer);
    if (exercising === e) exercising = null;
    e?.destroy();
  }
}

const opfs = () => navigator.storage?.getDirectory?.().then(() => true, () => false) ?? Promise.resolve(false);

let line = "";
function control(b) {
  if (b === 13) return; // the tty sends \r\n
  if (b !== 10) { line += String.fromCharCode(b); return; }
  const l = line;
  line = "";
  onControl(l);
}

const memoryOf = (m) => Math.min(MAX_MEMORY, Math.max(MIN_MEMORY, m.memory ? Math.ceil(m.memory / 2 ** 20) : DEFAULT_MEMORY)) * 2 ** 20;

// exercise runs the "warm" command of init (vm/init/init.c) in a second VM
// from the same state, which is thrown away. A VM that restores a state has
// run nothing when its pod starts, and V8 optimises the hot functions of
// v86.wasm (the interpreter) only after they ran for a while. The code of
// v86.wasm is shared by all workers of the tab (vm.js), so the first pod of
// a tab ran on baseline code. A pod that comes meanwhile ends the exercise.
let exercising = null;
async function exercise(m, memory, { state, build }) {
  let e, timer;
  try {
    e = new V86(vmOptions(m, memory));
    exercising = e;
    await new Promise((r) => e.add_listener("emulator-loaded", r));
    if (exercising !== e) return;
    await e.restore_state(state);
    if (exercising !== e) return;
    importJIT(e, m.jit, build);
    let l = "";
    const warmed = new Promise((resolve) => {
      e.add_listener("serial1-output-byte", (b) => {
        if (b === 10) { if (l.trim() === "warmed" || l.startsWith("fail ")) resolve(); l = ""; } else l += String.fromCharCode(b);
      });
      timer = setTimeout(resolve, 10000);
    });
    e.run();
    e.serial_send_bytes(1, new TextEncoder().encode("warm\n"));
    await warmed;
  } catch (err) {
    console.warn("tabernetes: warm:", err);
  } finally {
    clearTimeout(timer);
    if (exercising === e) { exercising = null; e?.destroy(); }
  }
}
let podCame = false; // no exercise starts anymore
function stopExercise() {
  podCame = true;
  const e = exercising;
  exercising = null;
  try { e?.destroy(); } catch {}
}

// A spare worker (vm.js) gets "warm" before there is a pod for it: it
// restores (or boots) the VM with the default memory, which then waits for
// the address and the root file system of the next pod, and opens the image
// store.
let warm = null; // {memory, vm}
function warmUp(m) {
  const memory = memoryOf(m);
  warm = { memory, vm: bootVM(m, memory) };
  warm.vm.then((v) => {
    if (!m.exercise || !warm) return;
    if (v.wasm) exerciseWasm(m, memory);
    else if (v.restored) exercise(m, memory, v.restored);
  }, () => {});
  openStore().then((s) => { store ??= s; }, () => {});
}

// address gives a VM that booted without a pod the address of the pod and
// its gateway: the network adapter of v86 answers ARP and TCP with them.
function address(e, m) {
  const net = e.network_adapter;
  if (net && m.ip) net.vm_ip = ip4(m.ip);
  if (net && m.gateway) net.router_ip = ip4(m.gateway);
}

// The root file systems of the containers of a pod. A pod with one
// container has its image as the root of the VM (the start of most pods
// does not change); with more, each container has its image in
// .tabernetes/c/<n>, and init runs it there (vm/init/init.c).
const CTR_DIR = ".tabernetes/c";
const VOL_DIR = ".tabernetes/v";

// The state of the pod in this worker: the tree of the VM and the storage
// of its files, for a container that comes later (kubectl debug).
let pod = null; // {m, storage, mem, nested}
let running = false; // init got "go": commands go to it
const queued = []; // commands before that

function command(line) {
  if (running) emulator.serial_send_bytes(1, new TextEncoder().encode(line + "\n"));
  else queued.push(line);
}

const now = () => Math.floor(Date.now() / 1000);
const enc = new TextEncoder();

// memFile puts data into the tree at path, served from memory.
function memFile(tree, mem, path, data, mode = 0o644, uid = 0, gid = 0) {
  const key = `mem:${mem.size}`;
  mem.set(key, data);
  tree.set(path, { uid, gid, mtime: now(), mode: modes.S_IFREG | mode, size: data.length, key });
}

const hostsFile = (m) => m.hosts || `# Kubernetes-managed hosts file.\n127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n${m.ip ? `${m.ip}\t${m.hostname || ""}\n` : ""}`;
const resolvFile = (m) => m.resolvConf || (m.gateway ? `nameserver ${m.gateway}\n` : "");

// ---- the wasm kernel: the file systems of a pod as tabfs ----
//
// A mount of tabfs is a list of layers, the top one first (`mounts` of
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
  const layers = img.layers.map((l) => ({ size: l.tabfs.size, into: l.tabfs.into, blob: pod.layers.get(l.id) }));
  return [filesIndex(files, size), ...layers.reverse()];
}

// volumeFiles is volumeTree for tabfs: the volumes as files of the root of
// the pod, and the persistent ones as mounts.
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

// containerTree is the root file system of one container: the layers of
// its image, and what the kubelet puts into every container.
function containerTree(m, img, mem) {
  const tree = new Tree();
  img.layers.forEach((l, i) => {
    tree.layer = i;
    tree.addLayer(l.id, l.entries);
  });
  tree.layer = img.layers.length;
  // what the kubelet mounts into every container. init wrote them over
  // 9p, which took 0.3 million instructions of every start.
  memFile(tree, mem, "etc/hosts", enc.encode(hostsFile(m)));
  const resolv = resolvFile(m);
  if (resolv) memFile(tree, mem, "etc/resolv.conf", enc.encode(resolv));
  for (const d of ["dev", "proc", "sys", "tmp"]) {
    if (!tree.files.has(d)) tree.set(d, { uid: 0, gid: 0, mtime: now(), mode: modes.S_IFDIR | (d === "tmp" ? 0o1777 : 0o755) });
  }
  return tree;
}

// volumeTree puts the volumes of the pod into .tabernetes/v/<name>. Files
// of a ConfigMap, Secret, downward API or projected volume are laid out
// like the atomic writer of the kubelet does: the data in a directory with
// a time stamp, ..data links to it, and each entry is a link through
// ..data. An emptyDir is an empty directory, or a tmpfs (medium Memory).
function volumeTree(tree, mem, volumes, conf, pvs) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "_").replace("T", "_").replace("Z", "");
  for (const [name, v] of Object.entries(volumes || {})) {
    const dir = `${VOL_DIR}/${name}`;
    const pv = pvs.get(name);
    if (pv) {
      // a persistent volume: the files of its last run (volumes.js)
      const root = pv.files.get("") || { mode: 0o777, uid: 0, gid: 0, mtime: now() };
      tree.set(dir, { uid: root.uid, gid: root.gid, mtime: root.mtime, mode: modes.S_IFDIR | root.mode });
      for (const [path, f] of pv.files) {
        if (!path) continue;
        const p = `${dir}/${path}`;
        if (f.type === "dir") tree.set(p, { uid: f.uid, gid: f.gid, mtime: f.mtime, mode: modes.S_IFDIR | f.mode });
        else if (f.type === "link") tree.set(p, { uid: f.uid, gid: f.gid, mtime: f.mtime, mode: modes.S_IFLNK | 0o777, target: f.target });
        else if (f.type === "file") {
          memFile(tree, mem, p, f.data, f.mode, f.uid, f.gid);
          tree.files.get(p).mtime = f.mtime;
        }
      }
      continue;
    }
    tree.set(dir, { uid: 0, gid: 0, mtime: now(), mode: modes.S_IFDIR | (v.files ? 0o1777 : 0o777) });
    if (v.medium === "Memory") conf.tmpfs.push({ path: "/" + dir, options: v.sizeLimit ? `size=${v.sizeLimit}` : "" });
    if (!v.files) continue;
    const data = `..${stamp}`;
    tree.set(`${dir}/${data}`, { uid: 0, gid: 0, mtime: now(), mode: modes.S_IFDIR | 0o755 });
    tree.set(`${dir}/..data`, { uid: 0, gid: 0, mtime: now(), mode: modes.S_IFLNK | 0o777, target: data });
    const top = new Set();
    for (const f of v.files) {
      memFile(tree, mem, `${dir}/${data}/${f.path}`, f.data instanceof Uint8Array ? f.data : enc.encode(f.data ?? ""), f.mode ?? 0o644, 0, v.fsGroup ?? 0);
      top.add(f.path.split("/")[0]);
    }
    for (const t of top) tree.set(`${dir}/${t}`, { uid: 0, gid: 0, mtime: now(), mode: modes.S_IFLNK | 0o777, target: `..data/${t}` });
  }
}

// ctrConfig is a container for init: its command after the image config,
// its root and its mounts.
function ctrConfig(img, c, root) {
  const spec = containerSpec(img.config, c);
  if (c.user) spec.user = c.user;
  return {
    name: c.name, root, ...spec, console: !!c.console,
    stdin: !!c.stdin, stdinOnce: !!c.stdinOnce, tty: !!c.tty, mounts: c.mounts || [],
  };
}

// pullAll pulls the images of the containers, all at once.
async function pullAll(m, containers, onLayers) {
  return Promise.all(containers.map(async (c, i) => {
    const t0 = Date.now();
    try {
      const img = await pullImage(m.registry, c.image, c.pullPolicy, { fetching: () => post({ type: "pulling", i: c.index ?? i }), layers: onLayers });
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
  let go;
  const layersDownload = new Promise((resolve) => (go = resolve));
  // The VM of a spare worker, or one that boots while the image is pulled.
  let vm;
  if (warm?.memory === memory) {
    vm = warm.vm.then((v) => (address(v.emulator, m), v), () => bootVM(m, memory));
  } else {
    warm?.vm.then((v) => v.emulator.destroy(), () => {});
    // Restoring the VM takes the thread for ~60 ms: not before the layers
    // download, else the manifests of a pull wait for it.
    vm = bootVM(m, memory, layersDownload);
  }
  warm = null;
  vm.catch(() => {});
  let downloads = 0;
  const containers = m.containers;
  let imgs;
  try {
    imgs = await pullAll(m, containers, () => { if (++downloads === containers.length) go(); });
  } catch (e) {
    vm.then((v) => v.emulator.destroy(), () => {});
    go();
    post(pullError(e, containers[e.container]?.image));
    return;
  }
  go();
  // The layers of this pod are in use now; a new image may need room.
  if (imgs.some((i) => !i.present)) store.gc().catch((e) => console.warn("tabernetes: image garbage collection:", e));

  // The readers of the layers open while the tree is built: each takes
  // a few file system calls (OPFS).
  const ids = new Set(imgs.flatMap((img) => img.layers.map((l) => l.id)));
  const opened = Promise.all([...ids].map(async (id) => [id, await store.layer(id)]));

  // The root file system: the layers, and the config of the pod on top.
  const nested = containers.length > 1;
  const cfg = await configReady;
  for (const c of containers) Object.assign(c, cfg.containers?.[c.name]);
  const mem = new Map();
  const conf = { hostname: m.hostname, ip: m.ip, gateway: m.gateway, start: (m.start || []).map(String), tmpfs: [], containers: [] };
  let tree;
  if (tabfs) {
    // no tree: the kernel merges the layers itself
  } else if (!nested) {
    tree = containerTree(m, imgs[0], mem);
    conf.containers.push(ctrConfig(imgs[0], containers[0], "/"));
  } else {
    tree = new Tree();
    imgs.forEach((img, i) => {
      const t = containerTree(m, img, mem), prefix = `${CTR_DIR}/${i}`;
      tree.set(prefix, { uid: 0, gid: 0, mtime: now(), mode: modes.S_IFDIR | 0o755 });
      for (const [k, v] of t.files) tree.files.set(`${prefix}/${k}`, v);
      conf.containers.push(ctrConfig(img, containers[i], "/" + prefix));
    });
    for (const d of ["dev", "proc", "sys", "tmp"]) tree.set(d, { uid: 0, gid: 0, mtime: now(), mode: modes.S_IFDIR | (d === "tmp" ? 0o1777 : 0o755) });
  }
  if (!tabfs) imgs.forEach((img) => (img.layers = null));
  // the persistent volumes, from the storage of the browser
  const pvs = new Map();
  try {
    for (const [name, v] of Object.entries(cfg.volumes || {})) if (v.pv) pvs.set(name, await openVolume(v.pv));
  } catch (e) {
    vm.then((v) => v.emulator.destroy(), () => {});
    post({ type: "error", message: `MountVolume.SetUp failed: the storage of the browser: ${e?.message || e}` });
    return;
  }
  const layers = new Map(await opened);
  let fsJSON;
  if (!tabfs) {
    volumeTree(tree, mem, cfg.volumes, conf, pvs);
    memFile(tree, mem, ".tabernetes/config.json", enc.encode(JSON.stringify(conf)));
    fsJSON = tree.v86();
  }

  ({ emulator } = await vm);
  clusterNetwork(emulator.network_adapter, m);
  pod = { m, mem, nested, layers, storage: null, pvs, pvMounts: new Map(), size: 0 };
  if (tabfs) {
    pod.size = m.ephemeralStorage || (await imageFSCapacity());
    podMounts(m, imgs, containers, cfg, conf, pvs, emulator.tabfs.mounts, pod.size);
  }

  // The console is stdout and stderr of the container. Batch the bytes.
  // A character of several bytes may be split between two batches.
  const utf8 = new TextDecoder();
  let out = [], timer = 0;
  const flush = () => {
    clearTimeout(timer);
    timer = 0;
    const data = utf8.decode(new Uint8Array(out), { stream: true });
    out = [];
    if (data) post({ type: "console", data });
  };
  emulator.add_listener("serial0-output-byte", (b) => {
    out.push(b);
    if (out.length >= 4096) flush();
    else if (!timer) timer = setTimeout(flush, 20);
  });

  // The init of the pod (vm/init) reports on the second serial port.
  const errors = new Map();
  const logs = new Map(); // container -> TextDecoder of its "log" lines
  onControl = (l) => {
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
  if (!emulator.is_running()) {
    // restored: it waits for the pod already
    emulator.add_listener("serial1-output-byte", control);
  }
  if (!tabfs) {
    emulator.fs9p.storage = pod.storage = new LayerStorage(layers, mem);
    emulator.fs9p.load_from_json(fsJSON);
    statRoot(emulator.fs9p, m.ephemeralStorage || (await imageFSCapacity()));
    if (pod.pvs.size) watchWrites(emulator.fs9p);
  }
  emulator.run();
  // A restored VM has the clock and the random numbers of the saved one.
  const seed = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  emulator.serial_send_bytes(1, enc.encode(`go ${Date.now()} ${seed}\n`));
  running = true;
  for (const l of queued.splice(0)) command(l);
  post({ type: "booted", ms: Date.now() - t0 });
}

// The persistent volumes go back to the storage of the browser every few
// seconds while the pod runs, and when it stops (flush). init first writes
// the page cache of the guest back (sync), else the newest data would still
// be in the VM (9p with cache=loose).
const WRITE_BACK_MS = 3000;
const SYNC_WAIT_MS = 3000; // vm.js waits longer for the flush
const syncWaits = [];
let writeBackTimer = 0, writing = null, again = null;

// The files that the guest wrote. A write over 9p changes neither mtime nor
// ctime in v86, and Linux sends no setattr for it, so a write in place that
// keeps the size (a database page) would not show otherwise.
let written = new Set();
function watchWrites(fs) {
  const write = fs.Write;
  fs.Write = function (id, ...rest) {
    written.add(id);
    return write.call(this, id, ...rest);
  };
}
function writeBackSoon() {
  if (!pod?.pvs.size || writeBackTimer) return;
  writeBackTimer = setTimeout(async () => {
    await writeBack().catch((e) => console.warn("tabernetes: writing back the volumes:", e));
    writeBackTimer = 0;
    writeBackSoon();
  }, WRITE_BACK_MS);
}

// writeBack writes the volumes back. fresh: the guest may have written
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

async function writeBackNow() {
  if (!pod?.pvs.size || !emulator) return;
  const synced = new Promise((r) => syncWaits.push(r));
  command("sync");
  const exports = emulator.tabfs?.exports;
  await Promise.race([synced, new Promise((r) => setTimeout(r, SYNC_WAIT_MS))]);
  if (tabfs) return writeBackTabfs(exports);
  const fs = emulator.fs9p;
  const changed = written;
  written = new Set();
  for (const [name, vol] of pod.pvs) {
    let id = 0;
    for (const part of `${VOL_DIR}/${name}`.split("/")) {
      id = fs.Search(id, part);
      if (id < 0) break;
    }
    if (id < 0) continue;
    const entries = new Map();
    const walk = (dir, prefix) => {
      const ino = fs.inodes[dir];
      const kind = ino.mode & modes.S_IFMT;
      const e = { mode: ino.mode & 0o7777, uid: ino.uid, gid: ino.gid, mtime: ino.mtime };
      if (kind === modes.S_IFDIR) {
        entries.set(prefix, { ...e, type: "dir" });
        for (const [n, child] of ino.direntries) {
          if (n !== "." && n !== "..") walk(child, prefix ? `${prefix}/${n}` : n);
        }
      } else if (kind === modes.S_IFLNK) {
        entries.set(prefix, { ...e, type: "link", target: ino.symlink });
      } else if (kind === modes.S_IFREG) {
        const size = ino.size;
        // not ctime: v86 sets it to mtime when it loads a file
        entries.set(prefix, { ...e, type: "file", size, sig: `${ino.mtime}:${size}`, dirty: changed.has(dir),
          read: async () => (size ? (await fs.Read(dir, 0, size)).slice() : new Uint8Array(0)) });
      }
    };
    walk(id, "");
    try {
      await saveVolume(vol, entries);
    } catch (e) {
      for (const f of changed) written.add(f); // again next time
      throw e;
    }
  }
}

// writeBackTabfs writes the volumes back from what the kernel handed over
// at the sync (tabfs with the option export): the tree of each volume, and
// the data of a file from the layer it came with and the pages that the
// kernel wrote back since. A kernel that did not answer (it died, or the
// guest is too busy) handed over nothing: what the last write-back kept
// stays, at most a few seconds old.
async function writeBackTabfs(before) {
  const t = emulator.tabfs;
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
    [img] = await pullAll(pod.m, [c], () => {});
  } catch (e) {
    post(pullError(e, c.image));
    return;
  }
  const ids = img.layers.map((l) => l.id);
  for (const id of ids) if (!pod.layers.has(id)) pod.layers.set(id, await store.layer(id));
  if (tabfs) {
    // two more mounts: the root of the container, and its JSON for init
    const mounts = emulator.tabfs.mounts, at = mounts.length;
    mounts.push(containerLayers(pod.m, img, pod.size));
    mounts.push([filesIndex(new Map([["ctr.json", tfile(enc.encode(JSON.stringify(ctrConfig(img, c, `/${CTR_DIR}/${i}`))))]]))]);
    command(`mount index=${at} /${CTR_DIR}/${i}`);
    command(`mount index=${at + 1} /.tabernetes/add/${i}`);
    command(`add /.tabernetes/add/${i}/ctr.json`);
    command(`start ${i}`);
    return;
  }
  const fs = emulator.fs9p;
  const t = containerTree(pod.m, img, pod.mem);
  const root = `${CTR_DIR}/${i}`;
  // the directories down to .tabernetes/c
  let parent = 0;
  for (const name of root.split("/").slice(0, -1)) {
    const id = fs.Search(parent, name);
    parent = id >= 0 ? id : fs.CreateDirectory(name, parent);
  }
  const dir = fs.CreateDirectory(String(i), parent);
  for (const e of t.v86().fsroot) fs.LoadRecursive(e, dir);
  const conf = enc.encode(JSON.stringify(ctrConfig(img, c, "/" + root)));
  await fs.CreateBinaryFile(`ctr-${i}.json`, fs.Search(0, ".tabernetes"), conf);
  command(`add /.tabernetes/ctr-${i}.json`);
  command(`start ${i}`);
}

// wire passes the events of a TCP connection of the network adapter to the
// page: connect, data, eof (the pod sent a FIN) and close (it is gone).
function wire(id, c) {
  conns.set(id, c);
  // The network adapter hands over one TCP segment (up to 1460 bytes) at a
  // time. Each message costs the tab, the shared worker and Go a wake-up,
  // so the segments of one run of the emulator go out as one message.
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

function connect(id, port, src) {
  const net = emulator?.network_adapter;
  if (!net?.connect) { post({ type: "conn", id, event: "close" }); return; }
  wire(id, net.connect(port, src ? ip4(src) : undefined));
}

const ip4 = (s) => new Uint8Array(s.split(".").map(Number));

// clusterNetwork hands what the pod sends into the cluster network to the
// page (Go, clusternet.go): TCP connections to pod IPs and ClusterIPs, and
// the DNS queries. The rest stays with the network adapter of v86 (HTTP
// through fetch()).
let outbound = 0; // ids of connections that the pod opens: negative
// may the pod reach names outside the cluster (a NetworkPolicy)? Go tells
// it once the policies are known; until then it may.
let egress = true;
let tcpConns = null; // the connections of the network adapter, by tuple
// forget drops a claimed connection that got no answer, so that the next
// SYN of the pod is new to the network adapter.
function forget(c) {
  if (tcpConns && tcpConns[c.tuple] === c) delete tcpConns[c.tuple];
}
function setEgress(allowed) { egress = !!allowed; egressSet = true; }
let egressSet = false;
const dnsWaits = new Map();
let dnsNext = 0;
function clusterNetwork(net, m) {
  if (!net || !m.clusterCIDRs?.length) return;
  const nets = m.clusterCIDRs.map((c) => {
    const [ip, bits] = c.split("/");
    const mask = bits === "0" ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return [(ip4u(ip4(ip)) & mask) >>> 0, mask];
  });
  const inCluster = (a) => { const u = ip4u(a); return nets.some(([n, mask]) => ((u & mask) >>> 0) === n); };
  // other pods of the node share its /24: the gateway answers ARP for them
  net.arp_subnet = true;
  tcpConns = net.tcp_conn;
  // an egress message may have come before the network
  if (!egressSet && m.egress != null) egress = !!m.egress;
  net.claim_tcp = (c) => {
    if (!inCluster(c.psrc)) {
      // HTTP through fetch(), unless a NetworkPolicy denies it: then the SYN
      // gets no answer, and a retransmission is checked again.
      if (egress) return false;
      queueMicrotask(() => forget(c));
      return true;
    }
    const id = --outbound;
    wire(id, c);
    // c.sport: the port the pod connects to
    post({ type: "dial", id, ip: c.psrc.join("."), port: c.sport });
    return true;
  };
  // Go answers all names: the cluster domain, and which other names stand
  // for fetch() (clusternet.go)
  net.dns_resolver = (q) => {
    if (qname(q) == null) return undefined;
    return new Promise((resolve) => {
      const id = ++dnsNext;
      dnsWaits.set(id, resolve);
      post({ type: "dns", id, query: q }, [q.buffer]);
      setTimeout(() => { if (dnsWaits.delete(id)) resolve(null); }, 5000);
    });
  };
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
    case "warm": setRuntime(m); warmUp(m); break;
    case "layers": m.port.onmessage = ({ data }) => layerJob(m.port, data); break;
    case "layerFailed": layerFailed(m.id); break;
    case "start": setRuntime(m); start(m).catch((e) => post({ type: "error", message: String(e?.message || e) })); break;
    case "config": gotConfig(m.config); break;
    case "command": command(m.line); break;
    case "add": add(m.container).catch((e) => post({ type: "error", i: m.container.index, message: String(e?.message || e) })); break;
    case "connect": connect(m.id, m.port, m.src); break;
    case "accept": conns.get(m.id)?.accept(); break;
    case "refuse": conns.get(m.id)?.reset(); conns.delete(m.id); break;
    case "drop": { const c = conns.get(m.id); conns.delete(m.id); if (c) forget(c); break; }
    // the pod stops: the persistent volumes go back first
    case "flush": writeBack(true).catch((e) => console.warn("tabernetes: writing back the volumes:", e)).finally(() => post({ type: "flushed" })); break;
    case "egress": setEgress(m.allowed); break;
    case "write": conns.get(m.id)?.write(new Uint8Array(m.data)); break;
    // a FIN to the pod; it may still send
    case "end": conns.get(m.id)?.close(); break;
    case "close": {
      const c = conns.get(m.id);
      if (c && !c.in_active_close) c.close();
      conns.delete(m.id);
      break;
    }
    case "dns": { const r = dnsWaits.get(m.id); if (r) { dnsWaits.delete(m.id); r(m.answer ? new Uint8Array(m.answer) : null); } break; }
  }
};
