// SharedWorker: the control plane that all Tabernetes tabs of the page share
// (k8s/tabernetes/tabs.go). It lives as long as one of the tabs is open, so
// any tab may close, and a short time longer (extendedLifetime, tabs.ts), so
// that a reload finds it. The first tab hands over the binary it downloads, every
// tab joins as a node (tab-1, tab-2, ...). The shell, kubectl and the
// kubelet of every tab run here too, in a session of the tab
// (k8s/tabernetes/session.go, bridge.ts): a tab runs no Go itself.
import "./wasm_exec.js";
import { installFS } from "./fs.ts";
import { capture, CHUNK, pack, resume, trackFuncs, unpack, type Image } from "./hibernate.ts";
import { clusterState, dropHibernated, forget, loadHome, saveHibernated, saveHome, takeHibernated } from "./state.ts";
import { coldParts } from "./coldparts.ts";
import { instantiate, runGo } from "./wasm.ts";
import { unpackFrame } from "./zstd.ts";
import { serveTab } from "./bridge.ts";
import { nodePeer } from "../../ctab/links.ts";
import { layersFree } from "../../vm/api/layers.ts";
import { nodeConnected, nodeLost, nodeMoved } from "./nodepods.ts";
import { sayAllGone } from "./relay.ts";
import { clusterLock } from "./running.ts";
import type { ClusterState, GuestConfig } from "./tabs.ts";
import type { MemoryFS } from "./fs.ts";
import type { Forward, Go, GoExports, PartSink, PartSource, TabConfig } from "./types.ts";

declare const self: WorkerGlobalScope & { location: Location; onconnect: (e: MessageEvent) => void; close(): void };

/** The port of a tab, with what the worker knows about the tab. */
interface TabPort extends MessagePort {
  /** its node, then the guests that joined through it */
  nodes: string[];
  /** the docker nodes that it prepared (join) */
  joined: string[];
  /** of its session, and of the ones of guests, before they are opened */
  session?: MessagePort;
  guests?: MessagePort[];
  /** resolves once its pods have written back their volumes */
  stopped?: () => Promise<unknown> | undefined;
  /** called once the tab has ended its pods (poweroff) */
  podsEnded?: () => void;
  /** settles once joinTab has its session */
  opening?: Promise<void>;
}

const tabs = new Map<string, TabPort>(); // tab id -> MessagePort
// The ports of pages that are open without a cluster (leave). This worker lives as long as they do, also
// without a tab: it ends by itself then, after the time that a browser gives it when the last page
// closes (extendedLifetime in tabs.ts). They keep the name of the next worker.
const left = new Set<TabPort>();
const LEFT = 30000;
let unused: ReturnType<typeof setTimeout> | undefined;
// unusedSoon hibernates a moment later than after the last page: a component often comes back at once, and
// the compression would take 4 s of CPU for nothing.
function unusedSoon() {
  clearTimeout(unused);
  unused = setTimeout(() => {
    const saving = hibernate();
    unused = setTimeout(async () => {
      await saving;
      if (!tabs.size && !stopping) end("exited", "no tab is left", { next: crypto.randomUUID().slice(0, 8) });
    }, LEFT);
  }, 3000);
}
// The docker nodes from join: every tab connects to each of them over WebRTC
// (web/src/join.ts), and the node lives as long as one of these connections.
const peers = new Map<string, Set<string>>(); // node name -> Set of tab ids with a connected peer
const statusLines: string[] = [];
let binary: string | null = null; // the tab that hands over the binary, once
let feed: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | null = null; // the controller of the stream its chunks go to, while they arrive
let parts: (PartSink & PartSource) | null = null; // the rest of its code (coldparts.ts)
let state: ClusterState = "new"; // new, booting, ready, stopping, failed, exited
let started = false; // the control plane runs, or it did
// A page asks for this lock before it boots or joins (running.ts).
// down() gives it back: this control plane takes no more tabs.
let down: (() => void) | undefined;
void navigator.locks.request(clusterLock(self.location.href), { mode: "shared" }, () => new Promise<void>((r) => { down = r; }));
let failure = "";
let forgotten = false; // forget ran: no reload may find this cluster
let go: Go = null!; // the Go of wasm_exec.js that runs the control plane
let resolveReady!: () => void, rejectReady!: (e: Error) => void;
const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
ready.catch(() => {});

