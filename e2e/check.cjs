#!/usr/bin/env node
// Checks what a pod of a tab node does, through the real page in headless Chromium: prints a
// line per check (pass or FAIL) and exits with 1 if one failed.
//
//   node page.mjs &                               serves dist/ and the registry stand-in
//   NODE_PATH=<playwright> node check.cjs [name of a check ...]
//
// URL          of page.mjs (default http://127.0.0.1:8079)
// OUTSIDE      a host name that the browser resolves to page.mjs on port 80, for the checks of
//              HTTP to the outside (page.mjs with OUTSIDE_PORT=80; default out.side.test.localhost)
// VERBOSE=1    the output of every command
const { execFileSync } = require("node:child_process"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { openTab } = require("./tab.cjs");

const only = process.argv.slice(2);
const outside = process.env.OUTSIDE ?? "out.side.test.localhost";

const checks = [];
const check = (name, fn) => checks.push({ name, fn });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (ok, what) => { if (!ok) throw new Error(what); };
let tab;
const sh = async (c, timeout) => {
  const r = await tab.sh(c, timeout);
  if (process.env.VERBOSE) console.log(`$ ${c}\n${r.out.trimEnd()}\n[${r.code}]`);
  return r;
};
const ok = async (c, timeout) => { const r = await sh(c, timeout); assert(r.code === 0, `${c}: exit ${r.code}: ${r.out.trim().slice(-400)}`); return r.out; };
const apply = (yaml) => ok(`kubectl apply -f - <<'EOF'\n${yaml.trim()}\nEOF`);
const until = async (c, test, ms = 90000) => {
  const r = await tab.until(c, test, ms);
  if (process.env.VERBOSE) console.log(`$ ${c}\n${r.out.trimEnd()}\n[${r.code}]`);
  assert(r.ok, `${c}: still ${JSON.stringify(r.out.trim().slice(-400))}`);
  return r.out;
};
const phase = (pod, want = "Running", ms) => until(`kubectl get pod ${pod} -o jsonpath='{.status.phase}'`, (r) => r.out.trim() === want, ms);
const ready = (pod, ms) => until(`kubectl get pod ${pod} -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}'`, (r) => r.out.trim() === "True", ms);
const gone = (...pods) => sh(`kubectl delete pod ${pods.join(" ")} --ignore-not-found --grace-period=1 --wait=false`);
const podIP = async (pod) => (await ok(`kubectl get pod ${pod} -o jsonpath='{.status.podIP}'`)).trim();

check("node", async () => {
  await until("kubectl get nodes", (r) => r.out.includes("tab-1"), 10000); // it registers while the prompt is there
  const labels = await ok("kubectl get node -o jsonpath='{.items[0].metadata.labels.kubernetes\\.io/arch} {.items[0].status.nodeInfo.architecture} {.items[0].status.nodeInfo.kernelVersion} {.items[0].status.nodeInfo.containerRuntimeVersion}'");
  const [label, a, kernel, rt] = labels.trim().split(" ");
  assert(label === "arm64" && a === "arm64" && /^\d+\.\d+/.test(kernel) && /^ctab:\/\/(\d+\.\d+|dev)/.test(rt), labels);
});

check("pull and run nginx", async () => {
  await ok("kubectl run web --image=nginx --labels=app=web");
  await ready("web", 180000);
  const events = await ok("kubectl get events --field-selector involvedObject.name=web -o jsonpath='{range .items[*]}{.reason}{\"\\n\"}{end}'");
  for (const reason of ["Scheduled", "Pulled", "Created", "Started"]) assert(events.includes(reason), `no event ${reason}: ${events}`);
});

check("logs", async () => {
  await until("kubectl logs web", (r) => r.out.includes("ready for start up"), 20000);
  assert(!(await ok("kubectl logs web")).includes("\r"), "a carriage return in the log");
});

check("exec", async () => {
  const out = await ok("kubectl exec web -- uname -m");
  assert(out.trim() === "aarch64", `uname -m: ${out}`);
  const r = await sh("kubectl exec web -- sh -c 'exit 7'");
  assert(r.code === 7, `exit code ${r.code}`);
});

check("lscpu", async () => {
  const out = await ok("kubectl exec web -- lscpu"), release = (await ok("uname -r")).trim();
  const lines = out.split("\n").map((l) => l.split(":").map((x) => x.trim()));
  const cpu = ["Vendor ID", "Model name", "Model"].map((name) => lines.filter(([k]) => k === name).map(([, v]) => v).join()).join(" ");
  assert(cpu === `jkroepke tabernetes ${release === "dev" ? 0 : release}`, out);
  const product = await ok("kubectl exec web -- cat /sys/class/dmi/id/product_name");
  assert(/^tabernetes in (Chrome|Firefox|Safari) [\d.]+ on \w+$/.test(product.trim()), product);
});

check("exec -i", async () => {
  const out = await ok("kubectl exec -i web -- sh -c 'cat; echo end' <<< hello");
  assert(out.replace(/\r/g, "") === "hello\nend\n", JSON.stringify(out));
});

check("exec -it", async () => {
  // typed into the terminal: kubectl has a terminal only there. The second line is there before
  // kubectl is connected
  await tab.type("kubectl exec -it web -- sh\r");
  await tab.type("tty; echo M$((6*7)); stty size\r");
  const text = await tab.shows((t) => /M42/.test(t) && /\/dev\/pts\/\d+/.test(t) && /^\d+ \d+$/m.test(t));
  const [rows, cols] = text.match(/^(\d+) (\d+)$/m).slice(1).map(Number);
  await tab.type("exit\r");
  await ok("true");
  assert(rows > 5 && cols > 20, `stty size: ${rows} ${cols}`);
});

check("attach", async () => {
  await ok("kubectl run ticker --image=busybox --restart=Never -- sh -c 'i=0; while :; do echo tick $i; i=$((i+1)); sleep 1; done'");
  await phase("ticker");
  const out = await ok("kubectl attach ticker > /tmp/attach.txt 2>&1 & sleep 4; kill %1; cat /tmp/attach.txt");
  assert(/tick \d+/.test(out), JSON.stringify(out));
  await gone("ticker");
  // the end of the input of the client ends kubectl, not the container
  await ok("echo hello | kubectl run reader --image=busybox --restart=Never --attach --stdin --leave-stdin-open -- sh -c 'cat && echo the end'");
  await phase("reader");
  assert((await ok("kubectl logs reader")).trim() === "hello", "kubectl run --leave-stdin-open");
  await ok("kubectl delete pod reader --grace-period=0 --force");
});

check("kubectl run -it of a short command, kubectl logs of a Deployment", async () => {
  // the output comes once, also when the container ends before kubectl attaches
  const lines = "sh -c 'for i in 1 2 3; do echo line $i; done'";
  for (const [name, flags, command, want] of [["one", "-it", lines, 3], ["two", "-i", lines, 3], ["three", "-it", "sh -c 'echo line 1; sleep 1; echo line 2'", 2]]) {
    const out = await ok(`kubectl run ${name} --image=busybox --rm ${flags} --restart=Never -- ${command} 2>&1`);
    assert(JSON.stringify(out.match(/line \d/g)) === JSON.stringify([1, 2, 3].slice(0, want).map((i) => `line ${i}`)), JSON.stringify(out));
    assert(!/couldn't attach|warning/i.test(out), JSON.stringify(out));
  }
  await ok("kubectl create deployment two --image=busybox --replicas=2 -- sh -c 'echo hello; sleep 1000'; kubectl rollout status deployment/two");
  // a pod is Ready before its command has written something
  await until("kubectl logs deployment/two 2>&1", (r) => /^Found 2 pods, using pod\/two-\S+\s+hello\s*$/.test(r.out), 5000);
  assert((await ok("kubectl logs deployment/two 2> /dev/null")).trim() === "hello", "the message is on stderr");
  await ok("kubectl delete deployment two --grace-period=0 --force");
});

check("port-forward", async () => {
  const out = await ok("kubectl port-forward pod/web 8081:80 > /dev/null & sleep 2; wget -qO- localhost:8081; kill %1");
  assert(out.includes("Welcome to nginx"), out.slice(0, 200));
  // a server that listens on localhost only, and a port where nothing listens
  await ok("kubectl run local --image=busybox --restart=Never -- sh -c 'echo only for me > /tmp/index.html; httpd -f -p 127.0.0.1:8080 -h /tmp'; kubectl wait --for=condition=Ready pod/local");
  assert(!(await sh(`wget -qO- ${await podIP("local")}:8080`)).out.includes("only for me"), "the server listens on the address of the pod");
  const local = await ok("kubectl port-forward pod/local 8082:8080 8083:81 > /tmp/pf 2>&1 & sleep 2; wget -qO- localhost:8082; wget -qO- localhost:8083 2>&1; sleep 1; kill %1; cat /tmp/pf");
  assert(local.includes("only for me"), local);
  assert(/"An error occurred forwarding" err=.*failed to connect to localhost:81 inside namespace .*127\.0\.0\.1:81: connect: connection refused/.test(local), local);
  await ok("kubectl delete pod local --grace-period=0 --force");
});

check("wget <pod IP>", async () => {
  const out = await ok(`wget -qO- ${await podIP("web")}`);
  assert(out.includes("Welcome to nginx"), out.slice(0, 200));
});

check("node_exporter: a Go program reads /proc and /sys as nobody", async () => {
  await ok("kubectl run metrics --image=prom/node-exporter --restart=Never");
  await ready("metrics");
  const out = await until(`wget -qO- ${await podIP("metrics")}:9100/metrics`, (r) => /^node_uname_info/m.test(r.out), 20000);
  for (const c of ["cpu", "diskstats", "filefd", "filesystem", "loadavg", "meminfo", "netclass", "netdev", "netstat", "sockstat", "stat", "time", "uname", "vmstat"]) {
    assert(out.includes(`\nnode_scrape_collector_success{collector="${c}"} 1\n`), `collector ${c}`);
  }
  const value = (name) => Number(out.match(new RegExp(`^${name} (.*)$`, "m"))?.[1]);
  assert(value("node_memory_MemTotal_bytes") > 200e6, `MemTotal ${value("node_memory_MemTotal_bytes")}`);
  assert(Math.abs(value("node_time_seconds") - Date.now() / 1000) < 30, `time ${value("node_time_seconds")}`);
  assert(/^node_uname_info\{.*machine="aarch64",nodename="metrics"/m.test(out), "uname");
  await gone("metrics");
});

check("pod to pod, Service, cluster DNS", async () => {
  await ok("kubectl expose pod web --port=80 --name=web");
  await ok("kubectl run client --image=busybox --labels=app=client --restart=Never -- sleep 3600");
  await phase("client");
  const ip = await podIP("web");
  let out = await ok(`kubectl exec client -- wget -qO- -T 10 http://${ip}/`);
  assert(out.includes("Welcome to nginx"), `pod IP: ${out.slice(0, 200)}`);
  // the Service by its short name (the search list), then by the full one
  await until("kubectl exec client -- wget -qO- -T 10 http://web/", (r) => r.out.includes("Welcome to nginx"), 30000);
  out = await ok("kubectl exec client -- nslookup web.default.svc.cluster.local");
  const cluster = (await ok("kubectl get svc web -o jsonpath='{.spec.clusterIP}'")).trim();
  assert(out.includes(cluster), `nslookup: ${out}`);
  // a port where nothing listens: refused, not a timeout
  const r = await sh(`kubectl exec client -- wget -qO- -T 10 http://${ip}:81/`);
  assert(r.code !== 0 && /refused/i.test(r.out), `closed port: ${r.out}`);
});

check("HTTP to the outside, NetworkPolicy egress", async () => {
  let out = await ok(`kubectl exec client -- wget -qO- -T 10 http://${outside}/outside`);
  assert(out.includes("outside-ok"), `outside: ${out.slice(0, 200)}`);
  await apply(`
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: deny-egress}
spec:
  podSelector: {matchLabels: {app: client}}
  policyTypes: [Egress]
  egress:
  - to: [{podSelector: {matchLabels: {app: web}}}]
  - ports: [{protocol: UDP, port: 53}]
`);
  // the policy reaches the VM a moment later
  await until(`kubectl exec client -- wget -qO- -T 3 http://${outside}/outside`, (r) => r.code !== 0, 30000);
  out = await ok(`kubectl exec client -- wget -qO- -T 10 http://${await podIP("web")}/`);
  assert(out.includes("Welcome to nginx"), "the allowed pod is not reachable");
  await ok("kubectl delete networkpolicy deny-egress");
  await until(`kubectl exec client -- wget -qO- -T 3 http://${outside}/outside`, (r) => r.out.includes("outside-ok"), 30000);
  await gone("client");
  await sh("kubectl delete svc web");
});

check("LoadBalancer, NodePort, Ingress host: terminal, pod, browser", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: front, labels: {app: front}}
spec: {terminationGracePeriodSeconds: 0, containers: [{name: c, image: nginx}]}
---
apiVersion: v1
kind: Service
metadata: {name: front}
spec: {type: LoadBalancer, selector: {app: front}, ports: [{port: 8000, targetPort: 80}]}
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: front}
spec: {rules: [{host: front.example.com, http: {paths: [{path: /, pathType: Prefix, backend: {service: {name: front, port: {number: 8000}}}}]}}]}`);
  await ready("front");
  const ip = (await until("kubectl get svc front -o jsonpath='{.status.loadBalancer.ingress[0].ip}'", (r) => /^10\.0\.2\.\d+$/.test(r.out.trim()), 30000)).trim();
  const port = (await ok("kubectl get svc front -o jsonpath='{.spec.ports[0].nodePort}'")).trim();
  const node = (await ok("kubectl get pod front -o jsonpath='{.status.hostIP}'")).trim();
  const nginx = (out, what) => assert(out.includes("Welcome to nginx"), `${what}: ${out.slice(0, 300)}`);
  // the EndpointSlice comes a moment after the pod is Ready
  nginx(await until(`curl -sf ${ip}:8000`, (r) => !r.code, 10000), "the terminal, load balancer");
  nginx(await ok(`curl -sf ${node}:${port}`), "the terminal, NodePort");
  await ok("kubectl run visitor --image=busybox --restart=Never -- sleep 3600");
  await phase("visitor");
  nginx(await ok(`kubectl exec visitor -- wget -qO- -T 10 http://${ip}:8000/`), "a pod, load balancer");
  nginx(await ok(`kubectl exec visitor -- wget -qO- -T 10 http://${node}:${port}/`), "a pod, NodePort");
  // the link in the status line, and the commands that open the rest
  const open = async (what, go) => nginx(await tab.opens(go, (text) => text.includes("Welcome to nginx")), what);
  const links = () => tab.page.evaluate(() => [...document.querySelectorAll("a.tabernetes-port")].map((a) => a.textContent).join());
  assert((await links()).includes(`${ip}:8000`), `the links: ${await links()}`);
  await open("the link", () => tab.page.click("a.tabernetes-port"));
  await open("proxy <node>:<port>", () => tab.type(`proxy ${node}:${port}\r`));
  // the controller of an Ingress sets its address
  await ok(`kubectl patch ingress front --subresource=status --type=merge -p '{"status":{"loadBalancer":{"ingress":[{"ip":"${ip}"}]}}}'`);
  await open("proxy <host of an Ingress>", () => tab.type("proxy http://front.example.com:8000\r"));
  // without its Service the address is gone
  await ok("kubectl delete service,ingress front");
  const r = await sh(`curl -s ${ip}:8000`);
  assert(r.code === 7, `after the Service: ${r.code} ${r.out.slice(0, 200)}`);
  assert(await links() === "", `the links after the Service: ${await links()}`);
  await ok("kubectl delete pod front visitor --now");
});

