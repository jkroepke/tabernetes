#!/usr/bin/env node
// Compares two builds of tabernetes: `mise run bench` (docs/Benchmarks.md).
//
//   bench.mjs [options] [old] [new]
//
// old, new        the tag of a release (v2.5.0), a checkout with its dist/ or an unpacked bundle.
//                 Default: the last release against this checkout, which is built first (mise run build)
// --in <places>   node, chrome (default), firefox, safari (macOS), webkitgtk (Linux, with Docker); several with commas
// --rounds <n>    how often each build runs each pod (default 5; the starts run twice as often)
// --only <names>  only these pods or tools of tests.mjs, with commas: start-nginx,crypto,zstd
// --save          adds the result to bench/history.jsonl
// --history       prints what bench/history.jsonl has, release by release
// --json <file>   writes every single value too
//
// Exits with 1 if a test is slower, and with 2 if a pod failed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { chained, compare, geomean, median, values } from "./numbers.mjs";
import { build, image, latest, place, places, stop } from "./run.mjs";
import { select } from "./tests.mjs";

const history = path.join(import.meta.dirname, "history.jsonl");
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: {
  in: { type: "string", default: "chrome" }, rounds: { type: "string", default: "5" }, only: { type: "string" },
  save: { type: "boolean" }, history: { type: "boolean" }, json: { type: "string" },
} });
const percent = (x) => `${x >= 1 ? "+" : ""}${((x - 1) * 100).toFixed(1)} %`;
const number = (x) => (x >= 1000 ? x.toFixed(0) : x.toPrecision(3));
const table = (rows) => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i] ?? "").length)));
  for (const r of rows) console.log(r.map((c, i) => (i ? String(c ?? "").padStart(widths[i]) : String(c ?? "").padEnd(widths[i]))).join("  ").trimEnd());
};

