// What the extension gets, and from where: manifests and layers of public images. The page names an image, never an
// address, so it reaches nothing else with it.

// token: where a registry gives everybody a token for a public repository
const registries = {
  "docker.io": { url: "https://registry-1.docker.io", token: "https://auth.docker.io/token?service=registry.docker.io" },
  "gcr.io": { url: "https://gcr.io" },
  "ghcr.io": { url: "https://ghcr.io", token: "https://ghcr.io/token?service=ghcr.io" },
  "quay.io": { url: "https://quay.io", token: "https://quay.io/v2/auth?service=quay.io" },
  "registry.k8s.io": { url: "https://registry.k8s.io" },
};
// Google's copy of Docker Hub, for a user with too many pulls there: the same digests, but only the popular images
const DOCKER_HUB_COPY = { url: "https://mirror.gcr.io" };
export const REGISTRIES = Object.keys(registries);

const REPOSITORY = /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ACCEPT = [
  "application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json",
].join();
// no cookies and no logins, and the registry does not learn which site asks
const PLAIN = { credentials: "omit", referrerPolicy: "no-referrer" };

const tokens = new Map(); // address of the token -> {value: a promise, until}
const LIMIT = Symbol("too many requests");

/** Resolves to the Response of the registry. */
export async function get(request) {
  // what comes from the page may be anything, and a RegExp takes an array for its text
  const [registry, repository, kind, reference] = ["registry", "repository", "kind", "reference"].map((key) => {
    if (typeof request?.[key] !== "string") throw new Error(`${key} is missing`);
    return request[key];
  });
  if (!Object.hasOwn(registries, registry)) throw new Error("this registry is not supported");
  const digest = DIGEST.test(reference);
  if (repository.length > 255 || !REPOSITORY.test(repository)) throw new Error("no valid repository");
  if (kind === "manifests" ? !digest && !TAG.test(reference) : kind !== "blobs" || !digest) throw new Error("no valid reference");
  const r = await ask(registries[registry], repository, kind, reference);
  if (registry !== "docker.io" || r.status !== 429) return r;
  const copy = await ask(DOCKER_HUB_COPY, repository, kind, reference).catch(() => null);
  // it says 429 too for an image that it does not have
  const [answer, other] = copy?.ok ? [copy, r] : [r, copy];
  void other?.body?.cancel();
  return answer;
}

async function ask({ url, token }, repository, kind, reference) {
  const headers = {};
  if (kind === "manifests") headers.Accept = ACCEPT;
  if (token) {
    const value = await tokenOf(token, repository);
    if (value === LIMIT) return new Response(null, { status: 429 });
    if (value) headers.Authorization = `Bearer ${value}`;
  }
  return fetch(`${url}/v2/${repository}/${kind}/${reference}`, { ...PLAIN, headers });
}

async function tokenOf(server, repository) {
  const key = `${server}&scope=repository:${repository}:pull`;
  let known = tokens.get(key);
  if (!known || known.until < Date.now()) {
    known = { until: Infinity };
    known.value = (async () => {
      const r = await fetch(key, PLAIN);
      if (!r.ok) {
        known.until = 0; // asked again
        return r.status === 429 ? LIMIT : ""; // the registry then says why it refuses
      }
      const answer = await r.json();
      // 60 seconds is the default of the specification. A token must not end on its way.
      known.until = Date.now() + (Math.max(answer.expires_in || 0, 60) - 10) * 1000;
      return answer.token || answer.access_token || "";
    })();
    tokens.set(key, known);
    known.value.catch(() => tokens.delete(key));
  }
  return known.value;
}