check("a page behind proxy: its address, a worker, a frame, a WebSocket, an answer that never ends", async () => {
  // a router and a link, then a script that goes on to the page that watches the ConfigMaps
  await ok(`mkdir -p www; cat > www/app.html <<'EOF'
<!doctype html><a href="/static/next.html">next</a><script>
const seen = location.pathname;
history.pushState(null, "", "/static/route");
addEventListener("load", () => { const a = document.querySelector("a"); a.search = "?" + seen + location.pathname; a.click(); });
</script>
EOF
cat > www/next.html <<'EOF'
<script>location.href = "/static/live.html" + location.search;</script>
EOF
echo 'fetch("/version").then((r) => postMessage("worker " + r.status));' > www/worker.js
echo '<script>fetch("/version").then((r) => parent.postMessage("frame " + r.status));</script>' > www/frame.html
cat > www/live.html <<'EOF'
<!doctype html><title>live</title><pre></pre><script>
const say = (text) => document.querySelector("pre").append(text + "\\n");
say(location.search);
new Worker("worker.js").onmessage = (e) => say(e.data);
addEventListener("message", (e) => say(e.data));
document.body.append(Object.assign(document.createElement("iframe"), { src: "frame.html" }));
setTimeout(() => say("later " + location.pathname), 3500);
const url = "/api/v1/namespaces/default/configmaps?watch=1";
const show = (from, event) => say(from + " " + JSON.parse(event).object.metadata.name);
const ws = new WebSocket("ws://" + location.host + url);
ws.onmessage = async ({ data }) => show("socket", typeof data === "string" ? data : await data.text());
(async () => {
  let text = "";
  for await (const b of (await fetch(url)).body.pipeThrough(new TextDecoderStream())) {
    const lines = (text += b).split("\\n");
    text = lines.pop();
    for (const l of lines) show("stream", l);
  }
})();
</script>
EOF`);
  await tab.type("kubectl proxy --port=8009 --www=www &\r");
  await tab.shows((t) => t.includes("Starting to serve on 127.0.0.1:8009"));
  const text = await tab.opens(async () => {
    await tab.type("proxy http://localhost:8009/static/app.html\r");
    await tab.shows((t) => /this tab is open\.\n.*\$$/.test(t));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await ok("kubectl create configmap live");
  }, (t) => t.includes("later"));
  assert(text.startsWith("?/static/app.html/static/route\n") && ["worker 200", "frame 200", "socket live", "stream live"].every((t) => text.includes(t)), text.slice(0, 500));
  assert(/later \/tabernetes-proxy\/[^/]+\/8009\/static\/live.html/.test(text), text.slice(0, 500));
  await ok("kubectl delete configmap live; rm -r www");
  await tab.type("kill %1\r");
});

check("the node: hostNetwork, hostPort, hostPath, a volume of the pod's own", async () => {
  const [node, ip] = (await ok("kubectl get nodes -l node-role.kubernetes.io/browser -o jsonpath='{.items[0].metadata.name} {.items[0].status.addresses[0].address}'")).trim().split(" ");
  await apply(`
apiVersion: v1
kind: PersistentVolume
metadata: {name: task-pv}
spec: {storageClassName: manual, capacity: {storage: 1Gi}, accessModes: [ReadWriteOnce], hostPath: {path: /mnt/data}}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: task-claim}
spec: {storageClassName: manual, accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Gi}}}
---
apiVersion: v1
kind: Service
metadata: {name: agent}
spec: {selector: {app: agent}, ports: [{port: 80, targetPort: 9101}]}
---
apiVersion: v1
kind: Pod
metadata: {name: agent, labels: {app: agent}}
spec:
  hostNetwork: true
  nodeName: ${node}
  terminationGracePeriodSeconds: 1
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "hostname > /www/index.html; exec httpd -f -p 9101 -h /www"]
    readinessProbe: {httpGet: {port: 9101}, periodSeconds: 1}
    volumeMounts:
    - {name: www, mountPath: /www}
    - {name: proc, mountPath: /host/proc, readOnly: true}
    - {name: id, mountPath: /etc/machine-id, readOnly: true}
    - {name: log, mountPath: /var/log/pods}
  volumes:
  - name: www
    persistentVolumeClaim: {claimName: task-claim}
  - {name: proc, hostPath: {path: /proc}}
  - {name: id, hostPath: {path: /etc/machine-id, type: File}}
  - {name: log, hostPath: {path: /var/log/pods, type: DirectoryOrCreate}}
---
apiVersion: v1
kind: Pod
metadata: {name: hostport}
spec:
  nodeSelector: {kubernetes.io/hostname: ${node}} # with nodeName, a claim waits for the scheduler forever
  terminationGracePeriodSeconds: 1
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "echo hostport > /www/index.html; exec httpd -f -p 81 -h /www"]
    ports: [{containerPort: 81, hostPort: 8181}]
    volumeMounts: [{name: www, mountPath: /www}]
  volumes:
  - name: www
    ephemeral: {volumeClaimTemplate: {spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}}}
---
apiVersion: v1
kind: Pod
metadata: {name: nosocket}
spec:
  containers:
  - name: c
    image: busybox
    volumeMounts: [{name: sock, mountPath: /sock}]
  volumes: [{name: sock, hostPath: {path: /var/run/docker.sock, type: Socket}}]
`);
  await ready("agent", 120000);
  await phase("hostport", "Running", 120000);
  assert((await ok("kubectl get pod agent -o jsonpath='{.status.podIP} {.status.hostIP}'")).trim() === `${ip} ${ip}`, "the addresses of the pod");
  const get = async (from, url, want) => assert((await ok(`${from} ${url}`)).trim() === want, `${from} ${url}, not ${want}`);
  await until(`curl -s ${ip}:8181`, (r) => r.out.trim() === "hostport", 20000);
  const pod = "kubectl exec hostport -- wget -qO- -T 10";
  for (const from of ["curl -sf", pod]) await get(from, `http://${ip}:9101/`, node);
  await get(pod, "http://agent/", node);
  await get("kubectl exec agent -- wget -qO- -T 10", `http://${await ok("kubectl get pod hostport -o jsonpath='{.status.podIP}'")}:81/`, "hostport");
  assert((await sh(`curl -sf http://${ip}:9102/`)).code === 7, "a port where nobody listens");
  const id = await ok(`kubectl get node ${node} -o jsonpath='{.status.nodeInfo.machineID}'`);
  await get("kubectl exec agent --", "cat /etc/machine-id", id.trim());
  await get("kubectl exec agent --", "cat /host/proc/1/comm", "init");
  await get("kubectl exec agent --", "stat -c %a:%u /var/log/pods", "755:0");
  await until("kubectl get events --field-selector involvedObject.name=nosocket", (r) => r.out.includes('MountVolume.SetUp failed for volume "sock" : hostPath /var/run/docker.sock doesn\'t exist'), 20000);
  // the PersistentVolume keeps its files
  await ok("kubectl delete pod agent hostport nosocket --grace-period=1", 60000);
  await until("kubectl get pvc hostport-www", (r) => r.code !== 0, 20000);
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: again}
spec:
  restartPolicy: Never
  containers: [{name: c, image: busybox, command: [cat, /data/index.html], volumeMounts: [{name: data, mountPath: /data}]}]
  volumes: [{name: data, persistentVolumeClaim: {claimName: task-claim}}]
`);
  await phase("again", "Succeeded", 60000);
  assert((await ok("kubectl logs again")).trim() === node, "the file of the first pod");
  await ok("kubectl delete pod/again svc/agent pvc/task-claim pv/task-pv", 60000);
});

check("files: dropped on the terminal, download", async () => {
  const drop = (...file) => tab.page.evaluate(([n, t]) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([t], n));
    for (const type of ["dragover", "drop"]) document.querySelector(".xterm").dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
  }, file);
  // the name goes into the command line that somebody has begun
  await tab.type("kubectl apply -f");
  await drop("my map.yaml", "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: dropped}\ndata: {key: value}\n");
  await tab.shows((text) => text.endsWith("kubectl apply -f 'my map.yaml'"));
  await tab.type("\r");
  await until("kubectl get cm dropped -o jsonpath='{.data.key}'", (r) => r.out === "value", 10000);
  // while a command runs, the file is there and the terminal says so afterwards
  await tab.type("cd /tmp; sleep 1\r");
  await drop("later.txt", "later\n");
  await tab.shows((text) => /later\.txt {2}6 B, in/.test(text));
  // download: what the link would save
  await tab.page.evaluate(() => {
    globalThis.saved = [];
    const { click } = HTMLAnchorElement.prototype;
    HTMLAnchorElement.prototype.click = async function () {
      globalThis.saved.push(`${this.download}: ${await (await fetch(this.href)).text()}`);
      HTMLAnchorElement.prototype.click = click;
    };
  });
  await tab.type("cd; kubectl get cm dropped -o jsonpath='{.data.key}' > v.txt; download v.txt\r");
  const end = Date.now() + 10000;
  let saved;
  do { saved = await tab.page.evaluate(() => globalThis.saved.join()); } while (!saved && Date.now() < end);
  assert(saved === "v.txt: value", `download: ${saved}`);
  await ok("kubectl delete cm dropped; rm 'my map.yaml' v.txt; ls");
});

check("no fixed waits: delete of 60 objects, a namespace with a pod that ends slowly, a Job, logs -f", async () => {
  const took = async (c, max) => { const t0 = Date.now(), out = await ok(c, 60000), s = (Date.now() - t0) / 1000; assert(s < max, `${c}: ${s.toFixed(1)} s`); return out; };
  await apply(Array.from({ length: 60 }, (_, i) => `apiVersion: v1\nkind: ConfigMap\nmetadata: {name: many-${i}, labels: {many: "1"}}`).join("\n---\n"));
  await took("kubectl delete configmap -l many=1", 5); // 10 s with 5 requests per second
  await ok("kubectl create namespace slow");
  await ok(`kubectl run -n slow slow --image=busybox -- sh -c 'trap "sleep 3; exit 0" TERM; while :; do sleep 0.1; done'`);
  await ok("kubectl wait -n slow --for=condition=Ready pod/slow --timeout=60s", 90000);
  await took("kubectl delete namespace slow", 9); // upstream 10 s, and 17 s with only the first wait shorter
  await ok("kubectl create job quick --image=busybox -- true");
  await ok("kubectl wait --for=condition=complete job/quick --timeout=60s", 90000);
  await ok("kubectl delete job quick");
  // the error once per second, as upstream, although it asks more often
  await ok("kubectl run never --image=nope.invalid/never");
  const { out } = await sh("kubectl logs -f never --pod-running-timeout=3s", 20000), said = out.split("waiting to start").length - 1;
  await gone("never");
  assert(said >= 2 && said <= 4, `logs -f said ${said} times why it waits: ${out}`);
});

check("git clone, and a kustomize base on GitHub", async () => {
  let r = await sh("git clone https://github.com/jkroepke/tabernetes && cd tabernetes && kubectl apply -f examples --dry-run=client", 30000);
  assert(r.code === 0 && r.out.includes("Cloning into 'tabernetes'...\n") && r.out.includes("deployment.apps/metrics-server created (dry run)"), `clone: ${r.out}`);
  r = await sh("cd ~/tabernetes; echo >> README.md; git checkout v2.0.0", 30000);
  assert(r.code === 1 && r.out.includes("Your local changes to the following files would be overwritten by checkout:\n\tREADME.md\n"), `a local change: ${r.out}`);
  await ok("cd; rm -r tabernetes");
  r = await sh("kustomize build 'github.com/kubernetes-sigs/gateway-api/config/crd?ref=v1.7.1' | grep -c '^kind: CustomResourceDefinition'", 30000);
  assert(Number(r.out) > 5, `kustomize: ${r.out}`);
});

check("tools of the terminal: kubectl diff, a script, watch, less, a pipe that ends early", async () => {
  await ok("kubectl create cm tools --from-literal=a=1 --dry-run=client -o yaml > cm.yaml; kubectl apply -f cm.yaml");
  let r = await sh("kubectl diff -f cm.yaml");
  assert(r.code === 0 && r.out === "", `no difference: ${r.out}`);
  r = await sh("sed -i 's/a: .*/a: \"2\"/' cm.yaml; kubectl diff -f cm.yaml");
  assert(r.code === 1 && r.out.includes("\n-  a: \"1\"\n+  a: \"2\"\n"), `kubectl diff: ${r.out} (${r.code})`);
  const script = `#!/usr/bin/env bash
set -euo pipefail
kubectl get cm "$1" -o json | jq -r '.data | to_entries[] | "\\(.key)=\\(.value)"' | awk -F= '{print $2, $1}'`;
  const out = await ok(`cat > tool.sh <<'EOF'\n${script}\nEOF\nchmod +x tool.sh; ./tool.sh tools`);
  assert(out === "1 a\n", `script: ${out}`);
  // head ends, and with it a kubectl that would go on for good
  r = await sh("kubectl get cm -A -w | head -1", 10000);
  assert(r.code === 0 && /^NAMESPACE +NAME.*\n$/.test(r.out), `a pipe that ends early: ${r.out} (${r.code})`);
  await tab.type("watch -n1 kubectl get cm tools\r");
  await tab.shows((text) => /Every 1\.0s: kubectl get cm tools .*\n\n?NAME +DATA +AGE *\ntools +1 /.test(text));
  await tab.type("q");
  await tab.shows((text) => /\$ *$/.test(text.trimEnd()));
  await tab.type("kubectl explain pod.spec | less\r");
  await tab.shows((text) => /KIND: +Pod/.test(text) && text.trimEnd().endsWith(":"));
  await tab.type("G");
  await tab.shows((text) => text.trimEnd().endsWith("(END)"));
  await tab.type("q");
  await tab.shows((text) => /\$ *$/.test(text.trimEnd()));
  // the lines of the kubectl cheat sheet
  await ok("source <(kubectl completion bash); alias kc=kubectl; complete -o default -F __start_kubectl kc");
  await tab.type("kc get cm too\t-o name\r");
  await tab.shows((text) => text.includes("kc get cm tools -o name\nconfigmap/tools\n"));
  r = await sh("history"); // only in the terminal, and the cluster goes on
  assert(r.code === 127 && r.out.includes("works only in the terminal"), `history: ${r.out} (${r.code})`);
  // "kill %1" ends the newest job when the ones before are over, and the messages about jobs stay in the terminal
  for (let i = 0; i < 2; i++) await ok("kubectl get cm -w > /dev/null & sleep 0.5; kill %1");
  await ok("sleep 0.3");
  const jobs = await ok("jobs; false; echo $?");
  assert(jobs === "1\n", `after kill %1: ${jobs}`);
  const ls = await ok("ls /"); // this output is no terminal
  assert(ls.includes("root") && !ls.includes("\x1b"), `ls: ${JSON.stringify(ls)}`);
  await ok("kubectl delete -f cm.yaml; rm cm.yaml tool.sh");
});

check("UDP: pod to pod, Services, another tab, NetworkPolicy", async () => {
  // a second tab is a second node
  const tabNodes = async (n) => (await until("kubectl get nodes -o jsonpath='{.items[*].metadata.name}'", (r) => r.out.trim().split(" ").length === n, 60000)).trim().split(" ");
  const other = await tab.context.newPage();
  try {
    await other.goto(tab.page.url());
    const nodes = await tabNodes(2);
    const pod = (name, node, app, spec) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}, labels: {app: ${app}}}
spec:
  nodeName: ${node}
  containers:
  - name: c
    ${spec}
`;
    const service = (name, selector, more = "") => `
apiVersion: v1
kind: Service
metadata: {name: ${name}}
spec: {selector: {app: ${selector}}, ports: [{protocol: UDP, port: 5300, targetPort: 53}]${more}}
`;
    await apply([`
apiVersion: v1
kind: ConfigMap
metadata: {name: corefile}
data: {Corefile: ". {\\n log\\n hosts {\\n 10.1.2.3 answer.test\\n }\\n}\\n"}
`,
    pod("dns", nodes[0], "dns", `image: coredns/coredns:1.12.1
    args: [-conf, /etc/coredns/Corefile]
    volumeMounts: [{name: conf, mountPath: /etc/coredns}]
  volumes: [{name: conf, configMap: {name: corefile}}]`),
    ...nodes.map((n, i) => pod(`udp${i}`, n, `udp${i}`, `image: busybox
    command: [sh, -c, "nc -u -l -p 514 > /tmp/got & sleep 3600"]`)),
    service("dns", "dns"), service("headless", "dns", ", clusterIP: None"), service("empty", "nothing")].join("---"));
    for (const p of ["dns", "udp0", "udp1"]) await ready(p, 120000);
    await until("kubectl logs dns", (r) => r.out.includes("CoreDNS-"), 30000);
    const ip = await podIP("dns"), clusterIP = async (s) => (await ok(`kubectl get svc ${s} -o jsonpath='{.spec.clusterIP}'`)).trim();
    const service1 = `${await clusterIP("dns")}:5300`;
    const ask = (from, server, seconds = 5) => sh(`kubectl exec ${from} -- timeout ${seconds} nslookup -type=a answer.test ${server}`);
    // each client asks the Service and the pod: the answer comes from the address that was asked, else nslookup drops it
    for (const from of ["udp0", "udp1"]) for (const server of [service1, ip, "headless:53"]) {
      const r = await ask(from, server);
      assert(r.out.includes("10.1.2.3"), `${from} asks ${server}: ${r.out}`);
    }
    // the server sees who asked
    for (const p of ["udp0", "udp1"]) {
      const from = `[INFO] ${await podIP(p)}:`;
      await until("kubectl logs dns", (r) => r.out.split(from).length === 4, 5000);
    }
    // no endpoint, a closed port: an ICMP error, not a timeout
    for (const server of [`${await clusterIP("empty")}:5300`, `${ip}:99`]) {
      const r = await ask("udp1", server);
      assert(r.out.includes("Connection refused"), `${server}: ${r.out}`);
    }
    // datagrams of nc are larger than the MTU; tab to tab
    const out = await ok(`kubectl exec udp1 -- sh -c 'seq 1 8000 > /tmp/sent; nc -u -w 1 ${await podIP("udp0")} 514 < /tmp/sent; md5sum < /tmp/sent'; kubectl exec udp0 -- sh -c 'md5sum < /tmp/got'`);
    const [sent, got] = out.match(/[0-9a-f]{32}/g);
    assert(sent === got, `sent ${sent}, got ${got}`);
    await apply(`
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: dns}
spec:
  podSelector: {matchLabels: {app: dns}}
  ingress:
  - from: [{podSelector: {matchLabels: {app: udp0}}}]
    ports: [{protocol: UDP, port: 53}]
`);
    // dropped: no answer and no error
    await until(`kubectl exec udp1 -- timeout 2 nslookup -type=a answer.test ${service1}`, (r) => r.code !== 0 && !/refused|10\.1\.2\.3/.test(r.out), 20000);
    assert((await ask("udp0", service1)).out.includes("10.1.2.3"), "the allowed pod gets no answer");
    await gone("dns", "udp0", "udp1");
    await sh("kubectl delete svc dns headless empty; kubectl delete configmap corefile; kubectl delete networkpolicy dns");
  } finally {
    await other.close();
    await tabNodes(1); // else a pod of the next check goes there
  }
});

