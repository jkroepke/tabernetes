// The other end of eth0 of a pod: a small TCP/IP stack in JavaScript. It answers ARP, ping,
// DNS, NTP and UDP echo as the gateway, and ends the TCP connections of the pod here, because
// a page has no sockets. Port 80 of every other address goes out through fetch() (http.mjs);
// connections into the cluster and DNS are for the page (claimTCP, resolveDNS).
//
// Made from src/browser/fake_network.js of v86 (https://github.com/copy/v86, with the changes
// of https://github.com/jkroepke/v86): Copyright (c) 2012, The v86 contributors, BSD 2-Clause
// License, licenses/v86.txt.
//
// The link to the kernel loses nothing and keeps the order, so there is no retransmission and
// no reassembly. The kernel offloads checksums and TCP segmentation (net.mjs): a segment that
// comes in has any size up to 64 KiB, and nobody looks at the checksums of TCP and UDP: what
// goes to the kernel has none either.
//
// No Node.js API in here.
import { serveHTTP } from "./http.mjs";

const ETH_IPV4 = 0x0800, ETH_ARP = 0x0806;
const ICMP = 1, TCP = 6, UDP = 17;
const ETH_HEADER = 14, IP_HEADER = 20, UDP_HEADER = 8, TCP_HEADER = 20;
const FIN = 1, SYN = 2, RST = 4, PSH = 8, ACK = 16;

// RFC 6335, 6: the dynamic ports, for connections to the pod
const PORT_START = 49152, PORTS = 65536 - PORT_START;
// what we take without an acknowledgement (no window scaling)
const WINDOW = 64240;
// what waits for the pod at most, when the writer asks for room()
const HIGH_WATER = 1 << 20;
// the first sequence number of our side: a SYN has it
const ISS = 1337;

// Names outside the cluster resolve to this address when nobody else answers; the Host header
// of the request says which site it is.
const OUTSIDE = [192, 168, 87, 1];
// seconds between 1900 (NTP) and 1970
const NTP_EPOCH = 2208988800;

