// The browser extension (contrib/extension/, docs/Browser Extension.md) as a mirror of the registries. The browser lets its
// frame in this page read the answers of the registries, which send no CORS headers. A port to that frame carries the
// requests: each one brings a port of its own, which goes to the worker that wants the answer (vm/api/fromextension.ts).
import type { Extension, ExtensionMirror } from "./types.ts";

const NAME = "tabernetes-sidecar", VERSION = 1;
// ms until findExtension knows that there is none: the frame has to load
const LATEST = 1000;

let there: { extension: Extension; port: MessagePort } | null = null;
let connecting: Promise<void> | undefined; // resolves once there is one

function connect() {
  return (connecting ??= new Promise((resolve) => {
    const ask = () => postMessage({ type: `${NAME}:connect`, version: VERSION }, location.origin);
    addEventListener("message", ({ source, origin, data, ports }) => {
      // the user allowed this page just now
      if (source === window && data?.type === `${NAME}:available`) ask();
      // Only a frame of an extension has such an origin: no other frame of the page can give us its images.
      if (data?.type !== `${NAME}:connected` || data.version !== VERSION || !ports[0] || !/^(chrome|moz)-extension:/.test(origin)) return;
      const [port] = ports, { name, version, registries } = data.extension ?? {};
      if (!Array.isArray(registries)) return;
      there?.port.close();
      there = { extension: { name: String(name), version: String(version), registries: registries.map(String) }, port };
      // its frame is gone: the user removed or updated the extension
      port.addEventListener("close", () => { if (there?.port === port) there = null; });
      resolve();
    });
    ask();
  }));
}

/** Looks for the extension from now on. */
export function useExtension(option: ExtensionMirror | undefined) {
  if (option !== false) void connect();
}

// findExtension is the one of the npm package (lib.ts).
export async function findExtension({ wait = false }: { wait?: boolean } = {}): Promise<Extension | null> {
  await (wait ? connect() : Promise.race([connect(), new Promise((resolve) => { setTimeout(resolve, LATEST); })]));
  return there && there.extension;
}

/** The option extension of createCluster. */
export function extensionOption(option: ExtensionMirror = "fallback"): ExtensionMirror {
  if (option !== false && option !== "fallback" && option !== "first") throw new TypeError(`extension: ${JSON.stringify(option)} is not "fallback", "first" or false`);
  return option;
}

/** Gives the port of a request for this registry to the extension. null on it: there is none for it. */
export function toExtension(registry: string, port: MessagePort) {
  if (there?.extension.registries.includes(registry)) there.port.postMessage(null, [port]);
  else port.postMessage(null);
}
