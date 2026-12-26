// Uses the API like a page does: tsc checks index.d.ts with it (mise run lint).
import { assetFiles, createCluster, type ClusterOptions, type ExecResult, type JoiningNode } from "./index.js";

const options: ClusterOptions = {
  assets: new URL("/tabernetes/", location.href),
  registry: "https://registry.example.com",
  files: { css: false },
  builtins: { hi: (args, { write }) => { write(args.join(" ")); return 0; } },
};
const cluster = createCluster(document.body, options);

export async function lab(): Promise<string> {
  await cluster.ready;
  cluster.terminal?.focus();
  const applied: ExecResult = await cluster.apply({ kind: "ConfigMap" });
  if (applied.exitCode) throw new Error(applied.output);
  const svc = await cluster.get<{ spec: { selector: Record<string, string> } }>("service", "web");
  await cluster.reset();
  return svc.spec.selector.app + assetFiles.wasm;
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

createCluster(document.body, { assets: "/tabernetes/", frames: "https://apps.example.net/tabernetes/" });
createCluster(document.body, { node: true, registry: { "docker.io": "https://hub.example.com", "ghcr.io": "https://ghcr.example.com" } });

// @ts-expect-error: assets, not asset
createCluster(document.body, { asset: "/tabernetes/" });
// @ts-expect-error: a node in the tab is not paired
cluster.join({ here: true, keep: true });
// @ts-expect-error: keep, not kept
cluster.join({ kept: true });
