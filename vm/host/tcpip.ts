// The other end of eth0 of a pod: a small TCP/IP stack in JavaScript. It answers ARP, ping,
// DNS, NTP and UDP echo as the gateway, and ends the TCP connections of the pod here, because
// a page has no sockets. Port 80 of every other address goes out through fetch() (http.ts).
// What goes into the cluster and DNS are for the page (claimTCP, claimFlow, resolveDNS): the
// packets between two pods stay as their kernels made them (flows.ts).
//
// Made from src/browser/fake_network.js of v86 (https://github.com/copy/v86, with the changes
// of https://github.com/jkroepke/v86): Copyright (c) 2012, The v86 contributors, BSD 2-Clause
// License, licenses/v86.txt.
//
// The link to the kernel loses nothing and keeps the order, but the kernel may drop what it got: a
// firewall rule, the first packets of a connection that conntrack did not see from its start, a
// program that is late with accept(). So what the pod does not acknowledge goes out again (#again).
// The kernel offloads checksums and TCP segmentation (net.ts): a segment that comes in has any
// size up to 64 KiB, and nobody looks at the checksums of TCP and UDP: what goes to the kernel
// has none either.
//
// No Node.js API in here.
import { Flows, ICMP, TCP, UDP, PORT, checksum, isError, sealIP } from "./flows.ts";
import { serveHTTP } from "./http.ts";
import type { Flow } from "./flows.ts";
import type { Bytes, Deliver, Link, Timer } from "./types.ts";

const ETH_IPV4 = 0x0800, ETH_ARP = 0x0806;
const ETH_HEADER = 14, IP_HEADER = 20, UDP_HEADER = 8, TCP_HEADER = 20;
// A frame above LARGE bytes lives in a buffer of SPARE bytes (the largest frame and a bit), and
// the kernel that has read it hands the buffer back (Network.frame, recycle). New memory is what
// a frame costs: the engine clears it, and the first write to each of its pages is a page fault.
// Up to SPARES of them wait for the next frame.
export const SPARE = 65600;
const LARGE = 16384, SPARES = 64;
const FIN = 1, SYN = 2, RST = 4, PSH = 8, ACK = 16;

// RFC 6335, 6: the dynamic ports, for connections to the pod
const PORT_START = 49152, PORTS = 65536 - PORT_START;
// what we take without an acknowledgement (no window scaling)
const WINDOW = 64240;
// what waits for the pod at most, when the writer asks for room()
const HIGH_WATER = 1 << 20;
// ms until something goes out again that the pod did not acknowledge, then twice as long each time, up
// to a minute. Linux waits up to 200 ms with an acknowledgement.
const AGAIN = 500, LONGEST = 60000;
// A pod that did not answer so many times is gone (after two minutes).
const TRIES = 7;
// the first sequence number of our side: a SYN has it
const ISS = 1337;

// Names outside the cluster resolve to this address when nobody else answers; the Host header
// of the request says which site it is.
const OUTSIDE = [192, 168, 87, 1];
// seconds between 1900 (NTP) and 1970
const NTP_EPOCH = 2208988800;

