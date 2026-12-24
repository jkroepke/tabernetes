# Third-party software

Tabernetes itself is under the MIT license ([LICENSE](LICENSE)). What it
ships also holds software of others under their own licenses: most of it is
permissive (Apache-2.0, MIT, BSD, ISC), the Linux kernel of the pods and
pasta in the node image are GPL-2.0, and noVNC is MPL-2.0.

The full license texts are in `THIRD-PARTY-LICENSES.txt`, next to the files
in the release tarball (`tabernetes.tar.gz`) and in `assets/` of the npm
package. The build writes it (`web/licenses.mjs`, `mise run web`) from the
license files of what it bundles, so it follows every version bump.

## Release tarball and npm package

| File | Contains | License | Source |
|------|----------|---------|--------|
| `tabernetes.wasm.zst` | Kubernetes (kube-apiserver, kube-controller-manager, kube-scheduler, kubectl) with the patches of `k8s/` | Apache-2.0 | [kubernetes/kubernetes](https://github.com/kubernetes/kubernetes) at `KUBERNETES_VERSION` of `mise.toml`, patched by `k8s/patch.go` |
| | Go modules that Kubernetes vendors (~110 linked) | Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, ISC | `vendor/` of that Kubernetes version |
| | [mvdan.cc/sh](https://github.com/mvdan/sh), the shell of the terminal | BSD-3-Clause | `MVDAN_SH_VERSION` of `mise.toml` |
| | Go runtime and standard library | BSD-3-Clause | [go.dev](https://go.dev/dl/), the Go version of `mise.toml` |
| `tabernetes.js` (page), `index.js` (npm), `cluster.js` | `wasm_exec.js` of Go | BSD-3-Clause | Go |
| | [xterm.js](https://github.com/xtermjs/xterm.js) and its fit, web links and WebGL addons | MIT | npm, versions in `web/package.json` |
| | [noVNC](https://github.com/novnc/noVNC) (`vnc`) | MPL-2.0 | npm package `@novnc/novnc`, unmodified, version in `web/package.json` |
| `gpuworker.js` | [WebLLM](https://github.com/mlc-ai/web-llm) with the TVM runtime, tokenizers and XGrammar that its package bundles | Apache-2.0 | npm package `@mlc-ai/web-llm` |
| | [loglevel](https://github.com/pimterry/loglevel), bundled in WebLLM | MIT | |
| `unzstd.js` | [zstddec](https://github.com/donmccurdy/zstddec) | MIT AND BSD-3-Clause | npm |
| `vmworker.js`, `v86.wasm` | [v86](https://github.com/copy/v86), the fork [jkroepke/v86](https://github.com/jkroepke/v86) | BSD-2-Clause | the commit of branch `dist` in `web/package.json`; the source is on `master` of the fork |
| | Berkeley SoftFloat 3e and the Zstandard decoder, inside `v86.wasm` | BSD-3-Clause | `lib/` of v86 |
| | [fzstd](https://github.com/101arrowz/fzstd) | MIT | npm |
| `vm/vmlinux` | Linux, the kernel of the pods | GPL-2.0 WITH Linux-syscall-note | [below](#linux-kernel-source) |
| `vmstate.bin` | the memory of the pod VM, booted: Linux and `vm/init` | GPL-2.0 (Linux), MIT (init) | [below](#linux-kernel-source) |
| `jit.bin` | WebAssembly that v86 compiled from the code of that Linux kernel | GPL-2.0 WITH Linux-syscall-note | [below](#linux-kernel-source); made by `web/jit.mjs` |
| `vm/init` | PID 1 of the pod VM (`vm/init/init.c`), statically linked with musl and compiler-rt of Zig | MIT | this repository; musl and compiler-rt come with the Zig version of `vm/Dockerfile` |

`vm/licenses/` holds the license of the kernel (`linux.txt`) and its version
(`linux-version.txt`).

## Linux kernel source

`vm/vmlinux`, the kernel in `vmstate.bin` and `jit.bin` are built from:

- upstream Linux at the tag of [gregkh/linux](https://github.com/gregkh/linux)
  (the stable tree of kernel.org) that `vm/Dockerfile` names, with its commit
  as the checksum; `vm/licenses/linux-version.txt` of a release names the
  same version;
- the changes of Tabernetes: `vm/kernel-patches/`, `vm/kernel.config` and
  `vm/kernel-order.txt`, applied and built by `vm/Dockerfile`.

All of it is in this repository at the tag of a release:
`https://github.com/jkroepke/tabernetes/tree/<tag>/vm`. `docker build
--output type=local,dest=out vm` builds the same kernel from it.

## Node image

`ghcr.io/jkroepke/tabernetes` (`node/Dockerfile`) is not in the tarball or
the npm package. It holds:

| Part | License | Source |
|------|---------|--------|
| the agent (`node/agent`) | MIT, its Go modules Apache-2.0, MIT, BSD | this repository, `node/agent/go.mod` |
| Debian trixie-slim and its packages | various, `/usr/share/doc/*/copyright` in the image | [Debian](https://sources.debian.org/) |
| kubelet, containerd, runc, CNI plugins, crictl | Apache-2.0 | their releases, versions in `node/Dockerfile` |
| [passt / pasta](https://passt.top/passt) | GPL-2.0-or-later | built from `PASST_COMMIT` of `node/Dockerfile`, unmodified |
| preloaded images: pause, kube-proxy, flannel, CoreDNS | Apache-2.0 | the images in `k8s/tabernetes/addons/`, each with its own license files |

## Downloaded at run time

Container images that pods pull and the models of `llm` (from Hugging Face)
are not part of Tabernetes; they come with their own licenses.