const broadcast = (msg: object) => { for (const port of tabs.values()) port.postMessage(msg); };

globalThis.tabernetesStatus = (text) => {
  statusLines.push(text);
  broadcast({ type: "status", text });
};
// The ports of kubectl port-forward (forwards.go): localhost is the one of
// this worker, so every tab links them.
let forwards: Forward[] = [];
globalThis.tabernetesForwards = (list) => {
  forwards = list;
  broadcast({ type: "forwards", list });
};
// The logs of the control plane: the console of this worker
// (chrome://inspect/#workers), and "logs" in the terminal of a tab.
const logs: string[] = [];
const crash: string[] = [];
let crashing = false;
// The files of /root from the last visit (state.ts): the shells of all tabs
// share them. A hibernated control plane brings its own.
let reading: ReturnType<typeof loadHome> | undefined;
const home = () => reading ??= loadHome();
let fsys: MemoryFS = null!; // the in-memory file system of Go (fs.ts)
const output = (fd: number, s: string) => {
  if (crashing || /^(panic:|fatal error:)/m.test(s)) {
    crashing = true;
    console.error(s);
    if (crash.length < 2000) crash.push(s);
  } else console.debug(s.replace(/\n$/, ""));
  // Expected in a single-threaded control plane: a controller found its
  // informer a few versions behind its own write and retries.
  if (s.includes("is not as new as written version")) return;
  logs.push(s);
  if (logs.length > 5000) logs.splice(0, logs.length - 5000);
};

// The cluster survives a reload: the control plane saves it (state.ts).
const saved = clusterState();
globalThis.tabernetesState = saved;
// The control plane of the last visit, hibernated when its last tab closed
// (hibernate.ts). It runs only in the binary it was taken from. The tab knows the build
// of the binary as soon as the download begins, and unpacks the image while it sends the binary.
type Resumable = Image<Uint8Array<ArrayBuffer>[]>;
let resolveBuild!: (id: string | undefined) => void;
const build = new Promise<string | undefined>((r) => { resolveBuild = r; }); // undefined: the tab did not say it
const taken = takeHibernated();
void taken.then((image) => { if (!image) void home(); });
const hibernated = Promise.all([taken, build]).then(async ([image, id]): Promise<Resumable | null> => {
  if (!image?.build || (id && image.build !== id)) return null;
  const blobs = Array.isArray(image.data) ? image.data : [image.data];
  const data = await (id === undefined ? Promise.all(blobs.map(unpack)) : unpackInTab(blobs));
  if (data.reduce((n, b) => n + b.length, 0) !== image.chunks.length * CHUNK) throw new Error("its memory is not complete");
  return { ...image, data };
}).catch((e) => {
  console.warn("tabernetes: the hibernated control plane:", e);
  return null;
});
// The tab has workers for it. What it does not unpack, because it closes for example, is
// unpacked here. That keeps this thread busy for ~0.4 s.
const pieces: { blob: Blob; resolve(b: Promise<Uint8Array<ArrayBuffer>> | Uint8Array<ArrayBuffer>): void }[] = [];
function unpackInTab(blobs: Blob[]) {
  const tab = tabs.get(binary!);
  if (!tab) return Promise.all(blobs.map(unpack));
  const all = blobs.map((blob, n) => new Promise<Uint8Array<ArrayBuffer>>((resolve) => { pieces[n] = { blob, resolve }; }));
  tab.postMessage({ type: "unpack", blobs });
  return Promise.all(all);
}
function unpacked(n: number, out?: Uint8Array<ArrayBuffer> | null) {
  const p = pieces[n];
  if (!p) return;
  delete pieces[n];
  // an unzstd.js of v3.3.0 from the cache of the browser makes nothing of a Blob, without an error
  p.resolve(out?.length ? out : unpack(p.blob));
}
let resumed = false; // this control plane was hibernated, it did not boot
// hibernation counts the hibernations that started: a tab that joins, or
// forget, makes a running one void. imaged: this worker saved an image.
let hibernation = 0, imaged = false;
let packing: AbortController | null = null; // the compression of its image
function voidHibernation() {
  hibernation++;
  packing?.abort();
}