const ip4 = (s: string | ArrayLike<number>) => (typeof s === "string" ? Uint8Array.from(s.split("."), Number) : Uint8Array.from(s));
const u32 = (b: ArrayLike<number>) => (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
// sequence numbers wrap around at 2^32: the distance from b to a
const ahead = (a: number, b: number) => (a - b) | 0;

// the MSS in the options of a SYN, 0 without one
function mssOption(b: Uint8Array, at: number, end: number) {
  while (at < end && b[at]) {
    if (b[at] === 1) { at++; continue; } // padding
    if (b[at] === 2) return b[at + 2] << 8 | b[at + 3];
    at += b[at + 1] || end;
  }
  return 0;
}

// Bytes that wait for room in the receive window of the pod.
class SendBuffer {
  declare buffer: Bytes;
  declare tail: number;
  declare length: number;

  constructor() {
    this.buffer = new Uint8Array(2048);
    this.tail = 0;
    this.length = 0;
  }

  write(src: Uint8Array) {
    let { buffer } = this;
    const total = this.length + src.length;
    if (total > buffer.length) {
      let size = buffer.length;
      while (size < total) size *= 2;
      const b = new Uint8Array(size);
      this.peek(b.subarray(0, this.length), 0);
      this.buffer = buffer = b;
      this.tail = 0;
    }
    const at = (this.tail + this.length) % buffer.length, first = Math.min(src.length, buffer.length - at);
    buffer.set(src.subarray(0, first), at);
    buffer.set(src.subarray(first), 0);
    this.length = total;
  }

  // fills dest with the bytes from offset on: they must be there
  peek(dest: Uint8Array, offset: number) {
    const { buffer } = this, at = (this.tail + offset) % buffer.length, first = Math.min(dest.length, buffer.length - at);
    dest.set(buffer.subarray(at, at + first), 0);
    dest.set(buffer.subarray(0, dest.length - first), first);
  }

  remove(n: number) {
    this.tail = (this.tail + n) % this.buffer.length;
    this.length -= n;
  }
}

// The name of a connection; podIP as in TCPConnection.
const keyOf = (podPort: number, ip: Uint8Array, port: number, podIP: Uint8Array | null) => `${podPort} ${ip.join(".")}:${port}${podIP ? ` ${podIP.join(".")}` : ""}`;

// The states of RFC 9293. There is no TIME-WAIT: a connection that is done is forgotten.
const SYN_RECEIVED = "syn-received", SYN_SENT = "syn-sent", ESTABLISHED = "established", FIN_WAIT_1 = "fin-wait-1",
  FIN_WAIT_2 = "fin-wait-2", CLOSE_WAIT = "close-wait", CLOSING = "closing", LAST_ACK = "last-ack", CLOSED = "closed";

/** A segment of the pod. */
interface Segment { seq: number; ack: number; flags: number; window: number; /** 0 without the option */ mss: number; data: Uint8Array }
/** What sendTCP takes beside the addresses. copy(dest) puts the size bytes of data into the frame. */
interface SendOptions {
  flags: number; seq: number; ack: number; window: number;
  size?: number;
  copy?: (dest: Uint8Array) => void;
  podIP?: Uint8Array | null;
}
/** The events of a connection, and what their listeners get. */
export interface ConnectionEvents { connect: undefined; data: Bytes; shutdown: undefined; close: undefined }
type Listener<E extends keyof ConnectionEvents> = (this: TCPConnection, value: ConnectionEvents[E]) => void;

/**
 * A TCP connection of the pod. on(event, fn), one listener per event:
 *   connect    the pod accepted a connection of connect()
 *   data       bytes of the pod: a view of the frame, copy what stays
 *   shutdown   the pod closed its side; it may still read
 *   close      the pod reset the connection, or does not answer any more
 */
export class TCPConnection {
  declare net: Network;
  declare key: string;
  declare ip: Uint8Array;
  declare port: number;
  declare podPort: number;
  declare podIP: Uint8Array | null;
  declare state: string;
  declare pending: boolean;
  declare syn: Bytes | null;
  declare listeners: { [E in keyof ConnectionEvents]?: Listener<E> };
  declare out: SendBuffer;
  declare inFlight: number;
  declare seq: number;
  declare ack: number;
  declare podWindow: number;
  declare segment: number;
  declare synAgain: boolean;
  declare closing: boolean;
  declare finState: string;
  declare unread: boolean;
  declare waiting: (() => void) | null;
  declare paused: boolean;
  declare timer: Timer | null;
  declare patience: number;
  declare tries: number;

  /**
   * @param o ip and port: the
   *   side that is not the pod; podIP: an address of the pod other than its own, or one behind it
   */
  constructor(net: Network, { key, ip, port, podPort, podIP = null }: { key: string; ip: Uint8Array; port: number; podPort: number; podIP?: Uint8Array | null }) {
    this.net = net;
    this.key = key;
    this.ip = ip;
    this.port = port;
    this.podPort = podPort;
    this.podIP = podIP;
    this.state = CLOSED;
    this.pending = false; // claimTCP took it: its SYN waits for accept(), forward() or reset()
    this.syn = null; // the frame of that SYN
    this.listeners = {};
    this.out = new SendBuffer();
    this.inFlight = 0; // bytes of out that are sent and not acknowledged: they start at seq
    this.seq = ISS + 1;
    this.ack = 0; // what we expect next of the pod
    this.podWindow = 0; // no window scaling is negotiated
    this.segment = net.segment; // what goes in one packet
    this.synAgain = false;
    this.closing = false; // close() was called
    this.finState = ""; // the state after the FIN, which waits until everything is acknowledged
    this.unread = false; // end() was called
    this.waiting = null; // room() that is not there yet
    this.paused = false; // pause(): the window is closed
    this.timer = null; // runs while the pod has to acknowledge something
    this.patience = AGAIN; // ms of the next one
    this.tries = 0; // what went out again since the pod sent something
  }

  on<E extends keyof ConnectionEvents>(event: E, fn: Listener<E>) { this.listeners[event] = fn as (typeof this.listeners)[E]; }
  #emit<E extends keyof ConnectionEvents>(event: E, value?: ConnectionEvents[E]) { this.listeners[event]?.call(this, value!); }

  // our FIN is out: it has the sequence number after the last byte
  get #finSent() { return this.closing && !this.finState; }

  #send(flags: number, { seq = this.seq + this.inFlight + (this.#finSent ? 1 : 0), ack = this.ack, window = this.paused ? 0 : WINDOW, size, copy }: Partial<Omit<SendOptions, "flags" | "podIP">> = {}) {
    this.net.sendTCP(this.ip, this.port, this.podPort, { flags, seq, ack, window, size, copy, podIP: this.podIP });
  }

  connect() {
    this.state = SYN_SENT;
    this.#send(SYN, { seq: ISS, ack: 0 });
    this.#watch();
  }

  // Does the pod have to answer? Bytes that wait for its window count too: the segment that opens
  // the window has no acknowledgement either.
  get #owed() {
    return this.state === SYN_SENT || this.out.length > 0 || (this.#finSent && this.state !== FIN_WAIT_2);
  }

  // One timer that runs on while it is needed, not one per segment: it looks whether the pod has
  // acknowledged something since the last time.
  #watch() {
    if (this.timer !== null || !this.#owed) return;
    const { seq } = this;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.#owed && this.seq === seq) this.#again();
      if (this.state !== CLOSED) this.#watch();
    }, this.patience);
    this.timer.unref?.(); // in Node.js it does not keep the process
  }

  #stopWatch() {
    clearTimeout(this.timer!);
    this.timer = null;
    this.patience = AGAIN;
  }

  #again() {
    if (++this.tries > TRIES) { this.reset(); this.#emit("close"); return; }
    this.patience = Math.min(this.patience * 2, LONGEST);
    if (this.state === SYN_SENT) this.#send(SYN, { seq: ISS, ack: 0 });
    else if (this.inFlight) this.#sendOut(0, this.inFlight);
    // the window is closed: an old sequence number, to which the pod answers with its window
    else if (this.out.length) this.#send(ACK, { seq: this.seq - 1 });
    else this.#send(ACK | FIN, { seq: this.seq });
  }

  /**
   * The other end of a connection that the pod opened is another pod: the kernels talk to each
   * other from the SYN on. The parameters are those of Flow.forward (flows.ts).
   */
  forward(ip: string, port: number, link: Link | null) {
    this.release();
    this.net.flows.open(TCP, this.podPort, u32(this.ip), this.port, this.syn!).forward(ip, port, link);
  }

  /** answers the SYN of a connection that the pod opened */
  accept() {
    this.pending = false;
    this.syn = null;
    this.net.connections.set(this.key, this);
    this.state = ESTABLISHED;
    this.#send(SYN | ACK, { seq: ISS });
    this.#pump();
  }

  /**
   * Refuses a connection that the pod opened, or aborts one.
   * @param code HOST (flows.ts): there is no such host
   */
  reset(code = PORT) {
    if (this.pending && code !== PORT) this.net.refuse(this.syn!, code);
    else this.#send(RST | ACK, this.state === SYN_RECEIVED ? { seq: 0 } : {});
    this.pending = false;
    this.release();
  }

  /** forgets a connection without an answer: the next SYN of the pod is a new one */
  drop() { this.release(); }

  /** the pod has ended the connection, or does not know it any more */
  lost() {
    this.release();
    this.#emit("close");
  }

  /** The SYN of this connection once more? Then the pod did not get our answer. */
  repeats(t: Segment) {
    if (this.state === SYN_SENT || ((t.seq + 1) >>> 0) !== this.ack) return false;
    if (!this.pending) this.#send(SYN | ACK, { seq: ISS });
    return true;
  }

  release() {
    this.state = CLOSED;
    this.#stopWatch();
    if (this.net.connections.get(this.key) === this) this.net.connections.delete(this.key);
    this.#drained();
  }

  /**
   * Resolves when the pod has taken most of what was written, or the connection is gone: a
   * writer with a lot of data waits for it. One writer at a time.
   */
  room(): Promise<void> {
    if (this.state === CLOSED || this.out.length < HIGH_WATER) return Promise.resolve();
    return new Promise((resolve) => { this.waiting = resolve; });
  }

  /** Closes the window: the pod stops to send. What is on its way still comes (up to WINDOW). */
  pause() { this.paused = true; }

  /** Opens the window again. */
  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this.state === ESTABLISHED || this.state === FIN_WAIT_1 || this.state === FIN_WAIT_2) this.#send(ACK);
  }

  #drained() {
    this.waiting?.();
    this.waiting = null;
  }

  // a SYN of the pod: accept(), forward() or reset() answers it
  opened(t: Segment, frame: Bytes) {
    this.syn = frame;
    this.state = SYN_RECEIVED;
    this.ack = (t.seq + 1) >>> 0;
    this.podWindow = t.window;
    this.#limit(t);
  }

  // The other side may sit behind a link with a smaller MTU than eth0 (a pod of a node with
  // flannel), and nobody fragments on the way: then it gets single segments of the MSS that it
  // announced.
  #limit(t: Segment) {
    if (t.mss && t.mss < this.net.mss) this.segment = t.mss;
  }

  /** a segment of the pod */
  receive(t: Segment) {
    this.podWindow = t.window;
    this.tries = 0;
    if (t.flags & RST) { this.lost(); return; }
    if (this.state === SYN_SENT) {
      if ((t.flags & (SYN | ACK)) === (SYN | ACK)) {
        this.ack = (t.seq + 1) >>> 0;
        this.#limit(t);
        this.state = ESTABLISHED;
        this.#stopWatch();
        this.#send(ACK);
        this.#emit("connect");
        this.#pump();
      } else if ((t.flags & ACK) && !this.synAgain) {
        // Not an answer to our SYN: the pod still has an old connection on this port
        // (TIME-WAIT). Reset that one and ask again (RFC 9293, 3.10.7.3), else nobody answers.
        this.synAgain = true;
        this.#send(RST, { seq: t.ack, ack: 0, window: 0 });
        this.connect();
      }
      return;
    }
    if (t.flags & SYN) {
      // the pod did not get our answer to its SYN, or had no room for the connection
      if (t.flags & ACK) this.#send(ACK);
      return;
    }

    if (t.flags & ACK) {
      const n = ahead(t.ack, this.seq);
      if (n > 0) {
        const acked = Math.min(n, this.inFlight);
        this.out.remove(acked);
        this.inFlight -= acked;
        this.seq = (this.seq + acked) >>> 0;
        if (this.patience > AGAIN) this.#stopWatch();
        if (this.out.length < HIGH_WATER) this.#drained();
      }
      const finAcked = this.#finSent && ahead(t.ack, this.seq) > 0;
      if (finAcked && (this.state === CLOSING || this.state === LAST_ACK)) { this.release(); return; }
      if (finAcked && this.state === FIN_WAIT_1) this.state = FIN_WAIT_2;
    }

    const { data } = t;
    if (t.seq !== this.ack) {
      // a keep-alive (one before what we expect), or something that we have already
      if (data.length || (t.flags & FIN) || ahead(this.ack, t.seq) === 1) this.#send(ACK);
    } else if (data.length || (t.flags & FIN)) {
      const fin = t.flags & FIN;
      // nobody reads it (end), and the pod has all that was written for it
      if (data.length && this.unread && this.#finSent) { this.reset(); return; }
      this.ack = (this.ack + data.length + (fin ? 1 : 0)) >>> 0;
      this.#send(ACK);
      if (data.length && !this.unread) this.#emit("data", data as Bytes);
      if (fin) this.#peerClosed();
    }
    this.#pump();
  }

  #peerClosed() {
    switch (this.state) {
      case ESTABLISHED:
        this.state = CLOSE_WAIT;
        if (this.finState) this.finState = LAST_ACK; // close() still waits for its data
        break;
      case FIN_WAIT_1: this.state = CLOSING; break; // until the pod acknowledges our FIN
      case FIN_WAIT_2: this.release(); break;
      default: return;
    }
    this.#emit("shutdown");
  }

  write(data: Uint8Array) {
    if (!this.closing) this.out.write(data);
    this.#pump();
  }

  /** a FIN after everything that was written; the pod may still send */
  close() {
    if (this.closing) return;
    if (this.pending) { this.reset(); return; }
    this.closing = true;
    if (this.state === ESTABLISHED) this.finState = FIN_WAIT_1;
    else if (this.state === CLOSE_WAIT) this.finState = LAST_ACK;
    else { this.release(); return; }
    this.#pump();
  }

  /**
   * As close(), and nobody reads what the pod still sends: once everything that was written is there, data of
   * the pod gets a RST, as from a kernel whose program has closed the socket. Else the pod would send on for
   * nobody, or wait forever for a closed window.
   */
  end() {
    this.unread = true;
    this.resume();
    this.close();
  }

  // Sends what the window of the pod takes, not one segment per acknowledgement: the pod
  // acknowledges every second segment, or after a delay.
  #pump() {
    if (this.state === CLOSED || this.state === SYN_SENT || this.state === SYN_RECEIVED) return;
    const limit = Math.min(this.out.length, this.podWindow);
    if (this.inFlight < limit) {
      this.#sendOut(this.inFlight, limit);
      this.inFlight = limit;
    }
    if (this.finState && !this.out.length) {
      this.state = this.finState;
      this.finState = "";
      this.#send(ACK | FIN, { seq: this.seq });
    }
    this.#watch();
  }

  // sends the bytes of out between two offsets
  #sendOut(from: number, to: number) {
    for (let size; from < to; from += size) {
      size = Math.min(this.segment, to - from);
      this.#send(from + size === this.out.length ? ACK | PSH : ACK, { seq: this.seq + from, size, copy: (dest) => this.out.peek(dest, from) });
    }
  }
}

