// MessagePorts over a WebRTC data channel, for a node in a browser elsewhere (guest.ts).
// The shared worker talks to the workers of the pods through MessagePorts
// (bridge.ts). Here they reach another device: a port in a message becomes a
// number on the way, and a port again on the other side, for as long as the
// node is there. Every message is JSON with the bytes (typed arrays and
// ArrayBuffers) behind it, in frames that every browser takes.
//
// A wire outlives its data channel: both sides count the frames, keep what the other one has not
// confirmed yet, and send it again over the next channel (resume, accept). So an outage loses and
// doubles nothing.

const FRAME = 64 << 10; // every browser takes 256 KiB in a message
const HIGH = 1 << 20; // bytes in the buffer of the channel; the rest waits here
const FULL = 2 << 20, FULL_FRAMES = 256; // bytes and frames of IP packets that wait here, until more get lost
const MORE = 0, LAST = 1, ACK = 2, RESUME = 3; // the first byte of a frame. Behind ACK and RESUME: how many frames came so far
const ACK_FRAMES = 64, ACK_BYTES = 256 << 10, ACK_EVERY = 250; // when to confirm: frames, bytes or ms since the last time
const STALLED = 3000; // ms without a confirmation or anything else after which the other side is out of reach
const KEPT = 64 << 20; // bytes that wait for the next channel at most

const VIEWS: Record<string, new (b: ArrayBuffer) => ArrayBufferView> = { Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView };

export type Wire = ReturnType<typeof wire>;

// encode returns {json, parts}. port(p) is the number of a MessagePort. What JSON does
// not have is {"$": [kind, ...]}.
export function encode(value: unknown, port: (p: MessagePort) => number) {
  const parts: Uint8Array[] = [];
  const bytes = (kind: string, b: Uint8Array) => { parts.push(b); return { $: [kind, b.length] }; };
  const pack = (v: any): unknown => {
    if (v === undefined) return { $: ["undefined"] };
    if (typeof v === "number" && !Number.isFinite(v)) return { $: ["number", String(v)] };
    if (typeof v !== "object" || v === null) {
      if (typeof v === "bigint" || typeof v === "function" || typeof v === "symbol") throw new TypeError(`wire: a ${typeof v} in a message`);
      return v;
    }
    if (v instanceof MessagePort) return { $: ["port", port(v)] };
    if (v instanceof ArrayBuffer) return bytes("ArrayBuffer", new Uint8Array(v));
    if (ArrayBuffer.isView(v)) return bytes(v.constructor.name, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    if (Array.isArray(v)) return Array.from(v, pack);
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new TypeError(`wire: a ${v.constructor?.name} in a message`);
    const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pack(x)]));
    return "$" in o ? { $: ["object", o] } : o;
  };
  return { json: JSON.stringify(pack(value)), parts };
}

// decode is the other direction. port(n) makes the MessagePort of a number. transfer
// gets the buffers and ports of the message, for postMessage.
export function decode(json: string, body: Uint8Array, port: (n: number) => MessagePort, transfer: Transferable[] = []): any {
  let at = 0;
  const unpack = (v: any): any => {
    if (typeof v !== "object" || v === null) return v;
    if (Array.isArray(v)) return v.map(unpack);
    if (!Object.hasOwn(v, "$")) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]));
    const [kind, x] = v.$;
    switch (kind) {
      case "undefined": return undefined;
      case "number": return Number(x);
      case "object": return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, unpack(y)]));
      case "port": { const p = port(x); transfer.push(p); return p; }
    }
    if (kind !== "ArrayBuffer" && !Object.hasOwn(VIEWS, kind)) throw new TypeError(`wire: unknown ${kind}`);
    if (!Number.isInteger(x) || x < 0 || at + x > body.length) throw new RangeError("wire: a message is cut off");
    const b = body.slice(at, at += x).buffer as ArrayBuffer;
    transfer.push(b);
    return kind === "ArrayBuffer" ? b : new VIEWS[kind](b);
  };
  return unpack(JSON.parse(json));
}

// isPackets: a message of IP packets from one pod to another (podLinks in links.ts)
const isPackets = (m: any) => Array.isArray(m?.f) && Array.isArray(m.n);

// slim leaves out what the other side does not need: the list of what a message
// transfers (x, bridge.ts), which it makes itself, and of a message between two pods
// (link in podworker.ts) the spare buffers and what is behind a frame in its buffer.
function slim(m: any) {
  if (m?.x) return { ...m, x: [] };
  if (isPackets(m)) return { ...m, f: m.f.map((b: ArrayBuffer, i: number) => (b.byteLength > m.n[i] ? b.slice(0, m.n[i]) : b)), s: [] };
  return m;
}

// counted is a frame ACK or RESUME, and countOf reads it: null for another frame.
const counted = (kind: number, n: number) => {
  const f = new Uint8Array(9);
  f[0] = kind;
  new DataView(f.buffer).setFloat64(1, n);
  return f;
};
const countOf = (kind: number, data: unknown) => (data instanceof ArrayBuffer && data.byteLength === 9 && new Uint8Array(data)[0] === kind ? new DataView(data).getFloat64(1) : null);

