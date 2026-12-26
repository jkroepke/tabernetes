# Add-ons

Operators, controllers and their webhooks run in the tab as in any cluster:
the control plane is the upstream one, and it reaches the pods and Services.
These have been tried with their official manifests, unchanged:

| Add-on | What was tried | Images from |
| --- | --- | --- |
| [Traefik](https://github.com/traefik/traefik) 3.8 | Ingress and Gateway API with HTTP | Docker Hub |
| [Envoy Gateway](https://github.com/envoyproxy/gateway) 1.10 | Gateway API with HTTP | Docker Hub |
| [cert-manager](https://github.com/cert-manager/cert-manager) 1.22 | Certificate of a self-signed ClusterIssuer | `quay.io` |
| [CloudNativePG](https://github.com/cloudnative-pg/cloudnative-pg) 1.31 | PostgreSQL cluster with one instance on a PersistentVolumeClaim | `ghcr.io` |
| [Prometheus operator](https://github.com/prometheus-operator/prometheus-operator) 0.96 | Prometheus with a PodMonitor and a ServiceMonitor | `quay.io` |
| [metrics-server](https://github.com/kubernetes-sigs/metrics-server) | `kubectl top` and the HorizontalPodAutoscaler, see [Pods](Pods#kubectl-top-and-autoscaling) | Docker Hub |

Three things decide whether another one runs:

- Its images need a `linux/arm64` variant.
- The page needs a [mirror](Registry%20Mirrors) of the registry they come from.
- It must not need more of the host than a tab has: each pod is a VM of its
  own ([The node of a tab](Pods#the-node-of-a-tab)). A CNI plugin, a CSI
  driver or a log collector belongs on a [joined node](Joining%20Nodes).

A tab runs at most 8 pods. Open the page in a second tab for more.

## Manifests

`kubectl apply -f https://...` downloads with the `fetch()` of the browser, so
the server must allow other pages to read the file (CORS).
`raw.githubusercontent.com` does, and the examples of the Kubernetes
documentation (`https://k8s.io/examples/...`) come from there too. The files of
a GitHub release (`github.com/.../releases/download/...`) do not. Many
projects have the same manifest in their repository. If not, as with
cert-manager and Envoy Gateway, download the file and
[drop it on the terminal](Terminal#files-of-your-computer):

```sh
kubectl apply -f cert-manager.yaml
```

## Charts

Traefik, cert-manager and podinfo have also been installed with
[helm](Terminal#helm):

```sh
helm install traefik traefik --repo https://traefik.github.io/charts -n traefik --create-namespace --wait
helm install cert-manager oci://quay.io/jetstack/charts/cert-manager -n cert-manager --create-namespace --set crds.enabled=true --wait
```

## An Ingress controller

```sh
kubectl apply -f https://raw.githubusercontent.com/traefik/traefik/v3.8/docs/content/reference/dynamic-configuration/kubernetes-crd-rbac.yml
kubectl apply -f - <<EOF
apiVersion: v1
kind: ServiceAccount
metadata: {name: traefik-ingress-controller}
---
apiVersion: networking.k8s.io/v1
kind: IngressClass
metadata: {name: traefik}
spec: {controller: traefik.io/ingress-controller}
---
apiVersion: v1
kind: Service
metadata: {name: traefik}
spec:
  type: LoadBalancer
  selector: {app: traefik}
  ports: [{port: 80}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: traefik}
spec:
  selector: {matchLabels: {app: traefik}}
  template:
    metadata: {labels: {app: traefik}}
    spec:
      serviceAccountName: traefik-ingress-controller
      containers:
      - name: traefik
        image: traefik:v3.8
        args:
        - --entryPoints.web.address=:80
        - --providers.kubernetesingress
        - --providers.kubernetesingress.ingressendpoint.publishedservice=default/traefik
EOF
kubectl create deployment web --image=nginx:alpine
kubectl expose deployment web --port=80
kubectl create ingress web --class=traefik --rule="web.example.com/*=web:80"
kubectl get ingress --watch
```

The Service of the controller is a
[LoadBalancer](Pod%20Network#loadbalancer-services-and-nodeports), and the
Ingress shows its address after a few seconds. Then:

```sh
curl -H "Host: web.example.com" 10.0.2.1
proxy http://web.example.com
```

`proxy` opens the host of the Ingress in a new browser tab, without a DNS name.

## The Gateway API

[Envoy Gateway](https://gateway.envoyproxy.io) with its official manifest, which
has the Gateway API in it. Download
[`install.yaml`](https://github.com/envoyproxy/gateway/releases/download/v1.10.1/install.yaml),
[drop it on the terminal](Terminal#files-of-your-computer), and then:

```sh
kubectl apply --server-side -f install.yaml
kubectl -n envoy-gateway-system rollout status deployment/envoy-gateway
```

A GatewayClass, a Gateway and a route to the Service `web`:

```sh
kubectl create deployment web --image=nginx:alpine
kubectl expose deployment web --port=80
kubectl apply -f - <<EOF
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata: {name: envoy}
spec: {controllerName: gateway.envoyproxy.io/gatewayclass-controller}
---
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: {name: demo}
spec:
  gatewayClassName: envoy
  listeners: [{name: http, port: 80, protocol: HTTP}]
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: {name: web}
spec:
  parentRefs: [{name: demo}]
  hostnames: [web.example.com]
  rules: [{backendRefs: [{name: web, port: 80}]}]
EOF
kubectl wait gateway/demo --for=condition=Programmed --timeout=2m
proxy http://web.example.com
```

The controller starts an Envoy and a LoadBalancer Service for the Gateway in
the namespace `envoy-gateway-system`. The Gateway is programmed when that Envoy
is ready.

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