/** The network of one pod. */
export class Network {
  declare mac: Bytes;
  declare podMAC: Bytes;
  declare mss: number;
  declare segment: number;
  declare deliver: Deliver;
  declare connections: Map<string, TCPConnection>; // "<pod port> <ip>:<port>" -> TCPConnection
  /** the packets to and from other pods */
  declare flows: Flows;
  declare fragments: Map<string, { head: Uint8Array; parts: Uint8Array[]; size: number }>; // datagrams that are not complete
  /** buffers of SPARE bytes that nobody uses */
  declare spares: ArrayBuffer[];
  declare nextPort: number;
  declare nextID: number; // of IP packets that may be cut into fragments
  declare ip: Bytes;
  declare gateway: Bytes;
  // ---- hooks of the page ----
  /**
   * A connection that the pod opens (c.ip, c.port). True: the caller answers it later with
   * c.accept(), c.forward(), c.reset() or c.drop(). Repeated SYNs are ignored meanwhile.
   */
  declare claimTCP: ((c: TCPConnection) => boolean) | null;
  /**
   * The first packet of the pod to an address and port with UDP, or a ping (flow.proto;
   * flow.ip, flow.port). True: the caller answers it later with flow.forward(), flow.reset(),
   * flow.drop() or, a ping, flow.accept(). The packets wait meanwhile.
   */
  declare claimFlow: ((flow: Flow) => boolean) | null;
  /**
   * A DNS query. A promise of the message of the answer, or undefined: every name is OUTSIDE.
   */
  declare resolveDNS: ((query: Bytes) => Promise<Uint8Array | null> | undefined) | null;
  /**
   * An IP packet to another address than the gateway, before anything here looks at it. True:
   * the caller took it (a copy: the packet is a view of the frame) and brings it to another
   * kernel, with inject() there. For nodes that are neighbours; its checksums are missing and it is as
   * large as the kernel made it.
   */
  declare claimIP: ((packet: Uint8Array, to: Uint8Array) => boolean) | null;
  declare fetch: typeof fetch;
  /**
   * Calls fn once the kernel of the pod gives its thread away, or a moment later while it stays
   * busy (boot() of kernel.ts): what the pod sends in one run can go on in one piece.
   */
  declare defer: (fn: () => void) => void;