function printHistory() {
  const lines = fs.existsSync(history) ? fs.readFileSync(history, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  if (!lines.length) return console.log("no results yet: mise run bench --save <old release> <new release>");
  for (const [where, runs] of Map.groupBy(lines, (l) => `${l.machine}, ${l.in}`)) {
    const { releases, tests } = chained(runs);
    console.log(`\n${where}: speed against ${releases[0]}, higher is faster`);
    table([["", ...releases.slice(1)], ...Object.entries(tests).map(([name, x]) => [name, ...x.slice(1).map((v) => (v ? percent(v) : "-"))])]);
  }
}

/** runs the pods and returns {test: {unit, less, old: [], new: []}} */
async function measure(where, builds, pods, rounds, raw) {
  const tests = {}, cpu = {}, failed = [];
  pods: for (const [name, pod] of Object.entries(pods)) {
    for (let r = 0; r < rounds * (pod.more ?? 1); r++) {
      // each build goes first equally often: the second one of a pair is a little faster
      for (const side of r % 2 ? ["new", "old"] : ["old", "new"]) {
        const b = builds[side];
        process.stderr.write(`\r\x1b[K${name}, round ${r + 1} of ${rounds * (pod.more ?? 1)}, ${side}: ${b.name}`);
        let result, got;
        try {
          result = await where.run(b, pod);
          if (!result) { console.log(`\r\x1b[Kleft out: ${name}, ${where.version} has no shared memory here`); continue pods; }
          got = values(name, result);
        } catch (e) {
          failed.push(name);
          console.log(`\r\x1b[KFAILED  ${name}, ${b.name}: ${e.message}`);
          continue;
        }
        raw.push({ pod: name, round: r, build: b.name, ms: result.ms, cpu: result.cpu, load: os.loadavg()[0], values: got });
        for (const [test, v] of Object.entries(got)) ((tests[test] ??= { unit: v.unit, less: v.less, old: [], new: [] })[side]).push(v.value);
        if (result.cpu) ((cpu[name] ??= { old: [], new: [] })[side]).push(result.cpu);
      }
    }
  }
  process.stderr.write("\r\x1b[K");
  return { tests, cpu, failed };
}

async function runIn(name, builds, pods, rounds) {
  const where = await place(name, builds), raw = [];
  let { tests, cpu, failed } = await measure(where, builds, pods, rounds, raw);
  const podOf = (test) => raw.find((r) => test in r.values).pod;
  tests = Object.fromEntries(Object.entries(tests).filter(([, x]) => x.old.length && x.new.length));

  // With so many tests, one of them looks slower by chance now and then. So what looks slower runs again,
  // and only what is slower both times counts.
  let slower = Object.keys(tests).filter((t) => compare(tests[t]).verdict === "slower");
  if (slower.length) {
    console.log(`again, because they looked slower: ${slower.join(", ")}`);
    const names = new Set(slower.map(podOf));
    const again = await measure(where, builds, Object.fromEntries(Object.entries(pods).filter(([n]) => names.has(n))), rounds, raw);
    failed.push(...again.failed);
    slower = slower.filter((t) => again.tests[t]?.old.length && again.tests[t].new.length && compare(again.tests[t]).verdict === "slower");
    for (const [t, x] of Object.entries(again.tests)) if (tests[t]) for (const side of ["old", "new"]) tests[t][side].push(...x[side]);
  }

  console.log(`\n${where.version} on ${os.cpus()[0].model}, ${process.platform}, ${rounds} rounds, load ${os.loadavg()[0].toFixed(1)}. Medians; speed: higher is faster`);
  const verdict = (t) => (slower.includes(t) ? "SLOWER" : compare(tests[t]).verdict === "faster" ? "faster" : "");
  table([["", builds.old.name, builds.new.name, "", "speed", "", "noise"], ...Object.entries(tests).map(([t, x]) => {
    const c = compare(x);
    return [t, number(c.old), number(c.new), x.unit, percent(c.speed), verdict(t), Math.min(x.old.length, x.new.length) < 4 ? "" : `± ${(c.noise * 100).toFixed(1)} %`];
  })]);
  const rows = Object.entries(tests);
  if (rows.length > 1) console.log(`\nall tests together: ${percent(geomean(rows.map(([, x]) => compare(x).speed)))}`);
  const both = Object.values(cpu).filter((x) => x.old.length && x.new.length);
  if (both.length) {
    const sum = (side) => both.reduce((a, x) => a + median(x[side]), 0);
    console.log(`CPU time of ${name === "node" ? "Node.js" : "all processes of the browser"}, one run of each pod: ${(sum("old") / 1000).toFixed(1)} s -> ${(sum("new") / 1000).toFixed(1)} s (${percent(sum("new") / sum("old"))})`);
  }
  if (o.save && (failed.length || o.only)) console.log("not saved: the history takes only runs of all tests without a failure");
  else if (o.save) {
    const line = { date: new Date().toISOString().slice(0, 10), machine: os.cpus()[0].model, in: name, version: where.version, old: builds.old.name, new: builds.new.name, rounds,
      tests: Object.fromEntries(rows.map(([t, x]) => { const c = compare(x); return [t, [Number(c.old.toPrecision(4)), Number(c.new.toPrecision(4)), ...(x.less ? ["less"] : [])]]; })) };
    fs.appendFileSync(history, `${JSON.stringify(line)}\n`);
  }
  return { slower, failed, raw: raw.map((r) => ({ in: name, ...r })) };
}

async function main() {
  if (o.history) return printHistory();
  const names = o.in.split(","), rounds = Number(o.rounds);
  const wrong = names.find((n) => !places.includes(n));
  if (wrong !== undefined) throw new Error(`--in ${wrong}: take ${places.join(", ")}`);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds needs a number from 1 on");
  if (positionals.length > 2) throw new Error("two builds at most: [old] [new]");
  const root = path.resolve(import.meta.dirname, "..");
  const [old = await latest(), next] = positionals;
  const pods = select(o.only?.split(","), image().toString("base64"));
  if (next === undefined) execFileSync("mise", ["run", "build"], { cwd: root, stdio: "inherit" });
  const builds = { old: await build(old), new: await build(next ?? root) };
  const results = [];
  for (const name of names) results.push(await runIn(name, builds, pods, rounds));
  if (o.json) fs.writeFileSync(o.json, results.flatMap((r) => r.raw).map((r) => `${JSON.stringify(r)}\n`).join(""));
  const slower = results.flatMap((r, i) => r.slower.map((t) => `${t} (${names[i]})`));
  if (slower.length) { console.log(`\nslower than ${builds.old.name}: ${slower.join(", ")}`); process.exitCode = 1; }
  if (results.some((r) => r.failed.length)) process.exitCode = 2;
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop(); process.exit(130); });
await main().catch((e) => { console.error(e.message); process.exitCode = 2; }).finally(stop);
