// The way of the pods to the internet, when the page has a gateway (the option gateway of
// createCluster): backend/gateway/ is the server, which opens the TCP connections, UDP flows and pings for the
// pods, and asks a name server for them. A page has no sockets, so they go there over a
// WebSocket. backend/gateway/session.go describes the messages. Without that option, a node of
// join --docker does the same over a data channel (nodegateway.ts).
//
// Every worker of a pod or a node has a WebSocket of its own, made for the first packet that goes
// outside, so nothing of it passes another thread. The control plane has one for DNS.
//
// TCP ends in this worker (TCPConnection of tcpip.mjs), and only the bytes travel: the pod
// gets its acknowledgements at once, and the internet sees the TCP of the server. Datagrams and pings
// are packets of a flow (flows.mjs), as those to another pod are.
import { PortSocket, type Socket } from "./nodegateway.ts";
import { HOST, ICMP, PORT, UDP, checksum } from "../vm/host/flows.mjs";
import type { Network, TCPConnection } from "../vm/host/tcpip.mjs";
import type { Bytes, GatewayAddress, Internet, PacketNetwork } from "./types.ts";

/** What gets the messages of a stream. CLOSE may have no payload. */
type Receive = (type: number, payload?: Uint8Array) => void;
/** A UDP flow or a ping of the pod (Flow in flows.mjs). */
type Flow = ReturnType<Network["flows"]["open"]>;

const PROTOCOL = "tabernetes-gateway.v1", TOKEN = "tabernetes-gateway.token.";
const OPEN = 1, OPENED = 2, DATA = 3, END = 4, CLOSE = 5, WINDOW = 6, DNS = 7;
const REFUSED = 1; // why a stream is gone: nothing listens there
const HEADER = 5;
// Bytes of a TCP connection that may be on their way in one direction (window in backend/gateway/session.go)
const CREDIT = 1 << 20;
// Below that the window of the pod is closed. A pod sends up to 64 KiB more after that, and a
// packet can have as much.
const LOW = 192 << 10;
// Bytes of TCP in one message: a data channel takes less than 64 KiB
const CHUNK = 60 << 10;
// Bytes that wait for the network. Above that, a datagram is lost, as in a router.
const QUEUE = 1 << 20;
// and messages that wait for the WebSocket to open
const WAITING = 1000;
// ms after a failed connection in which nothing tries it again
const PAUSE = 1000;
const TCP = 6, ECHO = 8, UNREACHABLE = 3, ETH = 14, IP = 20;

/**
 * The gateway of the options of a page. false: also no node of join --docker.
 */
export function gatewayOption(option: string | URL | { url: string | URL; token?: string } | false | null | undefined): Internet {
  if (option === false) return false;
  if (!option) return undefined;
  const { url: href, token = "" } = typeof option === "string" || option instanceof URL ? { url: option } : option;
  if (!href) throw new TypeError("gateway: url is required");
  const url = new URL(href, globalThis.location?.href);
  url.protocol = ({ "http:": "ws:", "https:": "wss:" } as Record<string, string>)[url.protocol] ?? url.protocol;
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new TypeError(`gateway: ${url.protocol} is no protocol of a WebSocket, use wss:`);
  url.hash = "";
  return { url: url.href, token: String(token) };
}

const LOOPBACK = /^(localhost|.+\.localhost|127\.[\d.]+)$/;
const LOCAL = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$|\.local$/;

/**
 * Lets the browser ask the visitor, when a public page has a gateway on their computer or in their
 * network: Chrome (147) allows such a WebSocket only with a permission. It asks for a window, but not
 * for the shared worker, which needs the gateway first (DNS) and would only fail.
 */
export function askForLocal({ url, token }: GatewayAddress) {
  const host = new URL(url).hostname;
  if (!LOOPBACK.test(host) && !LOCAL.test(host) || LOOPBACK.test(location.hostname)) return;
  try {
    const ws = new WebSocket(url, protocols(token));
    ws.onopen = () => ws.close();
  } catch { /* the first packet of a pod says why (#dial) */ }
}

const protocols = (token: string) => (token ? [PROTOCOL, TOKEN + base64url(token)] : [PROTOCOL]);
const base64url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The connection of one worker to the gateway. */
export class Gateway {
  declare node: boolean;
  declare dial: () => Socket;
  declare name: string;
  declare network: PacketNetwork | undefined;
  declare ws: Socket | null;
  declare waiting: Bytes[];
  declare failed: number;
  declare last: number;
  declare streams: Map<number, Receive>;
  declare packets: Map<string, number>;
  declare link: (frame: Uint8Array) => void;