  /**
   * @param o.ip of the pod
   * @param o.gateway our address
   * @param o.deliver takes a frame for the pod
   */
  constructor({ ip, gateway, mtu = 1500, deliver }: { ip: string; gateway: string; mtu?: number; deliver: Deliver }) {
    this.mac = Uint8Array.of(0x52, 0x54, 0, 1, 2, 3);
    this.podMAC = new Uint8Array(6);
    this.mss = mtu - IP_HEADER - TCP_HEADER;
    // What goes to the pod in one packet: as many segments as an IP packet can hold, as the GRO
    // of a real network card hands them to the kernel.
    this.segment = this.mss * Math.floor((65535 - IP_HEADER - TCP_HEADER) / this.mss);
    this.deliver = deliver;
    this.connections = new Map();
    this.flows = new Flows(this);
    this.fragments = new Map();
    this.spares = [];
    this.nextPort = Math.random() * PORTS | 0;
    this.nextID = 0;
    this.claimTCP = null;
    this.claimFlow = null;
    this.resolveDNS = null;
    this.claimIP = null;
    this.fetch = (...args) => fetch(...args);
    this.defer = (fn) => queueMicrotask(fn);
    this.setAddress(ip, gateway);
  }

  /** Gives the pod another address (a kernel that booted before its pod was known). */
  setAddress(ip?: string, gateway?: string) {
    if (ip) this.flows.address = u32(this.ip = ip4(ip));
    if (gateway) this.flows.gateway = u32(this.gateway = ip4(gateway));
  }

