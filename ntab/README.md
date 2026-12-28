# ntab: a node in a tab

A real Kubernetes node in your browser tab: the [node image](../node) with its kubelet, containerd, kube-proxy and
flannel boots in one larger Linux VM. It is slower than the pods of a tab, and there to look at how a real
node works.

This folder is the JavaScript around that VM: how the node starts, its network, its images, and the shell that you
can open on it. It uses [`ctab/`](../ctab), the runtime for pods in a tab, and the VM in [`vm/`](../vm).

## Try it

Open <https://jkroepke.de/tabernetes/> and type in its terminal:

```sh
join --here
kubectl get nodes -o wide
```

## More to read

- [Joining nodes](../docs/Joining%20Nodes.md): this node, and the other ways to join.
- [AGENTS.md of `node/`](../node/AGENTS.md) and [of `vm/`](../vm/AGENTS.md): the design, for those who change the
  code.
