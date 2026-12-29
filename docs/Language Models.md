# Language models

`llm [model]` deploys a language model to the GPU of a tab: it applies the
Deployment `llm` and returns, as `kubectl create deployment` would. The
scheduler prefers the tab that ran `llm`; when that tab closes, the pod moves
to another tab with WebGPU.

The command is off by default in a page that uses `createCluster`: the option
`llm: true` turns it on ([Embedding](Embedding)).

## The tab node

The tab node (`k8s/tabernetes/tabnode.go`) is not the upstream kubelet. It is
a small one in the Wasm, like a [Virtual Kubelet](https://virtual-kubelet.io/):
for the control plane it is a node, but there is no container runtime behind
it. It registers the node `tab-1` with:

- a lease and a status,
- the taint `tabernetes.dev/tab` with `PreferNoSchedule`, so a node from
  `join` comes first,
- the role `browser`, which keeps kube-proxy, flannel and CoreDNS away. For
  other pods it is a node with `kubernetes.io/os=linux`,
- the extended resource `tabernetes.dev/webgpu`.

It runs the pods bound to it and serves logs, exec and port-forward on
`100.80.1.1:10250` with the streaming code of the upstream kubelet
(`k8s.io/cri-streaming`). It runs at most 8 pods.

## WebLLM images

An image `huggingface.co/mlc-ai/<model>` is a [WebLLM](https://webllm.mlc.ai)
model ID (`k8s/tabernetes/webllm.go`). A worker (`web/src/gpuworker.ts`) loads
the weights from that repository on Hugging Face, which allows CORS, and keeps
them in the Cache Storage.

The download of the weights is the image pull, with the events of the kubelet
(`Pulling`, `Pulled` with the size, or `already present on machine` from the
cache, then `Created` and `Started`); a failed download is `ErrImagePull` and
`ImagePullBackOff`.

The pod serves the OpenAI chat API on port 8000, and
`kubectl exec deploy/llm -- chat [question]` answers on the terminal.

`llm` needs WebGPU (Chrome or Edge). Without `shader-f16` it takes the
`q4f32` variant of the default model, Qwen2.5 1.5B.