  /**
   * Opens a connection to a port of the pod.
   * @param from the address that the pod sees, the gateway without it
   * @param to an address of the pod other than its own: 127.0.0.1 is
   *   what listens for the pod alone. The kernel needs route_localnet for it (init.c).
   */
  connect(podPort: number, from?: string | Uint8Array, to?: string | Uint8Array) {
    const ip = from ? ip4(from) : this.gateway, podIP = to && u32(ip4(to)) !== this.flows.address ? ip4(to) : null;
    // One port after the other: the pod keeps a closed connection in TIME-WAIT for a minute,
    // and random ports hit one of them after ~150 connections.
    for (let i = 0; i < PORTS; i++) {
      const port = PORT_START + this.nextPort, key = keyOf(podPort, ip, port, podIP);
      this.nextPort = (this.nextPort + 1) % PORTS;
      if (this.connections.has(key) || this.flows.taken(TCP, podPort, u32(ip), port)) continue;
      const c = new TCPConnection(this, { key, ip, port, podPort, podIP });
      this.connections.set(key, c);
      c.connect();
      return c;
    }
    throw new Error("no port is free for a connection to the pod");
  }

  /** A frame of the pod, in a buffer of its own that the network keeps. */
  receive(f: Bytes) {
    let v = new DataView(f.buffer, f.byteOffset, f.byteLength);
    if (f.length < ETH_HEADER + IP_HEADER) return;
    const type = v.getUint16(12);
    if (type === ETH_ARP) { this.#arp(f, v); return; }
    // nobody listens to broadcasts and multicasts
    if (type !== ETH_IPV4 || f[14] >> 4 !== 4 || f[0] & 1) return;
    if (this.claimIP && v.getUint32(30) !== u32(this.gateway) && this.claimIP(f.subarray(ETH_HEADER, ETH_HEADER + v.getUint16(16)), f.subarray(30, 34))) { this.recycle(f); return; }
    if (v.getUint16(20) & 0x3fff) {
      f = this.#reassemble(f, v)!;
      if (!f) return;
      v = new DataView(f.buffer);
    }
    const at = ETH_HEADER + (f[14] & 15) * 4, end = Math.min(ETH_HEADER + v.getUint16(16), f.length);
    // a raw socket can send anything
    if (at < ETH_HEADER + IP_HEADER || end - at < 8) return;
    switch (f[23]) {
      case TCP: if (end - at >= TCP_HEADER) this.#tcp(f, v, at, end); break;
      case UDP: this.#udp(f, v, at, end); break;
      case ICMP: this.#icmp(f, v, at); break;
    }
  }

  // The kernel sends a datagram that is larger than the MTU in fragments, in their order. The
  // whole one goes on: a kernel takes packets of any size.
  #reassemble(f: Bytes, v: DataView) {
    const offset = (v.getUint16(20) & 0x1fff) * 8, more = v.getUint16(20) & 0x2000;
    const at = ETH_HEADER + (f[14] & 15) * 4, end = Math.min(ETH_HEADER + v.getUint16(16), f.length);
    const id = `${f[23]} ${v.getUint16(18)} ${v.getUint32(30)}`;
    let d = this.fragments.get(id);
    if (!offset) {
      this.fragments.set(id, d = { head: f.subarray(0, at), parts: [], size: 0 });
      // one that the kernel did not send to its end
      if (this.fragments.size > 64) this.fragments.delete(this.fragments.keys().next().value!);
    }
    if (!d || d.size !== offset) { this.fragments.delete(id); return null; }
    d.parts.push(f.subarray(at, end));
    d.size += end - at;
    if (more) return null;
    this.fragments.delete(id);
    const size = d.head.length + d.size;
    if (size - ETH_HEADER > 65535) return null;
    const b = new Uint8Array(size);
    b.set(d.head);
    let to = d.head.length;
    for (const p of d.parts) { b.set(p, to); to += p.length; }
    const w = new DataView(b.buffer);
    w.setUint16(16, size - ETH_HEADER);
    w.setUint16(20, 0);
    sealIP(w, b);
    return b;
  }