// boot compiles the binary while the tab sends it, then starts the control plane.
async function boot(stream: ReadableStream<Uint8Array<ArrayBuffer>>) {
  state = "booting";
  try {
    fsys = installFS(output, { records: [], save: saveHome });
    go = new globalThis.Go();
    go.env = { HOME: "/root", USER: "root", PATH: "/usr/bin" };
    trackFuncs(go);
    // The tab sends the binary unpacked: a shared worker cannot start
    // workers, so it would unpack the zstd frames one after the other.
    let image: Resumable | null = null;
    const instance = await instantiate(stream, go, parts, async () => {
      image = await hibernated;
      if (image && image.build !== go.snapshot?.build) image = null;
      return !!image;
    });
    globalThis.tabernetesMemory = (instance.exports as GoExports).mem;
    // "uname -r" reads the release (TABERNETES_VERSION of the build).
    globalThis.tabernetesVersion = typeof TABERNETES_VERSION === "string" ? TABERNETES_VERSION : "dev";
    started = true;
    let running;
    if (image) {
      globalThis.tabernetesStatus(`resuming the control plane of your last visit (hibernated ${ago((image as Resumable).at)})`);
      resumed = true;
      delete globalThis.tabernetesSeed; // only a new cluster needs it
      running = resume(go, instance, image, fsys);
    } else {
      fsys.restore(await home());
      running = runGo(go, instance);
    }
    running.then(() => exited(""), (e: any) => exited(e?.message ?? String(e)));
    await globalThis.tabernetes.ready;
    if (state !== "booting") return; // it exited meanwhile
    // The kube-apiserver reaches the kubelets of the paired nodes through
    // the tabs that dial them. After a resume, the functions that did so
    // belonged to the worker that hibernated: they are new ones now.
    for (const { name } of globalThis.tabernetes.pairedNodes()) {
      const err = globalThis.tabernetes.restoreNode(name, (label) => openNode(name, label));
      if (err) console.warn(`tabernetes: ${name}:`, err);
    }
    state = "ready";
    resolveReady();
  } catch (e) {
    end("failed", (e as Error).message);
  }
}

const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 120 ? `${s} s ago` : s < 7200 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

// hibernate saves the running control plane once its last tab is gone, so
// that the next visit resumes it instead of booting it (hibernate.ts). The
// worker lives about 30 s after the last tab (extendedLifetime, Chrome 148+);
// browsers that end it at once get no image and boot as before.
//
// The etcd snapshot (state.go) gets the last changes before that: a visit after
// an update of the page starts from it, because the image runs only in its own
// build. Then the saves stop, a cluster that goes on without tabs only changes
// what the next visit drops anyway (nodes, leases, events).
async function hibernate() {
  const gen = ++hibernation;
  // a shutdown has tabs that are still open, but their nodes and shells are gone
  const awake = () => (stopping ? forgotten : tabs.size || forgotten || state !== "ready") || gen !== hibernation;
  // dropNode runs in Go in the background: wait until the sessions of the
  // closed tabs are closed and their nodes deleted, so that the image holds
  // no half-deleted node.
  const api = globalThis.tabernetes;
  for (let i = 0; i < 100 && (api.sessions() || api.dropping()); i++) await new Promise((r) => setTimeout(r, 100));
  if (awake()) return;
  await Promise.race([api.saveCluster().then(() => saved.written()), new Promise((r) => setTimeout(r, 5000))]);
  await new Promise((r) => setTimeout(r, 0)); // a task of its own: Go is paused
  if (awake()) return;
  try {
    const t0 = performance.now();
    const image = capture(go, fsys) as Image<any>;
    saved.pause(true);
    image.build = go.snapshot?.build;
    packing = new AbortController();
    const { signal } = packing;
    image.data = await pack(image.data, signal).catch((e) => { if (signal.aborted) return null; throw e; });
    if (!image.data || awake()) return;
    imaged = true;
    await saveHibernated(image);
    if (gen !== hibernation) await dropHibernated();
    else console.info(`tabernetes: hibernated in ${Math.round(performance.now() - t0)} ms (Go paused for ${Math.round(image.ms)} ms), ${(image.data.reduce((n: number, b: Blob) => n + b.size, 0) / 2 ** 20).toFixed(1)} MiB; tab objects left behind:`, image.dead);
  } catch (e) {
    console.warn("tabernetes: hibernating:", e);
  }
}

