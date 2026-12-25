#!/usr/bin/env node
// The network of the pods in the real page, in numbers: nginx:alpine behind a Service, and a
// pod with curl beside it, in the same tab and in a second one. Each round is a new browser
// with a new profile; with several URLs (page.mjs of two builds, each with its DIST and PORT)
// the builds take turns. Prints every round and the medians, with the CPU time of all
// processes of the browser (Linux).
//
//   OUTSIDE_PORT=80 node page.mjs &
//   NODE_PATH=<playwright> node netbench.cjs [rounds, default 3] [URL of page.mjs ...]
//
// ONLY   names of measurements, with commas (default: all)
// MIB    size of the large transfers between pods (default 512), in pieces of 64 MiB on one
//        connection: the file is in the page cache of nginx, so the network is what is measured
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openTab, cpu } = require("./tab.cjs");

const rounds = Number(process.argv[2] ?? 3);
const urls = process.argv.length > 3 ? process.argv.slice(3) : ["http://127.0.0.1:8079"];
const only = process.env.ONLY ? new Set(process.env.ONLY.split(",")) : null;
const PIECES = Math.max(1, Math.round(Number(process.env.MIB ?? 512) / 64));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[(s.length - 1) >> 1] : NaN; };

const WEB = `
apiVersion: v1
kind: Pod
metadata: {name: web, labels: {app: web}}
spec:
  containers:
  - name: nginx
    image: nginx:alpine
---
apiVersion: v1
kind: Service
metadata: {name: web}
spec:
  selector: {app: web}
  ports: [{port: 80}]
`;
const client = (name) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  containers:
  - name: curl
    image: curlimages/curl
    command: [sleep, infinity]