/** How many frames the other side has, if data, the first message of a channel, asks to go on with its wire (accept). */
export const resumes = (data: unknown) => countOf(RESUME, data);
/** The answer to a side that wants to go on with a wire that is not there any more. */
export const refuseResume = (dc: RTCDataChannel) => dc.send(counted(RESUME, -1));

// wire runs over the data channel dc, which is open. first: one side has true, so
// that the two never choose the same number for a port. onMessage(value) gets what the
// other side gave to send(value). filter(value) may change or refuse (throw) a
// message for a port before it gets there. reached(false) says that the other side does not
// answer, or that the channel is lost, and reached(true) that it is back. overflow() says that too much waits
// meanwhile. close() ends the ports, not dc.
export function wire(channel: RTCDataChannel, { first, onMessage, filter = (m) => m, reached, overflow }: {
  first?: boolean; onMessage(m: any): void; filter?(m: any): any; reached?(there: boolean): void; overflow?(): void;
}) {
  const ports = new Map<number, { port: MessagePort; group: number }>(); // number -> {port, group}
  let next = first ? 1 : 2, closed = false;
  let dc: RTCDataChannel | null = null; // null: lost

  // ---- frames ----
  interface Frame { frame: Uint8Array<ArrayBuffer>; packets: boolean }
  let queue: Frame[] = [];
  let kept: Frame[] = [], confirmed = 0; // sent, but not confirmed yet, and the number of those before them
  let bytes = 0; // of queue and kept
  let waiting = 0, waitingFrames = 0; // of the packets in queue. A download beside them must not count
  const count = ({ frame, packets }: Frame, n: 1 | -1) => {
    if (!packets) return;
    waiting += n * frame.length;
    waitingFrames += n;
  };
  const flush = () => {
    while (queue.length && dc?.readyState === "open" && dc.bufferedAmount < HIGH) {
      const next = queue.shift()!;
      count(next, -1);
      kept.push(next);
      dc.send(next.frame);
    }
    if (kept.length) watch();
  };
  const full = () => waiting > FULL || waitingFrames > FULL_FRAMES;
  const utf8 = new TextEncoder(), text = new TextDecoder();

  // A message: the number of the port (0: send), the length of the JSON, the JSON, the bytes.
  const post = (id: number, value: unknown, group: number, packets = false) => {
    if (closed) return;
    const { json, parts } = encode(value, (p) => { const id = adopt(p, group); group ||= id; return id; });
    const j = utf8.encode(json), head = new Uint8Array(8), v = new DataView(head.buffer);
    v.setUint32(0, id);
    v.setUint32(4, j.length);
    const all = [head, j, ...parts];
    let left = all.reduce((n, b) => n + b.length, 0), i = 0, from = 0;
    while (left) {
      const n = Math.min(left, FRAME - 1), frame = new Uint8Array(n + 1);
      frame[0] = n === left ? LAST : MORE;
      for (let to = 1; to <= n;) {
        const b = all[i].subarray(from, from + n + 1 - to);
        frame.set(b, to);
        to += b.length;
        from += b.length;
        if (from === all[i].length) { i++; from = 0; }
      }
      const next = { frame, packets };
      queue.push(next);
      count(next, 1);
      bytes += n;
      left -= n;
    }
    flush();
    if (!there && bytes > KEPT) overflow?.();
  };

  // ---- what came, and what the other side has ----
  let got = 0, told = 0, gotBytes = 0, toldAt = 0, telling: ReturnType<typeof setTimeout> | 0 = 0;
  const tell = () => {
    clearTimeout(telling);
    telling = 0;
    if (dc?.readyState !== "open" || told === got) return;
    dc.send(counted(ACK, told = got));
    gotBytes = 0;
    toldAt = performance.now();
  };
  const came = (n: number) => {
    got++;
    gotBytes += n;
    const wait = toldAt + ACK_EVERY - performance.now();
    if (wait <= 0 || got - told >= ACK_FRAMES || gotBytes >= ACK_BYTES) tell();
    else telling ||= setTimeout(tell, wait);
  };
  let there = true, watching: ReturnType<typeof setTimeout> | 0 = 0, heard = 0;
  const reach = (now: boolean) => { if (there !== now && !closed) reached?.(there = now); };
  // watch waits for the confirmation of what is on the way. On a slow connection it may stand behind much else that comes.
  const watch = (ms = STALLED) => {
    if (dc) watching ||= setTimeout(() => {
      watching = 0;
      const more = heard + STALLED - Date.now();
      if (more > 0) watch(Math.min(more, STALLED)); else reach(false);
    }, ms);
  };
  let marks: { n: number; resolve(): void }[] = []; // settled
  const confirm = (n: number) => {
    if (n <= confirmed) return;
    for (const { frame } of kept.splice(0, n - confirmed)) bytes -= frame.length - 1;
    confirmed = n;
    clearTimeout(watching);
    watching = 0;
    if (kept.length) watch();
    reach(true);
    for (const m of marks) if (m.n <= n) m.resolve();
    marks = marks.filter((m) => m.n > n);
  };

  // ---- ports ----
  const keep = (id: number, port: MessagePort, group: number) => {
    ports.set(id, { port, group });
    port.onmessage = ({ data }) => {
      // A pod that sends more than the connection takes (UDP) loses packets, as in every network. In
      // the queue they would fill the memory, and kubectl exec and the probes would wait behind them.
      const packets = isPackets(data);
      if (packets && full()) return;
      post(id, slim(data), group, packets);
      if (data?.end === true && id === group) drop(group);
    };
  };
  // The ports that a worker gets belong to it (group), and go with it.
  const drop = (group: number) => {
    for (const [id, p] of ports) if (p.group === group) { p.port.close(); ports.delete(id); }
  };
  const adopt = (port: MessagePort, group: number) => {
    const id = next;
    next += 2;
    keep(id, port, group || id);
    return id;
  };

  let frames: Uint8Array[] = [];
  const receive = (data: ArrayBuffer) => {
    const f = new Uint8Array(data);
    heard = Date.now();
    if (f[0] === ACK) {
      const n = countOf(ACK, data);
      if (Number.isInteger(n)) confirm(Math.min(n!, confirmed + kept.length));
      return;
    }
    if (f[0] > LAST) return;
    came(f.length);
    frames.push(f.subarray(1));
    if (f[0] !== LAST) return;
    let b = frames[0];
    if (frames.length > 1) {
      b = new Uint8Array(frames.reduce((n, x) => n + x.length, 0));
      let at = 0;
      for (const x of frames) { b.set(x, at); at += x.length; }
    }
    frames = [];
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), id = v.getUint32(0), len = v.getUint32(4);
    const to = ports.get(id);
    if (closed || id && !to) return; // the port is closed already
    const transfer: Transferable[] = [];
    // two ports of one message (spawn) are one group: that of the first
    let group = to?.group;
    let value = decode(text.decode(b.subarray(8, 8 + len)), b.subarray(8 + len), (n) => {
      const { port1, port2 } = new MessageChannel();
      keep(n, port1, group ??= n);
      return port2;
    }, transfer);
    if (!id) { onMessage(value); return; }
    value = filter(value);
    if (value?.x) value.x = transfer;
    to!.port.postMessage(value, transfer);
    if (value?.end === true && id === to!.group) drop(id);
  };

  // ---- the channel ----
  const lost = () => {
    if (!dc) return;
    dc.onmessage = dc.onbufferedamountlow = null;
    dc = null;
    clearTimeout(watching);
    clearTimeout(telling);
    watching = telling = 0;
    reach(false);
  };
  // use goes on over ch. has: how many frames the other side has
  const use = (ch: RTCDataChannel, has: number) => {
    confirm(has);
    dc = ch;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = HIGH / 4;
    dc.onbufferedamountlow = flush;
    dc.onmessage = ({ data }) => receive(data);
    told = got; // RESUME said it
    toldAt = performance.now(); // a page of an older version does not know ACK: the refusal of its hello has to come first
    for (const f of kept) count(f, 1);
    queue = kept.concat(queue);
    kept = [];
    reach(true);
    flush();
  };
  const knows = (has: number) => Number.isInteger(has) && has >= confirmed && has <= confirmed + kept.length;
  use(channel, 0);

  return {
    // send: value may hold MessagePorts. Those of one message belong together (the two
    // of a worker), and end when {end: true} goes over the first one (bridge.ts).
    send(value: any) { post(0, value, 0, value?.t === "packet"); },
    // full: the other side takes the IP packets ({t: "packet"}, and those of the pods) slower than we send them. More should get lost.
    get full() { return full(); },
    /** settled resolves once the other side has all that was sent so far. */
    settled() {
      const n = confirmed + kept.length + queue.length;
      return new Promise<void>((resolve) => { if (n <= confirmed) resolve(); else marks.push({ n, resolve }); });
    },
    /** The channel is gone. What is sent from now on waits for the next one. */
    lost,
    /**
     * resume asks the other side to go on over ch, which is open. It resolves to false if that has no such wire
     * any more: ch is free for a new one then.
     */
    resume(ch: RTCDataChannel) {
      lost();
      ch.binaryType = "arraybuffer";
      return new Promise<boolean>((resolve) => {
        ch.onmessage = ({ data }) => {
          const has = resumes(data);
          if (has === null) return;
          ch.onmessage = null;
          const ok = !closed && knows(has);
          if (ok) use(ch, has);
          resolve(ok);
        };
        ch.send(counted(RESUME, got));
      });
    },
    /** accept goes on over ch, whose first message was the resume of the other side: it has that many frames. */
    accept(ch: RTCDataChannel, has: number) {
      if (closed || !knows(has)) return false;
      lost();
      ch.send(counted(RESUME, got));
      use(ch, has);
      return true;
    },
    close() {
      closed = true;
      lost();
      for (const { port } of ports.values()) port.close();
      ports.clear();
      queue.length = 0;
    },
  };
}