  // The gateway answers for every address but the one of the pod: the other pods of the node
  // are neighbours in its subnet.
  #arp(f: Bytes, v: DataView) {
    if (v.getUint16(16) !== ETH_IPV4 || f.length < ETH_HEADER + 28) return;
    const from = v.getUint32(28), of = v.getUint32(38);
    // the pod may give its card another MAC address
    if (from === this.flows.address) this.podMAC.set(f.subarray(22, 28));
    // Before a kernel or a program takes an address for the pod, it asks whether somebody has it (from
    // 0.0.0.0), and then tells it to all, as a question about itself (RFC 5227): nobody else has it.
    if (v.getUint16(20) !== 1 || !from || of === from || of === this.flows.address) return;
    const b = new Uint8Array(ETH_HEADER + 28), r = new DataView(b.buffer);
    b.set(f.subarray(6, 12), 0);
    b.set(this.mac, 6);
    r.setUint16(12, ETH_ARP);
    r.setUint16(14, 1);
    r.setUint16(16, ETH_IPV4);
    b[18] = 6;
    b[19] = 4;
    r.setUint16(20, 2);
    b.set(this.mac, 22);
    b.set(f.subarray(38, 42), 28);
    b.set(f.subarray(22, 28), 32);
    b.set(f.subarray(28, 32), 38);
    this.deliver(b);
  }

  /**
   * A frame of n bytes; a large one is in a buffer that was used before, and is not cleared.
   */
  frame(n: number) {
    if (n <= LARGE || n > SPARE) return new Uint8Array(n);
    return new Uint8Array(this.spares.pop() ?? new ArrayBuffer(SPARE), 0, n);
  }

  /**
   * Nobody reads the frame anymore: the next large frame may use its buffer.
   */
  recycle(frame: Bytes) {
    if (frame.buffer.byteLength === SPARE && this.spares.length < SPARES) this.spares.push(frame.buffer);
  }

  /** An IP packet from another kernel (claimIP) for this one. mayDrop: as deliver of net.ts. */
  inject(packet: Uint8Array, mayDrop?: boolean) {
    const b = new Uint8Array(ETH_HEADER + packet.length);
    b.set(this.podMAC, 0);
    b.set(this.mac, 6);
    b[12] = ETH_IPV4 >> 8;
    b.set(packet, ETH_HEADER);
    this.deliver(b, mayDrop);
  }

  // Sends an IP packet to the pod: fill(frame, offset) writes its size bytes of payload.
  #ip(proto: number, from: ArrayLike<number>, size: number, fill: (frame: Bytes, offset: number, v: DataView) => void, to: Uint8Array = this.ip) {
    const b = this.frame(ETH_HEADER + IP_HEADER + size), v = new DataView(b.buffer);
    // the headers count on zeroes where they write nothing
    if (b.buffer.byteLength === SPARE) b.fill(0, 0, ETH_HEADER + IP_HEADER + TCP_HEADER + 4);
    b.set(this.podMAC, 0);
    b.set(this.mac, 6);
    v.setUint16(12, ETH_IPV4);
    b[14] = 0x45;
    v.setUint16(16, IP_HEADER + size);
    // Do not fragment. But a pod behind a node has a smaller MTU than eth0, and nothing else tells that an answer
    // over UDP or to a ping is too large for it.
    if (proto === TCP) b[20] = 0x40;
    else v.setUint16(18, this.nextID = this.nextID + 1 & 0xffff);
    b[22] = 64;
    b[23] = proto;
    b.set(from, 26);
    b.set(to, 30);
    v.setUint16(24, checksum(b, ETH_HEADER, ETH_HEADER + IP_HEADER));
    fill(b, ETH_HEADER + IP_HEADER, v);
    this.deliver(b);
  }

  /**
   * Answers a packet of the pod that nobody takes: a RST on TCP, else an ICMP error.
   * @param code of "destination unreachable": HOST or PORT
   */
  refuse(f: Bytes, code: number) {
    const v = new DataView(f.buffer, f.byteOffset, f.length), at = ETH_HEADER + (f[14] & 15) * 4;
    if (f[23] === TCP && code === PORT) {
      this.sendTCP(f.subarray(30, 34), v.getUint16(at + 2), v.getUint16(at), { flags: RST | ACK, seq: 0, ack: v.getUint32(at + 4) + 1, window: 0, podIP: f.subarray(26, 30) });
      return;
    }
    // the header of the packet and the first 8 bytes behind it
    const about = f.subarray(ETH_HEADER, Math.min(at + 8, f.length));
    this.#ip(ICMP, this.gateway, 8 + about.length, (b, o, r) => {
      b[o] = 3;
      b[o + 1] = code;
      b.set(about, o + 8);
      r.setUint16(o + 2, checksum(b, o, b.length));
    }, f.subarray(26, 30));
  }

  // Hands a packet to its flow: one that is there, or a new one that the page claims.
  #flow(proto: number, f: Bytes, podPort: number, ip: number, port: number) {
    let flow = this.flows.find(proto, podPort, ip, port);
    if (flow && (flow.pending || !flow.stale)) { flow.send(f); return true; }
    if (!this.claimFlow) return false;
    if (flow) flow.renew(f);
    else flow = this.flows.open(proto, podPort, ip, port, f);
    if (this.claimFlow(flow)) return true;
    this.flows.forget(flow);
    return false;
  }

  #icmp(f: Bytes, v: DataView, at: number) {
    const type = f[at], id = v.getUint16(at + 4), to = v.getUint32(30);
    if (isError(type)) { this.flows.sendError(f, v, at); return; }
    if (type === 0) { this.flows.find(ICMP, id, to, id)?.send(f); return; }
    if (type === 8 && !this.#flow(ICMP, f, id, to, id)) this.pong(f);
  }

  /** Answers a ping of the pod, from the address that it asked. */
  pong(f: Bytes) {
    const v = new DataView(f.buffer, f.byteOffset, f.length), at = ETH_HEADER + (f[14] & 15) * 4, end = Math.min(ETH_HEADER + v.getUint16(16), f.length);
    this.#ip(ICMP, f.subarray(30, 34), end - at, (b, o, r) => {
      b.set(f.subarray(at + 4, end), o + 4);
      r.setUint16(o + 2, checksum(b, o, o + end - at));
    }, f.subarray(26, 30));
  }

  #udp(f: Bytes, v: DataView, at: number, end: number) {
    const from = v.getUint16(at), port = v.getUint16(at + 2), to = f.subarray(30, 34);
    if (this.#flow(UDP, f, from, v.getUint32(30), port)) return;
    const data = f.subarray(at + UDP_HEADER, end);
    const reply = (answer: Uint8Array) => this.#ip(UDP, to, UDP_HEADER + answer.length, (b, o, r) => {
      r.setUint16(o, port);
      r.setUint16(o + 2, from);
      r.setUint16(o + 4, UDP_HEADER + answer.length);
      b.set(answer, o + UDP_HEADER);
    }, f.subarray(26, 30));
    // An answer comes from the address that was asked: glibc and musl drop others.
    if (port === 53) (this.resolveDNS?.(data.slice()) ?? Promise.resolve(outsideDNS(data))).then((a) => a && reply(a), () => {});
    else if (port === 123 && data.length >= 48) reply(ntp(data));
    else if (port === 8) reply(data);
    else this.refuse(f, PORT); // nothing listens
  }

  #tcp(f: Bytes, v: DataView, at: number, end: number) {
    const podPort = v.getUint16(at), port = v.getUint16(at + 2), to = f.subarray(30, 34);
    // An answer goes to the address that asked. A node has pods behind it, and their packets come as
    // they are until a rule of flanneld gives them the address of the node.
    const podIP = v.getUint32(26) === this.flows.address ? null : f.slice(26, 30);
    const flow = this.flows.find(TCP, podPort, v.getUint32(30), port);
    if (flow) {
      if (!flow.closed || (f[at + 13] & (SYN | ACK)) !== SYN) { flow.send(f); return; }
      this.flows.forget(flow); // a new connection on the ports of one that ended
    }
    const t = { seq: v.getUint32(at + 4), ack: v.getUint32(at + 8), flags: f[at + 13], window: v.getUint16(at + 14), mss: f[at + 13] & SYN ? mssOption(f, at + TCP_HEADER, at + (f[at + 12] >> 4) * 4) : 0, data: f.subarray(at + (f[at + 12] >> 4) * 4, end) };
    const key = keyOf(podPort, to, port, podIP);
    let c = this.connections.get(key);
    if ((t.flags & (SYN | ACK)) === SYN) {
      if (c?.repeats(t)) return;
      c?.lost();
      c = new TCPConnection(this, { key, ip: to.slice(), port, podPort, podIP });
      c.opened(t, f);
      if (this.claimTCP?.(c)) {
        c.pending = true;
        this.connections.set(key, c);
      } else if (port === 80) {
        serveHTTP(c, this);
        c.accept();
      } else {
        c.reset(); // nothing listens
      }
      return;
    }
    if (c) { c.receive(t); return; }
    // a connection that is gone (RFC 9293, 3.10.7.1)
    if (t.flags & RST) return;
    this.sendTCP(to, port, podPort, t.flags & ACK
      ? { flags: RST, seq: t.ack, ack: 0, window: 0, podIP }
      : { flags: RST | ACK, seq: 0, ack: t.seq + t.data.length + (t.flags & FIN), window: 0, podIP });
  }

  // copy(dest) puts the size bytes of data into the frame
  sendTCP(from: ArrayLike<number>, port: number, podPort: number, { flags, seq, ack, window, size = 0, copy, podIP }: SendOptions) {
    // Without the MSS the pod sends segments of 536 bytes.
    const header = flags & SYN ? TCP_HEADER + 4 : TCP_HEADER;
    this.#ip(TCP, from, header + size, (b, o, v) => {
      v.setUint16(o, port);
      v.setUint16(o + 2, podPort);
      v.setUint32(o + 4, seq);
      v.setUint32(o + 8, ack);
      b[o + 12] = header << 2;
      b[o + 13] = flags;
      v.setUint16(o + 14, window);
      if (flags & SYN) {
        v.setUint16(o + 20, 0x0204);
        v.setUint16(o + 22, this.mss);
      }
      copy?.(b.subarray(o + header));
    }, podIP ?? this.ip);
  }
}

