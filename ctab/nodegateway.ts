// The nodes of join --docker as gateways, and as mirrors of the registries (nodeMirror below, "node" in the option outgoing): the agent of such a node opens the connections of the
// pods in the browsers, as backend/gateway/ does, over data channels "gateway" of the WebRTC
// connection that it has anyway. So nobody runs a server or sets a token, and private networks stay
// closed.
//
// The shared worker has one list of these nodes, for the pods of all tabs. A tab has its own list for
// its nodes (join --here), and for everything when there is no shared worker. vm.ts uses the one of
// where it runs.

// The first message, which the agent answers with the same, and it sends it again while the channel is open.
// One of an older image closes the channel instead. The agent does not begin: Chromium loses a
// message that comes right when the channel opens (2 of 24, 2026-12-28).
export const HELLO = 8;

// What the agent can do besides, in a byte behind its hello. An older one says nothing there.
const MIRROR = 1;
/** its pods reach those in the browsers with IP packets, over a data channel "pods" (web/src/nodepods.ts) */
export const PODS = 2;

/** Makes a data channel to a node, "gateway" or "mirror", through that tab if it can. */
type Open = (label: "gateway" | "mirror", tab?: string) => Promise<MessagePort>;
type Watcher = (available: boolean) => void;
/** What Gateway uses of a WebSocket. */
export type Socket = Pick<PortSocket, "readyState" | "bufferedAmount" | "onopen" | "onmessage" | "onclose" | "send" | "close"> & { binaryType?: string };

const TIMEOUT = 15000;
// ms without a message after which the channel is gone: a tab that carried it closed without a word.
// The agent says something every 30 s.
const QUIET = 75000;

const nodes = new Map<string, { open: Open; ok: boolean; mirror: boolean; features: Promise<number | null> }>(); // name -> {open, ok: its agent is a gateway, mirror: and gets images}, in the order in which they came
const listeners = new Set<Watcher>();
let available = false;
function changed() {
  const now = [...nodes.values()].some((n) => n.ok);
  if (now === available) return;
  available = now;
  for (const fn of listeners) fn(now);
}

/** The node is connected. It is a gateway if its agent says so. Resolves to what the agent can do besides, or null when it does not say. */
export async function nodeUp(name: string, open: Open): Promise<number | null> {
  const known = nodes.get(name);
  if (known) { known.open = open; return known.features; }
  const features = Promise.withResolvers<number | null>();
  const node = { open, ok: false, mirror: false, features: features.promise };
  nodes.set(name, node);
  const socket = new PortSocket(open("gateway"));
  node.ok = await new Promise<boolean>((resolve) => {
    const t = setTimeout(resolve, TIMEOUT, false);
    socket.onopen = () => { clearTimeout(t); resolve(true); };
    socket.onclose = () => { clearTimeout(t); resolve(false); };
  });
  node.mirror = (socket.features & MIRROR) !== 0;
  socket.close();
  if (nodes.get(name) === node) {
    if (!node.ok) nodes.delete(name); // the next connection asks again
    changed();
  } // else it is gone meanwhile
  features.resolve(node.ok ? socket.features : null);
  return features.promise;
}

/** The node is gone. */
export function nodeDown(name: string) {
  if (nodes.delete(name)) changed();
}

export const nodeGateway = {
  get available() { return available; },
  /** fn(available) runs when that changes. Returns what ends it. */
  watch(fn: Watcher) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  /** Resolves to a MessagePort to the first node that answers, or null. */
  connect: (tab?: string) => connect("gateway", (n) => n.ok, tab),
};

/** The nodes as mirrors: a request for an image goes over a channel of its own (vm/api/overport.ts, node/agent/mirror.go). */
export const nodeMirror = {
  /** As connect of nodeGateway, for one request. */
  connect: (tab?: string) => connect("mirror", (n) => n.mirror, tab),
};

async function connect(label: "gateway" | "mirror", can: (node: { ok: boolean; mirror: boolean }) => boolean, tab?: string): Promise<MessagePort | null> {
  for (const node of [...nodes.values()].filter(can)) {
    try { return await node.open(label, tab); } catch { /* the next node */ }
  }
  return null;
}

/**
 * What Gateway (gateway.ts) uses of a WebSocket, over the MessagePort of a data channel (pipe in tabs.ts).
 * That gives ArrayBuffers, null for the end, and {full} when more waits than the channel takes.
 */
export class PortSocket {
  #port: MessagePort | null = null;
  #quiet: ReturnType<typeof setTimeout> | 0 = 0;
  declare readyState: number;
  declare bufferedAmount: number;
  /** of the agent, once the socket is open */
  declare features: number;
  declare onopen: (() => void) | null;
  declare onmessage: ((e: { data: ArrayBuffer }) => void) | null;
  declare onclose: ((e: { code: number; reason: string }) => void) | null;

  constructor(port: Promise<MessagePort | null>) {
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.features = 0;
    this.onopen = this.onmessage = this.onclose = null;
    port.then((p) => {
      if (!p) { this.#end(); return; }
      this.#port = p;
      if (this.readyState === 3) { this.#hangUp(); return; }
      p.onmessage = ({ data }) => this.#receive(data);
      this.send(Uint8Array.of(HELLO, 0, 0, 0, 0));
      this.#heard();
    }, () => this.#end());
  }

  send(b: Uint8Array<ArrayBuffer>) { this.#port!.postMessage(b.buffer, [b.buffer]); }

  close() {
    this.readyState = 3;
    this.#hangUp();
  }

  #hangUp() {
    clearTimeout(this.#quiet);
    this.#port?.postMessage(null);
    this.#port?.close();
  }

  #heard() {
    clearTimeout(this.#quiet);
    this.#quiet = setTimeout(() => this.#end(), QUIET);
  }

  #receive(data: ArrayBuffer | { full: boolean } | null) {
    if (data === null) { this.#end(); return; }
    if (!(data instanceof ArrayBuffer)) { this.bufferedAmount = data.full ? Infinity : 0; return; }
    if (new Uint8Array(data)[0] !== HELLO) { this.onmessage?.({ data }); return; }
    this.#heard();
    if (this.readyState === 1) return;
    this.features = new Uint8Array(data)[5] ?? 0;
    this.readyState = 1;
    this.onopen?.();
  }

  #end() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#hangUp();
    this.onclose?.({ code: 1006, reason: "" });
  }
}
