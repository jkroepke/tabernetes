#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// What one instruction costs in JIT code, for each kind in ops.S: ns per instruction, without
// the start of the program and the compile (the difference of a long and a short run).
//
//   ops.mjs [--n 3] [--only regex] [--browser] [a64-cpu.wasm ...]     (default: ../../dist)
//
// With several builds, each has a column, and their order changes every time. --browser: in a
// new headless Chromium per build and round (playwright; CHROMIUM=<path> for another one).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { measure } from "./ops-run.mjs";

const here = import.meta.dirname, bin = path.join(here, "bin/ops");
const args = process.argv.slice(2), o = { n: "3", only: "." };
const builds = [];
while (args.length) {
  const a = args.shift();
  if (a === "--browser") o.browser = true;
  else if (a.startsWith("--")) o[a.slice(2)] = args.shift();
  else builds.push(a);
}
if (!builds.length) builds.push(path.join(here, "../../dist/a64-cpu.wasm"));
const age = (f) => fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0;
if (age(bin) < age(path.join(here, "ops.S"))) execFileSync(process.env.CC ?? "aarch64-linux-gnu-gcc", ["-static", "-nostdlib", "-march=armv8.2-a+dotprod+fp16", "-Wl,--build-id=none", "-o", bin, path.join(here, "ops.S")], { stdio: "inherit" });
const names = [...fs.readFileSync(path.join(here, "ops.S"), "utf8").matchAll(/^OP "([^"]+)"/gm)].map((m) => m[1]);
const only = new RegExp(o.only), ops = names.map((_, i) => i).filter((i) => only.test(names[i]));

let run = (file) => measure(fs.readFileSync(file), new Uint8Array(fs.readFileSync(bin)), ops), close = () => {};
if (o.browser) {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = path.join(here, "../..");
  const server = http.createServer((req, res) => {
    const b = /^\/build(\d+)$/.exec(req.url), file = b ? builds[b[1]] : path.join(root, path.normalize(req.url));
    if (req.url === "/") return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
    fs.readFile(file, (err, body) => (err ? res.writeHead(404).end() : res.writeHead(200, { "content-type": /\.(mjs|ts)$/.test(file) ? "text/javascript" : "application/octet-stream" }).end(file.endsWith(".ts") ? stripTypeScriptTypes(String(body)) : body)));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  close = () => server.close();
  run = async (file) => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      return await page.evaluate(({ url, ops }) => new Promise((ok, fail) => {
        const w = new Worker("/cpu/test/ops-run.mjs", { type: "module" });
        w.onmessage = (e) => (e.data.error ? fail(new Error(e.data.error)) : ok(e.data));
        w.onerror = (e) => fail(new Error(e.message));
        w.postMessage({ url, ops });
      }), { url: `/build${builds.indexOf(file)}`, ops });
    } finally {
      await browser.close();
    }
  };
}

const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
const all = builds.map(() => ops.map(() => []));
for (let i = 0; i < Number(o.n); i++) {
  const order = builds.map((_, k) => k);
  for (const k of i % 2 ? order.reverse() : order) (await run(builds[k])).forEach((ns, j) => all[k][j].push(ns));
}
close();
console.log(`ns per instruction${builds.length > 1 ? ": " + builds.map((b) => path.basename(b)).join(", ") : ""}`);
ops.forEach((op, j) => console.log(names[op].padEnd(28) + builds.map((_, k) => med(all[k][j]).toFixed(2).padStart(9)).join("") + (builds.length === 2 ? `   ${(med(all[0][j]) / med(all[1][j])).toFixed(1)}x` : "")));
