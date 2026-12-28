# Third-party software

Tabernetes itself is under the MIT license ([LICENSE](LICENSE)). What it
ships also holds software of others under their own licenses: most of it is
permissive (Apache-2.0, MIT, BSD, ISC), the Linux kernel of the pods and
pasta in the node image are GPL-2.0, and noVNC is MPL-2.0. The npm package
therefore has the license `MIT AND GPL-2.0-only`.

The full license texts are in `THIRD-PARTY-LICENSES.txt`, next to the files
in the release tarball (`tabernetes.tar.gz`) and in `assets/` of the npm
package. The build writes it (`web/licenses.mjs`, `mise run web`) from the
license files of what it bundles, so it follows every version bump.

## Release tarball and npm package

| File | Contains | License | Source |
| --- | --- | --- | --- |
| `tabernetes.wasm.zst` | Kubernetes (kube-apiserver, kube-controller-manager, kube-scheduler, kubectl) with the patches of `k8s/` | Apache-2.0 | [kubernetes/kubernetes](https://github.com/kubernetes/kubernetes) at `KUBERNETES_VERSION` of `mise.toml`, patched by `k8s/patch.go` |
| | Go modules that Kubernetes vendors (~110 linked) | Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, ISC | `vendor/` of that Kubernetes version |
| | [mvdan.cc/sh](https://github.com/mvdan/sh), the shell of the terminal | BSD-3-Clause | `MVDAN_SH_VERSION` of `mise.toml` |
| | [GoAWK](https://github.com/benhoyt/goawk), `awk` in the terminal | MIT | `GOAWK_VERSION` of `mise.toml` |
| | [gojq](https://github.com/itchyny/gojq), `jq` in the terminal, with [timefmt-go](https://github.com/itchyny/timefmt-go) | MIT | `GOJQ_VERSION` and `TIMEFMT_VERSION` of `mise.toml` |
| | [Helm](https://github.com/helm/helm), `helm` in the terminal, patched by `k8s/patch.go`, and the modules that it needs | Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause | `HELM_VERSION` of `mise.toml` |
| | Go runtime and standard library | BSD-3-Clause | [go.dev](https://go.dev/dl/), the Go version of `mise.toml` |
| `tabernetes.js` (page), `index.js` (npm), `cluster.js` | `wasm_exec.js` of Go | BSD-3-Clause | Go |
| | [xterm.js](https://github.com/xtermjs/xterm.js) and its fit, web links and WebGL addons | MIT | npm, versions in `web/package.json` |
| | [noVNC](https://github.com/novnc/noVNC) (`vnc`) | MPL-2.0 | npm package `@novnc/novnc`, unmodified, version in `web/package.json` |
| | [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (`join --remote`) | MIT | npm, version in `web/package.json` |
| `gpuworker.js` | [WebLLM](https://github.com/mlc-ai/web-llm) with the TVM runtime, tokenizers and XGrammar that its package bundles | Apache-2.0 | npm package `@mlc-ai/web-llm` |
| | [loglevel](https://github.com/pimterry/loglevel), bundled in WebLLM | MIT | |
| `unzstd.js`, `cluster.js`, `vmworker.js` | [zstddec](https://github.com/donmccurdy/zstddec) | MIT AND BSD-3-Clause | npm |
| `vmworker.js` | TCP/IP and HTTP of the pod network (`wasmkernel/host/tcpip.mjs`, `http.mjs`), made from the network adapter of [v86](https://github.com/copy/v86) | BSD-2-Clause | this repository |
| `vm/vmlinux.wasm`, `vm/node/vmlinux.wasm` | Linux compiled to WebAssembly, the kernel of the pods and the one of `join --here` | GPL-2.0 WITH Linux-syscall-note | [below](#linux-kernel-source) |
| `vm/a64-cpu.wasm` | the CPU of the pods (`wasmkernel/cpu`) with `core` and `compiler_builtins` of Rust | MIT | this repository; [rust-lang/rust](https://github.com/rust-lang/rust), the version of `wasmkernel/Dockerfile` |
| `vm/init` | PID 1 of the pod VM (`wasmkernel/init/init.c`), statically linked with musl and compiler-rt of Zig | MIT | this repository; musl and compiler-rt come with the Zig version of `wasmkernel/Dockerfile` |

`vm/licenses/` holds the license of the kernel (`linux.txt`) and its version
(`linux-version.txt`).

## Linux kernel source

`vm/vmlinux.wasm` and `vm/node/vmlinux.wasm` are Linux with the changes of
Tabernetes, built and released by [`jkroepke/linux`](https://github.com/jkroepke/linux). The
complete source is the tag of the release, which `vm/licenses/linux-version.txt`
names (without the `v`) and `wasmkernel/Dockerfile` pins:

- `https://github.com/jkroepke/linux/tree/<tag>`, or as an archive
  `https://github.com/jkroepke/linux/archive/refs/tags/<tag>.tar.gz`;
- it holds upstream Linux, the changes as commits, and in `tabernetes/` the
  configuration and the `Dockerfile` that builds it.

## Node image

`ghcr.io/jkroepke/tabernetes` (`node/Dockerfile`) is not in the tarball or
the npm package. It holds:

| Part | License | Source |
| --- | --- | --- |
| the agent (`node/agent`) | MIT, its Go modules Apache-2.0, MIT, BSD | this repository, `node/agent/go.mod` |
| Alpine Linux and its packages | various, `apk info --license <package>` in the image | [Alpine](https://gitlab.alpinelinux.org/alpine/aports) |
| kubelet, containerd, runc, CNI plugins, crictl | Apache-2.0 | their releases, versions in `node/Dockerfile` |
| [passt / pasta](https://passt.top/passt) | GPL-2.0-or-later | built from `PASST_COMMIT` of `node/Dockerfile`, unmodified |
| preloaded images: pause, kube-proxy, flannel, CoreDNS, kube-network-policies | Apache-2.0 | the images in `k8s/tabernetes/addons/`, each with its own license files |

## Downloaded at runtime

Container images that pods pull and the models of `llm` (from Hugging Face)
are not part of Tabernetes; they come with their own licenses.