// unhibernate voids the image: a tab joins the control plane again and may
// change the cluster.
function unhibernate() {
  if (stopping) return; // the tab waits for the next worker (tabs.ts)
  voidHibernation();
  clearTimeout(unused);
  saved.pause(false);
  if (imaged) void dropHibernated();
  imaged = false;
}

function exited(why: string) {
  end("exited", why);
}

// poweroff stops the control plane for every tab: poweroff, shutdown and
// reboot in a terminal. It is the end of this worker like a crash, and it
// deletes what forget deletes (the cluster, the files of /root, the images,
// the saved VM states), so the next boot is a new cluster, like on the first
// visit. The tabs show a broadcast like wall(1) first and end their pods;
// the tab that rebooted boots again, the others stay down until Enter.
let stopping: Promise<void> | null = null;
function poweroff(id: string, reboot: boolean) {
  stopping ??= (async () => {
    voidHibernation(); // of a tab that closed before
    const wasReady = state === "ready";
    state = "stopping";
    down?.();
    rejectReady(new Error("the control plane is going down"));
    const by = tabs.get(id)?.nodes[0] ?? "";
    const ended = Promise.all([...tabs.values()].map((port) => new Promise<void>((r) => { port.podsEnded = r; })));
    broadcast({ type: "shutdown", reboot, by });
    // The paired docker nodes stop too: the new cluster will not know them.
    const told = wasReady ? sayAllGone() : Promise.resolve();
    // No more saves from here. The tabs end their pods on the broadcast and say so;
    // their Web Locks go a moment later, and with them the layers they
    // read. A tab that is frozen does not answer: a layer still in use gets a mark, the next
    // page load deletes it.
    forgotten = true;
    await Promise.all([told, Promise.race([ended.then(() => layersFree("tabernetes", 500)), new Promise((r) => setTimeout(r, 500))])]);
    await Promise.race([forget(), new Promise((r) => setTimeout(r, 5000))]).catch(() => {});
    // next: the name of the next shared worker (tabs.ts)
    const next = crypto.randomUUID().slice(0, 8);
    end("exited", reboot ? "rebooted" : "powered off", { off: reboot ? "reboot" : "poweroff", by, next });
  })();
  return stopping;
}

// shutdown stops the control plane for every tab and keeps the cluster, the files and
// the images: what happens when the last tab closes, while the tabs stay open. The nodes of
// the tabs leave, their pods write back their volumes, and the program is hibernated. A
// paired docker node stays: it connects again when the cluster is back.
function shutdown(id: string) {
  stopping ??= (async () => {
    const wasReady = state === "ready";
    state = "stopping";
    down?.();
    rejectReady(new Error("the control plane is going down"));
    const by = tabs.get(id)?.nodes[0] ?? "";
    broadcast({ type: "shutdown", keep: true, by });
    if (wasReady) {
      await dropTabs([...tabs]);
      await hibernate();
    }
    end("exited", "shut down", { off: "shutdown", by, next: crypto.randomUUID().slice(0, 8) });
  })();
  return stopping;
}

// dropTabs takes the nodes of tabs that are still open out of the cluster. It resolves
// once their pods have written back their volumes.
async function dropTabs(which: [id: string, port: TabPort][]) {
  await Promise.allSettled(which.map(([, port]) => port.opening)); // its node has a name then
  for (const [id, port] of which) {
    for (const name of port.nodes) globalThis.tabernetes.dropNode(name);
    leave(id, port.joined);
  }
  for (let i = 0; i < 50 && globalThis.tabernetes.dropping(); i++) await new Promise((r) => setTimeout(r, 100));
  await Promise.all(which.map(([, port]) => port.stopped?.()));
}

