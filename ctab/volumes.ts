// Persistent volumes of the tab pods (k8s/tabernetes/provision.go) in the
// origin private file system: tabernetes/volumes/<PV name>/ with the three
// files of a volume of the runtime (vm/api/volume.ts): `data` has
// the pages of the files, `index-0` and `index-1` the tree, written in
// turn. The worker of a pod (podworker.ts) holds them open while the pod
// runs: the kernel reads a page from `data` when a program does, and writes
// the pages that changed back to it.
//
// Until v2.2 a volume was index-0.json, index-1.json and a file b<N> per
// file, read whole at the start of a pod and written back file by file.
// openVolume turns such a volume into the new files.

import { isSaved, openVolume as open } from "../vm/api/volume.ts";

/** The files of a volume that are open. */
export interface VolumeFiles { data: FileSystemSyncAccessHandle; index: FileSystemSyncAccessHandle[] }

/** The same with both files of the index. */
type OpenFiles = Parameters<typeof open>[0];
/** A file of a volume in the format of before. */
interface OldFile { type: string; mode: number; uid?: number; gid?: number; mtime?: number; target?: string; blob?: string }
/** What the index of a volume says about a file (vm/api/volume.ts). */
interface Entry { path: string; ino: number; mode: number; uid: number; gid: number; mtime: number; size: number; target?: string }

async function volumesDir(create: boolean) {
  // Safari has the storage, but gives a private window none
  let root;
  try {
    root = await navigator.storage.getDirectory();
  } catch (e) {
    throw new Error("it keeps no files for this page, maybe because the window is private", { cause: e });
  }
  const t = await root.getDirectoryHandle("tabernetes", { create });
  return t.getDirectoryHandle("volumes", { create });
}

// A node of join --here keeps a volume open until it is saved. This channel tells it that
// nobody needs the volume any more (ntab/nodevolumes.ts).
const REMOVED = "tabernetes-volume-removed";

export function onRemoveVolume(removed: (name: string) => void) {
  new BroadcastChannel(REMOVED).onmessage = ({ data }) => removed(data);
}

// removeVolume deletes the data of a volume (the provisioner). claimGone: its
// claim was deleted, so a node that has it open lets go of it.
export async function removeVolume(name: string, claimGone = false) {
  let dir;
  try {
    dir = await volumesDir(false);
  } catch {
    return; // nothing kept
  }
  if (claimGone) {
    const channel = new BroadcastChannel(REMOVED);
    channel.postMessage(name);
    channel.close();
  }
  await remove(dir, name);
}

