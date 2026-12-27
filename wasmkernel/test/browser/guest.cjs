#!/usr/bin/env node
// Another browser as a node (join --remote, web/src/guest.js): two browsers, one with the cluster and
// one that opens the link of the QR code. The relay is a stand-in for ntfy in this process.
//
//   node page.mjs &
//   NODE_PATH=<playwright> node guest.cjs
//   RELAY=<url>               a real ntfy server instead of the stand-in
//   GUEST=firefox|webdriver   the guest is the browser of FIREFOX or WEBDRIVER (tab.cjs), the
//                             cluster stays in Chromium
const http = require("node:http");
const { launch, openTab } = require("./tab.cjs");

const url = process.env.URL ?? "http://127.0.0.1:8079";
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ntfy: POST /<topic> publishes, GET /<topic>/sse subscribes
function ntfy() {
  const topics = new Map(), seen = [];
  const server = http.createServer((q, s) => {
    const [, topic, sse] = q.url.split("/");
    const head = { "Access-Control-Allow-Origin": "*" };
    if (sse) {
      if (!topics.has(topic)) topics.set(topic, new Set());
      topics.get(topic).add(s);
      s.writeHead(200, { ...head, "Content-Type": "text/event-stream" });
      s.write(`event: open\ndata: {"event":"open"}\n\n`);
      q.on("close", () => topics.get(topic).delete(s));
      return;
    }
    let message = "";
    q.on("data", (b) => { message += b; });
    q.on("end", () => {
      seen.push({ topic, message });
      for (const to of topics.get(topic) ?? []) to.write(`data: ${JSON.stringify({ event: "message", message })}\n\n`);
      s.writeHead(200, head).end("{}");
    });
  });
  return new Promise((resolve) => { server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, close() { server.closeAllConnections(); server.close(); } })); });
}

// the guest: a browser of its own, with another storage
// (context: in that of the cluster)
async function openGuest(link, log, { context, options } = {}) {
  const env = { ...process.env };
  if (process.env.GUEST !== "firefox") delete process.env.FIREFOX;
  if (process.env.GUEST !== "webdriver") delete process.env.WEBDRIVER;
  const { page, close } = context ? await context.newPage().then((page) => ({ page, close: () => page.close() })) : await launch(undefined, options);
  Object.assign(process.env, env);
  page.on?.("console", (m) => log(`[guest ${m.type()}] ${m.text()}`));
  await page.goto(link);
  const button = () => page.evaluate(() => !!document.querySelector(".tabernetes-guest button"));
  for (const end = Date.now() + 20000; !await button() && Date.now() < end;) await sleep(50);
  const text = () => page.evaluate(() => document.querySelector(".tabernetes-guest")?.innerText ?? "");
  return {
    page, close, text,
    press: () => page.evaluate(() => document.querySelector(".tabernetes-guest button").click()),
    async shows(want, ms = 40000) {
      for (const end = Date.now() + ms; ;) {
        const t = await text();
        if (want.test(t)) return t;
        if (Date.now() > end) throw new Error(`the guest shows: ${t}`);
        await sleep(100);
      }
    },
  };
}

