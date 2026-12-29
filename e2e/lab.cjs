// What a lab or a component of a page needs of the npm package: apply that rejects, signal of exec, wait,
// on, addCommand and destroy; with the shared worker and without one. page.mjs serves the page
// (globalThis.cluster, options). Needs playwright (NODE_PATH).
//
//   DIST=<dir> node page.mjs & node lab.cjs

const assert = require("node:assert/strict");
const { openTab, prompt } = require("./tab.cjs");

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function lab(query) {
  const errors = [], own = query === "own";
  const t = await openTab({ url: process.env.URL, query, log: (l) => { if (l.startsWith("[pageerror]")) errors.push(l); if (process.env.VERBOSE) console.log(l); } }), { page } = t;
  const check = async (name, f) => { const t0 = Date.now(); await f(); console.log(`ok - ${own ? "no shared worker: " : ""}${name} (${Date.now() - t0} ms)`); };
  const evaluate = (f, arg) => page.evaluate(f, arg);

  await check("apply rejects with what kubectl says", async () => {
    const r = await evaluate(async () => {
      const { cluster } = globalThis;
      const ok = await cluster.apply({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "a" } });
      const e = await cluster.apply("apiVersion: v1\nkind: ConfigMap\nmetadata: { name: b }\n---\napiVersion: v1\nkind: Nonsense\nmetadata: { name: c }").catch((x) => x);
      return { ok: ok.stdout, error: e instanceof Error, message: e.message, stdout: e.stdout, exitCode: e.exitCode };
    });
    assert.match(r.ok, /configmap\/a created/);
    assert.ok(r.error && /no matches for kind "Nonsense"/.test(r.message) && /configmap\/b created/.test(r.stdout) && r.exitCode === 1, JSON.stringify(r));
  });
  await check("signal ends a command line, and one that waits does not start", async () => {
    const r = await evaluate(async () => {
      const { cluster } = globalThis, t0 = performance.now(), ms = () => Math.round(performance.now() - t0);
      const name = (p) => p.then(() => "done", (e) => e.name);
      const first = name(cluster.exec("kubectl get configmaps --watch", { signal: AbortSignal.timeout(1000) }));
      const second = name(cluster.exec("echo x > /tmp/second", { signal: AbortSignal.timeout(300) }));
      const at = [await second, ms(), await first, ms()];
      const next = await cluster.exec("ls /tmp/second");
      const already = await name(cluster.exec("echo x", { signal: AbortSignal.abort() }));
      return { at, next: next.exitCode, after: ms(), already };
    });
    const [second, ms2, first, ms1] = r.at;
    assert.deepEqual([second, first, r.already], ["TimeoutError", "TimeoutError", "AbortError"]);
    assert.ok(ms2 < 900 && ms1 < 1900 && r.after < 5000 && r.next !== 0, JSON.stringify(r));
  });
  await check("wait for a condition, a function, a deletion; the terminal is free meanwhile", async () => {
    const r = await evaluate(async () => {
      const { cluster } = globalThis, signal = AbortSignal.timeout(100000);
      const solved = cluster.wait("cm/solution", (o) => o.data?.answer === "42", { signal });
      const web = cluster.wait("deployment/web", "Available", { signal });
      const code = (await cluster.exec("kubectl create configmap solution && kubectl patch configmap solution -p '{\"data\":{\"answer\":\"42\"}}' && kubectl create deployment web --image=nginx:alpine")).exitCode;
      const answer = (await solved).data.answer, { kind } = await web;
      const gone = cluster.wait("configmap/solution", "delete", { signal });
      await cluster.kubectl("delete", "configmap", "solution");
      const never = await cluster.wait("pod/never", "Ready", { signal: AbortSignal.timeout(500) }).catch((e) => e.name);
      return [code, answer, kind, await gone ?? "gone", never, (await cluster.wait("node/tab-1", "Ready")).kind, await cluster.wait("widget/a", "Ready").catch((e) => e.message)];
    });
    assert.deepEqual(r, [0, "42", "Deployment", "gone", "TimeoutError", "Node", 'wait: the cluster has no resource type "widget"']);
  });
  await check("several listeners, and one that ends", async () => {
    const r = await evaluate(async () => {
      const { cluster } = globalThis, seen = [];
      const off = cluster.on("busy", (b) => seen.push(["a", b]));
      const off2 = cluster.on("busy", (b) => seen.push(["b", b]));
      const idle = async () => { await new Promise((res) => { setTimeout(res, 100); }); while (cluster.busy) await new Promise((res) => { setTimeout(res, 50); }); };
      await cluster.type("true");
      await idle();
      off();
      await cluster.type("true");
      await idle();
      off2();
      let wrong;
      try { cluster.on("nothing", () => {}); } catch (e) { wrong = e.name; }
      return { seen, wrong };
    });
    assert.deepEqual(r, { seen: [["a", true], ["b", true], ["a", false], ["b", false], ["b", true], ["b", false]], wrong: "TypeError" });
  });
  await check("commands of the page, in exec", async () => {
    const r = await evaluate(async () => {
      const { cluster } = globalThis, out = async (c) => { const { stdout, stderr, exitCode } = await cluster.exec(c); return [stdout, stderr, exitCode]; };
      const remove = cluster.addCommand("check", async (args, { write, exec, stdin }) => {
        const web = await cluster.get("deployment", args[0]); // the shell waits for this command
        await cluster.apply({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "checked" } });
        write(`${web.metadata.name} ${stdin.trim()}\n`);
        await exec("echo err >&2");
        return exec("kubectl get cm checked -o name; exit 3");
      });
      const got = [await out("echo in | check web | tr a-z A-Z"), await out("check web"), await out("check nope")];
      remove();
      got.push(await out("check"));
      return got;
    });
    assert.deepEqual(r[0], ["WEB IN\nCONFIGMAP/CHECKED\n", "err\n", 0]);
    assert.deepEqual(r[1], ["web \nconfigmap/checked\n", "err\n", 3]);
    assert.ok(r[2][2] === 1 && /^check: .*deployments.apps "nope" not found/.test(r[2][1]), JSON.stringify(r[2]));
    assert.equal(r[3][2], 127);
  });
  await check("commands of the page, in the terminal: help, Tab, questions, Ctrl-C", async () => {
    await evaluate(() => {
      const { cluster } = globalThis;
      cluster.addCommand("lab-ask", async (args, { ask, write, exec }) => { write(`hello ${await ask("name? ")}\n`); await exec("kubectl get deployment web -o name"); });
      cluster.addCommand("lab-hang", (args, { signal, exec }) => {
        signal.addEventListener("abort", () => { globalThis.aborted = signal.reason.message; });
        return exec("echo hangs; sleep 1000");
      });
    });
    await t.type("lab-a\t\r");
    await t.shows((s) => /name\? $|name\?$/.test(s));
    await t.type("Joe\r");
    await t.shows((s) => /hello Joe\ndeployment\.apps\/web\n.*\$$/.test(s));
    await t.type("lab-hang\r");
    await t.shows((s) => /\nhangs$/.test(s));
    await t.type("\x03");
    await t.shows((s) => /\^C\n.*\$$/.test(s));
    assert.equal(await evaluate(() => globalThis.aborted), "cancelled");
    assert.equal((await t.sh("echo still")).out, "still\n");
    assert.match((await t.sh("kubectl get cm a -o name")).out, /configmap\/a/);
  });
  await check("destroy frees the page, and the next cluster has the objects of the last one", async () => {
    const r = await evaluate(async () => {
      const { createCluster } = await import("/tabernetes.js"), { cluster: old, options } = globalThis;
      const name = (p) => p.then(() => "done", (e) => e.message);
      await old.exec("kubectl create configmap kept; echo text > ~/kept.txt");
      const running = name(old.exec("sleep 1000")), waiting = name(old.wait("pod/never", "Ready"));
      let twice;
      try { createCluster(options); } catch (e) { twice = e.message; }
      let told = 0;
      old.on("busy", () => { told++; });
      const t0 = performance.now(), end = old.destroy().then(() => Math.round(performance.now() - t0));
      const page = [document.getElementById("tabernetes").childNodes.length, document.getElementById("tabernetes-status").childNodes.length, old.terminal === undefined];
      // like React in its strict mode: made, destroyed and made again at once
      const never = createCluster(options);
      void never.destroy();
      const now = globalThis.cluster = createCluster(options);
      await now.ready;
      return { twice, page, told, end: await end, ms: Math.round(performance.now() - t0), calls: [await running, await waiting, await name(old.exec("true")), await name(old.start()), await name(never.ready)],
        kept: (await now.get("configmap", "kept")).metadata.name, file: (await now.exec("cat ~/kept.txt")).stdout, terminals: document.querySelectorAll(".xterm").length };
    });
    console.log(`#   the end after ${r.end} ms, the next prompt after ${r.ms} ms`);
    assert.match(r.twice, /one cluster/);
    assert.deepEqual([r.page, r.told, r.calls, r.kept, r.file, r.terminals], [[0, 0, true], 0, Array(5).fill("the cluster was destroyed"), "kept", "text\n", 1]);
  });
  await check("a pod runs in it", async () => {
    await evaluate(() => globalThis.cluster.wait("deployment/web", "Available", { signal: AbortSignal.timeout(100000) }));
    // at once: the status must not be the one of the last cluster, whose pods are gone (staleDeployments in state.go)
    assert.equal((await t.sh("kubectl exec deploy/web -- echo hi")).out, "hi\n");
  });
  await check("destroy while it boots, and after shutdown", async () => {
    for (const ms of own ? [300, 1500] : [50, 300, 700, 1500]) {
      await evaluate(async (after) => {
        const { createCluster } = await import("/tabernetes.js");
        await globalThis.cluster.destroy();
        const c = globalThis.cluster = createCluster(globalThis.options);
        await new Promise((r) => { setTimeout(r, after); });
        void c.destroy();
        await (globalThis.cluster = createCluster(globalThis.options)).ready;
      }, ms);
      assert.match((await t.sh("kubectl get configmap kept -o name")).out, /configmap\/kept/, `after ${ms} ms`);
    }
    if (own) return; // shutdown loads the page again
    const kept = await evaluate(async () => {
      const { createCluster } = await import("/tabernetes.js");
      await globalThis.cluster.shutdown();
      await globalThis.cluster.destroy();
      globalThis.cluster = createCluster(globalThis.options);
      return (await globalThis.cluster.get("configmap", "kept")).metadata.name;
    });
    assert.equal(kept, "kept");
  });
  if (!own) {
    await check("other tabs go on after destroy", async () => {
      const other = await t.context.newPage();
      await other.goto(page.url());
      await prompt(other);
      await evaluate(() => globalThis.cluster.destroy());
      const nodes = async () => (await other.evaluate(() => globalThis.cluster.get("nodes"))).items.map((n) => n.metadata.name);
      for (let i = 0; i < 50 && (await nodes()).length > 1; i++) await wait(200);
      assert.equal((await nodes()).length, 1);
      await evaluate(async () => { const { createCluster } = await import("/tabernetes.js"); await (globalThis.cluster = createCluster(globalThis.options)).ready; });
      assert.match((await t.sh("kubectl get configmap kept -o name")).out, /configmap\/kept/);
      await other.close();
    });
  }
  assert.deepEqual(errors, []);
  await t.close();
}

(async () => { for (const query of process.argv[2] ? [process.argv[2].replace("shared", "")] : ["", "own"]) await lab(query); })()
  .then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
