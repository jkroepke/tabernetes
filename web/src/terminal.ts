// Browser terminal for Tabernetes: boots the control plane, or joins the one
// in the shared worker, and runs a shell. The shell (mvdan.cc/sh) and
// kubectl live in the wasm binary, in the shared worker or in this tab. This
// file only does the line editing and the builtins that need the browser.
import { installFS } from "./fs.ts";
import { clusterState, loadHome, saveHome, forget, sweepLayers, keepStorage } from "./state.ts";
import { unpacker } from "./unpacker.ts";
import { zstdFrames, instantiate, runGo, stopGo } from "./wasm.ts";
import { coldParts } from "./coldparts.ts";
import { vmAPI, prepareWorker, unsupported } from "../../ctab/vm.ts";
import { layersFree } from "../../vm/api/layers.ts";
import { gpuAPI } from "./gpu.ts";
import { openRequests } from "./bridge.ts";
import { sayAllGone } from "./relay.ts";
import { dropFiles, fileBuiltins, quote, readFile, writeFile } from "./files.ts";
import { progressLine } from "./progress.ts";
import { openTerm } from "./screen.ts";
import { wrap } from "./wrap.ts";
import { controlPlane } from "./usage.ts";
import { bootLog } from "./bootlog.ts";
import { kitty } from "./kitty.ts";
import * as tourSteps from "./tour.ts";
import type { Terminal } from "@xterm/xterm";
import type { PodWorker } from "../../ctab/types.ts";
import type { joinNodes } from "./join.ts";
import type { Builtin, Progress, Usage } from "./public.ts";
import type { Cluster } from "./tabs.ts";
import type { Capture, ControlPlane, GoExports, GoSession, Isolated, Output, PartSink, Pods, SessionHost, ShellBuiltin, ShellContext, TabSession, TerminalBuiltin, TerminalBuiltins } from "./types.ts";

type Bytes = Uint8Array<ArrayBuffer>;
type Stopped = "shutdown" | "poweroff" | "reboot";

/** What startTerminal needs from the page (start in lib.ts). */
export interface TerminalOptions {
  cluster: Cluster | null;
  pods?: Pods;
  isolated?: Isolated;
  /** of the prompt */
  host?: string;
  /** the command lines of a link */
  commands?: string[];
  onBusy?(busy: boolean): void;
  onProgress?(progress: Progress & { cached: boolean }): void;
  onLogs?(read: (lines: number) => Promise<string>): void;
  onOff?(how: Stopped | null, start?: () => void): void;
  onStop?(how: Stopped): void;
  wasmURL: string;
  /** of unzstd.ts */
  workerURL: string;
  wasmSize: number;
  /** boots again in this page */
  restart(): void;
  /** closes the nodes of join, without a shared worker: with one, joinNodes hears of the end itself */
  closeNodes(): void;
  builtins?: TerminalBuiltins;
  /** the commands of the page (addCommand in lib.ts), which come and go */
  custom: ReadonlyMap<string, Builtin>;
  /** the cluster leaves the page (destroy in lib.ts) */
  signal: AbortSignal;
  /** gets what ends the control plane of this tab, without a shared worker, as soon as it starts */
  onHere(stop: () => Promise<void>): void;
  /** the commands doom and llm, if the page turned them on */
  extras: string[];
  /** servers with archives of repositories, for git clone */
  git: string[];
}

/** The terminal of a cluster that runs, and what lib.ts puts beside it. */
export interface StartedTerminal {
  term: Terminal;
  exec(command: string): Promise<number>;
  capture: Capture;
  session: TabSession;
  offer(commands: string[]): Promise<void>;
  power(reboot: boolean): Promise<number>;
  shutdown(): Promise<number>;
  restart(): void;
  reboot(): Promise<number>;
  nodes: ReturnType<typeof joinNodes>["api"];
  usage(): Promise<Usage>;
}
/** The same, or only the terminal with the error of a cluster that did not start. */
export type RunningTerminal = Pick<StartedTerminal, "term" | "restart"> & Partial<StartedTerminal> & { error?: Error };

/** What the commands of this file get; those of the page get only what is in the types of the package. */
interface Joined {
  session: TabSession;
  name: string;
  ip: string;
  /** ends the control plane of this tab and its pods; not there with a shared worker */
  end?(): void;
}

/** The command lines that wait on the prompt: of the tour, or of a link. */
interface Tour { step: number; start: boolean; commands?: string[] }
interface Search { query: string; at: number; failed: boolean; saved: [line: string, cursor: number] }

/** One that is shown says already in the terminal why. */
type ShownError = Error & { shown?: boolean };

const DIM = (s: string) => `\x1b[2m${s}\x1b[0m`;
// The terminal tells Go every ACK bytes that it has shown the output.
const ACK = 64 << 10;

