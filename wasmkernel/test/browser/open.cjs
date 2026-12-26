#!/usr/bin/env node
// cluster.fetch and cluster.open of the npm package against a pod, in headless Chromium:
// prints a line per check and exits with 1 if one failed.
//
//   mise run npm                            the package in .build/npm
//   node page.mjs &                         serves /npm, and the other origin of the option frames
//   NODE_PATH=<playwright> node open.cjs
//
// URL     of page.mjs (default http://127.0.0.1:8079)
// FRAMES  its other origin (default http://localhost:8078: also another site)
const { launch } = require("./tab.cjs");

const url = process.env.URL ?? "http://127.0.0.1:8079", frames = process.env.FRAMES ?? "http://localhost:8078";
const assert = (ok, what) => { if (!ok) throw new Error(what); };
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`pass  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
};

const NGINX = `
server {
  listen 80;
  root /app;
  default_type text/html;
  add_header X-Frame-Options DENY always;
  add_header Content-Security-Policy "frame-ancestors 'none'" always;
  location = / { try_files /index.html =404; }
  location = /about { try_files /about.html =404; }
  location = /about-tab { return 200 '<h1>tab</h1><a href="/">app</a>'; }
  location = /old { return 302 /about?from=old; }
  location = /cookie { add_header Set-Cookie "seen=1"; return 204; }
  location = /echo { default_type text/plain; return 200 "$request_method $host test=$http_x_test cookie=$http_cookie type=$content_type"; }
}`;
const INDEX = `<!doctype html><title>app</title><link rel="stylesheet" href="/style.css"><h1>app</h1>
<a id="abs" href="/about">about</a> <a id="host" href="http://web.example.com/about?host">host</a>
<form method="post" action="/echo"><button id="send">send</button></form>
<script src="/app.js"></script>`;
const APP = `document.body.dataset.script = "ran";
try { document.body.dataset.top = parent.parent.document.title; } catch { document.body.dataset.top = "blocked"; }
fetch("/echo").then((r) => r.text()).then((t) => { document.body.dataset.fetch = t; });`;
const manifest = {
  apiVersion: "v1", kind: "List", items: [
    { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "web" }, data: { "default.conf": NGINX, "index.html": INDEX, "about.html": "<h1>about</h1><script>history.pushState(null, '', 'about?pushed')</script>", "style.css": "h1 { color: rgb(1, 2, 3) }", "app.js": APP } },
    { apiVersion: "v1", kind: "Pod", metadata: { name: "web", labels: { app: "web" } }, spec: {
      containers: [{ name: "c", image: "nginx:alpine", volumeMounts: [{ name: "v", mountPath: "/app" }, { name: "v", mountPath: "/etc/nginx/conf.d" }] }],
      volumes: [{ name: "v", configMap: { name: "web" } }] } },
    { apiVersion: "v1", kind: "Service", metadata: { name: "web" }, spec: { type: "LoadBalancer", selector: { app: "web" }, ports: [{ port: 80 }] } },
    { apiVersion: "networking.k8s.io/v1", kind: "Ingress", metadata: { name: "web" }, spec: { rules: [{ host: "web.example.com", http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: "web", port: { number: 80 } } } }] } }] } },
  ],
};

(async () => {
  const { page, context, close } = await launch();
  if (process.env.VERBOSE) context.on("console", (m) => console.log(`[${m.type()}] ${m.text()}`));
  // The first tab has the pod, and stays. The others join its cluster.
  const start = async (query, p) => {
    p ??= await context.newPage();
    p.setDefaultTimeout(10000);
    await p.goto(`${url}/npm${query}`);
    await p.waitForFunction(() => globalThis.cluster); // the module has a top-level await
    await p.evaluate(() => globalThis.cluster.ready);
    return p;
  };
  const framesOf = (dir) => `?frames=${encodeURIComponent(`${frames}/${dir}/`)}`;
  // opens an address, and gives the frame with the application
  const open = async (p, address) => {
    await p.evaluate(async (a) => {
      globalThis.seen = [];
      await globalThis.cluster.open(document.getElementById("app"), a, { onNavigate: (x) => globalThis.seen.push(x) });
    }, address);
    return p.frames().find((f) => f.url().includes("/proxy/"));
  };
  // waits until the page was told about an address
  const seen = (p, address) => p.waitForFunction((a) => globalThis.seen.at(-1) === a, address)
    .catch(async () => { throw new Error(`onNavigate: ${await p.evaluate(() => globalThis.seen.join(" "))}, not ${address}`); });

  await start("", page);
  await page.evaluate(async (m) => {
    const { cluster } = globalThis;
    const ok = (r) => { if (r.exitCode) throw new Error(r.output); return r.output; };
    ok(await cluster.apply(m));
    ok(await cluster.kubectl("wait", "pod/web", "--for=condition=Ready", "--timeout=120s"));
    for (let ip; !ip;) {
      ip = (await cluster.get("service", "web")).status.loadBalancer.ingress?.[0].ip;
      if (ip) ok(await cluster.kubectl("patch", "ingress", "web", "--subresource=status", "--type=merge", "-p", JSON.stringify({ status: { loadBalancer: { ingress: [{ ip }] } } })));
    }
  }, manifest);

  const get = (...a) => page.evaluate(async (a) => {
    try {
      const r = await globalThis.cluster.fetch(...a);
      return { status: r.status, url: r.url, redirected: r.redirected, type: r.headers.get("content-type"), text: await r.text() };
    } catch (e) { return { error: `${e.name}: ${e.message}` }; }
  }, a);
  await check("fetch: GET, POST, headers, cookies", async () => {
    let r = await get("http://web.example.com/style.css");
    assert(r.status === 200 && r.type === "text/css" && r.text.startsWith("h1"), JSON.stringify(r));
    r = await get("http://web.example.com/cookie");
    assert(r.status === 204 && r.text === "", JSON.stringify(r));
    r = await get("http://web.example.com/echo", { method: "POST", body: "{}", headers: { "content-type": "application/json", "x-test": "1" } });
    assert(r.text === "POST web.example.com test=1 cookie=seen=1 type=application/json", JSON.stringify(r));
  });
  await check("fetch: redirect, 404, ClusterIP, errors", async () => {
    let r = await get("http://web.example.com/old");
    assert(r.status === 200 && r.redirected && r.url === "http://web.example.com/about?from=old", JSON.stringify(r));
    assert((await get("http://web.example.com/nothing")).status === 404, "no 404");
    const ip = await page.evaluate(async () => (await globalThis.cluster.get("service", "web")).spec.clusterIP);
    assert((await get(`http://${ip}/echo`)).text.startsWith(`GET ${ip} `), "ClusterIP");
    r = await get("http://other.example.com/");
    assert(/^TypeError: .*no Ingress .*has the host other\.example\.com/.test(r.error), JSON.stringify(r));
  });

  const browse = async (p, scripts) => {
    let f = await open(p, "http://web.example.com");
    await seen(p, "http://web.example.com/");
    const color = await f.locator("h1").evaluate((e) => getComputedStyle(e).color);
    assert(color === "rgb(1, 2, 3)", `style: ${color}`);
    if (scripts) {
      await f.waitForFunction(() => document.body.dataset.fetch);
      const d = await f.evaluate(() => ({ ...document.body.dataset }));
      assert(d.script === "ran" && d.top === "blocked" && d.fetch.startsWith("GET web.example.com"), JSON.stringify(d));
    } else assert(await f.locator("body").getAttribute("data-script") === null, "a script ran on the origin of the page");
    // the page about calls pushState, if it may
    const about = (q) => `http://web.example.com/about${scripts ? "?pushed" : q}`;
    await f.locator("#host").click();
    await seen(p, about("?host"));
    f = await open(p, "web.example.com");
    await f.locator("#abs").click();
    await seen(p, about(""));
    f = await open(p, "http://web.example.com/");
    await f.locator("#send").click();
    await seen(p, "http://web.example.com/echo");
    const echo = await f.locator("body").innerText();
    assert(echo.startsWith("POST web.example.com"), echo);
    await open(p, "http://web.example.com/old");
    await seen(p, about("?from=old"));
    f = await open(p, "http://nobody.example.com/");
    assert(/no Ingress/.test(await f.locator("body").innerText()), "no error page");
  };
  const other = await start(framesOf("ok"));
  const wrong = await start(framesOf("other"));
  await Promise.all([
    check("open: a sandbox without scripts", () => browse(page, false)),
    check("open: scripts on another origin", () => browse(other, true)),
    check("open: frames that do not name this page", async () => {
      const r = await wrong.evaluate(() => globalThis.cluster.open(document.getElementById("app"), "http://web.example.com").then(() => "opened", (e) => e.message));
      assert(/does not name http:\/\/127\.0\.0\.1/.test(r), r);
    }),
  ]);
  await check("open: no scripts in a new tab either", async () => {
    const f = await open(page, "http://web.example.com/about-tab");
    await f.locator("h1").waitFor();
    const [tab] = await Promise.all([context.waitForEvent("page", { timeout: 5000 }), f.locator("a").click({ modifiers: ["ControlOrMeta"] })]);
    await tab.locator("h1", { hasText: "app" }).waitFor();
    await tab.waitForLoadState();
    assert(await tab.locator("h1").evaluate((e) => getComputedStyle(e).color) === "rgb(1, 2, 3)", "no style");
    assert(await tab.locator("body").getAttribute("data-script") === null, "a script ran on the origin of the page");
    await tab.close();
  });
  await check("frames on the origin of the page throws", async () => {
    const p = await context.newPage();
    const error = p.waitForEvent("pageerror", { timeout: 10000 });
    await p.goto(`${url}/npm?frames=/npm/assets/`);
    assert(/another origin/.test((await error).message), "no error");
  });
  await close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
