// The workers that unpack zstd (unzstd.ts), for the control plane and the kernel of the pods. Both come at
// the start of the page, so they share the workers: to start one more costs more CPU time than to unpack the kernel.
import type { Bytes } from "../../ctab/types.ts";

interface Unpacker {
  worker: Worker;
  queue: { resolve(b: Bytes): void; reject(e: Error): void }[]; // a worker answers in order
}
const pools = new Map<string, { workers: Unpacker[]; users: number }>(); // the URL of unzstd.js -> its workers

function start(url: string): Unpacker {
  const worker = new Worker(url), queue: Unpacker["queue"] = [];
  worker.onmessage = ({ data }) => { const q = queue.shift()!; data.error ? q.reject(new Error(data.error)) : q.resolve(data.out); };
  worker.onerror = (e) => { e.preventDefault(); queue.splice(0).forEach((q) => q.reject(new Error(`zstd worker: ${e.message}`))); };
  return { worker, queue };
}

/** Starts up to count workers now. They stay until everyone who called this has called end. */
export function unpacker(url: string, count: number) {
  let pool = pools.get(url)!;
  if (!pool) pools.set(url, pool = { workers: [], users: 0 });
  pool.users++;
  while (pool.workers.length < count) pool.workers.push(start(url));
  return {
    /** a zstd frame, or a Blob with gzip */
    unpack: (frame: Bytes | Blob) => new Promise<Bytes>((resolve, reject) => {
      const { worker, queue } = pool.workers.reduce((a, b) => (b.queue.length < a.queue.length ? b : a));
      queue.push({ resolve, reject });
      worker.postMessage(frame, frame instanceof Blob ? [] : [frame.buffer]);
    }),
    end() {
      if (--pool.users) return;
      pools.delete(url);
      for (const { worker } of pool.workers) worker.terminate();
    },
  };
}

/** Loads a file and unpacks it. preload of ctab/vm.ts calls it for the kernel of the pods. */
export const unpackFile = (workerURL = "") => async (url: string) => {
  const { unpack, end } = unpacker(workerURL, 1);
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status} ${r.statusText}`);
    return await unpack(new Uint8Array(await r.arrayBuffer()));
  } finally {
    // The control plane often starts to load a moment after the kernel is there (from the cache, or on a fast link).
    setTimeout(end, 2000);
  }
};
