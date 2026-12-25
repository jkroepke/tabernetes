# Limits

- Wasm runs on one thread. The boot takes about 15 seconds. Everything shares
  one CPU core.
- A reload keeps the cluster, but not the nodes and pods of the last visit
  (except the nodes of `join --keep`), and not what a pod wrote outside a
  PersistentVolumeClaim. Another tab sees a new file in `~` after its next
  reload.
- The kubelet of a tab is not the real one ([`join --here`](Joining%20Nodes#a-node-in-the-tab)
  runs the real one, slowly). It runs at most 8 pods per tab.
  Of the resources only the limits count: the memory and ephemeral storage of
  the VM. Its volumes are ConfigMap, Secret, downwardAPI, projected, emptyDir
  and PersistentVolumeClaim (of the StorageClass `standard`); the files of the
  first ones are read once when the pod starts, so a change of a ConfigMap
  does not reach a running pod. A pod that asks for another volume gets an
  `Unsupported` warning event and starts without it. `kubectl logs
  --previous` keeps the last run of each container.
- Pods in the tab run `linux/arm64` images only, with one CPU and at most
  2 GiB of RAM. The kernel runs at full speed, but the programs of the image
  run on an emulated CPU: nginx starts in well under a second, a database in
  half a minute, and a large Java server takes minutes.
- Pods in the tab need Chrome 137, Firefox 153 or Safari 27, or newer
  (JavaScript Promise Integration). In an older browser the control plane, the
  terminal and joined nodes work, and a pod says what it needs.
- NodePorts and `sessionAffinity` are not there, and UDP works between the
  pods of the tabs, not between them and the pods of joined nodes. Pods reach
  the outside only with HTTP on port 80.
- `kubectl exec`, `logs` and `port-forward` to a joined node go through the
  WebRTC tunnel to its kubelet. The apiserver cannot reach pod or service IPs,
  so service proxy URLs do not work.
- Pods on joined nodes reach each other only when the nodes are on the same
  Docker network. flannel sends their packets from container to container,
  not through the browser.
- WebRTC needs a port forward or TURN when both sides sit behind NAT, and
  there is no TURN server. See [Joining nodes](Joining%20Nodes#where-the-node-runs).
