// Images: pulls the linux/arm64 variant of an image from a registry and unpacks the layers into
// the store of the browser (layers.ts). Optional: the machine (machine.ts) takes layers from
// anywhere. It runs in a dedicated worker, best in the one of the kernel: what it returns is open
// there already.
//
// No registry of the big ones sends CORS headers, so there is no default: the embedder names a
// mirror per registry that does. The messages of the errors are the ones of containerd.
//
// No Node.js API in here.
import { WebtuxError, packError, unpackError } from "./errors.ts";
import { openStore } from "./layers.ts";
import { fetchFromExtension } from "./fromextension.ts";
import { NoPort, fetchOver } from "./overport.ts";
import { linkBusy, Loader, PARTS_MIN, partBlob, partsSupported, tellFirst } from "./parts.ts";
import { SHA256 } from "./sha256.ts";
import type { LayerBlob } from "../host/tabfs.ts";
import type { LayerIndex, OPFSStore, Store, Unzstd } from "./layers.ts";
import type { Pace } from "./parts.ts";
import type { ImageConfig, ImageRef } from "./public.ts";

/** A mirror. repository: of the image there, if it has another name. parts: the URL of the index service for parts of layers, which gets the headers of the mirror unless it has its own (partsHeaders, or a login in its URL). connect: in place of fetch(), opens a port to it for one request (overport.ts), or null when there is none. extension: the port goes to a browser extension (fromextension.ts), which knows the registry by this name. */
export interface MirrorEndpoint { url: string; headers?: Record<string, string>; repository?: string; parts?: string; partsHeaders?: Record<string, string>; connect?: () => Promise<MessagePort | null>; extension?: string }
export type Mirror = string | MirrorEndpoint;
/** A mirror per registry (docker.io, ghcr.io, ...); a string is the one of docker.io. */
export type Mirrors = string | Record<string, Mirror>;
/** What to ask for an image. Of several, the next one when one does not give it. undefined: the registry itself. */
export type MirrorChoice = Mirror | undefined | (Mirror | undefined)[];
/** Where an image comes from. direct: the registry itself, because it has no mirror. none: it cannot, for that reason. */
type Endpoint = MirrorEndpoint & { direct?: boolean; none?: string };

/** A layer or a config in a manifest. */
interface LayerDescriptor { digest: string; size: number; mediaType?: string }
/** A manifest of an image, or an index of them. */
interface Manifest {
  config: LayerDescriptor;
  layers: LayerDescriptor[];
  manifests?: { digest: string; platform?: { os: string; architecture: string } }[];
}
/** Hears how much of a layer came so far. */
type OnBytes = (bytes: number) => void;
/** A layer that is there in parts. */
interface Part { index: LayerIndex; blob: LayerBlob }

/** A layer of an image. blob: when it is still on its way (parts of pull). */
export interface ImageLayer { id: string; index: LayerIndex; blob?: LayerBlob }
/** An image in the store. */
export interface PulledImage {
  /** the digest of its config */
  id: string;
  name: string;
  /** what the reference is at the registry */
  digest: string;
  /** nothing had to be downloaded */
  present: boolean;
  /** bytes to download, compressed */
  size: number;
  config: ImageConfig;
  layers: ImageLayer[];
  /** the layers that `later` of pull left out */
  late: Promise<ImageLayer>[];
}
export interface PullOptions {
  onDownload?: () => void;
  onProgress?: (loaded: number, total: number) => void;
  later?: (config: ImageConfig) => number;
  anyPlatform?: boolean;
  parts?: boolean;
}
interface UnpackOptions extends Omit<PullOptions, "onDownload"> { fetching?: () => void; matched?: boolean }
/** A worker that calls unpackLayerFor for each message, or a port to one. broken: it did not start. */
export interface Unpacker {
  onmessage: ((e: any) => void) | null;
  onerror: ((e?: any) => void) | null;
  postMessage(message: any, transfer?: any): void;
  terminate(): void;
  broken?: boolean;
}
/** The options of openImages. */
export interface ImagesOptions {
  registry?: Mirrors | ((ref: ImageRef) => MirrorChoice | Promise<MirrorChoice>);
  directory?: string;
  cache?: string;
  parallel?: number;
  zstd?: Unzstd;
  spawnUnpacker?: () => Unpacker | null;
}


