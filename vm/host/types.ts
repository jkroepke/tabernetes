// Types that several files of vm/ share.

export type Bytes = Uint8Array<ArrayBuffer>;
/** A pointer or a size of the kernel: some of its drivers pass 64 bits. */
export type Pointer = number | bigint;

/** What boot() of kernel.ts gives to a device. */
export interface DeviceContext {
  memory: WebAssembly.Memory;
  raise(irq: number): void;
  /** fn runs when the kernel gives the thread away next, at the latest a moment later */
  defer(fn: () => void): void;
}
/** A device: it returns the imports of its driver (module "host"). */
export type Device = (context: DeviceContext) => object;

/** Takes a frame for a kernel. mayDrop: the queue may be too long for it. */
export type Deliver = (frame: Bytes, mayDrop?: boolean) => void;
/** The way to another pod: takes frames for it and keeps the order. Only one to another browser may lose some. */
export type Link = (frame: Bytes) => void;

/** A timer of the browser, or one of Node.js, which can let the process end. */
export type Timer = ReturnType<typeof setTimeout> & { unref?(): void };

/** A compiled module, or the bytes of one. */
export type ModuleSource = WebAssembly.Module | BufferSource;
/** Another thread: a worker of the browser or of Node.js, or a port. */
export interface CompilerPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent) => void) | null;
  onerror?: ((e: ErrorEvent) => void) | null;
  /** of Node.js */
  unref?(): void;
}
/** What the CPU and the kernel of a machine export: functions of theirs, and globals with addresses. */
export type Exports = Record<string, any>;

/** The memory of a machine that asked for a snapshot. */
export interface Snapshot {
  /** bytes of RAM */
  memory: number;
  clock: number;
  /** the addresses of the pages in data */
  pages: Uint32Array;
  data: Uint8Array;
}