check("probes", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: probes}
spec:
  containers:
  - name: web
    image: nginx
    readinessProbe: {httpGet: {path: /, port: 80}, periodSeconds: 1}
  - name: flaky
    image: busybox
    command: [sh, -c, "touch /tmp/ok; sleep 6; rm /tmp/ok; sleep 3600"]
    livenessProbe: {exec: {command: [cat, /tmp/ok]}, initialDelaySeconds: 2, periodSeconds: 2, failureThreshold: 1}
`);
  await until("kubectl get pod probes -o jsonpath='{.status.containerStatuses[?(@.name==\"web\")].ready}'", (r) => r.out.trim() === "true");
  await until("kubectl get pod probes -o jsonpath='{.status.containerStatuses[?(@.name==\"flaky\")].restartCount}'", (r) => Number(r.out) >= 1, 60000);
  const events = await ok("kubectl get events --field-selector involvedObject.name=probes -o jsonpath='{range .items[*]}{.reason}{\"\\n\"}{end}'");
  assert(events.includes("Unhealthy") && events.includes("Killing"), events);
  await gone("probes");
  // a program that listens after the first probe is not unready for a whole period (10 s)
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: late}
spec:
  containers:
  - name: late
    image: busybox
    command: [sh, -c, "sleep 2; httpd -f -p 8080"]
    readinessProbe: {tcpSocket: {port: 8080}}
`);
  await ready("late");
  const [start, end] = (await ok("kubectl get pod late -o jsonpath='{.status.containerStatuses[0].state.running.startedAt} {.status.conditions[?(@.type==\"Ready\")].lastTransitionTime}'")).split(" ").map(Date.parse);
  assert(end - start < 8000, `ready after ${end - start} ms`);
  await gone("late");
});

check("init containers, sidecar, containers, emptyDir", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: multi}
spec:
  initContainers:
  - name: prepare
    image: busybox
    command: [sh, -c, "echo from-init > /work/init.txt; echo init-done"]
    volumeMounts: [{name: work, mountPath: /work}]
  - name: sidecar
    image: busybox
    restartPolicy: Always
    command: [sh, -c, "echo sidecar-up; while :; do date > /work/sidecar.txt; sleep 1; done"]
    volumeMounts: [{name: work, mountPath: /work}]
  containers:
  - name: web
    image: nginx
    volumeMounts: [{name: work, mountPath: /usr/share/nginx/html}, {name: mem, mountPath: /mem}]
  - name: shell
    image: busybox
    command: [sh, -c, "cat /work/init.txt; sleep 3600"]
    volumeMounts: [{name: work, mountPath: /work}]
  volumes:
  - {name: work, emptyDir: {}}
  - {name: mem, emptyDir: {medium: Memory}}
`);
  await ready("multi", 120000);
  assert((await ok("kubectl logs multi -c prepare")).includes("init-done"), "log of the init container");
  await until("kubectl logs multi -c sidecar", (r) => r.out.includes("sidecar-up"), 20000);
  await until("kubectl logs multi -c shell", (r) => r.out.includes("from-init"), 20000);
  await until("kubectl logs multi -c web", (r) => r.out.includes("ready for start up"), 20000);
  // each container has its image, they share the volume and the network
  assert((await ok("kubectl exec multi -c web -- cat /etc/os-release")).includes("Debian"), "the image of web");
  assert((await ok("kubectl exec multi -c shell -- sh -c 'ls /bin/busybox && cat /work/sidecar.txt'")).includes("/bin/busybox"), "the image of shell");
  // nginx listens a moment after it started; the volume in nginx, over the loopback of the pod
  await until("kubectl exec multi -c shell -- wget -qO- http://127.0.0.1/init.txt", (r) => r.out.includes("from-init"), 20000);
  assert(/tmpfs/.test(await ok("kubectl exec multi -c web -- sh -c 'grep \" /mem \" /proc/mounts'")), "emptyDir of memory");
  await gone("multi");
});

check("containers that wait: for the Secret of an init container, for an image", async () => {
  const get = async (path) => (await ok(`kubectl get pod turns -o jsonpath='{${path}}'`)).trim();
  const env = "env: [{name: PASSWORD, valueFrom: {secretKeyRef: {name: turns, key: password}}}]";
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: turns}
spec:
  terminationGracePeriodSeconds: 1
  initContainers:
  - {name: first, image: busybox, command: [sh, -c, "until [ -e /work/go ]; do sleep 0.2; done"], volumeMounts: [{name: work, mountPath: /work}]}
  containers:
  - {name: main, image: busybox, command: [sh, -c, "echo password $PASSWORD; exec sleep 100000"], ${env}}
  - {name: broken, image: test/missing}
  volumes: [{name: work, emptyDir: {}}]
`);
  await until("kubectl get pod turns --no-headers", (r) => /Init:0\/1/.test(r.out), 30000);
  await until("kubectl exec turns -c first -- touch /work/x", (r) => r.code === 0, 30000);
  await ok("kubectl create secret generic turns --from-literal=password=s3cret");
  await ok("kubectl exec turns -c first -- touch /work/go");
  await until("kubectl logs turns -c main", (r) => r.out.includes("password s3cret"), 30000);
  await until("kubectl get pod turns --no-headers", (r) => /1\/2 +(ErrImagePull|ImagePullBackOff)/.test(r.out), 30000);
  assert((await get(".status.phase")) === "Pending", "as upstream: a container of it never ran");
  await ok("kubectl set image pod/turns broken=nginx");
  await ready("turns");
  assert((await get(".status.containerStatuses[*].restartCount")) === "0 0", "restarts");
  await ok("kubectl delete pod/turns secret/turns --grace-period=1"); // waits for the end of the pod

  // the container without its Secret waits, the other one runs
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: turns}
spec:
  terminationGracePeriodSeconds: 1
  containers:
  - {name: main, image: busybox, command: [sh, -c, "echo password $PASSWORD; exec sleep 100000"], ${env}}
  - {name: side, image: busybox, command: [sh, -c, "echo side; exec sleep 100000"]}
