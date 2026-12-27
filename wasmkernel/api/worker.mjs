// The worker of a machine for a page that uses index.mjs: serve() answers its calls. An embedder
// with code of its own beside the kernel (tabernetes: web/src/vmworker.js) uses machine.mjs
// directly, or passes options here.
//
// Calls come as {id, op, ...} and get {id, result} or {id, error}; what happens in the machine
// comes as {event, ...}. Bytes do not go this way: they have ports (channel.mjs).
//
// No Node.js API in here.
import { compileFor } from "../host/ahead.mjs";
import { openConnection, serveConnection, serveProcess } from "./channel.mjs";
import { packError, WebtuxError } from "./errors.mjs";
import { openImages, unpackLayerFor } from "./images.mjs";
import { openData, openIndex, useLock } from "./layers.mjs";
import { Machine, exercise } from "./machine.mjs";

const ip4 = (s) => s.split(".").reduce((n, b) => n * 256 + Number(b), 0);
function range(cidr) {
  const [ip, bits = "32"] = cidr.split("/"), size = 2 ** (32 - Number(bits)), first = Math.floor(ip4(ip) / size);
  return (a) => Math.floor(ip4(a) / size) === first;
}

// A layer of an image from another thread: its files are opened here, so no data of them crosses
// a thread. The lock keeps the store from deleting it while this worker lives.
async function openLayer(l) {
  if (l.store && navigator.locks) {
    await new Promise((granted) => navigator.locks.request(useLock(l.store, l.id), { mode: "shared" }, () => { granted(); return new Promise(() => {}); }));
  }
  const size = l.data instanceof Uint8Array ? l.data.length : l.data instanceof Blob ? l.data.size : (await l.data.getFile()).size;
  const [index, blob] = await Promise.all([openIndex(l.index, size), openData(l.data)]);
  if (!index) throw new WebtuxError("bad-layer", `the index of the layer ${l.id ?? ""} does not fit its data`);
  return { index, blob };
}

const openImage = async ({ config, layers }) => ({ config, layers: await Promise.all(layers.map(openLayer)) });

// Accepts a connection that the machine opened once the one at the port is there (the end of a
// serveConnection, mostly of another machine), and takes the bytes from one to the other.
async function join(conn, port) {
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
  const pump = async (from, to) => {
    for (let c; (c = await from.readable.read());) await to.writable.write(c, { transfer: true });
    await to.writable.end();
  };
  for (const [x, y] of [[a, b], [b, a]]) pump(x, y).catch(() => { x.abort(); y.abort(); });
}

/**
 * Answers the calls of index.mjs at the other end.
 * @param {object} [options]
 * @param {Record<string, {open(name: string): Promise<{data: object, index: object[]}>}>} [options.volumes]
 *   stores for volumes, by the name in `store` of a volume: open() resolves with the three files
 *   of the volume (volume.mjs)
 * @param {(to: {ip: string, port: number}) => ((conn: import("../host/tcpip.mjs").TCPConnection) => void) | "refuse" | "drop" | undefined} [options.onConnect]
 *   takes TCP connections of the machine here, before the routes of the page do. The function that
 *   it returns gets the connection and calls its accept() or reset()
 * @param {object} [options.images] options for openImages; the page adds registry and directory
 */
export function serve(options = {}) {
  let machine = null, images = null, warming = null, routes = [], egress = true, asks = 0;
  const containers = [], answers = new Map();
  const post = (m, transfer = []) => self.postMessage(m, transfer);

  // asks the page something
  const ask = (m, transfer) => new Promise((resolve) => { answers.set(++asks, resolve); post({ ...m, ask: asks }, transfer); });

  const network = ({ ip, gateway, routes: r = [], egress: e = true, dns }) => {
    const net = machine.network;
    machine.configure({ ip, gateway });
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
    async boot({ modules, memory, warm, compilers }) {
      const spawnCompiler = () => {
        const port = compilers.pop();
        return port && Object.assign(port, { terminate: () => port.close() });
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
    async configure({ hostname, files, storage, sharePID, sysctls, volumes, network: n }) {
      const vols = {};
      for (const [name, v] of Object.entries(volumes ?? {})) {
        const store = v.store && options.volumes?.[v.store];
        if (v.store && !store) throw new WebtuxError("invalid-options", `the worker has no volume store ${v.store}`);
        vols[name] = store ? { ...v, store } : v.image ? { image: await openImage(v.image) } : v;
      }
      machine.configure({ hostname, files, storage, sharePID, sysctls, volumes: vols });
      if (n) network(n);
      await machine.openVolumes();
    },
    async create({ options: o }) {
      warming?.stop();
      return containers.push(machine.create({ ...o, image: await openImage(o.image) })) - 1;
    },
    async start({ container, port }) { serveProcess(port, await containers[container].start()); },
    async exec({ container, command, options: o, port }) { serveProcess(port, await containers[container].exec(command, o)); },
    async connect({ port, from, channel }) { serveConnection(channel, machine.connect(port, from)); },
    egress({ allowed }) { egress = allowed; },
    sync: () => machine.sync(),
    stats: () => machine.stats(),
    memory: ({ bytes }) => machine.setMemory(bytes),
    close: () => machine.close(),
    // ---- images: the page has a worker of its own for them (openImageStore) ----
    images({ directory, registry, parallel }) {
      images = openImages({ ...options.images, directory, parallel, spawnUnpacker: layerWorker,
        registry: registry === true ? (ref) => ask({ event: "registry", ref }).then((a) => { if (a?.error) throw new WebtuxError("registry-denied", a.error); return a; }) : registry });
      return images.open().then(() => {});
    },
    get: async ({ image }) => handles(await images.get(image)),
    pull: async ({ image }) => handles(await images.pull(image)),
    async prune() { return (await images.open()).gc(); },
  };

  // An image for other threads: files instead of open ones.
  async function handles(img) {
    if (!img) return null;
    const store = await images.open();
    const layers = await Promise.all(img.layers.map(async ({ id }) => ({ id, ...(await store.files(id)), store: store.persistent ? store.name : undefined })));
    return { ...img, layers };
  }

  // The page starts the workers that unpack layers: a worker that a worker starts can freeze the
  // outer one for good in Firefox (seen in 162).
  const unpackers = new Map();
  let unpacker = 0;
  function layerWorker() {
    const { port1, port2 } = new MessageChannel(), id = ++unpacker;
    const w = {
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
      m.unpack.onmessage = ({ data }) => unpackLayerFor(m.unpack, data, { ...options.images, directory: m.directory });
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
      post({ id: m.id, result: await ops[m.op](m) });
    } catch (e) {
      post({ id: m.id, error: packError(e) });
    }
  };
}