// end is the end of this control plane: it did not start, or it exited. The
// tabs say so. A worker cannot boot a second time, so it closes: the next tab
// that loads the page gets a new worker, and with it a new cluster. Without
// that, a reload would find the dead one for as long as another tab is open.
function end(how: "failed" | "exited", why: string, extra = {}) {
  if (state === "failed" || state === "exited") return;
  // A saved cluster that does not boot, or that crashes the control plane
  // while it boots, would do so after every reload: the next one starts new.
  // A hibernated one that fails is not the fault of the saved cluster: the
  // image is gone already (takeHibernated), the next visit boots from it.
  const dropped = started && state === "booting" && !resumed ? saved.drop() : Promise.resolve();
  state = how;
  failure = why;
  down?.();
  // The tabs keep the last lines of the logs: "logs" cannot ask for them anymore.
  const last = logs.join("").split("\n").slice(-500).join("\n");
  const message = how === "failed" ? { type: "failed", error: why, logs: last } : { type: "exited", why, crash: crash.join(""), logs: last, ...extra };
  broadcast(message);
  for (const port of left) port.postMessage(message);
  rejectReady(new Error(how === "failed" ? why : `the control plane exited${why ? `: ${why}` : ""}`));
  // after the answers to the tabs that wait in joinTab, and after the drop
  const close = () => setTimeout(() => self.close(), 1000);
  Promise.race([dropped, new Promise((r) => setTimeout(r, 5000))]).then(close, close);
}

// open opens a connection to a tab. extra.dc names a node that joined with
// docker: the tab opens a WebRTC data channel to it (web/src/join.ts).
function open(id: string | undefined, label: string, extra = {}): Promise<MessagePort> {
  const port = tabs.get(id!);
  if (!port) return Promise.reject(new Error("the tab is closed"));
  const ch = new MessageChannel();
  port.postMessage({ type: "connect", label, ...extra, port: ch.port2 }, [ch.port2]);
  return Promise.resolve(ch.port1);
}

// openNode opens a data channel to a docker node through one of the tabs that
// are connected to it, or else through the tab that ran join. tab: the one to take if it can.
function openNode(name: string, label: string, fallback?: string, tab?: string) {
  const id = peers.get(name)?.has(tab!) && tabs.has(tab!) ? tab : [...(peers.get(name) || [])].find((id) => tabs.has(id)) ?? fallback;
  return open(id, label, { dc: name });
}

// forgetNode: no tab is connected to the docker node name anymore.
function forgetNode(name: string) {
  peers.delete(name);
  nodeLost(name);
}

// signal hands the offer of a tab to a docker node and returns its answer,
// through a data channel "signal" of a tab that is connected to the node.
async function signal(from: string, name: string, sdp: string): Promise<string> {
  for (const id of peers.get(name) || []) {
    if (id === from || !tabs.has(id)) continue;
    try {
      const port = await open(id, "signal", { dc: name });
      return await new Promise((resolve, reject) => {
        const t = setTimeout(() => { port.close(); reject(new Error("the node does not answer")); }, 20000);
        port.onmessage = ({ data }) => {
          clearTimeout(t);
          port.postMessage(null);
          port.close();
          if (data == null) reject(new Error("the node closed the signal channel"));
          else resolve(JSON.parse(new TextDecoder().decode(data)).sdp);
        };
        const b = new TextEncoder().encode(JSON.stringify({ sdp })).buffer;
        port.postMessage(b, [b]);
      });
    } catch { /* the next tab */ }
  }
  throw new Error(`no tab is connected to ${name}`);
}

// leave forgets the peers of a closed tab. A docker node without a connected
// tab is gone: its agent ends.
function leave(id: string, joined: string[]) {
  for (const [name, ids] of peers) {
    if (!ids.delete(id)) continue;
    if (ids.size) { nodeMoved(name); continue; }
    forgetNode(name);
    globalThis.tabernetes?.dropNode(name);
  }
  for (const name of joined) if (!peers.has(name)) globalThis.tabernetes?.dropNode(name);
}

async function openSession(id: string, tab: TabPort, cfg: TabConfig) {
  await ready;
  if (!tab.session) throw new Error("the tab has no session port");
  const session = await serveTab(tab.session, cfg, id);
  tab.stopped = session.stopped;
  if (tabs.get(id)) tab.nodes.push(session.name);
  else globalThis.tabernetes.dropNode(session.name); // closed meanwhile
  return { name: session.name, ip: session.ip, forwards };
}

