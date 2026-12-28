// What the browsers and Node.js have and TypeScript does not know here.
/** In a worker only, so the types of a page lack it. */
interface FileSystemSyncAccessHandle {
  read(buffer: AllowSharedBufferSource, options?: { at?: number }): number;
  write(buffer: AllowSharedBufferSource, options?: { at?: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}
interface FileSystemFileHandle {
  /** mode: Chrome 121 */
  createSyncAccessHandle(options?: { mode?: "readwrite" | "read-only" | "readwrite-unsafe" }): Promise<FileSystemSyncAccessHandle>;
}
interface MessagePort {
  /** of Node.js: whether the port keeps the process alive */
  ref?(): void;
  unref?(): void;
}
/** of Node.js: a browser has none */
declare var setImmediate: ((fn: () => void) => void) | undefined;
declare namespace WebAssembly {
  // JavaScript Promise Integration
  /** An import that stops the stack of the module until the promise of fn is there. */
  const Suspending: new (fn: (...args: any[]) => unknown) => ImportValue;
  function promising(fn: ExportValue): (...args: any[]) => Promise<unknown>;
}
