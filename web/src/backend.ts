// The option backend of createCluster: one server (backend/) for what a browser cannot do itself. This turns it
// into the options registry, gateway, relay and turn, which a page can also have without it.
import type { BackendOptions, ClusterOptions } from "./public.ts";

/** The registries of a backend without a list: the default of its REGISTRY_MIRROR. */
export const REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "registry.k8s.io"];

/** What a backend can bring: the names of its FEATURES. */
export const FEATURES: NonNullable<BackendOptions["features"]> = ["mirror", "index", "github", "relay", "gateway", "turn"];

/** The options with what the backend brings. What the page sets itself wins. */
export function withBackend<T extends Pick<ClusterOptions, "backend" | "registry" | "gateway" | "relay" | "turn">>(options: T): T & { /** where the terminal gets the files of GitHub releases */ github?: string } {
  const { backend, registry, gateway, relay, turn } = options;
  if (!backend) return options;
  const { url: href, token, registries = REGISTRIES, features = FEATURES }: BackendOptions = typeof backend === "string" || backend instanceof URL ? { url: backend } : backend;
  if (!href) throw new TypeError("backend: url is required");
  const unknown = features.filter((f) => !FEATURES.includes(f));
  if (unknown.length) throw new TypeError(`backend: there is no feature ${unknown.join(", ")}, only ${FEATURES.join(", ")}`);
  const has = (f: (typeof FEATURES)[number]) => features.includes(f);
  const url = new URL(href, globalThis.location?.href);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`backend: ${url.protocol} is no protocol of a backend, use https:`);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  // The login of a reverse proxy in front of it. An EventSource (relay) and a WebSocket (gateway) cannot send
  // one, and the index gets the one of its mirror (mirrorEndpoint in vm/api/images.ts).
  const withLogin = url.username || url.password ? base.replace("//", `//${url.username}:${url.password}@`) : base;
  // Another computer cannot reach a backend on this one, and the nodes of join --keep and --remote are there.
  const local = /^(localhost|.+\.localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname);
  return {
    ...options,
    registry: {
      ...Object.fromEntries((has("mirror") ? registries : []).map((name) => [name, { url: `${withLogin}/mirror/${name}`, ...(has("index") && { parts: `${base}/index/${name}` }) }])),
      ...(typeof registry === "string" ? { "docker.io": registry } : registry),
    },
    // without a token, the server has no gateway
    gateway: gateway ?? (token && has("gateway") ? { url: `${base}/gateway`, token } : undefined),
    relay: relay ?? (local || !has("relay") ? undefined : `${base}/relay`),
    github: has("github") ? `${withLogin}/github` : undefined,
    // a backend without a TURN server answers that it has none
    turn: turn ?? (has("turn") ? `${withLogin}/turn` : undefined),
  };
}
