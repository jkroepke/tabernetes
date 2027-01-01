// The tab side of the shared control plane (cluster.ts, k8s/tabernetes/tabs.go).
// connectCluster returns null where the browser has no SharedWorker or no Web
// Locks: the tab then runs the control plane itself.
import { tabSession } from "./bridge.ts";
import { tabLock } from "./running.ts";
import { unpacker } from "./unpacker.ts";
import type { Forward, GuestInfo, Isolated, JoinInfo, Pairing, PartSink, Pods, TabConfig, VMOptions } from "./types.ts";

/** open of join.ts: a data channel to a node, on the connection pc if there is one. */
export type OpenNode = ((label: string) => Promise<RTCDataChannel>) & { pc?: RTCPeerConnection };

// What the shared worker sends (cluster.ts), by its type.
interface Hello { needBinary: boolean; status: string[]; state: ClusterState; failure: string }
export type ClusterState = "new" | "booting" | "ready" | "stopping" | "failed" | "exited";
interface Events {
  status: { text: string };
  failed: { error: string; logs: string };
  exited: { why: string; crash: string; logs: string; off?: "shutdown" | "poweroff" | "reboot"; by?: string; next?: string };
  mesh: { name: string };
  shutdown: { by: string; reboot?: boolean; keep?: boolean };
  closed: undefined;
}
/** The last message of a control plane: of failed or exited. */
type Ended = { type: "failed" | "exited"; logs: string } & Partial<Events["failed"] & Events["exited"]>;

/** The calls to the control plane (methods in cluster.ts), without the id of the tab. */
interface Calls {
  joinTab(cfg: Pods): { name: string; ip: string; forwards: Forward[] };
  joinGuest(cfg: GuestConfig): string;
  prepareJoin(relay?: string): JoinInfo;
  prepareKubectl(relay: string): JoinInfo;
  meshUp(name: string): void;
  meshDown(name: string): void;
  meshNodes(): string[];
  meshOffer(name: string, sdp: string): string;
  pairedNodes(): Pairing[];
  unjoin(name: string): void;
  nodeLeft(name: string): void;
  nodeAway(name: string, out: boolean): void;
  volumeUnsaved(node: string, volume: string, message: string): void;
  forget(): number;
  poweroff(reboot: boolean): void;
  shutdown(): void;
  leave(): void;
  logs(lines: number): string;
}

/** What the session of a guest needs: serveTab in bridge.ts. */
export interface GuestConfig { vm: VMOptions; guest: GuestInfo }

export type Cluster = NonNullable<Awaited<ReturnType<typeof connectCluster>>>;

// After poweroff or reboot the next control plane runs in a shared worker
// of a new name (cluster.ts sends it). Firefox may hand a new connection to
// the worker that just closed itself, under the old name, and that one
// never answers. The name is kept in localStorage, so that the other tabs
// and the next visit find the same worker.
const GENERATION = "tabernetes-cluster";
const workerName = () => {
  try {
    const gen = localStorage.getItem(GENERATION);
    return gen ? `tabernetes-${gen}` : "tabernetes";
  } catch {
    return "tabernetes";
  }
};

const keepName = (next?: string) => {
  if (!next) return;
  try { localStorage.setItem(GENERATION, next); } catch { /* the old name: a retry gets the new worker */ }
};

