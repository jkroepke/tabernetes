#!/usr/bin/env node
// cluster.api of the npm package in headless Chromium: requests, watches, logs and
// WebSockets to the kube-apiserver. Prints a line per check and exits with 1 if one failed.
//
//   mise run npm                 the package in .build/npm
//   node page.mjs &              serves /npm
//   NODE_PATH=<playwright> node kubeapi.cjs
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

  await check("a WebSocket: exec, a large stdin, and why it does not open", async () => {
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
      // 300 KB of stdin in one message, which Go has to split for kube-apiserver
      const count = await new Promise((resolve) => {
        const ws = new api.WebSocket(`${api.server}/api/v1/namespaces/default/pods/ws/exec?stdin=1&stdout=1&command=wc&command=-c`, ["v5.channel.k8s.io"]);
        ws.binaryType = "arraybuffer";
        let text = "";
        ws.onopen = () => {
          ws.send(new Uint8Array(300001)); // channel 0, then the bytes
          ws.send(new Uint8Array([255, 0])); // the end of channel 0
        };
        ws.onmessage = ({ data }) => { const b = new Uint8Array(data); if (b[0] === 1) text += new TextDecoder().decode(b.subarray(1)); };
        ws.onclose = () => resolve(text.trim());
      });
      await api.fetch("/api/v1/namespaces/default/pods/ws", { method: "DELETE" });
      return { no, yes, count };
    });
    assert(r.no.code === 1006 && r.no.error.includes('pods "no" not found'), JSON.stringify(r.no));
    assert(r.yes.channels[1] === "out\n" && r.yes.channels[2] === "err\n" && r.yes.channels[3].includes("exit code 3") && r.yes.protocol === "v5.channel.k8s.io", JSON.stringify(r.yes));
    assert(r.count === "300000", `stdin: ${r.count}`);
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
