// The connections out of the page: the options backend and outgoing of createCluster, and what of them the images, the
// pods and join use.
import { gatewayOption } from "../../ctab/gateway.ts";
import type { GatewayAddress, ImageConnections, Internet, Registry } from "../../ctab/types.ts";
import type { MirrorEndpoint } from "../../vm/api/images.ts";
import type { BackendOptions, ClusterOptions, GitConnection, ImageConnection, PodConnection, RegistryMirror } from "./public.ts";

/** The registries of a server without a list: the default of the REGISTRY_MIRROR of a backend. */
export const REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "registry.k8s.io"];

/** What a backend can bring: the names of its FEATURES. */
export const FEATURES: NonNullable<BackendOptions["features"]> = ["mirror", "index", "relay", "gateway", "turn", "git"];

const IMAGES: ImageConnection[] = ["backend", "extension", "node"], PODS: PodConnection[] = ["backend", "node"], GIT: GitConnection[] = ["backend"];

export interface Connections {
  /** to the images of the pods */
  images: ImageConnections;
  /** of the pods to the internet */
  internet: Internet;
  /** servers with archives of repositories, for git clone when the API of GitHub has its limit reached */
  git: string[];
  relay?: string;
  turn?: ClusterOptions["turn"];
}

/** Resolves the options. Throws when one is wrong. */
export function connections(options: Pick<ClusterOptions, "backend" | "outgoing" | "relay" | "turn">): Connections {
  // until v2
  for (const [old, now] of [["registry", "outgoing: { images: [...] }"], ["gateway", "outgoing: { pods: [...] }"]]) {
    if ((options as Record<string, unknown>)[old] !== undefined) throw new TypeError(`${old} is not an option anymore: use ${now}`);
  }
  const { outgoing = {}, relay, turn } = options, backend = options.backend ? backendOf(options.backend) : undefined;
  const { images = IMAGES, pods = PODS, git = GIT } = outgoing;
  return {
    images: imageConnections(images, backend),
    internet: podConnections(pods, backend),
    git: gitConnections(git, backend),
    relay: relay ?? backend?.relay,
    turn: turn ?? backend?.turn,
  };
}

interface Backend { images?: Registry; index?: string; registries: string[]; gateway?: GatewayAddress; relay?: string; turn?: string; git?: string }

function backendOf(option: string | URL | BackendOptions): Backend {
  const { url, token, registries = REGISTRIES, features = FEATURES }: BackendOptions = typeof option === "string" || option instanceof URL ? { url: option } : option;
  if (!url) throw new TypeError("backend: url is required");
  const unknown = features.filter((f) => !FEATURES.includes(f));
  if (unknown.length) throw new TypeError(`backend: there is no feature ${unknown.join(", ")}, only ${FEATURES.join(", ")}`);
  const has = (f: (typeof FEATURES)[number]) => features.includes(f);
  // The login of a reverse proxy in front of it. An EventSource (relay) and a WebSocket (gateway) cannot send one.
  const { base, withLogin, local } = address("backend", url);
  return {
    registries,
    images: has("mirror") ? mirrors(withLogin, registries) : undefined,
    index: has("index") ? `${withLogin}/index` : undefined,
    // without a token, the server has no gateway
    gateway: token && has("gateway") ? gatewayOption({ url: `${base}/gateway`, token }) : undefined,
    // Another computer cannot reach a backend on this one, and the nodes of join --keep and --remote are there.
    relay: local || !has("relay") ? undefined : `${base}/relay`,
    // a backend without a TURN server answers that it has none
    turn: has("turn") ? `${withLogin}/turn` : undefined,
    git: has("git") ? `${withLogin}/git` : undefined,
  };
}

function imageConnections(list: readonly ImageConnection[], backend?: Backend): ImageConnections {
  if (!Array.isArray(list)) throw new TypeError("outgoing.images: a list is required");
  const all = list.map((item): ImageConnections[number] | undefined => {
    if (item === "extension" || item === "node") return item;
    if (item === "backend") return backend?.images;
    if (typeof item !== "object" || !item) throw unknownItem("images", item, '"backend", "extension", "node"');
    if (item instanceof URL) return mirrors(address("outgoing.images", item).withLogin);
    if (isServer(item)) return mirrors(address("outgoing.images", item.url).withLogin, item.registries);
    return Object.fromEntries(Object.entries(item as Record<string, string | URL | RegistryMirror>).map(([name, m]) => [name, mirrorOf(name, m)]));
  });
  // The index has the layers by their digest, so it fits whoever brings them. It must not get the login of a mirror.
  const withIndex = (name: string, m: MirrorEndpoint): MirrorEndpoint =>
    (backend?.index && !m.parts && backend.registries.includes(name) ? { ...m, parts: `${backend.index}/${name}`, partsHeaders: {} } : m);
  return all.filter((item) => item !== undefined)
    .map((item) => (typeof item === "string" ? item : Object.fromEntries(Object.entries(item).map(([name, m]) => [name, withIndex(name, m as MirrorEndpoint)]))));
}

// The pods use one connection at a time: a server is always there, a node only while it is connected. So what comes after a server never has its turn.
function podConnections(list: readonly PodConnection[], backend?: Backend): Internet {
  if (!Array.isArray(list)) throw new TypeError("outgoing.pods: a list is required");
  const all = list.map((item) => {
    if (item === "node") return item;
    if (item === "backend") return backend?.gateway;
    if (typeof item !== "object" || !item) throw unknownItem("pods", item, '"backend", "node"');
    return gatewayOption(item);
  }).filter((item) => item !== undefined);
  const server = all.find((item) => item !== "node"), node = all.indexOf("node");
  return { server, node: node >= 0 && (!server || node < all.indexOf(server)) };
}

function gitConnections(list: readonly GitConnection[], backend?: Backend): string[] {
  if (!Array.isArray(list)) throw new TypeError("outgoing.git: a list is required");
  return list.map((item) => {
    if (item === "backend") return backend?.git;
    if (typeof item !== "object" || !item || !(item instanceof URL || item.url)) throw unknownItem("git", item, '"backend"');
    return `${address("outgoing.git", item instanceof URL ? item : item.url).withLogin}/git`;
  }).filter((url) => url !== undefined);
}

const isServer = (item: object): item is { url: string | URL; registries?: string[] } => "url" in item;
const unknownItem = (name: string, item: unknown, words: string) => new TypeError(`outgoing.${name}: ${JSON.stringify(item)} is not ${words} or an object; a server is a URL object or { url: "https://..." }`);

// The mirrors of a server with the paths of a backend.
const mirrors = (server: string, registries = REGISTRIES): Registry => Object.fromEntries(registries.map((name) => [name, { url: `${server}/mirror/${name}` }]));

function mirrorOf(name: string, mirror: string | URL | RegistryMirror): MirrorEndpoint {
  const { url, ...rest } = typeof mirror === "string" || mirror instanceof URL ? { url: mirror } : mirror ?? {};
  if (!url) throw new TypeError(`outgoing.images: the mirror of ${name} has no URL`);
  return { url: String(url), ...rest };
}

// The address of a server, without a slash at its end.
function address(option: string, href: string | URL) {
  const url = new URL(href, globalThis.location?.href);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`${option}: ${url.protocol} is no protocol of such a server, use https:`);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return {
    base,
    withLogin: url.username || url.password ? base.replace("//", `//${url.username}:${url.password}@`) : base,
    local: /^(localhost|.+\.localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname),
  };
}
