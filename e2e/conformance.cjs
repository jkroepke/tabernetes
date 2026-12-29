#!/usr/bin/env node
// The conformance tests of Kubernetes (`e2e.test` of the release) against the control plane and
// the tab nodes of the real page: four tabs, and `join --kubectl` for the way in. All of them take
// about an hour and 6 GB of memory. Needs playwright (NODE_PATH) and a page that finds the images:
//
//   REGISTRIES=registry.k8s.io node page.mjs
//   node conformance.cjs <dir> [regular expression]
//
// <dir> has the programs, and gets the results:
//   e2e.test, kubectl   of the Kubernetes version of the page (`kubectl version` there):
//                       https://dl.k8s.io/<version>/kubernetes-test-linux-amd64.tar.gz, and
//                       https://dl.k8s.io/<version>/bin/linux/amd64/kubectl
//   agent               go build -o <dir>/agent . in node/agent
//   results.json        what each test did. A test that passed does not run again: delete the
//                       file to start over.
//   logs/               the output of e2e.test
//
// The exit code is 0 if only the tests of BY_DESIGN failed. They run once, and with the file not again.
//
// URL       of page.mjs (default http://127.0.0.1:8079)
// PARALLEL  how many tests run at a time (default 4); the ones marked [Serial] run alone at the end
const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const { spawn } = require("node:child_process");
const { openTab } = require("./tab.cjs");

const url = process.env.URL ?? "http://127.0.0.1:8079", parallel = Number(process.env.PARALLEL ?? 4);
const dir = path.resolve(process.argv[2] ?? "."), want = new RegExp(process.argv[3] ?? "");
const file = (...names) => path.join(dir, ...names);
// docs/Building.md, "Conformance tests", says why
const BY_DESIGN = [
  /EmptyDir wrapper volumes should not cause race condition when used for configmaps/, // passes when it picks three different tabs
  /HostPort validates that there is no conflict between pods with same hostPort but different hostIP and protocol/,
  /Job should allow to use a pod failure policy to ignore failure matching on DisruptionTarget condition/,
  /Pod InPlace Resize Container burstable pods - extended (?:resize with equivalents|6 containers)/,
  /Pod InPlace Resize Container resize pod via the replace endpoint/,
];
const byDesign = (name) => BY_DESIGN.some((r) => r.test(name));
const PORT = 16443, TABS = 4, CHUNK = 6;

