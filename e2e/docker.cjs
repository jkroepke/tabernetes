#!/usr/bin/env node
// join on the real page (page.mjs) with the node image in Docker on this machine, which must have
// cgroup v2: a pod on the node, its logs, exec, a Service by its name and a memory limit, then a second node with cluster.join, and which of
// them is the gateway of a pod in the tab while they come and go. Takes about two minutes. Needs playwright (NODE_PATH).
//
//   node docker.cjs <node image> [URL of page.mjs]
const dgram = require("node:dgram"), fs = require("node:fs"), net = require("node:net"), os = require("node:os");
const { docker, startNode } = require("./dockernode.cjs");
const { openTab } = require("./tab.cjs");

const [image, url = "http://127.0.0.1:8079"] = process.argv.slice(2);
// what the pods in the tab reach through a node: this machine
const HOST = Object.values(os.networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal).address;
const TCP = 18080, UDP = 18082;
const t0 = Date.now();
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${name}${ok ? "" : `: ${String(detail).trim().slice(-1500)}`}`);
}
(async () => {
  const tab = await openTab({ url });
  let container;
  const containers = [];
  const server = net.createServer((c) => c.on("error", () => {}).write("hello\n")).listen(TCP, "0.0.0.0");
  const echo = dgram.createSocket("udp4").bind(UDP, HOST);
  echo.on("message", (m, from) => echo.send(m, from.port, from.address));
  try {
    await tab.type("join\r");
    await tab.shows((t) => t.trimEnd().endsWith("accept line:"));
    const { token, port, name } = await tab.page.evaluate(() => globalThis.tabernetesLastJoin);
    const run = async (token, port) => {
      const node = await startNode(image, { token, port }, "-gateway-allow", `${HOST}/32`);
      containers.push(container = node.container);
      return node.answer;
    };
    const answer = await run(token, port);
    check("the node answers", answer, docker("ps", "-a"));
    if (!answer) return;
    await tab.type(`${answer}\r`);
    const on = `--overrides '{"spec":{"nodeName":"${name}"}}'`;
    let r = await tab.until(`kubectl wait --for=condition=Ready node/${name} --timeout=1s`, (x) => !x.code, 90000);
    check("the node is Ready", r.ok, r.out);
    r = await tab.until("kubectl get pods -A --no-headers", (x) => x.out.trim() && !/ 0\/1 /.test(x.out), 90000);
    check("kube-proxy, flannel, CoreDNS, kube-network-policies and local-path-provisioner run", r.ok, r.ok || `${r.out}\n${(await tab.sh("kubectl logs -n kube-flannel ds/kube-flannel-ds --all-containers --tail 15")).out}`);
    await tab.sh(`kubectl run web --image nginx ${on} --port 80 --expose`);
    r = await tab.sh("kubectl wait --for=condition=Ready pod/web --timeout=100s", 120000);
    check("a pod of Docker Hub", !r.code, `${r.out}\n${(await tab.sh("kubectl describe pod web")).out}`);
    r = await tab.until("kubectl logs web", (x) => x.out.includes("start worker process"), 20000);
    check("kubectl logs", r.ok, r.out);
    r = await tab.sh("kubectl exec web -- cat /etc/os-release");
    check("kubectl exec", r.out.includes("Debian"), r.out);
    r = await tab.sh(`kubectl run visitor --image busybox ${on} --restart=Never -- sh -c 'wget -qO- -T 10 http://web'`);
    r = await tab.until("kubectl logs visitor", (x) => x.out.includes("Welcome to nginx"), 60000);
    check("a Service by its name", r.ok, r.out);
    // the check above needs br_netfilter if the pods are on a bridge, and the host has none (addons/flannel.yaml)
    r = await tab.until("kubectl exec web -- curl -sS -m 5 http://web", (x) => x.out.includes("Welcome to nginx"), 20000);
    check("a pod reaches itself through its Service", r.ok, r.out);
    // the node is the gateway of the pods in the tab (ctab/nodegateway.ts)
    await tab.sh(`kubectl run inside --image busybox --overrides '{"spec":{"nodeName":"tab-1"}}' -- sleep 9999; kubectl wait --for=condition=Ready pod/inside --timeout=60s`);
    r = await tab.until("kubectl exec inside -- sh -c 'sleep 3 | nc -w 5 github.com 22'", (x) => x.out.startsWith("SSH-2.0"), 30000);
    check("a pod in the tab reaches the internet through the node", r.ok, `${r.out}\n${(await tab.sh("kubectl exec inside -- nslookup github.com")).out}`);
    // and gets the images of registries without a mirror for it (node/agent/mirror.go)
    await tab.sh(`kubectl run pulled --image quay.io/prometheus/busybox --overrides '{"spec":{"nodeName":"tab-1"}}' -- sleep 9999`);
    r = await tab.sh("kubectl wait --for=condition=Ready pod/pulled --timeout=60s");
    check("an image of quay.io for the tab through the node", !r.code, `${r.out}\n${(await tab.sh("kubectl describe pod pulled")).out}`);
    // the packets between the pods here and in the tab (node/agent/podnet.go, web/src/nodepods.ts). e2e/nodes.cjs has all kinds of nodes.
    const server = (n, where) => `{apiVersion: v1, kind: Pod, metadata: {name: ${n}, labels: {run: ${n}}}, spec: {nodeName: ${where}, containers: [{name: c, image: busybox, command: [sh, -c, "mkdir /w; echo hello-${n} > /w/index.html; udpsvd -E 0 7000 cat & exec httpd -f -p 80 -h /w"]}]}}\n---\n`;
    await tab.sh(`kubectl apply -f - <<'EOF'\n${server("intab", "tab-1")}${server("indocker", name)}\nEOF`);
    await tab.sh("kubectl wait --for=condition=Ready pod/intab pod/indocker --timeout=60s; kubectl expose pod intab --port 80; kubectl expose pod indocker --port 80");
    const ip = async (pod) => (await tab.sh(`kubectl get pod ${pod} -o jsonpath='{.status.podIP}'`)).out;
    for (const [from, to] of [["indocker", "intab"], ["intab", "indocker"]]) {
      const at = await ip(to);
      r = await tab.until(`kubectl exec ${from} -- sh -c 'wget -T 3 -qO- http://${at}; echo datagram | nc -u -w 1 ${at} 7000; ping -c 2 -s 4000 -W 2 ${at}; wget -T 3 -qO- http://${to}'`,
        (x) => x.out.split(`hello-${to}`).length === 3 && x.out.includes("datagram") && x.out.includes("2 packets received"), 20000);
      check(`TCP, UDP, ping and a Service: ${from} -> ${to}`, r.ok, r.out);
    }
    r = await tab.sh(`kubectl exec intab -- wget -T 5 -qO- http://${await ip("indocker")}:81/; kubectl exec indocker -- wget -T 5 -qO- http://${await ip("intab")}:81/`);
    check("a closed port on both sides", r.out.split("Connection refused").length === 3, r.out);
    // the queue of nftables in the user namespace of the node
    const policy = (from) => tab.sh(`kubectl apply -f - <<'EOF'
{apiVersion: networking.k8s.io/v1, kind: NetworkPolicy, metadata: {name: web}, spec: {podSelector: {matchLabels: {run: web}}, ingress: [
{from: [{podSelector: {matchLabels: {run: ${from}}}}]}]}}
EOF`);
    const get = "kubectl exec client -- wget -qO- -T 2 http://web";
    await tab.sh(`kubectl run client --image busybox ${on} -- sleep 9999; kubectl wait --for=condition=Ready pod/client --timeout=60s`);
    await policy("nobody");
    r = await tab.until(get, (x) => x.out.includes("timed out"), 20000);
    check("a NetworkPolicy blocks a pod", r.ok, `${r.out}\n${(await tab.sh("kubectl logs -n kube-system ds/kube-network-policies --tail 30 | grep -v -e flag -e gate")).out}`);
    await policy("client");
    r = await tab.until(get, (x) => x.out.includes("Welcome to nginx"), 20000);
    check("and lets one through", r.ok, r.out);
    await policy("intab");
    r = await tab.until("kubectl exec intab -- wget -qO- -T 2 http://web", (x) => x.out.includes("Welcome to nginx"), 20000);
    check("and a pod of the tab, whose IP it sees", r.ok, r.out);
    r = await tab.until("kubectl exec inside -- wget -qO- -T 2 http://web", (x) => x.out.includes("timed out"), 20000);
    check("but not another one there", r.ok, r.out);
    await tab.sh("kubectl delete networkpolicy web");
    await tab.sh(`kubectl apply -f - <<'EOF'
{apiVersion: v1, kind: Pod, metadata: {name: hungry}, spec: {nodeName: ${name}, restartPolicy: Never, containers: [
{name: c, image: busybox, command: [tail, /dev/zero], resources: {limits: {memory: 32Mi}}}]}}
EOF`);
    r = await tab.until("kubectl get pod hungry -o jsonpath='{.status.containerStatuses[0].state.terminated.reason}'", (x) => x.out.includes("OOMKilled"), 60000);
    check("a memory limit", r.ok, `${r.out}\n${(await tab.sh("kubectl describe pod hungry")).out}`);
    // a container in the PID namespace of the node (node/agent/runc.go)
    r = await tab.sh(`kubectl debug node/${name} --image=busybox --profile=sysadmin -- sleep 9999`);
    const debug = /debugging pod (\S+)/.exec(r.out)?.[1];
    await tab.sh(`kubectl wait --for=condition=Ready pod/${debug} --timeout=60s`);
    r = await tab.sh(`kubectl exec ${debug} -- chroot /host ps`);
    check("kubectl debug node", r.out.includes("containerd") && r.out.includes("kubelet"), `${r.out}\n${(await tab.sh(`kubectl describe pod ${debug}`)).out}`);
    // the StorageClass local-path (addons/local-path-storage.yaml). The scheduler has to find the node: these pods have no nodeName.
    const claimed = (n, command) => `{apiVersion: v1, kind: Pod, metadata: {name: ${n}}, spec: {restartPolicy: Never, terminationGracePeriodSeconds: 0, volumes: [{name: v, persistentVolumeClaim: {claimName: ${n.split("-")[0]}}}], containers: [
{name: c, image: busybox, command: [sh, -c, "${command}"], volumeMounts: [{name: v, mountPath: /v}]}]}}\n---\n`;
    const claim = (n) => `{apiVersion: v1, kind: PersistentVolumeClaim, metadata: {name: ${n}}, spec: {storageClassName: local-path, accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}}\n---\n`;
    const succeeded = (n) => tab.until(`kubectl get pod ${n} -o jsonpath='{.status.phase} {.spec.nodeName}'`, (x) => x.out.startsWith("Succeeded"), 60000);
    const about = async (n) => (await tab.sh(`kubectl describe pvc,pod ${n}; kubectl logs -n local-path-storage -l app=local-path-provisioner --prefix --tail 30`)).out;
    await tab.sh(`kubectl apply -f - <<'EOF'\n${claim("data")}${claimed("data-write", "echo kept > /v/file")}\nEOF`);
    r = await succeeded("data-write");
    check("a pod writes to a claim of local-path", r.ok && r.out.endsWith(` ${name}`), `${r.out}\n${await about("data")}`);
    await tab.sh(`kubectl delete pod data-write; kubectl apply -f - <<'EOF'\n${claimed("data-read", "cat /v/file")}\nEOF`);
    await succeeded("data-read");
    r = await tab.sh("kubectl logs data-read");
    check("a new pod reads it", r.out.trim() === "kept", `${r.out}\n${await about("data")}`);
    const volumes = async () => (await tab.sh(`kubectl exec ${debug} -- ls /host/opt/local-path-provisioner`)).out.trim();
    check("the data is on the node", (await volumes()).includes("_default_data"), await volumes());
    await tab.sh("kubectl delete pod data-read; kubectl delete pvc data");
    r = await tab.until("kubectl get pv --no-headers", (x) => !x.out.includes("default/data"), 60000);
    check("and goes with the claim", r.ok && !(await volumes()), `${r.out}\n${await volumes()}\n${await about("data")}`);
    // the same with the calls for a page (cluster.join), as in a form, while the first node runs
    const first = container;
    const joinByCall = async () => {
      const command = await tab.page.evaluate(async () => {
        globalThis.joining = await globalThis.cluster.join({});
        return globalThis.joining.command;
      });
      return run(command.split(" ").pop(), command.match(/:(\d+)\/udp/)[1]);
    };
    const nodes = await tab.page.evaluate(async (a) => {
      const { cluster, joining } = globalThis;
      const slow = new Promise((_, reject) => { setTimeout(() => reject(new Error("not Ready after 90 s")), 90000); });
      try { await Promise.race([joining.accept(a), slow]); } catch (e) { return `${e.message}: ${JSON.stringify(cluster.nodes)}`; }
      return cluster.nodes.filter((n) => n.name === joining.name).map((n) => n.state).join();
    }, await joinByCall());
    check("cluster.join, accept and Ready, beside the first node", nodes === "connected", nodes);
    const second = container;
    // one of the two provisioners works
    r = await tab.sh("kubectl rollout status -n local-path-storage ds/local-path-provisioner --timeout=60s", 70000);
    check("a local-path-provisioner on each node", !r.code, r.out);
    const several = ["one", "two", "three", "four"];
    await tab.sh(`kubectl apply -f - <<'EOF'\n${several.map((n) => claim(n) + claimed(`${n}-write`, "echo kept > /v/file")).join("")}\nEOF`);
    for (const n of several) {
      r = await succeeded(`${n}-write`);
      check(`a claim with two nodes: ${n}`, r.ok, `${r.out}\n${await about(n)}`);
    }
    await tab.sh(`kubectl delete pod ${several.map((n) => `${n}-write`).join(" ")}; kubectl delete pvc ${several.join(" ")}`);
    r = await tab.until("kubectl get pv --no-headers", (x) => !/default\/(one|two|three|four)/.test(x.out), 60000);
    check("and their volumes go", r.ok, r.out);
    r = await tab.sh("kubectl get events -A --no-headers");
    const wrong = r.out.split("\n").filter((l) => /ProvisioningFailed|VolumeFailedDelete/.test(l)).join("\n");
    check("without an event of a second provisioner", !wrong, wrong);
    const holder = async () => (await tab.sh("kubectl get lease -n local-path-storage local-path-provisioner -o jsonpath='{.spec.holderIdentity}'")).out.trim();
    const leader = await holder();

    // which node has the connections of the pod to this machine
    const open = `:${TCP.toString(16).toUpperCase()} 01 `;
    const has = (c) => docker("exec", c, "sh", "-c", "cat /proc/[0-9]*/net/tcp 2>/dev/null; true").includes(open);
    const inside = (script) => tab.sh(`kubectl exec inside -- sh -c '${script}'`);
    // a connection that stays open: the pod does not end its side
    const hold = (n) => inside(`mkfifo /q${n}; nc ${HOST} ${TCP} <>/q${n} >/dev/null 2>&1 & sleep 2`);
    const held = async () => (await inside("cat /proc/net/tcp")).out.includes(open);
    const outside = async (through) => {
      const tcp = await tab.until(`kubectl exec inside -- sh -c 'sleep 1 | nc -w 3 ${HOST} ${TCP}'`, (x) => x.out.includes("hello"), 40000);
      check(`TCP ${through}`, tcp.ok, tcp.out);
      const rest = await inside(`echo datagram | nc -u -w 2 ${HOST} ${UDP}; ping -c 2 -W 3 ${HOST}; nslookup -type=a example.com`);
      check(`UDP, ping and DNS ${through}`, rest.out.includes("datagram") && rest.out.includes("2 packets received") && /Name:\s+example.com/.test(rest.out) && !rest.out.includes("192.168.87.1"), rest.out);
    };
    await outside("with two nodes");
    await hold(1);
    check("the pod goes through the node that came first", await held() && has(first) && !has(second), `${await held()} ${has(first)} ${has(second)}`);
    docker("stop", "-t", "20", first);
    r = await tab.until("kubectl exec inside -- cat /proc/net/tcp", (x) => !x.code && !x.out.includes(open), 10000);
    check("its open connection ends when that node stops", r.ok, r.out);
    await outside("through the second node");
    r = await tab.until("kubectl get nodes --no-headers", (x) => !x.out.includes(name), 30000);
    check("docker stop takes the node away", r.ok, r.out);
    // the provisioner of the first node had the Lease
    await tab.sh(`kubectl apply -f - <<'EOF'\n${claim("later")}${claimed("later-write", "echo kept > /v/file")}\nEOF`);
    r = await succeeded("later-write");
    const now = await holder();
    check(`the other local-path-provisioner takes over: ${leader} -> ${now}`, r.ok && leader && now && now !== leader, `${r.out}\n${await about("later")}`);
    await hold(2);
    const answered = await joinByCall();
    // only its agent has to run for this, not its kubelet
    await tab.page.evaluate((a) => { void globalThis.joining.accept(a).catch(() => {}); }, answered);
    await new Promise((res) => { setTimeout(res, 5000); });
    check("a node that comes back takes no connection away", await held() && has(second), `${await held()} ${has(second)}`);
    // without a goodbye: the browser gives up on the connection after about 15 s
    docker("kill", second);
    const t = Date.now();
    r = await tab.until(`kubectl exec inside -- sh -c 'sleep 1 | nc -w 3 ${HOST} ${TCP}'`, (x) => x.out.includes("hello"), 60000);
    check(`TCP again ${((Date.now() - t) / 1000).toFixed(0)} s after a crash of the second node`, r.ok, r.out);
    await outside("through the node that came back");
    const usage = await tab.page.evaluate(async () => (await globalThis.cluster.usage()).controlPlane);
    check("the network of the control plane", usage.received > 10000 && usage.sent > 10000, JSON.stringify(usage));
  } finally {
    if (failed && container) {
      console.log(docker("logs", "--tail", "40", container));
      // the events of a pod have only "not found" for a registry that did not answer
      docker("cp", `${container}:/var/log/containerd.log`, "/tmp/containerd.log");
      console.log(fs.readFileSync("/tmp/containerd.log", "utf8").split("\n").filter((l) => /level=(warning|error)|trying next host|fetch failed/.test(l)).slice(-20).join("\n"));
    }
    if (containers.length) docker("rm", "-f", ...containers);
    server.close();
    echo.close();
    await tab.close();
  }
  console.log(failed ? `${failed} failed` : "all passed");
})().then(() => process.exit(failed ? 1 : 0), (e) => { console.error(e); process.exit(2); });
