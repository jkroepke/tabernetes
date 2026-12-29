// The option backend of createCluster: one server (backend/) for what a browser cannot do itself. This turns it
// into the options registry, gateway, relay and turn, which a page can also have without it.
import type { MirrorEndpoint } from "../../vm/api/images.ts";
import type { BackendOptions, ClusterOptions } from "./public.ts";

/** The registries of a backend without a list: the default of its REGISTRY_MIRROR. */
export const REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "registry.k8s.io"];

/** What a backend can bring: the names of its FEATURES. */
export const FEATURES: NonNullable<BackendOptions["features"]> = ["mirror", "index", "relay", "gateway", "turn"];

/** The options with what the backend brings. What the page sets itself wins. */
export function withBackend<T extends Pick<ClusterOptions, "backend" | "registry" | "gateway" | "relay" | "turn">>(options: T): T {
  const { backend, registry, gateway, relay, turn } = options;
  if (!backend) return options;
  const { url: href, mirror, index, token, registries = REGISTRIES, features = FEATURES }: BackendOptions = typeof backend === "string" || backend instanceof URL ? { url: backend } : backend;
  if (!href && !mirror) throw new TypeError("backend: url is required, or mirror");
  const unknown = features.filter((f) => !FEATURES.includes(f));
  if (unknown.length) throw new TypeError(`backend: there is no feature ${unknown.join(", ")}, only ${FEATURES.join(", ")}`);
  const main = href ? address(href) : undefined, has = (f: (typeof FEATURES)[number]) => main && features.includes(f) ? main : undefined;
  const images = mirror ? address(mirror) : has("mirror"), parts = index ? address(index) : has("index"), relays = has("relay"), gateways = has("gateway"), turns = has("turn");
  // Another computer cannot reach a backend on this one, and the nodes of join --keep and --remote are there.
  const local = main && /^(localhost|.+\.localhost|127\.[\d.]+|\[::1\])$/.test(new URL(main.base).hostname);
  const mirrorOf = (name: string): MirrorEndpoint => ({
    url: `${images!.withLogin}/mirror/${name}`,
    // the index has a login of its own on another server, or none: it must not get the one of the mirror
    ...(parts && (parts.withLogin === images!.withLogin ? { parts: `${parts.base}/index/${name}` } : { parts: `${parts.withLogin}/index/${name}`, partsHeaders: {} })),
  });
  return {
    ...options,
    registry: {
      ...Object.fromEntries((images ? registries : []).map((name) => [name, mirrorOf(name)])),
      ...(typeof registry === "string" ? { "docker.io": registry } : registry),
    },
    // without a token, the server has no gateway
    gateway: gateway ?? (token && gateways ? { url: `${gateways.base}/gateway`, token } : undefined),
    relay: relay ?? (local || !relays ? undefined : `${relays.base}/relay`),
    // a backend without a TURN server answers that it has none
    turn: turn ?? (turns ? `${turns.withLogin}/turn` : undefined),
  };
}

// The address of a server, without a slash at its end. The login is the one of a reverse proxy in front of it: an
// EventSource (relay) and a WebSocket (gateway) cannot send one.
function address(href: string | URL) {
  const url = new URL(href, globalThis.location?.href);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`backend: ${url.protocol} is no protocol of a backend, use https:`);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return { base, withLogin: url.username || url.password ? base.replace("//", `//${url.username}:${url.password}@`) : base };
}
