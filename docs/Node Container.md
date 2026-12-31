# Node container

The node container runs a kubelet, containerd and runc, but it needs neither
`--privileged` nor extra capabilities. The printed `docker run` uses:

| Flag | Why |
| --- | --- |
| `--pull always` | `latest` of a local build changes; this fetches the current one instead of a cached old one |
| `--memory 2g --pids-limit 4096` | the node evicts and garbage collects almost never, so the limits keep a runaway pod from taking down the host |
| `--security-opt seccomp=unconfined` | Docker's profile allows a new user namespace only with `CAP_SYS_ADMIN` |
| `--security-opt systempaths=unconfined` | the kernel refuses a new `sysfs` and `cgroup2` mount while Docker masks parts of `/proc` and `/sys` |
| `--device /dev/net/tun` | pasta connects the node's network namespace through a tap device |
| `--security-opt apparmor=unconfined` | the `docker-default` AppArmor profile denies `mount` (Linux hosts with AppArmor) |

## Linux hosts

Ubuntu needs a setting that a container cannot change:

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

It does not let programs without a profile use a user namespace. The
container then ends with `user namespace: ... permission denied`. The
command allows it for all programs of the host until the next boot. Or use
[capabilities instead](#capabilities-instead).

The module `br_netfilter` is not needed: the pods of a node have no bridge
between them. Flannel does not know that and logs one warning,
`br_netfilter check failed`, where the module is missing.

[NetworkPolicies](Pod%20Network#networkpolicies) need the modules `nft_queue` and
`nfnetlink_queue`, which most distributions have and which the kernel loads by
itself. The kernel of Docker Desktop contains them. Without them the node works, but no
policy holds between its pods, and
`kubectl logs -n kube-system ds/kube-network-policies` repeats an error of
netlink.

## User namespace

Without `CAP_SYS_ADMIN`, the agent starts itself again in new user, mount,
network, cgroup, UTS and IPC namespaces (`agent/userns.go`). There it is root
with all capabilities, but only over these namespaces.

```mermaid
flowchart TB
  subgraph c["Docker container (no extra capabilities)"]
    agent0["tabernetes agent"]
    pasta["pasta"]
    subgraph ns["New user, mount, net, cgroup, UTS, IPC namespaces"]
      agent["agent (root in the namespaces)"]
      kubelet["kubelet<br/>KubeletInUserNamespace"]
      ctrd["containerd"]
      runc["runc (through the agent)"]
    end
  end
  agent0 -- "re-exec" --> agent
  pasta -- "tap device, NAT,<br/>WebRTC and VXLAN UDP port" --> ns
  agent --> kubelet --> ctrd --> runc
```

- uid and gid 0-65535 map to themselves, so files keep their owners.
- pasta copies the container's address into the new network namespace, NATs
  outgoing traffic and forwards the WebRTC UDP port. WebRTC, flannel and
  kube-proxy work as before.
- The DNS server of a Docker network that you created is on loopback, where the
  new network namespace does not reach it: pasta forwards DNS to it.
- pasta also forwards UDP 8472, the VXLAN port of flannel, so the pods of nodes
  on the same Docker network reach each other. VXLAN has no authentication:
  `docker run` does not publish the port, and the agent leaves it closed with
  `--network host` and on macvlan and ipvlan networks. Do not publish it
  yourself.
- The agent makes the TUN device `tabernetes0` in the new network namespace, for the packets between the pods here and those in
  browsers ([Pod network](Pod%20Network#a-node-with-docker)).
- A new `cgroup2` mount gives the kubelet a writable cgroup tree.
- The kubelet runs with the feature gate `KubeletInUserNamespace`.
  containerd runs with `restrict_oom_score_adj` and without AppArmor.
- Docker's `/sys` is read-only, and in a user namespace the kernel allows only
  read-only `sysfs` mounts. containerd calls runc through the agent
  (`agent/runc.go`), which marks the `sysfs` mounts of containers read-only.
- Pods with `hostPID: true`, also those of `kubectl debug node/...`, get the `/proc` of the
  node as a bind mount. A new `proc` mount is not allowed there, because Docker made the
  PID namespace outside of the user namespace. `agent/runc.go` does this, too.
- `/dev/kmsg` links to `/dev/null`, so the kubelet's OOM watcher starts. OOM
  kills still show up as `OOMKilled` in the pod status.

## Capabilities instead

An alternative that keeps Docker's seccomp profile: capabilities instead of a
user namespace.

```text
--cap-add SYS_ADMIN --cap-add NET_ADMIN --cap-add SYS_RESOURCE --cap-add SYS_PTRACE --security-opt apparmor=unconfined
```

Then the agent remounts `/sys/fs/cgroup` and `/proc/sys` read-write and calls
runc with `--no-new-keyring --no-pivot`, because the profile blocks `keyctl`
and `pivot_root`. `CAP_SYS_ADMIN` is close to root, though. `--privileged`
still works, too. Real isolation from the host needs rootless Docker or
Podman.

## Images of the node

The node image also brings the images that every join needs: pause,
kube-proxy, flannel, CoreDNS and kube-network-policies. The `images` stage of `node/Dockerfile` takes
the list from the addon manifests in `k8s/tabernetes/addons/` and the pause
image from containerd, so an update needs no extra step. The network plugin of flannel is a program in the node
image, and the pod of flannel only copies it. The agent serves them
to containerd from a read-only registry on 127.0.0.1
(`node/agent/imagemirror.go`); every other image comes from its registry as
before. That includes the images of the local-path-provisioner
([Volumes on the node](Joining%20Nodes#volumes-on-the-node)): only nodes in Docker need them, and a node in a
tab downloads all of the node image. Downloads from the registries stalled now and then on Docker Desktop,
and the join waited for the retries.
