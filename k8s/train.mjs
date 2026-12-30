// node --allow-natives-syntax train.mjs <tabernetes.wasm> <wasm_exec.js> <web/src> <hot.txt> [<out>]
//
// Finds out which functions of the binary a visitor needs first, for
// split.mjs. It runs the binary of snapshot.mjs in Node.js like the page does.
// V8 compiles a function when it runs for the first time, so what it has
// compiled is what ran. The pods run nowhere: a stand-in for ctab/vm.ts
// answers as if they did.
//
// Without <out> it writes hot.txt: a first visit with the usual first commands
// and a few pods, and a return visit up to the prompt. Then come commands that
// fewer visitors type (LATER). The lists are first, later, and named: the
// functions whose name a first visit looks up, for example in go-restful: their
// tables must be there, even when they do not run. What was in the lists stays
// there: some functions run only when things happen in another order. So a
// function that the console of a page names ("loads part") can be added by hand.
//
// With <out>, as in every build, it runs only up to the first pod, and writes
// hot.txt with what it found on top. So code that is newer than hot.txt does not
// keep the prompt waiting.
//
// It need not find every function. What is missing works too, but whoever needs
// it waits a moment for a part of the rest of the code.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { ALWAYS, readHot, writeHot } from "./hot.mjs";
import { HEADER, custom, functionNames, name, readLEB, sLEB, section, sections, uLEB } from "./wasmbin.mjs";

