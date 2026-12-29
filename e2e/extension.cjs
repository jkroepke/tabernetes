#!/usr/bin/env node
// The browser extension (contrib/extension/) gets the images for the pods, on the real page (page.mjs) without a mirror. It asks
// the real registries, because the addresses in its manifest have to fit them. Takes about a minute.
//
//   node extension.cjs [URL of page.mjs]
//
// FIREFOX=<path of firefox> as in tab.cjs. There, the extension is the unchanged one, and a setting of Firefox answers
// its question. Chromium has no such setting: its copy of the extension has the permission for the page from the start.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { prompt } = require("./tab.cjs");

const url = process.argv[2] ?? "http://127.0.0.1:8079";
const source = path.join(__dirname, "../contrib/extension"), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "extension-"));
const proxy = process.env.HTTPS_PROXY; // of a sandbox
const t0 = Date.now();
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${name}${ok ? "" : `: ${String(detail).trim().slice(-600)}`}`);
}

// both return {open(url), popup, close()}: popup is the address of the popup, press: if the click on the button needs help
async function chromium() {
  const dir = path.join(tmp, "extension");
  fs.cpSync(source, dir, { recursive: true });
  const file = path.join(dir, "manifest.json"), manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  manifest.host_permissions.push("http://127.0.0.1/*");
  fs.writeFileSync(file, JSON.stringify(manifest));
  const context = await require("playwright").chromium.launchPersistentContext(path.join(tmp, "profile"), {
    channel: "chromium", args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`], ...(proxy && { proxy: { server: proxy, bypass: "127.0.0.1,localhost" } }),
  });
  // Chromium shows the id of the extension only here
  const page = await context.newPage();
  await page.goto("chrome://extensions");
  const id = await page.evaluate(() => new Promise((resolve) => { globalThis.chrome.management.getAll((all) => resolve(all.find((e) => e.name === "Tabernetes Sidecar").id)); }));
  // else it turns an unpacked extension off that reloads
  await page.evaluate(() => globalThis.chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
  await page.close();
  return { open: async (u) => { const p = await context.newPage(); await p.goto(u); return p; }, popup: `chrome-extension://${id}/popup.html`, close: () => context.close() };
}
async function firefox() {
  const { id } = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8")).browser_specific_settings.gecko;
  const uuid = "7a1c1c1e-5b0f-4a53-9c0d-2f6d1f9f0b11", at = proxy && new URL(proxy);
  const browser = await require("puppeteer-core").launch({
    browser: "firefox", env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" }, executablePath: process.env.FIREFOX, headless: true, userDataDir: path.join(tmp, "profile"), protocolTimeout: 600000,
    extraPrefsFirefox: {
      "extensions.webextensions.uuids": JSON.stringify({ [id]: uuid }), "extensions.webextOptionalPermissionPrompts": false,
      ...(at && { "network.proxy.type": 1, "network.proxy.ssl": at.hostname, "network.proxy.ssl_port": Number(at.port) }), ...JSON.parse(process.env.FIREFOX_PREFS ?? "{}"),
    },
  });
  await browser.installExtension(source);
  // Firefox opens the page of an extension for WebDriver (with that variable), but does not say when it is there.
  const open = async (u) => { const p = await browser.newPage(), there = p.goto(u); if (u.startsWith("moz-")) there.catch(() => {}); else await there; return p; };
  // what a click on the button in the toolbar does: the permission activeTab for the tab in front
  const press = async () => {
    const { result: { contexts: [{ context }] } } = await browser.connection.send("browsingContext.getTree", { "moz:scope": "chrome", maxDepth: 0 });
    const { result } = await browser.connection.send("script.evaluate", { target: { context }, awaitPromise: false, expression: `void WebExtensionPolicy.getByID(${JSON.stringify(id)}).extension.tabManager.addActiveTabPermission(gBrowser.selectedTab)` });
    if (result.type === "exception") throw new Error(result.exceptionDetails.text);
  };
  return { open, press, popup: `moz-extension://${uuid}/popup.html`, close: () => browser.close() };
}

