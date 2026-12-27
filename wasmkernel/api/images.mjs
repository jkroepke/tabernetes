// Images: pulls the linux/arm64 variant of an image from a registry and unpacks the layers into
// the store of the browser (layers.mjs). Optional: the machine (machine.mjs) takes layers from
// anywhere. It runs in a dedicated worker, best in the one of the kernel: what it returns is open
// there already.
//
// No registry of the big ones sends CORS headers, so there is no default: the embedder names a
// mirror per registry that does. The messages of the errors are the ones of containerd.
//
// No Node.js API in here.
import { WebtuxError, packError, unpackError } from "./errors.mjs";
import { openStore } from "./layers.mjs";
import { linkBusy, Loader, PARTS_MIN, partBlob, partsSupported, tellFirst } from "./parts.mjs";
import { SHA256 } from "./sha256.mjs";

const PLATFORM = { os: "linux", architecture: "arm64" };
const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
// Layers that download at once, the default of containerd.
const PULL_PARALLEL = 3;
// A layer up to this size (compressed) is kept in memory while it streams
// in and hashed by crypto.subtle at the end, which is native and runs off
// the thread of the worker. Larger layers are hashed as they stream by, in
// JavaScript (sha256.mjs). The JavaScript hash took ~400 ms of the ~1.3 s
// pull of nginx (64 MB in 7 layers) on the only thread that also unpacks.
const SUBTLE_HASH_MAX = 64 * 2 ** 20;
// How often a worker tells how much of its layer came.
const PROGRESS_MS = 100;
// A file up to this size unpacks here (Images.layer): sooner than a worker starts.
const INLINE_MAX = 2 ** 20;

const noPlatform = (ref, has) => new WebtuxError("no-matching-platform",
  `failed to pull and unpack image "${ref.name}": no match for platform in manifest: not found (the node runs ${PLATFORM.os}/${PLATFORM.architecture} images, ${has})`);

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
  return { domain, repository: rest, reference: digest || tag, name };
}

/**
 * The mirrors by the domain of their registry; a string is the one of docker.io (mirrorOf).
 * @returns {Record<string, string | {url: string, headers?: object}>}
 */
export function mirrorsOf(registry) {
  return typeof registry === "string" ? { "docker.io": registry } : registry ?? {};
}

/**
 * The mirror of a registry.
 * @param {string | Record<string, string | {url: string, headers?: object}>} [registry] a mirror per
 *   registry (docker.io, ghcr.io, ...); a string is the one of docker.io
 * @param {string} domain
 */
export function mirrorOf(registry, domain) {
  const mirrors = mirrorsOf(registry);
  return Object.hasOwn(mirrors, domain) ? mirrors[domain] : undefined;
}

// Registries that have the same images, with the same digests, as another one:
// the copy of Docker's official images on Amazon ECR Public, the cache of
// Docker Hub at Google, and the name that Kyverno has for ghcr.io.
const COPIES = {
  "public.ecr.aws": { domain: "docker.io", prefix: "docker/" },
  "mirror.gcr.io": { domain: "docker.io", prefix: "" },
  "reg.kyverno.io": { domain: "ghcr.io", prefix: "" },
};

/**
 * The mirror for an image: the one of its registry, or of another registry that has the same image.
 * @param {string | Record<string, string | {url: string, headers?: object}>} [registry] as for mirrorOf
 * @param {{domain: string, repository: string}} ref
 * @returns {string | {url: string, headers?: object, repository?: string} | undefined}
 */
export function mirrorFor(registry, { domain, repository }) {
  const mirror = mirrorOf(registry, domain), copy = COPIES[domain];
  if (mirror || !copy || !repository.startsWith(copy.prefix)) return mirror;
  const other = mirrorOf(registry, copy.domain);
  return other && { ...(typeof other === "string" ? { url: other } : other), repository: repository.slice(copy.prefix.length) };
}