// the relay of join --kubectl, as ntfy.sh: POST /<topic>, GET /<topic>/json or /sse
function relay() {
  const listeners = new Map(), kept = [];
  const server = http.createServer(async (q, s) => {
    const { pathname, searchParams } = new URL(q.url, "http://x"), [, topic, kind] = pathname.split("/");
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (q.method === "OPTIONS") return s.writeHead(204, cors).end();
    if (q.method === "POST") {
      let message = "";
      for await (const c of q) message += c;
      const event = { event: "message", topic, message, time: Math.floor(Date.now() / 1000) };
      kept.push(event);
      for (const f of listeners.get(topic) ?? []) f(event);
      return s.writeHead(200, { ...cors, "content-type": "application/json" }).end(JSON.stringify(event));
    }
    const sse = kind === "sse", send = (e) => s.write(sse ? `data: ${JSON.stringify(e)}\n\n` : JSON.stringify(e) + "\n");
    s.writeHead(200, { ...cors, "content-type": sse ? "text/event-stream" : "application/x-ndjson" });
    send({ event: "open", topic });
    if (searchParams.has("since")) for (const e of kept) if (e.topic === topic && e.time > Date.now() / 1000 - 30) send(e);
    listeners.set(topic, (listeners.get(topic) ?? new Set()).add(send));
    q.on("close", () => listeners.get(topic).delete(send));
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

/** @returns {Promise<number>} the exit code */
function run(program, args, log, env = {}) {
  const out = fs.openSync(log, "w");
  return new Promise((resolve, reject) => {
    const p = spawn(program, args, { stdio: ["ignore", out, out], env: { ...process.env, ...env } });
    p.on("error", reject);
    p.on("close", (code) => { fs.closeSync(out); resolve(code); });
  });
}

// e2e.test with the tests of these names; returns [{name, status, seconds, why}]
async function e2e(names, log, more = []) {
  const report = `${log}.xml`;
  const focus = names.map((n) => "--ginkgo.focus=" + n.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"));
  await run(file("e2e.test"), ["--provider=skeleton", `--kubeconfig=${file("kubeconfig")}`, `--kubectl-path=${file("kubectl")}`, "--ginkgo.no-color",
    "--ginkgo.timeout=3h", `--ginkgo.junit-report=${report}`, "--node-schedulable-timeout=20s", ...focus, ...more], `${log}.log`, { KUBECONFIG: file("kubeconfig") });
  const text = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#34;|&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#xA;/g, "\n").replace(/&amp;/g, "&");
  const cases = fs.readFileSync(report, "utf8").matchAll(/<testcase name="([^"]*)"[^>]* status="(\w+)" time="([\d.]+)"[^>]*?(?:\/>|>([^]*?)<\/testcase>)/g);
  fs.rmSync(report);
  return [...cases].map(([, name, status, time, body]) => ({
    // "[It] [sig-node] Pods ... [Conformance] [sig-node, Conformance]": the labels at the end are not part of the name
    name: text(name).replace(/^\[It\] /, "").replace(/ \[[^[\]]*\]$/, ""),
    status, seconds: Math.round(Number(time)), why: text(body?.match(/<(?:failure|error) message="([^"]*)"/)?.[1] ?? "").slice(0, 2000),
  })).filter((t) => t.name.includes("[Conformance]") && t.status !== "skipped");
}

(async () => {
  fs.mkdirSync(file("logs"), { recursive: true });
  const results = fs.existsSync(file("results.json")) ? JSON.parse(fs.readFileSync(file("results.json"), "utf8")) : {};
  const all = (await e2e(["[Conformance]"], file("logs", "list"), ["--ginkgo.dry-run"])).map((t) => t.name);
  const left = all.filter((n) => want.test(n) && results[n]?.status !== "passed" && !(results[n] && byDesign(n)));
  console.log(`${all.length} tests, ${all.filter((n) => results[n]?.status === "passed").length} passed before, ${left.length} to run`);
  if (!left.length) return 0;

  const signals = await relay(), profile = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "conformance-"));
  const tab = await openTab({ url, profile });
  let agent;
  try {
    for (let i = 1; i < TABS; i++) {
      const page = await tab.context.newPage();
      await page.goto(url);
      await page.waitForFunction(() => typeof globalThis.tabernetesTerminal?.capture === "function", null, { timeout: 60000 });
    }
    // CoreDNS runs on the nodes of join only, and e2e.test waits until all pods of kube-system run
    await tab.sh("kubectl scale deployment -n kube-system coredns --replicas 0");
    await tab.type(`join --kubectl --relay http://127.0.0.1:${signals.address().port}\r`);
    // the token stands below "docker run ... kubectl \", over a few lines
    const rows = (await tab.shows((t) => /^docker logs/m.test(t))).split("\n").map((r) => r.trim());
    const token = rows.slice(rows.findLastIndex((r) => r.endsWith("latest kubectl \\")) + 1, rows.findLastIndex((r) => r.startsWith("docker logs"))).join("");
    agent = spawn(file("agent"), ["-stun", "", "-listen", `127.0.0.1:${PORT}`, "kubectl", token], { stdio: ["ignore", fs.openSync(file("kubeconfig"), "w", 0o600), fs.openSync(file("logs", "agent.log"), "w")] });
    await tab.until("kubectl get nodes", (r) => r.out.match(/ Ready /g)?.length === TABS);
    for (let i = 0; await run(file("kubectl"), ["--kubeconfig", file("kubeconfig"), "get", "nodes"], file("logs", "nodes.log")); i++) {
      if (i > 30) throw new Error("no way to the cluster: see logs/agent.log");
      await new Promise((r) => setTimeout(r, 1000));
    }

    let n = 0;
    const part = async (names) => {
      const log = file("logs", `run-${++n}`);
      const ran = await e2e(names, log).catch((e) => { console.log(`${log}.log: ${e.message}`); return []; });
      for (const { name, ...r } of ran) {
        results[name] = r;
        console.log(`${r.status === "passed" ? "ok  " : byDesign(name) ? "known" : "FAIL"} ${String(r.seconds).padStart(4)} s  ${name}${r.why ? `\n     ${log}.log\n     ${r.why.trim().replaceAll("\n", "\n     ")}` : ""}`);
      }
      fs.writeFileSync(file("results.json"), JSON.stringify(results, null, 1));
    };
    const queue = left.filter((t) => !t.includes("[Serial]"));
    await Promise.all(Array.from({ length: parallel }, async () => { while (queue.length) await part(queue.splice(0, CHUNK)); }));
    const alone = left.filter((t) => t.includes("[Serial]"));
    if (alone.length) await part(alone);
  } finally {
    agent?.kill();
    await tab.close();
    signals.close();
    signals.closeAllConnections();
    fs.rmSync(profile, { recursive: true, force: true });
  }
  const passed = all.filter((t) => results[t]?.status === "passed").length;
  console.log(`${passed} of ${all.length} passed`);
  const bad = left.filter((t) => results[t]?.status !== "passed" && !(results[t] && byDesign(t)));
  for (const t of bad) console.log(`${results[t] ? "failed" : "did not run"}: ${t}`);
  return bad.length ? 1 : 0;
})().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
