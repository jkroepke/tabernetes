// A CORS proxy for a page with Tabernetes, as a Cloudflare Worker: it passes on what the pods ask registries for,
// and what git clone asks GitHub for, with the CORS headers that these do not send. It only reads, only from the
// registries of its list and the archives of GitHub, and only for the pages in ORIGIN. The paths are the ones of the mirror in backend/:
//
//   GET /mirror/<registry>/v2/<repository>/manifests/<tag or digest>
//   GET /mirror/<registry>/v2/<repository>/blobs/<digest>
//   GET /mirror/<registry>/v2/<repository>/tags/list
//   GET /git/github.com/<owner>/<repository>/tar.gz/<branch, tag, commit or HEAD>
//
// Workers Caching ("cache" in wrangler.jsonc) stands in front of it. A Range request comes here without its
// Range then: Cloudflare keeps the whole layer and cuts the part out itself.

export interface Env {
  /** The pages that may use the mirror, with commas in between. Empty: pages on localhost. */
  ORIGIN?: string;
  /** The registries, with commas in between. */
  REGISTRY_MIRROR?: string;
  /** A login for Docker Hub, which has a higher limit then. */
  DOCKERHUB_USERNAME?: string;
  DOCKERHUB_TOKEN?: string;
}

interface Token { value: string; until: number }

const REGISTRIES = "docker.io,ghcr.io,quay.io,registry.k8s.io";
const DOCKER_HUB = "docker.io";
const DOCKER_HUB_TOKENS = "https://auth.docker.io";
// The copy of Docker Hub at Google: no login, the same digests, but only the popular images.
const DOCKER_HUB_COPY = "https://mirror.gcr.io";

const DIGEST = "sha256:[0-9a-f]{64}|sha512:[0-9a-f]{128}";
const ROUTE = new RegExp(`^/mirror/([a-z0-9][a-z0-9.-]*(?::[0-9]+)?)/v2/(?:([a-z0-9._/-]+)/(manifests|blobs|tags)/(${DIGEST}|[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?$`);
// <owner>/<repository>/tar.gz/<ref>, no part of which starts with a dot
const ARCHIVE = /^[A-Za-z0-9-]+\/(?!\.{1,2}\/)[\w.-]+\/tar\.gz\/[\w+@-][\w.+@-]*(?:\/[\w+@-][\w.+@-]*)*$/;
const REPOSITORY = /^[a-z0-9]+(?:(?:\.|_|__|-+|\/)[a-z0-9]+)*$/;
// Always the same, whatever the page accepts: so Cloudflare keeps one answer for each manifest. A Helm chart has
// an OCI manifest too.
const MANIFESTS = [
  "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const ANSWER_HEADERS = ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Docker-Content-Digest", "ETag", "Link", "Retry-After"];

