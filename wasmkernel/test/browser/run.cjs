// node run.cjs <workload> <repetitions> <rounds> [query...]: each repetition in a new headless
// Chromium; prints every run and the medians (first pod: round 0; later pods: the others).
// A query is what index.html takes, e.g. "read=memory" "workers=each&prewarm=1"; several are
// run alternating, in the other order every second time. Prints the CPU time of all processes
// of the browser too. Needs server.mjs running (PORT) and playwright (NODE_PATH=$(npm root -g)).
// RSS=1: with keep=1, also prints the resident memory of the renderer while the last pod runs.
const { chromium } = require("playwright");
const fs = require("fs");
const [wl, reps, rounds, ...queries] = process.argv.slice(2);
if (!queries.length) queries.push("");
const port = process.env.PORT || 8078;
const med = (a) => { a = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return a.length ? a[(a.length - 1) >> 1] : NaN; };
// resident memory of the renderer processes below the browser (Linux)
function rss() {
  let total = 0;
  for (const p of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try {
      const cmd = fs.readFileSync(`/proc/${p}/cmdline`, "utf8");
      if (!cmd.includes("--type=renderer")) continue;
      const st = fs.readFileSync(`/proc/${p}/status`, "utf8");
      if (!cmd.includes(`--user-data-dir`) && !st) continue;
      const m = st.match(/VmRSS:\s+(\d+) kB/);
      if (m) total += Number(m[1]);
    } catch {}
  }
  return total / 1024;
}
(async () => {
  const res = Object.fromEntries(queries.map((v) => [v, []]));
  for (let i = 0; i < Number(reps); i++) for (const v of i % 2 ? [...queries].reverse() : queries) {
    // PROFILE=1: a profile on disk (as a real tab), else the incognito context of Playwright, whose OPFS is in memory
    const dir = process.env.PROFILE ? fs.mkdtempSync(require("os").tmpdir() + "/wk-") : null;
    const b = dir ? await chromium.launchPersistentContext(dir) : await chromium.launch();
    const p = await b.newPage();
    if (process.env.VERBOSE) p.on("console", (m) => console.error(v, m.text().slice(0, 400)));
    await p.goto(`http://localhost:${port}/wasmkernel/test/browser/index.html?wl=${wl}&rounds=${rounds}&${v}`);
    await p.waitForFunction(() => window.result, null, { timeout: 600000 });
    const r = await p.evaluate(() => window.result);
    if (r.error) { console.error(v, r.error, r.log.join("\n")); await b.close(); continue; }
    if (process.env.RSS) r.rss = rss();
    // CPU time of all processes of the browser since its start, in s
    try {
      const cdp = await (b.browser?.() ?? b).newBrowserCDPSession();
      r.cpu = (await cdp.send("SystemInfo.getProcessInfo")).processInfo.reduce((a, x) => a + x.cpuTime, 0);
    } catch {}
    await b.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    res[v].push(r);
    console.log(`${v || "default"}: compile ${r.compile.toFixed(0)} ms${r.prewarm ? `, prewarm ${r.prewarm.toFixed(0)} ms` : ""}, done ${r.rounds.map((x) => x.done.toFixed(0)).join(" ")}, total ${r.rounds.map((x) => x.total.toFixed(0)).join(" ")}${r.rss ? `, renderer RSS ${r.rss.toFixed(0)} MiB` : ""}${r.cpu ? `, CPU ${r.cpu.toFixed(2)} s` : ""}`);
    // the workload crypto: MB/s of each algorithm
    const speed = r.rounds.flatMap((x) => [...(x.console ?? "").matchAll(/^\+F:\d+:([^:]+):([\d.]+)/gm)]);
    if (speed.length) console.log("  " + speed.map(([, name, n]) => `${name} ${(n / 1e6).toFixed(0)}`).join(", ") + " MB/s");
  }
  for (const v of queries) {
    const first = res[v].map((r) => r.rounds[0]), later = res[v].flatMap((r) => r.rounds.slice(1));
    const line = (name, a) => `${name} (${a.length}): ` + ["ready", "started", "done", "total", "tabms", "readms", "switches", "idles", "yields"].map((k) => `${k} ${med(a.map((x) => x[k])).toFixed(k.endsWith("ms") ? 1 : 0)}`).join("  ");
    console.log(`${v || "default"}: compile ${med(res[v].map((r) => r.compile)).toFixed(0)} ms${process.env.RSS ? `, renderer RSS ${med(res[v].map((r) => r.rss)).toFixed(0)} MiB` : ""}, CPU of all processes ${med(res[v].map((r) => r.cpu)).toFixed(2)} s\n  ${line("first pod", first)}\n  ${line("later pods", later)}`);
  }
})();
