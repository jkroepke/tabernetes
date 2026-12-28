// The worker of a machine for a page that uses index.ts: serve() answers its calls. An embedder
// with code of its own beside the kernel (tabernetes: ctab/podworker.ts) uses machine.ts
// directly, or passes options here.
//
// Calls come as {id, op, ...} and get {id, result} or {id, error}; what happens in the machine
// comes as {event, ...}. Bytes do not go this way: they have ports (channel.ts).
//
// No Node.js API in here.
import { compileFor } from "../host/ahead.ts";
import { openConnection, serveConnection, serveProcess } from "./channel.ts";
import { packError, WebtuxError } from "./errors.ts";
import { openImages, unpackLayerFor } from "./images.ts";
import { openData, openIndex, useLock } from "./layers.ts";
import { Machine, exercise } from "./machine.ts";
import type { LayerBlob } from "../host/tabfs.ts";
import type { CompilerPort } from "../host/types.ts";
import type { Images, PulledImage, Unpacker } from "./images.ts";
import type { MachineImage, MachineVolume } from "./machine.ts";
import type { Connection, ContainerOptions, Image, ImageRef, ImageStoreOptions, Layer, MachineOptions, Modules, ServeOptions, TerminalSize } from "./public.ts";
import type { TCPConnection } from "../host/tcpip.ts";

/** The options of a machine as index.ts posts them: its functions stay there, and dns says that there is one. */
type RemoteOptions = Omit<MachineOptions, "network" | "volumes"> & {
  volumes?: Record<string, Omit<MachineVolume, "store" | "image"> & { store?: string; image?: Image }>;
  network?: { ip: string; gateway: string; routes?: string[]; egress?: boolean; dns?: boolean };
};

const ip4 = (s: string) => s.split(".").reduce((n, b) => n * 256 + Number(b), 0);
function range(cidr: string) {
  const [ip, bits = "32"] = cidr.split("/"), size = 2 ** (32 - Number(bits)), first = Math.floor(ip4(ip) / size);
  return (a: string) => Math.floor(ip4(a) / size) === first;
}

// A layer of an image from another thread: its files are opened here, so no data of them crosses
// a thread. The lock keeps the store from deleting it while this worker lives.
async function openLayer(l: Layer): Promise<{ index: MachineImage["layers"][number]["index"]; blob: LayerBlob }> {
  if (l.store && navigator.locks) {
    await new Promise<void>((granted) => navigator.locks.request(useLock(l.store!, l.id), { mode: "shared" }, () => { granted(); return new Promise(() => {}); }));
  }
  const tar = l.data instanceof Uint8Array || l.data instanceof Blob ? l.data : await (l.data as FileSystemFileHandle).getFile();
  const [index, blob] = await Promise.all([openIndex(l.index, tar), openData(l.data)]);
  if (!index) throw new WebtuxError("bad-layer", `the index of the layer ${l.id ?? ""} does not fit its data`);
  return { index, blob };
}

const openImage = async ({ config, layers }: Image): Promise<MachineImage> => ({ config, layers: await Promise.all(layers.map(openLayer)) });

// Accepts a connection that the machine opened once the one at the port is there (the end of a
// serveConnection, mostly of another machine), and takes the bytes from one to the other.
async function join(conn: TCPConnection, port: MessagePort) {
  const b = openConnection(port);
  try {
    await b.opened;
  } catch {
    conn.reset();
    return;
  }
  conn.accept();
  const { port1, port2 } = new MessageChannel();
  serveConnection(port1, conn, true);
  const a = openConnection(port2);
  const pump = async (from: Connection, to: Connection) => {
    for (let c: Uint8Array | null; (c = await from.readable.read());) await to.writable.write(c as Uint8Array<ArrayBuffer>, { transfer: true });
    await to.writable.end();
  };
  for (const [x, y] of [[a, b], [b, a]]) pump(x, y).catch(() => { x.abort(); y.abort(); });
}

/**
 * Answers the calls of index.ts at the other end.
 * @param options.volumes
 *   stores for volumes, by the name in `store` of a volume: open() resolves with the three files
 *   of the volume (volume.ts)
 * @param options.onConnect
 *   takes TCP connections of the machine here, before the routes of the page do. The function that
 *   it returns gets the connection and calls its accept() or reset()
 * @param options.images options for openImages; the page adds registry and directory
 */