`);
  await until("kubectl logs turns -c side", (r) => r.out.includes("side"), 30000);
  await until("kubectl get pod turns --no-headers", (r) => /1\/2 +CreateContainerConfigError/.test(r.out), 10000);
  await ok("kubectl create secret generic turns --from-literal=password=later");
  await until("kubectl logs turns -c main", (r) => r.out.includes("password later"), 30000);
  await ready("turns");
  await gone("turns");
  await ok("kubectl delete secret turns");
});

check("a user that is not root", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: user}
spec:
  containers:
  - name: main
    image: busybox
    securityContext: {runAsUser: 1000}
    command: [sh, -c, "id -u; echo to-stdout >/dev/stdout; echo to-stderr >/dev/stderr; httpd -p 80 && echo port-80; sleep 3600"]
`);
  await until("kubectl logs user", (r) => /1000\s+to-stdout\s+to-stderr\s+port-80/.test(r.out), 30000);
  await gone("user");
});

check("securityContext: user, groups, fsGroup, a read-only root, capabilities", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: secure}
spec:
  securityContext: {runAsUser: 1000, runAsGroup: 3000, fsGroup: 2000, supplementalGroups: [4000]}
  volumes: [{name: data, emptyDir: {}}, {name: mem, emptyDir: {medium: Memory}}]
  containers:
  - name: a
    image: busybox
    command: [sleep, "3600"]
    securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsNonRoot: true}
    volumeMounts: [{name: data, mountPath: /data}, {name: mem, mountPath: /mem}, {name: data, mountPath: /sub, subPath: x/y}]
  - name: b
    image: busybox
    command: [sleep, "3600"]
    securityContext: {runAsUser: 0, capabilities: {drop: [ALL], add: [NET_BIND_SERVICE]}}
  - {name: c, image: busybox, command: [sleep, "3600"], securityContext: {privileged: true}}
  - {name: d, image: busybox, command: [sleep, "3600"]}
`);
  await ready("secure");
  const a = await ok("kubectl exec secure -c a -- sh -c 'id; echo x > /data/f; echo x > /mem/f; stat -c \"%a %g\" /data /mem /data/f /mem/f; touch /f 2>&1; stat -c \"%a %g\" /sub; grep NoNewPrivs /proc/1/status; exit 0'");
  assert(/^uid=1000 gid=3000 groups=2000,3000,4000\s+2777 2000\s+3777 2000\s+644 2000\s+644 2000\s+touch: \/f: Read-only file system\s+2777 2000\s+NoNewPrivs:\s+1\s*$/.test(a), a);
  const caps = [];
  for (const c of ["b", "c", "d"]) caps.push((await ok(`kubectl exec secure -c ${c} -- grep -E 'Cap(Bnd|Eff)' /proc/1/status`)).match(/[0-9a-f]{16}/g).join(" "));
  // effective and bounding set; c and d are not root
  assert(caps.join() === "0000000000000400 0000000000000400,0000000000000000 000001ffffffffff,0000000000000000 00000000a80425fb", caps.join());
  // the containers share these files, and find the sandbox and the pod in their mounts
  await ok("kubectl exec secure -c b -- sh -c 'echo \"# mine\" >> /etc/hosts'");
  const node = await ok("kubectl exec secure -c a -- sh -c 'cat /etc/hostname; tail -n 1 /etc/hosts; grep -cE \"/sandboxes/[0-9a-f]{64}/(hostname /etc/hostname|resolv.conf /etc/resolv.conf) ro\" /proc/self/mountinfo; grep /etc/hosts /proc/self/mountinfo'");
  const uid = await ok("kubectl get pod secure -o jsonpath='{.metadata.uid}'");
  assert(node.startsWith("secure\n# mine\n2\n") && node.includes(`/pods/${uid.trim()}/etc-hosts /etc/hosts rw`), node);
  await gone("secure");
});

check("runAsNonRoot", async () => {
  // root (busybox), a number (node_exporter: nobody by name), the user of the pod
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: asroot}
spec:
  securityContext: {runAsNonRoot: true}
  containers:
  - {name: root, image: busybox, command: [sleep, "3600"]}
  - {name: named, image: prom/node-exporter}
  - {name: fine, image: busybox, command: [sleep, "3600"], securityContext: {runAsUser: 7}}
`);
  await until("kubectl get pod asroot -o jsonpath='{range .status.containerStatuses[*]}{.name}: {.state}{\"\\n\"}{end}'",
    (r) => /named: .*CreateContainerConfigError/.test(r.out) && /root: .*image will run as root/.test(r.out) && /named: .*non-numeric user \(nobody\)/.test(r.out) && /fine: .*running/.test(r.out));
  const out = await ok("kubectl get pod asroot");
  assert(/CreateContainerConfigError/.test(out), out);
  await until("kubectl describe pod asroot", (r) => /Warning\s+Failed\s.*Error: container has runAsNonRoot and image will run as root \(pod: "asroot_default\(/.test(r.out), 20000);
  await gone("asroot");
});

check("sysctls, setHostnameAsFQDN", async () => {
  const pod = (name, sysctls) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  hostname: h
  subdomain: sub
  setHostnameAsFQDN: true
  securityContext: {runAsUser: 1000, sysctls: [${sysctls}]}
  containers:
  - {name: c, image: busybox, command: [sh, -c, "httpd -p 80 -h /etc; sleep 3600"]}
  - {name: ping, image: alpine, command: [sleep, "3600"]}
`;
  // ping of alpine needs no capability, the one of busybox does
  await apply(`${pod("tuned", "{name: net.ipv4.tcp_fin_timeout, value: '42'}")}---${pod("forbidden", "{name: kernel.msgmax, value: '65536'}")}`);
  await ready("tuned");
  const out = await ok("kubectl exec tuned -c c -- sh -c 'cat /proc/sys/net/ipv4/tcp_fin_timeout; wget -qO- 127.0.0.1/group | head -1; hostname'");
  assert(out.trim().split(/\s+/).join() === "42,root:x:0:,h.sub.default.svc.cluster.local", out);
  await ok("kubectl exec tuned -c ping -- ping -c 1 127.0.0.1");
  const no = await until("kubectl get pod forbidden -o jsonpath='{.status.phase} {.status.reason} {.status.message}'", (r) => r.out.startsWith("Failed"), 20000);
  assert(no === 'Failed SysctlForbidden Pod was rejected: forbidden sysctl: "kernel.msgmax" not allowlisted', no);
  await gone("tuned", "forbidden");
});

check("Services in the environment, the API server from a pod", async () => {
  await ok("kubectl create service clusterip some-app --tcp=80:8080");
  await ok("kubectl run envs --image=busybox --restart=Never --command -- sleep 3600");
  await ok("kubectl run noenvs --image=busybox --restart=Never --overrides='{\"spec\": {\"enableServiceLinks\": false}}' --command -- sleep 3600");
  await ready("envs");
  await ready("noenvs");
  const env = await ok("kubectl exec envs -- env");
  for (const v of ["KUBERNETES_SERVICE_HOST=10.96.0.1", "KUBERNETES_SERVICE_PORT=443", "KUBERNETES_SERVICE_PORT_HTTPS=443", "KUBERNETES_PORT=tcp://10.96.0.1:443", "KUBERNETES_PORT_443_TCP_ADDR=10.96.0.1", "SOME_APP_SERVICE_PORT_80_8080=80"]) assert(env.replace(/\r/g, "").split("\n").includes(v), `no ${v} in ${env}`);
  const other = await ok("kubectl exec noenvs -- env");
  assert(other.includes("KUBERNETES_SERVICE_HOST=") && !other.includes("SOME_APP"), other);
  // what a client in the cluster does
  const api = await ok("kubectl exec envs -- sh -c 'wget -qO- --no-check-certificate --header \"Authorization: Bearer $(cat /var/run/secrets/kubernetes.io/serviceaccount/token)\" https://$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT/version'");
  assert(api.includes("gitVersion"), api);
  // errors that end the process of kubectl upstream, here the control plane goes on
  const no = await sh("kubectl auth can-i list pods --as=system:serviceaccount:default:default");
  assert(no.code === 1 && no.out.trim() === "no", `can-i: ${no.code} ${no.out}`);
  const sort = await sh("kubectl get pods --sort-by=.metadata.labels");
  assert(sort.code === 1 && sort.out.includes("unsortable type"), `--sort-by: ${sort.code} ${sort.out}`);
  await ok("kubectl delete service some-app");
  await gone("envs", "noenvs");
});

check("termination message, activeDeadlineSeconds", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: last}
spec:
  restartPolicy: Never
  containers:
  - {name: file, image: busybox, command: [sh, -c, "echo to-the-log; echo last words > /dev/termination-log; exit 1"]}
  - {name: own, image: busybox, command: [sh, -c, "printf mine > /tmp/end"], terminationMessagePath: /tmp/end}
  - {name: log, image: busybox, command: [sh, -c, "echo from the log; exit 1"], terminationMessagePolicy: FallbackToLogsOnError}
---
apiVersion: v1
kind: Pod
metadata: {name: late}
spec:
  activeDeadlineSeconds: 6
  terminationGracePeriodSeconds: 1
  containers: [{name: c, image: busybox, command: [sleep, "3600"]}]
`);
  await phase("last", "Failed", 60000);
  const out = await ok("kubectl get pod last -o jsonpath='{range .status.containerStatuses[*]}{.name}={.state.terminated.message};{end}'");
  assert(out.replace(/\s+/g, " ") === "file=last words ;own=mine;log=from the log ;", JSON.stringify(out));
  await phase("late", "Failed", 60000);
  const late = await ok("kubectl get pod late -o jsonpath='{.status.reason}: {.status.message}: {.status.containerStatuses[0].state.terminated.exitCode}'");
  assert(late === "DeadlineExceeded: Pod was active on the node longer than the specified deadline: 137", late);
  await gone("last", "late");
});

check("ConfigMap, Secret, env", async () => {
  await apply(`
apiVersion: v1
kind: ConfigMap
metadata: {name: conf}
data: {greeting: hello-config, "app.conf": "a=1\\n"}
---
apiVersion: v1
kind: Secret
metadata: {name: creds}
stringData: {password: s3cret}
---
apiVersion: v1
kind: Pod
metadata: {name: vols}
spec:
  restartPolicy: Never
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "sleep 3600"]
    env:
    - {name: GREETING, valueFrom: {configMapKeyRef: {name: conf, key: greeting}}}
    - {name: PASSWORD, valueFrom: {secretKeyRef: {name: creds, key: password}}}
    - {name: POD_NAME, valueFrom: {fieldRef: {fieldPath: metadata.name}}}
    volumeMounts:
    - {name: conf, mountPath: /conf}
    - {name: creds, mountPath: /creds, readOnly: true}
    - {name: tmp, mountPath: /a, subPath: a/b}
    - {name: tmp, mountPath: /own, subPathExpr: logs/$(POD_NAME)}
    - {name: tmp, mountPath: /all}
  volumes:
  - {name: conf, configMap: {name: conf}}
  - {name: creds, secret: {secretName: creds, defaultMode: 0400}}
  - {name: tmp, emptyDir: {}}
`);
  await phase("vols");
  const out = await ok("kubectl exec vols -- sh -c 'echo $GREETING $PASSWORD; cat /conf/greeting; echo; cat /conf/app.conf; cat /creds/password; echo; ls -la /conf/ | grep -c data; stat -L -c %a /creds/password; cat /var/run/secrets/kubernetes.io/serviceaccount/namespace'");
  const lines = out.trim().split(/\r?\n/);
  assert(lines[0] === "hello-config s3cret" && lines[1] === "hello-config" && lines[2] === "a=1" && lines[3] === "s3cret", out);
  assert(Number(lines[4]) >= 1 && lines[5] === "400" && lines[6] === "default", out);
  const sub = await ok("kubectl exec vols -- sh -c 'echo 1 > /a/x; echo 2 > /own/y; cd /all; ls -d */* */*/*'");
  assert(sub.trim().split(/\s+/).join() === "a/b,a/b/x,logs/vols,logs/vols/y", sub);
  await gone("vols");
  await sh("kubectl delete configmap conf; kubectl delete secret creds");
});

check("a changed ConfigMap, Secret and label reach a running pod", async () => {
  await apply(`
apiVersion: v1
kind: ConfigMap
metadata: {name: live}
data: {greeting: one, old.conf: "x"}
---
apiVersion: v1
kind: Secret
metadata: {name: live}
stringData: {password: one}
---
apiVersion: v1
kind: Pod
metadata: {name: live, labels: {tier: one}}
spec:
  terminationGracePeriodSeconds: 0
  containers:
  - name: c
    image: busybox
    command: [sleep, "3600"]
    env: [{name: GREETING, valueFrom: {configMapKeyRef: {name: live, key: greeting}}}]
    volumeMounts:
    - {name: deep, mountPath: /conf/deep/er}
    - {name: conf, mountPath: /conf}
    - {name: conf, mountPath: /fixed, subPath: greeting}
    - {name: all, mountPath: /all}
    - {name: later, mountPath: /later}
  volumes:
  - {name: conf, configMap: {name: live}}
  - {name: deep, emptyDir: {}}
  - {name: later, configMap: {name: later, optional: true}}
  - name: all
    projected:
      sources:
      - {secret: {name: live}}
      - {downwardAPI: {items: [{path: labels, fieldRef: {fieldPath: metadata.labels}}]}}
`);
  await phase("live");
  const files = "kubectl exec live -- sh -c 'cd /conf; echo hi > deep/er/file; echo $GREETING $(ls) $(cat greeting /fixed /all/password /all/labels) $(ls /later)'";
  const first = await ok(files);
  assert(first.trim() === 'one deep greeting old.conf oneoneonetier="one"', first);
  await ok(`kubectl patch configmap live -p '{"data":{"greeting":"two","new.conf":"y","old.conf":null}}'`);
  await ok(`kubectl patch secret live -p '{"stringData":{"password":"two"}}'`);
  await ok("kubectl label pod live tier=two --overwrite");
  await ok("kubectl create configmap later --from-literal=key=1");
  await until(files, (r) => r.out.trim() === 'one deep greeting new.conf twoonetwotier="two" key', 20000);
  const failed = (await sh("kubectl get events --field-selector reason=FailedMount,involvedObject.name=live")).out;
  assert(failed.includes("No resources"), failed);
  // the pod keeps its files when the ConfigMap goes
  await ok("kubectl delete configmap live");
  const event = await until("kubectl get events --field-selector reason=FailedMount,involvedObject.name=live -o jsonpath='{.items[*].message}'", (r) => r.out.includes("live"), 20000);
  assert(event.trim() === 'MountVolume.SetUp failed for volume "conf" : configmap "live" not found', event);
  const kept = await ok(files);
  assert(kept.includes("deep greeting new.conf two"), kept);
  await gone("live");
  await sh("kubectl delete configmap later; kubectl delete secret live");
});

