// The calls of the npm package that a page needs to draw its own buttons, nodes and
// meter around the terminal: runningCluster, links, busy, type, nodes, usage. page.mjs serves
// the page (globalThis.cluster). Needs playwright (NODE_PATH).
//
//   DIST=<dir> node page.mjs & node embed.cjs

const assert = require("node:assert/strict");
const { openTab, prompt } = require("./tab.cjs");

const URL = process.env.URL ?? "http://127.0.0.1:8079";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const screen = (page) => page.evaluate(() => {
  const b = globalThis.tabernetesTerminal.term.buffer.active;
  return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join("\n");
});
const running = (page) => page.evaluate(async () => (await import("/tabernetes.js")).runningCluster({ assets: "/" }));

async function main() {
  const t = await openTab({ url: URL }), { page } = t;
  const check = async (name, f) => { await f(); console.log(`ok - ${name}`); };

  await check("the steps of the boot", async () => {
    const s = await screen(page);
    assert.match(s, /\[ {2}OK {2}\] Started kube-apiserver \(\d+\.\ds\)/);
    assert.doesNotMatch(s, /\[ \.{4} \]/);
  });
  // A CSS animation that runs draws every frame of the screen, also for a cursor that changes twice per second.
  if (!process.env.FIREFOX && !process.env.WEBDRIVER) await check("a cursor that blinks draws the page twice per second, and not at all after a rest", async () => {
    const cdp = await t.context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const styles = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "RecalcStyleCount").value;
    const drawn = async () => { const before = await styles(); await wait(2000); return await styles() - before; };
    const colors = async () => {
      const seen = new Set();
      for (let i = 0; i < 12; i++, await wait(100)) seen.add(await page.evaluate(() => getComputedStyle(document.querySelector(".xterm-cursor")).backgroundColor));
      return seen.size;
    };
    await page.evaluate(() => globalThis.tabernetesTerminal.term.focus());
    const blinks = [await colors(), await drawn()];
    // 10 s later
    await page.evaluate(() => { const now = performance.now(); performance.now = () => now + 11000; });
    await wait(700);
    const rests = [await colors(), await drawn()];
    await page.evaluate(() => { delete performance.now; });
    await page.keyboard.type("x");
    await page.keyboard.press("Backspace");
    const again = await colors();
    assert.ok(blinks[0] === 2 && blinks[1] < 20, blinks.join());
    assert.deepEqual(rests, [1, 0]);
    assert.equal(again, 2);
  });
  await check("onProgress of the download", async () => {
    const [first, { loaded, total, cached }] = await page.evaluate(() => [globalThis.firstProgress, globalThis.lastProgress]);
    assert.equal(first.total, total);
    assert.ok(loaded > 2 ** 20 && loaded === total && !cached, `${loaded} of ${total}`);
  });
  // Both ask Go for something whose code loads later: the first time counts.
  await check("the first command has several lines, the second is help", async () => {
    const idle = async () => { for (let i = 0; i < 100 && await page.evaluate(() => globalThis.cluster.busy); i++) await wait(100); };
    for (const line of ["for i in 1 2; do", "echo li''ne $i", "done", "help"]) {
      await page.evaluate((l) => globalThis.cluster.type(l), line);
      await wait(100);
      await idle();
    }
    const s = await screen(page);
    assert.match(s, /\nline 1\nline 2\n/);
    assert.match(s, /alias cd echo/);
  });
  await check("runningCluster in a tab without a cluster, and the commands of a link", async () => {
    const other = await t.context.newPage();
    await other.goto(`${URL}/xterm.css`);
    assert.deepEqual(await running(other), { tabs: 1 });
    await other.goto(`${URL}/#run=kubectl+get+nodes`);
    for (let i = 0; i < 100 && !/\$ kubectl get nodes/.test(await screen(other).catch(() => "")); i++) await wait(100);
    assert.match(await screen(other), /\$ kubectl get nodes\s*$/);
    assert.equal(other.url(), `${URL}/`);
    assert.deepEqual(await running(page), { tabs: 2 });
    await other.close();
  });
  // Each tab has its own setting, also in one shared worker. The old way (?data) has both commands.
  await check("doom and llm are off by default, and a tab of the same cluster has them", async () => {
    const other = await t.context.newPage();
    await other.goto(`${URL}/?data`);
    await prompt(other);
    assert.deepEqual(await running(page), { tabs: 2 });
    const commands = (p) => p.evaluate(async () => {
      const { tabernetesTerminal: { capture, exec, term }, tabernetesSession: s } = globalThis;
      const codes = [await capture("doom --help"), await capture("llm --help")];
      const { items } = await s.complete("", []);
      await exec("help");
      await new Promise((res) => term.write("", res));
      return [codes, items.filter((n) => n === "doom" || n === "llm")];
    });
    for (const [p, on] of [[page, false], [other, true]]) {
      assert.deepEqual(await commands(p), on ? [[2, 2], ["doom", "llm"]] : [[127, 127], []]);
      const s = await screen(p);
      assert.match(s, /New here\?/);
      assert.match(s, /vnc <port>/);
      assert.equal(/\b(doom|llm|KubeDoom)\b/.test(s), on, s);
    }
    await other.close();
  });
  await check("logs of the control plane", async () => {
    const logs = await page.evaluate(async () => [await globalThis.cluster.logs(), await globalThis.cluster.logs(3)]);
    assert.match(logs[0], /^[IW]\d{4} /m); // klog
    assert.ok(logs[1].split("\n").length <= 4, logs[1]);
  });
  await check("type replaces what is on the prompt, busy", async () => {
    const r = await page.evaluate(async () => {
      const { cluster } = globalThis, sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      globalThis.tabernetesTerminal.term.paste("half a li");
      const before = cluster.busy;
      await cluster.type("echo ty''ped; sleep 1");
      await sleep(300);
      const during = cluster.busy;
      await sleep(1500);
      return [before, during, cluster.busy];
    });
    assert.deepEqual(r, [false, true, false]);
    assert.match(await screen(page), /\ntyped\n/);
  });
  await check("the nodes of join, with the error of the relay", async () => {
    const r = await page.evaluate(async (relay) => {
      const { cluster } = globalThis;
      const a = await cluster.join({});
      const waiting = cluster.nodes;
      const wrong = await a.accept("nonsense").catch((e) => e.name);
      await cluster.unjoin(a.name);
      const b = await cluster.join({ keep: true, relay });
      for (let i = 0; i < 100 && !cluster.nodes[0]?.error; i++) await new Promise((res) => setTimeout(res, 100));
      const kept = cluster.nodes;
      await cluster.unjoin(b.name);
      return { waiting, wrong, kept, after: [...cluster.nodes], told: [...globalThis.lastNodes] };
    }, `${URL}/norelay`);
    assert.deepEqual(r.waiting.map(({ here, keep, state }) => [here, keep, state]), [[false, false, "waiting"]]);
    assert.equal(r.wrong, "TypeError");
    assert.match(r.kept[0].error, /relay/);
    assert.equal(r.kept[0].keep, true);
    assert.deepEqual([r.after, r.told], [[], []]);
  });
  await check("usage while a command runs", async () => {
    const [a, b] = await page.evaluate(async () => {
      const { cluster } = globalThis;
      const first = await cluster.usage();
      // Go needs more than a moment for the metrics: the clock of Firefox has steps of 1 ms, and waiting takes less
      await cluster.type("kubectl get --raw /metrics > /dev/null; sleep 2");
      await new Promise((res) => setTimeout(res, 1000));
      return [first, await cluster.usage()];
    });
    assert.ok(b.controlPlane.cpu > a.controlPlane.cpu && b.controlPlane.memory > 50e6 && b.storage.used > 1e6, JSON.stringify([a, b]));
  });
  await check("shutdown keeps the cluster, with purge it does not", async () => {
    const r = await page.evaluate(async () => {
      const { cluster } = globalThis, has = async () => (await cluster.kubectl("get", "configmap", "kept")).exitCode === 0;
      await cluster.kubectl("create", "configmap", "kept");
      await cluster.shutdown();
      const down = await cluster.kubectl("get", "nodes").catch((e) => e.message);
      await cluster.start();
      const kept = await has();
      await cluster.shutdown({ purge: true });
      await cluster.start();
      return [down, kept, await has()];
    });
    assert.deepEqual(r, ["the cluster is shut down", true, false]);
  });
  await t.close();
  const old = await openTab({ url: URL, query: "data" });
  await check("data-* attributes", async () => assert.match((await old.sh("kubectl get nodes")).out, /tab-1/));
  await old.close();
  await withoutTerminal("api");
  await withoutTerminal("api&own"); // the control plane in the tab
}
// createCluster without the option terminal
async function withoutTerminal(query) {
  const t = await openTab({ url: URL, query }), { page } = t, own = query.includes("own");
  const check = async (what, f) => { await f(); console.log(`ok - no terminal${own ? ", no shared worker" : ""}: ${what}`); };
  await check("nothing on the page, and the API works", async () => {
    const r = await page.evaluate(async () => {
      const { cluster } = globalThis;
      await cluster.ready;
      await cluster.apply({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "kept" }, data: { a: "b" } });
      const typed = await cluster.type("ls").catch((e) => e.message);
      return [(await cluster.get("configmap", "kept")).data.a, await cluster.exec("echo hi | tr h H; exit 3"), cluster.busy, cluster.terminal === undefined,
        document.getElementById("tabernetes").childNodes.length, document.querySelectorAll(".xterm").length, typed, (await cluster.usage()).controlPlane.memory > 50e6];
    });
    assert.deepEqual(r, ["b", { output: "Hi\n", stdout: "Hi\n", stderr: "", exitCode: 3 }, false, true, 0, 0, "type needs a terminal: the option terminal of createCluster", true]);
  });
  await check("shutdown and start", async () => {
    await page.evaluate(() => { void globalThis.cluster.shutdown(); }); // without a shared worker it reloads the page
    for (let i = 0; i < 100 && !await page.evaluate(() => globalThis.lastStop).catch(() => null); i++) await wait(100);
    const r = await page.evaluate(async () => {
      const { cluster } = globalThis;
      const down = await cluster.exec("true").catch((e) => e.message);
      await cluster.start();
      return [down, globalThis.lastStop, (await cluster.get("configmap", "kept")).data.a];
    });
    assert.deepEqual(r, ["the cluster is shut down", "shutdown", "b"]);
  });
  await t.close();
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
