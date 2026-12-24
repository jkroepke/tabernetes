# Embedding

## Files of a release

`dist/` (the `tabernetes.tar.gz` of a release) is everything a page needs:

| File | What |
| --- | --- |
| `tabernetes.wasm.zst` | the binary, concatenated zstd frames of 32 MiB |
| `tabernetes.js` | the terminal, an ES module |
| `unzstd.js`, `cluster.js`, `gpuworker.js`, `vmworker.js` | the workers |
| `v86.wasm`, `vm/{vmlinux,init}` | v86 and the VM that it boots for a pod |
| `wasm/{wasmvm.js,vmlinux.wasm,a64-cpu.wasm,init}` | experimental: the runtime for linux/arm64 pods, only loaded when the page asks for it |
| `jit.bin`, `vmstate.bin` | the JIT modules of the pod kernel and the saved state of a booted VM (only from a build with Docker) |
| `xterm.css` | the style of the terminal |
| `proxy-sw.js` | the service worker of `proxy <port>`, served as `/tabernetes-proxy/sw.js` |
| `THIRD-PARTY.md`, `THIRD-PARTY-LICENSES.txt`, `vm/licenses/`, `wasm/licenses/` | what of others the files hold, their licenses and where their source is (the pod kernels are GPL-2.0); keep them with the files |

The page passes their URLs to the terminal as `data-*` attributes of
`<div id="tabernetes">` (`web/src/index.js`); the shortcode
`layouts/_shortcodes/tabernetes.html` of the
[blog](https://github.com/jkroepke/blog) is the reference. The page also needs
`'wasm-unsafe-eval'` in the `script-src` of its CSP.

| Attribute | What |
| --- | --- |
| `data-wasm`, `data-size` | `tabernetes.wasm.zst` and the size of the unpacked binary (for the progress) |
| `data-worker`, `data-cluster`, `data-gpu-worker`, `data-vm-worker` | the workers |
| `data-vm-wasm`, `data-vm-kernel`, `data-vm-init` | v86 and the VM of the pods |
| `data-vm-jit`, `data-vm-state` | `jit.bin` and `vmstate.bin` (optional) |
| `data-registry` | the pull-through mirror of Docker Hub with CORS headers |
| `data-image` | the node image that `join` prints |
| `data-stun`, `data-relay` | the STUN server and the ntfy relay of `join --keep` |
| `data-hostname` | the hostname in the prompt |
| `data-pod-runtime`, `data-pod-vm`, `data-pod-kernel`, `data-pod-cpu`, `data-pod-init` | experimental: `wasm` and the files of `dist/wasm/` run linux/arm64 pods on a Linux compiled to WebAssembly, see [Pods](Pods#experimental-arm64-pods-on-a-webassembly-kernel) |

The element `#tabernetes-status` under it, if there is one, gets the status
line.

To try a local build on the blog, unpack `.build/tabernetes.tar.gz` into
`assets/tabernetes/` of the blog, copy `proxy-sw.js` to
`static/tabernetes-proxy/sw.js` and run `hugo server`.

## npm package

The package
[`@jkroepke/tabernetes`](https://www.npmjs.com/package/@jkroepke/tabernetes)
puts the terminal with its cluster into any page, with an API and TypeScript
types (`web/src/lib.js`, `web/npm/index.d.ts`; the readme of the package is
`web/npm/README.md`). The API is experimental.

```js
import { createCluster } from "@jkroepke/tabernetes";

const cluster = createCluster(document.getElementById("terminal"), {
  assets: "/tabernetes/", // npx tabernetes-assets public/tabernetes
  registry: "https://registry-mirror.example.com", // no default
});
await cluster.ready;
await cluster.apply(yaml);
const { output, exitCode } = await cluster.kubectl("get", "pods", "-o", "json");
```

`cluster.join()` is the command `join` for a page: it returns the `docker run`
line of a new node (`command`), takes the `accept ...` line of the node
(`accept`) and resolves once the node is Ready (`ready`). With `{ keep: true }`
the node answers through the relay, as with `join --keep`, and
`cluster.unjoin(name)` removes a node. See [Joining nodes](Joining-Nodes).

The package holds `dist/` without `tabernetes.js` as `assets/`; the page
serves them from its own origin (the control plane runs in a shared worker).
The bundle knows a hash of its assets and appends it to their URLs (`?v=`),
like the fingerprints of the blog.

There is no default registry mirror: the mirror of the blog sends CORS
headers only to the blog. Bring your own pull-through mirror of Docker Hub
with CORS headers (see [Pods in v86](Pods#images)).
