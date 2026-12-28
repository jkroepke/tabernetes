// The option backend of createCluster: one server (backend/) for what a browser cannot do itself. This turns it
// into the options registry, gateway and relay, which a page can also have without it.

/** The registries of a backend without a list: the default of its REGISTRY_MIRROR. */
export const REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "registry.k8s.io"];

/**
 * The options with what the backend brings. What the page sets itself wins.
 * @template {{backend?: string | URL | {url: string | URL, token?: string, registries?: string[]}, registry?: object | string, gateway?: any, relay?: string}} T
 * @param {T} options
 * @returns {T}
 */
export function withBackend(options) {
  const { backend, registry, gateway, relay } = options;
  if (!backend) return options;
  const { url: href, token, registries = REGISTRIES } = typeof backend === "string" || backend instanceof URL ? { url: backend } : backend;
  if (!href) throw new TypeError("backend: url is required");
  const url = new URL(href, globalThis.location?.href);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`backend: ${url.protocol} is no protocol of a backend, use https:`);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  // Another computer cannot reach a backend on this one, and the nodes of join --keep and --remote are there.
  const local = /^(localhost|.+\.localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname);
  return {
    ...options,
    registry: {
      ...Object.fromEntries(registries.map((name) => [name, { url: `${base}/mirror/${name}`, parts: `${base}/index/${name}` }])),
      ...(typeof registry === "string" ? { "docker.io": registry } : registry),
    },
    // without a token, the server has no gateway
    gateway: gateway ?? (token ? { url: `${base}/gateway`, token } : undefined),
    relay: relay ?? (local ? undefined : `${base}/relay`),
  };
}
