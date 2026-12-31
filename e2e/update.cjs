#!/usr/bin/env node
// A visitor comes back after an update: a cluster of the last release in a profile of headless Chromium,
// then the page of this build. The cluster, the files of ~ and a volume must still be there, and
// a real node joins. Takes about a minute.
//
//   gh release download --pattern tabernetes.tar.gz && tar -xzf tabernetes.tar.gz -C <old>
//   node page.mjs &                                as for node.cjs
//   NODE_PATH=<playwright> node update.cjs <old>
//
// DIST    dist/ of this build, as for page.mjs
// URL     of page.mjs (default http://127.0.0.1:8079)
const fs = require("node:fs"), http = require("node:http"), os = require("node:os"), path = require("node:path");
const { openTab } = require("./tab.cjs");

const old = path.resolve(process.argv[2]), now = path.resolve(process.env.DIST ?? path.join(__dirname, "../dist"));
const upstream = process.env.URL ?? "http://127.0.0.1:8079";
const types = { ".js": "text/javascript", ".wasm": "application/wasm", ".css": "text/css", ".html": "text/html" };
let dist = old, failed = 0, updated = false;

// Both builds behind one origin, as on the real page: the files of `dist`, the rest from page.mjs
const server = http.createServer((q, s) => {
  const { pathname } = new URL(q.url, "http://x"), file = path.join(dist, pathname === "/tabernetes-proxy/sw.js" ? "proxy-sw.js" : pathname);
  if (file.startsWith(dist + path.sep) && pathname !== "/" && fs.existsSync(file) && fs.statSync(file).isFile()) {
    if (dist === now && pathname === "/tabernetes.wasm.zst") updated = true;
    s.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    return fs.createReadStream(file).pipe(s);
  }
  const r = http.request(new URL(q.url, upstream), { method: q.method, headers: q.headers }, async (a) => {
    if (pathname !== "/" || dist !== old) { s.writeHead(a.statusCode, a.headers); return a.pipe(s); }
    // The page starts an older release through its data-* attributes: it may not export createCluster
    let html = "";
    for await (const c of a) html += c;
    s.writeHead(200, { "content-type": "text/html" }).end(html.replace(/import \{.*\} from/, "import").replace("if (!true)", "if (false)"));
  });
  r.on("error", () => s.destroy());
  q.pipe(r);
});

const pod = (name, command) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  restartPolicy: Never
  containers: [{name: c, image: busybox, command: [sh, -c, "${command}"], volumeMounts: [{name: d, mountPath: /d}]}]
  volumes: [{name: d, persistentVolumeClaim: {claimName: data}}]`;

(async () => {
  await new Promise((r) => { server.listen(0, "127.0.0.1", r); });
  const url = `http://127.0.0.1:${server.address().port}`, profile = fs.mkdtempSync(path.join(os.tmpdir(), "update-"));
  let tab = await openTab({ url, query: "data", profile });
  // again until it is right: a server listens a moment after its pod is Ready
  const check = async (name, command, want, timeout = 30000) => {
    const { out, code, ok: good } = await tab.until(command, (r) => r.code === 0 && want.test(r.out), timeout);
    if (!good) failed++;
    console.log(`${good ? "ok  " : "FAIL"}  ${name}${good ? "" : ` [${code}]: ${out.trim().slice(-600)}`}`);
  };
  try {
    await check("the old release starts", "kubectl version", /Server Version/);
    await check("a Deployment, a Service and a file", "echo kept > ~/kept.txt; kubectl create deployment web --image=nginx && kubectl expose deployment web --port 80 && kubectl rollout status deploy/web --timeout=90s", /successfully rolled out/);
    await check("a volume", `kubectl apply -f - <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: data}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 10Mi}}}
---${pod("writer", "echo from-the-old > /d/f")}
EOF
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/writer --timeout=60s`, /condition met/);
    await tab.page.waitForTimeout(4000); // the cluster is saved every second
    // On the real page each release has URLs of its own. Here both have the same, and the page would
    // take the old binary from its cache.
    await tab.page.evaluate(async () => { for (const k of await caches.keys()) await caches.delete(k); });
    await tab.close();

    dist = now;
    tab = await openTab({ url, profile });
    if (!updated) throw new Error("the page did not load the binary of the new build");
    await check("the new build has the file", "cat ~/kept.txt", /^kept$/m);
    await check("and the Deployment", "kubectl rollout status deploy/web --timeout=90s && wget -qO- http://$(kubectl get service web -o jsonpath='{.spec.clusterIP}')", /Welcome to nginx/);
    await check("and the volume", `kubectl delete pod writer --ignore-not-found; kubectl apply -f - <<'EOF'${pod("reader", "cat /d/f")}
EOF
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/reader --timeout=60s; kubectl logs reader`, /^from-the-old$/m);
    await tab.type("join --here\r");
    await tab.shows((t) => /is Ready after|ended:|join: /.test(t), 120000);
    await check("a real node joins, and its pod reaches the Service", `kubectl rollout status -n kube-system deploy/coredns --timeout=90s &&
{ kubectl get pod onnode >/dev/null 2>&1 || kubectl run onnode --image busybox --overrides '{"spec":{"nodeName":"node-1"}}' -- sleep 600; } &&
kubectl wait --for=condition=Ready pod/onnode --timeout=90s && kubectl exec onnode -- wget -T 10 -qO- http://web`, /Welcome to nginx/, 120000);
    // its PersistentVolume is from the old build, which had no volumes for these nodes (currentVolume in provision.go)
    await check("and a pod there has the volume", `kubectl delete pod reader --ignore-not-found; kubectl apply -f - <<'EOF'${pod("onnode2", "cat /d/f").replace("spec:", "spec:\n  nodeName: node-1")}
EOF
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/onnode2 --timeout=60s; kubectl logs onnode2`, /^from-the-old$/m, 60000);
  } finally {
    await tab.close();
    server.close();
    server.closeAllConnections();
    fs.rmSync(profile, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} failed` : "all passed");
})().then(() => process.exit(failed ? 1 : 0), (e) => { console.error(e); process.exit(1); });
