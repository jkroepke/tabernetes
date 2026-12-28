// A shell on a node in this tab (join --here), in a terminal of its own: a program
// beside the kubelet and containerd, started by the init of the VM like kubectl
// exec in a pod. It needs neither the control plane nor a ready node.
import { openSession } from "../vm/api/session.ts";
import type { Terminal } from "@xterm/xterm";
import type { TCPConnection } from "../vm/host/tcpip.ts";
import type { Bytes, Handle } from "../ctab/types.ts";

/** openTerm of web/src/screen.ts */
type OpenTerm = (element: HTMLElement, signal: AbortSignal) => { term: Terminal; resized: { disconnect(): void } };
export interface ShellOptions { command?: string[]; openTerm: OpenTerm }

const EXEC_PORT = 60250; // of init (vm/init/init.c)

// connection is a connection of a VM (connect in vm.ts) as session.ts uses one.
// shown(fn) calls fn once the terminal has shown all that came: the node waits while the
// terminal is behind.
function connection(handle: Handle, shown: (fn: () => void) => void) {
  const on: Record<string, (data?: Bytes) => void> = {};
  const data = (b: Bytes) => {
    const n = b.length;
    on.data(b);
    shown(() => conn.read(n));
  };
  const conn: ReturnType<Handle["connect"]> = handle.connect(EXEC_PORT, () => on.connect(), data, () => on.shutdown(), () => on.close(), true);
  return { on(event: string, fn: (data?: Bytes) => void) { on[event] = fn; }, write: (b: Bytes) => conn.write(b), close: () => conn.close() } as unknown as TCPConnection;
}

// bash, or sh in a node image without it
const SHELL = ["/bin/sh", "-c", "command -v bash >/dev/null && exec bash -l; exec sh -l"];

// openShell starts command in the terminal that openTerm (web/src/screen.ts) puts into element. It resolves once the
// program runs, and rejects when the node cannot start it.
export async function openShell(handle: Handle, element: HTMLElement, { command = SHELL, openTerm }: ShellOptions) {
  const ends = new AbortController();
  const { term, resized } = openTerm(element, ends.signal);
  term.options.convertEol = false; // the tty of the program does that
  const close = () => {
    conn.close();
    ends.abort();
    resized.disconnect();
    term.dispose();
    element.replaceChildren();
  };
  const conn = connection(handle, (fn) => term.write("", fn));
  let shell;
  try {
    shell = await openSession(conn, { container: 0, cmd: command, tty: true, stdin: true, rows: term.rows, cols: term.cols });
  } catch (e) {
    close();
    throw e;
  }
  shell.listen((_, b) => term.write(b.slice()));
  const enc = new TextEncoder();
  term.onData((s) => void shell.write(enc.encode(s)));
  term.onBinary((s) => void shell.write(Uint8Array.from(s, (c) => c.charCodeAt(0))));
  term.onResize((size) => shell.resize(size));
  shell.resize(term); // it may have changed since the request
  term.focus();
  return { terminal: term, exited: shell.exited, close };
}