const methods: Record<string, (id: string, ...args: any[]) => unknown> = {
  // joinTab opens the session of the tab, with its node, on the port of the
  // "session" message. cfg: what the tab runs (bridge.ts). The tab is
  // removed once it is closed.
  async joinTab(id, cfg: TabConfig) {
    const tab = tabs.get(id)!;
    const joined = Promise.withResolvers<void>();
    tab.opening = joined.promise;
    try { return await openSession(id, tab, cfg); } finally { joined.resolve(); }
  },
  // joinGuest opens the session of a browser that joined through the tab (guest.ts),
  // on the port of the "guest" message. The guest goes with the tab.
  async joinGuest(id, cfg: GuestConfig) {
    await ready;
    const tab = tabs.get(id), port = tab?.guests?.shift();
    if (!port) throw new Error("the browser has no session port");
    const { name } = await serveTab(port, cfg, id);
    if (tabs.get(id)) tab!.nodes.push(name);
    else globalThis.tabernetes.dropNode(name); // closed meanwhile
    return name;
  },
  // prepareJoin is "join" (docker) in a tab: the WebRTC connections live in
  // the tabs, one per tab.
  // relay: join --keep, the node is paired (k8s/tabernetes/paired.go).
  async prepareJoin(id, relay?: string) {
    await ready;
    let name = "";
    const info = await globalThis.tabernetes.prepareJoin((label) => openNode(name, label, id), relay);
    name = info.name;
    tabs.get(id)?.joined.push(name);
    return info;
  },
  // meshUp: the tab is connected to the docker node name. The other tabs
  // connect to it too.
  meshUp(id, name: string) {
    if (!peers.has(name)) peers.set(name, new Set());
    peers.get(name)!.add(id);
    void nodeConnected(name, (label, tab) => openNode(name, label, id, tab));
    for (const [other, port] of tabs) if (other !== id) port.postMessage({ type: "mesh", name });
  },
  // meshDown: the connection of the tab to the node failed. A failed
  // connection does not come back, and the agent of a docker node ends
  // without a connected tab, as when the last tab closes (leave): without
  // another tab, the node goes. Before, it stayed NotReady for good. A
  // paired node stays (dropNode in tabs.go); its tabs dial it again.
  meshDown(id, name: string) {
    const ids = peers.get(name);
    if (!ids?.delete(id)) return;
    if (ids.size) { nodeMoved(name); return; }
    forgetNode(name);
    globalThis.tabernetes?.dropNode(name);
  },
  // prepareKubectl is join --kubectl: a paired kubectl outside the browser.
  async prepareKubectl(id, relay: string) {
    await ready;
    return globalThis.tabernetes.prepareKubectl(relay);
  },
  // pairedNodes: the paired docker nodes, every tab dials them (join.ts).
  async pairedNodes() {
    await ready;
    return globalThis.tabernetes.pairedNodes();
  },
  // unjoin: remove a paired node.
  async unjoin(id, name: string) {
    await ready;
    await globalThis.tabernetes.unjoin(name);
    forgetNode(name);
  },
  // nodeLeft: a docker node said goodbye (join.ts): it and its pods go.
  // A paired node stays (dropNode in tabs.go).
  nodeLeft(id, name: string) {
    forgetNode(name);
    // the name of a guest is free then, and the next one may join through another tab
    const tab = tabs.get(id);
    if (tab) tab.nodes = tab.nodes.filter((n, i) => i === 0 || n !== name);
    globalThis.tabernetes?.dropNode(name);
  },
  // volumeUnsaved: a volume of a node in the tab could not be saved (join.ts)
  volumeUnsaved(id, node: string, volume: string, message: string) { globalThis.tabernetes?.volumeUnsaved(node, volume, message); },
  // nodeAway: the tab that carries the guest name does not reach it (out), or does again.
  nodeAway(id, name: string, out: boolean) { globalThis.tabernetes?.nodeAway(name, out); },
  // meshNodes: the docker nodes a new tab connects to.
  meshNodes() {
    return [...peers].filter(([, ids]) => ids.size).map(([name]) => name);
  },
  // meshOffer: the offer of the tab to the node, the answer comes back.
  meshOffer(id, name: string, sdp: string) {
    return signal(id, name, sdp);
  },
  // forget: no more saves, and the saved cluster is gone. The cluster runs
  // on until the last tab closes, but not beyond: the next visit starts new.
  forget() {
    forgotten = true;
    voidHibernation();
    return forget();
  },
  // poweroff: poweroff, shutdown and reboot in a tab. It answers once the
  // cluster is deleted, before the worker closes.
  poweroff(id, reboot?: boolean) {
    return poweroff(id, !!reboot);
  },
  // shutdown: stop and keep the cluster. It answers like poweroff.
  shutdown(id) {
    return shutdown(id);
  },
  // leave: the cluster leaves the page of the tab, which stays open (destroy in lib.ts). The tab gives
  // its lock back after the answer.
  async leave(id) {
    if (stopping) return stopping;
    if (state === "new" || feed) return; // nothing runs yet: the end of the lock is enough
    await ready.catch(() => {});
    const port = tabs.get(id);
    if (!port || state !== "ready") return stopping;
    await dropTabs([[id, port]]);
    // the names are free now, and the end of the lock must not drop the next tab that has them
    port.nodes = [];
    port.joined = [];
    left.add(port);
  },
  // logs: the last n lines of the control plane logs, for "logs" in a tab.
  logs(id, n: number) {
    return logs.join("").split("\n").slice(-n - 1).join("\n");
  },
};

