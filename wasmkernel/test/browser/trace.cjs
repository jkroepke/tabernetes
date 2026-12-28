// node trace.cjs <workload> <directory> [query]: one first pod in a new headless Chromium, recorded
// for charts over time (charts.mjs makes them):
//   threads.json   the CPU time of every thread of the browser, every 20 ms (/proc, Linux)
//   pod.cpuprofile the CPU profile of V8 of the worker of the pod (INTERVAL us, default 200)
//   trace.json     the trace events of V8 about Wasm: every function that Liftoff and TurboFan compile
//   run.json       the result of the page, with what the CPU did over time (../heat.mjs)
// The query is what index.html takes; `cpu=a64-cpu-prof` with a CPU built with
// `--features prof,dbg` adds the pages of code to run.json. All times are in ms on one clock.
// Needs server.mjs running (PORT) and playwright (NODE_PATH=$(npm root -g)).
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const [wl, dir, query = ""] = process.argv.slice(2);
const port = process.env.PORT || 8078;
const mono = () => Number(process.hrtime.bigint() / 1000n) / 1000;
// performance.timeOrigin + performance.now() of the page, minus the clock of the trace and the profile
const epoch = Date.now() - mono();

// --- the threads of the browser: every process below this one ---
const threads = new Map(), times = [];
let pids = [], round = 0;
function processes() {
  const parent = new Map();
  for (const p of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(p)) continue;
    try { parent.set(Number(p), Number(fs.readFileSync(`/proc/${p}/stat`, "utf8").split(") ").pop().split(" ")[1])); } catch {}
  }
  const below = (p) => { for (let i = 0; i < 20 && p > 1; i++) { p = parent.get(p); if (p === process.pid) return true; } return false; };
  pids = [...parent.keys()].filter(below);
}
function sample() {
  if (round % 12 === 0) processes();
  times.push(mono());
  for (const pid of pids) {
    let tids;
    try { tids = fs.readdirSync(`/proc/${pid}/task`); } catch { continue; }
    for (const tid of tids) {
      const key = `${pid}/${tid}`;
      let t = threads.get(key);
      if (!t) {
        let type = "browser";
        try { type = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").match(/--type=([a-z-]+)/)?.[1] ?? "browser"; } catch {}
        threads.set(key, t = { pid, tid: Number(tid), type, name: "", last: 0, quiet: 0, seen: 0, cpu: [] });
      }
      // a thread that did nothing for a second is read every tenth time
      if (t.quiet > 50 && round % 10) continue;
      try {
        if (t.seen++ < 4 || round % 100 === 0) t.name = fs.readFileSync(`/proc/${key.replace("/", "/task/")}/comm`, "utf8").trim();
        const ns = Number(fs.readFileSync(`/proc/${key.replace("/", "/task/")}/schedstat`, "utf8").split(" ")[0]);
        const d = (ns - t.last) / 1e6;
        if (t.last && d > 0.05) { t.cpu.push(times.length - 1, Math.round(d * 100) / 100); t.quiet = 0; } else t.quiet++;
        t.last = ns;
      } catch {}
    }
  }
  round++;
}

(async () => {
  fs.mkdirSync(dir, { recursive: true });
  // a profile on disk, as a real tab has it: the OPFS of an incognito context is in the memory of the browser process
  const profileDir = fs.mkdtempSync(path.join(require("os").tmpdir(), "wk-"));
  const b = await chromium.launchPersistentContext(profileDir);
  const p = await b.newPage();
  const cdp = await b.newCDPSession(p);
  // --- the CPU profile of every worker: it waits for the debugger at its start ---
  let id = 0;
  const waiting = new Map(), workers = [];
  const send = (sessionId, method, params = {}) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) }).catch(() => resolve(null));
  });
  cdp.on("Target.receivedMessageFromTarget", ({ message }) => {
    const m = JSON.parse(message);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m.result); waiting.delete(m.id); }
  });
  cdp.on("Target.attachedToTarget", async ({ sessionId, targetInfo }) => {
    if (targetInfo.type !== "worker") return;
    workers.push(sessionId);
    await send(sessionId, "Profiler.enable");
    await send(sessionId, "Profiler.setSamplingInterval", { interval: Number(process.env.INTERVAL || 200) });
    await send(sessionId, "Profiler.start");
    await send(sessionId, "Runtime.runIfWaitingForDebugger");
  });
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
  await cdp.send("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { includedCategories: ["blink.user_timing", "v8.wasm", "disabled-by-default-v8.wasm.detailed", "disabled-by-default-v8.gc"] } });
  const timer = setInterval(sample, 20);
  const start = mono();
  // keep=1: the worker of the pod stays, with its profile
  await p.goto(`http://localhost:${port}/wasmkernel/test/browser/index.html?wl=${wl}&rounds=1&workers=each&prewarm=1&keep=1&heat=1&${query}`);
  await p.waitForFunction(() => window.result, null, { timeout: 1200000 });
  const end = mono();
  clearInterval(timer);
  const r = await p.evaluate(() => window.result);
  if (r.error) { console.error(r.error, r.log.join("\n")); process.exit(1); }
  const { profile } = await send(workers.at(-1), "Profiler.stop");
  const traced = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  const { stream } = await traced, chunks = [];
  for (;;) {
    const c = await cdp.send("IO.read", { handle: stream, size: 1 << 20 });
    chunks.push(c.base64Encoded ? Buffer.from(c.data, "base64") : Buffer.from(c.data));
    if (c.eof) break;
  }
  const trace = JSON.parse(Buffer.concat(chunks).toString());
  await b.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
  const at = Object.fromEntries(Object.entries(r.rounds[0].at).map(([k, v]) => [k, v - epoch]));
  fs.writeFileSync(path.join(dir, "threads.json"), JSON.stringify({ times, threads: [...threads.values()].filter((t) => t.cpu.length).map(({ pid, tid, type, name, cpu }) => ({ pid, tid, type, name, cpu })) }));
  fs.writeFileSync(path.join(dir, "pod.cpuprofile"), JSON.stringify(profile));
  fs.writeFileSync(path.join(dir, "trace.json"), JSON.stringify(trace.traceEvents ?? trace));
  fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ wl, query, start, end, epoch, at, result: r }));
  console.log(r.log.join("\n"));
  console.log(`${wl}: pod ${(at.done - at.go).toFixed(0)} ms after "go"; ${threads.size} threads, ${profile.samples.length} samples, ${(trace.traceEvents ?? trace).length} trace events -> ${dir}`);
})();
