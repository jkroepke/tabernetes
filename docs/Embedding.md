# Embedding

## Files of a release

`dist/` (the `tabernetes.tar.gz` of a release) is everything a page needs:

| File | What |
| --- | --- |
| `tabernetes.wasm.zst` | the binary in zstd frames of 32 MiB, then the code that is loaded when it is needed |
| `tabernetes.js` | the terminal, an ES module |
| `unzstd.js`, `cluster.js`, `gpuworker.js`, `vmworker.js` | the workers |
| `vm/vmlinux.wasm.zst`, `vm/a64-cpu.wasm`, `vm/init` | the kernel of the pods, their CPU and PID 1 |
| `vm/vmlinux.wasm` | the same kernel without zstd, for a page that names it in `files.vmKernel` or `data-vm-kernel`. The other one is 18 % smaller than this one with gzip |
| `vm/node/vmlinux.wasm` | the larger kernel of `join --here` and of pods with several CPU cores, loaded only by them |
| `xterm.css` | the style of the terminal |
| `proxy-sw.js` | the service worker of `proxy <port>`, served as `/tabernetes-proxy/sw.js` |
| `proxy-frame.html`, `proxy-frame.js` | the page for the option `frames` of the npm package, on another origin |
| `THIRD-PARTY.md`, `THIRD-PARTY-LICENSES.txt`, `vm/licenses/` | what of others the files hold, their licenses and where their source is (the pod kernel is GPL-2.0); keep them with the files |

