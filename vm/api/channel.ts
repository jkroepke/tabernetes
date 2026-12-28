// Bytes between the worker of the kernel and any other thread, over a MessagePort: both ends of
// a TCP connection of the machine, or of the streams of a process. The port goes to the thread
// that uses the bytes, so they do not pass a thread in between.
//
// A message with bytes carries an ArrayBuffer that is transferred, not copied. What comes from
// the kernel is a view of its memory or of a network frame, so there is one copy into such a
// buffer; the reader may give the buffers back (release), which saves the browser to allocate
// and clear new ones. At most WINDOW bytes are under way in each direction.
//
// Messages of the kernel side ("outlet"):  {s: stream, b: ArrayBuffer, n: bytes}, {end: true},
//   {taken: bytes}, and those of the process or the connection
// Messages of the user:  {credit: bytes, b?: a buffer back}, {b: ArrayBuffer, at, n}, {end: true}, ...
//
// No Node.js API in here.
import { WebtuxError, packError, unpackError } from "./errors.ts";
import type { TCPConnection } from "../host/tcpip.ts";
import type { Bytes } from "../host/types.ts";
import type { Connection as PublicConnection, ExitStatus, Process as PublicProcess, Reader as PublicReader, Signal, TerminalSize, Writer as PublicWriter } from "./public.ts";
import type { Process } from "./session.ts";

const WINDOW = 1 << 20;
const BUFFER = 64 << 10;
// a message with less than this gets a buffer of its size
const SMALL = 16 << 10;
const SPARE = 16; // buffers that wait for the next bytes

// ---- the side of the kernel ----

// Sends bytes to the reader. source is held up while the reader is behind.
class Outlet {
  declare port: MessagePort;
  declare source: { pause(): void; resume(): void };
  declare spare: ArrayBuffer[];
  declare current: { s: number; b: Bytes; n: number } | null;
  declare out: number;
  declare held: boolean;
  declare cancelled: boolean;

  constructor(port: MessagePort, source: Outlet["source"]) {
    this.port = port;
    this.source = source;
    this.spare = [];
    this.current = null; // {s, b: Uint8Array, n}
    this.out = 0; // bytes that the reader did not take yet
    this.held = false;
    this.cancelled = false;
  }

  // Takes a copy of the view. The segments of one run of the kernel go out as one message.
  push(s: number, view: Uint8Array) {
    if (this.cancelled) return;
    for (let i = 0; i < view.length;) {
      let c = this.current;
      if (c && (c.s !== s || c.n === BUFFER)) { this.flush(); c = null; }
      if (!c) {
        const back = this.spare.pop();
        c = this.current = { s, b: back ? new Uint8Array(back) : new Uint8Array(BUFFER), n: 0 };
        queueMicrotask(() => { if (this.current === c) this.flush(); });
      }
      const n = Math.min(BUFFER - c.n, view.length - i);
      c.b.set(n === view.length ? view : view.subarray(i, i + n), c.n);
      c.n += n;
      i += n;
    }
  }

  flush() {
    const c = this.current;
    if (!c) return;
    this.current = null;
    let b = c.b.buffer;
    if (c.n < SMALL) {
      if (this.spare.length < SPARE) this.spare.push(b);
      b = b.slice(0, c.n);
    }
    this.port.postMessage({ s: c.s, b, n: c.n }, [b]);
    this.out += c.n;
    if (!this.held && this.out >= WINDOW) { this.held = true; this.source.pause(); }
  }

  credit({ credit, b }: { credit: number; b?: ArrayBuffer }) {
    if (b?.byteLength === BUFFER && this.spare.length < SPARE) this.spare.push(b);
    this.out -= credit;
    if (this.held && this.out < WINDOW / 2) { this.held = false; this.source.resume(); }
  }

  // Nobody reads anymore: what comes is dropped, and nothing waits.
  cancel() {
    this.cancelled = true;
    this.current = null;
    if (this.held) { this.held = false; this.source.resume(); }
  }

  send(message: object) {
    this.flush();
    this.port.postMessage(message);
  }
}

/**
 * Connects a TCP connection of the machine with a port; openConnection takes the other end.
 * @param open it is established already, or the machine opened it
 */
export function serveConnection(port: MessagePort, conn: TCPConnection, open = false) {
  const out = new Outlet(port, conn);
  let established = open, taken = Promise.resolve();
  const over = (message: object) => { out.send(message); port.close(); };
  if (open) port.postMessage({ open: true });
  conn.on("connect", () => { established = true; out.send({ open: true }); });
  conn.on("data", (d) => out.push(0, d));
  let ends = 0; // both directions closed: the connection is over
  const half = () => { if (++ends === 2) over({ closed: true }); };
  conn.on("shutdown", () => { out.send({ end: true }); half(); });
  conn.on("close", () => over(established ? { closed: true, reset: true } : { error: packError(new WebtuxError("connection-refused", `nothing listens on port ${conn.podPort}`)) }));
  port.onmessage = ({ data: m }) => {
    if (m.credit !== undefined) out.credit(m);
    else if (m.b) {
      conn.write(new Uint8Array(m.b, m.at, m.n));
      taken = taken.then(() => conn.room()).then(() => port.postMessage({ taken: m.n }));
    } else if (m.end) { conn.close(); half(); }
    else if (m.cancel) out.cancel();
    else if (m.abort) { conn.reset(); port.close(); }
  };
}

