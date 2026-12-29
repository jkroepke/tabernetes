# Tabernetes

[![CI](https://github.com/jkroepke/tabernetes/actions/workflows/ci.yaml/badge.svg?branch=main)](https://github.com/jkroepke/tabernetes/actions/workflows/ci.yaml)
[![GitHub license](https://img.shields.io/github/license/jkroepke/tabernetes)](https://github.com/jkroepke/tabernetes/blob/main/LICENSE)
[![Current Release](https://img.shields.io/github/release/jkroepke/tabernetes.svg?logo=github)](https://github.com/jkroepke/tabernetes/releases/latest)
[![GitHub Repo stars](https://img.shields.io/github/stars/jkroepke/tabernetes?style=flat&logo=github)](https://github.com/jkroepke/tabernetes/stargazers)
[![GitHub all releases](https://img.shields.io/github/downloads/jkroepke/tabernetes/total?logo=github)](https://github.com/jkroepke/tabernetes/releases/latest)
[![ghcr.io Pulls](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fipitio.github.io%2Fbackage%2Fjkroepke%2Ftabernetes%2Ftabernetes.json&query=%24.downloads&logo=github&label=ghcr.io%20pulls)](https://github.com/jkroepke/tabernetes/pkgs/container/tabernetes)
[![npm](https://img.shields.io/npm/v/@jkroepke/tabernetes?logo=npm)](https://www.npmjs.com/package/@jkroepke/tabernetes)

A real Kubernetes control plane in a browser tab. kube-apiserver,
kube-controller-manager, kube-scheduler and kubectl are compiled with
`GOOS=js GOARCH=wasm` into a single binary. The page at
[jkroepke.de/tabernetes](https://jkroepke.de/tabernetes/) boots it in a terminal.
Every tab is a node, and pods run unmodified `linux/arm64` images from Docker
Hub on a Linux kernel that is compiled to WebAssembly. A real node can join
with Docker. The node talks to the browser over WebRTC.

Tabernetes started as a part of [my blog](https://github.com/jkroepke/blog)
(the history up to `jkroepke/blog#154` comes from there). This repository
builds it and publishes every version as a GitHub release; the blog downloads
a pinned release when it builds.

New to it? Type `tour` in the terminal: it walks through the cluster step by
step (nodes, a Deployment from Docker Hub, a Service with cluster DNS,
`kubectl exec` and `logs`, self-healing). Each step puts a plain `kubectl`
command on the prompt, and Enter runs it. At the end it offers to join a
real node with Docker.

Is it the right tool for you, or is kind, a hosted lab or a cloud cluster? See
[When to use Tabernetes](https://github.com/jkroepke/tabernetes/wiki/When-to-Use-Tabernetes).

## Use it in your page

[`@jkroepke/tabernetes`](https://www.npmjs.com/package/@jkroepke/tabernetes)
puts a cluster with its terminal into any page. The TypeScript API is
experimental.

```bash
npm install @jkroepke/tabernetes
npx tabernetes-assets public/tabernetes   # copy the binary, workers and pod kernel next to your page
```

```js
import { createCluster } from "@jkroepke/tabernetes";

const cluster = createCluster({
  terminal: document.getElementById("cluster"),
  assets: "/tabernetes/",
  backend: "https://backend.example.com", // a small server that you run, for the images of the pods
});
await cluster.ready;
await cluster.apply(yaml);
const pods = await cluster.get("pods");
```

The assets must come from the origin of the page. There is no default
registry: Docker Hub sends no CORS headers, so pods pull through a small server
that you run, the [backend](https://github.com/jkroepke/tabernetes/wiki/Backend). See [Embedding](https://github.com/jkroepke/tabernetes/wiki/Embedding)
for all options, `exec`, `kubectl`, `reset` and the CSP.

## How it works

```mermaid
flowchart LR
  subgraph tab["Browser tab"]
    term["Terminal"]
    pods["Pods: Linux in Wasm"]
  end
  subgraph worker["Shared worker: one Wasm binary"]
    kubectl["Shell and kubectl"]
    api["kube-apiserver"]
    ctrl["controller-manager, scheduler"]
    etcd[("etcd shim in memory")]
    tabnode["Tab kubelet"]
  end
  subgraph node["docker run tabernetes"]
    agent["agent"]
    kubelet["kubelet, kube-proxy, pods"]
  end
  term <--> kubectl --> api
  ctrl --> api --> etcd
  tabnode --> api
  tabnode <--> pods
  tab <== "WebRTC" ==> agent
  agent <--> kubelet
```

- The components talk to each other over the in-process network of Go's
  `js/wasm` port, without any change to their code.
- etcd is a small in-memory implementation of the etcd v3 API that
  kube-apiserver calls in-process.
- The terminal is a POSIX shell in Go ([mvdan.cc/sh](https://github.com/mvdan/sh))
  with kubectl and the usual tools (`grep`, `sed`, `jq`, ...) as functions.
- The control plane runs in a shared worker; every tab of the page joins it
  as a node.
- Every pod has its own Linux 7.3, compiled to WebAssembly
  ([`vm/`](vm)). Only the programs of the image are emulated,
  by an AArch64 CPU with a JIT compiler. Pods have Services, cluster DNS,
  NetworkPolicies and volumes in the storage of the browser.
- The cluster survives a reload.

## Documentation

The [wiki](https://github.com/jkroepke/tabernetes/wiki) explains the design
and its limits:

- [How it works](https://github.com/jkroepke/tabernetes/wiki/Architecture)
- [Terminal](https://github.com/jkroepke/tabernetes/wiki/Terminal),
  [tabs and the shared worker](https://github.com/jkroepke/tabernetes/wiki/Tabs-and-the-Shared-Worker),
  [persistence](https://github.com/jkroepke/tabernetes/wiki/Persistence)
- [Pods in the tab](https://github.com/jkroepke/tabernetes/wiki/Pods),
  [pod network](https://github.com/jkroepke/tabernetes/wiki/Pod-Network),
  [language models](https://github.com/jkroepke/tabernetes/wiki/Language-Models)
- [Joining nodes](https://github.com/jkroepke/tabernetes/wiki/Joining-Nodes),
  [node container](https://github.com/jkroepke/tabernetes/wiki/Node-Container)
- [Embedding and the npm package](https://github.com/jkroepke/tabernetes/wiki/Embedding)
- [Building](https://github.com/jkroepke/tabernetes/wiki/Building),
  [releasing](https://github.com/jkroepke/tabernetes/wiki/Releasing)
- [Limits](https://github.com/jkroepke/tabernetes/wiki/Limits)

The wiki is built from [`docs/`](docs); changes to it go through pull
requests like code.

## Build

The tasks live in `mise.toml`. mise installs Go and Node.js. The kernel and
the CPU of the pods need Docker.

```bash
mise run build       # everything into dist/
mise run test        # etcd shim tests, shell tests, go vet of the agent
mise run test-vm      # the kernel, the CPU and init of the pods
mise run lint        # ESLint, and tsc for the types
```

See [Building](https://github.com/jkroepke/tabernetes/wiki/Building) for the
other tasks, the patches of Kubernetes and how to update it.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Open Source Sponsors

Thanks to all sponsors!

* [@numberly](https://github.com/numberly) (15$) **monthly**
* [@hegawa](https://github.com/hegawa) (25$) onetime
* [@Zero-Down-Time](https://github.com/Zero-Down-Time) (25$) onetime
* [@k0ste](https://github.com/k0ste) (25$) onetime
* [@konstantin-kelemen](https://github.com/konstantin-kelemen) (25$) onetime

## Acknowledgements

Thanks to JetBrains IDEs for their support.

<table>
  <thead>
    <tr>
      <th><a href="https://www.jetbrains.com/?from=jkroepke">JetBrains IDEs</a></th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>
        <p align="center">
          <a href="https://www.jetbrains.com/?from=jkroepke">
            <picture>
              <source srcset="https://www.jetbrains.com/company/brand/img/logo_jb_dos_3.svg" media="(prefers-color-scheme: dark)">
              <img src="https://resources.jetbrains.com/storage/products/company/brand/logos/jetbrains.svg" alt="JetBrains logo" style="height: 50px">
            </picture>
          </a>
        </p>
      </td>
    </tr>
  </tbody>
</table>
