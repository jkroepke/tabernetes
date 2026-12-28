#!/usr/bin/env node
// Checks pods that start with parts of their image (api/parts.mjs), through the real page in
// headless Chromium: several pods at once, a pod that ends before its image is there, a tab that
// closes, a broken link, a second tab. Prints a line per check and exits with 1 if one failed.
//
//   (cd backend && go run . -index-dir /tmp/index -registry-mirror docker.io=http://127.0.0.1:8079) &
//   INDEXER=http://127.0.0.1:8090/index/docker.io RATE=6 DELAY=30 node page.mjs &       a link of 50 Mbit/s
//   NODE_PATH=<playwright> node parts.cjs [name of a check ...]
//
// URL   of page.mjs (default http://127.0.0.1:8079)
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { openTab } = require("./tab.cjs");

const url = process.env.URL ?? "http://127.0.0.1:8079", only = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (ok, what) => { if (!ok) throw new Error(what); };
const checks = [];
const check = (name, fn) => checks.push({ name, fn });

// the files of the image store: extension -> number
const files = (tab) => tab.page.evaluate(async () => {
  const n = {}, root = await navigator.storage.getDirectory();
  try {
    const dir = await (await root.getDirectoryHandle("tabernetes")).getDirectoryHandle("layers");
    for await (const name of dir.keys()) { const ext = name.split(".").pop(); n[ext] = (n[ext] ?? 0) + 1; }
  } catch { /* nothing pulled */ }
  return n;
});
const whole = async (tab, ms = 60000) => {
  const end = Date.now() + ms;
  for (;;) {
    const n = await files(tab);
    if (n.tabfs && !n.have && n.tabfs === n.tar) return n;
    assert(Date.now() < end, `the rest does not come: ${JSON.stringify(n)}`);
    await sleep(100);
  }
};
const http = async (tab, pod, ms = 30000) => {
  const r = await tab.until(`wget -qO- $(kubectl get pod ${pod} -o jsonpath='{.status.podIP}')`, ({ out }) => out.includes("Welcome to nginx"), ms, 50);
  assert(r.ok, `${pod}: ${r.out}`);
};
// every file of the image, to see that they are the ones of the layers
const SUM = "find /usr /etc/nginx /bin/ -xdev -type f | LC_ALL=C sort | xargs cat | sha256sum";

check("a pod starts before its image is there", async (open) => {
  const tab = await open();
  await tab.sh("kubectl run web --image=nginx");
  await http(tab, "web");
  const n = await files(tab);
  assert(n.have, `all of it was there: ${JSON.stringify(n)}`);
  // reads parts that are missing, while the background goes on
  const first = await tab.sh(`kubectl exec web -- sh -c '${SUM}'`);
  await whole(tab);
  await sleep(500);
  const again = await tab.sh(`kubectl exec web -- sh -c '${SUM}'`);
  await tab.sh("kubectl run web2 --image=nginx");
  await http(tab, "web2");
  const other = await tab.sh(`kubectl exec web2 -- sh -c '${SUM}'`);
  assert(first.out.length > 60 && first.out === again.out && first.out === other.out, `${first.out} ${again.out} ${other.out}`);
  return first.out.trim().slice(0, 12);
});

check("three pods at once", async (open) => {
  const tab = await open(), t = Date.now();
  await tab.sh("kubectl create deployment web --image=nginx --replicas=3");
  const r = await tab.until("kubectl get deployment web -o jsonpath='{.status.readyReplicas}'", ({ out }) => out.trim() === "3", 40000, 100);
  const ms = Date.now() - t, n = await files(tab);
  assert(r.ok, "not ready");
  assert(n.have, `the others waited for the whole image: ${ms} ms`);
  await whole(tab);
  return `${ms} ms`;
});

check("a pod that ends early, and the next one goes on", async (open) => {
  const tab = await open();
  await tab.sh("kubectl run web --image=nginx");
  await http(tab, "web");
  await tab.sh("kubectl delete pod web --grace-period=0 --force");
  const before = await files(tab);
  assert(before.have && before.parts, JSON.stringify(before));
  const t = Date.now();
  await tab.sh("kubectl run web --image=nginx");
  await http(tab, "web");
  const ms = Date.now() - t;
  await whole(tab);
  return `${ms} ms`;
});

