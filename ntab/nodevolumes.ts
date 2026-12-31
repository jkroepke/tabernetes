// The persistent volumes of the browser (ctab/volumes.ts) for the pods of a node in the tab. The kubelet
// asks the agent for them, which is a CSI driver (node/agent/csi.go), and the agent asks this host:
//
//   POST /volumes/<name>?path=<path>   opens the volume. The answer is the number of its mount, which the agent
//                                      mounts at the path: mount -t tabfs -o index=<number>,export
//   DELETE /volumes/<name>             closes it, once the agent has saved and unmounted it
//
// The machine saves an open volume every few seconds, and when the node ends (vm/api/machine.ts).
//
// A pod reaches this host too. So a request needs the key that only the agent has.

import type { Machine } from "../vm/api/machine.ts";
import type { VolumeStore } from "../vm/api/public.ts";

interface NodeVolumesOptions {
  machine: Pick<Machine, "attach" | "detach">;
  store: VolumeStore;
  /** without one, the node gets no volumes */
  key?: string;
  /** gets how many are open */
  opened(n: number): void;
}

/** nodeVolumes answers a request, or returns null when it is for none of the volumes. */
export function nodeVolumes({ machine, store, key, opened }: NodeVolumesOptions) {
  const open = new Map<string, number>(); // name -> its mount
  const turns = new Map<string, Promise<unknown>>(); // name -> the last request, the next one waits for it
  const inTurn = <T>(name: string, run: () => Promise<T>) => {
    const turn = (turns.get(name) ?? Promise.resolve()).then(run, run);
    turns.set(name, turn);
    const done = () => { if (turns.get(name) === turn) turns.delete(name); };
    turn.then(done, done);
    return turn;
  };
  const close = (name: string) => {
    if (!open.has(name)) return;
    machine.detach(open.get(name)!);
    open.delete(name);
    opened(open.size);
  };

  return (url: URL, { method, headers }: { method?: string; headers?: Headers } = {}): Promise<Response> | null => {
    const [, name] = url.pathname.match(/^\/volumes\/([\w.-]+)$/) ?? [];
    if (!name || /^\.+$/.test(name)) return null;
    if (!key || headers?.get("authorization") !== `Bearer ${key}`) return Promise.resolve(new Response("this is for the agent of the node\n", { status: 403 }));
    return inTurn(name, async () => {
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