export async function connectCluster(url: string, tries = 0) {
  if (typeof SharedWorker !== "function" || !navigator.locks?.request) return null;
  const id = crypto.randomUUID();
  const lock = tabLock(id);
  // Held until the tab closes, or until it leaves this control plane
  // (close). The worker waits for it to learn that.
  let release!: () => void;
  await new Promise<void>((held) => navigator.locks.request(lock, () => { held(); return new Promise<void>((r) => { release = r; }); }));

  // extendedLifetime (Chrome 148+, others ignore it): the control plane runs
  // on for a short time (about 30 s in Chrome) after the last tab closed. A
  // reload of the only tab then joins the running cluster instead of
  // booting a new one: 3 s instead of 12.6 s to the prompt (v1.0.0).
  // The options must be the same for every tab of a page.
  const name = workerName();
  const worker = new SharedWorker(url, { name, extendedLifetime: true });
  const port = worker.port;
  const calls = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  const listeners: { [E in keyof Events]: ((data: Events[E]) => void)[] } = { status: [], failed: [], exited: [], mesh: [], shutdown: [], closed: [] };
  const dataChannels = new Map<string, OpenNode>(); // docker node name -> open(label) of join.ts
  let seq = 0;
  let hello!: (m: Hello) => void;
  let ended: Ended | null = null; // the message of the control plane that failed or exited
  let session: ReturnType<typeof tabSession> | null = null; // of this tab, once opened
  let left = false; // close was called
  let next!: () => void; // the name of the next worker is known
  const renamed = new Promise<void>((r) => { next = r; });
  let unzstdURL = ""; // the worker that unpacks
  const gone = () => new Error(!ended ? "the tab left the cluster" : ended!.type === "failed" ? ended!.error : `the control plane exited${ended!.why ? `: ${ended!.why}` : ""}`);
  const greeted = new Promise<Hello>((resolve, reject) => {
    hello = resolve;
    worker.onerror = (e) => reject(new Error(`the shared worker failed: ${e.message || "no details"}`));
    setTimeout(() => reject(new Error("the shared worker does not answer")), 10000);
  });

  // Two at a time: the binary needs the workers too, and the control plane waits for both.
  const unpackAll = async (blobs: Blob[]) => {
    const { unpack, end } = unpacker(unzstdURL, 2);
    let next = 0, broken = false; // a worker that did not load answers nothing
    const some = async () => {
      while (next < blobs.length) {
        const n = next++;
        const out = broken ? null : await unpack(blobs[n]).catch((e) => { console.warn("tabernetes:", e); broken = true; return null; });
        port.postMessage({ type: "unpacked", n, out }, out ? [out.buffer] : []); // without out, the worker does it
      }
    };
    await Promise.all([some(), some()]);
    end();
  };

  port.onmessage = ({ data }) => {
    switch (data.type) {
      case "hello": hello(data); break;
      case "forwards":
        // the ports of kubectl port-forward (proxy.ts)
        globalThis.tabernetesForwards?.(data.list);
        break;
      case "status": case "failed": case "exited": case "mesh": case "shutdown":
        // poweroff or reboot: the pods end first, so that their layers
        // can be deleted (cluster.ts)
        if (data.type === "shutdown" && !data.keep) {
          session?.stop();
          port.postMessage({ type: "podsEnded" });
        }
        if (data.type === "failed" || data.type === "exited") {
          // The worker closes in a moment: nothing answers a call anymore,
          // and the pods of this tab have no kubelet left.
          ended = data;
          keepName(data.next);
          if (data.next) next();
          for (const call of calls.values()) call.reject(gone());
          calls.clear();
          session?.stop();
        }
        listeners[data.type as "status"].forEach((fn) => fn(data));
        break;
      case "rpc": {
        const call = calls.get(data.seq);
        if (!call) break;
        calls.delete(data.seq);
        data.error ? call.reject(new Error(data.error)) : call.resolve(data.result);
        break;
      }
      case "unpack":
        // the memory of the hibernated control plane: a shared worker cannot start workers
        void unpackAll(data.blobs);
        break;
      case "connect": {
        // The kube-apiserver to the kubelet of a docker node: a data channel.
        const openDC = dataChannels.get(data.dc);
        if (!openDC) { data.port.postMessage(null); break; }
        openDC(data.label).then((dc) => pipe(dc, data.port, data.label), () => data.port.postMessage(null));
        break;
      }
    }
  };
  port.start();
  port.postMessage({ type: "hello", id, lock });
  const h = await greeted;
  // A control plane that failed, exited or goes down (poweroff): its worker
  // closes in a moment (cluster.ts), and the next one boots a new cluster.
  // Its last message has the name of the next one, which can start at once.
  if (["failed", "exited", "stopping"].includes(h.state) && tries < (h.state === "stopping" ? 12 : 3)) {
    if (workerName() === name) await Promise.race([renamed, new Promise((r) => { setTimeout(r, 1500); })]);
    port.close();
    release();
    return connectCluster(url, tries + 1);
  }

  return {
    // needBinary: this tab is the first one and hands the download over.
    needBinary: h.needBinary,
    status: h.status,
    state: h.state,
    failure: h.failure,
    on<E extends keyof Events>(type: E, fn: (data: Events[E]) => void) { listeners[type].push(fn); },
    // sendBinary hands the unpacked binary to the worker as it arrives, in
    // one message per chunk: not every browser can transfer a ReadableStream
    // (Safari).
    async sendBinary(stream: ReadableStream<Uint8Array<ArrayBuffer>>) {
      port.postMessage({ type: "binary" });
      try {
        for (const r = stream.getReader(); ;) {
          const { value, done } = await r.read();
          if (done) break;
          // The chunks are the unpacked zstd frames, each in a buffer of its
          // own: hand it over without a copy (~25 ms per 32 MiB).
          const whole = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength;
          const b = whole ? value.buffer : value.slice().buffer;
          port.postMessage({ type: "chunk", data: b }, [b]);
        }
        port.postMessage({ type: "chunk", done: true });
      } catch (e) {
        port.postMessage({ type: "chunk", error: String((e as Error | null)?.message || e) });
      }
    },
    // sendParts returns the coldParts of the worker (coldparts.ts), for the code
    // of the binary that it can start without. To call before sendBinary.
    sendParts(url: string): PartSink {
      port.postMessage({ type: "parts", url });
      return {
        build(id, workerURL) {
          unzstdURL = workerURL;
          port.postMessage({ type: "build", id });
        },
        add(n, frame) { port.postMessage({ type: "part", n, frame }, [frame.buffer]); },
        end() { port.postMessage({ type: "partsEnd" }); },
      };
    },
    // openSession opens the session of this tab in the worker: its shell,
    // kubectl and its node (bridge.ts). cfg says what the tab can run (the
    // VMs and models of its pods, the commands doom and llm), host what the
    // session needs of the tab (tabSession). It resolves to {session, name, ip, forwards} once the
    // control plane is ready.
    async openSession(cfg: TabConfig, host: { status(text: string): void; isolated: Isolated }) {
      const ch = new MessageChannel();
      port.postMessage({ type: "session", port: ch.port2 }, [ch.port2]);
      session = tabSession(ch.port1, host);
      const info = await this.rpc("joinTab", cfg);
      return { session, ...info };
    },
    // openGuest opens the session of a browser that joined through this tab, on port
    // (guest.ts). It resolves to the name of its node.
    openGuest(guestPort: MessagePort, cfg: GuestConfig) {
      port.postMessage({ type: "guest", port: guestPort }, [guestPort]);
      return this.rpc("joinGuest", cfg);
    },
    // nodeNetwork hands over the port for the flows of the node name (nodePeer in links.ts).
    nodeNetwork(name: string, uplink: MessagePort) { port.postMessage({ type: "nodeNetwork", name, port: uplink }, [uplink]); },
    // leave takes the tab out of the cluster while the page stays (destroy in lib.ts). The pods write back
    // their volumes first. Without another tab the control plane ends half a minute later (cluster.ts), and
    // the page has to know its next name: the port stays for that.
    async leave() {
      if (!ended) await Promise.race([this.rpc("leave").catch(() => {}), new Promise((r) => { setTimeout(r, 20000); })]);
      const stays = !ended;
      this.close(stays);
      if (stays) {
        port.onmessage = ({ data }) => {
          if (data.type !== "failed" && data.type !== "exited") return;
          keepName(data.next);
          port.close();
        };
      }
    },
    // close leaves a control plane that is gone (poweroff, reboot), before
    // the tab connects to the next one.
    close(keepPort = false) {
      left = true;
      for (const call of calls.values()) call.reject(gone());
      calls.clear();
      session?.stop();
      if (!keepPort) port.close();
      release();
      listeners.closed.forEach((fn) => (fn as () => void)());
    },
    // ended: the last lines of the logs of a control plane that is gone.
    get ended() { return ended; },
    rpc<M extends keyof Calls>(method: M, ...args: Parameters<Calls[M]>): Promise<ReturnType<Calls[M]>> {
      return new Promise((resolve, reject) => {
        if (ended || left) { reject(gone()); return; }
        calls.set(++seq, { resolve, reject });
        port.postMessage({ type: "rpc", seq, method, args });
      });
    },
    // open opens a connection from this tab to the control plane.
    open(label: string) {
      const ch = new MessageChannel();
      port.postMessage({ type: "connect", label, port: ch.port2 }, [ch.port2]);
      return Promise.resolve(ch.port1);
    },
    // bridge hands a data channel that a docker node opened to the control plane.
    bridge(dc: RTCDataChannel) {
      const ch = new MessageChannel();
      port.postMessage({ type: "connect", label: dc.label, port: ch.port2 }, [ch.port2]);
      pipe(dc, ch.port1);
    },
    dataChannels,
  };
}

