#!/usr/bin/env node
// The time of the first pod of a tab in the real page, for both pod runtimes: `kubectl run
// web --image=nginx` 3 s after the prompt, to the first HTTP answer of the pod. Each round is
// a fresh visitor (a new profile: the image is pulled from page.mjs) and a return visit (the
// same profile in a new browser: the layers are in OPFS, the cluster is restored), for v86
// and for the wasm kernel in turns; then a second pod in the same tab. Prints the medians.
//
//   node page.mjs &
//   NODE_PATH=<playwright> node firstpod.cjs [rounds, default 8]
//   FIREFOX=<path of firefox> NODE_PATH=<puppeteer-core> node firstpod.cjs   (see tab.cjs)
//
// URL as in check.cjs; WAIT: ms between the prompt and kubectl run (default 3000)
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openTab } = require("./tab.cjs");

const rounds = Number(process.argv[2] ?? 8);
const wait = Number(process.env.WAIT ?? 3000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// kubectl run, then the address of the pod, then HTTP: the time is taken in the page
const run = (name) => `kubectl run ${name} --image=nginx > /dev/null; ip=; until [ -n "$ip" ]; do ip=$(kubectl get pod ${name} -o jsonpath='{.status.podIP}'); done; until wget -qO- $ip > /dev/null 2>&1; do sleep 0.01; done`;

async function visit(runtime, profile, names) {
  const tab = await openTab({ url: process.env.URL, runtime, profile });
  try {
    const out = { prompt: tab.prompt, pods: [] };
    for (const name of names) {
      await sleep(wait);
      const ms = await tab.page.evaluate(async (c) => {
        const t = performance.now();
        const code = await globalThis.tabernetesTerminal.capture(c, () => {});
        return code === 0 ? performance.now() - t : NaN;
      }, run(name));
      out.pods.push(ms);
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
  const results = { v86: { fresh: [], back: [] }, wasm: { fresh: [], back: [] } };
  for (let i = 0; i < rounds; i++) {
    for (const runtime of i % 2 ? ["wasm", "v86"] : ["v86", "wasm"]) {
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tabernetes-profile-"));
      try {
        const fresh = await visit(runtime, profile, ["web", "web2"]);
        const back = await visit(runtime, profile, ["again", "again2"]);
        results[runtime].fresh.push(fresh);
        results[runtime].back.push(back);
        const f = (v) => v.pods.map((p) => p.toFixed(0)).join(" / ");
        console.log(`round ${i} ${runtime}: fresh visitor: prompt ${fresh.prompt} ms, first / second pod ${f(fresh)} ms; return visit: prompt ${back.prompt} ms, pods ${f(back)} ms`);
      } catch (e) {
        console.log(`round ${i} ${runtime}: failed: ${e.message}`);
      } finally {
        fs.rmSync(profile, { recursive: true, force: true });
      }
    }
  }
  for (const [runtime, r] of Object.entries(results)) {
    for (const [kind, visits] of Object.entries(r)) {
      console.log(`${runtime} ${kind === "fresh" ? "fresh visitor" : "return visit"} (${visits.length} rounds): prompt ${median(visits.map((v) => v.prompt))} ms, ` +
        `first pod ${median(visits.map((v) => v.pods[0]))} ms, second pod ${median(visits.map((v) => v.pods[1]))} ms`);
    }
  }
  process.exit(0); // puppeteer (Firefox) keeps the process alive
})().catch((e) => { console.error(e); process.exit(1); });