check("the API server reaches pods and Services: proxy, webhook, APIService", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=hook",
    "-addext", "subjectAltName=DNS:hook.default.svc", "-keyout", path.join(dir, "key"), "-out", path.join(dir, "crt")], { stdio: "pipe" });
  const [key, crt] = ["key", "crt"].map((f) => fs.readFileSync(path.join(dir, f)).toString("base64"));
  fs.rmSync(dir, { recursive: true });
  await apply(`
apiVersion: v1
kind: ConfigMap
metadata: {name: hook}
data:
  nginx.conf: |
    load_module modules/ngx_http_js_module.so;
    events {}
    http {
      js_import /etc/nginx/hook.js;
      server { listen 80; location / { return 200 "$request_uri\\n"; } }
      server {
        listen 443 ssl;
        ssl_certificate /tls/tls.crt;
        ssl_certificate_key /tls/tls.key;
        location /review { js_content hook.review; }
        location /apis/ { default_type application/json; return 200 '{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"demo.example.com/v1","resources":[]}'; }
      }
    }
  hook.js: |
    function review(r) {
      const q = JSON.parse(r.requestText).request, uid = q.uid, bad = q.object.data && q.object.data.bad;
      const patch = Buffer.from('[{"op":"add","path":"/metadata/labels","value":{"seen":"yes"}}]').toString("base64");
      r.headersOut["Content-Type"] = "application/json";
      r.return(200, JSON.stringify({ apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview",
        response: bad ? { uid, allowed: false, status: { message: "bad is not allowed" } } : { uid, allowed: true, patchType: "JSONPatch", patch } }));
    }
    export default { review };
---
apiVersion: v1
kind: Secret
metadata: {name: hook}
type: kubernetes.io/tls
data: {tls.crt: ${crt}, tls.key: ${key}}
---
apiVersion: v1
kind: Pod
metadata: {name: hook, labels: {app: hook}}
spec:
  terminationGracePeriodSeconds: 0
  containers:
  - name: c
    image: nginx
    readinessProbe: {tcpSocket: {port: 443}, periodSeconds: 1}
    volumeMounts:
    - {name: conf, mountPath: /etc/nginx/nginx.conf, subPath: nginx.conf}
    - {name: conf, mountPath: /etc/nginx/hook.js, subPath: hook.js}
    - {name: tls, mountPath: /tls}
  volumes: [{name: conf, configMap: {name: hook}}, {name: tls, secret: {secretName: hook}}]
---
apiVersion: v1
kind: Service
metadata: {name: hook}
spec: {selector: {app: hook}, ports: [{name: http, port: 80}, {name: https, port: 443}]}
`);
  await ok("kubectl wait --for=condition=Ready pod/hook --timeout=60s", 70000);
  for (const what of ["pods/hook", "services/hook:http"]) {
    const out = await ok(`kubectl get --raw /api/v1/namespaces/default/${what}/proxy/hello`);
    assert(out.trim() === "/hello", `${what}: ${out}`);
  }
  await apply(`
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingWebhookConfiguration
metadata: {name: hook}
webhooks:
- name: hook.example.com
  admissionReviewVersions: [v1]
  sideEffects: None
  clientConfig: {service: {name: hook, namespace: default, path: /review}, caBundle: ${crt}}
  rules: [{apiGroups: [""], apiVersions: [v1], operations: [CREATE], resources: [configmaps]}]
---
apiVersion: apiregistration.k8s.io/v1
kind: APIService
metadata: {name: v1.demo.example.com}
spec:
  group: demo.example.com
  version: v1
  groupPriorityMinimum: 100
  versionPriority: 10
  service: {name: hook, namespace: default}
  caBundle: ${crt}
`);
  try {
    // the API server knows the webhook a moment later
    await until("kubectl create configmap good; kubectl get configmap good --show-labels; kubectl delete configmap good", (r) => r.out.includes("seen=yes"), 20000);
    const bad = await sh("kubectl create configmap worse --from-literal=bad=1");
    assert(bad.code !== 0 && bad.out.includes('admission webhook "hook.example.com" denied the request: bad is not allowed'), bad.out);
    await ok("kubectl wait --for=condition=Available apiservice/v1.demo.example.com --timeout=30s", 40000);
    const list = await ok("kubectl get --raw /apis/demo.example.com/v1");
    assert(list.includes('"groupVersion":"demo.example.com/v1"'), list);
  } finally {
    await sh("kubectl delete mutatingwebhookconfiguration hook; kubectl delete apiservice v1.demo.example.com");
  }
  await gone("hook");
  await sh("kubectl delete service hook; kubectl delete configmap hook; kubectl delete secret hook");
});

check("PersistentVolumeClaim", async () => {
  const pod = (name, command) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  restartPolicy: Never
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "${command}"]
    volumeMounts: [{name: data, mountPath: /data}]
  volumes: [{name: data, persistentVolumeClaim: {claimName: data}}]
`;
  await apply(`
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: data}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 16Mi}}}
---${pod("writer", "echo kept > /data/file; mkdir -p /data/dir; ln -s ../file /data/dir/link; cat /data/dir/link; echo written; sleep 3600")}`);
  await phase("writer", "Running", 120000);
  const written = await until("kubectl logs writer", (r) => r.out.includes("written"), 20000);
  assert(written.trim().split(/\s+/).join(" ") === "kept written", "a new symlink: " + written);
  await ok("kubectl delete pod writer --grace-period=2", 60000);
  await apply(pod("reader", "cat /data/dir/link; sleep 3600"));
  await phase("reader", "Running", 120000);
  await until("kubectl logs reader", (r) => r.out.trim() === "kept", 20000);
  await ok("kubectl delete pod reader --grace-period=1", 60000);
  // the storage takes no more: the pod says so (CDP, so only in Chromium)
  if (!process.env.FIREFOX && !process.env.WEBDRIVER) {
    const cdp = await tab.context.newCDPSession(tab.page), origin = new URL(tab.page.url()).origin;
    const { usage } = await cdp.send("Storage.getUsageAndQuota", { origin });
    await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: usage + 4e6 });
    try {
      await apply(pod("full", "head -c 30000000 /dev/urandom > /data/big; sleep 3600"));
      await phase("full", "Running", 120000);
      await until("kubectl get events --field-selector involvedObject.name=full", (r) => /VolumeSaveFailed/.test(r.out), 60000);
    } finally {
      await cdp.send("Storage.overrideQuotaForOrigin", { origin });
    }
    await ok("kubectl delete pod full --grace-period=1", 60000);
  }
  await sh("kubectl delete pvc data --wait=false");
});

check("PersistentVolumeClaim: a pod whose image did not come gets the volume of another one", async () => {
  const pod = (name, image) => `kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  terminationGracePeriodSeconds: 0
  containers: [{name: c, image: "${image}", command: [sleep, infinity], volumeMounts: [{name: v, mountPath: /d}]}]
  volumes: [{name: v, persistentVolumeClaim: {claimName: handover}}]
EOF`;
  await ok(`kubectl apply -f - <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: handover}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 10Mi}}}
EOF`);
  await ok(pod("holder", "alpine"));
  await ready("holder", 60000);
  await ok("kubectl exec holder -- sh -c 'echo kept > /d/file'");
  await ok(pod("heir", "alpine:no-such-tag"));
  await until("kubectl get pod heir", (r) => r.out.includes("ImagePullBackOff"));
  // the volume gets free while no sandbox of the other pod runs
  await ok("kubectl delete pod holder");
  await sleep(2500);
  await ok("kubectl set image pod/heir c=alpine");
  await ready("heir", 30000);
  assert((await ok("kubectl exec heir -- cat /d/file")).trim() === "kept", "the file is gone");
  await gone("heir");
  await ok("kubectl delete pvc handover");
});

check("PersistentVolumeClaim: deletes, renames, modes, owners, a file changed in place", async () => {
  const pod = (name, command) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  restartPolicy: Never
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "${command}"]
    volumeMounts: [{name: data, mountPath: /data}]
  volumes: [{name: data, persistentVolumeClaim: {claimName: tree}}]
`;
  // what the volume has, in one line per entry: type, mode, owner, size, name, link target
  const list = "cd /data && find . | sort | while read f; do echo $(stat -c %F:%a:%u:%g:%s $f) $f $(readlink $f); done; echo sum $(cat db a/kept dir2/inner | md5sum)";
  await apply(`
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: tree}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 64Mi}}}
---${pod("pv1", "sleep 3600")}`);
  await phase("pv1", "Running", 120000);
  await ok("kubectl exec pv1 -- sh -c 'cd /data && mkdir -p a/b dir1 && echo one > a/kept && echo two > a/b/gone && echo three > old-name && echo x > dir1/inner && head -c 3000000 /dev/zero | tr \"\\\\0\" q > db && chmod 600 a/kept && chown 1000:2000 a/kept dir1 && chmod 750 dir1 && ln -s a/kept link && ln a/kept hard && sync'");
  // the write-back runs every 3 s; then change what it saw
  await new Promise((r) => setTimeout(r, 5000));
  await ok("kubectl exec pv1 -- sh -c 'cd /data && rm a/b/gone && rmdir a/b && mv old-name new-name && mv dir1 dir2 && printf CHANGED | dd of=db bs=1 seek=2000000 conv=notrunc 2>/dev/null && ln -sf new-name link && echo more >> a/kept'");
  const want = (await ok(`kubectl exec pv1 -- sh -c '${list}'`)).trim().replace(/\r/g, "");
  assert(/regular file:600:1000:2000:9 \.\/a\/kept/.test(want) && /directory:750:1000:2000:\d+ \.\/dir2/.test(want) && /symbolic link:\S+ \.\/link new-name/.test(want) &&
    !want.includes("gone") && !want.includes("old-name") && want.includes("3000000 ./db"), want);
  await ok("kubectl delete pod pv1 --grace-period=2", 60000);
  // a pod that comes back sees the same tree and data
  await apply(pod("pv2", "sleep 3600"));
  await phase("pv2", "Running", 120000);
  const got = (await ok(`kubectl exec pv2 -- sh -c '${list}'`)).trim().replace(/\r/g, "");
  // the size of a directory is of the file system, and two names of a file come back as two files
  const norm = (t) => t.split("\n").map((l) => l.replace(/^(directory:\d+:\d+:\d+):\d+/, "$1")).join("\n");
  assert(norm(got) === norm(want), `the volume came back as\n${got}\nwritten was\n${want}`);
  assert((await ok("kubectl exec pv2 -- sh -c 'dd if=/data/db bs=1 skip=1999998 count=11 2>/dev/null'")).trim() === "qqCHANGEDqq", "the file that was changed in place");
  // and a pod that only deletes: the third finds the volume empty
  await ok("kubectl exec pv2 -- sh -c 'rm -rf /data/* && sync'");
  await ok("kubectl delete pod pv2 --grace-period=2", 60000);
  await apply(pod("pv3", "ls -A /data | wc -l; sleep 3600"));
  await phase("pv3", "Running", 120000);
  await until("kubectl logs pv3", (r) => r.out.trim() === "0", 20000);
  await ok("kubectl delete pod pv3 --grace-period=1", 60000);
  await sh("kubectl delete pvc tree --wait=false");
});

check("emptyDir shared by two containers, a large file", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: share}
spec:
  containers:
  - name: a
    image: busybox
    command: [sh, -c, "dd if=/dev/zero bs=1048576 count=20 2>/dev/null | tr '\\\\0' a > /share/big.tmp && mv /share/big.tmp /share/big && md5sum < /share/big && sleep 3600"]
    volumeMounts: [{name: share, mountPath: /share}]
  - name: b
    image: busybox
    command: [sh, -c, "until [ -f /share/big ]; do sleep 0.2; done; md5sum < /share/big; echo from-b > /share/b.txt; sleep 3600"]
    volumeMounts: [{name: share, mountPath: /share}]
  volumes: [{name: share, emptyDir: {}}]
