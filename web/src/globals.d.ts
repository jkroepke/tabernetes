// What is global here: what esbuild puts in (mise.toml), what the Go program of the control plane and
// its page share by names of globalThis, and what the browsers have and TypeScript does not know yet.
import type { ControlPlane, Forward, Go, LastJoin, SavedCluster, TabSession } from "./types.ts";
import type { MemoryFS } from "./fs.ts";
import type { RunningTerminal } from "./terminal.ts";

declare global {
  const KERNEL_VERSION: string;
  const TABERNETES_BUILD: string;
  const TABERNETES_IMAGE: string;
  const TABERNETES_VERSION: string;
  const TABERNETES_WASM_SIZE: number;

  // of wasm_exec.js
  var Go: new () => Go;
  // for Go: the file system of the program, and its process
  var fs: MemoryFS;
  var process: Record<string, unknown>;

  /** what the running control plane offers (k8s/tabernetes/main.go), or the part of it that a tab without Go has */
  var tabernetes: ControlPlane;
  var tabernetesMemory: WebAssembly.Memory | undefined;
  var tabernetesSeed: Uint8Array | undefined;
  var tabernetesState: SavedCluster;
  var tabernetesVersion: string;
  var tabernetesStatus: (text: string) => void;
  var tabernetesForwards: ((list: Forward[]) => void) | undefined;
  var tabernetesRemoveVolume: (name: string) => Promise<unknown>;
  var tabernetesVolumeNames: () => Promise<string[]>;
  // for the tests and the console of the browser
  var tabernetesTerminal: RunningTerminal | undefined;
  var tabernetesSession: TabSession;
  var tabernetesNode: string;
  var tabernetesCrash: string[];
  var tabernetesLogs: string[];
  var tabernetesLastJoin: LastJoin;

  interface Navigator {
    /** Chromium only */
    readonly deviceMemory?: number;
    readonly userAgentData?: { readonly platform: string };
  }
  interface StorageEstimate {
    /** Chromium only */
    usageDetails?: { fileSystem?: number; caches?: number; indexedDB?: number };
  }
  interface WorkerOptions {
    /** of a SharedWorker, Chrome 148 */
    extendedLifetime?: boolean;
  }
}
