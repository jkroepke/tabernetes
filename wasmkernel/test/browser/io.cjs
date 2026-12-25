// Disk I/O of a pod in the test page (workload `io`, user/iobench.c): each repetition in a new headless
// Chromium with a profile on disk (OPFS of an incognito context is in memory and slow; PROFILE=0
// takes one). Prints the medians per line of iobench, and the pages that went to the store of the
// host and came back.
//
//   node io.cjs <repetitions> <query> [query...]     e.g. node io.cjs 3 "mem=512" "mem=192"
//
// Several queries are run alternating. Needs server.mjs running (PORT) with BIN and IMAGES of
// setup.sh, the image of the workload (pull.sh postgres:17 $IMAGES/postgres), and playwright
// (NODE_PATH=$(npm root -g)).
const { chromium } = require("playwright");
const fs = require("fs");
const [reps, ...queries] = process.argv.slice(2);
const port = process.env.PORT || 8078, wl = process.env.WL || "io";
const med = (a) => { a = a.slice().sort((x, y) => x - y); return a[(a.length - 1) >> 1]; };
(async () => {
  const res = {};
  for (let i = 0; i < Number(reps); i++) for (const v of queries) {
    const dir = process.env.PROFILE === "0" ? null : fs.mkdtempSync("/tmp/wk-");
    const b = dir ? await chromium.launchPersistentContext(dir) : await chromium.launch();
    const p = await b.newPage();
    if (process.env.VERBOSE) p.on("console", (m) => console.error(v, m.text().slice(0, 400)));
    await p.goto(`http://localhost:${port}/wasmkernel/test/browser/index.html?wl=${wl}&rounds=1&${v}`);
    await p.waitForFunction(() => window.result, null, { timeout: 900000 });
    const r = await p.evaluate(() => window.result);
    await b.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (r.error) { console.error(v, r.error, r.log.join("\n")); continue; }
    const round = r.rounds[0];
    const lines = { total: round.done, tabms: round.tabms, readms: round.readms, reads: round.reads, stores: round.stores, loads: round.loads };
    for (const l of round.console.split("\n")) { const m = l.match(/^(\S+) ([\d.]+) ms/); if (m) lines[m[1]] = Number(m[2]); }
    for (const [k, x] of Object.entries(lines)) ((res[k] ??= {})[v] ??= []).push(x);
    console.error(`${v}: done ${round.done.toFixed(0)} ms`);
  }
  console.log(["test", ...queries].join("\t"));
  for (const [k, per] of Object.entries(res)) console.log([k, ...queries.map((v) => per[v] ? med(per[v]).toFixed(1) : "-")].join("\t"));
})();
