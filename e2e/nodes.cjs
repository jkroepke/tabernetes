#!/usr/bin/env node
// Pods on every kind of node in a browser reach each other, on the real page (page.mjs, as for node.cjs): one
// in the tab, one in another browser (join --remote), one on a real node (join --here), and with DOCKER_IMAGE (the node
// image for this machine) one on a node in Docker.
// TCP, UDP, ping, a Service and 8 MiB in every direction, the host network, a NetworkPolicy and the
// end of a pod. Takes about a minute and 4 GB of memory.
//
//   node nodes.cjs [URL of page.mjs]
//
// The node image must have the agent of this tree, as for node.cjs.
const { docker, startNode } = require("./dockernode.cjs");
const { ntfy, openGuest, openTab } = require("./tab.cjs");

const url = process.argv[2] ?? "http://127.0.0.1:8079";
const t0 = Date.now();
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${name}${ok ? "" : `: ${String(detail).trim().slice(-600)}`}`);
}
// The pods: a web server with 8 MiB, and a server that sends back what comes with UDP.
const pod = (name, node, extra = "") => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}, labels: {app: ${name}}}
spec:
  nodeName: ${node}
  terminationGracePeriodSeconds: 0
  ${extra}
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "mkdir /w; echo hello-${name} > /w/index.html; head -c 8388608 /dev/urandom > /w/f; udpsvd -E 0 7000 cat & exec httpd -f -p 8080 -h /w"]
---
apiVersion: v1
kind: Service
metadata: {name: ${name}}
spec:
  selector: {app: ${name}}
  ports: [{name: web, port: 80, targetPort: 8080}, {name: echo, port: 7000, protocol: UDP}]
---`;

