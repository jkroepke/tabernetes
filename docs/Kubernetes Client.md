# Kubernetes Client

How to use the official Kubernetes client for JavaScript,
[`@kubernetes/client-node`](https://github.com/kubernetes-client/javascript), with the
cluster of the [npm package](Embedding#npm-package) in your page. The package does not
have the client in it. `cluster.api` gives it a `fetch` and a `WebSocket` that reach the
kube-apiserver in the tab.

The client is made for Node.js. In a page it needs four things, one section each: the
packages, a few files in the place of Node.js modules, the settings of the bundler, and
a `KubeConfig` for the cluster. All of it is in the example
[`web/examples/kubernetes-sdk`](https://github.com/jkroepke/tabernetes/tree/main/web/examples/kubernetes-sdk),
tested with version 2.0.3 of the client. It adds about 140 KB (gzip) with esbuild.

## 1. Install the packages

```sh
npm install @jkroepke/tabernetes @kubernetes/client-node@2.0.3 buffer readable-stream
npx tabernetes-assets public/tabernetes
```

The second line copies the files of the cluster to where your page serves them.
`cluster.api` needs a release of `@jkroepke/tabernetes` that has it.

## 2. Copy the files for Node.js modules

Copy the directory
[`node/`](https://github.com/jkroepke/tabernetes/tree/main/web/examples/kubernetes-sdk/node)
of the example into your project. Two of its files connect the client with the cluster:

| File | Stands for | Function |
| --- | --- | --- |
| `node/undici.js` | the `fetch` of the client | `useFetch(cluster.api.fetch)` |
| `node/isomorphic-ws.js` | the WebSockets of `Exec`, `Attach` and `PortForward` | `useWebSocket(cluster.api.WebSocket)` |

The others are streams, timers and globals of Node.js, and `unused.cjs` for the modules
that a page has no use for.

## 3. Set up the bundler

`node/bundler.mjs` has the settings: `alias` puts the files in the place of the
modules, and `inject` (or `globals`, the file itself) adds the globals `Buffer`,
`process` and `setTimeout` of Node.js.

Vite 8, `vite.config.js`:

```js
import { defineConfig } from "vite";
import { alias, inject } from "./node/bundler.mjs";

const rolldownOptions = { transform: { inject } };

export default defineConfig({
  resolve: { alias },
  optimizeDeps: { rolldownOptions }, // vite dev
  build: { rolldownOptions, target: "es2022" }, // vite build
});
```

Vite keeps the bundled client in a cache: run `npx vite --force` once after a change in
`node/`.

esbuild:

```js
import { build } from "esbuild";
import { alias, globals } from "./node/bundler.mjs";

await build({
  entryPoints: ["main.js"],
  outdir: "public",
  bundle: true,
  format: "esm",
  target: "es2022",
  inject: [globals],
  alias,
});
```

Other bundlers need the same two settings. Only Vite and esbuild were tried.

## 4. Configure the client

```js
import { createCluster } from "@jkroepke/tabernetes";
import { CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import { useWebSocket } from "./node/isomorphic-ws.js";
import { useFetch } from "./node/undici.js";

const cluster = createCluster(document.getElementById("terminal"), {
  assets: "/tabernetes/",
  registry: "https://registry-mirror.example.com", // for the images of pods
});

useFetch(cluster.api.fetch);
useWebSocket(cluster.api.WebSocket);

const config = new KubeConfig();
config.loadFromClusterAndUser({ name: "tab", server: cluster.api.server }, { name: "admin" });

const core = config.makeApiClient(CoreV1Api);
const { items } = await core.listNamespacedPod({ namespace: "default" });
```

- `server` must be `cluster.api.server`. `cluster.api` takes no other address.
- The name of the user is free. There is no token and no certificate to set: the control
  plane adds the login, and the client is the admin of the terminal.
- `loadFromDefault`, `loadFromFile` and `loadFromCluster` do not work, because a page has
  no files.
- The first request waits until the cluster runs. There is no need to wait for
  `cluster.ready`.

### Another user

With a `token`, the client is the user of that token, for example a ServiceAccount, and
RBAC applies:

```js
const { status } = await core.createNamespacedServiceAccountToken({
  name: "viewer", namespace: "default",
  body: { spec: { audiences: [] } },
});
const viewer = new KubeConfig();
viewer.loadFromClusterAndUser({ name: "tab", server: cluster.api.server }, { name: "viewer", token: status.token });
```

## Use the client

From here on, it is the client as its own documentation describes it. `config` and
`core` are the ones from above.

### Create and delete

```js
import { AppsV1Api } from "@kubernetes/client-node";

const apps = config.makeApiClient(AppsV1Api);
const labels = { app: "hello" };
await apps.createNamespacedDeployment({
  namespace: "default",
  body: {
    metadata: { name: "hello" },
    spec: {
      selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: { containers: [{ name: "web", image: "nginx:alpine" }] } },
    },
  },
});
await apps.deleteNamespacedDeployment({ name: "hello", namespace: "default" });
```

### Watch

```js
import { Watch } from "@kubernetes/client-node";

const watch = await new Watch(config).watch("/api/v1/namespaces/default/pods", {},
  (type, pod) => console.log(type, pod.metadata.name), // ADDED, MODIFIED, DELETED
  (err) => console.log("the watch ended", err));
watch.abort(); // ends it
```

The client ends a watch after 30 seconds without an event. An informer connects again by
itself, so it is the better choice for a list that stays up to date:

```js
import { makeInformer } from "@kubernetes/client-node";

const informer = makeInformer(config, "/api/v1/namespaces/default/pods",
  () => core.listNamespacedPod({ namespace: "default" }));
informer.on("change", () => console.log(informer.list().map((pod) => pod.metadata.name)));
informer.on("error", (err) => console.error(err));
await informer.start();
```

### Logs, exec and port-forward

These write to streams of Node.js. Take `PassThrough` from `node/stream.js`:

```js
import { Exec, Log, PortForward } from "@kubernetes/client-node";
import { PassThrough } from "./node/stream.js";

const print = () => {
  const text = new TextDecoder();
  return new PassThrough().on("data", (bytes) => console.log(text.decode(bytes, { stream: true })));
};

// kubectl logs -f web -c nginx
const log = await new Log(config).log("default", "web", "nginx", print(), { follow: true });
log.abort();

// kubectl exec web -c nginx -- ls /
await new Exec(config).exec("default", "web", "nginx", ["ls", "/"], print(), print(), null, false,
  ({ status, message }) => console.log(status, message));

// a request to port 80 of the pod
const input = new PassThrough();
await new PortForward(config).portForward("default", "web", [80], print(), null, input);
input.write("GET / HTTP/1.0\r\n\r\n");
```

For HTTP, `cluster.fetch("http://...")` is simpler than a port-forward: see
[Requests and pages of the cluster](Embedding#requests-and-pages-of-the-cluster).

### What works

| Of the client | Works |
| --- | --- |
| API classes (`CoreV1Api`, `AppsV1Api`, ...) | yes |
| `Watch`, informers | yes |
| `Log` | yes |
| `Exec`, `Attach`, `PortForward` | yes |
| `Cp` | no, it copies from and to local files. `cluster.exec` with `stdin` writes a file in a pod |

## When it does not work

| Error | Reason |
| --- | --- |
| `useFetch(cluster.api.fetch) comes first` | a request before `useFetch`, or an old cache of Vite: `npx vite --force` |
| `useWebSocket(cluster.api.WebSocket) comes first` | the same for `Exec`, `Attach` and `PortForward` |
| `Buffer is not defined`, `process is not defined` | `inject` is missing in the settings of the bundler |
| `Could not resolve "node:..."`, or a module that was "externalized for browser compatibility" | `alias` is missing, or a newer version of the client uses one more module: add it to `node/bundler.mjs` |

An error of the API server is an `ApiException`: `code` is the HTTP status, and `body`
is the `Status` object as JSON.

```js
try {
  await core.readNamespacedPod({ name: "no", namespace: "default" });
} catch (err) {
  console.log(err.code, JSON.parse(err.body).message); // 404 pods "no" not found
}
```

## Another client

Every client that takes its own `fetch` works without the files and settings above: give
it `cluster.api.server` and `cluster.api.fetch`. [Embedding](Embedding#your-own-kubernetes-client)
describes `cluster.api` itself.
