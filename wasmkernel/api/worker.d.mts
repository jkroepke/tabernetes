// The worker of a machine. worker-main.mjs is serve() and nothing else; a script of your own can
// keep volumes and take connections beside the kernel, without a message per byte.

/** The files of a volume, by path ("" is its root). */
export interface VolumeFile {
  type: "dir" | "file" | "link";
  mode: number; uid: number; gid: number;
  /** seconds */
  mtime: number;
  /** of a link */
  target?: string;
}
export interface OpenVolume {
  /** The machine takes them at its start and sets this to null. */
  files: Map<string, VolumeFile & { data?: Blob | Uint8Array }> | null;
}
export interface SavedFile extends VolumeFile {
  size?: number;
  /** Changes when the file was written: compare it with the one of the last save. */
  sig?: string;
  /** The machine wrote the file since the last save. */
  dirty?: boolean;
  /** The data of a file; call it before save resolves. */
  read?(): Promise<Uint8Array>;
}
export interface VolumeStore<V extends OpenVolume = OpenVolume> {
  open(name: string): Promise<V>;
  /** The whole tree of the volume, every few seconds while containers run and at sync(). */
  save(volume: V, files: Map<string, SavedFile>): Promise<unknown>;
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
  /** For pulls: a decoder for layers with zstd (openStore of layers.mjs), and the name of the cache of the configurations. */
  images?: { zstd?: new (ondata: (chunk: Uint8Array, last: boolean) => void) => { push(chunk: Uint8Array, last?: boolean): void }; cache?: string };
}
/** Answers the calls of index.mjs. */
export function serve(options?: ServeOptions): void;