// startTerminal puts the terminal into el. Without el (createCluster without the option terminal) everything else is
// the same. A cluster that does not start gives {term, restart, error}.
export async function startTerminal(el: HTMLElement | undefined, opts: TerminalOptions): Promise<RunningTerminal> {
  // the host name of the prompt and of the wall messages
  const host = opts.host || "tabernetes";
  const ends = new AbortController(); // ends the listeners on el
  const { term, resized } = openTerm(el, ends.signal);
  // bootAgain leaves this terminal, whose control plane is gone, for a new one in this page (lib.ts).
  let restarting = false;
  const leave = () => {
    resized.disconnect();
    ends.abort();
    term.dispose();
    el?.replaceChildren();
  };
  opts.signal.addEventListener("abort", leave, { signal: ends.signal });
  const bootAgain = () => {
    if (restarting || opts.signal.aborted) return;
    restarting = true;
    leave();
    opts.restart();
  };
  // restart boots again after poweroff or reboot: in this page when the
  // control plane runs in the shared worker, else by a reload,
  // which ends the control plane of this tab.
  const restart = () => { if (cluster) bootAgain(); else if (!opts.signal.aborted) location.reload(); };

  // say shows a text of the page itself and breaks its lines between words.
  const say = (text: string) => { for (const l of wrap(text, Math.min(term.cols, 100))) term.writeln(l); };
  say("\x1b[1mTabernetes\x1b[0m: a real Kubernetes control plane, compiled to WebAssembly, running in your browser.");
  say(DIM("kube-apiserver, kube-controller-manager, kube-scheduler and kubectl are the upstream " +
    "components. etcd is replaced by a tiny in-memory implementation. All of it runs in this browser, not on a server."));
  say(DIM("The browser keeps the cluster and your files in ~ for the next visit; forget deletes them."));
  if (opts.pods?.vm && unsupported) say(`\x1b[33mPods will not start: ${unsupported}.\x1b[0m`);
  term.writeln("");

  const t0 = performance.now();
  const steps = bootLog((s) => term.write(s), () => ((performance.now() - t0) / 1000).toFixed(1), () => term.cols);
  globalThis.tabernetesStatus = steps.step;
  // The images that forget left to the pods that still ran with them.
  sweepLayers().catch(() => {});
  // With a shared worker, the control plane runs there, and so do the shell,
  // kubectl and the kubelet of this tab (tabs.ts, bridge.ts): the tab needs
  // no Go. Without one, the tab runs all of it itself.
  const cluster = opts.cluster;
  const logs: string[] = [];
  const crash: string[] = [];
  // readLogs returns the last n lines of the control plane logs. With a shared worker, the
  // control plane logs there, and one that is gone left its last lines behind (tabs.ts).
  const readLogs = async (n: number) => {
    const all = cluster ? cluster.ended?.logs ?? await cluster.rpc("logs", n + 1).catch(() => "") : logs.join("");
    return all.split("\n").slice(-n - 1).join("\n");
  };
  opts.onLogs?.(readLogs); // also for a control plane that does not start
  globalThis.tabernetesCrash = crash;
  // poweroff in a tab without a shared worker reloaded the page: it stays
  // off until a key is pressed.
  const off = !cluster && takePoweroff();
  if (off) {
    term.writeln("The control plane is powered off. Press Enter to start it.");
    await new Promise<void>((resolve) => {
      const keys = term.onData((d) => { if (/[\r\n]/.test(d)) start(); });
      const start = () => { keys.dispose(); resolve(); };
      opts.onOff?.(off, start);
      opts.signal.addEventListener("abort", start, { signal: ends.signal });
    });
    opts.signal.throwIfAborted();
    opts.onOff?.(null);
  }
  const started = cluster ? joinCluster(term, cluster, opts, crash) : bootHere(term, opts, logs, crash);
  let error: Error | undefined;
  const joined = await started.catch((e: ShownError): null => {
    error = e;
    if (!e.shown) term.writeln(`\r\n\x1b[31mthe cluster did not start: ${e.message}\x1b[0m`);
    return null;
  });
  opts.signal.throwIfAborted(); // lib.ts ends what runs already
  if (!joined) {
    // poweroff or reboot in another tab while this one still started
    term.onData((d) => { if (cluster?.ended?.off && /[\r\n]/.test(d)) restart(); });
    return { term, restart, error };
  }
  steps.end();
  const { session } = joined;
  // bytes of output from Go so far, and up to where xterm.js was asked to ack
  let shown = 0, acked = 0;
  globalThis.tabernetesNode = joined.name;
  // The worker of the first pod, with its VM and warm code. Not earlier:
  // while the control plane boots, the work made the prompt later.
  const { pods } = opts;
  if (pods?.vm) setTimeout(() => { if (!opts.signal.aborted) prepareWorker(pods.vm!); }, 0);
  void keepStorage();
  // tabernetes.shell for tests and the DevTools console, as before.
  globalThis.tabernetes ??= {} as ControlPlane;
  // The output of the shell comes as bytes (Uint8Array) and true/false for
  // the tty mode (output below); this one gives strings, as before.
  // capture runs a command line outside of the terminal (the API of
  // lib.ts): its output goes to write, not to the screen. The session has
  // one shell at a time, so it waits for the command line of the terminal,
  // and a command line typed meanwhile waits for it (submit). write gets the text and
  // whether it is stderr. stdin is a Uint8Array. signal ends the command line; the next one
  // starts once it has ended. While a command of the page runs, the shell only waits for
  // it, and a call of the page may come from there: it runs in a child of the shell.
  let busy = false; // a command line of the terminal runs
  const idle: ((v?: unknown) => void)[] = [];
  const capture: Capture = async (src, write, fns, stdin, signal) => {
    const text = [new TextDecoder(), new TextDecoder()];
    const got = (chunk: Output, isError?: boolean) => chunk instanceof Uint8Array && write?.(text[isError ? 1 : 0].decode(chunk, { stream: true }), !!isError);
    signal?.throwIfAborted();
    const inside = within.at(-1);
    if (inside) {
      const { done, cancel } = inside.exec(src, got, stdin);
      return stoppable(done, cancel, signal);
    }
    const run = gate.then(async () => {
      while (busy) await new Promise((r) => idle.push(r));
      signal?.throwIfAborted();
      const own = pageCommands(signal ?? new AbortController().signal);
      delete own.history; // it tells Go that the output goes to the terminal
      return stoppable(session.shell(src, (chunk, isError) => {
        if (!(chunk instanceof Uint8Array)) return;
        shown += chunk.length;
        session.ack(shown);
        got(chunk, isError);
      }, fns ?? own, stdin), () => session.cancel(), signal);
    });
    gate = run.catch(() => {});
    return run;
  };
  let gate: Promise<unknown> = Promise.resolve();
  // stoppable calls cancel when signal aborts, until done settles: Go takes no cancel before the command line runs.
  const stoppable = async (done: Promise<number>, cancel: () => unknown, signal?: AbortSignal) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      cancel();
      timer = setInterval(() => { if (ends.signal.aborted) clearInterval(timer); else cancel(); }, 250);
    };
    signal?.addEventListener("abort", stop);
    try { return await done; } finally {
      signal?.removeEventListener("abort", stop);
      clearInterval(timer);
    }
  };
  // The commands of the page. within has those that run now.
  const within: ShellContext[] = [];
  const pageCommands = (signal: AbortSignal, more?: { ask(text: string): Promise<string>; active(): boolean }): Record<string, ShellBuiltin> =>
    Object.fromEntries([...opts.custom].map(([name, fn]) => [name, async (args, ctx) => {
      const leaves = () => { const i = within.indexOf(ctx); if (i >= 0) within.splice(i, 1); };
      let over = false;
      within.push(ctx);
      signal.addEventListener("abort", leaves);
      try {
        return await fn(args, {
          write: ctx.write, stdin: ctx.stdin, dir: ctx.dir, signal,
          exec: async (command) => {
            signal.throwIfAborted();
            if (over) throw new Error(`${name} has ended`);
            return ctx.exec(command).done;
          },
          ask: more?.ask ?? (() => Promise.reject(new Error("there is no keyboard outside of the terminal"))),
          active: more?.active ?? (() => !over && !signal.aborted),
        });
      } finally {
        over = true;
        leaves();
        signal.removeEventListener("abort", leaves);
      }
    }]));
  globalThis.tabernetes.shell = capture;
  globalThis.tabernetesSession = session;
  term.writeln("");
  const B = (s: string) => `\x1b[1m${s}\x1b[0m`;
  const release = typeof TABERNETES_VERSION === "string" ? TABERNETES_VERSION : "dev";
  const kubernetes = typeof KUBERNETES_VERSION === "string" ? `, Kubernetes ${KUBERNETES_VERSION}` : "";
  for (const line of kitty(B(joined.name), [
    { label: "Ready", text: `in ${B(((performance.now() - t0) / 1000).toFixed(1))} s` },
    { label: "Version", text: `Tabernetes ${release}${kubernetes}` },
    { label: "Source", text: "https://github.com/jkroepke/tabernetes" },
  ], term.cols)) term.writeln(line);
  term.writeln("");
  say(`New here? Type ${"\x1b[1m"}tour${"\x1b[0m"} for a walk through the cluster. Or try ${["k version", "join", ...opts.extras].map((c) => `\x1b[1m${c}\x1b[0m`).join(", ")} or ${"\x1b[1m"}help${"\x1b[0m"}.`);

  // ---- shell ----
  // output shows what the shell writes (jsWriter, tty.go): bytes, which
  // xterm.js decodes itself, so a UTF-8 character split over two chunks
  // stays whole; or true/false when a program with a tty (kubectl exec -t)
  // takes the terminal or gives it back: its tty turns "\n" into "\r\n"
  // itself, and a lone "\n" moves one line down (convertEol must be off).
  // The change waits for the output before it. null: a program takes the keys
  // now, also those that were typed before. Flow control like ttyd: every
  // ACK bytes, xterm.js tells Go when it has shown them, and Go holds the
  // writers of commands while more than 512 KiB are on the way.
  const output = (chunk: Output) => {
    if (chunk === null) {
      if (early) keyOfCommand(takeEarly());
      return;
    }
    if (typeof chunk === "boolean") {
      term.write("", () => { term.options.convertEol = !chunk; });
      return;
    }
    shown += chunk.length;
    if (shown - acked < ACK) { term.write(chunk); return; }
    const n = (acked = shown);
    term.write(chunk, () => session.ack(n));
  };
  session.resize(term.cols, term.rows);
  term.onResize(({ cols, rows }) => session.resize(cols, rows));
  // The working directory for the prompt, after every command line.
  let cwd = await session.cwd();
  const history: string[] = [];
  let hpos = 0, line = "", cursor = 0, pending = "";
  let search: Search | null = null; // { query, at, failed, saved: [line, cursor] }
  // { step } while the tour (tour.ts) runs, or the command lines of a link
  // to the page: { step, commands }
  let tour: Tour | null = null;

  const builtins: Record<string, TerminalBuiltin> = {
    async help(args, { write }) {
      // Wrap a list of names to the terminal width, indented.
      const list = (names: string[]) => {
        const out: string[] = [];
        let row = " ";
        for (const n of names) {
          if (row.length + n.length + 1 > Math.max(40, term.cols - 2)) { out.push(row); row = " "; }
          row += " " + n;
        }
        return [...out, row];
      };
      const { tools, builtins: shell } = await session.commands();
      const terminal = [...new Set([...Object.keys(builtins), ...opts.custom.keys()])].filter((n) => n !== "help").sort();
      const version = typeof TABERNETES_VERSION === "string" ? TABERNETES_VERSION : "dev";
      write([
        `Tabernetes ${version} by Jan-Otto Kröpke, MIT licensed, https://github.com/jkroepke/tabernetes`,
        "",
        "A POSIX shell (mvdan.cc/sh) inside the wasm binary: pipes, variables, loops,",
        "functions, $(...), redirects and here-documents work. All commands:",
        "",
        "Kubernetes",
        "  kubectl, k               kubectl against the in-browser cluster",
        "  kubectl edit ...         opens vi: :wq applies, :q! cancels",
        "  helm                     Helm 4: charts from repositories, OCI registries and files",
        "  kustomize build <dir>    the kustomize in kubectl, as in kubectl apply -k <dir>",
        "",
        "Terminal",
        "  join                     connect a real node via WebRTC (needs docker)",
        "  accept <answer>          finish a join later (join asks for it)",
        "  join --keep              a node that stays and reconnects after a reload",
        "  join --kubectl           use kubectl outside the browser (join --help)",
        "  unjoin <node>            remove a node from join --keep",
        "  proxy <port>             open localhost:<port> (kubectl port-forward) in a new tab",
        "  proxy <name>[:port]      the same for a Service (web, web.<namespace>), the host of an Ingress or",
        "                           HTTPRoute, or an address of the cluster",
        "  vnc <port> [password]    show the VNC server on localhost:<port> on top of the terminal",
        ...(opts.extras.includes("doom") ? ["  doom                     KubeDoom on the node: shoot the pods of the default namespace"] : []),
        ...(opts.extras.includes("llm") ? ["  llm [model]              deploys a language model to the GPU of a tab (WebGPU)"] : []),
        "  logs [n]                 the last n lines of the control plane logs",
        "  upload [directory]       put files of your computer into ~ (or drop them on the terminal)",
        "  download <file>...       save files of the shell to your computer",
        "  history [n] | -c         the commands of this tab (Ctrl-R searches them)",
        "  forget [-y]              delete the cluster, the files in ~ and the images this browser keeps",
        "  poweroff, shutdown       stop the control plane of all tabs and forget the cluster",
        "  shutdown --keep          stop it and keep the cluster for the next start",
        "  reboot, shutdown -r      the same, then this tab boots a new cluster",
        "  clear                    clear the screen",
        "  tour                     a walk through what the cluster can do",
        "  share [command]...       a link to this page with commands to try (default: the last one)",
        ...terminal.filter((n) => !["tour", "share", "join", "accept", "unjoin", "proxy", "vnc", "logs", "upload", "download", "history", "forget", "poweroff", "shutdown", "reboot", "clear"].includes(n)).map((n) => `  ${n}`),
        "",
        "Tools (small versions, the common flags)",
        ...list(tools),
        "",
        "Shell builtins (help <name> for details)",
        ...list(shell),
        "",
        "Example: kubectl get pods -A -o name | grep dns | xargs kubectl describe",
        "Keys: Tab completes (kubectl and helm too), Ctrl-C cancels a running command, Ctrl-L clears,",
        "↑/↓ history, Ctrl-R searches it, Ctrl-W/Alt-⌫ delete a word, Ctrl-K/Ctrl-U delete to the end/start.",
        "",
      ].join("\n"));
    },
    clear() { term.clear(); },
    // tour starts after this command line (tour.ts): its steps run as
    // command lines of their own, not inside this one.
    tour() { tour = { step: 0, start: true }; },
    // share prints a link to this page that brings command lines (tour.ts).
    share(args, { write }) {
      const commands = args.length ? args : history.slice(-2, -1);
      if (!commands.length || args[0]?.startsWith("-")) {
        write("usage: share [command line]...\nA link to this page that puts the command lines on the prompt, without any: the last one.\n");
        return args[0] === "--help" ? 0 : 2;
      }
      write(tourSteps.linkTo(location.href, commands) + "\n");
    },
    // history lists the command lines of this tab like bash, history n the
    // last n, history -c forgets them.
    history(args, { write }) {
      if (args[0] === "-c") { history.length = 0; hpos = 0; return; }
      const n = Number(args[0]) || history.length;
      const from = Math.max(0, history.length - n);
      write(history.slice(from).map((l, i) => `${String(from + i + 1).padStart(5)}  ${l}`).join("\n"));
    },
    // forget deletes what the browser keeps for the next visit. The running
    // cluster goes on until the last tab of the page is closed.
    async forget(args, { write, ask }) {
      if (args[0] !== "-y") {
        let answer;
        try { answer = await ask("Delete the cluster, the files in ~ and the images this browser keeps? [y/N] "); } catch { return 1; }
        if (!/^y(es)?$/i.test(answer.trim())) return 1;
      }
      if (cluster) await cluster.rpc("forget").catch(() => {});
      const kept = await forget();
      write(`Deleted. The cluster runs on until ${cluster ? "every tab of this page is closed" : "you leave this page"}; the next visit starts a new one.\n`);
      // Their containers read the files from the layers (rootfs.js).
      if (kept) write("The images of the running pods stay until the pods are gone: the next visit deletes them.\n");
    },
    // poweroff, shutdown and reboot stop the control plane: for every tab
    // with a shared worker (cluster.ts), else the one of this tab. They
    // delete what forget deletes, so the next boot is a new cluster, like
    // on the first visit. reboot boots it in this tab; the other tabs stay
    // down until Enter.
    poweroff() { return power(false); },
    reboot() { return power(true); },
    shutdown(args, ctx) {
      let reboot = false, keep = false;
      for (const a of args) {
        if (a === "-r" || a === "--reboot") reboot = true;
        else if (a === "--keep") keep = true;
        else if (!["-h", "-P", "-H", "--poweroff", "--halt", "now", "+0"].includes(a)) {
          ctx.write("usage: shutdown [-r | -h | --keep] [now]\n");
          return 1;
        }
      }
      return keep ? shutdown() : power(reboot);
    },
    async logs(args, { write }) {
      write(await readLogs(Number(args[0]) || 40));
    },
    ...fileBuiltins(session),
    ...(opts.builtins || {}),
  };
  // shutdown stops the control plane like poweroff and keeps the cluster (cluster.ts).
  async function shutdown() {
    if (cluster) {
      await cluster.rpc("shutdown").catch(() => {});
      return 0;
    }
    broadcast(term, globalThis.tabernetesNode, false, host);
    await new Promise((r) => setTimeout(r, 2500)); // the next save of the cluster (state.go)
    stayOff("shutdown");
    location.reload();
    return 0;
  }
  async function power(reboot: boolean) {
    if (cluster) {
      // It answers once the cluster is deleted; the worker closes, and the
      // tabs say so (joinCluster).
      await cluster.rpc("poweroff", reboot).catch(() => {});
      if (reboot) restart();
      return 0;
    }
    if (reboot) return rebooting ??= rebootHere();
    // The control plane runs in this tab: a reload ends it.
    broadcast(term, globalThis.tabernetesNode, false, host);
    await sayAllGone();
    await forget().catch(() => {});
    stayOff("poweroff");
    location.reload();
    return 0;
  }
  // rebootHere is reboot for the control plane of this tab. No reload: the page may be more than this
  // terminal, and the reset of lib.ts resolves in it.
  let rebooting: Promise<number> | null = null;
  async function rebootHere() {
    broadcast(term, globalThis.tabernetesNode, true, host);
    await sayAllGone();
    joined!.end!();
    opts.closeNodes();
    // The workers of the pods give back their Web Locks a moment later, and with them the layers (cluster.ts).
    await layersFree("tabernetes", 500);
    await forget().catch(() => {});
    bootAgain();
    return 0;
  }
  // ask reads one line from the keyboard while a builtin runs (join waits for
  // the accept line). Ctrl-C rejects.
  let reader: { line: string; resolve(line: string): void; reject(e: Error): void } | null = null;
  const ask = (text: string) => new Promise<string>((resolve, reject) => {
    reader = { line: "", resolve, reject };
    term.write(text);
  });
  function readerFeed(data: string) {
    for (const c of data) {
      if (!reader) return;
      if (c === "\r" || c === "\n") {
        const r = reader;
        reader = null;
        term.write("\r\n");
        r.resolve(r.line);
      } else if (c === "\x03") {
        const r = reader;
        reader = null;
        term.write("^C\r\n");
        r.reject(new Error("cancelled"));
      } else if (c === "\x7f") {
        if (reader.line) { reader.line = reader.line.slice(0, -1); term.write("\b \b"); }
      } else if (c >= " ") {
        reader.line += c;
        term.write(c);
      }
    }
  }

  // Builtins get (args, {write, stdin, dir}) from the shell, plus the terminal.
  // Ctrl-C ends the command line, but a JS builtin runs on: active() tells it
  // whether it still belongs to the running command line, and ask() rejects
  // when it does not, so a canceled join cannot take the keys later.
  let run = 0;
  let interrupt = new AbortController(); // Ctrl-C, one for each command line
  const shellBuiltins = (): Record<string, ShellBuiltin> => {
    const id = run, { signal } = interrupt, active = () => busy && id === run;
    const askActive = (text: string) => (active() ? ask(text) : Promise.reject(new Error("cancelled")));
    return {
      ...Object.fromEntries(Object.entries(builtins).map(([name, fn]): [string, ShellBuiltin] => [name, (args, ctx) =>
        fn(args, { term, exec: (command) => ctx.exec(command).done, ask: askActive, active, signal, write: ctx.write, stdin: ctx.stdin, dir: ctx.dir })])),
      ...pageCommands(signal, { ask: askActive, active }),
    };
  };

  // exec runs a command line in the shell and resolves to its exit status.
  const exec = (src: string) => Promise.resolve(session.shell(src, output, shellBuiltins()))
    .finally(async () => { cwd = await session.cwd(); });

  const prompt = () => {
    if (search) return `(${search.failed ? "failed " : ""}reverse-i-search)\`${search.query}': `;
    if (pending) return "> ";
    const dir = cwd.replace(/^\/root(?=\/|$)/, "~");
    return `\x1b[1;34m${host}\x1b[0m:\x1b[1;32m${dir}\x1b[0m$ `;
  };
  // redraw renders prompt and line, also when the line wraps over several rows.
  let row = 0; // row of the cursor, relative to the prompt
  const redraw = () => {
    const p = prompt(), plen = p.replace(/\x1b\[[0-9;]*m/g, "").length, cols = term.cols;
    let out = (row > 0 ? `\x1b[${row}A` : "") + "\r\x1b[J" + p + line;
    const end = plen + line.length, at = plen + cursor;
    if (end > 0 && end % cols === 0) out += "\r\n"; // leave the pending wrap state
    const up = Math.floor(end / cols) - Math.floor(at / cols);
    out += (up > 0 ? `\x1b[${up}A` : "") + "\r" + (at % cols ? `\x1b[${at % cols}C` : "");
    row = Math.floor(at / cols);
    term.write(out);
  };
  const newline = (s = "") => { term.write(s + "\r\n"); row = 0; };

  let submitting = false; // from Enter to the next prompt
  // Keys typed after Enter. While the shell still looks at the line (a busy
  // cluster needs a moment for that) they wait for the command. The ones that it
  // does not take are for the next prompt.
  let early = "", asked = 0;
  async function submit() {
    submitting = true;
    opts.onBusy?.(true);
    try { await submitLine(); } finally { submitting = false; opts.onBusy?.(false); }
  }
  async function submitLine() {
    const input = line;
    cursor = line.length; redraw(); // the cursor goes behind the line first
    line = ""; cursor = 0;
    newline();
    if (!pending && input.trim()) history.push(input);
    hpos = history.length;
    const src = pending ? pending + "\n" + input : input;
    // Open quotes, here-documents, loops without "done": read more lines.
    if (await session.incomplete(src)) {
      pending = src;
      redraw();
      return;
    }
    pending = "";
    if (src.trim()) {
      await gate; // a command line of the API (capture)
      busy = true;
      run++;
      interrupt = new AbortController();
      try {
        const done = exec(src);
        if (early) keyOfCommand(takeEarly());
        await done;
      } catch (e) { term.writeln(`tabernetes: ${(e as Error).message}`); }
      busy = false;
      idle.splice(0).forEach((r) => r());
      dropped.splice(0).forEach((l) => term.writeln(l));
      // Output without a final newline: start the prompt on a new line.
      await new Promise<void>((r) => term.write("", r));
      if (term.buffer.active.cursorX > 0) term.write("\r\n");
    }
    dropped.splice(0).forEach((l) => term.writeln(l));
    row = 0;
    if (tour && (await tourNext())) return submit();
    redraw();
  }

  // tourNext shows the next step of the tour and puts its command on the
  // prompt. After the last one it offers join, and returns true when the
  // line (join) is to run at once.
  async function tourNext() {
    if (tour!.start) tour!.start = false;
    else tour!.step++;
    const i = tour!.step;
    const { commands } = tour!;
    if (i < (commands ?? tourSteps.steps).length) {
      for (const l of commands ? tourSteps.linkIntro(i, commands.length) : tourSteps.intro(i)) say(l);
      line = commands ? commands[i] : tourSteps.steps[i].cmd;
      cursor = line.length;
      return false;
    }
    tour = null;
    if (commands) return false;
    for (const l of tourSteps.outro(opts.extras)) say(l);
    let answer = "";
    try { answer = await ask(tourSteps.joinQuestion); } catch { /* Ctrl-C: no */ }
    if (/^y(es)?$/i.test(answer.trim())) {
      line = "join";
      cursor = line.length;
      return true;
    }
    term.writeln("\x1b[2mRun join any time later, or tour again.\x1b[0m");
    return false;
  }

  // Files dropped on the terminal go into the working directory. As in other
  // terminals, their names go into a command line that somebody has begun.
  const dropped: string[] = []; // what to say about them after the command line that runs
  if (el) dropFiles(el, { session, signal: ends.signal, dir: () => cwd }, (names, lines) => {
    if (submitting || completing || reader) { dropped.push(...lines); return; }
    const at = search ? line.length : cursor;
    search = null;
    cursor = line.length; redraw(); newline();
    for (const l of lines) term.writeln(l);
    cursor = at;
    if (line) {
      const text = `${/(^|\s)$/.test(line.slice(0, at)) ? "" : " "}${names.map(quote).join(" ")} `;
      line = line.slice(0, at) + text + line.slice(at);
      cursor += text.length;
    }
    redraw();
    term.focus();
  });

  // offer puts the command lines of a link on the prompt, now or after the
  // command line that runs.
  const offer = async (commands: string[]) => {
    tour = { step: 0, start: true, commands };
    if (submitting) return;
    search = null;
    cursor = line.length; redraw(); newline();
    await tourNext();
    redraw();
    term.focus();
  };
  if (opts.commands?.length) {
    tour = { step: 0, start: true, commands: opts.commands.splice(0) };
    await tourNext();
  }
  redraw();
  // Go warms up (warm.go) at the first sign of a command: the pointer or a key in the terminal, or its first text.
  let warm = false;
  const warmUp = () => {
    if (warm || cluster?.ended?.off) return;
    warm = true;
    session.typing();
  };
  for (const type of ["pointermove", "pointerdown", "keydown"]) el?.addEventListener(type, warmUp, { capture: true, passive: true, signal: ends.signal });
  term.onData((data) => {
    // poweroff or reboot: the control plane is gone, Enter boots a new one.
    if (cluster?.ended?.off) {
      if (/[\r\n]/.test(data)) restart();
      return;
    }
    warmUp();
    // A builtin that asks for a line (join) gets the keys first.
    if (reader) return readerFeed(data);
    // Keys typed while a completion is running wait for it.
    if (completing) { queued += data; return; }
    if (busy || asked) return keyOfCommand(data);
    if (submitting) { early += data; return; }
    feed(data);
  });
  const takeEarly = () => { const data = early; early = ""; return data; };
  // keyOfCommand handles a key while a command line runs: a full screen
  // program (vi, kubectl edit) gets every key. Else Ctrl-C cancels the
  // command line.
  function keyOfCommand(data: string) {
    const id = run;
    asked++; // later keys wait for the answer
    void Promise.resolve(session.key(data)).then((raw) => {
      asked--;
      if (raw) return;
      if (!data.includes("\x03")) {
        if (submitting) early += data; else feed(data);
        return;
      }
      early = "";
      if (!busy || id !== run) return;
      run++;
      interrupt.abort(new Error("cancelled"));
      session.cancel();
      term.write("^C\r\n");
    });
  }
  // edit applies a change to the line and redraws it.
  const edit = (newLine: string, newCursor: number) => { line = newLine; cursor = newCursor; redraw(); };
  const wordStart = () => { let i = cursor; while (i > 0 && line[i - 1] === " ") i--; while (i > 0 && line[i - 1] !== " ") i--; return i; };
  const wordEnd = () => { let i = cursor; while (i < line.length && line[i] === " ") i++; while (i < line.length && line[i] !== " ") i++; return i; };
  // Escape sequences of the keys, also the variants of other terminals and of
  // the application cursor mode (ESC O).
  const keys: Record<string, keyof typeof actions> = {
    "\x1b[A": "up", "\x1bOA": "up", "\x1b[B": "down", "\x1bOB": "down",
    "\x1b[C": "right", "\x1bOC": "right", "\x1b[D": "left", "\x1bOD": "left",
    "\x1b[H": "home", "\x1bOH": "home", "\x1b[1~": "home", "\x1b[7~": "home",
    "\x1b[F": "end", "\x1bOF": "end", "\x1b[4~": "end", "\x1b[8~": "end",
    "\x1b[3~": "delete",
    "\x1b[1;5D": "wordLeft", "\x1b[1;3D": "wordLeft", "\x1bb": "wordLeft",
    "\x1b[1;5C": "wordRight", "\x1b[1;3C": "wordRight", "\x1bf": "wordRight",
    "\x1b\x7f": "deleteWord", "\x1bd": "deleteWordRight",
  };
  const actions = {
    up() { if (hpos > 0) { const l = history[--hpos]; edit(l, l.length); } },
    down() { hpos = Math.min(history.length, hpos + 1); const l = history[hpos] || ""; edit(l, l.length); },
    left() { if (cursor > 0) edit(line, cursor - 1); },
    right() { if (cursor < line.length) edit(line, cursor + 1); },
    home() { edit(line, 0); },
    end() { edit(line, line.length); },
    delete() { if (cursor < line.length) edit(line.slice(0, cursor) + line.slice(cursor + 1), cursor); },
    wordLeft() { edit(line, wordStart()); },
    wordRight() { edit(line, wordEnd()); },
    deleteWord() { const i = wordStart(); edit(line.slice(0, i) + line.slice(cursor), i); },
    deleteWordRight() { edit(line.slice(0, cursor) + line.slice(wordEnd()), cursor); },
  };

  // Ctrl-R searches the history backwards like bash. Typing narrows the
  // search, Ctrl-R again finds an older match, Ctrl-G gives the line back.
  // Any other key takes the match and does its usual job: Enter runs it, the
  // arrows edit it.
  const searchFrom = (from: number) => {
    for (let i = from; i >= 0; i--) {
      const at = history[i].indexOf(search!.query);
      if (at >= 0) { Object.assign(search!, { at: i, failed: false }); line = history[i]; cursor = at; return; }
    }
    search!.failed = true;
  };
  // searchKey handles a key during the search and returns false when the key
  // ends the search and still needs its usual handling.
  function searchKey(key: string) {
    if (key === "\x12") { // Ctrl-R
      if (search!.query && !search!.failed) searchFrom(search!.at - 1);
    } else if (key === "\x7f" || key === "\b") {
      search!.query = search!.query.slice(0, -1);
      if (search!.query) searchFrom(history.length - 1);
      else { [line, cursor] = search!.saved; search!.failed = false; search!.at = history.length; }
    } else if (key === "\x07") { // Ctrl-G
      [line, cursor] = search!.saved;
      search = null;
    } else if (key.length === 1 && key >= " ") {
      search!.query += key;
      searchFrom(Math.min(search!.at, history.length - 1));
    } else {
      if (!search!.failed && search!.at < history.length) hpos = search!.at;
      search = null;
      redraw();
      return false;
    }
    redraw();
    return true;
  }

  // complete asks the shell for the candidates of the word before the cursor.
  // One candidate replaces the word, several extend it to their common
  // prefix, or are listed when there is nothing to extend.
  let completing = false, queued = "";
  async function complete() {
    completing = true;
    try {
      const { word, items, noSpace } = await session.complete(line.slice(0, cursor), [...Object.keys(builtins), ...opts.custom.keys()]);
      if (!items.length) return term.write("\x07");
      let insert = items[0];
      if (items.length === 1) insert += noSpace ? "" : " ";
      else for (const it of items) while (!it.startsWith(insert)) insert = insert.slice(0, -1);
      if (items.length === 1 || insert.length > word.length) {
        const start = cursor - word.length;
        return edit(line.slice(0, start) + insert + line.slice(cursor), start + insert.length);
      }
      // List the candidates in columns below the line, then the line again.
      const at = cursor;
      edit(line, line.length);
      const shown = items.slice(0, 200), width = Math.max(...shown.map((it) => it.length)) + 2;
      const perRow = Math.max(1, Math.floor(term.cols / width)), rows = [];
      for (let i = 0; i < shown.length; i += perRow) rows.push(shown.slice(i, i + perRow).map((it) => it.padEnd(width)).join("").trimEnd());
      if (items.length > shown.length) rows.push(DIM(`... ${items.length - shown.length} more`));
      newline();
      term.write(rows.join("\r\n") + "\r\n");
      cursor = at;
      redraw();
    } catch (e) {
      console.debug("completion failed", e);
    } finally {
      completing = false;
      const rest = queued;
      queued = "";
      if (rest) feed(rest);
    }
  }

  function feed(data: string) {
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      if (search) {
        const key = c === "\x1b" ? escape(data.slice(i)) : c;
        if (searchKey(key)) { i += key.length - 1; continue; }
      }
      if (c === "\r" || c === "\n") {
        // A paste with several lines (a here-document, a script) runs line by line.
        early = data.slice(i + 1).replace(/^\n/, "");
        void submit().then(() => { const more = takeEarly(); if (more) feed(more); });
        return;
      }
      if (c === "\t") {
        queued += data.slice(i + 1);
        void complete();
        return;
      }
      if (c === "\x1b") {
        // CSI (ESC [ params final), SS3 (ESC O x) or Alt+key (ESC x). Unknown
        // sequences are skipped whole, so their tail does not land in the line.
        const seq = escape(data.slice(i));
        i += seq.length - 1;
        actions[keys[seq]]?.();
        continue;
      }
      switch (c) {
        case "\x7f": case "\b": if (cursor > 0) edit(line.slice(0, cursor - 1) + line.slice(cursor), cursor - 1); break;
        case "\x03":
          cursor = line.length; redraw(); newline("^C"); line = ""; cursor = 0; pending = "";
          if (tour && !tour.commands) term.writeln("\x1b[2mThe tour ended. Type tour to start it again.\x1b[0m");
          tour = null;
          redraw();
          break;
        case "\x0c": term.clear(); row = 0; redraw(); break;
        case "\x15": edit(line.slice(cursor), 0); break; // Ctrl-U
        case "\x0b": edit(line.slice(0, cursor), cursor); break; // Ctrl-K
        case "\x17": actions.deleteWord(); break; // Ctrl-W
        case "\x04": actions.delete(); break; // Ctrl-D
        case "\x01": actions.home(); break; // Ctrl-A
        case "\x05": actions.end(); break; // Ctrl-E
        case "\x02": actions.left(); break; // Ctrl-B
        case "\x06": actions.right(); break; // Ctrl-F
        case "\x10": actions.up(); break; // Ctrl-P
        case "\x0e": actions.down(); break; // Ctrl-N
        case "\x12": search = { query: "", at: history.length, failed: false, saved: [line, cursor] }; redraw(); break; // Ctrl-R
        default:
          if (c >= " ") edit(line.slice(0, cursor) + c + line.slice(cursor), cursor + 1);
      }
    }
  }
  term.focus();
  // reboot wipes the cluster and boots a new one in this page, like the
  // command reboot (the API of lib.ts).
  return { term, exec, capture, session, offer, power, shutdown, restart, reboot: () => power(true) };
}

// joinCluster joins the control plane in the shared worker: the session of
// this tab runs there (bridge.ts). The first tab downloads the binary for
// the worker, which cannot start the workers that unpack it. It rejects
// with an error that is shown when the terminal says why already.
async function joinCluster(term: Terminal, cluster: Cluster, opts: TerminalOptions, crash: string[]): Promise<Joined> {
  let ended: string | null = null; // why
  // Another tab started the control plane: its boot steps are old news.
  if (cluster.state === "ready") globalThis.tabernetesStatus("the control plane runs in a shared worker that another tab started");
  else for (const s of cluster.status) globalThis.tabernetesStatus(s);
  cluster.on("status", ({ text }) => globalThis.tabernetesStatus(text));
  // The worker ends after both, so that a reload boots a new control plane
  // even while other tabs are still open.
  const again = (why: string) => { ended = why; term.writeln(DIM("Reload the page to start the control plane again.")); };
  cluster.on("failed", ({ error }) => {
    term.writeln(`\r\n\x1b[31mthe control plane did not start: ${error}\x1b[0m`);
    again(`the control plane did not start: ${error}`);
  });
  // poweroff, shutdown or reboot in a tab (cluster.ts): every tab gets the
  // broadcast, then the end of the control plane.
  cluster.on("shutdown", ({ by, reboot }) => broadcast(term, by, reboot, opts.host || "tabernetes"));
  cluster.on("exited", ({ why, crash: trace, off, by }) => {
    if (off) {
      ended = "it was stopped";
      if (off === "reboot" && by === globalThis.tabernetesNode) return; // it reloads
      opts.onStop?.(off);
      term.writeln(DIM(off === "reboot"
        ? `${by || "Another tab"} boots a new cluster. Press Enter to join it.`
        : off === "shutdown" ? "The control plane is shut down and the cluster is saved. Press Enter to start it again."
        : "The control plane is powered off and the cluster is gone. Press Enter to boot a new one."));
      return;
    }
    term.writeln(`\r\n\x1b[31mthe control plane exited${why ? `: ${why}` : ""}\x1b[0m`);
    if (trace) {
      crash.push(trace);
      // The first lines name the cause and the crashing goroutine.
      term.writeln(trace.split("\n").slice(0, 30).join("\n"));
      term.writeln(DIM("The full trace is in tabernetesCrash in the DevTools console."));
    }
    again(`the control plane exited${why ? `: ${why}` : ""}`);
  });
  if (cluster.needBinary) {
    // The worker compiles it while it arrives.
    const parts = cluster.sendParts(new URL(opts.wasmURL, location.href).href);
    const { stream, cached } = await fetchBinary(term, opts, parts);
    opts.signal.throwIfAborted();
    void cluster.sendBinary(stream).then(() => {
      term.writeln("");
      globalThis.tabernetesStatus(cached ? "read WebAssembly from the browser cache" : "downloaded WebAssembly");
    });
  }
  let joined;
  try {
    joined = await cluster.openSession({ ...opts.pods, extras: opts.extras, git: opts.git }, { status: (s) => globalThis.tabernetesStatus(s), isolated: opts.isolated });
  } catch (e) {
    throw ended ? Object.assign(new Error(ended), { shown: true }) : e;
  }
  // proxy.ts and vnc.ts reach localhost of the Go through the session, api.ts kube-apiserver.
  globalThis.tabernetes = { proxy: joined.session.proxy, serve: joined.session.serve, api: joined.session.api, dial: joined.session.dial } as ControlPlane;
  if (joined.forwards?.length) globalThis.tabernetesForwards?.(joined.forwards);
  return joined;
}

// bootHere runs the control plane in this tab, where the browser has no
// shared worker, and opens the session of the tab on it.
async function bootHere(term: Terminal, opts: TerminalOptions, logs: string[], crash: string[]): Promise<Joined> {
  // The control plane of this tab keeps the cluster.
  const saved = clusterState();
  globalThis.tabernetesState = saved;
  globalThis.tabernetesLogs = logs;
  // A crash trace is kept apart from the rotating log buffer, which would drop
  // its beginning while the runtime prints thousands of goroutines.
  let crashing = false;
  // The files of /root from the last visit (state.ts). After the end, a late save would bring old files into the new cluster.
  let ended = false;
  const home = { records: await loadHome(), save: async (...a: Parameters<typeof saveHome>) => { if (!ended) await saveHome(...a); } };
  installFS((fd, s) => {
    if (crashing || /^(panic:|fatal error:)/m.test(s)) {
      crashing = true;
      console.error(s);
      if (crash.length < 2000) crash.push(s);
    }
    // Control plane logs: visible with the "Verbose" level in the DevTools console.
    else console.debug(s.replace(/\n$/, ""));
    // Expected in a single-threaded control plane: a controller found its
    // informer a few versions behind its own write and retries. Kept in the
    // console, left out of "logs".
    if (s.includes("is not as new as written version")) return;
    logs.push(s);
    if (logs.length > 5000) logs.splice(0, logs.length - 5000);
  }, home);

  const parts = coldParts(opts.wasmURL, (frame) => new Response(unzstd([frame], opts.workerURL)).arrayBuffer());
  const { stream, cached } = await fetchBinary(term, opts, parts);
  const go = new globalThis.Go();
  go.env = { HOME: "/root", USER: "root", PATH: "/usr/bin" };
  const instance = await instantiate(stream, go, parts);
  opts.signal.throwIfAborted(); // nothing to end yet
  term.writeln("");
  globalThis.tabernetesStatus(cached ? "compiled WebAssembly from the browser cache" : "downloaded and compiled WebAssembly");
  // The "free" command reads the size of the linear memory from here.
  globalThis.tabernetesMemory = (instance.exports as GoExports).mem;
  const models = new Set<Worker>(); // of the llm pods
  const requests = openRequests();
  const open: { vm?: SessionHost["vm"]; session?: GoSession & TabSession } = {}; // what end closes
  // end is what the end of the shared worker is elsewhere: the calls of Go do nothing from here.
  const end = () => {
    if (ended) return;
    ended = true;
    stopGo(go);
    open.vm?.close();
    for (const w of models) w.terminate();
    requests.end();
    if (globalThis.tabernetes) (globalThis.tabernetes as Partial<ControlPlane>).ready = undefined; // joinNodes waits for the one of the next control plane
    if (!open.session) return;
    open.session.shell = () => Promise.reject(new Error("the control plane is gone"));
    open.session.cwd = () => "/root";
  };
  // "uname -r" reads the release (TABERNETES_VERSION of the build).
  globalThis.tabernetesVersion = typeof TABERNETES_VERSION === "string" ? TABERNETES_VERSION : "dev";
  let booted = false;
  opts.onHere(async () => {
    if (booted && !ended) await new Promise((r) => { setTimeout(r, 2500); }); // the next save of the cluster (state.go)
    end();
    opts.closeNodes();
  });
  runGo(go, instance).then(() => exited(), (e: any) => exited(e?.message ?? String(e)));
  function exited(why?: string) {
    // A saved cluster that crashes the control plane while it boots would
    // do so after every reload: the next one starts a new cluster.
    if (!booted) void saved.drop();
    term.writeln(`\r\n\x1b[31mthe control plane exited${why ? `: ${why}` : ""}\x1b[0m`);
    if (crash.length) {
      // The first lines name the cause and the crashing goroutine.
      term.writeln(crash.join("").split("\n").slice(0, 30).join("\n"));
      term.writeln(DIM("The full trace is in tabernetesCrash in the DevTools console."));
    }
  }
  try {
    await globalThis.tabernetes.ready;
    booted = true;
  } catch (e) {
    // A saved cluster that does not boot would not boot after a reload either.
    await saved.drop();
    term.writeln(`\r\n\x1b[31mthe cluster did not start: ${(e as Error).message}\x1b[0m`);
    term.writeln(DIM("The control plane logs are in tabernetesLogs in the DevTools console. Reload to try again."));
    throw Object.assign(e as Error, { shown: true });
  }
  // The node of this tab runs its pods in workers of this tab.
  const p = opts.pods || {};
  const host: SessionHost = {
    status: (s) => globalThis.tabernetesStatus(s),
    vm: p.vm ? vmAPI({ ...p.vm, isolated: opts.isolated }) : undefined,
    gpu: p.gpu ? gpuAPI(p.gpu, { spawn: (url) => { const w = new Worker(url); models.add(w); return w as PodWorker; } }) : undefined,
    extras: opts.extras,
    git: opts.git,
  };
  const { tabernetes } = globalThis;
  tabernetes.serve = requests.track(tabernetes.serve);
  tabernetes.api = requests.track(tabernetes.api);
  open.vm = host.vm;
  const session = open.session = await globalThis.tabernetes.openTab(host) as GoSession & TabSession;
  Object.assign(session, { readFile: async (...a: Parameters<typeof readFile>) => readFile(...a), writeFile: async (...a: Parameters<typeof writeFile>) => writeFile(...a),
    usage: async () => ({ controlPlane: controlPlane(), machines: await host.vm?.usage() ?? [] }) });
  return { session, name: session.name, ip: session.ip, end };
}

// broadcast prints what systemd sends to every terminal with wall(1) on
// poweroff and reboot.
function broadcast(term: Terminal, by: string, reboot: boolean | undefined, host: string) {
  term.write(`\r\n\r\nBroadcast message from root@${host}${by ? ` on ${by}` : ""}:\r\n\r\n`);
  term.writeln(`The system will ${reboot ? "reboot" : "power off"} now!`);
  term.writeln("");
}

// POWEROFF marks a tab without a shared worker that ran poweroff: the
// reload after it does not boot until a key is pressed.
const POWEROFF = "tabernetes-poweroff";
function stayOff(how: Stopped) {
  try { sessionStorage.setItem(POWEROFF, how); } catch { /* no storage: it boots again */ }
}
function takePoweroff(): Stopped | null {
  try {
    const off = sessionStorage.getItem(POWEROFF) as Stopped | null;
    sessionStorage.removeItem(POWEROFF);
    return off;
  } catch {
    return null;
  }
}

// fetchBinary downloads the binary, or reads it from the Cache Storage, and
// unpacks it. The progress goes to the terminal. stream is the binary that the
// control plane starts with. The rest of its code goes to parts, still packed,
// while the control plane starts (coldparts.ts).
async function fetchBinary(term: Terminal, opts: TerminalOptions, parts: PartSink) {
  // Download, decompression (in a worker) and compilation run at the same time.
  const dl = await download(opts.wasmURL, opts.signal);
  const { body, cached } = dl;
  // The page knows the exact size of the file (the option size), the header only maybe.
  const size = opts.wasmSize || dl.total;
  const path = new URL(opts.wasmURL, location.href).pathname, zst = path.endsWith(".zst");
  // The start of a .zst file says how much of it is the first binary.
  let total = size, loaded = 0, known = !zst;
  const what = cached ? ["compiling from the browser cache", "compiling"] : ["downloading and compiling", "downloading"];
  const counted = body.pipeThrough(new TransformStream<Bytes, Bytes>({
    transform(chunk, ctl) {
      if (!total || loaded < total) {
        loaded = Math.min(loaded + chunk.length, total || Infinity);
        term.write(progressLine(term.cols, what, loaded, total));
        if (known) opts.onProgress?.({ loaded, total, cached });
      }
      ctl.enqueue(chunk);
    },
  }));
  if (!zst) {
    parts.end(); // only the .zst file has them
    return { stream: path.endsWith(".gz") ? counted.pipeThrough(new DecompressionStream("gzip")) : counted, cached };
  }
  const frames = zstdFrames(counted, size, (n, build) => { total = n; known = true; parts.build?.(build, opts.workerURL); });
  async function* first() {
    for (;;) {
      const { value, done } = await frames.next();
      if (done) return;
      yield value.frame;
      if (value.last) break;
    }
    void rest();
  }
  async function rest() {
    try {
      let n = 0;
      for await (const { frame } of frames) parts.add(n++, frame);
    } catch (e) {
      if (!opts.signal.aborted) console.warn("tabernetes: the download of the binary:", e);
    } finally {
      parts.end();
    }
  }
  return { stream: unzstd(first(), opts.workerURL), cached };
}

// escape returns the escape sequence at the start of s: CSI (ESC [ params
// final), SS3 (ESC O x) or Alt+key (ESC x).
const escape = (s: string) => /^\x1b(?:\[[0-9;?]*[@-~]|O.|[^]?)/.exec(s)![0];

// download fetches the binary, from the Cache Storage when it is there. The
// file name has a hash of the content (Hugo fingerprint), so a cached copy is
// always current. GitHub Pages sends max-age=600 and nothing longer.
async function download(url: string, signal: AbortSignal) {
  let cache: Cache | null = null;
  try {
    cache = await caches.open("tabernetes");
    // The project was called kwasm before. Free the binary it cached.
    caches.delete("kwasm").catch(() => {});
  } catch { /* no Cache Storage (http, private mode) */ }
  const hit = await cache?.match(url).catch(() => null);
  if (hit) return { body: hit.body!, total: plainLength(hit), cached: true };
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(`download failed: ${resp.status}`);
  if (cache) {
    const href = new URL(url, location.href).href;
    cache.put(url, resp.clone())
      .then(() => cache!.keys())
      .then((keys) => Promise.all(keys.filter((k) => k.url !== href).map((k) => cache!.delete(k))))
      .catch((e) => { if (!signal.aborted) console.warn("tabernetes: caching the binary failed:", e); });
  }
  return { body: resp.body!, total: plainLength(resp), cached: false };
}

// plainLength is the Content-Length when it counts the bytes the body stream
// yields. With a Content-Encoding (a CDN may gzip the file on the way), it
// counts the encoded bytes and the progress would end above 100 %.
function plainLength(resp: Response) {
  const enc = resp.headers.get("content-encoding");
  return enc && enc !== "identity" ? 0 : Number(resp.headers.get("content-length")) || 0;
}

// GitHub Pages sends no Content-Encoding for the binary, so the page unpacks
// it. DecompressionStream has no zstd (Chromium 153), so zstddec does it. The
// binary is a row of independent zstd frames of 32 MiB each (k8s/pack.mjs).
// Workers unpack each frame as soon as it is downloaded, several at once, and the
// unpacked bytes go on to the compiler in order.
function unzstd(frames: Iterable<Bytes> | AsyncIterable<Bytes>, workerURL: string) {
  const { unpack, end } = unpacker(workerURL, Math.min(4, navigator.hardwareConcurrency || 2));
  return new ReadableStream<Bytes>({
    async start(ctl) {
      try {
        let last: Promise<void> = Promise.resolve();
        for await (const frame of frames) {
          const out = unpack(frame);
          last = last.then(() => out).then((b) => ctl.enqueue(b));
        }
        await last;
        ctl.close();
      } catch (e) {
        ctl.error(e);
      } finally {
        end();
      }
    },
  });
}
