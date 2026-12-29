// node --test: cluster.wait against a kube-apiserver of a few lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { waitFor } from "./wait.ts";

const r = (resource, kind, scope, ...shortNames) => ({ resource, responseKind: { kind }, scope, singularResource: kind.toLowerCase(), shortNames });
const discovery = {
  "/api": { items: [{ metadata: {}, versions: [{ version: "v1", resources: [r("pods", "Pod", "Namespaced", "po"), r("nodes", "Node", "Cluster", "no")] }] }] },
  "/apis": { items: [
    { metadata: { name: "apps" }, versions: [{ version: "v1", resources: [r("deployments", "Deployment", "Namespaced", "deploy")] }] },
    { metadata: { name: "metrics.k8s.io" }, versions: [{ version: "v1beta1", resources: [r("pods", "PodMetrics", "Namespaced")] }] },
  ] },
};
// first: the object in the list, or none; then the events of each watch
function server(first, ...watches) {
  const asked = [];
  return { asked, async api(path) {
    asked.push(path);
    if (discovery[path]) return Response.json(discovery[path]);
    if (!path.includes("watch=1")) return Response.json({ apiVersion: "v1", kind: "PodList", metadata: { resourceVersion: "7" }, items: first ? [first] : [] });
    const text = (watches.shift() ?? []).map((e) => `${JSON.stringify(e)}\n`).join("");
    // in pieces that end inside of a line
    return new Response(new ReadableStream({ start(c) { for (let i = 0; i < text.length; i += 10) c.enqueue(new TextEncoder().encode(text.slice(i, i + 10))); c.close(); } }));
  } };
}
const pod = (status, generation = 1, observedGeneration = generation) => ({ metadata: { name: "web", generation }, status: { observedGeneration, conditions: [{ type: "Ready", status }] } });

test("an object that is right already", async () => {
  const s = server(pod("True"));
  assert.equal((await waitFor(s.api, "po/web", "Ready")).kind, "Pod");
  assert.equal(s.asked.at(-1), "/api/v1/namespaces/default/pods?fieldSelector=metadata.name%3Dweb");
});
test("an object that comes later, and a condition of an older generation", async () => {
  const s = server(null, [{ type: "ADDED", object: pod("False") }, { type: "MODIFIED", object: pod("True", 2, 1) }, { type: "MODIFIED", object: { ...pod("True", 2), last: true } }]);
  assert.equal((await waitFor(s.api, "pod/web", "ready", { namespace: "a" })).last, true);
  assert.match(s.asked.at(-1), /^\/api\/v1\/namespaces\/a\/pods\?.*&watch=1&resourceVersion=7$/);
});
test("a status that is not True, a function, delete", async () => {
  assert.ok(await waitFor(server(pod("False")).api, "pods/web", "Ready=False"));
  assert.ok(await waitFor(server(null, [{ type: "ADDED", object: { spec: { a: 1 } } }]).api, "pod/web", async (o) => o.spec.a === 1));
  assert.equal(await waitFor(server(null).api, "pod/web", "delete"), undefined);
  assert.equal(await waitFor(server(pod("True"), [{ type: "DELETED", object: pod("True") }]).api, "pod/web", "delete"), undefined);
});
test("the names of types", async () => {
  for (const [name, path] of [["deploy", "/apis/apps/v1/namespaces/default/deployments"], ["deployments.apps", "/apis/apps/v1/namespaces/default/deployments"],
    ["Deployment.v1.apps", "/apis/apps/v1/namespaces/default/deployments"], ["pods.metrics.k8s.io", "/apis/metrics.k8s.io/v1beta1/namespaces/default/pods"], ["node", "/api/v1/nodes"]]) {
    const s = server(pod("True"));
    await waitFor(s.api, `${name}/web`, "Ready");
    assert.equal(s.asked.at(-1).split("?")[0], path);
  }
  await assert.rejects(waitFor(server().api, "widget/web", "Ready"), /no resource type "widget"/);
  await assert.rejects(waitFor(server().api, "web", "Ready"), TypeError);
});
test("a watch that ends starts again, until the signal", async () => {
  const s = server(null);
  await assert.rejects(waitFor(s.api, "pod/web", "Ready", { signal: AbortSignal.timeout(1500) }), { name: "TimeoutError" });
  assert.equal(s.asked.filter((p) => p.includes("watch")).length, 2);
});
