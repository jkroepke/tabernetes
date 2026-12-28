# k8s: the control plane that runs in a browser tab

This folder makes the one binary of Tabernetes: the real kube-apiserver, kube-controller-manager and
kube-scheduler, `kubectl`, helm and a shell, compiled to WebAssembly. It is Kubernetes from the official source
code, not a copy of its API. A few patches make it start fast in a browser, and an etcd that lives in the memory
of the tab stands in for a real one.

Every tab is also a node of the cluster. Its kubelet is in here too.

## Try it

Open <https://jkroepke.de/tabernetes/> and wait for the prompt, about 5 seconds:

```sh
kubectl get --raw /version
kubectl run web --image=nginx
kubectl get pods -o wide
```

To build the binary yourself, run `mise run wasm`. It clones Kubernetes, patches it, and takes about 4 minutes.
`mise run test` runs the tests.

## More to read

- [Architecture](../docs/Architecture.md): what runs where.
- [Limits](../docs/Limits.md): what differs from a cluster on servers.
- [Pods](../docs/Pods.md) and [Pod network](../docs/Pod%20Network.md): how a tab runs containers.
- [Loading the binary](../docs/Loading%20the%20Binary.md): how 260 MB of code start in seconds.
- [AGENTS.md](AGENTS.md): the design, for those who change the code.
- [BENCH.md](BENCH.md): what was measured, and how.
