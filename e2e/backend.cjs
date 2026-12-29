#!/usr/bin/env node
// The option backend of createCluster, on the real page (page.mjs with BACKEND) with backend/: all images come through
// its mirror and index, and the pods reach the outside of the cluster through its gateway: TCP, UDP,
// ping and DNS, from a pod in the tab, one on a real node (join --here) and those of other browsers
// (join --remote), which find the cluster through its relay, one of them through its TURN server. The outside is this machine, so it needs no
// internet. Takes about 90 seconds.
//
//   (cd ../backend && go build -o /tmp/backend .)
//   BACKEND=http://127.0.0.1:8090#the-token-of-the-test node page.mjs &
//   BACKEND_BIN=/tmp/backend node backend.cjs [URL of page.mjs]
//
// The files of a GitHub release are the exception, they come from GitHub. ONLY=tab leaves the nodes out: a real one needs its image, as node.cjs does.
const crypto = require("node:crypto");
const dgram = require("node:dgram");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { openGuest, openTab } = require("./tab.cjs");

const url = process.argv[2] ?? "http://127.0.0.1:8079";
const t0 = Date.now();
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${name}${ok ? "" : `: ${String(detail).trim().slice(-600)}`}`);
}

// An address of this machine that is not 127.0.0.1, which a pod takes for itself
const HOST = Object.values(os.networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal).address;
const NAME = "outside.example", WEB = 18080, ECHO = 18081, UDP = 18082, DENIED = 18083, CLOSED = 18084, NS = 18053;
const file = crypto.randomBytes(32 << 20), sum = crypto.createHash("md5").update(file).digest("hex");

// the outside
const servers = [];
function outside() {
  servers.push(http.createServer((q, s) => {
    if (q.method === "POST") {
      const h = crypto.createHash("md5");
      q.on("data", (d) => h.update(d)).on("end", () => s.end(h.digest("hex")));
    } else s.end(q.url === "/file" ? file : `hello from ${q.headers.host}\n`);
  }).listen(WEB, "0.0.0.0"));
  // answers after the end of what the client sends
  servers.push(net.createServer({ allowHalfOpen: true }, (c) => {
    let got = "";
    c.on("data", (d) => { got += d; }).on("end", () => c.end(`all of it: ${got}`)).on("error", () => {});
  }).listen(ECHO, "0.0.0.0"));
  servers.push(http.createServer((q, s) => s.end("secret")).listen(DENIED, "0.0.0.0"));
  const echo = dgram.createSocket("udp4");
  echo.on("message", (m, from) => echo.send(m, from.port, from.address)).bind(UDP);
  // a name server that knows one name
  const ns = dgram.createSocket("udp4");
  ns.on("message", (q, from) => {
    let end = 12;
    const labels = [];
    while (q[end]) { labels.push(q.toString("latin1", end + 1, end + 1 + q[end])); end += q[end] + 1; }
    end += 5;
    const known = labels.join(".").toLowerCase() === NAME, a = known && q.readUInt16BE(end - 4) === 1;
    const head = Buffer.from([q[0], q[1], 0x81, known ? 0x80 : 0x83, 0, 1, 0, a ? 1 : 0, 0, 0, 0, 0]);
    const answer = a ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, ...HOST.split(".").map(Number)]) : Buffer.alloc(0);
    ns.send(Buffer.concat([head, q.subarray(12, end), answer]), from.port, from.address);
  }).bind(NS, "127.0.0.1");
  servers.push(echo, ns);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backend-"));
function startBackend() {
  const g = spawn(process.env.BACKEND_BIN, ["-features", "mirror,index,github,relay,gateway,turn", "-turn-ip", HOST, "-turn-host", HOST, "-turn-allow", HOST, "-gateway-dns", `127.0.0.1:${NS}`, "-gateway-allow", HOST, "-gateway-deny", `${HOST}:${DENIED}`, "-index-dir", dir,
    // the registries of page.mjs; the one of ghcr.io has a login
    "-registry-mirror", `docker.io=${url},ghcr.io=${url}/ghcr.io`], { env: { ...process.env, GATEWAY_TOKEN: "the-token-of-the-test", DOCKER_AUTH_CONFIG: JSON.stringify({ auths: { "ghcr.io": { auth: btoa("tabernetes:p@ss") } } }) }, stdio: ["ignore", "ignore", process.env.VERBOSE ? "inherit" : "pipe"] });
  g.stderr?.on("data", (d) => { for (const l of String(d).split("\n")) if (/ (WARN|ERROR) /.test(l)) console.log(`     backend: ${l}`); });
  g.on("error", (e) => { console.error(`BACKEND_BIN: ${e.message}`); process.exit(1); });
  return g;
}

const pod = (name, node) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}, labels: {app: ${name}}}
spec:
  nodeName: ${node}
  terminationGracePeriodSeconds: 0
  containers:
  - {name: c, image: busybox, command: [sleep, infinity]}
---`;

