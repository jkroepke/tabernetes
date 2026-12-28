// What esbuild puts in (mise.toml), and what the browsers have and TypeScript does not know here.
declare const TABERNETES_VERSION: string;

interface Navigator {
  /** Chromium only */
  readonly userAgentData?: { readonly platform: string; getHighEntropyValues(hints: string[]): Promise<{ architecture: string }> };
}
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
  createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle>;
}
declare namespace WebAssembly {
  /** of JavaScript Promise Integration */
  const Suspending: unknown;
}
