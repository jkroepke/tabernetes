const fs = require("node:fs"), http = require("node:http"), net = require("node:net");
const pw = require("playwright"), orig = pw.chromium.launch.bind(pw.chromium);
const args = ["--disable-features=WebRtcHideLocalIpsWithMdns"];
let extra = {};
pw.chromium.launch = (o = {}) => orig({ ...o, args, ...extra });
const { openTab, openGuest, prompt } = require("../e2e/tab.cjs");
const url = process.env.URL ?? "http://127.0.0.1:8079";
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const t00 = Date.now(), log = [];
const say = (m) => { log.push(`${Date.now()} ${m}`); };
function relay(port = 8099) {
  const topics = new Map();
  const server = http.createServer((q, s) => {
    const [, topic, sse] = q.url.split("/"), head = { "Access-Control-Allow-Origin": "*" };
    if (sse) { // ntfy: /sse for a page, /json?since=30s for the agent
      const json = sse.startsWith("json");
      s.line = (o) => s.write(json ? `${JSON.stringify(o)}\n` : `event: ${o.event}\ndata: ${JSON.stringify(o)}\n\n`.replace("event: message\n", ""));
      if (!topics.has(topic)) topics.set(topic, new Set());
      topics.get(topic).add(s); s.writeHead(200, { ...head, "Content-Type": json ? "application/x-ndjson" : "text/event-stream" }); s.line({ event: "open" });
      if (json) for (const m of r.seen) if (m.topic === topic && Date.now() - m.t < 30000) s.line({ event: "message", message: m.message });
      q.on("close", () => topics.get(topic).delete(s)); return;
    }
    let message = ""; q.on("data", (b) => { message += b; }); q.on("end", () => { r.seen.push({ t: Date.now(), topic, message }); for (const to of topics.get(topic) ?? []) to.line({ event: "message", message }); s.writeHead(200, head).end("{}"); });
  });
  const r = { url: `http://127.0.0.1:${port}`, seen: [], topics, close: () => new Promise((ok) => { server.close(ok); server.closeAllConnections(); }) };
  return new Promise((resolve) => { server.listen(port, "0.0.0.0", () => resolve(r)); });
}
// the link of the netns: netem({delay, loss, rate, down, queue})
const netem = (c) => new Promise((resolve, reject) => { const s = net.connect("/tmp/w/res/netem.sock"); s.on("error", reject); s.on("data", (d) => { s.end(); resolve(JSON.parse(d)); }); s.write(JSON.stringify(c) + "\n"); });
const clean = { delay: 0, loss: 0, rate: 0, down: false, queue: 1000 };
const pod = (name, node, more = "") => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}, labels: {app: ${name}}}
spec:
  nodeName: ${node}
  terminationGracePeriodSeconds: 0
  ${more}
  containers: [{name: c, image: probe, imagePullPolicy: IfNotPresent, command: [/probe, server, "9000"]}]
---
apiVersion: v1
kind: Service
metadata: {name: ${name}}
spec:
  selector: {app: ${name}}
  ports: [{name: tcp, port: 9000}, {name: udp, port: 9000, protocol: UDP}]
---`;
const guests = [];
async function cluster(o = {}) { const tab = await openTab({ url, log: say, ...o }); return tab; }
// a browser elsewhere, behind the link
async function guest(tab, via, { real = false, netns = true, context } = {}) {
  const link = await tab.page.evaluate(async ([via, real]) => (await globalThis.tabernetesTerminal.nodes.join({ remote: true, relay: via, kubelet: real ? "real" : "virtual", onChange: (c) => { (globalThis.guestChanges ??= []).push([Date.now(), c.state, c.name, c.error]); } }, async () => true)).url, [via, real]);
  extra = netns ? { executablePath: "/tmp/w/res/gshell" } : {};
  const g = await openGuest(link, say, { context });
  extra = {};
  await g.press();
  await g.shows(real ? /is the node [\s\S]*Ready/ : /is the node browser-/, 60000);
  guests.push(g);
  return g;
}
async function apply(tab, yaml) { const r = await tab.sh(`kubectl apply -f - <<'EOF'\n${yaml}\nEOF`); if (r.code) throw new Error(r.out); return r.out; }
async function pods(tab, list) { // [[name, node], ...]
  await apply(tab, list.map(([n, node]) => pod(n, node)).join(""));
  return ready(tab, list.map(([n]) => n));
}
async function ready(tab, names) {
  const r = await tab.sh(`kubectl wait --for=condition=Ready ${names.map((n) => "pod/" + n).join(" ")} --timeout=60s`);
  if (r.code) throw new Error(r.out + (await tab.sh("kubectl get pods -o wide; kubectl get events | tail -20")).out);
  const out = {};
  for (const l of (await tab.sh("kubectl get pods -o jsonpath='{range .items[*]}{.metadata.name} {.status.podIP}{\"\\n\"}{end}'")).out.trim().split("\n")) { const [n, ip] = l.split(" "); out[n] = ip; }
  for (const l of (await tab.sh("kubectl get services -o jsonpath='{range .items[*]}{.metadata.name} {.spec.clusterIP}{\"\\n\"}{end}'")).out.trim().split("\n")) { const [n, ip] = l.split(" "); out["svc-" + n] = ip; }
  return out;
}
// clients in the pods `from`, to the others: the pod IP (hold, udp, ping) and the Service (new)
let id = 0;
async function probes(tab, ips, from, to = from) {
  for (const f of from) {
    const t = to.filter((n) => n !== f && !(Array.isArray(from.skip) && from.skip.includes(`${f}-${n}`))).map((n) => `${n}=${ips[n]}:9000,hold,udp,ping svc-${n}=${ips["svc-" + n]}:9000,new,hold,udp`).join(" ");
    const r = await tab.sh(`kubectl exec ${f} -- sh -c 'killall probe-c 2>/dev/null; cp /probe /probe-c 2>/dev/null; ID=${++id % 100} nohup /probe-c client ${t} > /log 2>&1 &'`);
    if (r.code) throw new Error(`${f}: ${r.out}`);
  }
}
const logs = async (tab, f) => (await tab.sh(`kubectl exec ${f} -- cat /log`)).out;
// what happened since `since` (ms): events without the statistics
async function events(tab, from, since = 0) {
  const all = [];
  for (const f of from) for (const l of (await logs(tab, f).catch((e) => String(e))).split("\n")) { const [t, target, kind, ...rest] = l.split(" "); if (Number(t) >= since && rest[0] !== "stat") all.push([Number(t), `${f} -> ${target} ${kind}: ${rest.join(" ")}`]); }
  return all.sort((a, b) => a[0] - b[0]).map(([t, x]) => `${((t - since) / 1000).toFixed(1).padStart(6)} ${x}`).join("\n");
}
async function stats(tab, from) { const out = []; for (const f of from) { const l = (await logs(tab, f)).split("\n").filter((x) => x.includes(" stat ")); const last = new Map(); for (const x of l) { const [, t, k, ...r] = x.split(" "); last.set(`${t} ${k}`, r.join(" ")); } for (const [k, v] of last) out.push(`${f} -> ${k}: ${v}`); } return out.join("\n"); }
module.exports = { pw, url, sleep, say, log, relay, netem, clean, pod, cluster, guest, guests, apply, pods, ready, probes, logs, events, stats, prompt, openTab, setExtra: (e) => { extra = e; } };