const [wasmPath, wasmExecPath, web, hotPath, outPath] = process.argv.slice(2);
const POD = "nginx:alpine";
const MANIFEST = `
apiVersion: v1
kind: ConfigMap
metadata: {name: web}
data: {index.html: hello}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: web, labels: {app: web}}
spec:
  replicas: 2
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      containers:
      - name: web
        image: ${POD}
        ports: [{containerPort: 80}]
        env: [{name: GREETING, valueFrom: {configMapKeyRef: {name: web, key: index.html}}}]
        resources: {requests: {cpu: 100m, memory: 64Mi}, limits: {memory: 128Mi}}
        volumeMounts: [{name: html, mountPath: /usr/share/nginx/html}]
      volumes: [{name: html, configMap: {name: web}}]
---
apiVersion: v1
kind: Service
metadata: {name: web}
spec:
  selector: {app: web}
  ports: [{port: 80}]
`;
const QUICK = [
  "kubectl get nodes",
  `kubectl run nginx --image=${POD}`,
  "kubectl wait --for=condition=Ready pod/nginx --timeout=20s",
  "kubectl get pods",
];
const FIRST = [
  "kubectl get nodes",
  `kubectl run nginx --image=${POD}`,
  "kubectl get pods",
  "kubectl get pods -o wide",
  "kubectl get nodes -o wide",
  "kubectl get pods -A",
  "kubectl get all",
  "kubectl get events",
  "kubectl wait --for=condition=Ready pod/nginx --timeout=20s",
  "kubectl logs nginx",
  "kubectl describe pod nginx",
  "for i in 1 2; do sleep 0.01; done; if [ -n \"$HOME\" ]; then echo $((1 + 2)) > /tmp/x; fi; until [ -f /tmp/x ]; do :; done; rm /tmp/x",
  "f() { local x=${1:-b}; echo \"${x%.*} ${x#a} ${#x}\"; }; f a.b; i=0; while [ $i -lt 3 ]; do i=$((i + 1)); case $i in 1) continue;; 2|3) f $i;; *) break;; esac; done",
  "printf 'a b\\n' > /tmp/x; while read -r a b; do echo $b $a; done < /tmp/x; [[ $(cat /tmp/x) == a* && ! -d /tmp/x ]] && echo yes; test -s /tmp/x || exit 1; rm /tmp/x",
  "(cd /tmp && pwd) | cat; kubectl get pods > /tmp/x 2>&1 & wait",
  "ip=$(kubectl get pod nginx -o jsonpath='{.status.podIP}')",
  "wget -qO- $ip; curl -s $ip; ! wget -qO- $ip:81 2>/dev/null",
  "kubectl exec nginx -- ls /; echo hi | kubectl exec -i nginx -- cat; ! kubectl exec nginx -- false",
  "kubectl exec -it nginx -- sh",
  "kubectl run tmp -it --rm --restart=Never --image=busybox -- sh",
  "kubectl logs -f nginx & sleep 0.5; kill %1",
  "kubectl get pod nginx -o yaml",
  "kubectl get pod nginx -o json | jq .status.phase",
  `cat > web.yaml <<'EOF'${MANIFEST}EOF`,
  "kubectl apply -f web.yaml",
  "kubectl rollout status deployment/web --timeout=20s",
  // a pod of a file, with a command that has a $
  `kubectl create -f - <<'EOF'\n${JSON.stringify({ apiVersion: "v1", kind: "Pod", metadata: { name: "job" }, spec: { restartPolicy: "Never", terminationGracePeriodSeconds: 0, containers: [{ name: "a", image: POD, command: ["sh", "-c", "echo $HOME $(NAME) $$"], env: [{ name: "NAME", value: "a" }], resources: { limits: { memory: "256Mi" } } }] } })}\nEOF`,
  "kubectl wait --for=condition=Ready pod/job --timeout=20s; kubectl logs job; kubectl delete pod job",
  "kubectl get deployments,replicasets,services,endpointslices,configmaps",
  "kubectl describe deployment web",
  `kubectl create deployment demo --image=${POD}`,
  "kubectl expose deployment demo --port=80 --type=LoadBalancer",
  "kubectl scale deployment demo --replicas=3",
  "kubectl rollout status deployment/demo --timeout=20s",
  "kubectl scale deployment demo --replicas=1",
  "kubectl set image deployment/demo nginx=nginx:latest",
  "kubectl label pod nginx tier=web",
  "kubectl logs deployment/web --tail=5",
  "kubectl port-forward deployment/web 8080:80 & sleep 1; curl -s localhost:8080; kill %1",
  "kubectl get pods --watch & kubectl get service demo --watch & sleep 1; kill %1 %2",
  "kubectl delete pods -l app=web --wait=false",
  "kubectl get pods -l app=demo --show-labels",
  "kubectl apply -f web.yaml",
  "kubectl apply -f https://example.com/web.yaml",
  "kubectl delete deployment,service demo",
  "kubectl delete pod nginx --grace-period=1",
  "kubectl version",
  "kubectl cluster-info",
  "kubectl api-resources",
  "kubectl config view",
  "kubectl get namespaces",
  "kubectl get storageclass",
  "kubectl create namespace demo",
  "kubectl create configmap demo --from-literal=a=b",
  "kubectl create secret generic demo --from-literal=a=b",
  "kubectl get secret demo -o yaml",
  "kubectl config set-context --current --namespace=demo",
  "! kubectl top nodes",
  "kubectl config set-context --current --namespace=default",
  "kubectl delete namespace demo",
  "kubectl --help",
  "ls -la; cat web.yaml | grep image | wc -l; echo $HOME; pwd; free; uname -a; date",
];

