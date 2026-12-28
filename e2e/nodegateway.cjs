#!/usr/bin/env node
// A node of join --docker is the gateway of the pods in the tabs (web/src/nodegateway.js, node/agent/gateway.go),
// on the real page (page.mjs, without GATEWAY). Only its agent runs here, without a kubelet, so this needs
// no Docker; docker.cjs has the whole node. The outside is this machine. Takes about a minute.
//
//   (cd ../node/agent && go build -o /tmp/agent .)
//   AGENT_BIN=/tmp/agent node nodegateway.cjs [URL of page.mjs]
const crypto = require("node:crypto"), dgram = require("node:dgram"), http = require("node:http"), net = require("node:net"), os = require("node:os");
const { spawn } = require("node:child_process");
const { openTab } = require("./tab.cjs");

const url = process.argv[2] ?? "http://127.0.0.1:8079";
const t0 = Date.now();
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${name}${ok ? "" : `: ${String(detail).trim().slice(-600)}`}`);
}

// An address of this machine that is not 127.0.0.1, which a pod takes for itself
const HOST = Object.values(os.networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal).address;
const WEB = 18080, UDP = 18082, DENIED = 18083, HELD = 18084;
const file = crypto.randomBytes(32 << 20), sum = crypto.createHash("md5").update(file).digest("hex");

const servers = [
  http.createServer((q, s) => {
    if (q.method === "POST") {
      const h = crypto.createHash("md5");
      q.on("data", (d) => h.update(d)).on("end", () => s.end(h.digest("hex")));
    } else s.end(q.url === "/file" ? file : "hello");
  }).listen(WEB, "0.0.0.0"),
  http.createServer((q, s) => s.end("secret")).listen(DENIED, "0.0.0.0"),
  net.createServer((c) => c.on("error", () => {}).resume()).listen(HELD, "0.0.0.0"),
  dgram.createSocket("udp4").bind(UDP, HOST), // so that its answers come from there
];
servers.at(-1).on("message", (m, from) => servers.at(-1).send(m, from.port, from.address));

const agents = [];
// join connects an agent to the tab
async function join(tab) {
  const { command, name } = await tab.page.evaluate(async () => {
    const j = await globalThis.cluster.join({});
    (globalThis.joins ??= {})[j.name] = j;
    return { command: j.command, name: j.name };
  });
  const agent = spawn(process.env.AGENT_BIN, ["-no-kubelet", "-stun", "", "-gateway-allow", [WEB, UDP, HELD].map((p) => `${HOST}:${p}`).join(), "join", command.split(" ").pop()], { stdio: ["ignore", "pipe", process.env.VERBOSE ? "inherit" : "ignore"] });
  agents.push(agent);
  const answer = await new Promise((resolve, reject) => {
    let out = "";
    agent.stdout.on("data", (d) => { out += d; const a = out.match(/^accept \S+$/m); if (a) resolve(a[0]); });
    agent.on("error", reject).on("exit", () => reject(new Error("the agent ended")));
  });
  // It is never Ready without a kubelet, so nothing waits for that.
  await tab.page.evaluate(([n, a]) => { void globalThis.joins[n].accept(a).catch(() => {}); }, [name, answer]);
  return agent;
}

(async () => {
  const tab = await openTab({ url, log: process.env.VERBOSE ? console.log : undefined });
  try {
    const run = (script, pod = "p") => tab.sh(`kubectl exec ${pod} -- sh -c '${script}'`);
    const get = `wget -T 5 -qO- http://${HOST}:${WEB}/`;
    await tab.sh(`kubectl run p --image busybox --overrides '{"spec":{"nodeName":"tab-1"}}' -- sleep 9999`);
    let r = await tab.sh("kubectl wait --for=condition=Ready pod/p --timeout=60s");
    check("a pod in the tab", !r.code, r.out);
    r = await run(get);
    check("no way outside without a node", r.code, r.out);
    r = await run("nslookup -type=a example.com");
    check("and a name stands for fetch()", r.out.includes("192.168.87.1"), r.out);

    const first = await join(tab);
    r = await tab.until(`kubectl exec p -- ${get}`, (x) => x.out === "hello", 30000);
    check("TCP through the node, from a pod that ran before it came", r.ok, r.out);
    r = await run("nslookup -type=a example.com");
    check("a name does not stand for fetch() anymore", !r.out.includes("192.168.87.1"), r.out);
    let t = Date.now();
    r = await run(`wget -T 20 -qO- http://${HOST}:${WEB}/file | md5sum`);
    check(`32 MiB from outside, ${(32000 / (Date.now() - t)).toFixed(0)} MiB/s`, r.out.startsWith(sum), r.out);
    t = Date.now();
    r = await run(`yes 0123456789 | head -c 33554432 > /f; md5sum < /f; wget -T 20 -qO- --post-file /f http://${HOST}:${WEB}/`);
    check(`32 MiB to the outside, ${(32000 / (Date.now() - t)).toFixed(0)} MiB/s with md5sum`, r.out.slice(0, 32) === r.out.trim().slice(-32) && r.out.length > 60, r.out);
    r = await run(`echo ping | nc -u -w 2 ${HOST} ${UDP}`);
    check("UDP", r.out.includes("ping"), r.out);
    r = await run(`ping -c 2 -W 3 ${HOST}`);
    check("no ping to an address with a rule for its ports only", r.out.includes("0 packets received"), r.out);
    r = await run(`wget -T 5 -qO- http://${HOST}:${DENIED}/`);
    check("a private address without a rule is out of reach", r.code && !r.out.includes("secret"), r.out);

    const second = await join(tab);
    await new Promise((res) => { setTimeout(res, 3000); });
    // a connection that stays open: neither side ends it
    const open = `:${HELD.toString(16).toUpperCase()} 01 `;
    await run(`mkfifo /q; nc ${HOST} ${HELD} <>/q >/dev/null 2>&1 & sleep 1`);
    r = await run("cat /proc/net/tcp");
    check("a connection stays open when a second node comes", r.out.includes(open), r.out);
    first.kill();
    r = await tab.until("kubectl exec p -- cat /proc/net/tcp", (x) => !x.code && !x.out.includes(open), 10000);
    check("it ends when its node leaves", r.ok, r.out);
    r = await tab.until(`kubectl exec p -- ${get}`, (x) => x.out === "hello", 20000);
    check("the next node takes over", r.ok, r.out);
    const third = await join(tab);
    await new Promise((res) => { setTimeout(res, 3000); });
    // without a goodbye: the browser gives up on the connection after about 15 s
    second.kill("SIGKILL");
    t = Date.now();
    r = await tab.until(`kubectl exec p -- ${get}`, (x) => x.out === "hello", 60000);
    check(`a node that came back takes over ${((Date.now() - t) / 1000).toFixed(0)} s after a crash of the other one`, r.ok, r.out);
    third.kill();
    r = await tab.until("kubectl exec p -- nslookup -type=a example.com", (x) => x.out.includes("192.168.87.1"), 20000);
    check("without a node, fetch() again", r.ok, r.out);
  } finally {
    for (const a of agents) a.kill();
    for (const s of servers) s.close();
    await tab.close();
  }
  console.log(failed ? `${failed} failed` : "all passed");
})().then(() => process.exit(failed ? 1 : 0), (e) => { console.error(e); process.exit(2); });
