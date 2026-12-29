// Files between the computer and the file system of the shell (fs.ts): dropped
// on the terminal, "upload" (a file picker) and "download". That is also the
// way for a manifest that fetch() cannot read, because its server sends no
// CORS headers, such as the files of a GitHub release.
import type { CommandContext, TabSession } from "./types.ts";

const DIM = (s: string) => `\x1b[2m${s}\x1b[0m`;

// The file system is in memory, and what is in ~ goes to IndexedDB, too.
const MAX = 256 << 20;

// The file system is where Go is: in this tab or in the shared worker
// (bridge.ts). dir is the working directory for a relative path.
export function readFile(dir: string, path: string) { return globalThis.fs.readFile(join(dir, path)); }
export function writeFile(dir: string, path: string, data: string | Uint8Array) {
  const { fs } = globalThis, name = join(dir, path);
  fs.mkdirSync(name.replace(/\/[^/]*$/, "") || "/");
  fs.writeFileSync(name, data);
}
const join = (dir: string, path: string) => (path.startsWith("/") ? path : `${dir.replace(/\/$/, "")}/${path}`);

const size = (n: number) => (n < 1000 ? `${n} B` : n < 999_500 ? `${Math.ceil(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`);

// clean takes the control characters out of a name: the terminal shows it.
const clean = (name: string) => name.replace(/[\x00-\x1f\x7f]/g, "_");

// quote makes one word of the shell out of a path.
export const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

// store writes files ({path, file}) to dir and returns a line about each.
interface Picked { path: string; file: File }
async function store(session: TabSession, dir: string, files: Picked[]) {
  const lines: string[] = [];
  let failed = false;
  for (const { path, file } of files) {
    try {
      if (file.size > MAX) throw new Error(`${size(file.size)} is too much, the files are in memory (up to ${size(MAX)})`);
      await session.writeFile(dir, path, new Uint8Array(await file.arrayBuffer()));
      lines.push(`${path}  ${DIM(`${size(file.size)}, in ${dir.replace(/^\/root(?=\/|$)/, "~")}`)}`);
    } catch (e) {
      failed = true;
      lines.push(`${path}: ${(e as Error).message}`);
    }
  }
  return { lines, failed };
}

// walk lists the files of a dropped entry, a file or a directory.
async function walk(entry: FileSystemEntry, path = clean(entry.name)): Promise<Picked[]> {
  const get = <T>(o: object, m: string) => new Promise<T>((resolve, reject) => (o as Record<string, (ok: (v: T) => void, no: (e: unknown) => void) => void>)[m](resolve, reject));
  if (entry.isFile) return [{ path, file: await get<File>(entry, "file") }];
  const out: Picked[] = [], reader = (entry as FileSystemDirectoryEntry).createReader();
  // it gives up to 100 entries at a time
  for (let l: FileSystemEntry[]; (l = await get<FileSystemEntry[]>(reader, "readEntries")).length;) for (const e of l) out.push(...await walk(e, `${path}/${clean(e.name)}`));
  return out;
}

// dropFiles puts the files that a person drops on el into the directory dir().
// done(names, lines) then gets their names and what to say about them.
export function dropFiles(el: HTMLElement, { session, signal, dir }: { session: TabSession; signal: AbortSignal; dir: () => string }, done: (names: string[], lines: string[]) => void) {
  const has = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
  const mark = (on: boolean) => { el.style.outline = on ? "2px dashed #888" : ""; el.style.outlineOffset = on ? "-4px" : ""; };
  el.addEventListener("dragover", (e) => {
    if (!has(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "copy";
    mark(true);
  }, { signal });
  el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget as Node | null)) mark(false); }, { signal });
  el.addEventListener("drop", async (e) => {
    if (!has(e)) return;
    e.preventDefault();
    mark(false);
    // the list is empty after the first await
    const items = [...e.dataTransfer!.items].filter((i) => i.kind === "file").map((i) => ({ entry: i.webkitGetAsEntry?.(), file: i.getAsFile() }));
    try {
      const files = (await Promise.all(items.map(({ entry, file }) => (entry?.isDirectory ? walk(entry) : [{ path: clean(file!.name), file: file! }])))).flat();
      const { lines } = await store(session, dir(), files);
      done(items.map(({ entry, file }) => clean((entry ?? file)!.name)), lines);
    } catch (err) { done([], [`drop: ${(err as Error).message}`]); }
  }, { signal });
}

export function fileBuiltins(session: TabSession) {
  return {
    async upload(args: string[], { write, dir }: CommandContext) {
      if (args.length > 1 || args[0]?.startsWith("-")) {
        write("usage: upload [directory]\nPicks files of your computer and puts them into the working directory. Dropping them on the terminal does the same.\n");
        return 2;
      }
      // else the browser does nothing, and there is no event for that
      if (navigator.userActivation && !navigator.userActivation.isActive) {
        write("upload: the browser opens the file picker only right after a key press. Drop the files on the terminal instead.\n");
        return 1;
      }
      const input = document.createElement("input");
      input.type = "file";
      input.multiple = true;
      const picked = new Promise<File[]>((resolve) => {
        input.addEventListener("change", () => resolve([...input.files!]));
        input.addEventListener("cancel", () => resolve([]));
      });
      input.click();
      const files = (await picked).map((file) => ({ path: clean(file.name), file }));
      if (!files.length) return 1;
      const { lines, failed } = await store(session, args[0] ? join(dir, args[0]) : dir, files);
      write(`${lines.join("\n")}\n`);
      return failed ? 1 : 0;
    },
    async download(args: string[], { write, dir }: CommandContext) {
      if (!args.length || args[0].startsWith("-")) {
        write("usage: download <file>...\nSaves files of the shell to your computer.\n");
        return 2;
      }
      let code = 0;
      for (const path of args) {
        try {
          const url = URL.createObjectURL(new Blob([await session.readFile(dir, path)]));
          const a = document.createElement("a");
          a.href = url;
          a.download = path.replace(/^.*\//, "");
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        } catch (e) {
          write(`download: ${path}: ${{ ENOENT: "no such file or directory", EISDIR: "is a directory" }[(e as Error).message.split(":")[0] as "ENOENT"] ?? (e as Error).message}\n`);
          code = 1;
        }
      }
      return code;
    },
  };
}