`);
  await ready("share", 120000);
  const a = (await until("kubectl logs share -c a", (r) => /^[0-9a-f]{32}/m.test(r.out), 60000)).trim();
  const b = (await until("kubectl logs share -c b", (r) => /^[0-9a-f]{32}/m.test(r.out), 60000)).trim();
  assert(a === b, `md5 of the file in a: ${a}, in b: ${b}`);
  await until("kubectl exec share -c a -- cat /share/b.txt", (r) => r.out.trim() === "from-b", 20000);
  // each container has a root of its own
  assert((await sh("kubectl exec share -c a -- sh -c 'echo only-a > /tmp/x; ls /share'")).code === 0, "write in a");
  assert((await sh("kubectl exec share -c b -- cat /tmp/x")).code !== 0, "the root of a is not the root of b");
  await gone("share");
});

check("image volumes", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: imagevol}
spec:
  containers:
  - name: a
    image: busybox
    command: [sleep, "3600"]
    volumeMounts:
    - {name: web, mountPath: /web}
    - {name: web, mountPath: /html, subPath: usr/share/nginx/html}
    - {name: data, mountPath: /data}
  volumes:
  - {name: web, image: {reference: nginx}}
  - {name: data, image: {reference: test/only-386}} # no program of it runs
---
apiVersion: v1
kind: Pod
metadata: {name: imagevol-missing}
spec:
  containers:
  - {name: a, image: busybox, command: [sleep, "3600"], volumeMounts: [{name: web, mountPath: /web}]}
  volumes: [{name: web, image: {reference: test/missing}}]
`);
  await ready("imagevol", 120000);
  const exec = (c) => sh(`kubectl exec imagevol -- sh -c '${c}'`);
  let r = await exec("grep -c worker_processes /web/etc/nginx/nginx.conf; grep -o Welcome.*nginx! /html/index.html | head -1; ls -A /data | wc -l");
  assert(r.out === "1\nWelcome to nginx!\n0\n", r.out);
  r = await exec("touch /web/etc/x; touch /data/x");
  assert(r.out.match(/Read-only file system/g)?.length === 2, r.out);
  const events = (pod, path) => ok(`kubectl get events --field-selector involvedObject.name=${pod} -o jsonpath='{range .items[?(@.involvedObject.fieldPath${path})]}{.message}{"\\n"}{end}'`);
  assert(/^(Successfully pulled image|Container image) "nginx"/m.test(await sh("kubectl describe pod imagevol").then((x) => x.out.replace(/^.*kubelet +/gm, ""))), "the event of the pull");
  await until("kubectl get pod imagevol-missing --no-headers", (x) => /ImagePullBackOff/.test(x.out), 40000);
  const failed = await events("imagevol-missing", '=="spec.containers{a}"');
  assert(failed.includes("Error: ErrImagePull") && failed.includes("Error: ImagePullBackOff") && !failed.includes("Created"), failed);
  await gone("imagevol", "imagevol-missing");
});

check("a file larger than the memory of the pod", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: bigfile}
spec:
  restartPolicy: Never
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "dd if=/dev/zero bs=1048576 count=192 2>/dev/null | tr '\\\\0' a > /tmp/big; ls -l /tmp/big; md5sum < /tmp/big; echo done=$?"]
    resources: {limits: {memory: 128Mi}}
`);
  const out = await until("kubectl logs bigfile", (r) => /done=\d+/.test(r.out), 240000);
  // a page that got lost would be zeroes
  assert(out.includes("201326592") && out.includes("done=0"), out);
  const sum = out.match(/^([0-9a-f]{32})/m)?.[1];
  const want = require("node:crypto").createHash("md5").update(Buffer.alloc(201326592, "a")).digest("hex");
  assert(sum === want, `md5 ${sum}, want ${want}`);
  await gone("bigfile");
});

check("exit codes and restarts", async () => {
  await ok("kubectl run once --image=busybox --restart=Never -- sh -c 'echo bye; exit 3'");
  await phase("once", "Failed");
  assert((await ok("kubectl get pod once -o jsonpath='{.status.containerStatuses[0].state.terminated.exitCode}'")).trim() === "3", "exit code");
  assert((await ok("kubectl logs once")).trim() === "bye", "log of the ended container");
  await ok("kubectl run crash --image=busybox --restart=Always -- sh -c 'sleep 1; exit 1'");
  await until("kubectl get pod crash -o jsonpath='{.status.containerStatuses[0].restartCount}'", (r) => Number(r.out) >= 2, 90000);
  await ok("kubectl run nocmd --image=busybox --restart=Never -- /no/such/program");
  await until("kubectl get pod nocmd -o jsonpath='{.status.containerStatuses[0].state.terminated.exitCode} {.status.containerStatuses[0].state.terminated.message}{.status.containerStatuses[0].state.waiting.message}'", (r) => /no such file/i.test(r.out), 60000);
  // the next run has the files of the image, and the ones that are in a volume
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: clean}
spec:
  containers:
  - name: a
    image: busybox
    command: [sh, -c, "ls /mine /data/mine; [ -e /data/mine ] && exec sleep 3600; touch /mine /data/mine; exit 1"]
    volumeMounts: [{name: data, mountPath: /data}]
  volumes: [{name: data, emptyDir: {}}]
`);
  const files = (await until("kubectl logs clean", (r) => r.out.includes("\n/data/mine\n") || r.out.startsWith("/data/mine"), 60000));
  assert(/\/mine: No such file/.test(files), `the files of the next run: ${files}`);
  await gone("once", "crash", "nocmd", "clean");
});

check("an uncaught error in the worker of a pod", async () => {
  // it ends the VM of this pod, not the cluster: the pod starts again
  await tab.page.evaluate(() => {
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function (m, ...rest) {
      if (m?.type === "start" && m.hostname === "failing") {
        Worker.prototype.postMessage = postMessage;
        globalThis.failingWorker = this;
      }
      return postMessage.call(this, m, ...rest);
    };
  });
  const fail = (init) => tab.page.evaluate((o) => { globalThis.failingWorker.dispatchEvent(new ErrorEvent("error", { cancelable: true, ...o })); }, init);
  await ok("kubectl run failing --image=busybox -- sleep 1000");
  await ready("failing");
  await fail({ message: "Uncaught Error: boom", filename: "https://example.com/vmworker.js", lineno: 1, colno: 2 });
  await until("kubectl get pod failing -o jsonpath='{.status.containerStatuses[0].restartCount} {.status.containerStatuses[0].lastState.terminated.message}'",
    (r) => r.out.trim() === "1 Uncaught Error: boom (vmworker.js:1:2)", 30000);
  await ready("failing");
  await gone("failing");
});

check("the worker that compiles for all pods ends", async () => {
  // the pods that run compile their code themselves then, and the next VM starts another worker
  await tab.page.evaluate(() => {
    const { postMessage } = Worker.prototype;
    globalThis.compilers = { all: [], stop: () => { Worker.prototype.postMessage = postMessage; } };
    Worker.prototype.postMessage = function (m, ...rest) {
      if (m?.type === "compile") globalThis.compilers.all.push(this);
      return postMessage.call(this, m, ...rest);
    };
  });
  const loop = (pod, n) => `kubectl exec ${pod} -- sh -c 'i=0; s=0; while [ $i -lt ${n} ]; do i=$((i+1)); s=$((s+i)); done; echo $s'`;
  const sum = (n) => `${n * (n + 1) / 2}\n`;
  await ok("kubectl run first --image=busybox -- sleep 1000; kubectl run second --image=busybox -- sleep 1000");
  await ready("first");
  await ready("second");
  assert(await ok(loop("first", 50000)) === sum(50000), "before");
  const both = ok(`${loop("first", 200000)} & ${loop("second", 200000)} & wait`);
  await sleep(300);
  await tab.page.evaluate(() => { globalThis.compilers.all.at(-1).dispatchEvent(new ErrorEvent("error", { cancelable: true, message: "Uncaught Error: boom" })); });
  assert(await both === sum(200000).repeat(2), "meanwhile");
  await ok("kubectl run next --image=busybox -- sleep 1000");
  await ready("next");
  assert(await ok(loop("next", 50000)) === sum(50000), "after");
  const workers = () => tab.page.evaluate(() => new Set(globalThis.compilers.all).size);
  for (let i = 0; await workers() < 2; i++) { assert(i < 100, "no other worker"); await sleep(100); }
  await tab.page.evaluate(() => { globalThis.compilers.stop(); });
  await gone("first", "second", "next");
});

check("a CPU limit of 2: two cores, memory, files and network, the end of its process", async () => {
  // in Chromium only (ctab/isolated.ts), else it has one core
  const several = await tab.page.evaluate(() => !!navigator.userAgentData && navigator.hardwareConcurrency > 1);
  const pod = (name, cpu) => `---
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  terminationGracePeriodSeconds: 1
  containers:
  - name: main
    image: busybox
    command: [sh, -c, "httpd -h /page; exec sleep 100000"]
    resources: {requests: {cpu: 10m}, limits: {cpu: ${cpu}, memory: 300Mi}}
    volumeMounts: [{name: page, mountPath: /page}, {name: files, mountPath: /files}]
  volumes: [{name: page, configMap: {name: page}}, {name: files, ${name === "one" ? "emptyDir: {}" : "persistentVolumeClaim: {claimName: files}"}}]
`;
  await apply(`
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: files}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 64Mi}}}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: page}
data: {index.html: hello}
${pod("two", 2)}${pod("one", "1500m")}`);
  const machine = async (name) => {
    await ready(name);
    return (await ok(`kubectl exec ${name} -- sh -c 'nproc; grep MemTotal /proc/meminfo'`)).match(/(\d+)\s+MemTotal: +(\d+)/).slice(1).map(Number);
  };
  const [[cores, kib], [one, kibOne]] = [await machine("two"), await machine("one")];
  assert(cores === (several ? 2 : 1) && one === 1, `${cores} and ${one} cores`);
  assert(Math.abs(kib - kibOne) < 10240, `${kib} and ${kibOne} KiB`);
  // both cores work
  const stat = await ok("kubectl exec two -- sh -c 'for i in 1 2; do (j=0; while [ $j -lt 100000 ]; do j=$((j+1)); done) & done; wait; cat /proc/stat'");
  const user = [...stat.matchAll(/^cpu\d+ (\d+)/gm)].map((m) => Number(m[1]));
  assert(user.length === cores && Math.min(...user) > 10, stat);
  const sum = await ok("seq 1 500000 > /tmp/numbers; md5sum < /tmp/numbers");
  assert(await ok("kubectl exec -i two -- sh -c 'tee /files/file | md5sum' < /tmp/numbers") === sum, "exec -i");
  const ip = await podIP("two");
  for (const c of [`wget -qO- http://${ip}`, `kubectl exec one -- wget -qO- http://${ip}`, `kubectl exec two -- wget -qO- http://${await podIP("one")}`]) assert((await ok(c)).trim() === "hello", c);
  if (several) {
    // the browser ends the process of the machine, for example for lack of memory: the pod starts again
    await sleep(4000); // until the volume is written back
    const frame = await tab.context.newCDPSession(tab.page.frames().find((f) => f.url().endsWith("/isolated")));
    void frame.send("Page.crash").catch(() => {});
    await until("kubectl get pod two -o jsonpath='{.status.containerStatuses[0].restartCount} {.status.containerStatuses[0].lastState.terminated.message}'",
      (r) => r.out.trim() === "1 the browser ended the process of the VM", 30000);
    assert((await machine("two"))[0] === 2, "one core after the restart");
  }
  // a pod with one core has the files
  await ok("kubectl delete pod two one", 60000);
  await apply(pod("reader", 1));
  await ready("reader");
  assert(await ok("kubectl exec reader -- sh -c 'md5sum < /files/file'") === sum, "the file of the volume");
  await ok("kubectl delete pod reader; kubectl delete pvc files; kubectl delete configmap page", 60000);
});

check("memory limit, OOM", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: small}
spec:
  restartPolicy: Never
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "grep MemTotal /proc/meminfo; sleep 2; tail /dev/zero; echo tail=$?"]
    resources: {limits: {memory: 160Mi}}
`);
  const out = await until("kubectl logs small", (r) => /MemTotal/.test(r.out), 60000);
  const kb = Number(out.match(/MemTotal:\s+(\d+)/)[1]);
  assert(kb > 150 * 1024 && kb <= 184 * 1024, `MemTotal ${kb} kB with a limit of 160Mi`);
  // the kernel kills the program that took all memory, and the container with it
  const t = Date.now();
  await phase("small", "Failed", 120000);
  const end = JSON.parse(await ok("kubectl get pod small -o jsonpath='{.status.containerStatuses[0].state.terminated}'"));
  assert(end.reason === "OOMKilled" && end.exitCode === 137, JSON.stringify(end));
  assert(!(await ok("kubectl logs small")).includes("tail="), "the shell went on");
  if (process.env.VERBOSE) console.log(`killed after ${((Date.now() - t) / 1000).toFixed(1)} s`);
  await gone("small");
});

check("eviction for ephemeral storage", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: full}
spec:
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "dd if=/dev/zero of=/cache/file bs=1M count=10; exec sleep 3600"]
    resources: {limits: {ephemeral-storage: 1Gi}} # the scheduler looks for a node with as much
    volumeMounts: [{name: cache, mountPath: /cache}]
  volumes:
  - name: cache
    emptyDir: {sizeLimit: 5Mi}
`);
  // the kubelet looks every 10 seconds
  await phase("full", "Failed", 60000);
  const { reason, message } = JSON.parse(await ok("kubectl get pod full -o jsonpath='{.status}'"));
  assert(reason === "Evicted" && message === 'Usage of EmptyDir volume "cache" exceeds the limit "5Mi". ', `${reason}: ${message}`);
  await gone("full");
});