const PLATFORM = { os: "linux", architecture: "arm64" };
const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
// Layers that download at once, the default of containerd.
const PULL_PARALLEL = 3;
// A layer up to this size (compressed) is kept in memory while it streams
// in and hashed by crypto.subtle at the end, which is native and runs off
// the thread of the worker. Larger layers are hashed as they stream by, in
// JavaScript (sha256.ts). The JavaScript hash took ~400 ms of the ~1.3 s
// pull of nginx (64 MB in 7 layers) on the only thread that also unpacks.
const SUBTLE_HASH_MAX = 64 * 2 ** 20;
// How often a worker tells how much of its layer came.
const PROGRESS_MS = 100;
// A file up to this size unpacks here (Images.layer): sooner than a worker starts.
const INLINE_MAX = 2 ** 20;

const noPlatform = (ref: ImageRef, has: string) => new WebtuxError("no-matching-platform",
  `failed to pull and unpack image "${ref.name}": no match for platform in manifest: not found (the node runs ${PLATFORM.os}/${PLATFORM.architecture} images, ${has})`);

// parseRef normalizes an image reference as Docker does: nginx is
// docker.io/library/nginx:latest.
export function parseRef(image: string): ImageRef {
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
 */
export function mirrorsOf(registry: Mirrors | undefined): Record<string, Mirror> {
  return typeof registry === "string" ? { "docker.io": registry } : registry ?? {};
}

/**
 * The mirror of a registry.
 * @param registry a mirror per
 *   registry (docker.io, ghcr.io, ...); a string is the one of docker.io
 */
export function mirrorOf(registry: Mirrors | undefined, domain: string): Mirror | undefined {
  const mirrors = mirrorsOf(registry);
  return Object.hasOwn(mirrors, domain) ? mirrors[domain] : undefined;
}

// Registries that have the same images, with the same digests, as another one:
// the copy of Docker's official images on Amazon ECR Public, the cache of
// Docker Hub at Google, and the name that Kyverno has for ghcr.io.
const COPIES: Record<string, { domain: string; prefix: string }> = {
  "public.ecr.aws": { domain: "docker.io", prefix: "docker/" },
  "mirror.gcr.io": { domain: "docker.io", prefix: "" },
  "reg.kyverno.io": { domain: "ghcr.io", prefix: "" },
};

/** The registry that others are a copy of, and the name that the image has there; the image itself for all others. */
export function originalOf({ domain, repository }: Pick<ImageRef, "domain" | "repository">): Pick<ImageRef, "domain" | "repository"> {
  const copy = COPIES[domain];
  return copy && repository.startsWith(copy.prefix) ? { domain: copy.domain, repository: repository.slice(copy.prefix.length) } : { domain, repository };
}

/**
 * The mirror for an image: the one of its registry, or of another registry that has the same image.
 * @param registry as for mirrorOf
 */
export function mirrorFor(registry: Mirrors | undefined, ref: Pick<ImageRef, "domain" | "repository">): Mirror | undefined {
  const mirror = mirrorOf(registry, ref.domain), { domain, repository } = originalOf(ref);
  if (mirror || domain === ref.domain) return mirror;
  const other = mirrorOf(registry, domain);
  return other && { ...(typeof other === "string" ? { url: other } : other), repository };
}

/**
 * The URL and the headers for the requests to a mirror. fetch() refuses a URL with a login
 * (https://user:password@host), so the login becomes a header. The browser drops that header when
 * a redirect leads to another origin.
 */
export function mirrorEndpoint(mirror: Mirror): Endpoint {
  const { url: href, headers, parts: index, ...rest }: Endpoint = typeof mirror === "string" ? { url: mirror } : mirror;
  const [url, login] = splitLogin(href), [parts, partsLogin] = splitLogin(index ?? "");
  const endpoint: Endpoint = { url, headers: login ? { ...login, ...headers } : headers, ...rest };
  if (!parts) return endpoint;
  // the login in the URL of a mirror is for its server only
  const other = login && origin(parts) !== origin(url) ? headers ?? {} : undefined;
  const partsHeaders = partsLogin ? { ...partsLogin, ...rest.partsHeaders } : rest.partsHeaders ?? other;
  return { ...endpoint, parts, ...(partsHeaders && { partsHeaders }) };
}

const origin = (url: string) => url.match(/^https?:\/\/[^/?#]*/i)?.[0].toLowerCase();

// A URL without its login, and the login as a header.
function splitLogin(url: string): [string, { Authorization: string }?] {
  const m = url.match(/^(https?:\/\/)([^/?#]*)@/i);
  if (!m) return [url];
  const [user, ...password] = m[2].split(":");
  const login = new TextEncoder().encode(`${decodeURIComponent(user)}:${decodeURIComponent(password.join(":"))}`);
  return [m[1] + url.slice(m[0].length), { Authorization: `Basic ${btoa(String.fromCharCode(...login))}` }];
}

// Where to pull an image from: the mirror, or the registry itself (direct) when it has none.
function endpointOf(mirror: Mirror | undefined, { domain, name }: ImageRef): Endpoint {
  if (mirror) return mirrorEndpoint(mirror);
  // Docker Hub is known to send no CORS headers: the request would only fail with less to say
  if (domain === "docker.io") {
    return { url: "", direct: true, none: `failed to resolve reference "${name}": the page has no registry mirror for docker.io, which sends no CORS headers` };
  }
  // as containerd: a registry on this machine has no TLS
  return { url: `${/^(localhost|127\.0\.0\.1)(:|$)/.test(domain) ? "http" : "https"}://${domain}`, direct: true };
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(bytes: BufferSource) {
  return "sha256:" + hex(await crypto.subtle.digest("SHA-256", bytes));
}

// checked streams the blob of a layer from open() and hashes it on the way. verify()
// throws once the stream ended when the digest is wrong. size is the one
// of the descriptor in the manifest. onBytes(at) hears how much came so far.
function checked(digest: string, size: number, open: () => Promise<ReadableStream<Uint8Array>>, onBytes?: OnBytes) {
  // in memory and crypto.subtle, or streamed through sha256.ts
  let buf = crypto.subtle && size > 0 && size <= SUBTLE_HASH_MAX ? new Uint8Array(size) : null;
  let hash = buf ? null : new SHA256();
  let at = 0;
  let got = "";
  const fetchLayer = async () => {
    // A broken connection fails the stream with a WebtuxError, so that the
    // pull does not report it as an unpack error.
    const body = (await open()).getReader();
    return new ReadableStream<Uint8Array>({
      pull: async (c) => {
        let chunk;
        try {
          chunk = await body.read();
        } catch (e) {
          throw new WebtuxError("registry-unreachable", `failed to copy: read ${digest}: ${(e as Error).message}`);
        }
        if (chunk.done) {
          got = "sha256:" + (buf ? hex(await crypto.subtle.digest("SHA-256", buf.subarray(0, at))) : hash!.hex());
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
        else hash!.update(chunk.value);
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
// Cache Storage. endpoints ({url, headers, repository}) is set before anything asks the
// registry: when one does not give something, the next one is asked.
class Pull {
  declare name: string;
  declare endpoints: Endpoint[];
  declare index: Endpoint | undefined; // whose parts is the index, also when that endpoint gives no blobs
  declare ref: ImageRef;
  declare cache: Promise<Cache | null>;

  constructor(cacheName: string, ref: ImageRef) {
    this.name = cacheName;
    this.endpoints = [];
    this.ref = ref;
    this.cache = cacheName && globalThis.caches ? caches.open(cacheName).catch(() => null) : Promise.resolve(null);
  }

  get endpoint(): Endpoint | undefined { return this.endpoints[0]; }

  // The answer of the first endpoint that has one. The others before it are not asked again.
  // base: the index, which only its endpoint knows how to ask.
  async get(path: string, headers?: Record<string, string>, base?: string, signal?: AbortSignal): Promise<Response> {
    const failed = new Set<Endpoint>();
    let kept: (() => Response) | undefined; // how the first one failed that said something
    const endpoints = base ? [this.index!] : this.endpoints;
    for (const [i, e] of endpoints.entries()) {
      let end: () => Response;
      try {
        const r = await this.#ask(e, path, headers, base, signal);
        if (r.ok || r.status === 404 && path.startsWith("manifests/")) {
          this.endpoints = this.endpoints.filter((x) => !failed.has(x));
          return r;
        }
        end = () => r;
      } catch (error) {
        end = () => { throw error; };
        if (error instanceof NoPort && i < endpoints.length - 1) { failed.add(e); continue; }
      }
      failed.add(e);
      // A mirror says more than the registry itself, which only lacks CORS headers mostly.
      if (i === endpoints.length - 1) return e.direct && kept ? kept() : end();
      kept ??= end;
    }
    throw new Error("no registry");
  }

  async #ask(e: Endpoint, path: string, headers?: Record<string, string>, base?: string, signal?: AbortSignal) {
    if (e.none) throw new WebtuxError("registry-unreachable", e.none);
    const { url, headers: own, partsHeaders, repository = this.ref.repository, connect, extension } = e, more = base ? partsHeaders ?? own : own;
    try {
      if (connect && extension) return await fetchFromExtension(connect, extension, repository, path);
      if (connect) return await fetchOver(connect, `${url}/v2/${repository}/${path}`, { ...headers, ...more });
      // The HTTP cache of Chromium does one request after the other for the same URL, also when each
      // asks for another range: a part would wait for the answers to all before it.
      const cache = headers?.Range ? "no-store" : "default";
      return await fetch(`${(base ?? url).replace(/\/+$/, "")}/v2/${repository}/${path}`, { headers: { ...headers, ...more }, cache, signal });
    } catch (error) {
      if (signal?.aborted || error instanceof NoPort) throw error;
      // The browser does not tell a page if it was the network or CORS.
      const why = extension ? "the browser extension is the registry mirror"
        : connect ? "a connected node is the registry mirror"
        : e.direct ? `the page has no registry mirror for ${this.ref.domain}, and it is unreachable or sends no CORS headers` : "registry mirror unreachable";
      throw new Error(`${(error as Error).message} (${why})`, { cause: error });
    }
  }

  // Tells the index something.
  tell(path: string, body: string) {
    const { parts, headers, partsHeaders = headers, repository = this.ref.repository } = this.index!;
    return fetch(`${parts!.replace(/\/+$/, "")}/v2/${repository}/${path}`, { method: "POST", headers: partsHeaders, body, keepalive: true });
  }

  // The name in a message, as containerd writes it.
  notFound(what: string) { return new WebtuxError("image-not-found", `failed to resolve reference "${this.ref.name}": ${what}`); }

  refused(r: Response, what: string) {
    const code = r.status === 401 || r.status === 403 ? "registry-denied" : "registry-unreachable";
    return new WebtuxError(code, `${what} ${r.url}: ${r.status} ${r.statusText}`);
  }

  async manifest(reference: string, types: string[]): Promise<{ digest: string; json: Manifest }> {
    const r = await this.get(`manifests/${reference}`, { Accept: types.join(",") }).catch((e) => {
      throw e instanceof WebtuxError ? e : new WebtuxError("registry-unreachable", `failed to resolve reference "${this.ref.name}": ${e.message}`);
    });
    if (r.status === 404) throw this.notFound(`${this.ref.name}: not found`);
    if (!r.ok) throw this.refused(r, `failed to resolve reference "${this.ref.name}": unexpected status from GET request to`);
    const body = await r.arrayBuffer();
    // not the one of the header Docker-Content-Digest: a mirror could say anything there
    const digest = await sha256(body);
    if (reference.includes(":") && digest !== reference) throw new WebtuxError("digest-mismatch", `failed to resolve reference "${this.ref.name}": unexpected digest ${digest}, expected ${reference}`);
    return { digest, json: JSON.parse(new TextDecoder().decode(body)) };
  }

  // kept returns a small blob from the Cache Storage, or null.
  async kept(digest: string) {
    const c = await this.cache, hit = c && (await c.match(this.blobURL(digest)));
    return hit ? new Uint8Array(await hit.arrayBuffer()) : null;
  }

  // resolved returns what the last pull of this reference resolved it to:
  // the image ID and the manifest of the linux/arm64 variant, or null.
  async resolved(): Promise<{ imageID: string; manifest: Manifest } | null> {
    const c = await this.cache;
    const hit = c && (await c.match(this.refURL()).catch(() => null));
    return hit ? hit.json().catch(() => null) : null;
  }

  async remember(imageID: string, manifest: Manifest) {
    const c = await this.cache;
    if (c) await c.put(this.refURL(), new Response(JSON.stringify({ imageID, manifest }))).catch(() => {});
  }

  refURL() {
    return new URL(`/${this.prefix}-refs/${encodeURIComponent(this.ref.name)}`, self.location.href).href;
  }

  // the URLs exist only in the Cache Storage
  get prefix() { return this.name.split("-")[0]; }

  blobURL(digest: string) {
    // registry-independent, so that a new mirror finds the old blobs
    return new URL(`/${this.prefix}-blobs/${digest}`, self.location.href).href;
  }

  layer(digest: string, size: number, onBytes?: OnBytes) {
    return checked(digest, size, async () => {
      const r = await this.get(`blobs/${digest}`).catch((e) => {
        throw new WebtuxError("registry-unreachable", `failed to copy: httpReadSeeker: failed open: ${e.message}`);
      });
      if (!r.ok) throw this.refused(r, "failed to copy: httpReadSeeker: failed open: unexpected status code");
      return r.body!;
    }, onBytes);
  }

  // blob fetches a small blob (the config) and puts it into the Cache Storage.
  async blob(digest: string) {
    const c = await this.cache;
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
  declare options: ImagesOptions;
  declare cacheName: string;
  declare store: Store;
  declare opening: Promise<Store> | null;
  declare parts: Promise<boolean> | undefined;
  declare active: Map<string, Promise<Part | null>> | undefined;
  declare pace: Pace | undefined;

  constructor(options: ImagesOptions) {
    this.options = options;
    this.cacheName = options.cache ?? `${options.directory ?? "webtux"}-images`;
    this.store = null!; // layers.ts, once it is open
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
   * @param o.anyPlatform see pull
   */
  async get(image: string, { anyPlatform }: { anyPlatform?: boolean } = {}) {
    const ref = parseRef(image), p = new Pull(this.cacheName, ref);
    // the store and the last resolution of the reference, at once
    const [hit] = await Promise.all([p.resolved(), this.open()]);
    return hit?.manifest?.layers ? this.#unpackImage(p, ref, hit.imageID, hit.manifest, { anyPlatform }) : null;
  }

  /**
   * Asks the registry what the reference is now and gets what is missing.
   * @param o.onDownload called when something of the image is missing
   * @param o.onProgress called while the missing layers
   *   download, with their compressed bytes. It leaves out the ones of `later` and those in `parts`
   * @param o.later how many of the last layers the caller does not
   *   wait for. They download after the others: `late` has a promise for each, and `layers` and
   *   `size` leave them out
   * @param o.anyPlatform only the files of the image matter, no program of it runs: an
   *   image that is not an index may be of another platform
   * @param o.parts a layer may still be on its way: it has a `blob`, for a machine in
   *   this worker, and the store has it later. For a mirror with an index ("parts" of the endpoint)
   */
  async pull(image: string, { onDownload = () => {}, onProgress, later, anyPlatform, parts }: PullOptions = {}) {
    const ref = parseRef(image), p = new Pull(this.cacheName, ref);
    const { registry } = this.options;
    const choice = typeof registry === "function" ? await registry(ref) : mirrorFor(registry, ref);
    p.endpoints = (Array.isArray(choice) ? choice : [choice]).map((mirror) => endpointOf(mirror, ref));
    await this.open();
    return this.#fromRegistry(p, ref, onDownload, { onProgress, later, anyPlatform, parts }) as Promise<PulledImage>;
  }

  /**
   * A layer from a file that the caller has, unpacked into the store unless it is there. It comes as in the
   * layers of an image that pull returns.
   * @param digest the one of the file, which is its name in the store
   * @param file its tar, packed or not
   */
  async layer(digest: string, file: () => Promise<Blob>): Promise<ImageLayer> {
    await this.open();
    const { store } = this, l = { digest } as LayerDescriptor;
    await store.use(digest);
    let index = await store.index(digest);
    if (!index) {
      const blob = await file(), w = store.persistent && blob.size > INLINE_MAX ? this.options.spawnUnpacker?.() : null;
      await (w ? this.#inWorker(w, null, l, blob) : unpackFile(store, l, blob)).finally(() => w?.terminate());
      index = await store.index(digest);
    }
    return { id: digest, index: index! };
  }

  // Resolves the reference at the registry and pulls what is missing.
  async #fromRegistry(p: Pull, ref: ImageRef, fetching: () => void, options: Omit<PullOptions, "onDownload">) {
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
  async #unpackImage(p: Pull, ref: ImageRef, imageID: string, m: Manifest, { fetching, onProgress, matched = false, later, anyPlatform = false, parts = false }: UnpackOptions = {}): Promise<PulledImage | null> {
    const { store } = this, parallel = this.options.parallel ?? PULL_PARALLEL;
    await Promise.all(m.layers.map((l) => store.use(l.digest)));
    const [kept, ...indexes] = await Promise.all([p.kept(m.config.digest), ...m.layers.map((l) => store.index(l.digest))]);
    const present = !!kept && indexes.every(Boolean);
    // Layers that the pod can use before they are there (parts.ts). One worker loads them.
    const spawn = store.persistent && this.options.spawnUnpacker;
    const big = m.layers.map((l, i) => i).filter((i) => !indexes[i] && m.layers[i].size >= PARTS_MIN);
    const inParts = !present && fetching && parts && !later && spawn && p.endpoint?.parts && big.length > 0 && await this.#canParts();
    // The layer workers start while the config comes (~50 ms each). Not
    // for an image that is present: kubectl run of a :latest image asks the
    // registry on every start, and the workers would only cost CPU.
    let pool: (Unpacker | null)[] | null = null;
    if (!present) {
      if (!fetching) return null;
      fetching();
      pool = Array.from({ length: Math.min(parallel, indexes.filter((x) => !x).length) }, () => spawn && !inParts ? spawn() : null);
    }
    const config = Promise.resolve(kept ?? p.blob(m.config.digest)).then((b) => {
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
    // The layers in parts come last: a slot only waits for their index, which another worker asks for.
    if (inParts) missing.sort((a, b) => Number(big.includes(a)) - Number(big.includes(b)));
    const n = Math.min(parallel, missing.length);
    const workers = pool ? pool.slice(0, n) : [];
    for (const w of pool?.slice(n) ?? []) w?.terminate();
    // Up to `parallel` layers download and unpack at once, as containerd
    // does (max_concurrent_downloads = 3). It saves the round trips and the
    // time the mirror needs to fetch a blob from Docker Hub. The order of the
    // layers matters only for the root file system, not for the download.
    // Each of them unpacks in a worker of its own (see spawnUnpacker).
    let next = 0, failed = false;
    const blobs: LayerBlob[] = []; // of the layers that come in parts
    const waited = missing.filter((i) => i < first && !(inParts && big.includes(i))), total = waited.reduce((n, i) => n + m.layers[i].size, 0);
    const got = new Map<number, number>(); // layer -> bytes; a layer that starts again counts from 0
    const onBytes = (i: number): OnBytes | undefined => onProgress && waited.includes(i) ? (n) => {
      got.set(i, Math.min(n, m.layers[i].size));
      onProgress([...got.values()].reduce((a, b) => a + b, 0), total);
    } : undefined;
    const coming = inParts ? this.#loadParts(p, big.map((i) => m.layers[i]), big.map((i) => config.then((c) => c.rootfs?.diff_ids?.[i])), spawn()!) : new Map();
    const layer = (i: number): ImageLayer => ({ id: m.layers[i].digest, index: indexes[i]!, blob: blobs[i] });
    const late = m.layers.slice(first).map(() => Promise.withResolvers<ImageLayer>());
    for (const l of late) l.promise.catch(() => {});
    // the missing layers before end, in their order
    const take = (end: number, by: (Unpacker | null)[]) => Promise.all(by.map(async (w) => {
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
    this.parts ??= partsSupported((this.store as OPFSStore).dir);
    return this.parts;
  }

  // Starts a loader in the worker w (unpackLayerFor). It returns a promise per layer: its index and
  // blob, or null when it comes as a whole.
  #loadParts(p: Pull, layers: LayerDescriptor[], diffIDs: Promise<string | undefined>[], w: Unpacker) {
    const active = (this.active ??= new Map()), pace = (this.pace ??= { last: 0, waiting: 0 }), out = new Map<string, Promise<Part | null>>(), mine: number[] = [];
    // The blobs may come from the next mirrors too. A node has no parts, and a registry itself is asked only for a whole layer.
    const index = p.endpoint!, q = new Pull("", p.ref);
    q.index = index;
    q.endpoints = p.endpoints.filter((e) => !e.connect && !e.direct);
    for (const [i, { digest }] of layers.entries()) {
      // another image of the pod has the layer too
      if (!active.has(digest)) {
        const part = partBlob(this.store as OPFSStore, digest, pace);
        active.set(digest, part);
        part.then((l) => l && tellFirst(l.blob, (list) => q.tell(`index/${digest}/first`, list))).catch(() => {});
        mine.push(i);
      }
      out.set(digest, active.get(digest));
    }
    if (!mine.length) { w.terminate(); return out; }
    // the worker did not start, crashed or failed: a loader here
    w.onerror = () => {
      w.onerror = w.onmessage = null;
      w.terminate();
      loadParts(this.store as OPFSStore, q, mine.map((i) => layers[i].digest), Promise.all(mine.map((i) => diffIDs[i])))
        .catch((e) => console.warn(`the layers of ${p.ref.name} in parts: ${e?.message || e}`));
    };
    w.onmessage = ({ data }) => { if (data.error) w.onerror!(); else w.terminate(); };
    w.postMessage({ endpoints: q.endpoints, index, image: p.ref.name, parts: mine.map((i) => layers[i].digest) });
    Promise.all(mine.map((i) => diffIDs[i])).then((ids) => w.postMessage({ diffIDs: ids }), () => {});
    return out;
  }

  // Unpacks the layer l in the worker w, or here if w fails (a browser that
  // does not start it, for example). It comes from the registry (p), or from a file.
  #inWorker(w: Unpacker, p: Pull | null, l: LayerDescriptor, file?: Blob, onBytes?: OnBytes) {
    const sent = p?.endpoints ?? []; // p gets another list when one of them fails meanwhile
    return new Promise<void>((resolve, reject) => {
      w.onmessage = ({ data }) => {
        if (data.connect !== undefined) {
          void sent[data.connect].connect!().catch(() => null).then((port) => w.postMessage({ port }, port ? [port] : []));
        } else if (data.bytes !== undefined) onBytes?.(data.bytes);
        else if (data.error) reject(unpackError(data.error));
        else resolve();
      };
      w.onerror = () => {
        w.onerror = w.onmessage = null;
        (file ? unpackFile(this.store, l, file) : unpackLayer(this.store, p!, l, onBytes)).then(resolve, reject);
      };
      // a function cannot go there: the worker asks for a port (unpackLayerFor)
      const endpoints = p && sent.map((e) => (e.connect ? { ...e, connect: true } : e));
      w.postMessage({ endpoints, image: p?.ref.name, layer: { digest: l.digest, size: l.size, mediaType: l.mediaType }, file, progress: !!onBytes });
    });
  }
}

/**
 * The images of this browser.
 * @param options.registry
 *   the mirrors (mirrorFor), or a function that returns the one of an image and may throw. An
 *   image of a registry without a mirror comes from there directly
 * @param options.directory of the layers in OPFS (default "webtux")
 * @param options.cache of the configs in the Cache Storage
 * @param options.parallel layers that download at once (default 3)
 * @param options.zstd unpacks layers with zstd (openStore of layers.ts)
 * @param options.spawnUnpacker makes a worker (or a port with
 *   onmessage, onerror, postMessage and terminate) that calls unpackLayerFor for each message. Without
 *   it, the layers unpack in this thread one after the other: the browser unpacks gzip on the
 *   thread that reads the stream, and hashing, writing to OPFS and the index of the tar run there
 *   too. A pull of nginx from a local mirror takes ~1.1 s of that thread.
 */
export const openImages = (options: ImagesOptions = {}) => new Images(options);

function loadParts(store: OPFSStore, p: Pull, digests: string[], diffIDs: Promise<(string | undefined)[]>) {
  const loader = new Loader(store, (kind, path, range, signal) =>
    p.get(`${kind}/${path}`, (range && { Range: range }) as { Range: string } | undefined, kind === "index" ? p.index!.parts : undefined, signal));
  const layers = digests.map((d, i) => loader.load(d, diffIDs.then((ids) => ids[i])));
  void Promise.allSettled(layers).then(() => loader.close());
  return Promise.all(layers);
}

// unpackLayer fetches a layer, checks its digest and unpacks it into the
// image store.
async function unpackLayer(store: Store, p: Pull, l: LayerDescriptor, onBytes?: OnBytes) {
  const done = p.endpoint!.parts && l.size >= PARTS_MIN ? linkBusy(store as OPFSStore) : () => {};
  try { await unpack(store, l, () => p.layer(l.digest, l.size, onBytes)); } finally { done(); }
}
const unpackFile = (store: Store, l: LayerDescriptor, file: Blob) => unpack(store, l, () => checked(l.digest, file.size, async () => file.stream()));
async function unpack(store: Store, l: LayerDescriptor, source: () => ReturnType<typeof checked>, last = false): Promise<void> {
  const { fetch, verify } = source();
  try {
    await store.add(l.digest, fetch, verify, l.mediaType);
  } catch (e) {
    if (e instanceof WebtuxError) throw e;
    const full = (e as Error | undefined)?.name === "QuotaExceededError";
    if (full && !last && await store.makeRoom()) return unpack(store, l, source, true);
    throw new WebtuxError(full ? "no-space" : "bad-layer",
      `failed to extract layer ${l.digest}: write /var/lib/containerd/io.containerd.snapshotter.v1.overlayfs: ${full ? "no space left on device" : (e as Error | undefined)?.message || String(e)}`);
  }
}

const portOf = new WeakMap<object, (port: MessagePort | null) => void>(); // port of a layer -> takes the port for its next request
const diffIDsOf = new WeakMap<object, (ids: (string | undefined)[]) => void>(); // port of a loader -> takes the digests of the unpacked layers

/**
 * The side of a worker of spawnUnpacker: unpacks the layer of one message and answers it, or loads
 * layers in parts (parts.ts).
 * @param options directory and zstd, as for openImages
 */
export async function unpackLayerFor(port: { postMessage(message: object): void }, m: any, options: Pick<ImagesOptions, "directory" | "zstd">) {
  if (m.port !== undefined) { portOf.get(port)!(m.port); return; }
  if (m.diffIDs) { diffIDsOf.get(port)!(m.diffIDs); return; }
  try {
    if (m.file) {
      await unpackFile(await openStore(options), m.layer, m.file);
      port.postMessage({});
      return;
    }
    const p = new Pull("", parseRef(m.image));
    p.endpoints = m.endpoints.map((e: Endpoint, i: number) => (e.connect ? { ...e, connect: () => new Promise((resolve) => { portOf.set(port, resolve); port.postMessage({ connect: i }); }) } : e));
    if (m.parts) {
      p.index = m.index;
      const diffIDs = new Promise<(string | undefined)[]>((resolve) => diffIDsOf.set(port, resolve));
      await loadParts(await openStore(options) as OPFSStore, p, m.parts, diffIDs);
      port.postMessage({ done: true });
      return;
    }
    let told = 0;
    const onBytes = m.progress ? (bytes: number) => {
      const now = Date.now();
      if (now - told < PROGRESS_MS && bytes < m.layer.size) return;
      told = now;
      port.postMessage({ bytes });
    } : undefined;
    await unpackLayer(await openStore(options), p, m.layer, onBytes);
    port.postMessage({});
  } catch (e) {
    port.postMessage({ error: packError(e instanceof WebtuxError ? e : new Error(`failed to pull and unpack image "${m.image}": ${(e as Error | undefined)?.message || e}`)) });
  }
}