  /**
   * @param to of gatewayOption, or what makes a data channel to a node (nodegateway.ts)
   * @param network of the pod; DNS needs none
   */
  constructor(to: GatewayAddress | (() => Promise<MessagePort | null>), network?: PacketNetwork) {
    this.node = typeof to === "function";
    this.dial = this.node ? () => new PortSocket((to as () => Promise<MessagePort | null>)()) : () => new WebSocket((to as GatewayAddress).url, protocols((to as GatewayAddress).token)) as Socket;
    this.name = this.node ? "of the Docker node" : (to as GatewayAddress).url;
    this.network = network;
    this.ws = null;
    this.waiting = []; // messages until the WebSocket is open
    this.failed = -Infinity; // when the last one did not open
    this.last = 0;
    this.streams = new Map(); // number -> what gets its messages: a function (type, payload), null when it is gone
    this.packets = new Map(); // key of a flow -> number
    // where the flows go: one function, by which Flows knows the way
    this.link = (frame) => this.#packet(frame);
  }

  /** Opens a connection of the pod, which waits for its answer (claimTCP of Network). */
  connect(c: TCPConnection) {
    let credit = CREDIT, owed = 0, busy = false, sentEnd = false, gotEnd = false, open = false;
    const id: number = this.#open(TCP, u32(c.ip), c.port, (type, p) => {
      switch (type) {
        case OPENED:
          open = true;
          c.accept();
          break;
        case DATA:
          c.write(p);
          owed += p!.length;
          if (!busy) void took();
          break;
        case WINDOW:
          credit += u32(p!);
          if (credit >= LOW) c.resume();
          break;
        case END:
          gotEnd = true;
          c.close();
          if (sentEnd) this.streams.delete(id);
          break;
        default: // it did not open, or it broke
          this.streams.delete(id);
          c.reset(open || p?.[0] === REFUSED ? PORT : HOST);
      }
    });
    // The gateway may send more once the pod has taken what came.
    const took = async () => {
      busy = true;
      await c.room();
      busy = false;
      if (owed < CREDIT / 4 || !this.streams.has(id)) return;
      this.#send(WINDOW, id, bytes32(owed));
      owed = 0;
    };
    c.on("connect", () => {});
    c.on("data", (d: Bytes) => {
      for (let i = 0; i < d.length; i += CHUNK) this.#send(DATA, id, d.subarray(i, i + CHUNK));
      credit -= d.length;
      if (credit < LOW) c.pause();
    });
    c.on("shutdown", () => {
      sentEnd = true;
      this.#send(END, id);
      if (gotEnd) this.streams.delete(id);
    });
    c.on("close", () => { if (this.streams.delete(id)) this.#send(CLOSE, id); });
  }

  /** Sends the packets of a UDP flow or a ping of the pod there (claimFlow of Network). */
  forward(flow: Flow) { flow.forward(flow.ip, flow.port, this.link); }

  /**
   * Asks the name server of the gateway.
   * @param query a DNS message
   * @param tcp whether the pod asks over TCP: then the answer may have any size
   * @returns the answer, null without one
   */
  resolve(query: Uint8Array, tcp = false): Promise<Uint8Array | null> {
    return new Promise((resolve) => {
      const id: number = this.#stream((type, p) => {
        this.streams.delete(id);
        resolve(type === DNS && p!.length ? p! : null);
      });
      this.#send(DNS, id, query, tcp ? TCP : UDP);
    });
  }

  #stream(receive: Receive) {
    this.streams.set(++this.last, receive);
    return this.last;
  }

  #open(proto: number, ip: number, port: number, receive: Receive) {
    const id = this.#stream(receive);
    this.#send(OPEN, id, Uint8Array.of(...bytes32(ip), port >>> 8, port & 255), proto);
    return id;
  }

  // first: a byte in front of the payload
  #send(type: number, id: number, payload?: ArrayLike<number>, first?: number) {
    const at = first === undefined ? HEADER : HEADER + 1, b = new Uint8Array(at + (payload?.length ?? 0));
    b[0] = type;
    b.set(bytes32(id), 1);
    if (first !== undefined) b[HEADER] = first;
    if (payload) b.set(payload, at);
    if (this.ws?.readyState === 1) this.ws.send(b);
    else if (type === OPEN || type === DNS || this.waiting.length) { // the rest is about streams that are gone
      this.waiting.push(b);
      if (!this.ws) this.#dial();
    }
  }

  #dial() {
    if (performance.now() - this.failed < PAUSE) { queueMicrotask(() => { if (!this.ws) this.#gone(); }); return; }
    let ws: Socket, opened = false;
    try {
      ws = this.dial();
    } catch (e) { // a Content Security Policy, or ws: from a page with https:
      console.warn("tabernetes: gateway:", e);
      this.failed = performance.now();
      queueMicrotask(() => this.#gone());
      return;
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      opened = true;
      for (const b of this.waiting.splice(0)) ws.send(b);
    };
    ws.onmessage = ({ data }) => {
      const b = new Uint8Array(data);
      this.streams.get(u32(b.subarray(1)))?.(b[0], b.subarray(HEADER));
    };
    ws.onclose = ({ code, reason }) => {
      if (!opened) {
        this.failed = performance.now();
        // a browser does not tell a page more than that
        console.warn(this.node ? "tabernetes: no Docker node opened a connection for the pods" : `tabernetes: the gateway ${this.name} did not open: it is not there, or it refuses the token or the origin of this page (its log says which)`);
      } else if (code !== 1000) console.warn(`tabernetes: the gateway ${this.name} closed the connection (${code}${reason ? `, ${reason}` : ""})`);
      this.ws = null;
      this.#gone();
    };
  }

  // Everything that was open ends with the WebSocket. The next packet makes a new one.
  #gone() {
    this.waiting = [];
    const streams = [...this.streams.values()];
    this.streams.clear();
    this.packets.clear();
    for (const receive of streams) receive(CLOSE);
    this.network?.flows.unlink(this.link);
  }

  // A packet of a flow, with the addresses that the other side sees (Flow.send).
  #packet(f: Uint8Array) {
    const v = new DataView(f.buffer, f.byteOffset, f.length), proto = f[23], at = ETH + (f[14] & 15) * 4, end = ETH + v.getUint16(16);
    const echo = proto === ICMP;
    // an answer of the pod to a ping, or an error about a datagram: nobody out there waits for it
    if (echo && f[at] !== ECHO) return;
    const from = v.getUint32(26), to = v.getUint32(30), port = echo ? v.getUint16(at + 4) : v.getUint16(at), toPort = echo ? port : v.getUint16(at + 2);
    const key = `${proto} ${port} ${to}:${toPort}`;
    let id = this.packets.get(key);
    if (id === undefined) {
      id = this.#open(proto, to, echo ? 0 : toPort, (type, p) => {
        if (type === DATA) {
          this.network!.flows.receive(echo ? echoReply(to, from, port, p!) : datagram(to, toPort, from, port, p!), this.link);
          return;
        }
        this.streams.delete(id!);
        if (this.packets.get(key) === id) this.packets.delete(key);
        // The server has ended a quiet flow (0), or the target or the server refuses the packets. A
        // ping has no answer then.
        if (p?.[0] && !echo) this.network!.flows.receive(unreachable(p[0] === REFUSED ? PORT : HOST, from, port, to, toPort), this.link);
      });
      this.packets.set(key, id);
    }
    // of a ping, the sequence number and what follows
    if (!(this.ws?.bufferedAmount! > QUEUE) && this.waiting.length < WAITING) this.#send(DATA, id, f.subarray(echo ? at + 6 : at + 8, end));
    this.network!.recycle(f);
  }
}