check("df", async () => {
  const mounts = await ok("kubectl exec web -- sh -c 'grep \" / \" /proc/mounts'");
  assert(mounts.includes("overlay / tabfs"), mounts);
  const out = await ok("kubectl exec web -- df -k /");
  const m = out.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)/m);
  assert(m && m[1] === "overlay" && Number(m[2]) > 1024 * 1024 && Number(m[3]) > 50 * 1024, out);
  const before = Number(m[3]);
  await ok("kubectl exec web -- sh -c 'head -c 8388608 /dev/zero > /tmp/big; sync'");
  const after = Number((await ok("kubectl exec web -- df -k /")).match(/^(\S+)\s+(\d+)\s+(\d+)/m)[3]);
  assert(after - before >= 8000 && after - before < 9000, `used ${before} -> ${after} kB after 8 MiB`);
});

check("kubectl debug", async () => {
  await ok("kubectl debug web --image=busybox -c dbg -- sh -c 'echo debug-in; ls /bin/busybox; wget -qO- http://127.0.0.1/ | grep -c nginx; sleep 3600'", 120000);
  await until("kubectl logs web -c dbg", (r) => r.out.includes("debug-in") && r.out.includes("/bin/busybox") && /^[1-9]\d*$/m.test(r.out), 120000);
  assert((await ok("kubectl exec web -c dbg -- uname -m")).trim() === "aarch64", "exec in the debug container");
  // its own processes, or those of the container of --target
  const comm = await ok("kubectl exec web -c dbg -- cat /proc/1/comm");
  assert(["sh", "sleep"].includes(comm.trim()), `PID 1 of the debug container: ${comm}`);
  await ok("kubectl debug web --image=busybox -c dbg2 --target=web -- sleep 3600", 120000);
  await until("kubectl exec web -c dbg2 -- cat /proc/1/comm", (r) => r.out.trim() === "nginx", 120000);
  assert((await ok("kubectl exec web -c dbg2 -- ls /proc/1/root/etc/nginx")).includes("nginx.conf"), "the root of the target");
});

check("PID namespaces", async () => {
  assert((await ok("kubectl exec web -c web -- cat /proc/1/comm")).trim() === "nginx", "PID 1 is the program of the container");
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: pids}
spec:
  shareProcessNamespace: true
  containers:
  - {name: a, image: busybox, command: [sleep, "3601"]}
  - {name: b, image: busybox, command: [sleep, "3602"]}
`);
  await ok("kubectl wait --for=condition=Ready pod/pids --timeout=120s", 130000);
  const ps = await ok("kubectl exec pids -c a -- ps");
  assert(ps.includes("sleep 3601") && ps.includes("sleep 3602"), ps);
  await ok("kubectl delete pod pids --now");
});

check("graceful termination", async () => {
  // a failed liveness probe sends SIGTERM first; the container ends itself
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: grace}
spec:
  terminationGracePeriodSeconds: 20
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "trap 'echo got-term; exit 0' TERM; echo up; while :; do sleep 0.2; done"]
    livenessProbe: {exec: {command: [test, -f, /tmp/alive]}, initialDelaySeconds: 2, periodSeconds: 1, failureThreshold: 1}
`);
  await until("kubectl logs grace --previous", (r) => r.out.includes("got-term"), 90000);
  const t = Date.now();
  await ok("kubectl delete pod grace", 60000);
  const s = (Date.now() - t) / 1000;
  assert(s < 10, `the delete took ${s.toFixed(1)} s`);
});

check("the end of a pod: preStop, the stop signal of the image, sidecars last", async () => {
  // the sidecar needs 4 s after its SIGTERM: time to read the logs of the others
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: end}
spec:
  initContainers:
  - name: side
    image: busybox
    restartPolicy: Always
    command: [sh, -c, "trap 'echo side-term; sleep 4; exit 0' TERM; while :; do sleep 0.2; done"]
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "trap 'echo got-term; exit 3' TERM; echo up; while :; do sleep 0.2; done"]
    lifecycle: {preStop: {exec: {command: [sh, -c, "echo pre-stop > /proc/1/fd/1; sleep 1"]}}}
  - {name: web, image: nginx}
`);
  await ready("end");
  // the shell that starts nginx ignores the signal
  await until("kubectl logs end -c web", (r) => r.out.includes("start worker process"), 20000);
  const t = Date.now();
  await ok("kubectl delete pod end --wait=false");
  const logs = await until("kubectl logs end -c c", (r) => r.out.includes("got-term"), 20000);
  assert(/up\s+pre-stop\s+got-term/.test(logs), logs);
  await until("kubectl logs end -c web", (r) => r.out.includes("SIGQUIT"), 10000);
  await until("kubectl logs end -c side", (r) => r.out.includes("side-term"), 10000);
  const state = await ok("kubectl get pod end -o jsonpath='{.status.phase} {.status.containerStatuses[0].state.terminated.exitCode} {.status.containerStatuses[1].state.terminated.exitCode} {.status.initContainerStatuses[0].state.running.startedAt}'");
  assert(/^Running 3 0 \d{4}-/.test(state), state);
  await until("kubectl get pod end", (r) => r.code !== 0, 30000);
  const s = (Date.now() - t) / 1000;
  assert(s < 20, `the pod took ${s.toFixed(1)} s to stop`);
});

check("the grace period: SIGKILL at its end, and a shorter one", async () => {
  // PID 1 ignores SIGTERM without a handler
  await ok("kubectl run stubborn --image=busybox --restart=Never -- sleep 3600");
  await ready("stubborn");
  await ok("kubectl delete pod stubborn --wait=false");
  await sleep(3000);
  const left = await ok("kubectl get pod stubborn -o jsonpath='{.metadata.deletionTimestamp} {.status.containerStatuses[0].state.running.startedAt}'");
  assert(/^\d{4}-\S+ \d{4}-/.test(left), `stopped before its grace period: ${left}`);
  const t = Date.now();
  await ok("kubectl delete pod stubborn --now", 60000);
  const s = (Date.now() - t) / 1000;
  assert(s < 8, `the second delete took ${s.toFixed(1)} s`);
});

check("postStart", async () => {
  // a container starts after the hook of the one before
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: hooks}
spec:
  containers:
  - name: a
    image: nginx
    lifecycle: {postStart: {exec: {command: [sh, -c, "sleep 2; echo from-the-hook > /usr/share/nginx/html/index.html"]}}}
  - {name: b, image: busybox, command: [sh, -c, "wget -qO- 127.0.0.1; sleep 3600"]}
---
apiVersion: v1
kind: Pod
metadata: {name: badhook}
spec:
  restartPolicy: Never
  terminationGracePeriodSeconds: 3
  containers:
  - name: a
    image: busybox
    command: [sleep, "3600"]
    lifecycle: {postStart: {exec: {command: ["false"]}}}
`);
  await until("kubectl logs hooks -c b", (r) => r.out.includes("from-the-hook"));
  await ready("hooks");
  await until("kubectl get events --field-selector involvedObject.name=badhook -o jsonpath='{range .items[*]}{.reason}: {.message}{\"\\n\"}{end}'", (r) => r.out.includes("FailedPostStartHook: PostStartHook failed") && r.out.includes("Killing: FailedPostStartHook"));
  await phase("badhook", "Failed", 60000);
  await gone("hooks", "badhook");
});

check("kubectl top and the HorizontalPodAutoscaler, with metrics-server", async () => {
  const yaml = fs.readFileSync(path.join(__dirname, "../examples/metrics-server.yaml"), "utf8");
  await apply(`${yaml.replace(/initialDelaySeconds: 20\n +periodSeconds: 10/, "periodSeconds: 2")}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: busy}
spec:
  selector: {matchLabels: {app: busy}}
  template:
    metadata: {labels: {app: busy}}
    spec:
      terminationGracePeriodSeconds: 0
      containers:
      - {name: c, image: busybox, command: [sh, -c, "while :; do :; done"], resources: {requests: {cpu: 100m}}}
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: busy}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: busy}
  minReplicas: 1
  maxReplicas: 2
  metrics: [{type: Resource, resource: {name: cpu, target: {type: Utilization, averageUtilization: 50}}}]
`);
  // a pod asks the kubelet of its node, which asks who that is
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: asks}
spec:
  terminationGracePeriodSeconds: 0
  containers: [{name: c, image: busybox, command: [sleep, "3600"]}]
`);
  await ready("asks");
  const ip = await ok("kubectl get pod asks -o jsonpath='{.status.hostIP}'");
  const ask = (args) => tab.sh(`kubectl exec asks -- sh -c "wget -T 5 -S --no-check-certificate -qO- ${args} 2>&1"`);
  assert((await ask(`https://${ip}:10250/metrics/resource`)).out.includes("401 Unauthorized"), "the kubelet answers without a token");
  assert((await ask(`--header \\"Authorization: Bearer \\$(cat /var/run/secrets/kubernetes.io/serviceaccount/token)\\" https://${ip}:10250/metrics/resource`)).out.includes("403 Forbidden"), "the kubelet answers everybody");
  assert((await ask(`http://${ip}:10251/`)).out.includes("Connection refused"), "another port of the node is open");
  await until("kubectl top pods --containers", (r) => { const cpu = /^busy-\S+ +c +(\d+)m +\d+Mi/m.exec(r.out); return cpu && +cpu[1] > 200; }, 90000);
  assert(/^tab-1 +\d+m +\d+% +\d+Mi/m.test(await ok("kubectl top nodes")), "kubectl top nodes");
  await until("kubectl get hpa busy", (r) => /cpu: \d{3,}%\/50% +1 +2 +2 /.test(r.out), 60000);
  await ok("kubectl delete hpa busy; kubectl delete deployment busy; kubectl delete pod asks; kubectl delete deployment -n kube-system metrics-server; kubectl delete apiservice v1beta1.metrics.k8s.io");
  await until("kubectl get pods -A", (r) => !/busy|metrics-server/.test(r.out), 60000);
});

check("image of another platform", async () => {
  // an image of one platform only (page.mjs makes it)
  await ok("kubectl run foreign --image=test/only-386 --restart=Never -- true");
  const out = await until("kubectl get events --field-selector involvedObject.name=foreign -o jsonpath='{range .items[*]}{.message}{\"\\n\"}{end}'", (r) => /no match for platform/.test(r.out), 60000);
  assert(out.includes("linux/arm64 images"), out);
  await gone("foreign");
});

check("the image of a pod changes: after a typo, while it runs", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: fix}
spec:
  restartPolicy: Never
  terminationGracePeriodSeconds: 5
  containers:
  - {name: web, image: Nginx, envFrom: [{configMapRef: {name: fix}}]}
  - {name: side, image: busybox, command: [sh, -c, "echo side; exec sleep 100000"]}
`);
  const get = async (path) => (await ok(`kubectl get pod fix -o jsonpath='{${path}}'`)).trim();
  const image = (name) => ok(`kubectl set image pod/fix web=${name}`);
  await until("kubectl get pod fix --no-headers", (r) => /InvalidImageName/.test(r.out), 20000);
  const exec = await sh("kubectl exec fix -- true");
  assert(exec.out.includes('unable to upgrade connection: container not found ("web")'), exec.out);
  await image("nginx");
  await until("kubectl get pod fix --no-headers", (r) => /CreateContainerConfigError/.test(r.out), 20000);
  await ok("kubectl create configmap fix --from-literal=A=b");
  await ready("fix");
  const side = await get(".status.containerStatuses[1].containerID"), ip = await podIP("fix");
  await until(`wget -qO- ${ip}`, (r) => r.out.includes("Welcome to nginx"), 10000);
  await image("prom/node-exporter");
  await until(`wget -qO- ${ip}:9100/metrics`, (r) => /^node_uname_info/m.test(r.out), 60000);
  assert(!(await sh(`wget -qO- ${ip}`)).out.includes("nginx"), "nginx still runs");
  assert((await ok("kubectl exec fix -c web -- ls /bin")).includes("node_exporter"), "exec");
  assert((await ok("kubectl logs fix -c web")).includes("Listening on"), "logs");
  assert((await ok("kubectl logs fix -c web --previous")).includes("nginx"), "logs --previous");
  await image("test/missing");
  await until("kubectl get pod fix --no-headers", (r) => /ErrImagePull|ImagePullBackOff/.test(r.out), 30000);
  await image("nginx");
  await ready("fix");
  await until(`wget -qO- ${ip}`, (r) => r.out.includes("Welcome to nginx"), 10000);
  assert((await get(".status.containerStatuses[*].restartCount")) === "2 0", await get(".status.containerStatuses[*].restartCount"));
  assert((await get(".status.containerStatuses[1].containerID")) === side, "the other container started again");
  const events = await ok("kubectl get events --field-selector involvedObject.name=fix -o jsonpath='{range .items[*]}{.message}{\"\\n\"}{end}'");
  assert(events.includes("Container web definition changed, will be restarted"), events);
  await ok("kubectl delete configmap fix");
  await gone("fix");
});

check("resize of a running pod: CPU at once, memory with and without a restart", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: resize}
spec:
  terminationGracePeriodSeconds: 1
  containers:
  - name: main
    image: busybox
    command: [sleep, "100000"]
    resizePolicy:
    - {resourceName: cpu, restartPolicy: NotRequired}
    - {resourceName: memory, restartPolicy: RestartContainer}
    resources: {limits: {cpu: 100m, memory: 200Mi}}
  - name: side
    image: busybox
    command: [sleep, "100000"]
    resources: {limits: {cpu: 100m, memory: 100Mi}}
    volumeMounts: [{name: tmp, mountPath: /tmp}]
  volumes: [{name: tmp, emptyDir: {}}]
`);
  await ready("resize");
  const resize = (r, name = "main") => sh(`kubectl patch pod resize --subresource resize -p '{"spec":{"containers":[{"name":"${name}","resources":{"requests":${r},"limits":${r}}}]}}'`);
  const of = (i) => `kubectl get pod resize -o jsonpath='{.status.containerStatuses[${i}].resources.limits} {.status.containerStatuses[${i}].restartCount} {.status.conditions[?(@.type=="PodResizePending")].reason}'`, now = of(0);
  const total = async () => Number((await ok("kubectl exec resize -- cat /proc/meminfo")).match(/MemTotal: +(\d+)/)[1]) / 1024;
  const before = await total();
  assert((await resize('{"cpu":"200m"}')).code === 0, "patch");
  await until(now, (r) => r.out.trim() === '{"cpu":"200m","memory":"200Mi"} 0', 10000);
  assert((await resize('{"memory":"300Mi"}')).code === 0, "patch");
  await until(now, (r) => r.out.trim() === '{"cpu":"200m","memory":"300Mi"} 1', 20000);
  await ready("resize");
  const after = await total();
  assert(before < 324 && Math.abs(after - before - 100) < 10, `${before} -> ${after} MiB`);
  for (const [mib, diff] of [[400, 300], [150, 50]]) {
    assert((await resize(`{"memory":"${mib}Mi"}`, "side")).code === 0, "patch");
    await until(of(1), (r) => r.out.trim() === `{"cpu":"100m","memory":"${mib}Mi"} 0`, 20000);
    const got = await total();
    assert(Math.abs(got - after - diff) < 10, `${after} -> ${got} MiB with ${mib}Mi`);
  }
  const big = await resize('{"cpu":"1000"}');
  assert(big.code !== 0 && /enough allocatable resources: cpu, requested: 1000100/.test(big.out), JSON.stringify(big));
  const events = await ok("kubectl events --for pod/resize");
  assert(/ResizeStarted/.test(events) && /ResizeCompleted/.test(events) && /Container main resize requires restart/.test(events), events);
});

