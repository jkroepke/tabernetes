# Home

Tabernetes is a real Kubernetes control plane in a browser tab.
kube-apiserver, kube-controller-manager, kube-scheduler and kubectl are
compiled with `GOOS=js GOARCH=wasm` into a single binary. The page at
[jkroepke.de/tabernetes](https://jkroepke.de/tabernetes/) boots it in a
terminal. Every tab is a node, pods run unmodified `linux/arm64` images on a
Linux kernel that is compiled to WebAssembly, and a real node can join with
Docker over WebRTC.

New to it? Type `tour` in the terminal: it walks through the cluster step by
step (nodes, a Deployment from Docker Hub, a Service with cluster DNS,
`kubectl exec` and `logs`, self-healing). Each step puts a plain `kubectl`
command on the prompt, and Enter runs it. At the end it offers to join a real
node with Docker.

## Start here

| Goal | Start with |
| --- | --- |
| Choose between Tabernetes, kind, a hosted lab and a cloud cluster | [When to use Tabernetes](When%20to%20Use%20Tabernetes) |
| Understand the design | [How it works](Architecture) |
| Know what does not work | [Limits](Limits) |
| Run images in the tab | [Pods in the tab](Pods) |
| Try an operator or an Ingress controller | [Add-ons](Add-ons) |
| Add a real machine to the cluster | [Joining nodes](Joining%20Nodes) |
| Put Tabernetes on your own page | [Embedding](Embedding) |
| Use the Kubernetes API from your page | [Kubernetes API](Kubernetes%20API) |
| Let pods pull images on your own page | [Backend](Backend), or without a server a [Cloudflare Worker](Cloudflare%20Worker) |
| Build or change Tabernetes | [Building](Building) |

## In the tab

- [Terminal](Terminal): the shell, kubectl, the built-in commands, `proxy`,
  `vnc` and `vi`.
- [Tabs and the shared worker](Tabs%20and%20the%20Shared%20Worker): one
  control plane for all tabs, every tab a node.
- [Persistence](Persistence): what survives a reload, `forget`, `poweroff`,
  `reboot` and hibernation.
- [Loading the binary](Loading%20the%20Binary): zstd frames, the Go heap
  snapshot and the cache.

## Pods

- [Pods in the tab](Pods): image pulls, the image store, the kernel, the
  VM as pod sandbox, volumes and probes.
- [The VM](The%20VM): Linux compiled to WebAssembly, the CPU for the programs of an image, which images run.
- [Pod network](Pod%20Network): pod to pod, Services, load balancers,
  cluster DNS and NetworkPolicies.
- [Outgoing connections](Outgoing%20Connections): how images and pods get out of the browser, and
  how to choose them.
- [Internet for pods](Internet%20for%20Pods): TCP, UDP and ping to the outside, and who
  can reach what with it.
- [Add-ons](Add-ons): an Ingress controller, operators and what else runs.
- [Backend](Backend): the optional server for images, joining and the internet, with a Compose file.
- [Cloudflare Worker](Cloudflare%20Worker): the images for a page without a server.
- [Registry mirrors](Registry%20Mirrors): how the images get into the browser, the limits of
  Docker Hub, and pods that start before their image is there.
- [Browser extension](Browser%20Extension): images without any server, for labs, and its protocol.
- [Language models](Language%20Models): `llm` on the GPU of a tab.

## Real nodes

- [Joining nodes](Joining%20Nodes): `join --docker`, `join --keep`, `join --remote`, `join --kubectl`,
  LAN, cloud and NAT.
- [Node container](Node%20Container): why the node needs no `--privileged`.

## Build and ship

- [Embedding](Embedding): the files of a release, the `data-*` attributes and
  the npm package.
- [Kubernetes API](Kubernetes%20API): requests of your page to the kube-apiserver,
  with `fetch`.
- [Building](Building): mise tasks, the patches of Kubernetes and its update.
- [Benchmarks](Benchmarks): compare the speed of pods in two builds.
- [Releasing](Releasing): the release pull request, the node image and npm.
