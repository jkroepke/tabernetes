// The persistent volumes of the browser (ctab/volumes.ts) for the pods of a node in the tab. The kubelet
// asks the agent for them, which is a CSI driver (node/agent/csi.go), and the agent asks this host:
//
//   POST /volumes/<name>?path=<path>   opens the volume. The answer is the number of its mount, which the agent
//                                      mounts at the path: mount -t tabfs -o index=<number>,export
//   DELETE /volumes/<name>             closes it, once the agent has saved and unmounted it
//
// The machine saves an open volume every few seconds, and when the node ends (vm/api/machine.ts).
//
// A pod reaches this host too, and one with the network of the node can read what the agent sends. So a
// request has a number and a signature of it with the key, which only the agent has, and a number counts once.

import type { Machine } from "../vm/api/machine.ts";
import type { VolumeStore } from "../vm/api/public.ts";

interface NodeVolumesOptions {
  machine: Pick<Machine, "attach" | "detach">;
  store: VolumeStore;
  /** without one, the node gets no volumes */
  key?: string;
  /** gets how many are open */
  opened(n: number): void;
  /** calls back with the name of a volume that is to be deleted (ctab/volumes.ts) */
  onRemove?(removed: (name: string) => void): void;
}

/** nodeVolumes answers a request, or returns null when it is for none of the volumes. */
export function nodeVolumes({ machine, store, key, opened, onRemove }: NodeVolumesOptions) {
  const numbers = new Set<string>(); // of the requests so far
  const text = new TextEncoder();
  const imported = key ? crypto.subtle.importKey("raw", text.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]) : null;
  const signed = async (auth: string, method: string, url: URL) => {
    const [, n, hex] = auth.match(/^(\d+) ([0-9a-f]{64})$/) ?? [];
    if (!imported || !n || numbers.has(n)) return false;
    const signature = Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
    if (!await crypto.subtle.verify("HMAC", await imported, signature, text.encode(`${n} ${method} ${url.pathname}${url.search}`)) || numbers.has(n)) return false;
    numbers.add(n);
    return true;
  };
  const open = new Map<string, number>(); // name -> its mount
  const turns = new Map<string, Promise<unknown>>(); // name -> the last request, the next one waits for it
  const inTurn = <T>(name: string, run: () => Promise<T>) => {
    const turn = (turns.get(name) ?? Promise.resolve()).then(run, run);
    turns.set(name, turn);
    const done = () => { if (turns.get(name) === turn) turns.delete(name); };
    turn.then(done, done);
    return turn;
  };
  const close = (name: string, discard = false) => {
    if (!open.has(name)) return;
    machine.detach(open.get(name)!, discard);
    open.delete(name);
    opened(open.size);
  };

  // Its claim is gone, so nothing of it needs a save. Without this, a volume that the browser cannot
  // save, because its storage is full, would stay open here, and could not be deleted to make room.
  onRemove?.((name) => { void inTurn(name, async () => close(name, true)); });

  return (url: URL, { method, headers }: { method?: string; headers?: Headers } = {}): Promise<Response> | null => {
    const [, name] = url.pathname.match(/^\/volumes\/([\w.-]+)$/) ?? [];
    if (!name || /^\.+$/.test(name)) return null;
    return inTurn(name, async () => {
      if (!await signed(headers?.get("authorization") ?? "", method ?? "GET", url)) return new Response("this is for the agent of the node\n", { status: 403 });
      try {
        if (method === "DELETE") {
          close(name);
          return new Response("");
        }
        // The agent asks only while it has not mounted the volume. If it is open all the same, the answer
        // to the last request got lost, and what the kernel wrote since is not in the tree of that mount.
        close(name);
        const id = await machine.attach(name, store, { container: 0, path: url.searchParams.get("path") ?? "" });
        open.set(name, id);
        opened(open.size);
        return new Response(String(id));
      } catch (e) {
        return new Response(`${(e as Error | null)?.message || e}\n`, { status: 502 });
      }
    });
  };
}