// yaml makes a manifest out of objects: JSON is YAML.
const yaml = (...list) => `-f - <<'EOF'\n${list.map((o) => JSON.stringify(o)).join("\n---\n")}\nEOF`;
const meta = (n) => ({ name: n });
const pod = { containers: [{ name: "a", image: POD, livenessProbe: { exec: { command: ["true"] } }, securityContext: { runAsUser: 1000, capabilities: { drop: ["ALL"] } } }] };
const labels = { matchLabels: { app: "x" } }, template = { metadata: { labels: { app: "x" } }, spec: pod };
const LATER = [
  "kubectl get namespace default -o json",
  "kubectl explain pod.spec.containers; kubectl explain deployment --recursive | head -5",
  "kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{\"\\n\"}{end}'; kubectl get nodes -o go-template='{{range .items}}{{.metadata.name}}{{end}}'",
  "kubectl get pods -o custom-columns=N:.metadata.name; kubectl get pods --sort-by=.metadata.name -o name; kubectl get pods --field-selector status.phase=Running",
  "kubectl describe node; kubectl describe service web; kubectl describe configmap web; kubectl describe replicaset",
  "kubectl create job once --image=busybox -- date; kubectl create cronjob tick --image=busybox --schedule='* * * * *' -- date; kubectl create job now --from=cronjob/tick; kubectl get jobs,cronjobs; kubectl describe job once; kubectl delete cronjob tick",
  `kubectl apply ${yaml(
    { apiVersion: "apps/v1", kind: "StatefulSet", metadata: meta("db"), spec: { serviceName: "db", replicas: 2, selector: labels, template, volumeClaimTemplates: [{ metadata: meta("data"), spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } } }] } },
    { apiVersion: "apps/v1", kind: "DaemonSet", metadata: meta("agent"), spec: { selector: labels, template: { ...template, spec: { containers: [{ name: "a", image: POD, readinessProbe: { httpGet: { port: 80 } } }] } } } },
    { apiVersion: "policy/v1", kind: "PodDisruptionBudget", metadata: meta("db"), spec: { minAvailable: 1, selector: labels } },
    { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: meta("db"), spec: { podSelector: labels, ingress: [{ from: [{ podSelector: {} }], ports: [{ port: 80 }] }] } },
    { apiVersion: "v1", kind: "Service", metadata: meta("lb"), spec: { type: "LoadBalancer", selector: { app: "x" }, ports: [{ port: 80 }] } },
    { apiVersion: "v1", kind: "ResourceQuota", metadata: meta("q"), spec: { hard: { pods: "50" } } },
    { apiVersion: "v1", kind: "LimitRange", metadata: meta("l"), spec: { limits: [{ type: "Container", default: { memory: "128Mi" } }] } },
  )}`,
  `kubectl create ${yaml(
    { apiVersion: "v1", kind: "Secret", metadata: meta("s"), stringData: { a: "b" } },
    { apiVersion: "v1", kind: "ConfigMap", metadata: meta("c"), data: { a: "b" } },
    { apiVersion: "scheduling.k8s.io/v1", kind: "PriorityClass", metadata: meta("high"), value: 1000 },
    { apiVersion: "v1", kind: "PersistentVolume", metadata: meta("pv"), spec: { capacity: { storage: "1Gi" }, accessModes: ["ReadWriteOnce"], storageClassName: "manual", hostPath: { path: "/mnt/data" } } },
    { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: meta("claim"), spec: { storageClassName: "manual", accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } } },
    { apiVersion: "v1", kind: "Pod", metadata: { name: "rich", labels: { app: "rich" }, annotations: { a: "b" } }, spec: {
      priorityClassName: "high", hostname: "rich", subdomain: "db", hostAliases: [{ ip: "10.1.2.3", hostnames: ["other"] }], activeDeadlineSeconds: 600,
      nodeSelector: { "kubernetes.io/os": "linux" }, tolerations: [{ key: "a", operator: "Exists", effect: "NoSchedule" }],
      affinity: { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 1, preference: { matchExpressions: [{ key: "a", operator: "In", values: ["b"] }] } }] },
        podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: "kubernetes.io/hostname", labelSelector: { matchLabels: { app: "rich" } } }] } },
      topologySpreadConstraints: [{ maxSkew: 1, topologyKey: "kubernetes.io/hostname", whenUnsatisfiable: "ScheduleAnyway", labelSelector: { matchLabels: { app: "rich" } } }],
      securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, supplementalGroups: [2000], seccompProfile: { type: "RuntimeDefault" }, sysctls: [{ name: "net.ipv4.ping_group_range", value: "0 1" }] },
      dnsPolicy: "None", dnsConfig: { nameservers: ["10.96.0.10"], searches: ["example.com"], options: [{ name: "ndots", value: "2" }] },
      initContainers: [{ name: "side", image: POD, restartPolicy: "Always", startupProbe: { tcpSocket: { port: 80 }, periodSeconds: 1 } }],
      containers: [{ name: "a", image: POD, command: ["sh", "-c"], args: ["echo $(IP) $(C)"], workingDir: "/tmp", ports: [{ name: "http", containerPort: 80, hostPort: 8080 }],
        env: [{ name: "IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } }, { name: "C", valueFrom: { resourceFieldRef: { resource: "limits.cpu" } } }, { name: "S", valueFrom: { secretKeyRef: { name: "s", key: "a" } } }],
        envFrom: [{ configMapRef: { name: "c" } }, { secretRef: { name: "s" }, prefix: "S_" }], resources: { requests: { cpu: "50m" }, limits: { cpu: "1", memory: "128Mi" } },
        securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] } },
        startupProbe: { httpGet: { path: "/", port: "http" }, periodSeconds: 1 }, readinessProbe: { tcpSocket: { port: "http" }, periodSeconds: 1 }, livenessProbe: { httpGet: { path: "/", port: 80, httpHeaders: [{ name: "a", value: "b" }] } },
        lifecycle: { postStart: { exec: { command: ["true"] } }, preStop: { httpGet: { path: "/", port: 80 } } },
        volumeMounts: [{ name: "c", mountPath: "/c", subPath: "a" }, { name: "s", mountPath: "/s", readOnly: true }, { name: "e", mountPath: "/e", subPathExpr: "$(IP)" }, { name: "m", mountPath: "/m" }, { name: "p", mountPath: "/p" }, { name: "d", mountPath: "/d" }, { name: "v", mountPath: "/v" }, { name: "h", mountPath: "/h" }] }],
      volumes: [{ name: "c", configMap: { name: "c", items: [{ key: "a", path: "a" }] } }, { name: "s", secret: { secretName: "s", defaultMode: 256 } }, { name: "e", emptyDir: {} }, { name: "m", emptyDir: { medium: "Memory", sizeLimit: "10Mi" } },
        { name: "p", projected: { sources: [{ secret: { name: "s" } }, { serviceAccountToken: { path: "token", audience: "vault" } }] } }, { name: "d", downwardAPI: { items: [{ path: "labels", fieldRef: { fieldPath: "metadata.labels" } }] } },
        { name: "v", persistentVolumeClaim: { claimName: "claim" } }, { name: "h", hostPath: { path: "/var/log" } }] } },
  )}`,
  "kubectl wait --for=condition=Ready pod/rich --timeout=20s; kubectl describe pod rich; kubectl get pod rich -o wide; kubectl logs rich -c side; kubectl exec rich -c a -- ls; kubectl get pv,pvc; kubectl delete pod rich --now; kubectl delete pvc claim; kubectl delete pv pv",
  "! kubectl run wrong --image=nginx:0.0.0-none; kubectl delete pod wrong --force --grace-period=0; kubectl get pods --field-selector=status.phase=Pending; kubectl get pods -l 'app in (web,x)' -o yaml",
  "kubectl rollout status statefulset/db --timeout=30s; kubectl get statefulsets,daemonsets,pvc,pv,pdb,networkpolicies,quota,limits; kubectl describe pvc; kubectl describe networkpolicy; kubectl scale statefulset db --replicas=1",
  "kubectl autoscale deployment web --min=1 --max=3 --cpu=50%; kubectl get hpa; kubectl describe hpa web; kubectl delete hpa web",
  "kubectl rollout restart deployment web; kubectl rollout status deployment web --timeout=30s; kubectl rollout history deployment web; kubectl rollout undo deployment web",
  "kubectl patch deployment web -p '{\"spec\":{\"replicas\":1}}'; kubectl patch deployment web --type=json -p '[{\"op\":\"replace\",\"path\":\"/spec/replicas\",\"value\":2}]'",
  "kubectl annotate configmap web a=b; kubectl set env deployment/web A=b; kubectl set resources deployment web --limits=memory=100Mi",
  "! kubectl diff -f web.yaml; kubectl replace -f web.yaml; kubectl apply --server-side --force-conflicts -f web.yaml; kubectl delete -f web.yaml",
  "kubectl create ingress web --rule='a.example.com/*=web:80'; kubectl get ingress; kubectl describe ingress web",
  "kubectl create serviceaccount x; kubectl create token x; kubectl create role r --verb=get --resource=pods; kubectl create rolebinding r --role=r --serviceaccount=default:x; kubectl auth can-i list pods --as=system:serviceaccount:default:x; kubectl auth can-i --list; kubectl auth whoami; kubectl describe role r; kubectl get clusterroles,roles,rolebindings",
  "kubectl taint nodes tab-1 a=b:NoSchedule; kubectl taint nodes tab-1 a-; kubectl cordon tab-1; kubectl uncordon tab-1; kubectl drain tab-1 --ignore-daemonsets --force --delete-emptydir-data --timeout=5s; kubectl uncordon tab-1",
  `kubectl apply ${yaml({ apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition", metadata: meta("crons.example.com"), spec: { group: "example.com", names: { kind: "Cron", plural: "crons" }, scope: "Namespaced",
    versions: [{ name: "v1", served: true, storage: true, subresources: { status: {} }, additionalPrinterColumns: [{ name: "A", type: "string", jsonPath: ".spec.a" }],
      schema: { openAPIV3Schema: { type: "object", properties: { spec: { type: "object", "x-kubernetes-validations": [{ rule: "self.a != 'x'" }], required: ["a"], properties: { a: { type: "string", pattern: "^[a-z]+$" }, n: { type: "integer", default: 1 } } }, status: { type: "object", "x-kubernetes-preserve-unknown-fields": true } } } } }] } })}`,
  `kubectl wait --for=condition=Established crd/crons.example.com --timeout=20s; kubectl apply ${yaml({ apiVersion: "example.com/v1", kind: "Cron", metadata: meta("x"), spec: { a: "b" } })}`,
  "kubectl get crons; kubectl get cron x -o yaml; kubectl patch cron x --type=merge -p '{\"spec\":{\"a\":\"c\"}}'; kubectl explain cron.spec; kubectl delete cron x; kubectl get crd",
  `kubectl apply ${yaml(
    { apiVersion: "admissionregistration.k8s.io/v1", kind: "ValidatingAdmissionPolicy", metadata: meta("p"), spec: { matchConstraints: { resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["configmaps"] }] }, validations: [{ expression: "object.metadata.name != 'bad'" }] } },
    { apiVersion: "admissionregistration.k8s.io/v1", kind: "ValidatingAdmissionPolicyBinding", metadata: meta("p"), spec: { policyName: "p", validationActions: ["Deny"] } },
    { apiVersion: "admissionregistration.k8s.io/v1", kind: "ValidatingWebhookConfiguration", metadata: meta("w"), webhooks: [{ name: "w.example.com", admissionReviewVersions: ["v1"], sideEffects: "None", failurePolicy: "Ignore", timeoutSeconds: 1, clientConfig: { service: { name: "none", namespace: "default" } }, rules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["configmaps"] }] }] },
    { apiVersion: "apiregistration.k8s.io/v1", kind: "APIService", metadata: meta("v1.none.example.com"), spec: { group: "none.example.com", version: "v1", groupPriorityMinimum: 1, versionPriority: 1, insecureSkipTLSVerify: true, service: { name: "none", namespace: "default" } } },
  )}`,
  "sleep 1; kubectl create configmap good --from-literal=a=b; kubectl delete validatingwebhookconfiguration w; kubectl delete apiservice v1.none.example.com; kubectl delete validatingadmissionpolicybinding p; kubectl delete validatingadmissionpolicy p",
  "mkdir -p k; mv web.yaml k; echo 'resources: [web.yaml]' > k/kustomization.yaml; kubectl kustomize k; kubectl apply -k k",
  "! kubectl get nothing; ! kubectl create -f missing.yaml; ! kubectl run 'Bad Name' --image=x",
  "kubectl run tmp --image=nginx --restart=Never --dry-run=client -o yaml; kubectl logs db-0 --all-containers --prefix --tail=5; kubectl debug db-0 --image=busybox --attach=false",
  "kubectl cp k/web.yaml db-0:/tmp/; ! kubectl cp db-0:/etc/hostname x; ! timeout 1 kubectl attach db-0; ! timeout 1 kubectl port-forward pod/db-0 8080:80; ! timeout 1 kubectl get pods --watch",
  "kubectl events; kubectl api-versions; kubectl options; kubectl completion bash | wc -l; kubectl get --raw /metrics | wc -l; kubectl get --raw /openapi/v2 | wc -c; kubectl get --raw '/readyz?verbose'",
  "echo a b | awk '{print $2}'; echo a | sed s/a/b/; seq 3 | sort -r | tail -1; echo '{\"a\":[1,2]}' | jq '.a | map(. + 1)'; find . -name '*.yaml' | xargs wc -l; echo hi | base64 | base64 -d; echo hi | sha256sum",
  "kubectl delete statefulset,daemonset,ingress,service,pdb,networkpolicy --all; kubectl delete pvc --all; kubectl get events --sort-by=.lastTimestamp | tail -3",
];

