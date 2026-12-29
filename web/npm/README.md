# @jkroepke/tabernetes

[![npm](https://img.shields.io/npm/v/@jkroepke/tabernetes)](https://www.npmjs.com/package/@jkroepke/tabernetes)

Kubernetes in your browser tab, for your page: a real Kubernetes control
plane (kube-apiserver, kube-controller-manager, kube-scheduler, kubectl)
compiled to WebAssembly, with a terminal. Pods run unmodified `linux/arm64`
images in the tab, on a Linux kernel that is compiled to WebAssembly, and
Docker nodes join over WebRTC. See it on
<https://jkroepke.de/tabernetes/> and read how it works in the
[repository](https://github.com/jkroepke/tabernetes).

> [!WARNING]
> The JavaScript API is experimental: it may change in a minor release. Until 2.4 the element of the
> terminal was the first argument, `createCluster(element, options)`; now it is the option `terminal`, also of `createNode`.
> `apply` rejects now when it fails. Until 2.6 it resolved with an `exitCode` that was not 0.

## Use

```sh
npm install @jkroepke/tabernetes
# the binary (~29 MB), the workers and the pod kernel, served by your page
npx tabernetes-assets public/tabernetes
```

```js
import { createCluster } from "@jkroepke/tabernetes";

const cluster = createCluster({
  terminal: document.getElementById("terminal"),
  assets: "/tabernetes/",
  // optional, see "Container images" below
  backend: "https://backend.example.com",
});
await cluster.ready;

await cluster.apply(`
apiVersion: v1
kind: ConfigMap
metadata:
  name: hello
data:
  greeting: hi
`);
const { output, exitCode } = await cluster.kubectl("get", "configmap", "hello", "-o", "json");
await cluster.type("kubectl get pods -A"); // runs in the terminal, as if typed
```

The element of `terminal` gets the terminal (xterm.js); give it a height. The style sheet
of the terminal (`xterm.css` of the assets) is added to the page, unless
`css: false`. The terminal works without the API: a visitor types `tour`,
`kubectl`, `join` and the rest of `help`.

Two commands are off until your page turns them on:

- `doom: true`: the command `doom` starts [KubeDoom](https://github.com/storax/kubedoom), a game in which every
  monster is a pod of the namespace `default`. Shooting one deletes the pod. It needs a real node (`join`).
- `llm: true`: the command `llm` runs a language model on the GPU of the visitor. It needs WebGPU, and
  downloads about 1 GB from huggingface.co the first time.

Leave `terminal` out if your page needs only the API. Nothing is on the page then, and all calls but `type` work:

```js
const cluster = createCluster({ assets: "/tabernetes/" });
await cluster.ready; // rejects with the reason if the cluster does not start
const pods = await cluster.get("pods", "-A");
```

`exec(commandLine)` runs a line of the shell of the cluster (a POSIX
shell with kubectl and small tools) without showing it and returns its output
and exit status. It waits for a command line that runs in the terminal. `output` is
what the terminal would show, `stdout` and `stderr` have the two apart, and `stdin` is
what the commands read:

```js
const { stdout, stderr } = await cluster.exec("kubectl exec -i web -- sh -c 'cat > /tmp/data'", { stdin: data });
```

A `signal` ends the command line, as in `fetch`. Without one, a command that hangs holds up the terminal and the next `exec`:

```js
await cluster.exec("kubectl logs -f web", { signal: AbortSignal.timeout(10_000) }); // rejects after 10 s
```

### Labs and tutorials

`apply` loads a scenario (YAML, several documents too, or an object), `wait` waits until an object is as
you want it, `get` reads the state, and `reset` starts over with an empty cluster.

```js
await cluster.apply(scenarioYAML); // rejects with the message of kubectl
await cluster.wait("deployment/web", "Available"); // a condition of its status

// ... the visitor fixes it in the terminal, which stays free ...
await cluster.wait("service/web", (svc) => svc.spec.selector.app === "web");
show("Solved!");

await cluster.reset(); // a new cluster, like the first visit (~5 s)
```

The object of `wait` need not exist yet, `"delete"` waits until it is gone, and the options are `namespace`
and `signal`. It has no time limit of its own: `signal: AbortSignal.timeout(60_000)` sets one.

`apply` and `get` reject with an error that also has `stdout`, `stderr` and `exitCode`. `exec` and `kubectl` resolve
with any `exitCode`.

### Your own commands

`addCommand` adds a command to the shell, written in JavaScript. The visitor types it in the terminal, with Tab, pipes and
Ctrl-C, and `exec` runs it too:

```js
const remove = cluster.addCommand("check", async (args, { write, ask, exec, signal }) => {
  const svc = await cluster.get("service", "web");
  if (svc.spec.selector.app !== "web") {
    write("Not yet: look at the selector of the Service.\n");
    return 1; // the exit status
  }
  await exec("kubectl get endpointslices"); // its output is a part of this command
  write("Solved!\n");
});
```

`ask` reads a line from the keyboard, `stdin` is the input of a pipe, `dir` the working directory, and `signal`
aborts on Ctrl-C. An error that the function throws is shown, with the exit status 1. The commands that the shell has itself, such
as `kubectl` and `ls`, come first. The option `builtins` takes commands by their names at the start.

### Events

`on` listens until you call the function that it returns:

```js
const off = cluster.on("nodes", (nodes) => draw(nodes));
```

| Event | What the listener gets |
| --- | --- |
| `nodes` | `cluster.nodes`, when one of them has changed |
| `busy` | `cluster.busy`: whether the terminal has no prompt |
| `stop` | `"shutdown"`, `"poweroff"` or `"reboot"`, also from another tab |
| `progress` | `{ loaded, total, cached }` of the download |

The options `onNodes`, `onBusy`, `onStop` and `onProgress` are the same from the start on.

### React, Vue and other components

`destroy` takes the cluster off the page: the terminal, the pods and nodes in this tab, and all listeners. The browser keeps the
cluster, as when the tab closes, and other tabs go on with it. You can call `createCluster` again at once:

```jsx
function Kubernetes() {
  const box = useRef(null);
  useEffect(() => {
    const cluster = createCluster({ terminal: box.current, assets: "/tabernetes/" });
    return () => { cluster.destroy(); };
  }, []);
  return <div ref={box} style={{ height: "70vh" }} />;
}
```

Within half a minute, the same cluster is back almost at once. After that its memory is free, and it starts as on
the next visit. To delete it, call `await cluster.shutdown({ purge: true })` before.

### Start over

`reset` deletes the cluster, the files in `~` and the images, like the
command `reboot`, and every tab of the page boots again. With
`sharedWorker: false` it is the cluster of this tab only.

### The Kubernetes API

`cluster.api.fetch` is `fetch` for the kube-apiserver. It adds the login of the admin:

```js
const res = await cluster.api.fetch("/api/v1/namespaces/default/pods");
const { items } = await res.json();
```

The answers stream, so a watch works, and an `AbortSignal` ends it.
`cluster.api.WebSocket` is the same for a WebSocket.
[Kubernetes API](https://github.com/jkroepke/tabernetes/wiki/Kubernetes-API) in the wiki
shows how to create, watch, read logs and run commands.

A request does not wait for the terminal, unlike `kubectl`, `get` and `apply`. To see
the cluster as another user, send the token of a ServiceAccount as `Authorization`.

### Requests and pages of the cluster

`cluster.fetch` is `fetch` for an address of the cluster: the host of an Ingress
or an HTTPRoute, the address of a Service, a pod or a node port, or
`http://localhost:<port>` of a `kubectl port-forward`. There is no CORS, and no
DNS name is needed:

```js
const res = await cluster.fetch("http://web.example.com/api", { method: "POST", body: "{}" });
console.log(res.status, await res.text());
```

The body streams, and an `AbortSignal` ends the request in the cluster. Certificates are
not checked. `cluster.WebSocket` is the `WebSocket` of the browser for the same addresses:

```js
const chat = new cluster.WebSocket("ws://web.example.com/chat");
chat.onmessage = ({ data }) => console.log(data);
```

`cluster.open` shows a page of the cluster in an iframe, for example for a browser
tab that you draw yourself. `onNavigate` is for the address bar:

```js
await cluster.open(iframe, "http://web.example.com", {
  onNavigate: (address) => { bar.value = address; },
});
```

What runs in a pod is not your code, so `open` always puts the iframe into a
sandbox:

- **By default** the page in the iframe shows its HTML, styles, images, links and
  forms, but runs no scripts. It comes from the origin of your page, where a script
  could read and change everything that your page can.
- **With the option `frames`** scripts run too, on another origin. We recommend this
  for real applications. Write three static files, and serve them there with HTTPS:

  ```sh
  npx tabernetes-assets --frames public-apps https://www.example.com # the origin of your page
  ```

  ```js
  createCluster({ terminal: element, assets: "/tabernetes/", frames: "https://apps.example.net/" });
  ```

  Use an origin with nothing else on it. A subdomain works, but its scripts can
  read cookies that you set for the whole domain without `HttpOnly`. All
  applications of the cluster share this origin. The `frame-src` of a CSP must
  allow it. For local tests, another port is another origin.

Do not set `sandbox` yourself. Without `allow-same-origin` the styles and scripts
of the page do not load, and with `allow-scripts` on the origin of your page the
sandbox protects nothing.

A visitor can add a real node with Docker, like with the command `join`:

```js
const node = await cluster.join();
show(node.command); // the docker run line, for the visitor to copy
await node.accept(line); // the "accept ..." line that the node prints; resolves once it is Ready
```

With `join({ keep: true })` there is nothing to paste back, and the node
stays in the cluster after a reload. Node and page find each other through
the relay of the backend or an ntfy server (option `relay`, end-to-end encrypted, `https://ntfy.sh`
without a backend):

```js
const node = await cluster.join({ keep: true });
show(node.command);
await node.ready;
await cluster.unjoin(node.name); // removes it again
```

The node can also run in the tab itself, like with `join --here`: the real
kubelet, containerd, kube-proxy and flannel in a Linux VM. `node: true` starts it
with the cluster, and `cluster.join({ here: true })` later:

```js
const cluster = createCluster({
  terminal: element,
  node: true,
  backend: "https://backend.example.com", // brings the node image, from ghcr.io
});
await cluster.ready; // the prompt
const node = await cluster.node;
await node.ready; // about 20 seconds after its image (~180 MB) is there
```

It takes about 1.5 GB of memory, up to 4 GB, in every tab of the page, and it
ends with its tab. It has up to four CPU cores if the
[page allows it](#what-the-page-needs), and up to eight with `node: { cpus: 8 }` or
`cluster.join({ here: true, cpus: 8 })`.

Another browser can be a node too, on a phone or a computer, like with `join --remote`.
It opens your page through a link or its QR code, and the page then calls `createNode` instead of `createCluster`:

```js
if (invited()) createNode(options); // the element of terminal asks the visitor
else createCluster(options);

const other = await cluster.join({ remote: true });
box.innerHTML = other.svg; // the QR code of other.url, for one browser
await other.ready; // "browser-1"
```

It runs only pods, and their kubelet stays in the browser of the cluster. With
`join({ remote: true, kubelet: "real" })` it runs a whole node, like `join({ here: true })`, for a
computer with up to 4 GB of memory to spare.

TypeScript types come with the package (`index.d.ts`), with every option.

## What the page needs

- **Same origin.** The assets must be served by the origin of the page: the
  control plane runs in a `SharedWorker`, so that every tab of the page is a
  node of one cluster. Bundlers can copy them, for example with
  `vite-plugin-static-copy` from `node_modules/@jkroepke/tabernetes/assets`.
- **One cluster per page at a time.** `createCluster` throws while there is one that is not [destroyed](#react-vue-and-other-components).
- **CSP.** WebAssembly needs `script-src 'wasm-unsafe-eval'`.
- **Storage.** The browser keeps the cluster, the files in `~` and the
  images for the next visit (IndexedDB, OPFS, Cache Storage). The command
  `forget` deletes them.
- **Optional:** `proxy <port>` and the links of the status line open a
  forwarded port or a LoadBalancer Service in a new tab through a service
  worker (`proxy-sw.js` of the assets, scope `<assets>/proxy/`).
- **Several CPU cores** for `node: true` and for pods with a CPU limit of 2 or
  more: Chrome or Edge, the same service worker, and a Content Security Policy
  that allows a frame of its own origin (`frame-src 'self'`). Else they have one.

## Container images

Pods of the tab nodes need Chrome 137, Firefox 153 or Safari 27, or newer. In
an older browser everything else works.

They pull `linux/arm64` images. Docker Hub and the other large registries
send no CORS headers, so the browser cannot read from them. The page needs a small
server that you run, the [backend](https://github.com/jkroepke/tabernetes/wiki/Backend):

```js
backend: "https://backend.example.com",
```

Pods then pull from Docker Hub, ghcr.io, quay.io and registry.k8s.io, and in Chrome they start
before their whole image is there. It is also the relay of `join`, in place of ntfy.sh. There is no default.

For nodes in other networks, `join` asks the STUN server of Google for the public address (option `stun`, `""` for
none). The option `turn` adds a TURN server for those without a direct way:

```js
stun: "stun:stun.example.com:3478",
turn: { urls: "turn:turn.example.com:3478", username: "user", credential: "password" },
```

A Docker node that joined the cluster gets images for the pods in the browser too, while it is connected. The option
`outgoing` has the connections in their order. This is the default:

```js
outgoing: { images: ["backend", "extension", "node"], pods: ["backend", "node"], git: ["backend"] },
```

When one does not give an image, the page asks the next one. You can add CORS proxies of your own, by the name of their
registry, or a `URL` object of a server with the paths of the backend:

```js
outgoing: {
  images: [{ "docker.io": "https://hub-mirror.example.com" }, new URL("https://mirror.example.com"), "extension", "node"],
},
```

The last one is always the registry itself,
which works only if it sends CORS headers and needs no login. A mirror may
have a login, `https://user:password@hub-mirror.example.com` (Basic auth). It
keeps bots away but is no secret, because everyone who can open the page can
read it. The mirror must answer the `OPTIONS` requests without the login, and
allow the header `Authorization` by name (`*` does not cover it). A `registry:3` in
proxy mode with a proxy in front that adds `Access-Control-Allow-Origin` for
GET and HEAD does it. Without any of them, a pod on a tab
node with an image of Docker Hub fails with `ErrImagePull` and the rest of the cluster works. Docker
nodes (`join`) pull as usual.

[Outgoing connections](https://github.com/jkroepke/tabernetes/wiki/Outgoing-Connections) has all of it.

A visitor with the [browser extension](https://github.com/jkroepke/tabernetes/wiki/Browser-Extension) needs no mirror and
no node for Docker Hub, gcr.io, ghcr.io, quay.io and registry.k8s.io. It is
`"extension"` in the list, and `findExtension()` tells you whether there is one:

```js
if (!(await findExtension())) showInstallHint();
await findExtension({ wait: true }); // installed, and allowed for this page
```

### Internet for the pods

Without more, a pod in the browser reaches only HTTP servers on port 80 that allow the page. With the token of a backend it opens any TCP connection, sends UDP and ping, and names have their real addresses:

```js
backend: { url: "https://backend.example.com", token: "..." },
```

Everyone who can open the page can read the token. [Internet for Pods](https://github.com/jkroepke/tabernetes/wiki/Internet-for-Pods) shows what limits it.

Without the token, a Docker node that joined the cluster (`join`) is the gateway of the pods while it is connected. `outgoing: { pods: [] }` turns that off.

## License

`MIT AND GPL-2.0-only`: Tabernetes itself is MIT, and the Linux kernel of the pods in `assets/vm/` is GPL-2.0-only. The package also ships third-party software under other, mostly permissive licenses: see `THIRD-PARTY.md` and `assets/THIRD-PARTY-LICENSES.txt`.