/** Whether the page with this Origin may use the mirror. */
function allowed(origin: string, list = ""): boolean {
  const pages = list.split(",").map((o) => o.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  // a browser sends it in lower case; the cache takes another case for another page
  if (pages.length) return pages.includes(origin);
  return /^https?:\/\/(localhost|[a-z0-9.-]+\.localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?$/.test(origin);
}

class Refused extends Error {
  declare status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// The tokens of the registries, by address and repository, as long as this instance of the Worker lives.
const tokens = new Map<string, Token>();

/** Answers the challenge of a registry with a token of its token server, which public images need too. */
async function authorize(challenge: string, login: string, agent: string): Promise<Token> {
  if (!/^bearer /i.test(challenge)) throw new Refused("the registry wants a login", 401);
  const p = Object.fromEntries([...challenge.matchAll(/([a-z_]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const realm = URL.parse(p.realm ?? "");
  if (realm?.protocol !== "https:") throw new Refused("the registry has a token server without TLS", 502);
  for (const k of ["service", "scope"]) if (p[k]) realm.searchParams.set(k, p[k]);
  // the login is for Docker Hub, whatever the challenge says
  if (login && realm.origin !== DOCKER_HUB_TOKENS) throw new Refused("the registry has another token server than expected", 502);
  const now = Date.now();
  // no redirect: it would take the login along
  const r = await fetch(realm, { headers: { "User-Agent": agent, ...(login && { Authorization: login }) }, redirect: "manual" });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Refused(`the token server ${realm.host} says ${r.status}`, [401, 403, 429].includes(r.status) ? r.status : 502);
  }
  const { token, access_token, expires_in } = await r.json<{ token?: string; access_token?: string; expires_in?: number }>();
  if (!token && !access_token) throw new Refused(`the token server ${realm.host} sent no token`, 502);
  // 60 seconds is the default of the specification. A token must not end on its way.
  return { value: `Bearer ${token || access_token}`, until: now + (Math.max(expires_in ?? 0, 60) - 10) * 1000 };
}

/** Sends a request, also to where the registry has its layers: another host, which must not get the token. */
async function send(url: URL, method: string, headers: Record<string, string>, token?: string): Promise<Response> {
  const { origin } = url;
  for (let i = 0; i < 6; i++) {
    const r = await fetch(url, {
      method,
      redirect: "manual",
      headers: { ...headers, ...(token && url.origin === origin && { Authorization: token }) },
      // the bytes as they are: a layer is a gzip file with a digest
      encodeResponseBody: "manual",
    });
    const to = r.headers.get("Location");
    if (![301, 302, 303, 307, 308].includes(r.status) || !to) {
      // Only the registry itself may ask for a token
      const refused = r.status === 401 && url.origin !== origin;
      // Packed on its way, although nobody asked for that: the page could not tell, and the cache would keep it
      const packed = (r.headers.get("Content-Encoding") ?? "identity") !== "identity";
      if (!refused && !packed) return r;
      await r.body?.cancel();
      throw new Refused(refused ? "the server of the layers wants a login" : "the registry packs its answers", 502);
    }
    await r.body?.cancel();
    url = new URL(to, url);
    if (url.protocol !== "https:") throw new Refused("the registry leads to a server without TLS", 502);
  }
  throw new Refused("too many redirects", 502);
}

/** Gets a path of a repository from a registry, with a token if it asks for one. */
async function get(base: string, repository: string, path: string, method: string, headers: Record<string, string>, login = ""): Promise<Response> {
  const url = new URL(`${base}/v2/${repository}/${path}`), key = `${base}/${repository}`;
  const known = tokens.get(key);
  const r = await send(url, method, headers, known && known.until > Date.now() ? known.value : undefined);
  if (r.status !== 401) return r;
  await r.body?.cancel();
  const token = await authorize(r.headers.get("WWW-Authenticate") ?? "", login, headers["User-Agent"]);
  for (const [k, t] of tokens) if (t.until < Date.now()) tokens.delete(k);
  tokens.set(key, token);
  return send(url, method, headers, token.value);
}

/** Docker Hub, or its copy at Google while Docker Hub says that there were too many pulls. The copy has not all tags. */
async function dockerHub(repository: string, path: string, method: string, headers: Record<string, string>, env: Env): Promise<{ r: Response; copied?: boolean }> {
  const { DOCKERHUB_USERNAME: user, DOCKERHUB_TOKEN: password } = env;
  const login = user && password ? `Basic ${btoa(`${user}:${password}`)}` : "";
  let limit: Response | Refused;
  try {
    limit = await get("https://registry-1.docker.io", repository, path, method, headers, login);
    if (limit.status !== 429 || path.startsWith("tags/")) return { r: limit };
  } catch (e) {
    if (!(e instanceof Refused) || e.status !== 429 || path.startsWith("tags/")) throw e;
    limit = e;
  }
  const copy = await get(DOCKER_HUB_COPY, repository, path, method, headers).catch(() => null);
  console.warn(`Docker Hub: too many pulls, ${DOCKER_HUB_COPY} says ${copy?.status ?? "nothing"} for ${repository}/${path}`);
  if (copy?.ok) return { r: copy, copied: true };
  await copy?.body?.cancel();
  if (limit instanceof Refused) throw limit;
  return { r: limit };
}

async function mirror(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url), match = ROUTE.exec(url.pathname);
  if (!match) throw new Refused("not found", 404);
  if (request.method !== "GET" && request.method !== "HEAD") throw new Refused("the mirror only reads", 405);
  const [, registry, repository, kind, reference] = match;
  const list = (env.REGISTRY_MIRROR || REGISTRIES).split(",").map((r) => r.trim());
  if (!list.includes(registry)) throw new Refused(`${registry} is not in the list of the mirror (REGISTRY_MIRROR)`, 403);
  if (!repository) return Response.json({}, { headers: { "Cache-Control": "no-store" } }); // is this a registry?
  const digest = reference.includes(":");
  if (!REPOSITORY.test(repository) || (kind === "blobs" && !digest) || (kind === "tags" && reference !== "list")) throw new Refused("not found", 404);
  // A query is a part of the key of the cache: ?1, ?2, ... would be a new pull each
  if (request.url.includes("?") && !(kind === "tags" && /^\?(n|last)=[\w.-]+(&(n|last)=[\w.-]+)?$/.test(url.search))) throw new Refused("not found", 404);

  // The registry sees the browser of the visitor
  const headers: Record<string, string> = { "User-Agent": request.headers.get("User-Agent") ?? "tabernetes-mirror", "Accept-Encoding": "identity" };
  if (kind === "manifests") headers.Accept = MANIFESTS;
  const range = request.headers.get("Range"); // only without Workers Caching
  if (range && kind === "blobs") headers.Range = range;
  const path = `${kind}/${reference}${url.search}`;
  const { r, copied } = registry === DOCKER_HUB
    ? await dockerHub(repository, path, request.method, headers, env)
    : { r: await get(`https://${registry}`, repository, path, request.method, headers) };

  const answer = new Headers();
  for (const h of ANSWER_HEADERS) {
    const v = r.headers.get(h);
    if (v !== null) answer.set(h, v);
  }
  if (kind === "blobs") answer.set("Content-Type", "application/octet-stream");
  if (!r.ok) {
    answer.set("Cache-Control", "no-store");
  } else if (digest) {
    // It never changes. no-transform: nothing on the way may pack or unpack a layer
    answer.set("Cache-Control", "public, max-age=31536000, immutable, no-transform");
  } else {
    // The browser asks each time. Cloudflare answers for an hour itself, and for a day more while it asks the
    // registry behind that, or has no answer: each question for a tag counts for the limit of Docker Hub. The
    // tags of the copy may be older.
    answer.set("Cache-Control", "no-cache");
    answer.set("Cloudflare-CDN-Cache-Control", copied ? "public, max-age=300, stale-if-error=0" : "public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400");
  }
  return new Response(r.body, { status: r.status, headers: answer });
}

/** The archive of a public repository, for git clone. The same rules as in backend/archive. */
async function archive(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname.slice("/git/github.com/".length);
  if (!ARCHIVE.test(path) || request.url.includes("?")) throw new Refused("not found", 404);
  if (request.method !== "GET" && request.method !== "HEAD") throw new Refused("only reading is possible", 405);
  const r = await fetch(`https://codeload.github.com/${path}`, {
    method: request.method,
    redirect: "manual",
    headers: { "User-Agent": request.headers.get("User-Agent") ?? "tabernetes-mirror", "Accept-Encoding": "identity" },
    encodeResponseBody: "manual",
  });
  if (r.status !== 200) {
    await r.body?.cancel();
    // 422 as in the API of GitHub: a 404 is a server without this path
    if (r.status === 404) throw new Refused("no such repository, branch, tag or commit", 422);
    throw new Refused(`GitHub says ${r.status}`, r.status === 429 ? 429 : 502);
  }
  // The browser asks each time, because a branch moves. Cloudflare answers itself for five minutes.
  return new Response(r.body, { headers: { "Content-Type": "application/gzip", "Cache-Control": "no-cache, no-transform", "Cloudflare-CDN-Cache-Control": "public, max-age=300" } });
}

function refusal(message: string, status: number) {
  return new Response(`${message}\n`, { status, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
}

const PREFLIGHT = {
  "Access-Control-Allow-Methods": "GET, HEAD",
  "Access-Control-Allow-Headers": "Accept, Range",
  "Access-Control-Max-Age": "7200",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin") ?? "", ok = allowed(origin, env.ORIGIN);
    let response: Response;
    if (!ok) {
      response = refusal("the origin of the page is not allowed (ORIGIN)", 403);
    } else if (request.method === "OPTIONS") {
      response = new Response(null, { status: 204, headers: PREFLIGHT });
    } else {
      response = await (new URL(request.url).pathname.startsWith("/git/github.com/") ? archive(request) : mirror(request, env)).catch((e) => {
        if (e instanceof Refused && ![401, 502].includes(e.status)) return refusal(e.message, e.status);
        console.error(`${new URL(request.url).pathname}: ${(e as Error).message}`);
        return e instanceof Refused ? refusal(e.message, e.status) : refusal("the server behind it does not answer", 502);
      });
    }
    const h = response.headers;
    if (ok) {
      h.set("Access-Control-Allow-Origin", origin);
      h.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Docker-Content-Digest, Link, Retry-After");
    }
    // The cache keeps an answer for each origin, so a page that is not allowed does not get the one of another
    h.set("Vary", "Origin");
    // an image can have any bytes, which must be no page on the origin of the Worker
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Content-Security-Policy", "sandbox");
    return response;
  },
};
