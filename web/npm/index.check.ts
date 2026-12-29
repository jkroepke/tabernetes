// Uses the API like a page does: tsc checks index.d.ts with it (mise run lint).
import { assetFiles, createCluster, createNode, findExtension, invited, runningCluster, Outgoing, type Cluster, type ClusterOptions, type CommandError, type ExecResult, type Extension, type JoiningNode, type RemoteInvitation } from "./index.js";

const options: ClusterOptions = {
  terminal: document.body,
  assets: new URL("/tabernetes/", location.href),
  outgoing: { images: [new URL("https://mirror.example.com"), "backend", "node"], pods: ["node", { url: "wss://gateway.example.com", token: "a token of the page" }] },
  files: { css: false },
  backend: { url: "https://backend.example.com", token: "a token of the page", registries: ["docker.io"], features: ["mirror", "turn"] },
  stun: "stun:stun.example.com:3478",
  turn: { urls: "turn:turn.example.com:3478", username: "a user", credential: "a password" },
  builtins: { hi: (args, { write }) => { write(args.join(" ")); return 0; } },
  doom: true,
  llm: false,
};
const cluster = createCluster(options);

export async function lab(): Promise<string> {
  await cluster.ready;
  cluster.terminal?.focus();
  const applied: ExecResult = await cluster.apply({ kind: "ConfigMap" });
  console.log(applied.stdout);
  const svc = await cluster.get<{ spec: { selector: Record<string, string> } }>("service", "web");
  await cluster.reset();
  return svc.spec.selector.app + assetFiles.wasm;
}

export async function solve(show: (text: string) => void): Promise<number> {
  await cluster.apply("kind: Nonsense").catch((e: CommandError) => show(e.stderr));
  const web = await cluster.wait<{ status: { replicas: number } }>("deployment/web", "Available", { namespace: "lab", signal: AbortSignal.timeout(60_000) });
  await cluster.wait("service/web", (svc) => svc.spec.selector.app === "web");
  const gone: void = await cluster.wait("pod/old", "delete");
  await cluster.exec("sleep 100", { signal: AbortSignal.timeout(1000) }).catch(() => {});
  return web.status.replicas + Number(gone ?? 0);
}

// a component that comes and goes
export function mount(terminal: HTMLElement, show: (names: string[]) => void): () => Promise<void> {
  const own: Cluster = createCluster({ terminal, assets: "/tabernetes/" });
  const off = own.on("nodes", (nodes) => show(nodes.map((n) => n.name)));
  own.on("stop", (how) => { if (how === "poweroff") off(); });
  const remove = own.addCommand("check", async (args, { write, exec, stdin, signal }) => {
    const svc = await own.get("service", args[0] ?? "web");
    await own.wait("pod/web", "Ready", { signal });
    write(`${svc.spec.clusterIP} ${stdin}\n`);
    return exec("kubectl get pods");
  });
  own.on("busy", (busy) => { if (busy) remove(); });
  // @ts-expect-error: nodes, not node
  own.on("node", () => {});
  return () => own.destroy();
}

export async function join(line: string): Promise<void> {
  const node: JoiningNode = await cluster.join();
  await node.accept(line);
  await (await cluster.join({ keep: true, relay: "https://ntfy.sh", advertise: "192.0.2.1" })).ready;
  await cluster.unjoin(node.name);
}

export async function local(): Promise<string> {
  const node = await cluster.join({ here: true, log: (text) => console.log(text) });
  await node.ready;
  await (await cluster.node)?.ready;
  return node.name;
}

export async function browse(iframe: HTMLIFrameElement, bar: HTMLInputElement): Promise<number> {
  const res: Response = await cluster.fetch("http://web.example.com/api", { method: "POST", body: "{}" });
  await cluster.open(iframe, new URL("http://web.example.com"), { onNavigate: (address) => { bar.value = address; } });
  await cluster.open(iframe, "10.0.2.1:8080");
  return res.status;
}

// a client that takes its own fetch
declare function client(options: { baseUrl: string; fetch: typeof fetch }): void;

export async function watch(signal: AbortSignal): Promise<ReadableStream<Uint8Array> | null> {
  const { server, fetch } = cluster.api;
  client({ baseUrl: server, fetch });
  return (await fetch(`${server}/api/v1/pods?watch=1`, { signal })).body;
}

export async function streams(script: string): Promise<string> {
  const { stdout, stderr, exitCode } = await cluster.exec("kubectl exec -i web -- sh", { stdin: script });
  const chat = new cluster.WebSocket("ws://web.example.com/chat", ["chat"]);
  chat.onmessage = ({ data }) => console.log(data);
  const exec: WebSocket = new cluster.api.WebSocket("wss://kubernetes.default.svc/api/v1/namespaces/default/pods/web/exec?command=ls&stdout=1", "v5.channel.k8s.io");
  exec.close();
  return exitCode ? stderr : stdout;
}

createCluster({ terminal: document.body, assets: "/tabernetes/", frames: "https://apps.example.net/tabernetes/" });
export async function load(ms: number): Promise<number> {
  const before = await cluster.usage();
  await new Promise((r) => setTimeout(r, ms));
  return ((await cluster.usage()).controlPlane.cpu - before.controlPlane.cpu) / (ms / 1000);
}

const other: { readonly tabs: number } | null = await runningCluster({ assets: "/tabernetes/" });
console.log(other?.tabs);
createCluster({ links: true, onNodes: (nodes) => { for (const n of nodes) if (n.state === "connected" && !n.here) console.log(n.name); } });
createCluster({ outgoing: { pods: [new URL("ws://localhost:8090")] } });
createCluster({ outgoing: { images: [], pods: [] } });
createCluster({ outgoing: { images: [new URL("https://mirror.example.com"), Outgoing.Backend, Outgoing.Extension, Outgoing.Node], pods: [Outgoing.Node] } });
createCluster({ outgoing: { images: [{ url: "https://mirror.example.com", registries: ["gcr.io"] }] } });
// @ts-expect-error
createCluster({ outgoing: { images: ["https://mirror.example.com"] } });
// @ts-expect-error: url is required
createCluster({ outgoing: { pods: [{ token: "a token" }] } });
createCluster({ node: true, outgoing: { images: [{ "docker.io": "https://hub.example.com", "ghcr.io": { url: "https://ghcr.example.com", headers: { A: "b" } } }] } });

if (invited()) createNode({ terminal: document.body, assets: "/tabernetes/" });
// @ts-expect-error: a node needs an element, to ask before it joins
if (invited()) createNode({ assets: "/tabernetes/" });
const guest: RemoteInvitation = await cluster.join({ remote: true, onChange: ({ state, error }) => console.log(state, error) });
const guestName: string = await guest.ready;
console.log(guest.svg, guest.url, guestName);

// @ts-expect-error: the element is the option terminal
createCluster(document.body, { assets: "/tabernetes/" });
// @ts-expect-error: assets, not asset
createCluster({ asset: "/tabernetes/" });
// @ts-expect-error: a node in the tab is not paired
cluster.join({ here: true, keep: true });
// @ts-expect-error: keep, not kept
cluster.join({ kept: true });
cluster.join({ docker: true, keep: true, publish: false });
// @ts-expect-error: a browser runs no Docker
cluster.join({ remote: true, keep: true });

export async function hint(): Promise<string> {
  const found: Extension | null = await findExtension() ?? await findExtension({ wait: true });
  return found ? `${found.name} ${found.version}: ${found.registries.join()}` : "";
}
