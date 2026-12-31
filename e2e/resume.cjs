#!/usr/bin/env node
// A visitor comes back, and the control plane of the last visit goes on (web/src/hibernate.ts): the
// cluster and the files of ~ must be there with a good image, one of an older release, a broken one, one of
// another build, and when the tab that unpacks it closes. Then a tab opens while another one
// shuts the cluster down. Only Chromium keeps the control plane long enough to save it. Takes about two minutes.
//
//   node page.mjs &                                as for check.cjs
//   NODE_PATH=<playwright> node resume.cjs [regular expression]
//
// URL     of page.mjs (default http://127.0.0.1:8079)
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { openTab } = require("./tab.cjs");

const url = process.env.URL ?? "http://127.0.0.1:8079", want = new RegExp(process.argv[2] ?? "");
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// Runs in the page: changes the saved image, and returns whether there is one.
async function edit(how) {
  const done = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const db = await done(indexedDB.open("tabernetes", 1));
  const store = () => db.transaction("cluster", "readwrite").objectStore("cluster");
  const image = await done(store().get("hibernated"));
  if (image && how) {
    const zip = (s, T) => new Response(s.pipeThrough(new T("gzip"))).blob();
    if (how === "old") image.data = await zip(new Blob(await Promise.all(image.data.map((b) => zip(b.stream(), DecompressionStream)))).stream(), CompressionStream);
    if (how === "broken") image.data[0] = new Blob([new Uint8Array(1000)]);
    if (how === "build") image.build = "0123456789abcdef";
    const put = store();
    put.put(image, "hibernated");
    await new Promise((ok, no) => { put.transaction.oncomplete = ok; put.transaction.onabort = () => no(put.transaction.error); });
  }
  db.close();
  return !!image;
}

/** the end of a visit, and of the shared worker once the image is saved */
async function leave(tab, how) {
  await tab.page.goto(`${url}/xterm.css`);
  for (let i = 0; !await tab.page.evaluate(edit, ""); i++) {
    if (i === 60) throw new Error("no image after 30 s");
    await sleep(500);
  }
  if (how) await tab.page.evaluate(edit, how);
  await tab.close();
}

/** what whole and leave need of a page that openTab did not open */
const tabOf = (page, context) => ({
  page, context,
  sh: (c) => page.evaluate(async (l) => { let out = ""; const code = await globalThis.tabernetesTerminal.capture(l, (s) => { out += s; }); return { out, code }; }, c),
  screen: () => page.evaluate(() => { const b = globalThis.tabernetesTerminal.term.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join("\n"); }),
  close: () => context.close(),
});

let visits = 0;
/** all that the visits before left behind, and that the cluster still works */
async function whole(tab, resumed) {
  const must = async (command, test) => {
    const { out, code } = await tab.sh(command);
    if (code !== 0 || !test.test(out)) throw new Error(`${command} [${code}]: ${out.trim().slice(-300)}`);
  };
  if (resumed !== undefined) {
    if (/Resumed the control plane/.test(await tab.screen()) !== resumed) throw new Error(resumed ? "it booted" : "it resumed");
  }
  for (let i = 0; i < visits; i++) await must(`cat ~/deep/er/f${i} && kubectl get configmap c${i} -o jsonpath='{.data.v}'`, new RegExp(`^v${i}\\s+v${i}$`));
  await must(`mkdir -p ~/deep/er && echo v${visits} > ~/deep/er/f${visits} && kubectl create configmap c${visits} --from-literal=v=v${visits}`, /created/);
  await must(`kubectl run p${visits} --image busybox --restart Never -- echo hi && kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/p${visits} --timeout=60s`, /condition met/);
  visits++;
}

const checks = {
  "the control plane goes on": ["", true],
  "again, with an image of v3.3.0": ["old", true],
  "a broken image: the cluster boots": ["broken", false],
  "an image of another build: the cluster boots": ["build", false],
};

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "resume-"));
  let failed = 0, tab = await openTab({ url, profile });
  const check = async (name, run) => {
    if (!want.test(name)) return;
    try {
      const said = await run();
      console.log(`ok    ${name}${said ? ` (${said})` : ""}`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${name}: ${e.message}`);
    }
  };
  try {
    await whole(tab, false);
    for (const [name, [how, resumed]] of Object.entries(checks)) {
      await check(name, async () => {
        await leave(tab, how);
        tab = await openTab({ url, profile });
        await whole(tab, resumed);
      });
    }
    await check("the browser still has the unzstd.js of v3.3.0 in its cache", async () => {
      await leave(tab);
      const { chromium } = require("playwright");
      const context = await chromium.launchPersistentContext(profile, {}), page = await context.newPage();
      // what that one does with a Blob
      await page.route("**/unzstd.js*", async (route) => {
        const code = await (await route.fetch()).text();
        await route.fulfill({ contentType: "text/javascript", body: `${code}\n{ const f = onmessage; onmessage = (e) => (e.data instanceof Blob ? postMessage({ out: new Uint8Array(0) }) : f(e)); }` });
      });
      await page.goto(url);
      tab = tabOf(page, context);
      await page.waitForFunction(() => typeof globalThis.tabernetesTerminal?.capture === "function", null, { timeout: 40000 });
      await whole(tab, true);
    });
    await check("the tab that unpacks the image closes", async () => {
      await leave(tab);
      // The first tab never answers for the image. Then it closes, and the second one still waits.
      const { chromium } = require("playwright");
      const context = await chromium.launchPersistentContext(profile, {});
      const first = await context.newPage(), second = await context.newPage();
      await first.addInitScript(() => {
        const { postMessage } = MessagePort.prototype;
        MessagePort.prototype.postMessage = function (m, ...rest) { if (m?.type === "unpacked") globalThis.asked = true; else postMessage.call(this, m, ...rest); };
      });
      await first.goto(url);
      await first.waitForFunction(() => globalThis.asked);
      await second.goto(url);
      await sleep(3000); // the binary has arrived
      const ready = () => second.evaluate(() => typeof globalThis.tabernetesTerminal?.capture === "function");
      if (await ready()) throw new Error("the control plane did not wait for the image");
      await first.close();
      for (let i = 0; !await ready(); i++) {
        if (i === 200) throw new Error("no prompt after 20 s");
        await sleep(100);
      }
      await second.goto(`${url}/xterm.css`);
      await context.close(); // what it changed is in the database
      tab = await openTab({ url, profile });
      await whole(tab);
    });
    await check("a tab opens while the cluster shuts down", async () => {
      if (!tab.type) { await tab.close(); tab = await openTab({ url, profile }); }
      await tab.type("shutdown --keep\r");
      await tab.shows((t) => /power off|shut down/.test(t));
      const page = await tab.context.newPage(), t0 = Date.now();
      let off = 0;
      const seen = tab.shows((t) => /the cluster is saved/.test(t)).then(() => { off = Date.now() - t0; });
      await page.goto(url);
      await page.waitForFunction(() => typeof globalThis.tabernetesTerminal?.capture === "function", null, { timeout: 40000 });
      const prompt = Date.now() - t0;
      await seen;
      await whole(tabOf(page), true);
      return `the prompt ${prompt - off} ms after the end`;
    });
  } finally {
    await tab.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
