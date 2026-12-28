// The worker of a machine. worker-main.mjs is serve() and nothing else; a script of your own can
// keep volumes and take connections beside the kernel, without a message per byte.

/** A file of a volume: what a FileSystemSyncAccessHandle of the origin private file system has. */
export interface VolumeFileHandle {
  read(buffer: Uint8Array, options: { at: number }): number;
  write(buffer: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}
/**
 * The three files of a volume (volume.mjs): `data` has the pages of its files, the two of `index`
 * its tree, written in turn. Empty files are a new volume. The machine holds them until it closes.
 */
export interface VolumeFiles {
  data: VolumeFileHandle;
  index: [VolumeFileHandle, VolumeFileHandle];
}
/**
 * Keeps volumes. The machine reads a page of a file when a program does, writes the pages that
 * changed back as the kernel does, and the tree every few seconds while containers run and at
 * sync(): nothing of a volume is in the memory of the worker.
 */
export interface VolumeStore {
  open(name: string): Promise<VolumeFiles>;
}

/** A TCP connection of the machine in this thread (TCPConnection of ../host/tcpip.mjs). */
export interface GuestConnection {
  /** The address and the port that the machine asked for. */
  readonly ip: number[];
  readonly port: number;
  accept(): void;
  reset(): void;
  /**
   * "data" gets a view: use it during the call and never post it, which would copy the memory of
   * the machine. "shutdown": the machine sends no more. "close": the connection is gone.
   */
  on(event: "data", listener: (view: Uint8Array) => void): void;
  on(event: "connect" | "shutdown" | "close", listener: () => void): void;
  /** Copies the data. */
  write(data: Uint8Array): void;
  /** Resolves when there is room for more. */
  room(): Promise<void>;
  /** The machine stops to send, and goes on. */
  pause(): void;
  resume(): void;
  /** Ends this direction. */
  close(): void;
}

export interface ServeOptions {
  /** By the name in `store` of a volume. */
  volumes?: Record<string, VolumeStore>;
  /**
   * Takes TCP connections of the machine before the routes of the page do. The function that it
   * returns calls accept() or reset() of the connection.
   */
  onConnect?: (to: { ip: string; port: number }) => ((connection: GuestConnection) => void) | "refuse" | "drop" | undefined;
  /**
   * For pulls: a function that unpacks a layer with zstd (it may use the memory of a chunk again after
   * write), and the name of the cache of the configurations.
   */
  images?: { zstd?: (chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) => Promise<void>; cache?: string };
}
/** Answers the calls of index.mjs. */
export function serve(options?: ServeOptions): void;