async function checkPod(tab, name) {
  const run = (script) => tab.sh(`kubectl exec ${name} -- sh -c '${script}'`);
  let r = await run(`wget -T 5 -qO- http://${NAME}:${WEB}/`);
  check(`${name}: HTTP on another port, by a name`, r.out === `hello from ${NAME}:${WEB}\n`, r.out);
  r = await run(`echo hello | nc -w 5 ${HOST} ${ECHO}`);
  check(`${name}: TCP with the end of one side`, r.out.includes("all of it: hello"), r.out);
  let t = Date.now();
  r = await run(`wget -T 20 -qO- http://${NAME}:${WEB}/file | md5sum`);
  check(`${name}: 32 MiB from outside, ${(32000 / (Date.now() - t)).toFixed(0)} MiB/s`, r.out.startsWith(sum), r.out);
  t = Date.now();
  r = await run(`yes 0123456789 | head -c 33554432 > /f; md5sum < /f; wget -T 20 -qO- --post-file /f http://${NAME}:${WEB}/`);
  check(`${name}: 32 MiB to the outside, ${(32000 / (Date.now() - t)).toFixed(0)} MiB/s with md5sum`, r.out.slice(0, 32) === r.out.trim().slice(-32) && r.out.length > 60, r.out);
  r = await run(`echo a datagram | nc -u -w 1 ${NAME} ${UDP}`);
  check(`${name}: UDP`, r.out.includes("a datagram"), r.out);
  r = await run(`ping -c 3 -i 0.2 -s 1000 -W 2 ${NAME}`);
  check(`${name}: ping`, r.out.includes("3 packets received") && r.out.includes(`from ${HOST}`), r.out);
  r = await run(`nslookup ${NAME}; nslookup nobody.example`);
  check(`${name}: DNS`, r.out.includes(HOST) && r.out.includes("NXDOMAIN"), r.out);
  r = await run(`wget -T 5 -qO- http://${HOST}:${CLOSED}/`);
  check(`${name}: a closed port`, /refused/.test(r.out), r.out);
  r = await run(`wget -T 5 -qO- http://${HOST}:${DENIED}/; wget -T 5 -qO- http://169.254.169.254/`);
  check(`${name}: what the gateway denies`, (r.out.match(/No route to host|unreachable/gi) ?? []).length === 2 && !r.out.includes("secret"), r.out);
  r = await run("nslookup kubernetes.default.svc.cluster.local");
  check(`${name}: the names of the cluster`, r.out.includes("10.96.0.1"), r.out);
}

// The files of a release, which GitHub does not let a page read
async function checkGitHub(tab) {
  const release = "https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.1/standard-install.yaml";
  let r = await tab.sh(`kubectl apply --server-side -f ${release}`);
  check("kubectl apply -f with a file of a GitHub release", r.code === 0 && r.out.includes("httproutes.gateway.networking.k8s.io serverside-applied"), r.out);
  r = await tab.sh(`mkdir -p k && printf 'resources: ["${release}"]\\n' > k/kustomization.yaml && kubectl delete -k k`);
  check("and kubectl -k with one", r.code === 0 && r.out.includes('"httproutes.gateway.networking.k8s.io" deleted'), r.out);
  r = await tab.sh(`curl -sf ${release.replace("v1.7.1", "v0.0.0")}`);
  check("a release that is not there", r.code === 22, `${r.code} ${r.out}`);
}