/**
 * The URL and the headers for the requests to a mirror. fetch() refuses a URL with a login
 * (https://user:password@host), so the login becomes a header. The browser drops that header when
 * a redirect leads to another origin.
 * @param {string | {url: string, headers?: object, repository?: string}} mirror
 * @returns {{url: string, headers?: object, repository?: string}}
 */
export function mirrorEndpoint(mirror) {
  const { url, headers, ...rest } = typeof mirror === "string" ? { url: mirror } : mirror;
  const m = url.match(/^(https?:\/\/)([^/?#]*)@/i);
  if (!m) return { url, headers, ...rest };
  const [user, ...password] = m[2].split(":");
  const login = new TextEncoder().encode(`${decodeURIComponent(user)}:${decodeURIComponent(password.join(":"))}`);
  return { url: m[1] + url.slice(m[0].length), headers: { Authorization: `Basic ${btoa(String.fromCharCode(...login))}`, ...headers }, ...rest };
}

// Where to pull an image from: the mirror, or the registry itself (direct) when it has none.
function endpointOf(mirror, { domain, name }) {
  if (mirror) return mirrorEndpoint(mirror);
  // Docker Hub is known to send no CORS headers: the request would only fail with less to say
  if (domain === "docker.io") {
    throw new WebtuxError("registry-unreachable", `failed to resolve reference "${name}": the page has no registry mirror for docker.io, which sends no CORS headers`);
  }
  // as containerd: a registry on this machine has no TLS
  return { url: `${/^(localhost|127\.0\.0\.1)(:|$)/.test(domain) ? "http" : "https"}://${domain}`, direct: true };
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(bytes) {
  return "sha256:" + hex(await crypto.subtle.digest("SHA-256", bytes));
}

// checked streams the blob of a layer from open() and hashes it on the way. verify()
// throws once the stream ended when the digest is wrong. size is the one
// of the descriptor in the manifest. onBytes(at) hears how much came so far.
function checked(digest, size, open, onBytes) {
  // in memory and crypto.subtle, or streamed through sha256.mjs
  let buf = crypto.subtle && size > 0 && size <= SUBTLE_HASH_MAX ? new Uint8Array(size) : null;
  let hash = buf ? null : new SHA256();
  let at = 0;
  let got = "";
  const fetchLayer = async () => {
    // A broken connection fails the stream with a WebtuxError, so that the
    // pull does not report it as an unpack error.
    const body = (await open()).getReader();
    return new ReadableStream({
      pull: async (c) => {
        let chunk;
        try {
          chunk = await body.read();
        } catch (e) {
          throw new WebtuxError("registry-unreachable", `failed to copy: read ${digest}: ${e.message}`);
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
        onBytes?.(at);
        c.enqueue(chunk.value);
      },
      cancel: (why) => body.cancel(why),
    });
  };
  const verify = () => {
    if (got !== digest) throw new WebtuxError("digest-mismatch", `failed commit on ref "layer-${digest}": unexpected commit digest ${got}, expected ${digest}`);
  };
  return { fetch: fetchLayer, verify };
}

// Pull fetches the manifests and blobs of one image, the config through the
// Cache Storage. endpoint ({url, headers, repository}) is set before anything asks the
// registry.
class Pull {
  constructor(cacheName, ref) {
    this.name = cacheName;
    this.endpoint = null;
    this.ref = ref;
    this.cache = cacheName && globalThis.caches ? caches.open(cacheName).catch(() => null) : Promise.resolve(null);
  }

  get(path, headers, base, signal) {
    const { url, headers: more, repository = this.ref.repository } = this.endpoint;
    // The HTTP cache of Chromium does one request after the other for the same URL, also when each
    // asks for another range: a part would wait for the answers to all before it.
    const cache = headers?.Range ? "no-store" : "default";
    return fetch(`${(base ?? url).replace(/\/+$/, "")}/v2/${repository}/${path}`, { headers: { ...headers, ...more }, cache, signal });
  }

  tell(path, body, base) {
    const { url, headers, repository = this.ref.repository } = this.endpoint;
    return fetch(`${(base ?? url).replace(/\/+$/, "")}/v2/${repository}/${path}`, { method: "POST", headers, body, keepalive: true });
  }

  // The name in a message, as containerd writes it.
  notFound(what) { return new WebtuxError("image-not-found", `failed to resolve reference "${this.ref.name}": ${what}`); }

  // Why a request got no answer. The browser does not tell a page if it was the network or CORS.
  get unreachable() {
    return this.endpoint.direct ? `the page has no registry mirror for ${this.ref.domain}, and it is unreachable or sends no CORS headers` : "registry mirror unreachable";
  }

  refused(r, what) {
    const code = r.status === 401 || r.status === 403 ? "registry-denied" : "registry-unreachable";
    return new WebtuxError(code, `${what} ${r.url}: ${r.status} ${r.statusText}`);
  }

  async manifest(reference, types) {
    const r = await this.get(`manifests/${reference}`, { Accept: types.join(",") }).catch((e) => {
      throw new WebtuxError("registry-unreachable", `failed to resolve reference "${this.ref.name}": ${e.message} (${this.unreachable})`);
    });
    if (r.status === 404) throw this.notFound(`${this.ref.name}: not found`);
    if (!r.ok) throw this.refused(r, `failed to resolve reference "${this.ref.name}": unexpected status from GET request to`);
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
    return new URL(`/${this.prefix}-refs/${encodeURIComponent(this.ref.name)}`, self.location.href).href;
  }

  // the URLs exist only in the Cache Storage
  get prefix() { return this.name.split("-")[0]; }

  blobURL(digest) {
    // registry-independent, so that a new mirror finds the old blobs
    return new URL(`/${this.prefix}-blobs/${digest}`, self.location.href).href;
  }

  layer(digest, size, onBytes) {
    return checked(digest, size, async () => {
      const r = await this.get(`blobs/${digest}`).catch((e) => {
        throw new WebtuxError("registry-unreachable", `failed to copy: httpReadSeeker: failed open: ${e.message} (${this.unreachable})`);
      });
      if (!r.ok) throw this.refused(r, "failed to copy: httpReadSeeker: failed open: unexpected status code");
      return r.body;
    }, onBytes);
  }

  // blob fetches a small blob (the config) through the Cache Storage.
  async blob(digest) {
    const c = await this.cache;
    const hit = c && (await c.match(this.blobURL(digest)));
    if (hit) return new Uint8Array(await hit.arrayBuffer());
    const r = await this.get(`blobs/${digest}`);
    if (!r.ok) throw this.refused(r, "failed to copy: httpReadSeeker: failed open: unexpected status code");
    const body = new Uint8Array(await r.arrayBuffer());
    if ((await sha256(body)) !== digest) throw new WebtuxError("digest-mismatch", `failed commit on ref "layer-${digest}": unexpected commit digest, expected ${digest}`);
    if (c) await c.put(this.blobURL(digest), new Response(body)).catch(() => {});
    return body;
  }
}

/**
 * The images of this browser. See openImages.
 */
export class Images {
  constructor(options) {
    this.options = options;
    this.cacheName = options.cache ?? `${options.directory ?? "webtux"}-images`;
    this.store = null; // layers.mjs, once it is open
    this.opening = null;
  }

  /** Opens the store of the layers ahead of the first pull. */
  open() {
    this.opening ??= openStore(this.options).then((s) => (this.store = s));
    return this.opening;
  }

  /**
   * The image as the last pull of this reference left it, or null when something of it is missing.
   * It never asks the network.
   * @param {string} image
   * @param {object} [o]
   * @param {boolean} [o.anyPlatform] see pull
   */
  async get(image, { anyPlatform } = {}) {
    const ref = parseRef(image), p = new Pull(this.cacheName, ref);
    // the store and the last resolution of the reference, at once
    const [hit] = await Promise.all([p.resolved(), this.open()]);
    return hit?.manifest?.layers ? this.#unpackImage(p, ref, hit.imageID, hit.manifest, { anyPlatform }) : null;
  }

  /**
   * Asks the registry what the reference is now and gets what is missing.
   * @param {string} image
   * @param {object} [o]
   * @param {() => void} [o.onDownload] called when something of the image is missing
   * @param {(loaded: number, total: number) => void} [o.onProgress] called while the missing layers
   *   download, with their compressed bytes. It leaves out the ones of `later` and those in `parts`
   * @param {(config: object) => number} [o.later] how many of the last layers the caller does not
   *   wait for. They download after the others: `late` has a promise for each, and `layers` and
   *   `size` leave them out
   * @param {boolean} [o.anyPlatform] only the files of the image matter, no program of it runs: an
   *   image that is not an index may be of another platform
   * @param {boolean} [o.parts] a layer may still be on its way: it has a `blob`, for a machine in
   *   this worker, and the store has it later. For a mirror with an index ("parts" of the endpoint)
   */
  async pull(image, { onDownload = () => {}, onProgress, later, anyPlatform, parts } = {}) {
    const ref = parseRef(image), p = new Pull(this.cacheName, ref);
    const { registry } = this.options;
    p.endpoint = endpointOf(typeof registry === "function" ? await registry(ref) : mirrorFor(registry, ref), ref);
    await this.open();
    return this.#fromRegistry(p, ref, onDownload, { onProgress, later, anyPlatform, parts });
  }

  /**
   * A layer from a file that the caller has, unpacked into the store unless it is there. It comes as in the
   * layers of an image that pull returns.
   * @param {string} digest the one of the file, which is its name in the store
   * @param {() => Promise<Blob>} file its tar, packed or not
   */
  async layer(digest, file) {
    await this.open();
    const { store } = this, l = { digest };
    await store.use(digest);
    let index = await store.index(digest);
    if (!index) {
      const blob = await file(), w = store.persistent && blob.size > INLINE_MAX ? this.options.spawnUnpacker?.() : null;
      await (w ? this.#inWorker(w, null, l, blob) : unpackFile(store, l, blob)).finally(() => w?.terminate());
      index = await store.index(digest);
    }
    return { id: digest, index };
  }

  // Resolves the reference at the registry and pulls what is missing.
  async #fromRegistry(p, ref, fetching, options) {
    let { digest, json: m } = await p.manifest(ref.reference, [...INDEX_TYPES, ...MANIFEST_TYPES]);
    const imageID = `${ref.domain}/${ref.repository}@${digest}`;
    let matched = false; // the manifest of linux/arm64 in an index
    if (m.manifests) {
      const d = m.manifests.find((x) => x.platform?.os === PLATFORM.os && x.platform?.architecture === PLATFORM.architecture);
      if (!d) throw noPlatform(ref, `${ref.name} has ${[...new Set(m.manifests.map((x) => x.platform && `${x.platform.os}/${x.platform.architecture}`).filter((x) => x && !x.startsWith("unknown")))].join(", ")}`);
      m = (await p.manifest(d.digest, MANIFEST_TYPES)).json;
      matched = true;
    } else if (m.config) {
      // a single-platform image: it must be linux/arm64 itself (#unpackImage)
    } else {
      throw new WebtuxError("no-matching-platform", `failed to pull and unpack image "${ref.name}": unsupported manifest`);
    }
    const img = await this.#unpackImage(p, ref, imageID, m, { ...options, fetching, matched });
    await p.remember(imageID, m);
    return img;
  }

  // Fetches and unpacks what is missing of the image with the manifest m.
  // Without fetching, it returns null if something is missing. matched tells
  // that an index chose m for linux/arm64.
  async #unpackImage(p, ref, imageID, m, { fetching, onProgress, matched = false, later, anyPlatform = false, parts = false } = {}) {
    const { store } = this, parallel = this.options.parallel ?? PULL_PARALLEL;
    await Promise.all(m.layers.map((l) => store.use(l.digest)));
    const indexes = await Promise.all(m.layers.map((l) => store.index(l.digest)));
    const present = (await p.cached(m.config.digest)) && indexes.every(Boolean);
    // Layers that the pod can use before they are there (parts.mjs). One worker loads them.
    const spawn = store.persistent && this.options.spawnUnpacker;
    const big = m.layers.map((l, i) => i).filter((i) => !indexes[i] && m.layers[i].size >= PARTS_MIN);
    const inParts = !present && fetching && parts && !later && spawn && p.endpoint?.parts && big.length > 0 && await this.#canParts();
    // The layer workers start while the config comes (~50 ms each). Not
    // for an image that is present: kubectl run of a :latest image asks the
    // registry on every start, and the workers would only cost CPU.
    let pool = null;
    if (!present) {
      if (!fetching) return null;
      fetching();
      pool = Array.from({ length: Math.min(parallel, indexes.filter((x) => !x).length) }, () => spawn && !inParts ? spawn() : null);
    }
    const config = p.blob(m.config.digest).then((b) => {
      const c = JSON.parse(new TextDecoder().decode(b));
      if (!anyPlatform && c.architecture && c.architecture !== PLATFORM.architecture) {
        throw noPlatform(ref, `this one is ${c.os}/${c.architecture}`);
      }
      return c;
    });
    config.catch(() => {});
    // A manifest that an index chose for linux/arm64 has its layers for it:
    // they download while the config comes, a round trip to the mirror less.
    // Else the config must tell first.
    if (!matched || later) await config;
    const first = m.layers.length - (later ? later((await config).config || {}) : 0); // of the late ones
    const missing = m.layers.map((l, i) => i).filter((i) => !indexes[i]);
    const n = Math.min(parallel, missing.length);
    const workers = pool ? pool.slice(0, n) : [];
    for (const w of pool?.slice(n) ?? []) w?.terminate();
    // Up to `parallel` layers download and unpack at once, as containerd
    // does (max_concurrent_downloads = 3). It saves the round trips and the
    // time the mirror needs to fetch a blob from Docker Hub. The order of the
    // layers matters only for the root file system, not for the download.
    // Each of them unpacks in a worker of its own (see spawnUnpacker).
    let next = 0, failed = false;
    const blobs = []; // of the layers that come in parts
    const waited = missing.filter((i) => i < first && !(inParts && big.includes(i))), total = waited.reduce((n, i) => n + m.layers[i].size, 0);
    const got = new Map(); // layer -> bytes; a layer that starts again counts from 0
    const onBytes = (i) => onProgress && waited.includes(i) ? (n) => {
      got.set(i, Math.min(n, m.layers[i].size));
      onProgress([...got.values()].reduce((a, b) => a + b, 0), total);
    } : undefined;
    const coming = inParts ? this.#loadParts(p, big.map((i) => m.layers[i]), big.map((i) => config.then((c) => c.rootfs?.diff_ids?.[i])), spawn()) : new Map();
    const layer = (i) => ({ id: m.layers[i].digest, index: indexes[i], blob: blobs[i] });
    const late = m.layers.slice(first).map(() => Promise.withResolvers());
    for (const l of late) l.promise.catch(() => {});
    // the missing layers before end, in their order
    const take = (end, by) => Promise.all(by.map(async (w) => {
      while (!failed && next < missing.length && missing[next] < end) {
        const i = missing[next++];
        try {
          const part = await coming.get(m.layers[i].digest);
          if (part) { indexes[i] = part.index; blobs[i] = part.blob; continue; }
          if (inParts && big.includes(i) && !await store.index(m.layers[i].digest)) { w ??= spawn(); workers.push(w); }
          await (w && !w.broken ? this.#inWorker(w, p, m.layers[i], undefined, onBytes(i)) : unpackLayer(store, p, m.layers[i], onBytes(i)));
          indexes[i] = await store.index(m.layers[i].digest);
          if (!indexes[i]) throw new Error(`layer ${m.layers[i].digest} is gone`);
          late[i - first]?.resolve(layer(i));
        } catch (e) {
          failed = true; // start no more layers, the pull fails anyway
          throw e;
        }
      }
    }));
    const end = () => { for (const w of workers) w?.terminate(); };
    try {
      await Promise.all([config.catch((e) => { failed = true; throw e; }), take(first, workers)]);
    } catch (e) {
      end();
      throw e;
    }
    late.forEach((l, i) => { if (indexes[first + i]) l.resolve(layer(first + i)); });
    // one after the other: the first one is wanted first, and they share the link
    take(m.layers.length, workers.slice(0, 1)).catch((e) => { for (const l of late) l.reject(e); }).finally(end);
    const layers = m.layers.slice(0, first);
    const size = layers.reduce((n, l) => n + (l.size || 0), 0) + (m.config.size || 0);
    return { id: m.config.digest, name: ref.name, digest: imageID, present, size, config: (await config).config || {}, layers: layers.map((l, i) => layer(i)), late: late.map((l) => l.promise) };
  }

  #canParts() {
    this.parts ??= partsSupported(this.store.dir);
    return this.parts;
  }

  // Starts a loader in the worker w (unpackLayerFor). It returns a promise per layer: its index and
  // blob, or null when it comes as a whole.
  #loadParts(p, layers, diffIDs, w) {
    const active = (this.active ??= new Map()), pace = (this.pace ??= { last: 0, waiting: 0 }), out = new Map(), mine = [];
    for (const [i, { digest }] of layers.entries()) {
      // another image of the pod has the layer too
      if (!active.has(digest)) {
        const part = partBlob(this.store, digest, pace);
        active.set(digest, part);
        part.then((l) => l && tellFirst(l.blob, (list) => p.tell(`index/${digest}/first`, list, p.endpoint.parts))).catch(() => {});
        mine.push(i);
      }
      out.set(digest, active.get(digest));
    }
    if (!mine.length) { w.terminate(); return out; }
    // the worker did not start, crashed or failed: a loader here
    w.onerror = () => {
      w.onerror = w.onmessage = null;
      w.terminate();
      loadParts(this.store, p, mine.map((i) => layers[i].digest), Promise.all(mine.map((i) => diffIDs[i])))
        .catch((e) => console.warn(`the layers of ${p.ref.name} in parts: ${e?.message || e}`));
    };
    w.onmessage = ({ data }) => { if (data.error) w.onerror(); else w.terminate(); };
    w.postMessage({ endpoint: p.endpoint, image: p.ref.name, parts: mine.map((i) => layers[i].digest) });
    Promise.all(mine.map((i) => diffIDs[i])).then((ids) => w.postMessage({ diffIDs: ids }), () => {});
    return out;
  }

  // Unpacks the layer l in the worker w, or here if w fails (a browser that
  // does not start it, for example). It comes from the registry (p), or from a file.
  #inWorker(w, p, l, file, onBytes) {
    return new Promise((resolve, reject) => {
      w.onmessage = ({ data }) => {
        if (data.bytes !== undefined) onBytes?.(data.bytes);
        else if (data.error) reject(unpackError(data.error));
        else resolve();
      };
      w.onerror = () => {
        w.onerror = w.onmessage = null;
        (file ? unpackFile(this.store, l, file) : unpackLayer(this.store, p, l, onBytes)).then(resolve, reject);
      };
      w.postMessage({ endpoint: p?.endpoint, image: p?.ref.name, layer: { digest: l.digest, size: l.size, mediaType: l.mediaType }, file, progress: !!onBytes });
    });
  }
}

/**
 * The images of this browser.
 * @param {object} options
 * @param {string | Record<string, string | {url: string, headers?: object}> | ((ref: object) => string | {url: string, headers?: object} | undefined | Promise)} [options.registry]
 *   the mirrors (mirrorFor), or a function that returns the one of an image and may throw. An
 *   image of a registry without a mirror comes from there directly
 * @param {string} [options.directory] of the layers in OPFS (default "webtux")
 * @param {string} [options.cache] of the configs in the Cache Storage
 * @param {number} [options.parallel] layers that download at once (default 3)
 * @param {Function} [options.zstd] unpacks layers with zstd (openStore of layers.mjs)
 * @param {() => object | null} [options.spawnUnpacker] makes a worker (or a port with
 *   onmessage, onerror, postMessage and terminate) that calls unpackLayerFor for each message. Without
 *   it, the layers unpack in this thread one after the other: the browser unpacks gzip on the
 *   thread that reads the stream, and hashing, writing to OPFS and the index of the tar run there
 *   too. A pull of nginx from a local mirror takes ~1.1 s of that thread.
 */
export const openImages = (options = {}) => new Images(options);

function loadParts(store, p, digests, diffIDs) {
  const loader = new Loader(store, (kind, path, range, signal) =>
    p.get(`${kind}/${path}`, range && { Range: range }, kind === "index" ? p.endpoint.parts : undefined, signal));
  const layers = digests.map((d, i) => loader.load(d, diffIDs.then((ids) => ids[i])));
  void Promise.allSettled(layers).then(() => loader.close());
  return Promise.all(layers);
}

// unpackLayer fetches a layer, checks its digest and unpacks it into the
// image store.
async function unpackLayer(store, p, l, onBytes) {
  const done = p.endpoint.parts && l.size >= PARTS_MIN ? linkBusy(store) : () => {};
  try { await unpack(store, l, () => p.layer(l.digest, l.size, onBytes)); } finally { done(); }
}
const unpackFile = (store, l, file) => unpack(store, l, () => checked(l.digest, file.size, async () => file.stream()));
async function unpack(store, l, source, last = false) {
  const { fetch, verify } = source();
  try {
    await store.add(l.digest, fetch, verify, l.mediaType);
  } catch (e) {
    if (e instanceof WebtuxError) throw e;
    const full = e?.name === "QuotaExceededError";
    if (full && !last && await store.makeRoom()) return unpack(store, l, source, true);
    throw new WebtuxError(full ? "no-space" : "bad-layer",
      `failed to extract layer ${l.digest}: write /var/lib/containerd/io.containerd.snapshotter.v1.overlayfs: ${full ? "no space left on device" : e?.message || String(e)}`);
  }
}

const diffIDsOf = new WeakMap(); // port of a loader -> takes the digests of the unpacked layers

/**
 * The side of a worker of spawnUnpacker: unpacks the layer of one message and answers it, or loads
 * layers in parts (parts.mjs).
 * @param {{postMessage(m: object): void}} port
 * @param {object} m
 * @param {object} options directory and zstd, as for openImages
 */
export async function unpackLayerFor(port, m, options) {
  if (m.diffIDs) { diffIDsOf.get(port)(m.diffIDs); return; }
  try {
    if (m.file) {
      await unpackFile(await openStore(options), m.layer, m.file);
      port.postMessage({});
      return;
    }
    const p = new Pull("", parseRef(m.image));
    p.endpoint = m.endpoint;
    if (m.parts) {
      const diffIDs = new Promise((resolve) => diffIDsOf.set(port, resolve));
      await loadParts(await openStore(options), p, m.parts, diffIDs);
      port.postMessage({ done: true });
      return;
    }
    let told = 0;
    const onBytes = m.progress ? (bytes) => {
      const now = Date.now();
      if (now - told < PROGRESS_MS && bytes < m.layer.size) return;
      told = now;
      port.postMessage({ bytes });
    } : undefined;
    await unpackLayer(await openStore(options), p, m.layer, onBytes);
    port.postMessage({});
  } catch (e) {
    port.postMessage({ error: packError(e instanceof WebtuxError ? e : new Error(`failed to pull and unpack image "${m.image}": ${e?.message || e}`)) });
  }
}
