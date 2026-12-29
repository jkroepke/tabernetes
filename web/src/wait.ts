// cluster.wait of the npm package: resolves once an object of the cluster is as the page wants it. It watches
// the kube-apiserver instead of running kubectl wait, which would keep the terminal busy, and the object may
// come later: a lab waits for what its visitor does.
import type { WaitOptions } from "./public.ts";

type API = (path: string, init?: RequestInit) => Promise<Response>;
type Condition = string | ((object: any) => unknown);

interface Resource { path: string; namespaced: boolean }
interface Discovery {
  items: {
    metadata: { name?: string };
    versions: {
      version: string;
      resources?: { resource: string; responseKind: { kind: string }; scope: string; singularResource?: string; shortNames?: string[] }[];
    }[];
  }[];
}
const DISCOVERY = "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList";

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`wait: ${body?.message ?? `the kube-apiserver answers ${res.status}`}`), { status: res.status });
  return body;
}

// resourceOf finds the path of a type by the names that kubectl takes for it: deployment, deployments, deploy,
// Deployment, deployments.apps, deployments.v1.apps.
async function resourceOf(api: API, type: string, signal?: AbortSignal): Promise<Resource> {
  const [name, ...rest] = type.toLowerCase().split("."), of = rest.join(".");
  // the core group comes first, as in kubectl
  for (const root of ["/api", "/apis"]) {
    const { items } = await json<Discovery>(await api(root, { signal, headers: { accept: DISCOVERY } }));
    for (const { metadata: { name: group = "" }, versions } of items) {
      for (const { version, resources = [] } of versions) {
        if (of && of !== group && of !== `${version}.${group}`) continue;
        const r = resources.find((x) => [x.resource, x.singularResource, x.responseKind.kind.toLowerCase(), ...(x.shortNames ?? [])].includes(name));
        if (r) return { path: `${root}${group && `/${group}`}/${version}/${r.resource}`, namespaced: r.scope === "Namespaced" };
      }
    }
  }
  throw new Error(`wait: the cluster has no resource type "${type}"`);
}

// tester returns what tells whether an object, or undefined for none, is as wanted.
function tester(condition: Condition): (object: any) => unknown {
  if (typeof condition === "function") return (o) => o && condition(o);
  if (condition === "delete") return (o) => !o;
  if (typeof condition !== "string" || !condition) throw new TypeError("wait: the condition is a name such as \"Ready\", \"delete\" or a function");
  const [type, status = "true"] = condition.toLowerCase().split("=");
  return (o) => {
    const c = o?.status?.conditions?.find((x: any) => x.type.toLowerCase() === type);
    // as kubectl wait: a condition from before the last change of the object says nothing
    const seen = c?.observedGeneration ?? o?.status?.observedGeneration;
    return c?.status.toLowerCase() === status && !(seen < o.metadata.generation);
  };
}

// events yields the events of a watch, one JSON object per line.
async function* events(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader(), text = new TextDecoder();
  try {
    for (let rest = ""; ;) {
      const { value, done } = await reader.read();
      if (done) return;
      const lines = (rest + text.decode(value, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const l of lines) if (l) yield JSON.parse(l) as { type: string; object: any };
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Resolves with the object, or with undefined once it is deleted. */
export async function waitFor(api: API, name: string, condition: Condition, { namespace = "default", signal }: WaitOptions = {}): Promise<any> {
  const [, type, object] = /^([^/\s]+)\/([^/\s]+)$/.exec(name) ?? [];
  if (!type) throw new TypeError(`wait: "${name}" is not <type>/<name>, such as deployment/web`);
  const test = tester(condition);
  const { path, namespaced } = await resourceOf(api, type, signal);
  const url = `${path.replace(/[^/]+$/, namespaced ? `namespaces/${encodeURIComponent(namespace)}/$&` : "$&")}?fieldSelector=${encodeURIComponent(`metadata.name=${object}`)}`;
  for (;;) {
    const { items: [item], apiVersion, kind, metadata } = await json<any>(await api(url, { signal }));
    const now = item && { apiVersion, kind: kind.replace(/List$/, ""), ...item }; // a list leaves both out
    if (await test(now)) return now;
    const watch = await api(`${url}&watch=1&resourceVersion=${metadata.resourceVersion}`, { signal });
    if (watch.ok) {
      for await (const { type: event, object: changed } of events(watch.body!)) {
        if (event === "ERROR") break; // the version is too old
        const o = event === "DELETED" ? undefined : changed;
        if (await test(o)) return o;
      }
    }
    // the kube-apiserver ends a watch after some minutes
    await new Promise((r) => { setTimeout(r, 1000); });
    signal?.throwIfAborted();
  }
}
