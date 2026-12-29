# When to use Tabernetes

Tabernetes is for learning, demos and labs: a cluster that is there when somebody opens a page, with nothing to install,
no account and no server behind it that runs the pods. It is not for production, and it is slower than a cluster that runs directly
on a computer. If you have Docker and want speed, take kind or minikube.

## Which one fits

| You want to | Take |
| --- | --- |
| Try `kubectl`, a manifest or an operator without installing anything | Tabernetes |
| Offer a free lab or live examples in your docs, without paying for the clusters of your visitors | Tabernetes ([Embedding](Embedding)) |
| Teach a class on computers where nobody may install Docker | Tabernetes |
| Develop and test your own images, on your computer or in CI | kind or minikube |
| Run heavy images, or images that exist only for amd64 | kind or minikube on a computer that fits, or a cloud cluster |
| Practise `kubeadm`, an etcd backup or repairing a control plane | a hosted lab with real machines, such as Killercoda |
| Run something for other people, or that has to stay up | a cloud cluster |

## Side by side

| | Tabernetes | [kind](https://kind.sigs.k8s.io/), [minikube](https://minikube.sigs.k8s.io/) | Hosted lab ([Killercoda](https://killercoda.com/)) | Cloud cluster |
| --- | --- | --- | --- | --- |
| You need | a [current browser](Limits) | Docker, Podman or similar; minikube also runs in a VM | a browser and an account | an account with a payment method |
| It runs on | your computer, in the tab | your computer | machines of the provider | machines of the provider |
| It costs | nothing | nothing | free with limits, or a membership | the machines, and often a fee for the cluster |
| It stays | until you delete it; pods start again after a reload | until you delete it | one hour for free, four with a membership | until you delete it |
| Control plane | upstream Kubernetes, but no real etcd | upstream Kubernetes, set up by kubeadm | upstream Kubernetes, set up by kubeadm | run by the provider, you do not see it |
| Speed of pods | [several times slower](#how-fast-it-is) | native | the size of the machine | the size of the machine |

The facts about the others are from their own pages, in December 2026.

## What works

- **The Kubernetes API is the real one.** kube-apiserver, the controllers, the scheduler and `kubectl` are the upstream code. RBAC,
  CustomResourceDefinitions, webhooks, Helm charts and [operators](Add-ons) behave as you know them.
  Of the 467 conformance tests of Kubernetes 1.38, [462 pass](Building#conformance-tests).
- **Pods are real containers.** They run unmodified `linux/arm64` images on a Linux kernel, with
  [Services, DNS and NetworkPolicies](Pod%20Network), and [volumes](Pods#volumes) that survive a reload.
- **Nodes can join.** Another tab, [another browser or a machine with Docker](Joining%20Nodes) becomes a node. The pods on a
  machine with Docker run at native speed.

## What does not work

- **Work on the control plane itself.** It is one program in the browser. There is no `kubeadm`, no etcd to back up, and there are no static
  pods to repair. If you prepare for the CKA or CKS exam, practise the tasks for `kubectl` here and these ones somewhere else.
- **Seccomp, AppArmor and SELinux** for pods in the tab. The settings are accepted and have no effect.
- **Images without a `linux/arm64` variant.**
- **Large workloads.** A tab runs at most 8 pods, each with up to 3.5 GiB of memory. More tabs or nodes give you more.
- **Images and the internet without help.** Registries do not let a web page read their images. So a page needs a small
  [server](Backend), a [Cloudflare Worker](Cloudflare%20Worker), or the visitor a [browser extension](Browser%20Extension). For the
  internet beyond HTTP, pods need a [gateway](Internet%20for%20Pods).

[Limits](Limits) has the full list.

## How fast it is

The kernel of a pod runs as WebAssembly, but the programs of the image run on an emulated CPU. This is the same image in a pod of Tabernetes
v2.6.0 (Chrome 159) and in Docker, on the same Apple M4 with one CPU core each:

| | Docker | Tabernetes | |
| --- | --- | --- | --- |
| nginx answers after the start | 0.02 s | 0.2 s | 9 times as long |
| A new PostgreSQL database is ready | 0.7 s | 3.8 s | 5 times as long |
| WordPress shows its first page | 0.6 s | 2.8 s | 4 times as long |
| A small Java program is done | 0.07 s | 1.1 s | 15 times as long |
| nginx, requests per second | 40,000 | 6,400 | 6 times slower |
| Redis, `GET` per second | 171,000 | 141,000 | 1.2 times slower |
| PostgreSQL, reading transactions per second | 60,300 | 5,800 | 10 times slower |
| 7-Zip, compressing (MIPS) | 14,400 | 4,000 | 3.6 times slower |

The image was already there in both cases. For the starts, Docker has only the time of the program: `docker run` itself takes a
few hundred milliseconds more, so in practice the difference is smaller. An M4 is a fast computer: on an older one, both columns get slower.

For a lab this is enough, because
most pods wait for requests. For a build, a load test or a large Java server it is not. [Benchmarks](Benchmarks) explains the tests, and
[The VM](The%20VM#what-runs) says how long about 65 popular images need to start.
