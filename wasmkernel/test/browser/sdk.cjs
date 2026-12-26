#!/usr/bin/env node
// cluster.api of the npm package, and the example that uses the official Kubernetes
// client for JavaScript with it (web/examples/kubernetes-sdk), in headless Chromium:
// prints a line per check and exits with 1 if one failed.
//
//   mise run npm                            the package in .build/npm
//   cd web/examples/kubernetes-sdk && npm install && TABERNETES=../../../.build/npm npm run build
//   node page.mjs &                         serves /npm and /sdk/
//   NODE_PATH=<playwright> node sdk.cjs
//
// URL     of page.mjs (default http://127.0.0.1:8079)
const { launch } = require("./tab.cjs");

const url = process.env.URL ?? "http://127.0.0.1:8079";
const assert = (ok, what) => { if (!ok) throw new Error(what); };
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`pass  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
};

const POD = { apiVersion: "v1", kind: "Pod", metadata: { name: "log" }, spec: { containers: [{ name: "c", image: "busybox", command: ["sh", "-c", "i=0; while true; do i=$((i+1)); echo line $i; sleep 1; done"] }] } };

(async () => {
  const { page, context, close } = await launch();
  if (process.env.VERBOSE) context.on("console", (m) => console.log(`[${m.type()}] ${m.text()}`));
  page.setDefaultTimeout(30000);
  await page.goto(`${url}/npm`);
  await page.waitForFunction(() => globalThis.cluster); // the module has a top-level await
  await page.evaluate(() => {
    const { api } = globalThis.cluster;
    // the lines of a body, one per call
    globalThis.linesOf = (res) => {
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      return async () => {
        while (!text.includes("\n")) {
          const { done, value } = await reader.read();
          if (done) return null;
          text += value;
        }
        const line = text.slice(0, text.indexOf("\n"));
        text = text.slice(line.length + 1);
        return line;
      };
    };
    globalThis.post = (path, body, headers) => api.fetch(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  });

  await check("fetch waits for the cluster, and is the admin", async () => {
    const r = await page.evaluate(async () => {
      const res = await globalThis.post("/apis/authentication.k8s.io/v1/selfsubjectreviews", { apiVersion: "authentication.k8s.io/v1", kind: "SelfSubjectReview" });
      return { status: res.status, user: (await res.json()).status.userInfo.username, url: res.url };
    });
    assert(r.status === 201 && r.user === "kubernetes-admin" && r.url.startsWith("https://kubernetes.default.svc/apis/"), JSON.stringify(r));
  });
  await check("a token of the page is another user", async () => {
    const r = await page.evaluate(async () => {
      const { api } = globalThis.cluster;
      for (;;) { // the controller makes the ServiceAccount
        const res = await globalThis.post("/api/v1/namespaces/default/serviceaccounts/default/token", { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: {} });
        if (res.status === 404) { await new Promise((r) => setTimeout(r, 200)); continue; }
        const headers = { authorization: `Bearer ${(await res.json()).status.token}` };
        const secrets = await api.fetch("/api/v1/secrets", { headers });
        return { status: secrets.status, message: (await secrets.json()).message, wrong: (await api.fetch("/api/v1/secrets", { headers: { authorization: "Bearer no" } })).status };
      }
    });
    assert(r.status === 403 && r.message.includes("system:serviceaccount:default:default") && r.wrong === 401, JSON.stringify(r));
  });
  await check("a request does not wait for the terminal", async () => {
    const r = await page.evaluate(async () => {
      const { cluster } = globalThis;
      let over = false;
      const busy = cluster.exec("sleep 3").then(() => { over = true; });
      await new Promise((r) => setTimeout(r, 200));
      const { status } = await cluster.api.fetch("/api/v1/namespaces");
      const early = !over;
      await busy;
      return { status, early };
    });
    assert(r.status === 200 && r.early, JSON.stringify(r));
  });
  await check("a watch streams, and an abort ends it in the cluster", async () => {
    const r = await page.evaluate(async () => {
      const { api } = globalThis.cluster;
      const watches = async () => Number((await (await api.fetch("/metrics")).text()).match(/^apiserver_longrunning_requests\{[^}]*resource="secrets",scope="namespace"[^}]*verb="WATCH"[^}]*\} (\d+)/m)?.[1] ?? 0);
      const before = await watches();
      const control = new AbortController();
      const res = await api.fetch("/api/v1/namespaces/default/secrets?watch=1", { signal: control.signal });
      const line = globalThis.linesOf(res);
      const during = await watches();
      await globalThis.post("/api/v1/namespaces/default/secrets", { metadata: { name: "one" } });
      const event = JSON.parse(await line());
      control.abort();
      const error = await line().catch((e) => e.name);
      let after = await watches();
      for (let i = 0; after !== before && i < 20; i++) { await new Promise((r) => setTimeout(r, 100)); after = await watches(); }
      return { type: event.type, name: event.object.metadata.name, error, before, during, after };
    });
    assert(r.type === "ADDED" && r.name === "one" && r.error === "AbortError" && r.during === r.before + 1 && r.after === r.before, JSON.stringify(r));
  });
  await check("a body larger than the window", async () => {
    const r = await page.evaluate(async () => {
      const { api } = globalThis.cluster;
      const data = { a: "x".repeat(900000) };
      for (let i = 0; i < 6; i++) await globalThis.post("/api/v1/namespaces/default/configmaps", { metadata: { name: `big-${i}` }, data });
      const text = await (await api.fetch("/api/v1/namespaces/default/configmaps")).text();
      const status = (await api.fetch("/api/v1/namespaces/default/configmaps?labelSelector=!keep", { method: "DELETE" })).status;
      return { size: text.length, big: JSON.parse(text).items.filter((c) => c.data.a === data.a).length, status };
    });
    assert(r.big === 6 && r.size > 5400000 && r.status === 200, JSON.stringify(r));
  });
  await check("errors", async () => {
    const r = await page.evaluate(async () => {
      const { api } = globalThis.cluster;
      const error = (p) => p.then(() => "none", (e) => e.name);
      return [(await api.fetch("/api/v1/namespaces/no")).status, await error(api.fetch("https://example.com/")), await error(api.fetch("/api", { signal: AbortSignal.abort() }))];
    });
    assert(r.join() === "404,TypeError,AbortError", r.join());
  });
  await check("the log of a pod follows", async () => {
    const r = await page.evaluate(async (pod) => {
      const { api } = globalThis.cluster;
      await globalThis.post("/api/v1/namespaces/default/pods", pod);
      for (let i = 0; i < 300; i++) {
        const res = await api.fetch("/api/v1/namespaces/default/pods/log/log?follow=true");
        if (res.status === 200) {
          const line = globalThis.linesOf(res);
          const lines = [await line(), await line(), await line()];
          await api.fetch("/api/v1/namespaces/default/pods/log?gracePeriodSeconds=0", { method: "DELETE" });
          return lines.join();
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      return "the pod does not start";
    }, POD);
    assert(r === "line 1,line 2,line 3", r);
  });

  await check("a WebSocket: exec, and why it does not open", async () => {
    const r = await page.evaluate(async () => {
      const { api } = globalThis.cluster;
      const open = (path) => new Promise((resolve) => {
        const ws = new api.WebSocket(`${api.server.replace("https", "wss")}${path}`, ["v5.channel.k8s.io"]);
        ws.binaryType = "arraybuffer";
        const channels = {};
        let error;
        ws.onmessage = ({ data }) => { const b = new Uint8Array(data); channels[b[0]] = (channels[b[0]] ?? "") + new TextDecoder().decode(b.subarray(1)); };
        ws.onerror = (e) => { error = e.message; };
        ws.onclose = ({ code }) => resolve({ code, channels, error, protocol: ws.protocol });
      });
      const pod = "/api/v1/namespaces/default/pods/ws/exec?stdout=1&stderr=1&command=sh&command=-c&command=echo+out%3Becho+err+%3E%262%3Bexit+3";
      const no = await open(pod.replace("/ws/", "/no/"));
      await globalThis.post("/api/v1/namespaces/default/pods", { apiVersion: "v1", kind: "Pod", metadata: { name: "ws" }, spec: { terminationGracePeriodSeconds: 0, containers: [{ name: "c", image: "busybox", command: ["sleep", "1000"] }] } });
      for (;;) {
        const { status } = await (await api.fetch("/api/v1/namespaces/default/pods/ws")).json();
        if (status.containerStatuses?.[0].ready) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const yes = await open(pod);
      await api.fetch("/api/v1/namespaces/default/pods/ws", { method: "DELETE" });
      return { no, yes };
    });
    assert(r.no.code === 1006 && r.no.error.includes('pods "no" not found'), JSON.stringify(r.no));
    assert(r.yes.channels[1] === "out\n" && r.yes.channels[2] === "err\n" && r.yes.channels[3].includes("exit code 3") && r.yes.protocol === "v5.channel.k8s.io", JSON.stringify(r.yes));
  });

  // The example. Its assets have other URLs, so it has a cluster of its own.
  const demo = await context.newPage();
  demo.setDefaultTimeout(15000);
  const errors = [];
  demo.on("pageerror", (e) => errors.push(e.message));
  await demo.goto(`${url}/sdk/?registry=${encodeURIComponent(url)}`);
  const sh = (command) => demo.evaluate(async (c) => { let out = ""; await globalThis.tabernetesTerminal.capture(c, (s) => { out += s; }); return out; }, command);
  const item = (name) => demo.locator("#list li", { hasText: name });
  await check("example: the client lists, creates and deletes", async () => {
    await item("kube-root-ca.crt").waitFor();
    await demo.fill("[name=name]", "from-page");
    await demo.click("#create button");
    await item("from-page").waitFor();
    const output = await sh("kubectl get configmap from-page -o jsonpath={.data.from}");
    assert(output === "the page", output);
    await demo.click("#create button");
    await demo.locator("#message", { hasText: 'configmaps "from-page" already exists' }).waitFor();
    await item("from-page").locator("button").click();
    await item("from-page").waitFor({ state: "detached" });
  });
  await check("example: the informer sees what kubectl does, also after its timeout", async () => {
    await sh("kubectl create configmap from-kubectl");
    await item("from-kubectl").waitFor();
    await demo.waitForTimeout(32000); // Watch ends after 30 s without an event
    await sh("kubectl delete configmap from-kubectl");
    await item("from-kubectl").waitFor({ state: "detached" });
    assert(!errors.length, errors.join());
  });
  await check("example: exec, with output, error and exit code", async () => {
    await sh("kubectl run web --image=nginx:alpine; kubectl wait --for=condition=Ready pod/web --timeout=60s");
    await demo.fill("[name=pod]", "web");
    await demo.fill("[name=command]", "echo hi; exit 3");
    await demo.click("#run button");
    await demo.locator("#message", { hasText: "exit code 3" }).waitFor();
    assert(await demo.locator("#output").textContent() === "hi\n", "the output");
    await demo.fill("[name=pod]", "none");
    await demo.click("#run button");
    await demo.locator("#message", { hasText: 'pods "none" not found' }).waitFor();
  });
  await check("example: stdin of exec, attach and port-forward of the client", async () => {
    const r = await demo.evaluate(async () => {
      const { config, core, Exec, Attach, PortForward, PassThrough } = globalThis.kubernetes;
      const collect = (until) => {
        const stream = new PassThrough();
        let text = "";
        stream.done = new Promise((resolve) => { stream.on("data", (b) => { text += b; if (until && text.includes(until)) resolve(text); }); stream.on("end", () => resolve(text)); });
        return stream;
      };
      const out = collect(), input = new PassThrough();
      const status = new Promise((resolve) => { void new Exec(config).exec("default", "web", undefined, ["md5sum"], out, null, input, false, resolve); });
      const size = 300000;
      input.write("a".repeat(size));
      input.end();
      const sum = await out.done;

      await core.createNamespacedPod({ namespace: "default", body: { metadata: { name: "echo" }, spec: { terminationGracePeriodSeconds: 0, containers: [{ name: "c", image: "busybox", stdin: true, command: ["sh", "-c", "while read l; do echo got $l; done"] }] } } });
      while (!(await core.readNamespacedPod({ namespace: "default", name: "echo" })).status.containerStatuses?.[0].ready) await new Promise((r) => setTimeout(r, 200));
      const echo = collect("got it"), say = new PassThrough();
      await new Attach(config).attach("default", "echo", "c", echo, null, say, false);
      say.write("it\n");
      const attached = await echo.done;

      const web = collect("</html>"), request = new PassThrough();
      await new PortForward(config).portForward("default", "web", [80], web, null, request);
      request.write("GET / HTTP/1.0\r\n\r\n");
      return { sum, status: (await status).status, attached, page: (await web.done).slice(0, 15) };
    });
    assert(r.sum.slice(0, 32) === require("node:crypto").createHash("md5").update("a".repeat(300000)).digest("hex") && r.status === "Success" && r.attached === "got it\n" && r.page === "HTTP/1.1 200 OK", JSON.stringify(r));
  });
  await check("example: exec with the token of another user", async () => {
    const why = await demo.evaluate(async () => {
      const { config, core, Exec } = globalThis.kubernetes;
      const { status } = await core.createNamespacedServiceAccountToken({ name: "default", namespace: "default", body: { spec: { audiences: [] } } });
      const other = new config.constructor();
      other.loadFromClusterAndUser(config.getCurrentCluster(), { name: "default", token: status.token });
      return await new Exec(other).exec("default", "web", undefined, ["id"], null, null, null, false).then(() => "it runs", (e) => e.message);
    });
    assert(/serviceaccount:default:default" cannot/.test(why), why);
  });
  await check("a reset ends what still runs", async () => {
    const r = await page.evaluate(async () => {
      const { cluster } = globalThis;
      const line = globalThis.linesOf(await cluster.api.fetch("/api/v1/namespaces/default/secrets?watch=1"));
      await line(); // the Secret of the check above
      const end = line().then(() => "end", (e) => e.message);
      await cluster.reset();
      const why = await Promise.race([end, new Promise((r) => setTimeout(r, 5000, "nothing"))]);
      return { why, status: (await cluster.api.fetch("/version")).status };
    });
    assert(/the control plane is gone/.test(r.why) && r.status === 200, JSON.stringify(r));
  });
  await close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
