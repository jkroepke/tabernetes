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
    await start("a", false); await start("b", false);
    let r = await tab.until("kubectl get pods -A --no-headers", (x) => x.out.trim() && !/ 0\/1 /.test(x.out), 90000); say("system pods", r.ok);
    const cap = async (l, dev, filter, secs) => { const p = await inner(nodes[l]); const f = `/tmp/cap-${l}-${dev}`; const c = spawn("sudo", ["nsenter", "-t", p, "-n", "timeout", String(secs), "tcpdump", "-nni", dev, "-tt", ...filter.split(" ")], { stdio: ["ignore", fs.openSync(f, "w"), "ignore"] }); await new Promise((ok) => { c.on("exit", ok); }); return fs.readFileSync(f, "utf8").trim().split("\n"); };
    // per client port: requests and answers that dev saw
    const flows = (lines) => { const m = new Map(); for (const l of lines) { const x = l.match(/IP (\S+)\.(\d+) > (\S+)\.(\d+): UDP/); if (!x) continue; const req = x[4] === "9000", port = req ? x[2] : x[4], e = m.get(port) ?? { req: 0, ans: 0 }; e[req ? "req" : "ans"]++; e.who = req ? `${x[1]} > ${x[3]}` : e.who; m.set(port, e); } return m; };
    for (let round = 1; round <= 5; round++) {
      await apply(tab, [["a", nodes.a.name], ["b", nodes.b.name]].map(([n, node]) => dpod(n, node)).join(""));
      ips = await ready(tab, ["a", "b"]);
      for (const [f, t] of [["a", "b"], ["b", "a"]]) await tab.sh(`kubectl exec ${f} -- sh -c 'T=""; for i in $(seq 1 60); do T="$T u$i=${ips[t]}:9000,udp"; done; nohup /probe client $T >/log 2>&1 &'`);
      await sleep(6000);
      const [bf, af] = await Promise.all([cap("b", "flannel.1", "udp and port 9000", 3), cap("a", "flannel.1", "udp and port 9000", 3)]);
      const B = flows(bf), A = flows(af), stuck = [...new Set([...A.keys(), ...B.keys()])].filter((p) => !(A.get(p)?.ans && B.get(p)?.ans));
      say(`round ${round} ${JSON.stringify(ips)}: ${A.size} and ${B.size} flows, without an answer: ${stuck.length}`, stuck.slice(0, 6).map((p) => `${p} a:${JSON.stringify(A.get(p) ?? null)} b:${JSON.stringify(B.get(p) ?? null)}`).join("; "));
      if (stuck.length && !globalThis.shown) { globalThis.shown = true;
        for (const l of ["a", "b"]) {
          say(`conntrack ${l}`, sh("sudo", "nsenter", "-t", await inner(nodes[l]), "-n", "conntrack", "-L", "-p", "udp").split("\n").filter((x) => stuck.slice(0, 3).some((p) => x.includes(`port=${p} `))).join("\n"));
          say(`routes ${l}`, sh("sudo", "nsenter", "-t", await inner(nodes[l]), "-n", "ip", "route"), sh("sudo", "nsenter", "-t", await inner(nodes[l]), "-n", "ip", "neigh"));
        }
        const outer = await Promise.all(["a", "b"].map((l) => cap(l, "eth0", "udp and port 8472", 2)));
        outer.forEach((lines, i) => say(`outer ${"ab"[i]}`, lines.flatMap((x, n) => (stuck.slice(0, 2).some((p) => (lines[n + 1] ?? "").includes(`.${p}`)) ? [x, lines[n + 1]] : [])).slice(0, 12).join("\n")));
        const outside = async (l) => { const f = `/tmp/out-${l}`; const c = spawn("sudo", ["nsenter", "-t", pidOf(nodes[l]), "-n", "timeout", "2", "tcpdump", "-nni", "eth0", "-tt", "udp", "and", "port", "8472"], { stdio: ["ignore", fs.openSync(f, "w"), "ignore"] }); await new Promise((ok) => { c.on("exit", ok); }); return fs.readFileSync(f, "utf8").split("\n"); };
        for (const l of ["a", "b"]) { const lines = await outside(l); say(`container ${l}`, lines.flatMap((x, n) => (stuck.slice(0, 2).some((p) => (lines[n + 1] ?? "").includes(`.${p}`)) ? [x, lines[n + 1]] : [])).slice(0, 12).join("\n")); }
        const all = await tab.sh("kubectl exec a -- sh -c 'grep -v up /log | head -5; cat /proc/net/snmp | grep -E Udp:'"); say(all.out);
      }
      await tab.sh("kubectl delete pod a b --now; kubectl delete service a b");
    }
  } catch (e) { say("ERR", e.stack ?? e, await state().catch(() => "")); for (const n of Object.values(nodes)) say(docker("logs", n.c).split("\n").filter((l) => /relay|webrtc|waits|pasta/.test(l)).slice(-25).join("\n")); process.exitCode = 1; }
  for (const n of Object.values(nodes)) { try { n.forward?.kill(); } catch {} docker("rm", "-f", n.c); }
  await tab.close(); process.exit();
})();
