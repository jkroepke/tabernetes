// cluster.reset() and the command reboot without a shared worker (?own of page.mjs): the control
// plane ends in the page, and a new one boots there, without a reload. embed.cjs and kubeapi.cjs
// have them with the shared worker. Needs playwright (NODE_PATH).
//
//   DIST=<dir> node page.mjs & node reset.cjs

const assert = require("node:assert/strict");
const { openTab } = require("./tab.cjs");

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function main() {
  const errors = [];
  const t = await openTab({ url: process.env.URL, query: "own", log: (l) => { if (l.startsWith("[pageerror]")) errors.push(l); if (process.env.VERBOSE) console.log(l); } }), { page } = t;
  const check = async (name, f) => { const t0 = Date.now(); await f(); console.log(`ok - ${name} (${Date.now() - t0} ms)`); };
  const evaluate = (f, arg) => page.evaluate(f, arg);
  const code = async (command) => (await t.sh(command)).code;
  const runs = async (name) => {
    await t.sh(`kubectl run ${name} --image=nginx:alpine`);
    const r = await t.until(`kubectl exec ${name} -- hostname`, (x) => x.code === 0, 180000);
    assert.ok(r.ok, r.out);
  };
  await evaluate(() => { globalThis.samePage = true; });

  await check("a pod, an object and a file", async () => {
    await runs("web");
    assert.equal(await code("kubectl create configmap old && echo text > ~/old.txt"), 0);
  });
  await check("reset ends a watch and boots a new cluster in the same page", async () => {
    const r = await evaluate(async () => {
      const { cluster } = globalThis;
      const watch = await cluster.api.fetch("/api/v1/namespaces/default/configmaps?watch=1");
      const reader = watch.body.getReader();
      const end = (async () => { while (!(await reader.read()).done); return "end"; })().catch((e) => e.message);
      // a second call waits for the same new cluster
      const both = Promise.all([cluster.reset(), cluster.reset()]);
      const run = () => cluster.exec("true").then((x) => `exit code ${x.exitCode}`, (e) => e.message);
      // at once: the old cluster is gone for a few milliseconds only, then a command waits for the new one
      const during = await run();
      await new Promise((res) => { setTimeout(res, 700); });
      const booting = await run();
      await both;
      return { end: await end, during, booting, busy: cluster.busy };
    });
    assert.match(r.end, /the control plane is gone/);
    assert.match(r.during, /the control plane is gone/);
    assert.equal(r.booting, "exit code 0");
    assert.equal(r.busy, false);
  });
  await check("nothing of the old cluster is left", async () => {
    assert.notEqual(await code("kubectl get configmap old"), 0);
    assert.notEqual(await code("kubectl get pod web"), 0);
    assert.notEqual(await code("cat ~/old.txt"), 0);
    assert.equal(await evaluate(() => document.querySelectorAll(".xterm").length), 1);
  });
  await check("a pod runs in the new cluster", () => runs("web"));
  await check("the command reboot does the same", async () => {
    const before = await evaluate(() => { globalThis.before = globalThis.tabernetesTerminal; return !!globalThis.before; });
    assert.ok(before);
    await t.type("reboot\r");
    for (let i = 0; i < 600 && !await evaluate(() => globalThis.tabernetesTerminal !== globalThis.before && !globalThis.cluster.busy); i++) await wait(100);
    assert.equal(await code("kubectl get nodes"), 0);
    assert.notEqual(await code("kubectl get pod web"), 0);
  });
  await check("the page was not reloaded, and had no errors", async () => {
    assert.equal(await evaluate(() => globalThis.samePage), true);
    assert.deepEqual(errors, []);
  });
  await check("a reload finds the new cluster", async () => {
    assert.equal(await code("kubectl create configmap new && echo text > ~/new.txt"), 0);
    await wait(4000); // the next save (state.go)
    await page.reload();
    for (let i = 0; i < 600 && !await evaluate(() => globalThis.cluster?.busy === false).catch(() => false); i++) await wait(100);
    assert.equal(await code("kubectl get configmap new && cat ~/new.txt"), 0);
    assert.notEqual(await code("kubectl get configmap old"), 0);
  });
  await t.close();
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
