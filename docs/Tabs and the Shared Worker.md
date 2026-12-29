# Tabs and the shared worker

Every tab is a node. The control plane runs in a shared worker
(`web/src/cluster.ts`, `k8s/tabernetes/tabs.go`) that all tabs of the page
share, and it lives as long as one of them is open: open a second tab, and it
joins as `tab-2`; close the first one, and the cluster keeps running.

```mermaid
flowchart TB
  subgraph sw["Shared worker"]
    cp["Control plane"]
    s1["Session of tab-1<br/>shell, kubectl, kubelet"]
    s2["Session of tab-2<br/>shell, kubectl, kubelet"]
  end
  subgraph t1["Tab 1"]
    x1["Terminal"]
    p1["Pod workers"]
    r1["WebRTC to nodes"]
  end
  subgraph t2["Tab 2"]
    x2["Terminal"]
    p2["Pod workers"]
    r2["WebRTC to nodes"]
  end
  x1 <-- MessagePort --> s1
  x2 <-- MessagePort --> s2
  s1 <--> p1
  s2 <--> p2
  cp <--> r1
  cp <--> r2
  s1 --> cp
  s2 --> cp
```

## Start

The first tab downloads and unpacks the binary and hands it to the worker
chunk by chunk (Safari cannot transfer a stream; a shared worker cannot start
the workers that unpack it), and the worker compiles it. See
[Loading the binary](Loading%20the%20Binary).

When the control plane fails or exits, the worker ends, so a reload boots a
new one even while other tabs are open. `logs` reads the log of the worker,
and its last lines once it has ended.

## Thin tabs

The tabs run no Go. The shell, kubectl and the kubelet of every tab run in the
worker too, in a session of the tab (`k8s/tabernetes/session.go`,
`web/src/bridge.ts`). A tab only shows the terminal and does the line editing;
the command lines, the keys of `vi` and the output go over one MessagePort per
tab, and so do the built-ins of the terminal (`join`, `proxy`, `vnc`, ...),
which the shell calls in the tab. So a tab that finds the worker running is at
the prompt at once, and it does not hold a Go heap of its own.

The files of `/root` are the same in all tabs; the working directory, the
jobs and the history are per tab.

A shared worker cannot start workers, so the VMs and the language models of
the pods of a tab run in workers of that tab: the worker asks the tab to start
one. The tab hands the worker of a pod a MessagePort, and from then on the two
talk to each other without the tab; the worker of a language model talks
through the tab.

## Closing a tab

A tab holds a Web Lock while it is open. The worker waits for that lock, so it
learns when a tab closes, ends its session (with its jobs, a
`kubectl port-forward &` too) and deletes its node. The worker renews the node
leases: timers of a hidden tab may fire only once a minute, those of the
worker do not slow down.

## WebRTC

WebRTC does not exist in workers, so the tabs hold the connections to a node
from `join`: every tab connects to every such node, and the data channels go
on to the worker over MessagePorts. See [Joining nodes](Joining%20Nodes).

## Without a shared worker

Without SharedWorker or Web Locks, the tab runs the control plane and its
session itself. `reboot` (and `cluster.reset()` of the npm package) then ends
both and boots a new cluster in the same page. `poweroff` and `shutdown --keep`
reload the page.