const sh = (page, command) => page.evaluate(async (c) => { let out = ""; const code = await globalThis.tabernetesTerminal.capture(c, (s) => { out += s; }); return { out, code }; }, command);
async function until(page, command, test, ms = 60000) {
  for (const end = Date.now() + ms; ;) {
    const r = await sh(page, command);
    if (test(r.out)) return { ...r, ok: true };
    if (Date.now() > end) return { ...r, ok: false };
    await sleep(500);
  }
}

async function main() {
  const browser = await (process.env.FIREFOX ? firefox() : chromium());
  try {
    const tab = await browser.open(`${url}/?nomirror`);
    if (process.env.VERBOSE) tab.on("console", (m) => console.log(m.text()));
    await prompt(tab);
    check("a site that nobody allowed does not see the extension", await tab.evaluate(() => globalThis.findExtension()) === null);
    await sh(tab, "kubectl run before --image nginx:alpine");
    const none = await until(tab, "kubectl describe pod before", (out) => out.includes("ErrImagePull"));
    check("without it, the pod has no image", none.ok && none.out.includes("the page has no registry mirror for docker.io"), none.out);

    // The popup is a page like any other here. It takes the tab in front for the one that it is about.
    const waits = tab.evaluate(async () => { globalThis.found = null; void globalThis.findExtension({ wait: true }).then((e) => { globalThis.found = e; }); });
    await waits;
    let popup = await browser.open(browser.popup);
    await sleep(500);
    const click = async (label) => {
      await popup.evaluate(() => { globalThis.old = true; setTimeout(() => location.reload(), 500); });
      await tab.bringToFront();
      await browser.press?.();
      for (let i = 0; i < 100; i++) {
        if (await popup.evaluate(() => !globalThis.old && !!document.getElementById("text")?.innerText).catch(() => false)) break;
        await sleep(100);
      }
      const shown = await popup.evaluate(() => `${document.getElementById("text").innerText} [${document.getElementById("button").innerText}]`);
      check(`the popup offers: ${label}`, shown.includes(new URL(url).origin) && shown.includes(`[${label}]`), shown);
      await popup.click("#button");
      await sleep(1000);
    };
    await click("Allow this site");
    await tab.bringToFront();
    let found = null;
    for (let i = 0; i < 20 && !found; i++) { found = await tab.evaluate(() => globalThis.found); await sleep(250); }
    check("the open page finds it", found?.registries.includes("docker.io"), JSON.stringify(found));
    if (!found) return; // nothing below works

    const images = { hub: "nginx:alpine", copy: "public.ecr.aws/docker/library/busybox:latest", gcr: "gcr.io/distroless/static-debian12:latest", ghcr: "ghcr.io/stefanprodan/podinfo:6.9.2", quay: "quay.io/prometheus/busybox:latest", k8s: "registry.k8s.io/pause:3.10" };
    // one after the other: five pods at once were too much for Firefox in a small container
    for (const [name, image] of Object.entries(images)) {
      await sh(tab, `kubectl run ${name} --image ${image}`);
      const r = await until(tab, `kubectl get events --field-selector involvedObject.name=${name}`, (out) => out.includes("Successfully pulled"), 30000);
      check(`pulls ${image}`, r.ok, r.out);
      if (name === "hub") {
        const run = await until(tab, "kubectl get pod hub", (out) => out.includes("Running"), 30000);
        check("and the pod runs", run.ok, run.out);
      }
      await sh(tab, `kubectl delete pod ${name} --now`);
    }
    // nobody can make Docker Hub say that there were too many pulls: ctab/extension.test.mjs has that part
    const copy = await popup.evaluate(async () => (await fetch("https://mirror.gcr.io/v2/library/nginx/manifests/alpine", { headers: { Accept: "application/vnd.oci.image.index.v1+json" } })).status).catch(String);
    check("reaches the copy of Docker Hub", copy === 200, copy);
    await sh(tab, "kubectl run gone --image nginx:no-such-tag");
    const gone = await until(tab, "kubectl describe pod gone", (out) => out.includes("ErrImagePull"));
    check("a tag that does not exist is not found", gone.ok && gone.out.includes("not found"), gone.out);

    // what a page could try
    const tries = await tab.evaluate(async () => {
      const port = await new Promise((resolve) => {
        addEventListener("message", ({ data, ports }) => { if (data?.type === "tabernetes-sidecar:connected") resolve(ports[0]); });
        postMessage({ type: "tabernetes-sidecar:connect", version: 1 }, location.origin);
      });
      const ask = (request) => new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => { if (!data.accepted) resolve(data.error ?? data.status); };
        port.postMessage(null, [port2]);
        port1.postMessage(request);
      });
      globalThis.ask = ask;
      const good = { registry: "docker.io", repository: "library/nginx", kind: "manifests", reference: "alpine" };
      const bad = [{ registry: "example.com" }, { registry: "__proto__" }, { repository: "../../token" }, { repository: "library/nginx?x" }, { repository: ["library/nginx"] }, { kind: "tags" }, { kind: "blobs" }, { reference: "../tags/list" }, { reference: ["alpine"] }];
      return { good: await ask(good), bad: await Promise.all([...bad.map((b) => ask({ ...good, ...b })), ask(null)]) };
    });
    check("answers a request for an image", tries.good === 200, JSON.stringify(tries));
    check("and no other", tries.bad.every((b) => typeof b === "string"), JSON.stringify(tries.bad));

    // its other ports share the permission of the browser
    const other = require("node:http").createServer((q, r) => { r.setHeader("Content-Type", "text/html"); r.end("<!doctype html><title>other</title>"); });
    await new Promise((resolve) => { other.listen(0, "127.0.0.1", resolve); });
    const neighbour = await browser.open(`http://127.0.0.1:${other.address().port}/`);
    const seen = await neighbour.evaluate(async () => {
      const heard = [];
      addEventListener("message", ({ data }) => { if (!data?.type?.endsWith(":connect")) heard.push(data?.type); });
      postMessage({ type: "tabernetes-sidecar:connect", version: 1 }, location.origin);
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
      return [...heard, ...[...document.querySelectorAll("iframe")].map((f) => f.src)];
    });
    check("another port of the same host does not see it", seen.length === 0, seen.join());
    await neighbour.close();
    other.close();

    // The browser forgets the registered script with an update, and the frame ends.
    await tab.evaluate(() => { globalThis.back = new Promise((resolve) => { addEventListener("message", ({ data }) => { if (data?.type === "tabernetes-sidecar:connected") resolve(true); }); }); });
    await popup.evaluate(() => { setTimeout(() => globalThis.chrome.runtime.reload(), 100); });
    check("an update of the extension: the open page finds it again", await tab.evaluate(() => Promise.race([globalThis.back, new Promise((resolve) => { setTimeout(resolve, 10000, false); })])));
    await popup.close().catch(() => {});
    popup = await browser.open(browser.popup);
    await sleep(500);
    await tab.bringToFront();
    await tab.reload();
    await prompt(tab);
    check("and so does a new one", !!await tab.evaluate(() => globalThis.findExtension()));
    await tab.evaluate(async () => {
      const port = await new Promise((resolve) => {
        addEventListener("message", ({ data, ports }) => { if (data?.type === "tabernetes-sidecar:connected") resolve(ports[0]); });
        postMessage({ type: "tabernetes-sidecar:connect", version: 1 }, location.origin);
      });
      globalThis.ask = (request) => new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => { if (!data.accepted) resolve(data.error ?? data.status); };
        port.postMessage(null, [port2]);
        port1.postMessage(request);
      });
    });

    await click("Remove this site");
    await tab.bringToFront();
    const after = await tab.evaluate(() => globalThis.ask({ registry: "docker.io", repository: "library/nginx", kind: "manifests", reference: "alpine" }));
    check("a site that was removed gets nothing more", typeof after === "string", after);
    await tab.reload();
    await prompt(tab);
    check("and does not find it", await tab.evaluate(() => globalThis.findExtension()) === null);
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error(e); failed++; }).finally(() => process.exit(failed ? 1 : 0));
