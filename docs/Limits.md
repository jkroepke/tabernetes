# Limits

- The control plane runs on one thread: the API server, the controllers, the
  scheduler and `kubectl` share one CPU core. The boot takes about 6 seconds.
- A reload keeps the cluster, but not the nodes and pods of the last visit
  (except the nodes of `join --keep`), and not what a pod wrote outside a
  PersistentVolumeClaim. Another tab sees a new file in `~` after its next
  reload.
- The kubelet of a tab is not the real one ([`join --here`](Joining%20Nodes#a-node-in-the-tab)
  runs the real one, slowly). It runs at most 8 pods per tab, and 4 on a
  phone or tablet that [joined](Joining%20Nodes#another-browser).
  Of the resources only the limits for memory and ephemeral storage count, and
  the whole cores of a CPU limit. Its volumes are ConfigMap, Secret, downwardAPI,
  projected, emptyDir, ephemeral, PersistentVolumeClaim (of the StorageClass
  `standard`, or a PersistentVolume with a `hostPath`),
  [images](Pods#images-as-volumes) and [`hostPath`](Pods#the-node-of-a-tab) with
  little in it. A pod that asks for another volume gets an `Unsupported` warning
  event and starts without it.
  `kubectl logs --previous` keeps the last run of each container.
- Pods in the tab run `linux/arm64` images only, with one CPU core
  ([up to eight](Pods#the-vm) with a CPU limit) and at most 3.5 GiB of RAM. The
  kernel runs at full speed, but the programs of the image run on an emulated
  CPU: nginx starts in well under a second, a database in half a minute, and a
  large Java server takes minutes.
- Pods in the tab need Chrome 137, Firefox 153 or Safari 27, or newer
  (JavaScript Promise Integration). In an older browser the control plane, the
  terminal and joined nodes work, and a pod says what it needs.
- A private window has little room for images: Chrome gives it 5 to 7 % of the
  memory of your computer. A pod whose image does not fit says `no space left on
  device`.
- The pods of a node with Docker (`join --docker`) and those in browsers reach each
  other only with a node image of the same release as the page, or a newer one
  ([Pod network](Pod%20Network#a-node-with-docker)). With an older one, pods in browsers reach
  them with TCP only, and not the other way round.
- Pods in the tab reach the outside only with HTTP on port 80, unless the page
  has a [gateway](Internet%20for%20Pods) or a Docker node is connected.
- The address of a LoadBalancer Service and the node ports exist inside the
  cluster only, not in the network of your computer. The browser gets there
  with the link in the status line or [`proxy`](Terminal#proxy-and-vnc).
- `kubectl exec`, `logs` and `port-forward` to a joined node go through the
  WebRTC tunnel to its kubelet.
- A pod on a joined node does not reach the kubelets of the tabs, so
  metrics-server has to run in a tab to see every node
  ([kubectl top](Pods#kubectl-top-and-autoscaling)).
- Pods on nodes with Docker reach each other only when the nodes are on the same
  Docker network. flannel sends their packets from container to container,
  not through the browser.
- WebRTC needs a port forward or TURN when both sides sit behind NAT, and
  there is no public TURN server. The [backend](Backend#turn-server) can be one. See [Joining nodes](Joining%20Nodes#where-the-node-runs).
