#!/usr/bin/env node
// join --here on the real page (page.mjs with OUTSIDE_PORT=80), as check.cjs does it for the
// pods: two tabs with a real node each, pods on both, Services, cluster DNS and the VXLAN of
// flannel between them. Takes about two minutes and 6 GB of memory. Needs playwright (NODE_PATH).
// The first node has a CPU per core of this machine, at most 4. The page of the second one
// forbids the frame that this needs, so it has one.
//
//   node node.cjs [URL of page.mjs]
//
// The node image must have the agent of this tree (node/agent/vm.go).
const os = require("node:os");
const { openTab, prompt } = require("./tab.cjs");

const url = process.argv[2] ?? "http://127.0.0.1:8079";
const t0 = Date.now();
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${name}${ok ? "" : `: ${String(detail).trim().slice(-600)}`}`);
}
const on = (n) => `--overrides '{"spec":{"nodeName":"node-${n}"}}'`;

(async () => {
  const tab = await openTab({ url });
  try {
    const second = await tab.context.newPage();
    await second.goto(`${url}/?noframe`);
    await prompt(second);
    await tab.type("join --here\r");
    const shown = await tab.shows((t) => /is Ready after|ended:|join: /.test(t), 120000).catch((e) => e.message);
    check("join --here", /is Ready after/.test(shown), shown);
    await second.evaluate(() => globalThis.tabernetesTerminal.term.paste("join --here\r"));
    let r = await tab.until("kubectl wait --for=condition=Ready node/node-1 node/node-2 --timeout=1s", (x) => !x.code, 120000);
    check("a second node in another tab", r.ok, r.out);
    r = await tab.sh("kubectl get nodes node-1 node-2 -o jsonpath='{.items[*].status.capacity.cpu}'");
    check("the CPUs of both", r.out.trim() === `${process.env.FIREFOX ? 1 : Math.min(os.availableParallelism(), 4)} 1`, r.out);

    for (const n of [1, 2]) {
      await tab.sh(`kubectl run p${n} --image busybox ${on(n)} -- sh -c 'mkdir /w; echo hello-${n} > /w/index.html; dd if=/dev/urandom of=/w/f bs=1M count=8; httpd -f -p 80 -h /w'`);
      await tab.sh(`kubectl expose pod p${n} --port 80`);
    }
    r = await tab.sh("kubectl wait --for=condition=Ready pod/p1 pod/p2 --timeout=90s");
    check("a pod of Docker Hub on each", !r.code, r.out);
    r = await tab.until("kubectl get pods -n kube-system", (x) => /coredns\S*\s+1\/1/.test(x.out), 60000);
    check("CoreDNS runs on a node", r.ok, r.out);
    // its first connection is older than the rules of flanneld, and must not wait for its timeout of 30 s
    r = await tab.sh("kubectl get pods -n kube-system -l k8s-app=kube-dns -o jsonpath='{.items[0].status.containerStatuses[0].state.running.startedAt} {.items[0].status.conditions[?(@.type==\"Ready\")].lastTransitionTime}'");
    const [started, ready] = r.out.trim().split(" ").map((x) => Date.parse(x));
    check("and is Ready soon after its start", ready - started < 20000, r.out);
    r = await tab.sh("kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.name}={.status.containerStatuses[0].restartCount} {end}'");
    check("no container restarted", r.out.includes("flannel") && !/=[1-9]/.test(r.out), r.out);
    await tab.sh(`kubectl run beside --image busybox ${on(1)} -- sleep 9999; kubectl wait --for=condition=Ready pod/beside --timeout=60s`);
    r = await tab.until("kubectl exec beside -- wget -T 5 -qO- http://p1", (x) => x.out.includes("hello-1"), 20000);
    check("Service on the same node, by name", r.ok, r.out);
    r = await tab.until("kubectl exec p1 -- wget -T 5 -qO- http://p1", (x) => x.out.includes("hello-1"), 20000);
    check("a pod reaches itself through its Service", r.ok, r.out);
    r = await tab.until("kubectl exec p1 -- wget -T 5 -qO- http://p2", (x) => x.out.includes("hello-2"), 20000);
    check("Service on the other node, by name", r.ok, r.out);
    r = await tab.until("kubectl exec p2 -- wget -T 5 -qO- http://p1", (x) => x.out.includes("hello-1"), 20000); // kube-proxy of the second node may be later
    check("and back", r.ok, r.out);
    // Before flannel has its routes, the packets go through the workers (nodenet.go). They are lost for the
    // moment in which one node has its route and the other one has no VXLAN device yet. (-W: else ping waits
    // 10 s for a lost packet, and there is no second try.)
    r = await tab.until("kubectl exec -n kube-flannel ds/kube-flannel-ds -c kube-flannel -- ip route", (x) => /dev flannel/.test(x.out), 20000);
    check("flannel has its routes", r.ok, r.out);
    r = await tab.until("kubectl exec p1 -- ping -c 2 -W 2 $(kubectl get pod p2 -o jsonpath='{.status.podIP}')", (x) => / 0% packet loss/.test(x.out), 10000);
    check("ping between the nodes (VXLAN)", r.ok, r.out);
    // kube-network-policies: p1 is on the other node, and near on the same one
    await tab.sh(`kubectl run near --image busybox ${on(2)} -- sleep 9999; kubectl wait --for=condition=Ready pod/near --timeout=60s`);
    const policy = (from) => tab.sh(`kubectl apply -f - <<'EOF'
{apiVersion: networking.k8s.io/v1, kind: NetworkPolicy, metadata: {name: p2}, spec: {podSelector: {matchLabels: {run: p2}}, ingress: [
{from: [{podSelector: {matchLabels: {run: ${from}}}}]}]}}
EOF`);
    for (const [from, other] of [["p1", "near"], ["near", "p1"]]) {
      await policy(from);
      r = await tab.until(`kubectl exec ${other} -- wget -T 2 -qO- http://p2`, (x) => x.out.includes("timed out"), 20000);
      check(`a NetworkPolicy blocks a pod on the ${other === "p1" ? "other" : "same"} node`, r.ok, r.out);
      r = await tab.until(`kubectl exec ${from} -- wget -T 2 -qO- http://p2`, (x) => x.out.includes("hello-2"), 20000);
      check("and lets the other one through", r.ok, r.out);
    }
    await tab.sh("kubectl delete networkpolicy p2; kubectl delete pod near --now");
    await tab.sh("kubectl expose pod p2 --port 80 --name lb --type LoadBalancer");
    r = await tab.until("kubectl get service lb -o jsonpath='{.status.loadBalancer.ingress[0].ip}:{.spec.ports[0].nodePort}'", (x) => /^10\.0\.2\.\d+:\d+/.test(x.out), 20000);
    const [lb, nodePort] = r.out.trim().split(":");
    r = await tab.until(`kubectl exec p1 -- wget -T 5 -qO- http://${lb}`, (x) => x.out.includes("hello-2"), 10000);
    check("a load balancer, from a pod on the other node", r.ok, r.out);
    r = await tab.sh(`curl -s ${lb}; curl -s $(kubectl get node node-1 -o jsonpath='{.status.addresses[0].address}'):${nodePort}`);
    check("the load balancer and the NodePort of a node, from the terminal", r.out.match(/hello-2/g)?.length === 2, r.out);
    r = await tab.sh(`kubectl exec p1 -- sh -c 'wget -T 5 -qO- http://$(ip route | sed -n "s/default via //p" | cut -d" " -f1):${nodePort}'`);
    check("the NodePort of its own node, from a pod", r.out.includes("hello-2"), r.out);
    const sum = async (c) => (await tab.sh(c)).out.match(/^[0-9a-f]{32}/m)?.[0];
    const want = await sum("kubectl exec p2 -- md5sum /w/f"), got = await sum("kubectl exec p1 -- sh -c 'wget -T 30 -qO- http://p2/f | md5sum'");
    check("8 MiB between the nodes", want && want === got, `${want} ${got}`);
    // page.mjs has a mirror with a login, on another port and path, for ghcr.io
    await tab.sh(`kubectl run mirrored --image ghcr.io/library/busybox ${on(1)} -- sleep 9999`);
    r = await tab.sh("kubectl wait --for=condition=Ready pod/mirrored --timeout=60s");
    check("an image through the mirror of ghcr.io", !r.code, r.out + (await tab.sh("kubectl describe pod mirrored | tail -5")).out);
    // cluster.shell of the npm API: a terminal of its own
    r = await tab.page.evaluate(async () => {
      const el = document.body.appendChild(document.createElement("div"));
      const sh = await globalThis.cluster.shell("node-1", el, { command: ["/bin/sh", "-c", "read x; echo got-$x; exit 3"] });
      const b = sh.terminal.buffer.active;
      sh.terminal.paste("it\r");
      const code = await Promise.race([sh.exited, new Promise((f) => setTimeout(f, 10000, "no end"))]);
      await new Promise((f) => sh.terminal.write("", f));
      const text = Array.from({ length: b.length }, (_, y) => b.getLine(y).translateToString(true)).join("\n");
      sh.close();
      el.remove();
      return { code, text };
    }).catch((e) => ({ text: e.message }));
    check("a shell on the node", r.code === 3 && r.text.includes("got-it"), JSON.stringify(r));
    r = await tab.sh("kubectl exec p1 -- wget -T 5 -qO- http://x.localhost/outside");
    check("HTTP to the outside", r.out.includes("outside-ok"), r.out);
    r = await tab.sh("kubectl exec p1 -- wget -T 5 -qO- http://10.244.99.1; kubectl exec p1 -- nslookup -timeout=2 kubernetes.default.svc.cluster.local 10.96.99.1");
    check("the page does not answer for a pod or the DNS of a Service", /No route to host|Host is unreachable/.test(r.out) && /no servers could be reached|refused/.test(r.out), r.out);
    const start = Date.now();
    await tab.sh(`kubectl run again --image busybox ${on(1)} --image-pull-policy IfNotPresent -- sleep 9999`);
    r = await tab.sh("kubectl wait --for=condition=Ready pod/again --timeout=60s");
    check(`a pod with a present image: ${Date.now() - start} ms`, !r.code, r.out);

    await tab.type("unjoin node-1\r");
    r = await tab.until("kubectl get nodes", (x) => !/node-1/.test(x.out), 15000);
    check("unjoin", r.ok && /node-2/.test(r.out), r.out);
    // Now the browser has the whole node image before the start, so it has no late layers (linkLate in node/agent/vm.go)
    r = await tab.page.evaluate(async () => {
      let log = "";
      const { name } = await globalThis.cluster.join({ here: true, log: (t) => { log += t; } });
      for (const end = Date.now() + 60000; !log.includes(`${name} is Ready`) && Date.now() < end;) await new Promise((f) => setTimeout(f, 200));
      const el = document.body.appendChild(document.createElement("div"));
      const sh = await globalThis.cluster.shell(name, el, { command: ["/usr/local/bin/crictl", "--version"] });
      const code = await Promise.race([sh.exited, new Promise((f) => setTimeout(f, 10000, "no end"))]);
      await new Promise((f) => setTimeout(f, 2000));
      sh.close();
      el.remove();
      return { name, code, errors: log.split("\n").filter((l) => l.includes("crictl:")) };
    }).catch((e) => ({ errors: [e.message] }));
    check("a node that joins again has crictl", r.code === 0 && !r.errors.length, JSON.stringify(r));
    await second.close();
    r = await tab.until("kubectl get nodes", (x) => !/node-2/.test(x.out), 15000);
    check("the node of a closed tab goes", r.ok, r.out);
  } finally {
    await tab.close();
  }
  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