const ip4 = (s) => (typeof s === "string" ? Uint8Array.from(s.split("."), Number) : Uint8Array.from(s));
const u32 = (b) => (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
// sequence numbers wrap around at 2^32: the distance from b to a
const ahead = (a, b) => (a - b) | 0;

// the internet checksum (RFC 1071) of b[from..to)
function checksum(b, from, to) {
  let sum = 0;
  const end = from + ((to - from) & ~1);
  for (let i = from; i < end; i += 2) sum += b[i] << 8 | b[i + 1];
  if (end < to) sum += b[end] << 8;
  while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
  return ~sum & 0xffff;
}

// the MSS in the options of a SYN, 0 without one
function mssOption(b, at, end) {
  while (at < end && b[at]) {
    if (b[at] === 1) { at++; continue; } // padding
    if (b[at] === 2) return b[at + 2] << 8 | b[at + 3];
    at += b[at + 1] || end;
  }
  return 0;
}

// Bytes that wait for room in the receive window of the pod.
class SendBuffer {
  constructor() {
    this.buffer = new Uint8Array(2048);
    this.tail = 0;
    this.length = 0;
  }

  write(src) {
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
  peek(dest, offset) {
    const { buffer } = this, at = (this.tail + offset) % buffer.length, first = Math.min(dest.length, buffer.length - at);
    dest.set(buffer.subarray(at, at + first), 0);
    dest.set(buffer.subarray(0, dest.length - first), first);
  }

  remove(n) {
    this.tail = (this.tail + n) % this.buffer.length;
    this.length -= n;
  }
}

// The states of RFC 9293. There is no TIME-WAIT: a connection that is done is forgotten.
const SYN_RECEIVED = "syn-received", SYN_SENT = "syn-sent", ESTABLISHED = "established", FIN_WAIT_1 = "fin-wait-1",
  FIN_WAIT_2 = "fin-wait-2", CLOSE_WAIT = "close-wait", CLOSING = "closing", LAST_ACK = "last-ack", CLOSED = "closed";

/**
 * A TCP connection of the pod. on(event, fn), one listener per event:
 *   connect    the pod accepted a connection of connect()
 *   data       bytes of the pod: a view of the frame, copy what stays
 *   shutdown   the pod closed its side; it may still read
 *   close      the pod reset the connection
 */
export class TCPConnection {
  /**
   * @param {Network} net
   * @param {{key: string, ip: Uint8Array, port: number, podPort: number}} o ip and port: the
   *   side that is not the pod
   */
  constructor(net, { key, ip, port, podPort }) {
    this.net = net;
    this.key = key;
    this.ip = ip;
    this.port = port;
    this.podPort = podPort;
    this.state = CLOSED;
    this.pending = false; // claimTCP took it: its SYN waits for accept() or reset()
    this.listeners = {};
    this.out = new SendBuffer();
    this.inFlight = 0; // bytes of out that are sent and not acknowledged: they start at seq
    this.seq = ISS + 1;
    this.ack = 0; // what we expect next of the pod
    this.podWindow = 0; // no window scaling is negotiated
    this.mss = net.mss; // of what we send
    this.synAgain = false;
    this.closing = false; // close() was called
    this.finState = ""; // the state after the FIN, which waits until everything is acknowledged
    this.waiting = null; // room() that is not there yet
    this.paused = false; // pause(): the window is closed
  }

  on(event, fn) { this.listeners[event] = fn; }
  #emit(event, value) { this.listeners[event]?.call(this, value); }

  // our FIN is out: it has the sequence number after the last byte
  get #finSent() { return this.closing && !this.finState; }

  #send(flags, { seq = this.seq + this.inFlight + (this.#finSent ? 1 : 0), ack = this.ack, window = this.paused ? 0 : WINDOW, size, copy } = {}) {
    this.net.sendTCP(this.ip, this.port, this.podPort, { flags, seq, ack, window, size, copy });
  }

  connect() {
    this.state = SYN_SENT;
    this.#send(SYN, { seq: ISS, ack: 0 });
  }

  /** answers the SYN of a connection that the pod opened */
  accept() {
    this.pending = false;
    this.net.connections.set(this.key, this);
    this.state = ESTABLISHED;
    this.#send(SYN | ACK, { seq: ISS });
    this.#pump();
  }

  /** refuses a connection that the pod opened, or aborts one */
  reset() {
    this.pending = false;
    this.#send(RST | ACK, this.state === SYN_RECEIVED ? { seq: 0 } : {});
    this.release();
  }

  release() {
    this.state = CLOSED;
    this.net.forget(this);
    this.#drained();
  }

  /**
   * Resolves when the pod has taken most of what was written, or the connection is gone: a
   * writer with a lot of data waits for it. One writer at a time.
   * @returns {Promise<void>}
   */
  room() {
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

  // a SYN of the pod: accept() or reset() answers it
  opened(t) {
    this.state = SYN_RECEIVED;
    this.ack = (t.seq + 1) >>> 0;
    this.podWindow = t.window;
    this.#limit(t);
  }

  // The MSS that the other side announced: it may sit behind a link with a smaller MTU than
  // eth0 (a pod of a node with flannel), and nobody fragments or sends again on the way.
  #limit(t) {
    if (t.mss) this.mss = Math.min(this.mss, t.mss);
  }

  /** a segment of the pod */
  receive(t) {
    this.podWindow = t.window;
    if (t.flags & RST) {
      this.release();
      this.#emit("close");
      return;
    }
    if (this.state === SYN_SENT) {
      if ((t.flags & (SYN | ACK)) === (SYN | ACK)) {
        this.ack = (t.seq + 1) >>> 0;
        this.#limit(t);
        this.state = ESTABLISHED;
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
    if (t.flags & SYN) return;

    if (t.flags & ACK) {
      const n = ahead(t.ack, this.seq);
      if (n > 0) {
        const acked = Math.min(n, this.inFlight);
        this.out.remove(acked);
        this.inFlight -= acked;
        this.seq = (this.seq + acked) >>> 0;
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
      this.ack = (this.ack + data.length + (fin ? 1 : 0)) >>> 0;
      this.#send(ACK);
      if (data.length) this.#emit("data", data);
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

  write(data) {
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

  // Sends what the window of the pod takes, not one segment per acknowledgement: the pod
  // acknowledges every second segment, or after a delay.
  #pump() {
    if (this.state === CLOSED || this.state === SYN_SENT || this.state === SYN_RECEIVED) return;
    const limit = Math.min(this.out.length, this.podWindow);
    while (this.inFlight < limit) {
      const size = Math.min(this.mss, limit - this.inFlight);
      this.#send(this.inFlight + size === this.out.length ? ACK | PSH : ACK, { size, copy: (dest) => this.out.peek(dest, this.inFlight) });
      this.inFlight += size;
    }
    if (this.finState && !this.out.length) {
      this.state = this.finState;
      this.finState = "";
      this.#send(ACK | FIN, { seq: this.seq });
    }
  }
}

/** The network of one pod. */
export class Network {
  /**
   * @param {object} o
   * @param {string} o.ip of the pod
   * @param {string} o.gateway our address
   * @param {number} [o.mtu]
   * @param {(frame: Uint8Array) => void} o.deliver takes a frame for the pod
   */
  constructor({ ip, gateway, mtu = 1500, deliver }) {
    this.ip = ip4(ip);
    this.gateway = ip4(gateway);
    this.mac = Uint8Array.of(0x52, 0x54, 0, 1, 2, 3);
    this.podMAC = new Uint8Array(6);
    this.mss = mtu - IP_HEADER - TCP_HEADER;
    this.deliver = deliver;
    this.connections = new Map(); // "<pod port> <ip>:<port>" -> TCPConnection
    this.nextPort = Math.random() * PORTS | 0;
    // ---- hooks of the page ----
    /**
     * A connection that the pod opens (c.ip, c.port). True: the caller answers it later with
     * c.accept() or c.reset(), or drops it with forget(c). Repeated SYNs are ignored meanwhile.
     * @type {((c: TCPConnection) => boolean) | null}
     */
    this.claimTCP = null;
    /**
     * A DNS query. A promise of the message of the answer, or undefined: every name is OUTSIDE.
     * @type {((query: Uint8Array) => Promise<Uint8Array | null> | undefined) | null}
     */
    this.resolveDNS = null;
    /**
     * An IP packet to another address than the gateway, before anything here looks at it. True:
     * the caller took it (a copy: the packet is a view of the frame) and brings it to another
     * kernel, with inject() there. For nodes that are neighbours; its checksums are missing and it is as
     * large as the kernel made it.
     * @type {((packet: Uint8Array, to: Uint8Array) => boolean) | null}
     */
    this.claimIP = null;
    /** @type {typeof fetch} */
    this.fetch = (...args) => fetch(...args);
  }

  /** Gives the pod another address (a kernel that booted before its pod was known). */
  setAddress(ip, gateway) {
    if (ip) this.ip = ip4(ip);
    if (gateway) this.gateway = ip4(gateway);
  }

  /**
   * Opens a connection to a port of the pod.
   * @param {number} podPort
   * @param {string | Uint8Array} [from] the address that the pod sees, the gateway without it
   */
  connect(podPort, from) {
    const ip = from ? ip4(from) : this.gateway;
    // One port after the other: the pod keeps a closed connection in TIME-WAIT for a minute,
    // and random ports hit one of them after ~150 connections.
    for (let i = 0; i < PORTS; i++) {
      const port = PORT_START + this.nextPort, key = `${podPort} ${ip.join(".")}:${port}`;
      this.nextPort = (this.nextPort + 1) % PORTS;
      if (this.connections.has(key)) continue;
      const c = new TCPConnection(this, { key, ip, port, podPort });
      this.connections.set(key, c);
      c.connect();
      return c;
    }
    throw new Error("no port is free for a connection to the pod");
  }

  /** Forgets a connection without an answer: the next SYN of the pod is a new one. */
  forget(c) {
    if (this.connections.get(c.key) === c) this.connections.delete(c.key);
  }

  /** A frame of the pod. The network keeps views of it. */
  receive(f) {
    const v = new DataView(f.buffer, f.byteOffset, f.byteLength);
    if (f.length < ETH_HEADER + IP_HEADER) return;
    const type = v.getUint16(12);
    if (type === ETH_ARP) { this.#arp(f, v); return; }
    if (type !== ETH_IPV4 || f[14] >> 4 !== 4) return;
    const at = ETH_HEADER + (f[14] & 15) * 4, end = Math.min(ETH_HEADER + v.getUint16(16), f.length);
    const to = f.subarray(30, 34);
    if (this.claimIP && u32(to) !== u32(this.gateway) && this.claimIP(f.subarray(ETH_HEADER, ETH_HEADER + v.getUint16(16)), to)) return;
    switch (f[23]) {
      case TCP: this.#tcp(f, v, at, end, to); break;
      case UDP: this.#udp(f, v, at, end, to); break;
      case ICMP:
        if (f[at] === 8) this.#ip(ICMP, to, end - at, (b, o) => { // ping
          b.set(f.subarray(at + 4, end), o + 4);
          const sum = checksum(b, o, o + end - at);
          b[o + 2] = sum >> 8;
          b[o + 3] = sum;
        });
        break;
    }
  }

  // The gateway answers for every address but the one of the pod: the other pods of the node
  // are neighbours in its subnet.
  #arp(f, v) {
    if (v.getUint16(20) !== 1 || v.getUint16(16) !== ETH_IPV4 || u32(f.subarray(38, 42)) === u32(this.ip)) return;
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

  /** An IP packet from another kernel (claimIP) for this one. */
  inject(packet) {
    const b = new Uint8Array(ETH_HEADER + packet.length);
    b.set(this.podMAC, 0);
    b.set(this.mac, 6);
    b[12] = ETH_IPV4 >> 8;
    b.set(packet, ETH_HEADER);
    this.deliver(b);
  }

  // Sends an IP packet to the pod: fill(frame, offset) writes its size bytes of payload.
  #ip(proto, from, size, fill) {
    const b = new Uint8Array(ETH_HEADER + IP_HEADER + size), v = new DataView(b.buffer);
    b.set(this.podMAC, 0);
    b.set(this.mac, 6);
    v.setUint16(12, ETH_IPV4);
    b[14] = 0x45;
    v.setUint16(16, IP_HEADER + size);
    b[20] = 0x40; // do not fragment
    b[22] = 64;
    b[23] = proto;
    b.set(from, 26);
    b.set(this.ip, 30);
    v.setUint16(24, checksum(b, ETH_HEADER, ETH_HEADER + IP_HEADER));
    fill(b, ETH_HEADER + IP_HEADER, v);
    this.deliver(b);
  }

  #udp(f, v, at, end, to) {
    if (end - at < UDP_HEADER) return;
    const from = v.getUint16(at), port = v.getUint16(at + 2), data = f.subarray(at + UDP_HEADER, end);
    const reply = (answer) => this.#ip(UDP, to, UDP_HEADER + answer.length, (b, o, r) => {
      r.setUint16(o, port);
      r.setUint16(o + 2, from);
      r.setUint16(o + 4, UDP_HEADER + answer.length);
      b.set(answer, o + UDP_HEADER);
    });
    // An answer comes from the address that was asked: glibc and musl drop others.
    if (port === 53) (this.resolveDNS?.(data.slice()) ?? Promise.resolve(outsideDNS(data))).then((a) => a && reply(a), () => {});
    else if (port === 123 && data.length >= 48) reply(ntp(data));
    else if (port === 8) reply(data);
  }

  #tcp(f, v, at, end, to) {
    if (end - at < TCP_HEADER) return;
    const podPort = v.getUint16(at), port = v.getUint16(at + 2);
    const t = { seq: v.getUint32(at + 4), ack: v.getUint32(at + 8), flags: f[at + 13], window: v.getUint16(at + 14), mss: f[at + 13] & SYN ? mssOption(f, at + TCP_HEADER, at + (f[at + 12] >> 4) * 4) : 0, data: f.subarray(at + (f[at + 12] >> 4) * 4, end) };
    const key = `${podPort} ${to.join(".")}:${port}`;
    let c = this.connections.get(key);
    if ((t.flags & (SYN | ACK)) === SYN) {
      if (c?.pending) return;
      if (c) this.connections.delete(key);
      c = new TCPConnection(this, { key, ip: to.slice(), port, podPort });
      c.opened(t);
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
      ? { flags: RST, seq: t.ack, ack: 0, window: 0 }
      : { flags: RST | ACK, seq: 0, ack: t.seq + t.data.length + (t.flags & FIN), window: 0 });
  }

  // copy(dest) puts the size bytes of data into the frame
  sendTCP(from, port, podPort, { flags, seq, ack, window, size = 0, copy }) {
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
    });
  }
}

// Answers a DNS query without the page: every name has the address OUTSIDE.
function outsideDNS(q) {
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

function ntp(q) {
  const r = q.slice(0, 48), v = new DataView(r.buffer), now = Date.now();
  const stamp = (at) => {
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