// ---- the binary, with its table as an export, and with a second memory: byte
// i is 1 once somebody asked for the name of function i ----
const secs = sections(fs.readFileSync(wasmPath));
const names = functionNames(secs), funcForPC = names.indexOf("runtime.FuncForPC"), PAGES = 8;
if (funcForPC < 0) throw new Error("the binary has no runtime.FuncForPC");
if (names.length > PAGES * 65536) throw new Error("too many functions");
const probe = Buffer.concat([HEADER, ...secs.filter((s) => s.id !== 0 || s.name.startsWith("tabernetes.")).map((s) => {
  let b = s.body;
  if (s.id === 0) b = Buffer.concat([name(s.name), b]);
  if (s.id === 5) b = Buffer.concat([uLEB(2), b.subarray(1), Buffer.from([0, PAGES])]);
  if (s.id === 7) {
    const [n, p] = readLEB(b, 0);
    b = Buffer.concat([uLEB(n + 2), b.subarray(p), name("table"), Buffer.from([1, 0]), name("named"), Buffer.from([2, 1])]);
  }
  if (s.id === 10) {
    let p = readLEB(b, 0)[1];
    const next = () => { const [size, at] = readLEB(b, p); return at + size; };
    for (let i = 0; i < funcForPC; i++) p = next();
    const end = next(), start = readLEB(b, p)[1];
    let [locals, q] = readLEB(b, start);
    for (; locals > 0; locals--) q = readLEB(b, q)[1] + 1;
    // at its start (pc_b, the parameter, is 0): 1 to the byte of the function of
    // the PC, which is on the stack, above the return address
    const mark = Buffer.concat([
      Buffer.from([0x20, 0, 0x45, 0x04, 0x40]),
      Buffer.from([0x23, 0, 0x29, 3, 8, 0x42, 16, 0x88, 0xa7, 0x41]), sLEB(PAGES * 65536 - 1), Buffer.from([0x71]),
      Buffer.from([0x41, 1, 0x3a, 0x40, 1, 0]),
      Buffer.from([0x0b]),
    ]);
    b = Buffer.concat([b.subarray(0, p), uLEB(end - start + mark.length), b.subarray(start, q), mark, b.subarray(q)]);
  }
  return section(s.id, b);
})]);
const uncompiled = vm.runInThisContext("(f) => %IsUncompiledWasmFunction(f)"); // --allow-natives-syntax