export function serve(options: ServeOptions = {}) {
  let machine: Machine | null = null, images: Images | null = null, warming: ReturnType<typeof exercise> | null = null, routes: ((ip: string) => boolean)[] = [], egress = true, asks = 0;
  const containers: ReturnType<Machine["create"]>[] = [], answers = new Map<number, (value: any) => void>();
  // @ts-expect-error: the postMessage of a window has other parameters
  const post = (m: object, transfer: Transferable[] = []) => self.postMessage(m, transfer);

  // asks the page something
  const ask = (m: object, transfer?: Transferable[]) => new Promise<any>((resolve) => { answers.set(++asks, resolve); post({ ...m, ask: asks }, transfer); });

  const network = ({ ip, gateway, routes: r = [], egress: e = true, dns }: NonNullable<RemoteOptions["network"]>) => {
    const net = machine!.network;
    machine!.configure({ ip, gateway });
    egress = e;
    routes = r.map((cidr) => range(cidr));
    net.claimTCP = (conn) => {
      const to = { ip: conn.ip.join("."), port: conn.port }, own = options.onConnect?.(to);
      const route = own ? -1 : routes.findIndex((has) => has(to.ip));
      if (!own && route < 0 && egress) return false;
      queueMicrotask(async () => {
        const how = typeof own === "function" ? own : own ?? (route < 0 ? "drop" : await ask({ event: "dial", route, to }));
        if (typeof how === "function") how(conn);
        else if (how instanceof MessagePort) void join(conn, how);
        else if (how === "drop") conn.drop();
        else conn.reset();
      });
      return true;
    };
    if (dns) net.resolveDNS = (query) => ask({ event: "dns", query }, [query.buffer]).then((a) => a ?? null);
  };

  const ops = {
    async boot({ modules, memory, warm, compilers }: { modules: Modules; memory?: number; warm?: boolean; compilers: MessagePort[] }) {
      const spawnCompiler = () => {
        const port = compilers.pop();
        return port && Object.assign(port as MessagePort & CompilerPort, { terminate: () => port.close() });
      };
      machine = new Machine({
        modules, memory, spawnCompiler,
        onConsole: (bytes) => post({ event: "log", bytes }),
        onFail: (message) => post({ event: "failed", message }),
      });
      machine.closed.then(() => {}, () => {});
      await machine.boot();
      // after the boot of the machine: it is the one that somebody waits for
      if (warm) warming = exercise(modules, memory, spawnCompiler);
    },
    async configure({ hostname, files, storage, sharePID, sysctls, volumes, network: n }: RemoteOptions) {
      const vols: Record<string, MachineVolume> = {};
      for (const [name, v] of Object.entries(volumes ?? {})) {
        const store = v.store && options.volumes?.[v.store];
        if (v.store && !store) throw new WebtuxError("invalid-options", `the worker has no volume store ${v.store}`);
        vols[name] = (store ? { ...v, store } : v.image ? { image: await openImage(v.image) } : v) as MachineVolume;
      }
      machine!.configure({ hostname, files, storage, sharePID, sysctls, volumes: vols });
      if (n) network(n);
      await machine!.openVolumes();
    },
    async create({ options: o }: { options: ContainerOptions }) {
      warming?.stop();
      return containers.push(machine!.create({ ...o, image: await openImage(o.image) })) - 1;
    },
    async start({ container, port }: { container: number; port: MessagePort }) { serveProcess(port, (await containers[container].start())!); },
    async exec({ container, command, options: o, port }: { container: number; command: string[]; options?: { tty?: boolean | TerminalSize; stdin?: boolean }; port: MessagePort }) { serveProcess(port, await containers[container].exec(command, o)); },
    async connect({ port, from, channel }: { port: number; from?: string; channel: MessagePort }) { serveConnection(channel, machine!.connect(port, from)); },
    egress({ allowed }: { allowed: boolean }) { egress = allowed; },
    sync: () => machine!.sync(),
    stats: () => machine!.stats(),
    memory: ({ bytes }: { bytes: number }) => machine!.setMemory(bytes),
    close: () => machine!.close(),
    // ---- images: the page has a worker of its own for them (openImageStore) ----
    images({ directory, registry, parallel }: { directory?: string; registry?: Exclude<ImageStoreOptions["registry"], (...args: never[]) => unknown> | true; parallel?: number }) {
      images = openImages({ ...options.images, directory, parallel, spawnUnpacker: layerWorker,
        registry: registry === true ? (ref: ImageRef) => ask({ event: "registry", ref }).then((a) => { if (a?.error) throw new WebtuxError("registry-denied", a.error); return a; }) : registry });
      return images.open().then(() => {});
    },
    get: async ({ image }: { image: string }) => handles(await images!.get(image)),
    pull: async ({ image }: { image: string }) => handles(await images!.pull(image)),
    async prune() { return (await images!.open()).gc(); },
  };

  // An image for other threads: files instead of open ones.
  async function handles(img: PulledImage | null) {
    if (!img) return null;
    const store = await images!.open();
    const layers = await Promise.all(img.layers.map(async ({ id }) => ({ id, ...(await store.files(id)), store: store.persistent ? store.name : undefined })));
    return { ...img, layers };
  }

  // The page starts the workers that unpack layers: a worker that a worker starts can freeze the
  // outer one for good in Firefox (seen in 162).
  const unpackers = new Map<number, Unpacker>();
  let unpacker = 0;
  function layerWorker() {
    const { port1, port2 } = new MessageChannel(), id = ++unpacker;
    const w: Unpacker = {
      onmessage: null, onerror: null, broken: false,
      postMessage: (m) => port1.postMessage(m),
      terminate() { unpackers.delete(id); port1.close(); post({ event: "unpackerEnd", unpacker: id }); },
    };
    port1.onmessage = (e) => w.onmessage?.(e);
    unpackers.set(id, w);
    post({ event: "unpacker", unpacker: id, port: port2 }, [port2]);
    return w;
  }

  self.onmessage = async ({ data: m }) => {
    if (m.answer !== undefined) {
      answers.get(m.answer)?.(m.value);
      answers.delete(m.answer);
      return;
    }
    if (m.unpack) {
      m.unpack.onmessage = ({ data }: MessageEvent) => unpackLayerFor(m.unpack, data, { ...options.images, directory: m.directory });
      return;
    }
    if (m.compile) {
      compileFor(m.compile);
      return;
    }
    if (m.unpackerFailed) {
      const w = unpackers.get(m.unpackerFailed);
      if (w) { w.broken = true; w.onerror?.(); }
      return;
    }
    if (!Object.hasOwn(ops, m.op)) return;
    try {
      post({ id: m.id, result: await ops[m.op as keyof typeof ops](m) });
    } catch (e) {
      post({ id: m.id, error: packError(e) });
    }
  };
}
