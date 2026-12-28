// A process of a container, over the port of init (../init/init.c, "exec and attach"): one line
// of JSON, then frames in both directions, a byte type, four bytes big-endian length and the
// payload. It runs in the worker of the kernel; the output comes as views of what the network got.
//
// No Node.js API in here.
import { execError, WebtuxError } from "./errors.ts";
import type { TCPConnection } from "../host/tcpip.ts";
import type { TerminalSize } from "./public.ts";

/** What a session of init runs (../init/init.c). */
export interface SessionRequest {
  /** the number of the container */
  container: number;
  cmd?: string[];
  tty?: boolean;
  stdin?: boolean;
  rows?: number;
  cols?: number;
  /** the main process of the container, which this starts */
  attach?: boolean;
  start?: boolean;
}
type Listener = (stream: number, chunk: Uint8Array) => void;

const IN_DATA = 0, IN_CLOSE = 1, IN_RESIZE = 2, IN_SIGNAL = 3;
const OUT_STDOUT = 1, OUT_STDERR = 2, OUT_EXIT = 3, OUT_ERROR = 4, OUT_STDIN_ACK = 5, OUT_STARTED = 6;
const HEAD = 5;
// init takes frames of up to 1 MiB, and acknowledges each
const CHUNK = 256 << 10;

const enc = new TextEncoder(), dec = new TextDecoder();

export class Process {
  declare conn: TCPConnection;
  declare head: Uint8Array;
  declare got: number;
  declare left: number;
  declare small: number[];
  declare acked: (() => void) | null;
  declare writes: Promise<void>;
  declare over: boolean;
  declare listener: Listener | null;
  declare early: [number, Uint8Array][];
  declare exited: Promise<number>;
  declare exit: (code: number) => void;
  declare fail: (why: Error) => void;
  declare started: Promise<void>;
  declare start: () => void;
  declare refuse: (why: Error) => void;

  constructor(conn: TCPConnection, request: SessionRequest) {
    this.conn = conn;
    this.head = new Uint8Array(HEAD);
    this.got = 0; // bytes of the head
    this.left = 0; // bytes of the payload that are still to come
    this.small = []; // the payload of a frame that is needed as a whole
    this.acked = null; // the stdin frame on its way
    this.writes = Promise.resolve();
    this.over = false;
    this.listener = null;
    this.early = []; // what came before listen()
    /** resolves with the exit code (128 + n after signal n), rejects when the machine or the connection ends before */
    this.exited = new Promise((resolve, reject) => { this.exit = resolve; this.fail = reject; });
    this.exited.catch(() => {});
    this.started = new Promise((resolve, reject) => { this.start = resolve; this.refuse = reject; });
    conn.on("connect", () => conn.write(enc.encode(JSON.stringify({ ...request, started: true }) + "\n")));
    conn.on("data", (d) => this.#data(d));
    conn.on("shutdown", () => this.#end());
    conn.on("close", () => this.#end());
  }

  #data(d: Uint8Array) {
    for (let i = 0; i < d.length;) {
      if (!this.left) {
        const n = Math.min(HEAD - this.got, d.length - i);
        this.head.set(d.subarray(i, i + n), this.got);
        this.got += n;
        i += n;
        if (this.got < HEAD) return;
        this.got = 0;
        const h = this.head;
        this.left = (h[1] << 24 | h[2] << 16 | h[3] << 8 | h[4]) >>> 0;
        if (!this.left) this.#frame(h[0], new Uint8Array(0));
        continue;
      }
      const n = Math.min(this.left, d.length - i), part = d.subarray(i, i + n), type = this.head[0];
      i += n;
      this.left -= n;
      if (type === OUT_STDOUT || type === OUT_STDERR) {
        if (this.listener) this.listener(type, part);
        else this.early.push([type, part.slice()]);
        continue;
      }
      this.small.push(...part);
      if (!this.left) this.#frame(type, Uint8Array.from(this.small.splice(0)));
    }
  }

  /**
   * stdout (1) and stderr (2; never with a tty). chunk is a view: copy what stays.
   */
  listen(fn: Listener) {
    this.listener = fn;
    for (const [stream, chunk] of this.early.splice(0)) fn(stream, chunk);
  }

  #frame(type: number, b: Uint8Array) {
    switch (type) {
      case OUT_STARTED: this.start(); break;
      case OUT_STDIN_ACK: this.acked?.(); break;
      case OUT_EXIT:
        this.over = true;
        this.exit(new DataView(b.buffer).getInt32(0));
        this.#done();
        break;
      case OUT_ERROR: {
        const e = execError(dec.decode(b));
        this.over = true;
        this.refuse(e);
        this.fail(e);
        this.#done();
        break;
      }
    }
  }

  // the connection is gone before the process told how it ended
  #end() {
    if (!this.over) {
      this.over = true;
      const e = new WebtuxError("machine-closed", "the connection to the process ended");
      this.refuse(e);
      this.fail(e);
    }
    this.#done();
  }

  #done() {
    this.acked?.();
    this.conn.close();
  }

  #send(type: number, payload: Uint8Array = new Uint8Array(0)) {
    if (this.over) return;
    const head = new Uint8Array(HEAD);
    head[0] = type;
    new DataView(head.buffer).setUint32(1, payload.length);
    this.conn.write(head);
    if (payload.length) this.conn.write(payload);
  }

  /** Writes to stdin; resolves when the process has room for more. data must not change until then. */
  write(data: Uint8Array) {
    return (this.writes = this.writes.then(async () => {
      for (let i = 0; i < data.length && !this.over; i += CHUNK) {
        const taken = new Promise<void>((resolve) => { this.acked = resolve; });
        this.#send(IN_DATA, data.subarray(i, i + CHUNK));
        await taken;
        this.acked = null;
      }
    }));
  }

  /** The end of stdin, after what was written. */
  end() { return (this.writes = this.writes.then(() => this.#send(IN_CLOSE))); }

  resize({ rows, cols }: TerminalSize) { this.#send(IN_RESIZE, Uint8Array.of(rows >> 8, rows, cols >> 8, cols)); }

  /** @param signal for the process and its group */
  kill(signal: number) { this.#send(IN_SIGNAL, Uint8Array.of(signal)); }

  /** Holds the output up: the process waits once its pipe is full. */
  pause() { this.conn.pause(); }
  resume() { this.conn.resume(); }
}

/** Runs what the request says; resolves once the process runs. */
export async function openSession(conn: TCPConnection, request: SessionRequest) {
  const p = new Process(conn, request);
  await p.started;
  return p;
}