check("the loader of another pod ends", async (open) => {
  const tab = await open();
  await tab.sh("kubectl run web --image=nginx; kubectl run web2 --image=nginx");
  await http(tab, "web");
  await http(tab, "web2");
  await tab.sh("kubectl delete pod web --grace-period=0 --force");
  const r = await tab.sh(`kubectl exec web2 -- sh -c '${SUM}'`);
  assert(r.code === 0 && r.out.length > 60, r.out);
  await whole(tab);
});

check("a tab that closes, and the next visit", async (open) => {
  let tab = await open();
  await tab.sh("kubectl run web --image=nginx");
  await http(tab, "web");
  await sleep(1500);
  tab = await open();
  await tab.sh("kubectl delete pod --all --grace-period=0 --force");
  await tab.sh("kubectl run again --image=nginx");
  await http(tab, "again");
  await whole(tab);
  const r = await tab.sh(`kubectl exec again -- sh -c '${SUM}'`);
  assert(r.out.length > 60, r.out);
  return r.out.trim().slice(0, 12);
});

check("a link that breaks", async (open) => {
  const tab = await open();
  // every fifth one, not a random one: a part needs two, and waits longer each time that one of them breaks
  let asked = 0, broken = 0;
  await tab.context.route(/\/(blobs|index)\/sha256/, (route) => (route.request().headers().range && ++asked % 5 === 0 ? (broken++, route.abort()) : route.continue()));
  await tab.sh("kubectl run web --image=nginx");
  await http(tab, "web", 60000);
  await whole(tab, 90000);
  assert(broken, "no request was broken");
  return `${broken} of ${asked} requests`;
});

check("the service learns what a start reads first", async (open) => {
  const start = async () => {
    const tab = await open({ fresh: true }), lists = [];
    tab.context.on("requestfinished", async (r) => {
      if (/\/first$/.test(r.url()) && r.method() === "GET") lists.push(await (await r.response()).text());
    });
    await tab.sh("kubectl run web --image=nginx");
    await http(tab, "web");
    return lists;
  };
  await start();
  await sleep(5000); // it tells the order 3 s after the last new part
  const lists = await start();
  assert(lists.length && lists.every((l) => /^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(l)), JSON.stringify(lists));
  return lists.map((l) => l.split(",").length).join(" and ") + " places";
});

check("two containers and an init container with the same layers", async (open) => {
  const tab = await open();
  await tab.sh(`kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: {name: web}
spec:
  initContainers: [{name: init, image: httpd, command: [sh, -c, "ls /usr/lib | wc -l"]}]
  containers: [{name: web, image: nginx}, {name: side, image: httpd, command: [sleep, "1000"]}]
EOF`);
  await http(tab, "web");
  await whole(tab, 60000);
});

check("the storage of the browser is full", async (open) => {
  const tab = await open(), cdp = await tab.context.newCDPSession(tab.page), origin = new URL(url).origin;
  await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 120 << 20 });
  await tab.sh("kubectl run web --image=nginx");
  const r = await tab.until("kubectl get events", ({ out }) => /Failed to pull image "nginx".*no space left on device/.test(out), 30000);
  assert(r.ok, r.out);
  await cdp.send("Storage.overrideQuotaForOrigin", { origin });
  await http(tab, "web", 60000);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of checks) {
    if (only.length && !only.includes(name)) continue;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tabernetes-parts-")), log = [];
    let tab;
    const open = async ({ fresh = false } = {}) => { await tab?.close(); if (fresh) fs.rmSync(profile, { recursive: true, force: true }); return (tab = await openTab({ url, profile, log: (l) => log.push(l) })); };
    try {
      const said = await fn(open);
      console.log(`pass ${name}${said ? `: ${said}` : ""}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}: ${e.message}\n${log.filter((l) => !/WebGL|adapters/.test(l)).slice(-15).join("\n")}`);
    }
    await tab?.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
})();