const u32 = (b: Uint8Array) => (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
const bytes32 = (n: number) => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255];

// packet is a frame with size bytes behind the header of IP. Flow.receive writes the addresses and
// the checksum of that header.
function packet(proto: number, from: number, to: number, size: number) {
  const f = new Uint8Array(ETH + IP + size), v = new DataView(f.buffer);
  f[12] = 8; // IPv4
  f[14] = 0x45;
  v.setUint16(16, IP + size);
  f[22] = 64;
  f[23] = proto;
  v.setUint32(26, from);
  v.setUint32(30, to);
  return { f, v, at: ETH + IP };
}

function datagram(from: number, fromPort: number, to: number, toPort: number, data: Uint8Array) {
  const { f, v, at } = packet(UDP, from, to, 8 + data.length);
  v.setUint16(at, fromPort);
  v.setUint16(at + 2, toPort);
  v.setUint16(at + 4, 8 + data.length); // no checksum
  f.set(data, at + 8);
  return f;
}

function echoReply(from: number, to: number, id: number, data: Uint8Array) {
  const { f, v, at } = packet(ICMP, from, to, 6 + data.length);
  v.setUint16(at + 4, id);
  f.set(data, at + 6);
  v.setUint16(at + 2, checksum(f, at, f.length));
  return f;
}

// unreachable is the ICMP error about a datagram of the pod: it has the header of that and 8 bytes more.
function unreachable(code: number, from: number, port: number, to: number, toPort: number) {
  const { f, v, at } = packet(ICMP, to, from, 8 + IP + 8), inner = at + 8, ports = inner + IP;
  f[at] = UNREACHABLE;
  f[at + 1] = code;
  f[inner] = 0x45;
  v.setUint16(inner + 2, IP + 8);
  f[inner + 8] = 64;
  f[inner + 9] = UDP;
  v.setUint32(inner + 12, from);
  v.setUint32(inner + 16, to);
  v.setUint16(ports, port);
  v.setUint16(ports + 2, toPort);
  return f;
}
