// what a cut, a pause, a restart and a kill of Docker nodes do to connections of pods
const { spawnSync, spawn } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");
const { cluster, relay, sleep, apply, ready, probes, logs, pod } = require("./lib.cjs"), summary = require("./sum.cjs");
const image = process.argv[2], T0 = Date.now();
const flags = fs.readFileSync(path.join(__dirname, "../web/src/join.ts"), "utf8").match(/NODE_FLAGS = "([^"]+)"/)[1].replace("--pull always", "").split(/\s+/).filter(Boolean);
// not the gateway of Docker: pasta maps that to the container itself
const HOST = Object.values(require("node:os").networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("172.17.")).address;
const sh = (cmd, ...a) => { const r = spawnSync(cmd, a, { encoding: "utf8" }); if (r.status) console.log(`! ${cmd} ${a.join(" ")}: ${r.stderr.trim()}`); return cmd === "docker" && a[0] === "run" ? r.stdout : r.stdout + r.stderr; };
const docker = (...a) => sh("docker", ...a);
const say = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(0)}s]`, ...a);
const dpod = (name, node) => pod(name, node).replace("image: probe,", "image: busybox, volumeMounts: [{name: p, mountPath: /probe}],").replace("  containers:", "  volumes: [{name: p, hostPath: {path: /probe}}]\n  containers:");
(async () => {
  const via2 = await relay(8099), tab = await cluster();
  const nodes = {}; // letter -> {c, port, name}
  const pidOf = (n) => docker("inspect", "-f", "{{.State.Pid}}", n.c).trim();
  // the relay is on this machine: 127.0.0.1:8099 in the network of the container
  // the agent runs in a network namespace of its own, behind pasta (userns.go)
  const inner = async (n) => {
    const root = pidOf(n), ns = (p) => sh("sudo", "readlink", `/proc/${p}/ns/net`).trim();
    for (let i = 0; i < 40; i++) {
      const todo = [root], outer = ns(root);
      while (todo.length) { const p = todo.pop(); if (ns(p) && ns(p) !== outer) return p; todo.push(...spawnSync("pgrep", ["-P", p], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)); }
      await sleep(250);
    }
    throw new Error("no namespace of the agent");
  };
  const forward = async (n) => { const p = await inner(n); await sleep(1500); n.forward = spawn("sudo", ["nsenter", "-t", p, "-n", "socat", "TCP-LISTEN:8099,bind=127.0.0.1,fork,reuseaddr", `TCP:${HOST}:8099`], { stdio: ["ignore", "inherit", "inherit"] }); };
  const start = async (letter, keep) => {
    await tab.type(keep ? "join --keep --relay http://127.0.0.1:8099\r" : "join\r");
    await tab.shows((t) => (keep ? /Waiting for node/.test(t) : t.trimEnd().endsWith("accept line:")));
    await sleep(500);
    const { token, port, name } = await tab.page.evaluate(() => globalThis.tabernetesLastJoin);
    const c = docker("run", "-d", ...(keep ? ["--restart", "unless-stopped"] : []), "-p", `127.0.0.1:${port}:${port}/udp`, ...flags, image, "join", token).trim();
    const n = nodes[letter] = { c, port, name };
    docker("cp", "/tmp/probe.amd64", `${c}:/probe`);
    if (keep) await forward(n);
    else {
      let answer; for (let i = 0; i < 60 && !answer; i++) { answer = docker("logs", c).match(/^accept \S+/m)?.[0]; await sleep(500); }
      await tab.type(`${answer}\r`);
    }
    if (keep) await tab.shows((t) => t.includes(`${name} is connected`), 45000);
    const r = await tab.until(`kubectl wait --for=condition=Ready node/${name} --timeout=1s`, (x) => !x.code, 90000);
    if (!r.ok) throw new Error(`node ${letter} is not Ready`);
    say(`node ${letter} ${name} keep=${!!keep} ready=${r.ok}`, r.ok ? "" : r.out + docker("logs", "--tail", "20", c));
  };
  const cut = (n, on) => { for (const [chain, what] of [["INPUT", "--dport"], ["OUTPUT", "--sport"]]) sh("sudo", "nsenter", "-t", pidOf(n), "-n", "iptables", on ? "-I" : "-D", chain, "-p", "udp", what, String(n.port), "-j", "DROP"); };
  const state = async () => (await tab.sh("kubectl get nodes,pods -o wide --no-headers")).out.trim().split("\n").map((l) => l.trim().split(/\s+/).slice(0, 5).join(" ")).join("; ");
  let ips = {};
  const watch = async () => { const have = (await tab.sh("kubectl get pods -o name")).out; const names = ["tab", "b"].filter((n) => have.includes(`pod/${n}\n`)); await probes(tab, ips, names); return names; };
  const report = async (name, t0, from) => { say(`== ${name}\n${await summary(logs, tab, from, t0)}\nstate: ${await state()}`); };
  const setup = async () => {
    const have = (await tab.sh("kubectl get pods -o name")).out;
    const want = [["tab", home], ["b", nodes.b.name]].filter(([n]) => !have.includes(`pod/${n}\n`));
    if (want.length) await apply(tab, want.map(([n, node]) => (n === "tab" ? pod : dpod)(n, node)).join(""));
    ips = await ready(tab, ["tab", "b"]); await sleep(3000); await watch(); await sleep(3000);
  };
  const home = process.argv[3] === "tabs" ? "tab-2" : "tab-1";
  try {
    if (home === "tab-2") { // a tab that was there before the node
      const page2 = await tab.page.context().newPage(); await page2.goto(tab.page.url()); await require("./lib.cjs").prompt(page2);
      say("second tab", (await tab.until("kubectl wait --for=condition=Ready node/tab-2 --timeout=1s", (x) => !x.code, 60000)).ok);
    }
    await start("b", true);
    let r = await tab.until("kubectl get pods -A --no-headers", (x) => x.out.trim() && !/ 0\/1 /.test(x.out), 90000); say("system pods", r.ok);
    await setup(); say(JSON.stringify(ips), await state());
    const all = ["tab", "b"], part = process.argv[3];
    const agentLog = (since) => docker("logs", "--since", new Date(since).toISOString(), nodes.b.c).split("\n").filter((l) => /relay|webrtc/.test(l)).slice(-12).join("\n");
    let t0 = Date.now(), closed = null;
    const cutFor = async (s, relayToo, after = 15000) => {
      t0 = Date.now(); const seen = via2.seen.length;
      if (relayToo) { sh("sudo", "pkill", "-STOP", "-f", "[T]CP-LISTEN:8099"); }
      cut(nodes.b, true);
      for (let i = 0; i < s; i += 5) { await sleep(5000); if (i % 30 === 25) say("during:", await state()); }
      if (relayToo) { sh("sudo", "pkill", "-CONT", "-f", "[T]CP-LISTEN:8099"); }
      cut(nodes.b, false); const t1 = Date.now();
      r = await tab.until("kubectl exec b -- true", (x) => !x.code, 60000, 200); say(`b answers ${r.ok} ${((Date.now() - t1) / 1000).toFixed(1)} s after the end of the cut`);
      await sleep(after); await report(`cut for ${s} s${relayToo ? ", the relay too" : ""}, ${via2.seen.length - seen} messages`, t0, all); say(agentLog(t0));
    };
    if (part === "short") {
      await cutFor(40, true); await cutFor(130);
      t0 = Date.now(); docker("pause", nodes.b.c); await sleep(40000); docker("unpause", nodes.b.c); await sleep(12000); await report("b paused for 40 s", t0, all);
      await setup();
      t0 = Date.now(); docker("restart", "-t", "5", nodes.b.c); docker("cp", "/tmp/probe.amd64", `${nodes.b.c}:/probe`); await forward(nodes.b);
      r = await tab.until(`kubectl exec b -- true`, (x) => !x.code, 90000); say(`b answers ${r.ok} ${((Date.now() - t0) / 1000).toFixed(1)} s after docker restart`, await state()); say(agentLog(t0));
      t0 = Date.now(); await tab.page.reload(); await require("./lib.cjs").prompt(tab.page); r = await tab.until(`kubectl exec b -- true`, (x) => !x.code, 90000); say(`b answers ${r.ok} ${((Date.now() - t0) / 1000).toFixed(1)} s after a reload of the page`, await state());
    } else if (part === "tabs") {
      await cutFor(40); await cutFor(100, true);
    } else {
      await cutFor(270, true, 25000); await setup(); await cutFor(330, false, 25000);
      say("containers:", docker("ps", "-a", "--format", "{{.Names}} {{.Status}}").trim());
    }
    await via2.close();
  } catch (e) { say("ERR", e.stack ?? e, await state().catch(() => "")); for (const n of Object.values(nodes)) say(docker("logs", n.c).split("\n").filter((l) => /relay|webrtc|waits|pasta/.test(l)).slice(-25).join("\n")); process.exitCode = 1; }
  for (const n of Object.values(nodes)) { try { n.forward?.kill(); } catch {} docker("rm", "-f", n.c); }
  await tab.close(); process.exit();
})();