`tabernetes.js` exports `createCluster`, the same call as in the
[npm package](#npm-package), so a page needs no bundler:

```html
<div id="terminal" style="height: 70vh"></div>
<script type="module">
  import { createCluster } from "/tabernetes/tabernetes.js";

  const cluster = createCluster({
    terminal: document.getElementById("terminal"),
    assets: "/tabernetes/",
    backend: "https://backend.example.com",
  });
</script>
```

- `terminal` is the element for the terminal. Without it, the page has only the API and shows nothing
  itself. Until v2.4 the element was the first argument, `createCluster(element, options)`.
  `createNode` below always needs it.
- `files` has other URLs for single files, for example with a fingerprint in their
  names, and `size` is the size of `tabernetes.wasm.zst` in bytes, for the progress. Without
  `assets`, `files` must name all files, with `false` for those that you leave out.
- `links: true` takes the commands of a link that `share` made (`#run=...`).
- `runningCluster(options)` with the same options tells before `createCluster` whether another
  tab has booted the control plane: `null`, or `{ tabs }`. So a button can say "Join the
  cluster" instead of "Boot the cluster".
- `cluster.type(command)` runs a command in the terminal for a button of the page, and
  `cluster.busy` (the event `busy`) tells whether one runs there already.
- `doom: true` and `llm: true` turn on two commands of the terminal that are off by default:
  `doom` plays [KubeDoom](Terminal#proxy-and-vnc) against the pods of the namespace `default`, and
  `llm` runs a [language model](Language%20Models) on the GPU of the visitor. Until v2.6 both were always on.
- `status` is an element for the status line, and the event `nodes` has the nodes and their
  connections, for a page that draws them itself.

The page also needs `'wasm-unsafe-eval'` in the `script-src` of its CSP.

With a Content Security Policy, `git clone` in the terminal needs two hosts in
the `connect-src`: `https://api.github.com` for the list of the files and
`https://raw.githubusercontent.com` for their content. The servers of
[`outgoing.git`](Outgoing%20Connections#git) have to be there too.

`join --here` and pods with a [CPU limit](Pods#the-vm) of 2 or more get several
CPU cores only with `'self'` in the `frame-src` (or in the `default-src` without
one). The cores share memory, which a browser allows only in a cross-origin
isolated page. The terminal opens a small frame that is one,
`/tabernetes-proxy/isolated` of the service worker, so your page needs no headers
for it. This works in Chrome and Edge. If your page is cross-origin isolated
itself, no frame is needed. Without either, they have one core.

To try a local build on the blog, unpack `.build/tabernetes.tar.gz` into
`assets/tabernetes/` of the blog, copy `proxy-sw.js` to
`static/tabernetes-proxy/sw.js` and run `hugo server`.

## npm package

The package
[`@jkroepke/tabernetes`](https://www.npmjs.com/package/@jkroepke/tabernetes)
puts the terminal with its cluster into any page, with an API and TypeScript
types (`web/src/lib.ts`, `web/src/public.ts`; the readme of the package is
`web/npm/README.md`). The API is experimental.

```js
import { createCluster } from "@jkroepke/tabernetes";

const cluster = createCluster({
  terminal: document.getElementById("terminal"),
  assets: "/tabernetes/", // npx tabernetes-assets public/tabernetes
  backend: "https://backend.example.com", // no default, for the images of the pods
});
await cluster.ready;
await cluster.apply(yaml); // rejects when it fails, as get does
await cluster.wait("deployment/web", "Available"); // or a function: (web) => web.spec.replicas > 2
const { stdout, stderr, exitCode } = await cluster.kubectl("get", "pods", "-o", "json");
await cluster.exec("kubectl exec -i web -- sh", { stdin: script });
```

`output` of a result has stdout and stderr in one, as the terminal shows them. The option `signal` of `exec`
and `wait` ends them, for example `AbortSignal.timeout(60_000)`. `wait` watches the kube-apiserver, so the
terminal stays free.

`cluster.addCommand(name, async (args, { write, ask, exec, stdin, signal }) => { ... })` adds a command to the
shell, such as `check` for a lab. It can call the cluster, too.

`cluster.on("nodes" | "busy" | "stop" | "progress", listener)` returns the function that ends it.

`cluster.destroy()` takes the cluster off the page, for a component of React or Vue that goes, and `createCluster` works
again at once. The cluster is kept as when the tab closes. Without another tab, the control plane runs
on for half a minute and then gives its memory back.

`cluster.join()` is the command `join` for a page: it returns the `docker run`
line of a new node (`command`), takes the `accept ...` line of the node
(`accept`) and resolves once the node is Ready (`ready`). With `{ keep: true }`
the node answers through the relay, as with `join --keep`, and
`cluster.unjoin(name)` removes a node. See [Joining nodes](Joining%20Nodes).

Two computers in different networks find each other with a STUN server, and without a direct way only
through a TURN server. Both are options:

```js
createCluster({
  terminal: element,
  stun: "stun:stun.example.com:3478", // default: the one of Google; "" for none
  turn: { urls: "turn:turn.example.com:3478", username: "user", credential: "password" }, // default: none
});
```

Everyone who can open the page can read this login. `turn` can also be a URL that answers with
`{ "iceServers": [...] }` and a login that ends soon; the page asks it before each connection. The
[TURN server of the backend](Backend#turn-server) works like that, and with the option `backend` you need no `turn`.
A node in Docker gets the STUN server of the page with its command. Pass both options to `createNode` too.

`cluster.join({ here: true })` is `join --here`: a real node in the tab, without
Docker, with a `name` and `ready`. The option `node: true` of `createCluster`
starts one at the first prompt, and `cluster.node` is a promise of it. With
`cpus: 8` (`node: { cpus: 8 }`) it has up to eight CPU cores instead of four. Both need
a `backend`, or another [connection for the images](Outgoing%20Connections#images) of `ghcr.io`, and about 1.5 GB of memory in every tab.

`cluster.shell(name, element)` opens a shell on such a node in a terminal of its own, also while
the node is not Ready yet: `ps`, `crictl ps` and the logs in `/var/log` show how it starts.

`cluster.shutdown()` stops the cluster in every tab and keeps it for `cluster.start()` or the next
visit; `cluster.shutdown({ purge: true })` deletes the cluster, the files and the images too. The
event `stop` tells every tab of the page.

For a bar while the first visit downloads, the event `progress` (or the option `onProgress`) has
`{ loaded, total, cached }` in bytes for the control plane, and `join({ here: true, onProgress })`
gets `{ loaded, total }` for the node image.

For a bug report, `cluster.logs()` returns the logs of the control plane, also when the cluster
did not start, and `join({ here: true, verbose: true, log })` gives `log` all that the kubelet and
containerd of the node log.

`cluster.join({ remote: true })` is `join --remote`: it returns the link (`url`), its QR
code (`svg`), `ready` with the name of the node, and `close`. Another browser, on a phone or
a computer, opens the page of the cluster (or the option `joinPage`) with `#join=...` in
the address. With `kubelet: "real"` it runs a
[whole node](Joining%20Nodes#a-real-node-in-another-browser). The page must
call `createNode` there, with the same options:

```js
import { createCluster, createNode, invited } from "/tabernetes/tabernetes.js";

if (invited()) createNode(options); // the element of terminal asks the visitor
else createCluster(options);
```

`createNode` asks before it joins, because the cluster of somebody else then runs its
containers in your page. Their HTTP requests come from the origin of your page, so do not
offer this on a page whose origin knows its visitors by a cookie.

The package holds `dist/` without `tabernetes.js` as `assets/`; the page
serves them from its own origin (the control plane runs in a shared worker).
The bundle knows a hash of its assets and appends it to their URLs (`?v=`),
like the fingerprints of the blog.

`cluster.usage()` tells what the cluster uses in this tab, for a meter on your page:
`controlPlane`, `pods` and `nodes`, each with `cpu` in seconds, `memory` in bytes, and `received`
and `sent` (bytes of the network), and `storage`, what the browser stores on the disk for your
origin. The CPU time and
the bytes only grow, so the difference of two calls is the load between them. The memory
of a pod is that of its whole VM, so it is more than what `kubectl top` shows.

### Images, and the internet for the pods

A browser cannot read from Docker Hub, and it has no sockets. The option `backend` is the address of a small
server that you run for that:

```js
createCluster({
  terminal: element,
  assets: "/tabernetes/",
  backend: "https://backend.example.com", // or { url, token }
});
```

With it, the pods pull from Docker Hub, ghcr.io, quay.io and registry.k8s.io, and `join --keep` and
`join --remote` need no `ntfy.sh`. With a `token`, the pods get TCP, UDP, ping and DNS to the outside.
[Backend](Backend) shows how to run it and who can use it. The images can also come from a
[Cloudflare Worker](Cloudflare%20Worker), which needs no server. There is no default and no public one: without it, or a
mirror of your own, pods start only images that are present, until a Docker node is connected or the visitor has the
[browser extension](Browser%20Extension).

A connected [Docker node](Registry%20Mirrors#through-a-docker-node) works for both, too. The option `outgoing` says
which connections the images and the pods use, and in which order. It also takes CORS proxies of your own:

```js
outgoing: {
  images: [{ "docker.io": "https://hub-mirror.example.com" }, "backend", "extension", "node"],
  pods: ["backend", "node"],
},
```

[Outgoing connections](Outgoing%20Connections) has all of it. A mirror must have the `linux/arm64` variants of the images.

A mirror may have a login (Basic auth): `https://user:password@mirror.example.com`. It keeps bots away, but it is no secret:
everyone who can open the page can read it. The page sends it to that mirror
only, as the header `Authorization`. So the browser asks the mirror with
`OPTIONS` before every request that is new to it. The mirror must answer that
without the login, with these headers:

```text
Access-Control-Allow-Origin: https://your-page.example.com
Access-Control-Allow-Methods: GET, HEAD, OPTIONS
Access-Control-Allow-Headers: Authorization, Accept, Range
Access-Control-Max-Age: 86400
```

`*` as the allowed headers does not cover `Authorization`.

### The Kubernetes API

`cluster.api` sends requests of the page to the kube-apiserver of the cluster.
[Kubernetes API](Kubernetes%20API) shows how to list, create, watch, read logs and run
commands with it.

| | What |
| --- | --- |
| `cluster.api.fetch` | the `fetch` of the browser, for a path such as `/api/v1/pods` or a URL below `server` |
| `cluster.api.WebSocket` | the `WebSocket` of the browser for these URLs, for exec, attach and port-forward |
| `cluster.api.server` | `https://kubernetes.default.svc`, for code that needs a whole URL. Only `cluster.api` knows it |

The control plane adds the login, so the page gets no token to lose. The user is the
admin of the terminal. All code of the page can use `cluster.api`, like `cluster.exec`.
The pages of `cluster.open` cannot. `cluster.fetch` has no login for the kube-apiserver.

### Requests and pages of the cluster

`cluster.fetch("http://web.example.com/api")` sends a request to an address of
the cluster and returns a normal `Response`: everything that
[`proxy`](Terminal#proxy-and-vnc) opens, without a service worker and without
CORS. The body streams. `new cluster.WebSocket("ws://web.example.com/chat")` does the
same for a WebSocket. `cluster.open(iframe, "http://web.example.com")` shows the page in an iframe,
for a browser tab that the page draws itself; `onNavigate` tells it the address.

The iframe is always in a sandbox. The service worker of `proxy` serves only
frames of its own origin: in a sandbox without `allow-same-origin` the scripts,
styles and images of an application go to the network and not to the cluster. With
`allow-same-origin` and `allow-scripts`, a script of a pod can do all that the
page can. So there are two ways:

| | Sandbox | The page in the iframe |
| --- | --- | --- |
| Default | `allow-same-origin` without `allow-scripts` | HTML, styles, images, links and forms, no scripts |
| Option `frames` | `allow-same-origin allow-scripts` on another origin | everything, away from your page |

```mermaid
sequenceDiagram
  participant P as Your page
  participant F as proxy-frame.html (other origin)
  participant SW as Service worker (other origin)
  participant A as Application (iframe in it)

  P->>F: address and a MessagePort
  F->>A: open below the scope of the worker
  A->>SW: request
  SW->>F: request
  F->>P: request
  P-->>SW: response of the cluster
  SW-->>A: response
```

`npx tabernetes-assets --frames <dir> <origin of your page>` writes the three
files for the other origin (`proxy-frame.html`, `proxy-frame.js`,
`proxy-sw.js`). `proxy-frame.html` names the origins that may use it in
`data-parents`, because whoever embeds it decides which scripts run there.
Use an origin with nothing else on it.

Links to `/about` or to the host of the page itself stay in the cluster. An
application that builds other URLs from `location` shows that it lives below a path,
as with `proxy`. A link that a visitor opens in a new tab leaves the sandbox of the
iframe. Without `frames` the service worker therefore forbids scripts too, with a
`Content-Security-Policy: sandbox` in its answers.

## The `data-*` attributes

Before `tabernetes.js` had `createCluster`, a page passed the URLs as `data-*`
attributes of `<div id="tabernetes">`, and the cluster started as soon as the script ran. This
still works (`web/src/index.ts`), with `doom` and `llm` turned on, but use `createCluster` in a new page: the
attributes get no new options, and a later major version removes them.

| Attribute | What |
| --- | --- |
| `data-wasm`, `data-size` | `tabernetes.wasm.zst` and the size of the unpacked binary (for the progress) |
| `data-worker`, `data-cluster`, `data-gpu-worker`, `data-vm-worker` | the workers |
| `data-vm-kernel`, `data-vm-cpu`, `data-vm-init` | `vm/vmlinux.wasm`, `vm/a64-cpu.wasm` and `vm/init` |
| `data-vm-node-kernel` | `vm/node/vmlinux.wasm`, the kernel of `join --here` and of pods with several CPU cores |
| `data-registry` | the pull-through mirror of Docker Hub with CORS headers, or JSON with a mirror per registry: `{"docker.io": "https://...", "ghcr.io": "https://..."}`. A mirror can also be an object, `{"url": "https://...", "parts": "https://..."}`, with the index of a [backend](Backend) for a faster first pod. An index on another server than the mirror needs its login in its own URL. The `connect-src` of the CSP must allow them. `join --here` pulls the node image through the mirror of its registry (`ghcr.io`) |
| `data-image` | the node image that `join` prints |
| `data-stun`, `data-relay` | the STUN server and the ntfy relay of `join --keep` |
| `data-hostname` | the hostname in the prompt |

The element `#tabernetes-status`, if there is one, gets the status line.

## From 2.x to 3.0

The option [`outgoing`](Outgoing%20Connections) says how the images and the pods get out of the page. It replaces
`registry` and `gateway`, and `createCluster` throws an error for these. A page that has only `backend` needs no change.

| 2.x | 3.0 |
| --- | --- |
| `registry: "https://hub.example.com"` | `outgoing: { images: [{ "docker.io": "https://hub.example.com" }, "extension", "node"] }` |
| `registry: { "docker.io": "https://...", ... }` | `outgoing: { images: [{ "docker.io": "https://...", ... }, "extension", "node"] }` |
| the same beside a `backend` | `outgoing: { images: [{ "docker.io": "https://...", ... }, "backend", "extension", "node"] }` |
| `parts` of a mirror, the URL of its index | the index of the option `backend` |
| `gateway: { url: "wss://...", token }` | `outgoing: { pods: [{ url: "wss://...", token }] }` |
| `gateway: "wss://..."` | `outgoing: { pods: [new URL("wss://...")] }` |
| `gateway: false` | `outgoing: { pods: [] }` |

New is also that the page asks the next connection when a mirror fails: the browser extension, for example.
The method `apply` rejects now when `kubectl apply` fails.

## From 1.x to 2.0

The pods run on a Linux kernel of our own that is compiled to WebAssembly, no
longer in v86. This came with v1.30.0 and should have been 2.0.0 then. If you
come from v1.29 or earlier:

- **Images**: pods run `linux/arm64` images, no longer `linux/386` ones. Your
  mirror must have the `linux/arm64` variants. The images that a browser stored
  before are pulled again.
- **Browsers**: pods need Chrome 137, Firefox 153 or Safari 27, or newer. In an
  older browser the cluster and `kubectl` work, and its pods do not start.
- **Files**: `v86.wasm`, `vm/vmlinux`, `jit.bin` and `vmstate.bin` are gone. Serve
  `vm/vmlinux.wasm`, `vm/a64-cpu.wasm`, `vm/init` and, for `join --here`,
  `vm/node/vmlinux.wasm`.
- **Attributes**: `data-vm-wasm`, `data-vm-jit` and `data-vm-state` are gone,
  `data-vm-cpu` is new and required for pods, and `data-vm-kernel` is the URL of
  `vm/vmlinux.wasm`.
- **npm package**: `files` has no `vmWasm`, `vmJit` and `vmState` anymore, and
  `vmCPU` is new. If you copy the assets with `tabernetes-assets`, run it again.