// Answers a DNS query without the page: every name has the address OUTSIDE.
function outsideDNS(q: Uint8Array) {
  if (q.length < 17) return null;
  let end = 12;
  while (q[end]) end += q[end] + 1;
  end += 5;
  if (end > q.length) return null;
  const a = q[end - 4] === 0 && q[end - 3] === 1; // an A record
  const r = new Uint8Array(end + (a ? 16 : 0));
  r.set(q.subarray(0, end));
  r.set([0x81, 0x80, 0, 1, 0, a ? 1 : 0, 0, 0, 0, 0], 2);
  if (a) r.set([0xc0, 12, 0, 1, 0, 1, 0, 0, 2, 88, 0, 4, ...OUTSIDE], end);
  return r;
}

function ntp(q: Uint8Array) {
  const r = q.slice(0, 48), v = new DataView(r.buffer), now = Date.now();
  const stamp = (at: number) => {
    v.setUint32(at, now / 1000 + NTP_EPOCH);
    v.setUint32(at + 4, now % 1000 / 1000 * 2 ** 32);
  };
  r[0] = 4 << 3 | 4; // version 4, a server
  r[1] = 2; // stratum
  r[2] = 10; // poll
  r.copyWithin(24, 40, 48); // the time of the client
  stamp(32);
  stamp(40);
  return r;
}
