# Add-ons

Operators, controllers and their webhooks run in the tab as in any cluster:
the control plane is the upstream one, and it reaches the pods and Services.
These have been tried with their official manifests, unchanged:

| Add-on | What was tried | Images from |
| --- | --- | --- |
| [ingress-nginx](https://github.com/kubernetes/ingress-nginx) 1.15 | Ingress with HTTP and HTTPS, its admission webhook | `registry.k8s.io` |
| [cert-manager](https://github.com/cert-manager/cert-manager) 1.22 | Certificate of a self-signed ClusterIssuer, used by an Ingress | `quay.io` |
| [CloudNativePG](https://github.com/cloudnative-pg/cloudnative-pg) 1.31 | PostgreSQL cluster with one instance on a PersistentVolumeClaim | `ghcr.io` |
| [Prometheus operator](https://github.com/prometheus-operator/prometheus-operator) 0.96 | Prometheus with a PodMonitor and a ServiceMonitor | `quay.io` |
| [metrics-server](https://github.com/kubernetes-sigs/metrics-server) | `kubectl top` and the HorizontalPodAutoscaler, see [Pods](Pods#kubectl-top-and-autoscaling) | Docker Hub |

Three things decide whether another one runs:

- Its images need a `linux/arm64` variant.
- The page needs a [mirror](Registry%20Mirrors) of the registry they come from.
- It must not need the host: `hostPath`, `hostNetwork` or a kernel module.
  A CNI plugin, a CSI driver or a log collector belongs on a
  [joined node](Joining%20Nodes).

A tab runs at most 8 pods. Open the page in a second tab for more.

## Manifests

`kubectl apply -f https://...` downloads with the `fetch()` of the browser, so
the server must allow other pages to read the file (CORS).
`raw.githubusercontent.com` does. The files of a GitHub release
(`github.com/.../releases/download/...`) and `kubernetes.io` do not. Many
projects have the same manifest in their repository. If not, as with
cert-manager, put a copy where CORS is allowed: a
[gist](https://gist.github.com) is enough, with the link of its button "Raw".

## An Ingress controller

```sh
kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.15.1/deploy/static/provider/cloud/deploy.yaml
kubectl -n ingress-nginx rollout status deployment/ingress-nginx-controller
kubectl create deployment web --image=nginx:alpine
kubectl expose deployment web --port=80
kubectl create ingress web --class=nginx --rule="web.example.com/*=web:80"
kubectl get ingress --watch
```

The Service of the controller is a
[LoadBalancer](Pod%20Network#loadbalancer-services-and-nodeports), and the
Ingress shows its address after up to a minute. Then:

```sh
curl -H "Host: web.example.com" 10.0.2.1
proxy http://web.example.com
```

`proxy` opens the host of the Ingress in a new browser tab, without a DNS name.

## A database

```sh
kubectl apply --server-side -f https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.31/releases/cnpg-1.31.0.yaml
kubectl -n cnpg-system rollout status deployment/cnpg-controller-manager
kubectl apply -f - <<EOF
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: {name: db}
spec: {instances: 1, storage: {size: 1Gi}}
EOF
kubectl get cluster db --watch
kubectl exec -it db-1 -- psql
```

The volume is in the storage of the browser, so the data is still there after a
reload.