// ---- the page ----
const nodeProcess = process; // a page has none, see snapshot.mjs
Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
vm.runInThisContext(fs.readFileSync(wasmExecPath, "utf8"), { filename: wasmExecPath });
const load = (f) => import(pathToFileURL(path.resolve(web, f)).href);
const { installFS } = await load("fs.ts");
const { instantiate, runGo } = await load("wasm.ts");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logs = [];
const fail = (why) => {
  console.error(logs.join("").split("\n").slice(-60).join("\n"));
  console.error(`train: ${why}`);
  nodeProcess.exit(1);
};

// The only file outside of the cluster.
globalThis.fetch = async (url) => {
  if (String(url?.url ?? url) !== "https://example.com/web.yaml") throw new TypeError("Failed to fetch");
  return new Response(MANIFEST);
};

// What the program in a container does: it looks for the Service web and connects.
const program = (on) => {
  const labels = "web.default.svc.cluster.local".split(".").flatMap((l) => [l.length, ...Buffer.from(l)]);
  const query = (type) => Uint8Array.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, type, 0, 1]);
  on.dns(query(28), () => {}); // AAAA
  on.dns(query(1), (answer) => { if (answer) on.dial(1, "TCP", answer.slice(-4).join("."), 80, ""); }); // A
};

// The other end of a connection to a pod: a web server, or the init of the VM
// (vmexec.go), whose programs say something and end, a terminal after a line.
const web80 = (data, end) => (b) => {
  if (!Buffer.from(b).includes("\r\n\r\n")) return;
  data(new Uint8Array(Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 6\r\nConnection: close\r\n\r\nhello\n")));
  end();
};
const init = (data, end, exited) => {
  let got = Buffer.alloc(0), req;
  const send = (type, text = "") => {
    const f = Buffer.alloc(5 + Buffer.byteLength(text));
    f[0] = type;
    f.writeUInt32BE(f.length - 5, 1);
    f.set(Buffer.from(text), 5);
    data(new Uint8Array(f));
  };
  const exit = (code) => {
    send(3, Buffer.from([0, 0, 0, code]));
    end();
    if (req.attach) exited(req.container);
  };
  return (b) => {
    got = Buffer.concat([got, b]);
    if (!req) {
      const at = got.indexOf("\n");
      if (at < 0) return;
      req = JSON.parse(got.subarray(0, at));
      got = got.subarray(at + 1);
      if (!req.cmd && !req.attach) { // a file of a volume
        send(4, "no such file or directory");
        end();
        return;
      }
      if (req.attach) send(7, Buffer.alloc(8));
      if (req.tty) send(1, "# ");
      if (!req.stdin && !req.attach) {
        send(1, "hello\n");
        send(2, "hello\n");
        exit(req.cmd[0] === "false" ? 1 : 0);
      }
    }
    for (let n; got.length >= 5 && got.length >= (n = 5 + got.readUInt32BE(1)); got = got.subarray(n)) {
      const text = got.subarray(5, n);
      if (got[0] === 0) { // stdin
        send(5);
        send(1, text);
      }
      if (got[0] === 1 || got[0] === 0 && req.tty && text.includes("\r")) exit(0);
    }
  };
};

// The container runtime of a node whose images are there and whose programs
// start at once.
const runtime = {
  version: "7.3.11",
  unsupported: "",
  start(opts, on) {
    let next = opts.containers.length, ready = opts.config, started = false;
    const wait = (f, ms = 30) => setTimeout(() => { if (!handle.ended) f(); }, ms);
    const run = (i) => wait(() => { on.started(i, { identity: { uid: 0, gid: 0, groups: [0] } }); on.console(`container ${i} started\n`); wait(() => program(on), 700); });
    const go = () => { if (ready && started) for (const i of opts.start) run(i); };
    const pull = (i) => { on.pulling(i); wait(() => on.pulled(i, { imageID: `docker.io/library/nginx@sha256:${"0".repeat(64)}`, size: 5e7, stopSignal: "SIGQUIT" }), 100); };
    const none = () => {};
    const handle = {
      ended: false,
      config() { ready = true; go(); },
      command(line) {
        const [cmd, i] = line.split(" ");
        if (cmd === "start") run(+i);
        if (cmd === "kill") wait(() => on.exit(+i, 0, "", "", false));
      },
      add() { pull(next++); },
      connect(port, connected, data, end, close) {
        const talk = port === 80 ? web80(data, end) : port === 60250 ? init(data, end, (i) => on.exit(i, 0, "", "", false)) : null;
        wait(talk ? connected : close, 1);
        return { write: talk ?? none, read: none, end: none, close: none };
      },
      stop() { handle.ended = true; return Promise.resolve(); },
      update: none, recheck: none, egress: none, forward: none, accept: none, answer: none, refuse: none, drop: none, link: none, unlink: none,
    };
    wait(() => { for (let i = 0; i < next; i++) pull(i); wait(() => { started = true; go(); }, 150); }, 10);
    return handle;
  },
};

const ran = { first: new Set(), later: new Set(), named: new Set() };
async function visit(state, commands, later) {
  installFS((fd, s) => logs.push(s));
  let last = state;
  globalThis.tabernetesState = { load: async () => state, save: async (b) => { last = b; } };
  globalThis.tabernetesStatus = () => {};
  const go = new globalThis.Go();
  go.env = { HOME: "/root", USER: "root", PATH: "/usr/bin" };
  // V8 shares the compiled functions of the same bytes: each visit has its own
  const instance = await instantiate(new Blob([probe, custom(state ? "return visit" : "first visit", Buffer.alloc(0))]).stream(), go);
  runGo(go, instance).then(() => { if (!go.over) fail("the control plane exited"); });
  await globalThis.tabernetes.ready;
  const session = await globalThis.tabernetes.openTab({ status() {}, vm: runtime });
  session.typing();
  session.resize(80, 24);
  await session.complete("kubectl get no", []);
  await session.complete("kubectl describe po", []);
  const text = new TextDecoder();
  const { table, named } = instance.exports;
  const take = (into) => { for (let i = 0; i < names.length; i++) if (!uncompiled(table.get(i))) into.add(i); };
  const shell = async (c, must) => {
    let out = "", over = false;
    const write = (b) => {
      if (!(b instanceof Uint8Array)) return;
      out += text.decode(b);
      session.ack(b.length);
      if (c.includes(" -it ") && out.endsWith("# ")) session.key("exit\r"); // the prompt of init()
    };
    const code = await Promise.race([
      session.shell(c, write, { history: async () => 0 }), // a line of the terminal, not of the npm package
      sleep(30_000).then(() => { over = true; }),
    ]);
    if (over || code) (must ? fail : console.warn)(`${c.split("\n")[0]}: ${over ? "no end after 30 s" : `exit code ${code}`}\n${out}`);
    if (nodeProcess.env.TRAIN_DEBUG) console.log(`[${Math.round(performance.now() - t0)} ms] $ ${c.split("\n")[0]}\n${out}`);
  };
  for (const c of commands) await shell(c, true);
  if (!outPath && commands.length) { // a second tab comes and goes
    await globalThis.tabernetes.openTab({ status() {}, vm: runtime });
    await shell("sleep 1; kubectl get node tab-2", true);
    globalThis.tabernetes.dropNode("tab-2");
  }
  // What runs by itself after the prompt. Some of it comes every 30 s.
  await sleep(outPath ? 500 : commands.length ? 32_000 : 3000);
  take(ran.first);
  new Uint8Array(named.buffer).forEach((v, i) => { if (v && i < names.length) ran.named.add(i); });
  const seen = last;
  for (const c of later) await shell(c, false); // the build goes on without one of them
  take(ran.later);
  // the end of this one: no timer wakes it again
  go.over = true;
  for (const t of go._scheduledTimeouts.values()) clearTimeout(t);
  go._resume = () => {};
  return seen;
}
const t0 = performance.now();
const seconds = () => `${Math.round((performance.now() - t0) / 1000)} s`;
if (outPath) {
  await visit(null, QUICK, []);
  const hot = readHot(hotPath, names), first = new Set(hot.first);
  const added = [...ran.first].filter((i) => !first.has(i) && !ALWAYS.test(names[i]));
  writeHot(outPath, names, { first: [...first, ...added], later: hot.later, named: [...new Set([...hot.named, ...ran.named])] });
  console.log(`train: ${added.length} functions of a first pod are not in ${path.basename(hotPath)}, and ${hot.gone} of its ${hot.total} names are gone, in ${seconds()}`);
  if (hot.gone > hot.total / 20) console.log("train: too many are gone, some commands start slower: mise run train");
} else {
  const saved = await visit(null, FIRST, LATER);
  if (!saved) fail("the control plane saved no state");
  await visit(saved, [], []);
  const hot = readHot(hotPath, names), first = new Set([...hot.first, ...ran.first]);
  const later = [...new Set([...hot.later, ...ran.later])].filter((i) => !first.has(i));
  writeHot(hotPath, names, { first, later, named: new Set([...hot.named, ...ran.named]) });
  console.log(`train: ${ran.first.size} of ${names.length} functions ran on a first visit (${first.size} with those of before), ${later.length} others later, and it looked up the names of ${ran.named.size}, in ${seconds()}`);
}
nodeProcess.exit(0);
