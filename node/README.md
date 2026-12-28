# node: a real node for a cluster in a browser tab

Tabernetes runs Kubernetes in a browser tab. This folder makes the image of a real node that joins such a
cluster: with the kubelet, containerd, kube-proxy and flannel, as on a server. You can run it in two places:

- **With Docker**, on your computer or on a server. It connects to the tab over WebRTC and runs without
  `--privileged`. The pods in the tab reach the internet through it.
- **In the tab itself**: the same image boots in a small Linux VM in your browser. It is slower, and there to
  look at how a real node works.

## Try it

Open <https://jkroepke.de/tabernetes/> and type in its terminal:

```sh
join --docker   # prints a docker run command, and asks for the answer of the node
join --here     # starts the node in the tab
```

Then see your new node with `kubectl get nodes -o wide`.

To build the image yourself, run `mise run node-image`. It needs Docker.

## More to read

- [Joining nodes](../docs/Joining%20Nodes.md): all ways to join, and how a node comes back after a reload.
- [Node container](../docs/Node%20Container.md): the flags of `docker run`, and what a Linux host needs.
- [AGENTS.md](AGENTS.md): the design, for those who change the code.
- [BENCH.md](BENCH.md): what was measured, and how.
