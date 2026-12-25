#!/usr/bin/env node
// The time of the first pod of a tab in the real page: `kubectl run web --image=nginx` 3 s
// after the prompt, to the first HTTP answer of the pod. Each round is a fresh visitor (a new
// profile: the image is pulled from page.mjs) and a return visit (the same profile in a new
// browser: the layers are in OPFS, the cluster is restored); then a second pod in the same
// tab. Prints the medians, on Linux with the CPU time of all processes of the browser. With several URLs (page.mjs of two builds, each with its DIST and
// PORT), the builds take turns.
//
//   node page.mjs &
//   NODE_PATH=<playwright> node firstpod.cjs [rounds, default 8] [URL of page.mjs ...]
//   FIREFOX=<path of firefox> NODE_PATH=<puppeteer-core> node firstpod.cjs   (see tab.cjs)
//
// WAIT: ms between the prompt and kubectl run (default 3000)
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openTab, cpu } = require("./tab.cjs");

const rounds = Number(process.argv[2] ?? 8);
const urls = process.argv.length > 3 ? process.argv.slice(3) : ["http://127.0.0.1:8079"];
const wait = Number(process.env.WAIT ?? 3000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// kubectl run, then the address of the pod, then HTTP: the time is taken in the page
const run = (name) => `kubectl run ${name} --image=nginx > /dev/null; ip=; until [ -n "$ip" ]; do ip=$(kubectl get pod ${name} -o jsonpath='{.status.podIP}'); done; until wget -qO- $ip > /dev/null 2>&1; do sleep 0.01; done`;

async function visit(url, profile, names) {
  const tab = await openTab({ url, profile });
  try {
    const out = { prompt: tab.prompt, pods: [], cpu: [] };
    for (const name of names) {
      await sleep(wait);
      const before = cpu();
      const ms = await tab.page.evaluate(async (c) => {
        const t = performance.now();
        const code = await globalThis.tabernetesTerminal.capture(c, () => {});
        return code === 0 ? performance.now() - t : NaN;
      }, run(name));
      out.pods.push(ms);
      out.cpu.push(cpu() - before);
    }
    // the next visit starts without pods; the cluster is saved a moment after a change
    await tab.sh(`kubectl delete pod ${names.join(" ")} --grace-period=0 --force > /dev/null 2>&1`);
    await sleep(2500);
    return out;
  } finally {
    await tab.close();
  }
}

const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? Math.round(s[(s.length - 1) >> 1]) : NaN; };

(async () => {
  const results = Object.fromEntries(urls.map((url) => [url, { fresh: [], back: [] }]));
  for (let i = 0; i < rounds; i++) {
    for (const url of i % 2 ? urls.toReversed() : urls) {
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tabernetes-profile-"));
      try {
        const fresh = await visit(url, profile, ["web", "web2"]);
        const back = await visit(url, profile, ["again", "again2"]);
        results[url].fresh.push(fresh);
        results[url].back.push(back);
        const f = (v) => `${v.pods.map((p) => p.toFixed(0)).join(" / ")} ms (CPU ${v.cpu.join(" / ")})`;
        console.log(`round ${i} ${url}: fresh visitor: prompt ${fresh.prompt} ms, first / second pod ${f(fresh)}; return visit: prompt ${back.prompt} ms, pods ${f(back)}`);
      } catch (e) {
        console.log(`round ${i} ${url}: failed: ${e.message}`);
      } finally {
        fs.rmSync(profile, { recursive: true, force: true });
      }
    }
  }
  for (const [url, r] of Object.entries(results)) {
    for (const [kind, visits] of Object.entries(r)) {
      console.log(`${url} ${kind === "fresh" ? "fresh visitor" : "return visit"} (${visits.length} rounds): prompt ${median(visits.map((v) => v.prompt))} ms, ` +
        ["first", "second"].map((n, k) => `${n} pod ${median(visits.map((v) => v.pods[k]))} ms (CPU ${median(visits.map((v) => v.cpu[k]))} ms)`).join(", "));
    }
  }
  process.exit(0); // puppeteer (Firefox) keeps the process alive
})().catch((e) => { console.error(e); process.exit(1); });
