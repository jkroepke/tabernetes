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
    say(docker("exec", nodes.a.c, "pasta", "--version").split("\n")[0], sh("sh", "-c", "ps ax -o args | grep '[p]asta.*8472\\|passt.*8472'"));
    const capture = async (l, where, dev, filter, secs) => { const p = where === "in" ? await inner(nodes[l]) : pidOf(nodes[l]); const f = `/tmp/cap-${l}-${where}-${dev}`; const c = spawn("sudo", ["nsenter", "-t", p, "-n", "timeout", String(secs), "tcpdump", "-nni", dev, "-tt", ...filter.split(" ")], { stdio: ["ignore", fs.openSync(f, "w"), "ignore"] }); await new Promise((ok) => { c.on("exit", ok); }); return fs.readFileSync(f, "utf8").trim().split("\n"); };
    const inNode = async (l, where, ...cmd) => sh("sudo", "nsenter", "-t", where === "in" ? await inner(nodes[l]) : pidOf(nodes[l]), "-n", ...cmd);
    let shown = 0;
    for (let round = 1; round <= 4 && shown < 2; round++) {
      if (round > 1) {
        docker("rm", "-f", nodes.a.c); const old = nodes.a.name;
        await tab.until("kubectl get nodes --no-headers", (x) => !x.out.includes(`${old} `), 60000); await tab.sh("kubectl delete pod a b --now --ignore-not-found"); await start("a", false);
      }
      await setup();
      for (const [f, t] of [["a", "b"], ["b", "a"]]) await tab.sh(`kubectl exec ${f} -- sh -c 'T=""; for i in $(seq 1 30); do T="$T u$i=${ips[t]}:9000,udp"; done; ID=77 nohup /probe-c client $T >/log2 2>&1 &'`);
      await sleep(6000);
      const caps = await Promise.all(["a", "b"].map((l) => capture(l, "in", "flannel.1", "udp and port 9000", 3)));
      const m = new Map();
      caps.forEach((lines, i) => { for (const line of lines) { const x = line.match(/IP (\S+)\.(\d+) > (\S+)\.(\d+): UDP/); if (!x || ![x[1], x[3]].every((ip) => ip === ips.a || ip === ips.b)) continue; const req = x[4] === "9000", k = req ? `${x[1]}:${x[2]}` : `${x[3]}:${x[4]}`, e = m.get(k) ?? { a: [0, 0], b: [0, 0] }; e["ab"[i]][req ? 0 : 1]++; m.set(k, e); } });
      const stuck = [...m].filter(([k, e]) => !e[k.startsWith(`${ips.a}:`) ? "a" : "b"][1]);
      say(`round ${round} a=${nodes.a.name} ${ips.a} b=${nodes.b.name} ${ips.b}: ${m.size} flows, stuck ${stuck.length}`, stuck.map(([k, e]) => `${k} on a ${e.a} on b ${e.b}`).join("; "));
      if (!stuck.length) continue;
      shown++;
      const ports = stuck.slice(0, 3).map(([k]) => k.split(":")[1]), hit = (lines) => lines.flatMap((x, n) => (/ > /.test(lines[n + 1] ?? "") && /vni/.test(x) && ports.some((p) => new RegExp(`\\.${p}( |:)`).test(lines[n + 1])) ? [`${x.trim()} || ${lines[n + 1].trim()}`] : []));
      const [ai, ao, bi, bo, br] = await Promise.all([capture("a", "in", "eth0", "udp and port 8472", 2), capture("a", "out", "eth0", "udp and port 8472", 2), capture("b", "in", "eth0", "udp and port 8472", 2), capture("b", "out", "eth0", "udp and port 8472", 2),
        capture("b", "out", "any", "icmp", 2)]);
      for (const [n, x] of [["b inside", bi], ["b container", bo], ["a container", ao], ["a inside", ai]]) { const h = hit(x); say(`${n}: ${h.length} packets of ${ports}`, "\n" + h.slice(0, 4).join("\n")); }
      say("icmp at b", br.slice(0, 6).join("\n"));
      const outer = [...new Set(hit(bi).map((x) => x.match(/\.(\d+) > \S+\.8472/)?.[1]).filter(Boolean))]; say("outer source ports", outer.join(" "));
      for (const l of ["b", "a"]) for (const w of ["out", "in"]) say(`sockets ${l} ${w}`, (await inNode(l, w, "ss", "-uanpe")).split("\n").filter((x) => outer.some((p) => x.includes(`:${p} `)) || /:8472 /.test(x)).slice(0, 12).join("\n"));
      for (const l of ["b", "a"]) say(`conntrack ${l}`, (await inNode(l, "in", "conntrack", "-L", "-p", "udp")).split("\n").filter((x) => [...ports, ...outer].some((p) => x.includes(`port=${p} `))).slice(0, 12).join("\n"));
      say("host conntrack", sh("sudo", "conntrack", "-L", "-p", "udp").split("\n").filter((x) => outer.some((p) => x.includes(`port=${p} `))).slice(0, 8).join("\n"));
      for (const l of ["b", "a"]) say(`nets ${l}`, await inNode(l, "in", "ip", "route"), await inNode(l, "in", "ip", "neigh"), await inNode(l, "in", "bridge", "fdb", "show", "dev", "flannel.1"));
      say("log of the client in b", (await tab.sh("kubectl exec b -- sh -c 'grep udp /log /log2 | grep -v \"got 5\" | tail -12'")).out);
      await sleep(5000); const again = await capture("b", "in", "flannel.1", `udp and port ${ports[0]}`, 2); say(`5 s later, ${ports[0]} on b`, again.slice(0, 4).join("\n"));
    }
  } catch (e) { say("ERR", e.stack ?? e, await state().catch(() => "")); for (const n of Object.values(nodes)) say(docker("logs", n.c).split("\n").filter((l) => /relay|webrtc|waits|pasta/.test(l)).slice(-25).join("\n")); process.exitCode = 1; }
  for (const n of Object.values(nodes)) { try { n.forward?.kill(); } catch {} docker("rm", "-f", n.c); }
  await tab.close(); process.exit();
})();