/**
 * Connects a process (session.ts) with a port; openProcess takes the other end.
 */
export function serveProcess(port: MessagePort, process: Process) {
  const out = new Outlet(port, process);
  process.listen((s, chunk) => out.push(s, chunk));
  process.exited.then((code) => out.send({ exit: code }), (e) => out.send({ error: packError(e) }));
  port.onmessage = ({ data: m }) => {
    if (m.credit !== undefined) out.credit(m);
    else if (m.b) void process.write(new Uint8Array(m.b, m.at, m.n)).then(() => port.postMessage({ taken: m.n }));
    else if (m.end) void process.end();
    else if (m.size) process.resize(m.size);
    else if (m.signal) process.kill(m.signal);
    else if (m.cancel) out.cancel();
    else if (m.done) port.close();
  };
}

// ---- the side of the user ----

/** Bytes that come; see Reader in public.ts. */
class Reader implements PublicReader {
  declare port: MessagePort;
  declare chunks: Uint8Array[];
  declare waiting: { resolve(chunk: Uint8Array | null): void; reject(why: Error): void }[];
  declare over: boolean;
  declare error: Error | null;
  declare owed: number;
  declare cancelStream: () => void;
  declare readable: ReadableStream<Uint8Array> | undefined;

  constructor(port: MessagePort, cancel: () => void) {
    this.port = port;
    this.chunks = [];
    this.waiting = []; // {resolve, reject} of read()
    this.over = false;
    this.error = null;
    this.owed = 0; // bytes that were read, and the outlet does not know it yet
    this.cancelStream = cancel;
  }

  push(chunk: Uint8Array) {
    const w = this.waiting.shift();
    if (w) w.resolve(this.#take(chunk));
    else this.chunks.push(chunk);
  }

  // the end, or the error that readers get after the bytes that came before it
  finish(error: Error | null = null) {
    if (this.over) return;
    this.over = true;
    this.error = error;
    for (const w of this.waiting.splice(0)) (error ? w.reject(error) : w.resolve(null));
  }

  #take(chunk: Uint8Array) {
    this.owed += chunk.length;
    if (this.owed >= WINDOW / 4) this.#pay();
    return chunk;
  }

  #pay(b?: ArrayBuffer) {
    this.port.postMessage({ credit: this.owed, b }, b ? [b] : []);
    this.owed = 0;
  }

  read(): Promise<Uint8Array | null> {
    if (this.chunks.length) return Promise.resolve(this.#take(this.chunks.shift()!));
    if (this.over) return this.error ? Promise.reject(this.error) : Promise.resolve(null);
    return new Promise((resolve, reject) => { this.waiting.push({ resolve, reject }); });
  }

  release(chunk: Uint8Array) {
    if (!this.over && chunk.buffer.byteLength === BUFFER) this.#pay(chunk.buffer as ArrayBuffer);
  }

  async bytes() {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (let c; (c = await this.read());) { parts.push(c); size += c.length; }
    const all = new Uint8Array(size);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return all;
  }

  async text() { return new TextDecoder().decode(await this.bytes()); }

  cancel() {
    this.chunks.length = 0;
    this.finish();
    this.cancelStream();
  }

  async *[Symbol.asyncIterator]() {
    try {
      for (let c; (c = await this.read());) yield c;
    } finally {
      if (!this.over) this.cancel();
    }
  }

  get stream() {
    return (this.readable ??= new ReadableStream({
      pull: async (c) => {
        const chunk = await this.read();
        if (chunk) c.enqueue(chunk);
        else c.close();
      },
      cancel: () => this.cancel(),
    }, { highWaterMark: 0 }));
  }
}

const encoder = new TextEncoder();

/** Bytes that go; see Writer in public.ts. */
class Writer implements PublicWriter {
  declare port: MessagePort;
  declare out: number;
  declare waiting: { resolve(): void; reject(why: Error): void }[];
  declare ended: boolean;
  declare error: Error | null;
  declare writable: WritableStream<Bytes> | undefined;

  constructor(port: MessagePort) {
    this.port = port;
    this.out = 0; // bytes that the kernel did not take yet
    this.waiting = [];
    this.ended = false;
    this.error = null;
  }

