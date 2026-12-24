// node prof.cjs <workload> <rounds> <query> <out.cpuprofile>: one run in headless Chromium with the
// CPU profiler of V8 on in the worker of the pods (over CDP: the worker waits for the debugger
// at its start, so the profile has all of it). Needs server.mjs running (PORT) and playwright.
const { chromium } = require("playwright");
const fs = require("fs");
const [wl, rounds, query, out] = process.argv.slice(2);
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  const cdp = await p.context().newCDPSession(p);
  let id = 0, worker;
  const waiting = new Map();
  const send = (method, params = {}) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    cdp.send("Target.sendMessageToTarget", { sessionId: worker, message: JSON.stringify({ id, method, params }) });
  });
  cdp.on("Target.receivedMessageFromTarget", ({ message }) => {
    const m = JSON.parse(message);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m.result); waiting.delete(m.id); }
  });
  cdp.on("Target.attachedToTarget", async ({ sessionId, targetInfo }) => {
    if (targetInfo.type !== "worker" || worker) return;
    worker = sessionId;
    await send("Profiler.enable");
    await send("Profiler.setSamplingInterval", { interval: 200 });
    await send("Profiler.start");
    await send("Runtime.runIfWaitingForDebugger");
  });
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
  await p.goto(`http://localhost:${process.env.PORT || 8078}/wasmkernel/test/browser/index.html?wl=${wl}&rounds=${rounds}&${query}`);
  await p.waitForFunction(() => window.result, null, { timeout: 600000 });
  const r = await p.evaluate(() => window.result);
  if (r.error) console.error(r.error);
  else console.log(r.log.join("\n"));
  const { profile } = await send("Profiler.stop");
  fs.writeFileSync(out, JSON.stringify(profile));
  await b.close();
})();
