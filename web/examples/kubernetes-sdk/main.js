import { createCluster } from "@jkroepke/tabernetes";
import { CoreV1Api, KubeConfig, makeInformer } from "@kubernetes/client-node";
import { useFetch } from "./node/undici.js";

const cluster = createCluster(document.getElementById("terminal"), { assets: "tabernetes/" });

// The client asks our undici.js for fetch, and gets the one of the cluster. That one
// has the credentials, so the user is empty.
useFetch(cluster.api.fetch);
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

await informer.start(); // waits until the cluster runs