check("restart rules: of a container, of a pod in place, a readiness gate", async () => {
  await apply(`
apiVersion: v1
kind: Pod
metadata: {name: rules}
spec:
  restartPolicy: Never
  containers:
  - name: main
    image: busybox
    restartPolicy: Never
    restartPolicyRules: [{action: Restart, exitCodes: {operator: In, values: [42]}}]
    command: [sh, -c, "echo x >> /d/runs; [ $(wc -l < /d/runs) = 2 ] || exit 42"]
    volumeMounts: [{name: d, mountPath: /d}]
  volumes: [{name: d, emptyDir: {}}]
---
apiVersion: v1
kind: Pod
metadata: {name: again}
spec:
  restartPolicy: Never
  readinessGates: [{conditionType: example.com/gate}]
  initContainers:
  - name: setup
    image: busybox
    command: [sh, -c, "echo x >> /d/runs"]
    volumeMounts: [{name: d, mountPath: /d}]
  - name: watch
    image: busybox
    restartPolicy: Always
    restartPolicyRules: [{action: RestartAllContainers, exitCodes: {operator: In, values: [88]}}]
    command: [sh, -c, "[ $(wc -l < /d/runs) = 2 ] && exec sleep 100000; sleep 2; exit 88"]
    volumeMounts: [{name: d, mountPath: /d}]
  containers:
  - {name: main, image: busybox, command: [sh, -c, "echo main; exec sleep 100000"]}
  volumes: [{name: d, emptyDir: {}}]
`);
  const get = async (path) => (await ok(`kubectl get pod again -o jsonpath='{${path}}'`)).trim();
  await until("kubectl get pod again -o jsonpath='{.status.initContainerStatuses[*].restartCount} {.status.containerStatuses[0].restartCount} {.status.containerStatuses[0].ready}'",
    (r) => r.out.trim() === "1 1 1 true", 60000);
  assert((await ok("kubectl exec again -c watch -- cat /d/runs")) === "x\nx\n", "the volume");
  assert((await get(".status.containerStatuses[0].lastState.terminated.reason")) === "RestartingAllContainers", await get(".status"));
  const describe = await ok("kubectl describe pod again");
  assert(/ReadinessGatesNotReady|corresponding condition of pod readiness gate/.test(await get(".status.conditions")) && /^ +Ready +False/m.test(describe), describe);
  await ok(`kubectl patch pod again --subresource=status --type=strategic -p '{"status":{"conditions":[{"type":"example.com/gate","status":"True"}]}}'`);
  await ready("again");
  await until("kubectl get pod rules -o jsonpath='{.status.phase} {.status.containerStatuses[0].restartCount}'", (r) => r.out.trim() === "Succeeded 1", 60000);
  await gone("again", "rules");
});

check("images of other registries: a mirror, none", async () => {
  await ok("kubectl run other --image=ghcr.io/library/busybox:1.37-musl --restart=Never -- echo from ghcr.io");
  await until("kubectl logs other", (r) => r.out.includes("from ghcr.io"));
  // a copy of Docker Hub, which has no mirror of its own
  await ok("kubectl run copy --image=public.ecr.aws/docker/library/busybox:1.37-musl --restart=Never -- echo from the copy");
  await until("kubectl logs copy", (r) => r.out.includes("from the copy"));
  await until("kubectl get pod copy -o jsonpath='{.status.containerStatuses[0].imageID}'", (r) => r.out.includes("public.ecr.aws/docker/library/busybox@sha256:"), 5000);
  await ok("kubectl run none --image=registry.invalid/a/b:1 --restart=Never");
  await until("kubectl describe pod none", (r) => r.out.includes("the page has no registry mirror for registry.invalid"));
  await ok("kubectl delete pod other copy none --now");
});

check("helm", async () => {
  await ok("helm create demo");
  const image = "--set image.tag=alpine";
  let out = await ok(`helm install demo ./demo ${image} --wait --timeout 60s`);
  assert(/STATUS: .*deployed/.test(out) && out.includes("kubectl --namespace default port-forward"), out);
  await until("helm test demo", (r) => /Phase: .*Succeeded/.test(r.out));
  await ok(`echo '{replicaCount: 2, podLabels: {a: b}}' | helm upgrade demo ./demo ${image} -f - --wait`);
  out = await ok("helm list -o json | jq -r '.[] | .name, .revision, .status'; kubectl get deploy demo -o jsonpath='{.spec.replicas}'");
  assert(out === "demo\n2\ndeployed\n2", out);
  out = await ok("kubectl get deploy demo -o yaml --show-managed-fields | grep manager: | sort -u");
  assert(out.includes("manager: helm\n"), out);
  await ok("helm rollback demo 1 --wait");
  out = await ok("helm history demo -o json | jq -c 'map(.status)' | cat");
  assert(out === '["superseded","superseded","deployed"]\n', out);
  // Ctrl-C while it waits for a pod that cannot start
  await tab.type("helm install slow ./demo --set image.repository=registry.invalid/a --wait\r");
  await sleep(5000);
  await tab.type("\x03");
  await tab.shows((text) => /Release slow has been cancelled\.\n(.*\n)*.*\$ *$/.test(text.trimEnd()));
  await ok("helm uninstall demo slow --wait --timeout 60s");
  // a registry with a login: the newest version, and a pull into a file
  out = await ok("helm show chart oci://ghcr.io/envoyproxy/gateway-helm");
  assert(/^version: \d/m.test(out), out);
  await ok("helm pull oci://ghcr.io/envoyproxy/gateway-helm --version 1.10.1 && helm template g gateway-helm-1.10.1.tgz | grep 'kind: Deployment'");
  const r = await sh("helm install x oci://registry.invalid/a/b");
  assert(r.code === 1 && r.out.includes("the page has no registry mirror for registry.invalid"), r.out);
  await ok("rm -r demo gateway-helm-1.10.1.tgz");
});

check("restart of a pod with the image present", async () => {
  await ok("kubectl run again --image=nginx --image-pull-policy=IfNotPresent");
  await ready("again", 60000);
  const out = await ok("kubectl get events --field-selector involvedObject.name=again -o jsonpath='{range .items[*]}{.message}{\"\\n\"}{end}'");
  assert(out.includes("already present on machine"), out);
  await gone("again", "web");
});

check("a browser that is too old", async () => {
  // the cluster runs, and a pod says what is missing
  const other = await openTab({ url: process.env.URL, query: "old" });
  try {
    await other.shows((text) => text.replace(/\s+/g, " ").includes("Chrome 137, Firefox 153 or Safari 27"));
    await other.sh("kubectl run web --image=nginx");
    const r = await other.until("kubectl get pod web; kubectl get events --field-selector involvedObject.name=web", (x) => /CreatePodSandboxError/.test(x.out) && /FailedCreatePodSandBox.*too old/.test(x.out), 30000);
    assert(r.ok, r.out);
  } finally {
    await other.close();
  }
});

check("the terminal on a phone: keys, a word that is not finished, the finger", async () => {
  const phone = await openTab({ url: process.env.URL, query: "phone" });
  const press = (name) => phone.page.evaluate((n) => document.querySelector(`.tabernetes-keys [aria-label="${n}"]`).click(), name);
  const last = (want) => phone.shows((t) => t.split("\n").at(-1).endsWith(want));
  try {
    // The keyboard of Android composes a word, and Tab finishes it.
    await phone.page.evaluate(async () => {
      const input = document.querySelector(".xterm-helper-textarea");
      input.focus();
      input.dispatchEvent(new CompositionEvent("compositionstart"));
      input.value = "kubectl vers";
      input.dispatchEvent(new CompositionEvent("compositionupdate", { data: input.value }));
      await new Promise((r) => setTimeout(r, 50));
    });
    await press("Tab");
    await last("$ kubectl version");
    await press("Control C");
    await last("$");
    await phone.type("sleep 60\r");
    await press("Control C"); // right after Enter: it must not get lost
    await phone.shows((t) => /sleep 60\n\^C\n.*\$$/.test(t));
    await phone.type("seq 1 500\r");
    await phone.shows((t) => /\n500\n.*\$$/.test(t));
    await press("Up");
    await last("$ seq 1 500");
    const scrolled = await phone.page.evaluate(() => {
      const { term } = globalThis.tabernetesTerminal, target = document.querySelector(".xterm-screen");
      // Firefox without a touch screen, WebKitGTK
      try { new Touch({ identifier: 1, target }); } catch { return true; }
      const touch = (type, y) => {
        const touches = type === "touchend" ? [] : [new Touch({ identifier: 1, target, clientX: 50, clientY: y })];
        target.dispatchEvent(new TouchEvent(type, { touches, bubbles: true, cancelable: true }));
      };
      const before = term.buffer.active.viewportY;
      touch("touchstart", 100);
      for (let y = 110; y <= 300; y += 10) touch("touchmove", y);
      touch("touchend");
      return term.buffer.active.viewportY < before;
    });
    assert(scrolled, "the finger did not scroll");
  } finally {
    await phone.close();
  }
});

check("keys typed while a command runs", async () => {
  await tab.type("sleep 1\r");
  await tab.type("echo a$((1+1))\rkubectl exec -it web -- sh\r");
  await tab.type("echo b$((1+1))\rexit\r"); // for the shell in the pod
  await tab.shows((t) => /\$ echo a[^]*\na2\n[^]*exec -it[^]*b2\n[^]*\n.*\$$/.test(t));
  // Ctrl-C drops them
  await tab.type("\x03");
  await tab.type("sleep 5\recho never");
  await tab.type("\x03");
  await tab.shows((t) => /sleep 5\n\^C\n.*\$$/.test(t));
});

check("a loop without a sleep: pods start meanwhile, Ctrl-C ends it", async () => {
  await ok("kubectl create deployment loop --image=nginx --replicas=2");
  await ok("until [ \"$(kubectl get deployment loop -o jsonpath='{.status.readyReplicas}')\" = 2 ]; do :; done", 20000);
  await ok("kubectl delete deployment loop");
  await tab.type("while :; do :; done\r");
  await sleep(500);
  await tab.type("\x03");
  await ok("true", 10000);
});

check("a link to the page with commands", async () => {
  await tab.type("share 'echo a+b & echo c' 'echo d'\r");
  await tab.shows((t) => t.replaceAll("\n", "").includes("/#run=echo+a%2Bb+%26+echo+c&run=echo+d"));
  const other = await openTab({ url: process.env.URL, query: "x#run=echo+1&run=echo+%E2%80%AE2%0A3" });
  const last = (want) => other.shows((t) => t.split("\n").at(-1).endsWith(want));
  try {
    await last("$ echo 1"); // on the prompt, it does not run before Enter
    assert(!(await other.page.evaluate(() => location.hash)), "the address keeps the commands");
    await other.type("\r");
    await last("$ echo  2 3"); // without the control characters
    await other.type("\x03");
    await last("$");
    // a link on the page, while a command runs
    await other.type("sleep 2\r");
    await other.page.evaluate(() => { location.hash = "#run=echo+later"; });
    const text = await last("$ echo later");
    assert(!/^later$/m.test(text), text);
    await other.type("\r");
    await other.shows((t) => /\nlater\n.*\$$/.test(t));
  } finally {
    await other.close();
  }
});

(async () => {
  const logs = [];
  tab = await openTab({ url: process.env.URL, log: (l) => logs.push(l) });
  console.log(`prompt after ${tab.prompt} ms`);
  let failed = 0;
  for (const c of checks) {
    if (only.length && !only.some((o) => c.name.includes(o)) && c.name !== "pull and run nginx") continue;
    const t = Date.now();
    try {
      await c.fn();
      console.log(`pass  ${c.name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${c.name}: ${e.message}`);
      if (process.env.VERBOSE || process.env.CI) console.log(logs.splice(0).filter((l) => !l.includes("WebGL")).slice(-20).join("\n"));
    }
  }
  console.log(`${failed ? `${failed} failed` : "all passed"}`);
  await tab.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
