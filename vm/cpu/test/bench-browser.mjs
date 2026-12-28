// SPDX-License-Identifier: MIT
// The workloads of bench.mjs in headless Chromium, each in a dedicated worker of a new
// browser (V8 shares compiled wasm code inside a process). Needs playwright.
//   node test/bench-browser.mjs [--n 5] [--only regex] [--jit 0]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { workloads } from "./workloads.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = path.join(import.meta.dirname, "..");   // vm/cpu
const arg = (name, def) => { const i = process.argv.indexOf("--" + name); return i < 0 ? def : process.argv[i + 1]; };
const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];

const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/") { res.setHeader("content-type", "text/html"); res.end("<!doctype html><title>bench</title>"); return; }
  const file = url.startsWith("/dist/") ? path.join(root, "..", url) : path.join(root, url);
  fs.readFile(file, (err, body) => {
    if (err) { res.statusCode = 404; res.end(); return; }
    res.setHeader("content-type", /\.(mjs|ts)$/.test(file) ? "text/javascript" : file.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
    res.end(file.endsWith(".ts") ? stripTypeScriptTypes(String(body)) : body);
  });
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}`;

async function one(name) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
  try {
    const page = await browser.newPage();
    await page.goto(base + "/");
    return await page.evaluate(({ name, jit }) => new Promise((ok) => {
      const w = new Worker("/test/bench-worker.mjs", { type: "module" });
      w.onmessage = (e) => ok(e.data);
      w.onerror = (e) => ok({ r: "worker error " + e.message, instructions: 0, ms: 0 });
      w.postMessage({ name, jit });
    }), { name, jit: arg("jit", "1") });
  } finally {
    await browser.close();
  }
}

const n = +arg("n", 5), only = new RegExp(arg("only", "."));
console.log("workload      Minstr     ms   Mips modules");
for (const name of Object.keys(workloads).filter((w) => only.test(w))) {
  const res = [];
  for (let i = 0; i < n; i++) res.push(await one(name));
  const ms = med(res.map((x) => x.ms)), ins = res[0].instructions;
  console.log(`${name.padEnd(10)} ${(ins / 1e6).toFixed(1).padStart(9)} ${ms.toFixed(0).padStart(6)} ${(ins / ms / 1000).toFixed(1).padStart(6)} ${String(res[0].modules ?? "").padStart(6)}  ${res[0].r === 0 ? "" : "status " + res[0].r}`);
}
server.close();