`;

// a second tab of the same browser: its own node, the same cluster
async function secondTab(tab, url) {
  const page = await tab.context.newPage();
  await page.goto(url);
  const end = Date.now() + 120000;
  while (!await page.evaluate(() => typeof globalThis.tabernetesTerminal?.capture === "function")) {
    if (Date.now() > end) throw new Error("no prompt in the second tab");
    await sleep(50);
  }
  return page;
}

async function visit(url, profile) {
  const tab = await openTab({ url, profile, log: process.env.LOG ? console.log : undefined });
  const out = {};
  const shIn = (page) => async (c, timeout = 180000) => {
    let timer;
    const r = await Promise.race([
      page.evaluate(async (cmd) => { let o = ""; const t = performance.now(); const code = await globalThis.tabernetesTerminal.capture(cmd, (s) => { o += s; }); return { out: o, code, ms: performance.now() - t }; }, c),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout: ${c}`)), timeout); }),
    ]).finally(() => clearTimeout(timer));
    if (r.code !== 0) throw new Error(`${c}: exit ${r.code}: ${r.out.trim().slice(-300)}`);
    return r;
  };
  const sh = shIn(tab.page);
  // a measurement: fn returns {name: value}; its CPU time goes with it
  const measure = async (name, fn) => {
    if (only && !only.has(name)) return;
    const before = cpu(), t = Date.now();
    try {
      Object.assign(out, await fn());
      out[`${name}.cpu`] = (cpu() - before) / ((Date.now() - t) / 1000) / 1000; // cores in use
    } catch (e) {
      console.log(`  ${name}: failed: ${e.message.slice(0, 300)}`);
    }
  };
  try {
    await sh(`cat > /root/web.yaml <<'EOF'${WEB}EOF\ncat > /root/client.yaml <<'EOF'${client("client")}EOF\nkubectl apply -f /root/web.yaml -f /root/client.yaml > /dev/null`);
    await sh("kubectl wait --for=condition=Ready pod/web pod/client --timeout=150s > /dev/null");
    const ip = (await sh("kubectl get pod web -o jsonpath='{.status.podIP}'")).out.trim();
    await sh("kubectl exec web -- sh -c 'truncate -s 64M /usr/share/nginx/html/big; truncate -s 32M /usr/share/nginx/html/mid'");
    // the cluster network of Go starts 2 s after the first pod; the first requests warm the code
    await sleep(3000);
    await sh("kubectl exec client -- curl -s -o /dev/null http://web/ -o /dev/null http://web/big");
    const curl = (c, target, n) => `kubectl exec ${c} -- sh -c 'i=0; while [ $i -lt ${n} ]; do curl -s -o /dev/null -w "%{time_namelookup} %{time_connect} %{time_starttransfer} %{time_total} %{speed_download}\\n" ${target}; i=$((i+1)); done'`;
    const table = (r) => r.out.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
    // n requests on one connection: a line of numbers for each
    const many = (c, n, target, format, options = "") => `kubectl exec ${c} -- sh -c 'curl -s ${options} -w "${format}\\n" $(yes "-o /dev/null ${target}" | head -n ${n})'`;
    const down = (name, c, target) => measure(name, async () => {
      const rates = [];
      for (let i = 0; i < 3; i++) {
        const t = table(await sh(many(c, PIECES, target, "%{time_total}")));
        rates.push(PIECES * 64 * 1.048576 / t.reduce((sum, x) => sum + x[0], 0));
      }
      return { [`${name} MB/s`]: median(rates) };
    });
    // a new process, a name lookup and a new connection per request
    const small = (name, c) => measure(name, async () => {
      const t = table(await sh(curl(c, "http://web/", 40)));
      return { [`${name}.dns ms`]: median(t.map((x) => x[0])) * 1000, [`${name}.connect ms`]: median(t.map((x) => x[1] - x[0])) * 1000, [`${name}.request ms`]: median(t.map((x) => x[3] - x[1])) * 1000 };
    });

    await down("service", "client", "http://web/big");
    await down("pod", "client", `http://${ip}/big`);
    await small("small", "client");
    // 200 requests on one connection
    await measure("keepalive", async () => {
      const t = table(await sh(many("client", 200, "http://web/", "%{time_total}"))).slice(1);
      return { "keepalive ms": median(t.map((x) => x[0])) * 1000 };
    });
    // 300 connections, one after the other, without a new process: what a connection costs
    await measure("connections", async () => {
      const t = table(await sh(many("client", 300, `http://${ip}/`, "%{time_connect} %{time_total}", '-H "Connection: close"'))).slice(1);
      return { "connections.connect ms": median(t.map((x) => x[0])) * 1000, "connections.total ms": median(t.map((x) => x[1])) * 1000 };
    });
    // a site outside the cluster: fetch() of the page. curl does not ask for names in localhost.
    await measure("outside", async () => {
      const host = "--resolve hub.localhost:80:192.168.87.1 http://hub.localhost/outside";
      const t = table(await sh(curl("client", `${host}?mib=64`, 3)));
      const s = table(await sh(curl("client", host, 20)));
      return { "outside MB/s": median(t.map((x) => x[4])) / 1e6, "outside.small ms": median(s.map((x) => x[3])) * 1000 };
    });
    // the terminal (Go in the shared worker) and kubectl
    await measure("wget", async () => {
      await sh(`wget -qO- http://${ip}/ > /dev/null`);
      const big = [], few = [];
      for (let i = 0; i < 3; i++) big.push(32 / ((await sh(`wget -qO- http://${ip}/mid > /dev/null`)).ms / 1000) * 1.048576);
      for (let i = 0; i < 10; i++) few.push((await sh(`wget -qO- http://${ip}/ > /dev/null`)).ms);
      return { "wget MB/s": median(big), "wget.small ms": median(few) };
    });
    await measure("port-forward", async () => {
      await sh("kubectl port-forward pod/web 8081:80 > /dev/null &\nsleep 2; wget -qO- localhost:8081/ > /dev/null");
      const big = [], few = [];
      for (let i = 0; i < 5; i++) big.push(32 / ((await sh("wget -qO- localhost:8081/mid > /dev/null")).ms / 1000) * 1.048576);
      for (let i = 0; i < 10; i++) few.push((await sh("wget -qO- localhost:8081/ > /dev/null")).ms);
      await sh("kill %1");
      return { "port-forward MB/s": median(big), "port-forward.small ms": median(few) };
    });
    await measure("exec", async () => {
      const outMs = (await sh("kubectl exec web -- cat /usr/share/nginx/html/mid > /dev/null")).ms;
      await sh("seq 1 2000000 > /root/numbers");
      const inMs = (await sh("kubectl exec -i web -- sh -c 'cat > /dev/null' < /root/numbers")).ms;
      const few = [];
      for (let i = 0; i < 10; i++) few.push((await sh("kubectl exec web -- true")).ms);
      return { "exec.stdout MB/s": 33.554432 / (outMs / 1000), "exec.stdin MB/s": 14.888896 / (inMs / 1000), "exec.true ms": median(few) };
    });
    // the same from a pod of another tab
    if (!only || [...only].some((n) => n.startsWith("tab2"))) {
      const page2 = await secondTab(tab, url + "/");
      const sh2 = shIn(page2);
      const node = (await sh("kubectl get pod web -o jsonpath='{.spec.nodeName}'")).out.trim();
      let node2;
      for (const end = Date.now() + 60000; !node2 && Date.now() < end; await sleep(200)) node2 = (await sh("kubectl get nodes -o jsonpath='{.items[*].metadata.name}'")).out.trim().split(" ").find((n) => n !== node);
      await sh2(`cat > /root/c2.yaml <<'EOF'${client("client2").replace("spec:", `spec:\n  nodeName: ${node2}`)}EOF\nkubectl apply -f /root/c2.yaml > /dev/null && kubectl wait --for=condition=Ready pod/client2 --timeout=150s > /dev/null`);
      await sh("kubectl exec client2 -- curl -s -o /dev/null http://web/ -o /dev/null http://web/big");
      await down("tab2", "client2", "http://web/big");
      await small("tab2.small", "client2");
    }
    return out;
  } finally {
    await tab.close();
  }
}

(async () => {
  const results = Object.fromEntries(urls.map((url) => [url, []]));
  const show = (o) => Object.entries(o).filter(([k]) => !k.endsWith(".cpu")).map(([k, v]) => {
    const [name, unit] = k.split(" "), c = o[`${name.split(".")[0]}.cpu`];
    return `${name} ${v >= 100 ? v.toFixed(0) : v.toFixed(2)} ${unit}${name.includes(".") || c === undefined ? "" : ` (${c.toFixed(2)} cores)`}`;
  }).join(", ");
  for (let i = 0; i < rounds; i++) {
    for (const url of i % 2 ? urls.toReversed() : urls) {
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tabernetes-profile-"));
      try {
        const r = await visit(url, profile);
        results[url].push(r);
        console.log(`round ${i} ${url}: ${show(r)}`);
      } catch (e) {
        console.log(`round ${i} ${url}: failed: ${e.message}`);
      } finally {
        fs.rmSync(profile, { recursive: true, force: true });
      }
    }
  }
  for (const [url, rs] of Object.entries(results)) {
    const keys = [...new Set(rs.flatMap((r) => Object.keys(r)))];
    console.log(`${url} (${rs.length} rounds, medians): ${show(Object.fromEntries(keys.map((k) => [k, median(rs.map((r) => r[k]))])))}`);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
