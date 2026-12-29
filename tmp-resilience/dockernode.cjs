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
  const via = await relay(8099), tab = await cluster();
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
  const watch = async () => { const have = (await tab.sh("kubectl get pods -o name")).out; const names = ["tab", "a", "b"].filter((n) => have.includes(`pod/${n}\n`)); await probes(tab, ips, names); return names; };
  const report = async (name, t0, from) => { say(`== ${name}\n${await summary(logs, tab, from, t0)}\nstate: ${await state()}`); };
  const setup = async () => {
    const have = (await tab.sh("kubectl get pods -o name")).out;
    const want = [["tab", "tab-1"], ["a", nodes.a.name], ["b", nodes.b.name]].filter(([n]) => !have.includes(`pod/${n}\n`));
    if (want.length) await apply(tab, want.map(([n, node]) => (n === "tab" ? pod : dpod)(n, node)).join(""));
    ips = await ready(tab, ["tab", "a", "b"]); await sleep(3000); await watch(); await sleep(3000);
  };
  try {
    await start("a", false); await start("b", true);
    let r = await tab.until("kubectl get pods -A --no-headers", (x) => x.out.trim() && !/ 0\/1 /.test(x.out), 90000); say("system pods", r.ok);
    await setup(); say(JSON.stringify(ips), await state());
    const all = ["tab", "a", "b"];
    // UDP from b to a had no answer in the run before
    const nc = async (from, to, n = 3) => (await tab.sh(`kubectl exec ${from} -- sh -c 'for i in $(seq 1 ${n}); do echo m$i | nc -u -w 1 ${ips[to]} 9000 || echo none; done'`)).out.trim().replace(/\n/g, " ");
    const udp = async (pod) => (await tab.sh(`kubectl exec ${pod} -- grep Udp: /proc/net/snmp`)).out.trim().split("\n").pop();
    for (const [f, t] of [["a", "b"], ["b", "a"]]) { const x = await udp(t); say(`nc -u ${f} -> ${t}: ${await nc(f, t)} | Udp of ${t}: ${x} -> ${await udp(t)}`); }
    const dump = (l, dev, filter) => { const f = `/tmp/dump-${l}-${dev}.txt`; return inner(nodes[l]).then((p) => { const c = spawn("sudo", ["nsenter", "-t", p, "-n", "timeout", "6", "tcpdump", "-nvvi", dev, "-c", "12", ...filter.split(" ")], { stdio: ["ignore", fs.openSync(f, "w"), fs.openSync(f + ".err", "w")] }); return new Promise((ok) => { c.on("exit", () => ok(`--- ${l} ${dev}\n${fs.readFileSync(f, "utf8")}${fs.readFileSync(f + ".err", "utf8").split("\n").slice(-5).join("\n")}`)); }); }); };
    const dumps = [dump("a", "flannel.1", "udp and port 9000"), dump("b", "flannel.1", "udp and port 9000"), dump("a", "eth0", "udp and port 8472"), dump("b", "eth0", "udp and port 8472")]; await sleep(1500); await nc("b", "a", 2); say((await Promise.all(dumps)).join("\n"));
    for (const l of ["a", "b"]) say(`conntrack ${l}`, sh("sudo", "nsenter", "-t", await inner(nodes[l]), "-n", "conntrack", "-L", "-p", "udp").split("\n").filter((x) => /9000/.test(x)).slice(0, 8).join("\n"));
    // new connections from the tab to a pod on a Docker node
    { const t = Date.now(); const x = await tab.sh(`kubectl exec tab -- sh -c 'for i in $(seq 1 40); do (echo hi | timeout 20 nc -w 3 ${ips.a} 9000 >/dev/null 2>&1; echo $?) & done; wait'`); say(`40 connections at once tab -> a: ${Date.now() - t} ms`, x.out.replace(/\n/g, "")); }
    let t0 = Date.now(); await sleep(10000); await report("baseline", t0, all);
    const cutFor = async (n, s, more) => { t0 = Date.now(); cut(n, true); await sleep(s * 1000); say("during:", await state()); cut(n, false); await sleep(more); };
    await cutFor(nodes.b, 8, 10000); await report("b (keep) cut from the browser for 8 s", t0, all);
    await cutFor(nodes.b, 40, 0); r = await tab.until(`kubectl exec b -- true`, (x) => !x.code, 60000); say(`b answers ${((Date.now() - t0) / 1000).toFixed(1)} s after the start of the cut`); await sleep(6000); await report("b (keep) cut for 40 s", t0, all);
    await setup();
    t0 = Date.now(); docker("pause", nodes.b.c); await sleep(10000); docker("unpause", nodes.b.c); await sleep(8000); await report("b paused for 10 s", t0, all);
    t0 = Date.now(); docker("pause", nodes.b.c); await sleep(40000); docker("unpause", nodes.b.c); r = await tab.until(`kubectl exec b -- true`, (x) => !x.code, 60000); say(`b answers ${((Date.now() - t0) / 1000).toFixed(1)} s after the pause began`); await sleep(6000); await report("b paused for 40 s", t0, all);
    await setup();
    // the relay is away while the node has to come back
    t0 = Date.now(); await via.close(); cut(nodes.b, true); await sleep(35000); cut(nodes.b, false); await sleep(10000); say("without a relay:", (await tab.sh("kubectl exec b -- true")).out.slice(0, 200)); const back = await relay(8099);
    const t1 = Date.now(); r = await tab.until(`kubectl exec b -- true`, (x) => !x.code, 90000); say(`b answers ${r.ok} ${((Date.now() - t1) / 1000).toFixed(1)} s after the relay came back`);
    t0 = Date.now(); docker("restart", "-t", "5", nodes.b.c); docker("cp", "/tmp/probe.amd64", `${nodes.b.c}:/probe`); await forward(nodes.b);
    r = await tab.until(`kubectl exec b -- true`, (x) => !x.code, 90000); say(`b answers ${r.ok} ${((Date.now() - t0) / 1000).toFixed(1)} s after docker restart`, await state());
    t0 = Date.now(); await tab.page.reload(); await require("./lib.cjs").prompt(tab.page); r = await tab.until(`kubectl exec b -- true`, (x) => !x.code, 90000); say(`b answers ${r.ok} ${((Date.now() - t0) / 1000).toFixed(1)} s after a reload of the page`, await state());
    // the node without --keep is gone with the reload: a new one, then a cut
    docker("rm", "-f", nodes.a.c); await start("a", false); await setup();
    await cutFor(nodes.a, 8, 10000); await report("a cut for 8 s", t0, all);
    t0 = Date.now(); cut(nodes.a, true); r = await tab.until("kubectl get nodes --no-headers", (x) => !x.out.includes(nodes.a.name), 40000); say(`a left after ${((Date.now() - t0) / 1000).toFixed(1)} s`); cut(nodes.a, false); await sleep(20000); await report("a cut for good", t0, ["tab", "b"]);
    say("container a:", docker("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", nodes.a.c).trim(), docker("logs", "--tail", "3", nodes.a.c));
    await back.close();
  } catch (e) { say("ERR", e.stack ?? e, await state().catch(() => "")); for (const n of Object.values(nodes)) say(docker("logs", n.c).split("\n").filter((l) => /relay|webrtc|waits|pasta/.test(l)).slice(-25).join("\n")); process.exitCode = 1; }
  for (const n of Object.values(nodes)) { try { n.forward?.kill(); } catch {} docker("rm", "-f", n.c); }
  await tab.close(); process.exit();
})();
