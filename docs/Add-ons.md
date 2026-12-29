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
| [kube-prometheus-stack](https://github.com/prometheus-community/helm-charts) 82 | [Prometheus, Alertmanager and the dashboards of Grafana](#prometheus-and-grafana) with the pods of the tab | `quay.io`, `registry.k8s.io`, `ghcr.io`, Docker Hub |
| [Argo CD](https://github.com/argoproj/argo-cd) 3.6 | [An application from a Git server in the cluster](#gitops) | `quay.io`, `ghcr.io`, Docker Hub |
| [Flux](https://github.com/fluxcd/flux2) 2 | GitRepository and Kustomization from a Git server in the cluster | `ghcr.io` |
| [Argo Workflows](https://github.com/argoproj/argo-workflows) 4.1 | Quick start, a workflow with two steps | `quay.io`, Docker Hub |
| [Tekton](https://github.com/tektoncd/pipeline) 1.6 | Pipeline with two tasks and a workspace, with [two settings](#tekton) | `ghcr.io` |
| [Headlamp](https://github.com/kubernetes-sigs/headlamp) | [The web UI](#web-uis) with the pods of the cluster | `ghcr.io` |
| [Grafana](https://github.com/grafana/grafana) | [The web UI](#web-uis), user and password `admin` | Docker Hub |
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
documentation (`https://k8s.io/examples/...`) come from there too.

The files of a GitHub release do not allow it. They work if the page has a
[backend](Backend#files-of-github), which gets them:

```sh
kubectl apply -f https://github.com/cert-manager/cert-manager/releases/download/v1.22.0/cert-manager.yaml
```

Without a backend, take the same manifest from the repository of the project, or
download the file and [drop it on the terminal](Terminal#files-of-your-computer).

A directory of a GitHub repository works without a backend, with kustomize or
with [`git clone`](Terminal#tools):

```sh
kubectl apply --server-side -k "github.com/kubernetes-sigs/gateway-api/config/crd?ref=v1.7.1"
git clone https://github.com/argoproj/argocd-example-apps
kubectl apply -f argocd-example-apps/guestbook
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
has the Gateway API in it. The page needs a [backend](Backend#files-of-github) for this link; without one, download the file and
[drop it on the terminal](Terminal#files-of-your-computer):

```sh
kubectl apply --server-side -f https://github.com/envoyproxy/gateway/releases/download/v1.10.1/install.yaml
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

## GitOps

Pods have no HTTPS to the outside ([Pod network](Pod%20Network)), so Argo CD
and Flux cannot read a repository on GitHub. A Git server in the cluster works,
here [Gitea](https://github.com/go-gitea/gitea) with the repository `joe/apps`:

```sh
kubectl create deployment gitea --image=gitea/gitea:1.24-rootless --port=3000
kubectl set env deployment/gitea GITEA__security__INSTALL_LOCK=true GITEA__database__DB_TYPE=sqlite3 GITEA__server__ROOT_URL=http://gitea.default/ GITEA__oauth2__JWT_SIGNING_ALGORITHM=HS256
kubectl expose deployment gitea --port=80 --target-port=3000
API=http://$(kubectl get service gitea -o jsonpath='{.spec.clusterIP}')/api/v1
PASSWORD=$(openssl rand -hex 8)
until curl -sf $API/version; do sleep 1; done
kubectl exec deployment/gitea -- gitea admin user create --username joe --password $PASSWORD --email joe@example.com --admin --must-change-password=false
curl -s -u "joe:$PASSWORD" --json '{"name": "apps", "auto_init": true}' $API/user/repos | jq -r .clone_url
kubectl create deployment web --image=nginx:alpine --dry-run=client -o yaml > web.yaml
curl -s -u "joe:$PASSWORD" --json "{\"message\": \"web\", \"content\": \"$(base64 -w0 web.yaml)\"}" $API/repos/joe/apps/contents/web/web.yaml | jq -r .content.path
```

Argo CD deploys it. A tab has room for 8 pods, so this leaves out two parts of
Argo CD that the example does not need:

```sh
kubectl create namespace argocd
kubectl apply -n argocd --server-side -f https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.7/manifests/install.yaml
kubectl scale -n argocd deployment argocd-dex-server argocd-notifications-controller --replicas=0
kubectl rollout status -n argocd deployment argocd-server
kubectl apply -f - <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata: {name: web, namespace: argocd}
spec:
  project: default
  source: {repoURL: "http://gitea.default.svc.cluster.local/joe/apps.git", path: web, targetRevision: main}
  destination: {server: "https://kubernetes.default.svc", namespace: default}
  syncPolicy: {automated: {prune: true, selfHeal: true}}
EOF
kubectl get application -n argocd --watch
```

## Web UIs

`proxy` opens the web UI of an add-on in a new browser tab
([Terminal](Terminal#proxy-and-vnc)). Headlamp shows the whole cluster:

```sh
kubectl apply -f https://raw.githubusercontent.com/kubernetes-sigs/headlamp/main/kubernetes-headlamp.yaml
kubectl rollout status -n kube-system deployment headlamp
kubectl create serviceaccount -n kube-system headlamp-admin
kubectl create clusterrolebinding headlamp-admin --serviceaccount=kube-system:headlamp-admin --clusterrole=cluster-admin
kubectl create token -n kube-system headlamp-admin
proxy headlamp.kube-system
```

Paste the token there. Argo CD wants the user `admin` and
the password that the first command prints:

```sh
kubectl get secret -n argocd argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d
proxy argocd-server.argocd
```

Another application takes a Service and its port, here Grafana. It needs about
half a minute for its first start:

```sh
kubectl create deployment grafana --image=grafana/grafana --port=3000
kubectl expose deployment grafana
proxy grafana
```

## Prometheus and Grafana

The chart of the Prometheus community runs with its own values:

```sh
helm install kps oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack -n monitoring --create-namespace
kubectl rollout status -n monitoring deployment kps-grafana
kubectl get secret -n monitoring kps-grafana -o jsonpath='{.data.admin-password}' | base64 -d
proxy kps-grafana.monitoring
```

Grafana takes the user `admin` and the password that the third command prints. It
is ready after about two minutes, and the dashboards have data one or two
minutes later. The six pods need about 4 GB of memory, so close other tabs on a
small computer.

## Tekton

The pods of a pipeline share a workspace, and Tekton puts a helper pod with the
same volume beside them. A volume in a tab belongs to
[one pod at a time](Pods#persistentvolumeclaims), so turn that helper off. The
image of its shell comes from a registry without a mirror here, any other shell
does as well:

```sh
kubectl patch configmap feature-flags -n tekton-pipelines -p '{"data": {"coschedule": "disabled"}}'
kubectl get deployment tekton-pipelines-controller -n tekton-pipelines -o yaml | sed 's|cgr.dev/chainguard/busybox@sha256:[0-9a-f]*|docker.io/library/busybox:1.37|' | kubectl replace -f -
```