// The pods of other browsers (join --remote), which get the gateway from the cluster
async function checkGuests(tab) {
  const guests = [];
  try {
    for (const kubelet of ["virtual", "real"]) {
      // no direct way for the first one
      await tab.page.evaluate((only) => {
        const Direct = (globalThis.DirectRTC ??= globalThis.RTCPeerConnection);
        globalThis.RTCPeerConnection = !only ? Direct : class extends Direct {
          constructor(c) { super({ ...c, iceTransportPolicy: "relay" }); }
        };
      }, kubelet === "virtual");
      const link = await tab.page.evaluate(async ([via, k]) => (await globalThis.tabernetesTerminal.nodes.join({ remote: true, kubelet: k, relay: via }, async () => true)).url, ["http://127.0.0.1:8090/relay", kubelet]);
      const guest = await openGuest(link, () => {});
      guests.push(guest);
      await guest.press();
      const node = /is the node ([\w-]+)/.exec(await guest.shows(/is the node [\w-]+/))[1], name = `remote-${kubelet}`;
      await tab.until(`kubectl get node ${node} --no-headers`, (x) => / Ready /.test(x.out), 90000);
      await tab.sh(`kubectl apply -f - <<'EOF'${pod(name, node)}\nEOF`);
      await tab.sh(`kubectl wait --for=condition=Ready pod ${name} --timeout=90s`);
      const r = await tab.until(`kubectl exec ${name} -- sh -c 'wget -T 5 -qO- http://${NAME}:${WEB}/ && ping -c 1 -W 2 ${NAME}'`, (x) => !x.code, 20000);
      check(`another browser, ${kubelet} kubelet${kubelet === "virtual" ? ", through TURN" : ""}: HTTP by a name, ping`, r.ok && r.out.includes("hello from"), r.out);
    }
  } finally {
    for (const g of guests) await g.close();
  }
}

(async () => {
  outside();
  let gateway = startBackend();
  const tab = await openTab({ url, log: process.env.VERBOSE && console.log });
  try {
    const here = process.env.ONLY !== "tab";
    if (here) {
      await tab.type("join --here\r");
      const shown = await tab.shows((t) => /is Ready after|ended:|join: /.test(t), 120000).catch((e) => e.message);
      check("a real node joins", /is Ready after/.test(shown), shown);
      const dns = await tab.until("kubectl get pods -n kube-system", (x) => /coredns\S*\s+1\/1/.test(x.out), 60000);
      check("its DNS runs", dns.ok, dns.out);
    }
    await tab.sh(`kubectl apply -f - <<'EOF'${pod("tab", "tab-1")}${here ? pod("here", "node-1") : ""}\nEOF`);
    let r = await tab.sh("kubectl wait --for=condition=Ready pod --all --timeout=90s");
    check("the pods run", !r.code, r.out);
    // only a browser that can start a pod with parts of its image asks for one (partsSupported)
    if (!process.env.FIREFOX) {
      r = await tab.until("true", () => fs.readdirSync(dir).some((f) => f.endsWith(".head")), 10000);
      check("the backend made an index of a layer", r.ok);
    }
    await checkPod(tab, "tab");
    if (here) await checkPod(tab, "here");
    if (here) await checkGuests(tab);
    await checkGitHub(tab);

    await tab.sh(`kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Service
metadata: {name: alias}
spec: {type: ExternalName, externalName: ${NAME}}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: tab}
spec:
  podSelector: {matchLabels: {app: tab}}
  policyTypes: [Egress]
  egress:
  - {to: [{ipBlock: {cidr: ${HOST}/32}}], ports: [{port: ${WEB}}]}
  - {ports: [{port: 53, protocol: UDP}]}
EOF`);
    r = await tab.until(`kubectl exec tab -- wget -T 2 -qO- http://${HOST}:${ECHO}/`, (x) => /timed out/.test(x.out), 10000);
    check("a NetworkPolicy with the address and another port", r.ok, r.out);
    r = await tab.sh(`kubectl exec tab -- wget -T 5 -qO- http://alias:${WEB}/`);
    check("and with this one, through an ExternalName", r.out.includes("hello from alias"), r.out);
    await tab.sh("kubectl delete networkpolicy tab");

    // the server goes away and comes back
    await tab.sh(`kubectl exec tab -- sh -c '(sleep 60 | nc ${HOST} ${ECHO}) > /dev/null 2>&1 &'`);
    const open = (x) => x.out.includes(`:${ECHO.toString(16).toUpperCase()} 01 `);
    r = await tab.until("kubectl exec tab -- cat /proc/net/tcp", open, 5000);
    check("a connection is open", r.ok, r.out);
    gateway.kill();
    r = await tab.until("kubectl exec tab -- cat /proc/net/tcp", (x) => !x.code && !open(x), 5000);
    check("it ends with the gateway", r.ok, r.out);
    r = await tab.sh(`kubectl exec tab -- wget -T 5 -qO- http://${HOST}:${WEB}/`);
    check("no gateway: no route", /No route to host|unreachable/i.test(r.out), r.out);
    gateway = startBackend();
    r = await tab.until(`kubectl exec tab -- wget -T 5 -qO- http://${NAME}:${WEB}/`, (x) => x.out.includes("hello from"), 15000);
    check("and it is back", r.ok, r.out);
  } finally {
    await tab.close();
    gateway.kill();
    for (const s of servers) s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