  async write(data: Bytes | string, { transfer = false }: { transfer?: boolean } = {}) {
    if (this.error) throw this.error;
    if (this.ended) throw new TypeError("write after end");
    const b = typeof data === "string" ? encoder.encode(data) : data;
    if (b.length) {
      const own = transfer || typeof data === "string" ? b : b.slice();
      this.out += b.length;
      this.port.postMessage({ b: own.buffer, at: own.byteOffset, n: own.length }, [own.buffer]);
    }
    if (this.out >= WINDOW) await new Promise<void>((resolve, reject) => { this.waiting.push({ resolve, reject }); });
  }

  taken(n: number) {
    this.out -= n;
    if (this.out < WINDOW) for (const w of this.waiting.splice(0)) w.resolve();
  }

  // the other side is gone
  finish(error: Error) {
    this.error ??= error;
    for (const w of this.waiting.splice(0)) w.reject(error);
  }

  async end() {
    if (this.ended || this.error) return;
    this.ended = true;
    this.port.postMessage({ end: true });
  }

  get stream() {
    return (this.writable ??= new WritableStream({ write: (chunk) => this.write(chunk), close: () => this.end() }));
  }
}

const gone = () => new WebtuxError("connection-closed", "the connection is closed");

/** The other end of serveConnection. */
export class Connection implements PublicConnection {
  declare port: MessagePort;
  declare readable: Reader;
  declare writable: Writer;
  declare opened: Promise<void>;
  declare closed: Promise<void>;
  declare open: () => void;
  declare refuse: (why: Error) => void;
  declare close: () => void;

  constructor(port: MessagePort) {
    this.port = port;
    this.readable = new Reader(port, () => port.postMessage({ cancel: true }));
    this.writable = new Writer(port);
    /** resolves when the machine accepted the connection */
    this.opened = new Promise((resolve, reject) => { this.open = resolve; this.refuse = reject; });
    this.opened.catch(() => {});
    this.closed = new Promise((resolve) => { this.close = resolve; });
    port.onmessage = ({ data: m }) => {
      if (m.b) this.readable.push(new Uint8Array(m.b, 0, m.n));
      else if (m.taken) this.writable.taken(m.taken);
      else if (m.open) this.open();
      else if (m.end) this.readable.finish();
      else if (m.error || m.closed) this.#over(m.error ? unpackError(m.error) : m.reset ? new WebtuxError("connection-reset", "the other side reset the connection") : null);
    };
  }

  #over(error: Error | null) {
    this.refuse(error ?? gone());
    this.readable.finish(error);
    this.writable.finish(error ?? gone());
    this.port.close();
    this.close();
  }

  abort() {
    this.port.postMessage({ abort: true });
    this.#over(gone());
  }
}

export const openConnection = (port: MessagePort): PublicConnection => new Connection(port);

/** The other end of serveProcess. */
export class RemoteProcess implements PublicProcess {
  declare port: MessagePort;
  declare stdin: Writer;
  declare stdout: Reader;
  declare stderr: Reader;
  declare exited: Promise<ExitStatus>;
  declare exit: (status: ExitStatus) => void;
  declare fail: (why: Error) => void;

  constructor(port: MessagePort) {
    this.port = port;
    // Both streams share the credit of the port: stdout and stderr have a reader each.
    const cancelled = new Set<number>(), cancel = (s: number) => { cancelled.add(s); if (cancelled.size === 2) port.postMessage({ cancel: true }); };
    this.stdout = new Reader(port, () => cancel(1));
    this.stderr = new Reader(port, () => cancel(2));
    this.stdin = new Writer(port);
    this.exited = new Promise((resolve, reject) => { this.exit = resolve; this.fail = reject; });
    this.exited.catch(() => {});
    port.onmessage = ({ data: m }) => {
      if (m.b) {
        const chunk = new Uint8Array(m.b, 0, m.n);
        if (cancelled.has(m.s)) port.postMessage({ credit: m.n, b: m.b }, [m.b]);
        else (m.s === 2 ? this.stderr : this.stdout).push(chunk);
      } else if (m.taken) this.stdin.taken(m.taken);
      else if (m.exit !== undefined || m.error) {
        const error = m.error ? unpackError(m.error) : null;
        this.stdout.finish(error);
        this.stderr.finish(error);
        this.stdin.finish(error ?? new WebtuxError("process-exited", "the process has exited"));
        port.postMessage({ done: true });
        if (error) this.fail(error);
        else this.exit({ code: m.exit });
      }
    };
  }

  async kill(signal: Signal = 15) { this.port.postMessage({ signal: signalNumber(signal) }); }
  resize({ rows, cols }: TerminalSize) { this.port.postMessage({ size: { rows, cols } }); }
}

// the numbers of Linux on arm64
const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGUSR1: 10, SIGUSR2: 12, SIGTERM: 15, SIGCONT: 18, SIGSTOP: 19, SIGWINCH: 28 };
export function signalNumber(s: string | number | undefined) {
  const n = typeof s === "number" ? s : SIGNALS[s!];
  if (!(n > 0 && n < 65)) throw new TypeError(`${s} is no signal`);
  return n;
}