(async () => {
  const relay = await ntfy();
  const tab = await openTab({ url });
  let guest, container;
  try {
    const link = await tab.page.evaluate(async (via) => (await globalThis.tabernetesTerminal.nodes.join({ remote: true, relay: via }, async () => true)).url, relay.url);
    guest = await openGuest(link, () => {});
    await guest.press();
    await guest.shows(/is the node browser-1/);
    await tab.type("join --here\r");
    const shown = await tab.shows((t) => /is Ready after|ended:|join: /.test(t), 120000).catch((e) => e.message);
    check("a browser and a real node join", /is Ready after/.test(shown), shown);

    const nodes = { tab: "tab-1", remote: "browser-1", here: "node-1" };
    if (process.env.DOCKER_IMAGE) {
      await tab.type("join\r");
      await tab.shows((t) => t.trimEnd().endsWith("accept line:"));
      const token = await tab.page.evaluate(() => globalThis.tabernetesLastJoin), node = await startNode(process.env.DOCKER_IMAGE, token);
      container = node.container;
      await tab.type(`${node.answer}\r`);
      nodes.docker = token.name;
      const ready = await tab.until(`kubectl wait --for=condition=Ready node/${token.name} --timeout=1s`, (x) => !x.code, 90000);
      check("a node in Docker joins", ready.ok, ready.out);
    }
    const names = Object.keys(nodes), hosts = names.filter((n) => n !== "remote").map((n) => `host${n}`);
    await tab.sh(`kubectl apply -f - <<'EOF'${names.map((n) => pod(n, nodes[n])).join("")}${hosts.map((n) => pod(n, nodes[n.slice(4)], "hostNetwork: true")).join("")}\nEOF`);
    let r = await tab.sh("kubectl wait --for=condition=Ready pod --all --timeout=90s");
    check("a pod on each", !r.code, r.out);
    const ips = {};
    for (const line of (await tab.sh("kubectl get pods -o jsonpath='{range .items[*]}{.metadata.name} {.status.podIP}{\"\\n\"}{end}'")).out.trim().split("\n")) { const [n, ip] = line.split(" "); ips[n] = ip; }
    // the rules of kube-proxy and flannel come a moment after the node is Ready
    await tab.until("kubectl exec here -- wget -T 2 -qO- http://hosthere", (x) => x.out.includes("hello-hosthere"), 30000);
    if (nodes.docker) await tab.until("kubectl exec docker -- wget -T 2 -qO- http://hostdocker", (x) => x.out.includes("hello-hostdocker"), 30000);

    const all = [...names, ...hosts];
    for (const from of names) {
      const others = all.filter((n) => n.replace("host", "") !== from); // not on the same node
      // each line starts with what it is, so that one command does it all
      r = await tab.sh(`kubectl exec ${from} -- sh -c '${others.map((to) => `(
echo "tcp ${to} $(wget -T 5 -qO- http://${ips[to]}:8080 2>&1)"
echo "udp ${to} $(echo ping-${to} | nc -u -w 1 ${ips[to]} 7000 2>&1)"
echo "service ${to} $(wget -T 5 -qO- http://${to} 2>&1)"
echo "udpservice ${to} $(echo ping-${to} | nc -u -w 1 ${to} 7000 2>&1)"
echo "ping ${to} $(ping -c 2 -s 4000 -W 2 ${ips[to]} | grep -o "[0-9]* packets received")"
echo "large ${to} $(wget -T 20 -qO- http://${ips[to]}:8080/f | md5sum)") &`).join("")} wait'`);
      const said = Object.fromEntries(r.out.split("\n").map((l) => { const [what, to, ...rest] = l.split(" "); return [`${what} ${to}`, rest.join(" ")]; }));
      for (const to of others) {
        const sum = (await tab.sh(`kubectl exec ${to} -- md5sum /w/f`)).out.slice(0, 32);
        const wants = { tcp: `hello-${to}`, udp: `ping-${to}`, service: `hello-${to}`, udpservice: `ping-${to}`, ping: "2 packets received", large: sum };
        const bad = Object.entries(wants).filter(([what, want]) => !said[`${what} ${to}`]?.includes(want)).map(([what]) => `${what}: ${said[`${what} ${to}`]}`);
        check(`${from} -> ${to}`, !bad.length, bad.join("; "));
      }
    }

    r = await tab.sh(`kubectl exec here -- sh -c 'wget -T 5 -qO- http://${ips.tab}:81; echo x | nc -u -w 1 ${ips.tab} 7001; wget -T 5 -qO- http://10.244.99.1'`);
    check("a closed port and an address without a pod, from the real node", /refused/.test(r.out) && /No route to host|unreachable/i.test(r.out), r.out);
    for (const n of hosts.slice(1)) {
      r = await tab.sh(`kubectl exec ${n} -- wget -T 5 -qO- http://$(kubectl get service tab -o jsonpath='{.spec.clusterIP}')`);
      check(`the node itself reaches a pod of the tab: ${n}`, r.out.includes("hello-tab"), r.out);
    }

    await tab.sh(`kubectl apply -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: tab}
spec: {podSelector: {matchLabels: {app: tab}}, ingress: [{from: [{podSelector: {matchLabels: {app: remote}}}]}]}
EOF`);
    r = await tab.until(`kubectl exec here -- wget -T 2 -qO- http://${ips.tab}:8080`, (x) => /timed out/.test(x.out), 10000);
    check("a NetworkPolicy keeps the real node out", r.ok, r.out);
    r = await tab.sh(`kubectl exec remote -- wget -T 5 -qO- http://${ips.tab}:8080`);
    check("and lets the other browser in", r.out.includes("hello-tab"), r.out);
    await tab.sh("kubectl delete networkpolicy tab");

    // an open connection ends with the pod at its other end
    // (state 01 of a connection to port 8080)
    const open = "kubectl exec here -- grep -c ' [0-9A-F]*:1F90 01 ' /proc/net/tcp";
    await tab.sh(`kubectl exec here -- sh -c 'mkfifo /p; (sleep 60 > /p & nc ${ips.remote} 8080 < /p) > /dev/null 2>&1 &'`);
    r = await tab.until(open, (x) => /^1/.test(x.out), 5000);
    check("a connection stays open", r.ok, r.out);
    await tab.sh("kubectl delete pod remote --now");
    r = await tab.until(open, (x) => /^0/.test(x.out), 5000);
    check("and ends with the pod at its other end", r.ok, r.out);
  } finally {
    if (container) {
      if (failed) console.log(docker("exec", container, "sh", "-c", "cat /proc/net/route /run/flannel/subnet.env"), docker("logs", "--tail", "40", container));
      docker("rm", "-f", container);
    }
    await guest?.close();
    await tab.close();
    relay.close();
  }
  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
