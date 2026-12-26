import { createCluster } from "@jkroepke/tabernetes";
import { Attach, CoreV1Api, Exec, KubeConfig, PortForward, makeInformer } from "@kubernetes/client-node";
import { useWebSocket } from "./node/isomorphic-ws.js";
import { PassThrough } from "./node/stream.js";
import { useFetch } from "./node/undici.js";

const cluster = createCluster(document.getElementById("terminal"), {
  assets: "tabernetes/",
  // pods need a registry mirror: ?registry=https://...
  registry: new URLSearchParams(location.search).get("registry") ?? undefined,
});

// The client asks our undici.js for fetch and our isomorphic-ws.js for a WebSocket, and
// gets the ones of the cluster. They have the credentials, so the user is empty.
useFetch(cluster.api.fetch);
useWebSocket(cluster.api.WebSocket);
const config = new KubeConfig();
config.loadFromClusterAndUser({ name: "tab", server: cluster.api.server }, { name: "admin" });
const core = config.makeApiClient(CoreV1Api);

const namespace = "default";
const list = document.getElementById("list");
const message = document.getElementById("message");
const show = (err) => { message.textContent = err.body ? JSON.parse(err.body).message : err.message; };

// The list follows every change, also those of kubectl in the terminal.
const informer = makeInformer(config, `/api/v1/namespaces/${namespace}/configmaps`, () => core.listNamespacedConfigMap({ namespace }));
function render() {
  list.replaceChildren(...informer.list().map(({ metadata: { name } }) => {
    const remove = document.createElement("button");
    remove.textContent = "delete";
    remove.onclick = () => core.deleteNamespacedConfigMap({ name, namespace }).catch(show);
    const item = document.createElement("li");
    item.append(name, " ", remove);
    return item;
  }));
}
informer.on("change", render);
informer.on("error", (err) => {
  show(err);
  setTimeout(() => void informer.start(), 5000);
});

document.getElementById("create").onsubmit = (e) => {
  e.preventDefault();
  message.textContent = "";
  const name = new FormData(e.target).get("name");
  core.createNamespacedConfigMap({ namespace, body: { metadata: { name }, data: { from: "the page" } } }).catch(show);
};

// A command in a pod, like kubectl exec.
const output = document.getElementById("output");
document.getElementById("run").onsubmit = (e) => {
  e.preventDefault();
  message.textContent = "";
  output.textContent = "";
  const form = new FormData(e.target);
  const text = new TextDecoder();
  const out = new PassThrough();
  out.on("data", (chunk) => { output.textContent += text.decode(chunk, { stream: true }); });
  const done = ({ status, message: why }) => { if (status !== "Success") message.textContent = why; };
  // no name of a container: the first one of the pod. stdin is null, and stderr goes to out as well.
  new Exec(config).exec(namespace, form.get("pod"), undefined, ["sh", "-c", form.get("command")], out, out, null, false, done).catch(show);
};

// for the DevTools console
globalThis.kubernetes = { config, core, Attach, Exec, PortForward, PassThrough };

await informer.start(); // waits until the cluster runs