// The files of a volume are open while its pod runs, and a moment longer:
// the worker of the pod ends after it wrote back.
async function remove(dir: FileSystemDirectoryHandle, name: string, wait = 5000) {
  const end = Date.now() + wait;
  for (;;) {
    try {
      await dir.removeEntry(name, { recursive: true });
      return;
    } catch (e) {
      if ((e as Error | null)?.name === "NotFoundError") return;
      if ((e as Error | null)?.name !== "NoModificationAllowedError" || Date.now() > end) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

// volumeNames lists the volumes that have data.
export async function volumeNames() {
  const out: string[] = [];
  try {
    for await (const name of (await volumesDir(false)).keys()) out.push(name);
  } catch { /* none */ }
  return out;
}

// forgetVolumes deletes all volumes (forget).
export async function forgetVolumes() {
  const root = await navigator.storage.getDirectory();
  const t = await root.getDirectoryHandle("tabernetes").catch(() => null);
  if (t) await remove(t, "volumes").catch(() => {});
}

// A sync access handle of a file of the volume. The pod that had the volume
// before may still be there for a moment (Go starts the next one when the
// first wrote back, the worker ends after that), so a handle that is taken
// is asked for again for a while.
async function handle(dir: FileSystemDirectoryHandle, name: string, wait = 8000): Promise<FileSystemSyncAccessHandle> {
  const file = await dir.getFileHandle(name, { create: true }), end = Date.now() + wait;
  for (;;) {
    try {
      return await file.createSyncAccessHandle();
    } catch (e) {
      if ((e as Error | null)?.name !== "NoModificationAllowedError" || Date.now() > end) {
        throw (e as Error | null)?.name === "NoModificationAllowedError" ? new Error("the volume is in use by another pod or tab") : e;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const OLD_FILE = /^(index-[01]\.json|b\d+)$/;

// The files of a volume in the format of before: path -> entry, or null.
async function oldVolume(dir: FileSystemDirectoryHandle): Promise<Record<string, OldFile> | null> {
  let index: { gen: number; files: Record<string, OldFile> } | null = null;
  for (const slot of ["index-0.json", "index-1.json"]) {
    try {
      const i = JSON.parse(await (await (await dir.getFileHandle(slot)).getFile()).text());
      if (i.files && !(index?.gen! > i.gen)) index = i;
    } catch { /* no such slot, or a broken one */ }
  }
  return index?.files ?? null;
}

// Copies a volume of the format of before into the new files, as a kernel
// would write it: page by page, then the tree.
async function convert(dir: FileSystemDirectoryHandle, files: Record<string, OldFile>, vol: ReturnType<typeof open>) {
  const PAGE = 4096, BATCH = 256, entries: Entry[] = [];
  const addrs = new Array<number>(BATCH), pgoffs = new Array<number>(BATCH);
  let ino = 1;
  if (!files[""]) entries.push({ path: "", ino: ino++, mode: 0o040777, uid: 0, gid: 0, mtime: 0, size: 0 });
  // a directory comes before what is in it
  for (const [path, f] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const e: Omit<Entry, "mode"> & { mode?: number } = { path, ino: ino++, uid: f.uid ?? 0, gid: f.gid ?? 0, mtime: f.mtime ?? 0, size: 0 };
    if (f.type === "dir" || !path) e.mode = 0o040000 | (f.mode & 0o7777);
    else if (f.type === "link") { e.mode = 0o120777; e.target = f.target; }
    else if (f.type === "file") {
      e.mode = 0o100000 | (f.mode & 0o7777);
      const blob = f.blob ? await (await dir.getFileHandle(f.blob)).getFile().catch(() => null) : null;
      e.size = blob ? blob.size : 0;
      for (let at = 0; at < e.size; at += BATCH * PAGE) {
        const part = new Uint8Array(await blob!.slice(at, at + BATCH * PAGE).arrayBuffer()), n = Math.ceil(part.length / PAGE);
        const pages = new Uint8Array(n * PAGE), words = new Uint32Array(pages.buffer);
        pages.set(part);
        // a page of zeroes stays a hole of the file
        let m = 0;
        for (let i = 0; i < n; i++) {
          if (words.subarray(i * PAGE / 4, (i + 1) * PAGE / 4).every((w) => !w)) continue;
          addrs[m] = i * PAGE;
          pgoffs[m++] = at / PAGE + i;
        }
        if (m) vol.store.puts(e.ino, pages, addrs, pgoffs, m);
      }
    } else continue;
    entries.push(e as Entry);
  }
  vol.commit(entries);
}

// openVolume opens the files of a volume for the machine of a pod (the
// store of a volume of vm/api: {data, index}), and makes them first
// when the volume is new or of the format of before.
export async function openVolume(name: string): Promise<VolumeFiles> {
  const dir = await (await volumesDir(true)).getDirectoryHandle(name, { create: true });
  const handles: VolumeFiles = { data: await handle(dir, "data"), index: [] };
  try {
    for (const slot of ["index-0", "index-1"]) handles.index.push(await handle(dir, slot));
    const names: string[] = [];
    for await (const n of dir.keys()) if (OLD_FILE.test(n)) names.push(n);
    if (names.length) {
      // The files of before go only when the new ones have the volume: a tab that closes in
      // between starts again from them.
      let done = isSaved(handles.index);
      if (!done) {
        const old = await oldVolume(dir);
        if (old) {
          for (const h of [...handles.index, handles.data]) h.truncate(0); // what such a tab left
          await convert(dir, old, open(handles as OpenFiles));
        }
        // files without an index are a first write-back that broke off: the volume was empty
        else if (names.some((n) => n.startsWith("index-"))) throw new Error("the volume has no index that can be read");
        done = true;
      }
      if (done) for (const n of names) await dir.removeEntry(n).catch(() => {});
    }
  } catch (e) {
    for (const h of [handles.data, ...handles.index]) h.close();
    throw e;
  }
  return handles;
}