(async () => {
  const log = [], relay = process.env.RELAY ? { url: process.env.RELAY, seen: null, close() {} } : await ntfy();
  const say = (m) => { log.push(m); if (process.env.VERBOSE) console.log(m); };
  const { FIREFOX, WEBDRIVER } = process.env;
  delete process.env.FIREFOX; delete process.env.WEBDRIVER;
  const tab = await openTab({ url, log: say });
  Object.assign(process.env, FIREFOX && { FIREFOX }, WEBDRIVER && { WEBDRIVER });
  let failed = 0, guest;
  const check = async (name, fn) => {
    const t0 = Date.now();
    try {
      const more = await fn();
      console.log(`ok    ${name} (${Date.now() - t0} ms)${more ? `: ${more}` : ""}`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${name}: ${e.message}`);
    }
  };
  const must = (ok, what) => { if (!ok) throw new Error(what); };
  const on = (node, name, image, rest = "") => `kubectl run ${name} --image=${image} --overrides='{"spec":{"nodeName":"${node}"}}' ${rest}`;
  const ready = async (pod) => {
    const r = await tab.until(`kubectl get pod ${pod} -o jsonpath='{.status.phase} {.status.podIP}'`, ({ out }) => /^Running \d/.test(out), 60000, 200);
    must(r.ok, `${r.out} ${(await tab.sh(`kubectl get events --field-selector involvedObject.name=${pod}`)).out}`);
    return r.out.split(" ")[1].trim();
  };
  const curl = async (from, ip) => {
    const r = await tab.until(from ? `kubectl exec ${from} -- wget -qO- -T 5 http://${ip}` : `wget -qO- http://${ip}`, ({ out }) => /Welcome to nginx/.test(out), 15000);
    must(r.ok, r.out);
  };
  let link = "", old = "", ip = "", local = "";
  try {
    await check("join --remote shows the link", async () => {
      await tab.type(`join --remote --relay ${relay.url}\r`);
      const text = await tab.shows((t) => /Waiting for the browser/.test(t));
      // the terminal may wrap it
      link = text.slice(text.lastIndexOf("any browser: ") + 13, text.lastIndexOf("That browser runs")).replace(/\s/g, "");
      must(/#join=[\w-]{22}&relay=/.test(link), `the link: ${link || text.slice(-600)}`);
    });
    await check("the guest asks before it joins", async () => {
      guest = await openGuest(link, say);
      await guest.shows(/Join with this browser/);
      await sleep(500);
      must(!relay.seen?.length, "it sent something");
    });
    await check("the guest is the node browser-1", async () => {
      await guest.press();
      await guest.shows(/is the node browser-1/);
      await tab.shows((t) => /browser-1 joined/.test(t));
      const r = await tab.until("kubectl get node browser-1 -o wide --no-headers", ({ out }) => / Ready /.test(out), 15000);
      must(r.ok, r.out);
      const alloc = (await tab.sh("kubectl get node browser-1 -o jsonpath='{.status.capacity.pods} {.status.capacity.memory}'")).out;
      must(/^8 [1-9]\d*Gi$/.test(alloc.trim()) && alloc.trim() !== "8 1Gi", alloc); // like a tab
      return r.out.replace(/\s+/g, " ").trim();
    });
    if (failed) throw new Error("the guest did not join");
    if (relay.seen) await check("the relay saw neither the key nor an SDP", async () => {
      const key = /join=([\w-]+)/.exec(link)[1];
      must(relay.seen.length === 2 && !JSON.stringify(relay.seen).includes(key) && !/v=0|candidate/.test(JSON.stringify(relay.seen)), JSON.stringify(relay.seen).slice(0, 300));
    });
    await check("nginx runs on the guest", async () => {
      await tab.sh(on("browser-1", "web", "nginx:alpine"));
      ip = await ready("web");
      await curl("", ip);
      await guest.shows(/web \(nginx:alpine\)/);
    });
    await check("logs and exec", async () => {
      const logs = await tab.until("kubectl logs web", ({ out }) => /start worker process/.test(out), 10000);
      must(logs.ok, logs.out);
      const r = await tab.sh("kubectl exec web -- sh -c 'uname -m; echo err >&2; exit 3'");
      must(/aarch64/.test(r.out) && r.code === 3, `${r.code} ${r.out}`);
    });
    await check("a pod of the tab and one of the guest reach each other", async () => {
      await tab.sh(on("tab-1", "local", "nginx:alpine"));
      local = await ready("local");
      await curl("local", ip);
      await curl("web", local);
    });
    await check("20 MB from the guest to a pod of the tab", async () => {
      await tab.sh("kubectl exec web -- sh -c 'head -c 20000000 /dev/urandom > /usr/share/nginx/html/big'");
      const sum = (await tab.sh("kubectl exec web -- md5sum /usr/share/nginx/html/big")).out.split(" ")[0];
      const t0 = Date.now();
      const r = await tab.sh(`kubectl exec local -- sh -c 'wget -qO- http://${ip}/big | md5sum'`);
      must(r.out.startsWith(sum) && sum.length === 32, `${r.out} is not ${sum}`);
      return `${(20000 / (Date.now() - t0)).toFixed(1)} MB/s`;
    });
    await check("a ConfigMap reaches a pod of the guest", async () => {
      await tab.sh("kubectl create configmap c --from-literal=a=hello");
      await tab.sh(`kubectl run cm --image=nginx:alpine --overrides='{"spec":{"nodeName":"browser-1","containers":[{"name":"cm","image":"nginx:alpine","volumeMounts":[{"name":"c","mountPath":"/c"}]}],"volumes":[{"name":"c","configMap":{"name":"c"}}]}}'`);
      await ready("cm");
      const r = await tab.sh("kubectl exec cm -- cat /c/a");
      must(r.out === "hello", r.out);
      await tab.sh("kubectl delete pod cm --now");
      for (const end = Date.now() + 10000; /cm \(/.test(await guest.text()); await sleep(100)) must(Date.now() < end, "the guest still shows the pod");
    });
    await check("a volume of the browser stays on the tabs", async () => {
      await tab.sh(`kubectl apply -f - <<'EOF'
{"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"data"},"spec":{"accessModes":["ReadWriteOnce"],"resources":{"requests":{"storage":"1Mi"}}}}
EOF`);
      await tab.sh("kubectl cordon tab-1");
      await tab.sh(`kubectl run disk --image=nginx:alpine --overrides='{"spec":{"containers":[{"name":"disk","image":"nginx:alpine","volumeMounts":[{"name":"d","mountPath":"/d"}]}],"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"data"}}]}}'`);
      await sleep(6000);
      const node = (await tab.sh("kubectl get pod disk -o jsonpath='{.spec.nodeName}'")).out;
      must(node === "", `it runs on ${node}`);
      await tab.sh("kubectl uncordon tab-1");
      const r = await tab.until("kubectl get pod disk -o jsonpath='{.spec.nodeName} {.status.phase}'", ({ out }) => out === "tab-1 Running", 60000);
      must(r.ok, r.out + (await tab.sh("kubectl describe pod disk")).out.slice(-600));
      await tab.sh("kubectl delete pod disk --now");
    });
    await check("the first code is used up, a reload of the guest joins again", async () => {
      old = link;
      link = await guest.page.evaluate(() => location.href);
      must(link !== old, "the guest has the same link");
      await guest.page.goto("about:blank"); // WebDriver here has no reload()
      await guest.page.goto(link);
      await guest.shows(/is the node browser-1/);
      const r = await tab.until("kubectl get pods -o name", ({ out }) => !out.includes("pod/web"), 10000);
      must(r.ok, r.out);
      await tab.sh(on("browser-1", "web", "nginx:alpine"));
      await curl("", await ready("web"));
      const other = await openGuest(old, say);
      try {
        await other.press();
        await other.shows(/may be used already/, 9000);
        await other.shows(/is not in the cluster/, 25000);
      } finally { await other.close(); }
      must(/browser-1/.test((await tab.sh("kubectl get nodes")).out), "the first guest is gone");
    });
    for (const [how, state] of [["leaves", "gone"], ["is removed", "removed"]]) await check(`the API of the page: join({ remote: true }), a second guest ${how}`, async () => {
      const r = await tab.page.evaluate(async (u) => {
        globalThis.changes = [];
        const p = globalThis.second = await globalThis.tabernetesTerminal.nodes.join({ remote: true, relay: u, onChange: (c) => { globalThis.changes.push(c.state); } }, async () => true);
        return { url: p.url, svg: p.svg };
      }, relay.url);
      must(r.svg.startsWith("<svg "), r.svg);
      const other = await openGuest(r.url, say);
      try {
        await other.press();
        await other.shows(/is the node browser-2/);
        must(await tab.page.evaluate(() => globalThis.second.ready) === "browser-2", "ready");
        if (state === "gone") {
          await other.press(); // Leave
          await other.shows(/left the cluster/);
        } else {
          await tab.page.evaluate(() => globalThis.second.close());
          await other.shows(/removed this browser/);
        }
        const gone = await tab.until("kubectl get nodes", ({ out }) => !out.includes("browser-2"), 10000);
        must(gone.ok, gone.out);
        const states = await tab.page.evaluate(() => { globalThis.second.close(); return globalThis.changes.join(); });
        must(states === `connecting,joined,${state}`, states);
      } finally { await other.close(); }
    });
    await check("the browser of the cluster itself opens the link, and a phone", async () => {
      const invite = () => tab.page.evaluate(async (relay) => (await globalThis.tabernetesTerminal.nodes.join({ remote: true, relay }, async () => true)).url, relay.url);
      const capacity = async (n) => (await tab.sh(`kubectl get node ${n} -o jsonpath='{.status.capacity.pods} {.status.capacity.memory}'`)).out.trim();
      const same = await openGuest(await invite(), say, { context: tab.context });
      const phone = await openGuest(await invite(), say, { options: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1" } });
      try {
        await same.press();
        await same.shows(/is the node browser-2/);
        await phone.press();
        await phone.shows(/is the node browser-3/);
        must(await capacity("browser-3") === "4 1Gi", await capacity("browser-3"));
        await tab.sh(on("browser-2", "same", "nginx:alpine"));
        await tab.sh(on("browser-3", "phone", "nginx:alpine"));
        await curl("", await ready("same"));
        await curl("", await ready("phone"));
        const ram = async (pod) => Number((await tab.sh(`kubectl exec ${pod} -- awk '/MemTotal/ { print int($2 / 1024) }' /proc/meminfo`)).out);
        const mib = [await ram("same"), await ram("phone")];
        must(mib[0] > 900 && mib[1] > 400 && mib[1] <= 512, `${mib} MiB`);
      } finally { await same.close(); await phone.close(); }
    });
    await check("unjoin browser-1", async () => {
      await tab.type("unjoin browser-1\r");
      await tab.shows((t) => /browser-1 is gone/.test(t));
      const r = await tab.until("kubectl get nodes", ({ out }) => !out.includes("browser-1"), 10000);
      must(r.ok, r.out);
      await guest.shows(/removed this browser\. To join again/);
    });
    await check("a shutdown of the cluster ends the guest too", async () => {
      const link = await tab.page.evaluate(async (relay) => {
        globalThis.changes = [];
        return (await globalThis.cluster.join({ remote: true, relay, onChange: (c) => { globalThis.changes.push(c.state); } })).url;
      }, relay.url);
      const other = await openGuest(link, say);
      try {
        await other.press();
        await other.shows(/is the node browser-1/);
        await tab.page.evaluate(() => globalThis.cluster.shutdown());
        await other.shows(/removed this browser/, 15000);
        const states = await tab.page.evaluate(() => globalThis.changes.join());
        must(states === "connecting,joined,removed", states);
        await tab.page.evaluate(() => globalThis.cluster.start());
        const r = await tab.until("kubectl get nodes --no-headers", ({ out }) => /tab-1 +Ready/.test(out) && !out.includes("browser-1"), 30000);
        must(r.ok, r.out);
      } finally { await other.close(); }
    });
  } catch (e) {
    console.log(`FAIL  ${e.message}`);
  } finally {
    await guest?.close();
    await tab.close();
    relay.close();
  }
  if (failed) console.log(log.filter((l) => /error|warn/i.test(l)).slice(-30).join("\n"));
  process.exit(failed ? 1 : 0);
})();