self.onconnect = (e) => {
  const port = e.ports[0] as TabPort;
  let id: string = null!;
  port.onmessage = async ({ data }) => {
    switch (data.type) {
      case "hello": {
        id = data.id;
        port.nodes = [];
        port.joined = [];
        tabs.set(id, port);
        unhibernate();
        // The tab holds this lock while it is open.
        void navigator.locks.request(data.lock, () => {
          tabs.delete(id);
          if (forgotten && !tabs.size) { self.close(); return; }
          // Its node, and the docker nodes that no other tab is connected to.
          for (const name of port.nodes) globalThis.tabernetes?.dropNode(name);
          leave(id, port.joined);
          if (!tabs.size && state === "ready") left.size ? unusedSoon() : void hibernate();
          if (id !== binary) return;
          pieces.forEach((_, n) => unpacked(n));
          parts?.end();
          if (!feed && state !== "new") return;
          // It was to hand over the binary and did not get to the end of it:
          // the other tabs would wait for this control plane forever.
          const gone = "the tab that downloaded the control plane was closed";
          end("failed", gone);
          feed?.error(new Error(gone));
          feed = null;
        });
        const needBinary = binary === null;
        if (needBinary) binary = id;
        port.postMessage({ type: "hello", needBinary, status: statusLines, state, failure });
        break;
      }
      case "binary": {
        // The tab sends the binary as it unpacks it (about 290 MB), in one
        // message per chunk: not every browser can transfer a
        // ReadableStream (Safari).
        if (id !== binary || state !== "new") break;
        void boot(new ReadableStream({ start(ctl) { feed = ctl; } }));
        break;
      }
      case "parts": case "part": case "partsEnd":
        // The code that the control plane can start without (coldparts.ts).
        if (id !== binary) break;
        if (data.type === "parts") parts = coldParts(data.url, unpackFrame);
        else if (data.type === "part") parts!.add(data.n, data.frame);
        else parts!.end();
        break;
      case "build":
        if (id === binary) resolveBuild(data.id);
        break;
      case "unpacked": unpacked(data.n, data.out); break;
      case "chunk": {
        if (id !== binary || !feed) break;
        const ctl = feed;
        if (data.done || data.error) { feed = null; resolveBuild(undefined); }
        if (data.error) ctl.error(new Error(data.error));
        else if (data.done) ctl.close();
        else ctl.enqueue(new Uint8Array(data.data));
        break;
      }
      case "podsEnded":
        port.podsEnded?.();
        break;
      case "session":
        // the port of the session of the tab (bridge.ts), before joinTab
        port.session = data.port;
        break;
      case "guest":
        // the port of the session of a guest, before joinGuest
        (port.guests ??= []).push(data.port);
        break;
      case "nodeNetwork":
        globalThis.tabernetes?.nodeNetwork(data.name, nodePeer(data.port));
        break;
      case "connect":
        // A data channel of a docker node, bridged by the tab: "api" to the
        // kube-apiserver.
        if (state === "ready") globalThis.tabernetes.attachPort(data.port, data.label);
        else data.port.postMessage(null);
        break;
      case "rpc": {
        try {
          const result = await methods[data.method](id, ...(data.args || []));
          port.postMessage({ type: "rpc", seq: data.seq, result });
        } catch (err) {
          port.postMessage({ type: "rpc", seq: data.seq, error: (err as Error).message });
        }
        break;
      }
    }
  };
};
