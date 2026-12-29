// What the extension gets, and from where: manifests and layers of public images. The page names an image, never an
// address, so it reaches nothing else with it.

// token: where a registry gives everybody a token for a public repository
const registries = {
  "docker.io": { url: "https://registry-1.docker.io", token: "https://auth.docker.io/token?service=registry.docker.io" },
  "ghcr.io": { url: "https://ghcr.io", token: "https://ghcr.io/token?service=ghcr.io" },
  "quay.io": { url: "https://quay.io", token: "https://quay.io/v2/auth?service=quay.io" },
  "registry.k8s.io": { url: "https://registry.k8s.io" },
};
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

const tokens = new Map(); // repository with its registry -> {value: a promise, until}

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
  const headers = {};
  if (kind === "manifests") headers.Accept = ACCEPT;
  const token = await tokenOf(registry, repository);
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${registries[registry].url}/v2/${repository}/${kind}/${reference}`, { ...PLAIN, headers });
}

async function tokenOf(registry, repository) {
  const { token } = registries[registry], key = `${registry}/${repository}`;
  if (!token) return "";
  let known = tokens.get(key);
  if (!known || known.until < Date.now()) {
    known = { until: Infinity };
    known.value = (async () => {
      const r = await fetch(`${token}&scope=repository:${repository}:pull`, PLAIN);
      if (!r.ok) return ""; // the registry then says why it refuses
      const answer = await r.json();
      // 60 seconds is the default of the specification. A token must not end on its way.
      known.until = Date.now() + (Math.max(answer.expires_in || 0, 60) - 10) * 1000;
      return answer.token || answer.access_token || "";
    })();
    tokens.set(key, known);
    // what failed is asked again
    known.value.then((value) => value || tokens.delete(key), () => tokens.delete(key));
  }
  return known.value;
}
