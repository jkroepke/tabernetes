// The nodes of join --docker as gateways: the agent of such a node opens the connections of the
// pods in the browsers, as backend/gateway/ does, over data channels "gateway" of the WebRTC
// connection that it has anyway. So nobody runs a server or sets a token, and private networks stay
// closed.
//
// The shared worker has one list of these nodes, for the pods of all tabs. A tab has its own list for
// its nodes (join --here), and for everything when there is no shared worker. vm.js uses the one of
// where it runs.

// The first message, which the agent answers with the same, and it sends it again while the channel is open.
// One of an older image closes the channel instead. The agent does not begin: Chromium loses a
// message that comes right when the channel opens (2 of 24, 2026-12-28).
export const HELLO = 8;
const TIMEOUT = 15000;
// ms without a message after which the channel is gone: a tab that carried it closed without a word.
// The agent says something every 30 s.
const QUIET = 75000;

const nodes = new Map(); // name -> {open, ok: its agent is a gateway}, in the order in which they came
const listeners = new Set();
let available = false;
function changed() {
  const now = [...nodes.values()].some((n) => n.ok);
  if (now === available) return;
  available = now;
  for (const fn of listeners) fn(now);
}

/**
 * The node is connected. It is a gateway if its agent says so.
 * @param {string} name
 * @param {(tab?: string) => Promise<MessagePort>} open makes a data channel "gateway", through that tab if it can
 */
export async function nodeUp(name, open) {
  const known = nodes.get(name);
  if (known) { known.open = open; return; }
  const node = { open, ok: false };
  nodes.set(name, node);
  const socket = new PortSocket(open());
  node.ok = await new Promise((resolve) => {
    const t = setTimeout(resolve, TIMEOUT, false);
    socket.onopen = () => { clearTimeout(t); resolve(true); };
    socket.onclose = () => { clearTimeout(t); resolve(false); };
  });
  socket.close();
  if (nodes.get(name) !== node) return; // gone meanwhile
  if (!node.ok) nodes.delete(name); // the next connection asks again
  changed();
}

/** The node is gone. */
export function nodeDown(name) {
  if (nodes.delete(name)) changed();
}

export const nodeGateway = {
  get available() { return available; },
  /** fn(available) runs when that changes. Returns what ends it. */
  watch(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  /** Resolves to a MessagePort to the first node that answers, or null. */
  async connect(tab) {
    for (const node of [...nodes.values()].filter((n) => n.ok)) {
      try { return await node.open(tab); } catch { /* the next node */ }
    }
    return null;
  },
};

/**
 * What Gateway (gateway.js) uses of a WebSocket, over the MessagePort of a data channel (pipe in tabs.ts).
 * That gives ArrayBuffers, null for the end, and {full} when more waits than the channel takes.
 */
export class PortSocket {
  #port = null;
  #quiet = 0;

  /** @param {Promise<MessagePort | null>} port */
  constructor(port) {
    this.readyState = 0;
    this.bufferedAmount = 0;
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

  send(b) { this.#port.postMessage(b.buffer, [b.buffer]); }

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

  #receive(data) {
    if (data === null) { this.#end(); return; }
    if (!(data instanceof ArrayBuffer)) { this.bufferedAmount = data.full ? Infinity : 0; return; }
    if (new Uint8Array(data)[0] !== HELLO) { this.onmessage?.({ data }); return; }
    this.#heard();
    if (this.readyState === 1) return;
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