// pipe connects a data channel and a message port: ArrayBuffers, null ends
// the connection (k8s/tabernetes/tunnel.go, portConn). label: with that of a "gateway" (nodegateway.ts) or
// "pods" (nodepods.ts), the port also gets {full} when messages begin to wait here, and when none do anymore.
export function pipe(dc: RTCDataChannel, port: MessagePort, label = "") {
  const tellFull = label === "gateway" || label === "pods";
  // The TCP of the pods has its own window, and a long queue only makes every packet late.
  const most = label === "pods" ? 1 << 20 : 4 << 20;
  dc.binaryType = "arraybuffer";
  const queue: (ArrayBuffer | Uint8Array<ArrayBuffer>)[] = [];
  let closing = false, used = false, full = false;
  const flush = () => {
    // Chrome may report the states of a channel that a node opens in the wrong
    // order: "open", then "connecting" for good (1 of ~8000 channels). A message
    // came, so it was open, but nothing can be sent: the agent starts again on
    // another channel (node/agent/apiconn.go).
    if (used && dc.readyState === "connecting") { dc.close(); return; }
    while (queue.length && dc.readyState === "open" && dc.bufferedAmount < most) dc.send(queue.shift()! as ArrayBuffer);
    if (tellFull && full !== queue.length > 0) port.postMessage({ full: full = !full });
    if (closing && !queue.length) dc.close();
  };
  dc.bufferedAmountLowThreshold = most >> 2;
  dc.onbufferedamountlow = dc.onopen = flush;
  port.onmessage = ({ data }) => {
    if (data == null) { closing = true; port.close(); } else queue.push(data);
    flush();
  };
  dc.onmessage = ({ data }) => {
    used = true;
    const b = typeof data === "string" ? new TextEncoder().encode(data).buffer : data;
    port.postMessage(b, [b]);
  };
  dc.onclose = () => { port.postMessage(null); port.close(); };
  if (dc.readyState === "closed") (dc.onclose as () => void)();
}
