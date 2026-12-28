# ctab: containers in a tab

The container runtime of a browser tab. Each pod gets a small Linux VM in a worker of the page, and its
containers run in it, from the same images that your servers use. What crun or containerd is on a server, `ctab`
is in the tab: `kubectl get nodes -o wide` shows it as the runtime of the node.

This folder is the JavaScript around the VM: it pulls the images, lays out the volumes, connects the pods to each
other and to the internet, and tells the kubelet how they do. The VM itself is in [`vm/`](../vm).

## Try it

Open <https://jkroepke.de/tabernetes/> and type in its terminal:

```sh
kubectl run web --image nginx
kubectl exec -it web -- bash
```

## More to read

- [Pods](../docs/Pods.md): what a pod in a tab can do, and what it cannot.
- [Pod network](../docs/Pod%20Network.md): how pods reach each other and the outside.
- [AGENTS.md of `web/`](../web/AGENTS.md) and [of `vm/`](../vm/AGENTS.md): the design, for those who change the code.
