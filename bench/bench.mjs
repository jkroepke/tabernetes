#!/usr/bin/env node
// The benchmarks of the pods: `mise run bench` (docs/Benchmarks.md).
//
//   bench.mjs [run] [options] [build...]    measures the builds in turns, prints the table and keeps the result
//   bench.mjs diff [options] [A B]          the same table for two builds, or two files, that were measured before
//   bench.mjs history                       the speed of all releases that --save has added
//
// build           the tag of a release (v2.5.0), a checkout with its dist/ or an unpacked bundle.
//                 Default: the last release against this checkout, which is built first (mise run build)
// A, B            the name of a build in the table, or a file of .build/bench/results. Default: the last run
// --in <places>   node, chrome (default), firefox, safari (macOS), webkitgtk (Linux, with Docker); several with commas
// --rounds <n>    how often each build runs each pod (default 5; the starts run twice as often)
// --only <names>  only these categories, pods or tools of tests.mjs, with commas: synthetic,nginx-start,zstd
// --save          adds the result of two builds to bench/history.jsonl
//
// Exits with 1 if a test is slower, and with 2 if a pod failed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { chained, judge, median, values } from "./numbers.mjs";
import { pairs, percent, report, table, write } from "./results.mjs";
import { build, images, latest, place, places, stop } from "./run.mjs";
import { select } from "./tests.mjs";

const history = path.join(import.meta.dirname, "history.jsonl");
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: {
  in: { type: "string" }, rounds: { type: "string", default: "5" }, only: { type: "string" }, save: { type: "boolean" },
} });

function printHistory() {
  const lines = fs.existsSync(history) ? fs.readFileSync(history, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  if (!lines.length) return console.log("no results yet: mise run bench --save <old release> <new release>");
  for (const [where, runs] of Map.groupBy(lines, (l) => `${l.machine}, ${l.in}`)) {
    const { releases, tests } = chained(runs), rows = [["", ...releases.slice(1)]];
    const category = Object.assign({}, ...runs.map((r) => r.categories));
    for (const [name, group] of Map.groupBy(Object.entries(tests), ([t]) => category[t])) {
      rows.push([], [name.toUpperCase()], ...group.map(([t, x]) => [t, ...x.slice(1).map((v) => (v ? percent(v) : "-"))]));
    }
    console.log(`${where}\nSpeed against ${releases[0]}: + is faster, for times too\n\n${table(rows)}\n`);
  }
}

/** runs each pod with each build in turns and adds a pass to the values of the run */
async function measure(where, builds, pods, run, pass) {
  const add = (to, name, more, b, value) => {
    const v = ((to[name] ??= { ...more, values: {} }).values[b] ??= []);
    (v[pass] ??= []).push(value);
  };
  pods: for (const [name, pod] of Object.entries(pods)) {
    const rounds = run.rounds * (pod.more ?? 1);
    for (let r = 0; r < rounds; r++) {
      // each build is the first one equally often: the later ones of a round are a little faster
      for (let i = 0; i < builds.length; i++) {
        const b = builds[(i + r) % builds.length];
        process.stderr.write(`\r\x1b[K${name}, round ${r + 1} of ${rounds}: ${b.name}`);
        try {
          const result = await where.run(b, pod);
          if (!result) { console.log(`\r\x1b[Kleft out: ${name}, ${where.version} has no shared memory here`); continue pods; }
          for (const [test, { value, ...t }] of Object.entries(values(name, result))) add(run.tests, test, { category: pod.category, pod: name, ...t }, b.name, value);
          if (result.cpu) add(run.cpu, name, { category: pod.category }, b.name, result.cpu);
        } catch (e) {
          run.failed.push({ pod: name, build: b.name, error: e.message });
          console.log(`\r\x1b[KFAILED  ${name}, ${b.name}: ${e.message}`);
        }
      }
    }
    run.version = where.version;
    write(run); // what is there already, if somebody stops it
  }
  process.stderr.write("\r\x1b[K");
}

async function runIn(name, builds, pods, rounds) {
  const where = await place(name, builds), load = () => os.loadavg()[0], names = builds.map((b) => b.name);
  const run = { date: new Date().toISOString(), machine: os.cpus()[0].model, in: name, version: "", rounds, load: [load()], builds: names, tests: {}, cpu: {}, failed: [] };
  await measure(where, builds, pods, run, 0);
  // what looks slower than the first build runs once more (`judge` of numbers.mjs)
  const again = Object.entries(run.tests).filter(([, { values: v, less }]) => v[names[0]] && names.slice(1).some((n) => v[n] && judge(v[names[0]], v[n], less).verdict === "slower"));
  if (again.length) {
    console.log(`again, because they looked slower: ${again.map(([t]) => t).join(", ")}`);
    const which = new Set(again.map(([, t]) => t.pod));
    await measure(where, builds, Object.fromEntries(Object.entries(pods).filter(([n]) => which.has(n))), run, 1);
  }
  Object.assign(run, { version: where.version, load: [...run.load, load()] });
  const file = write(run);
  if (o.save) save(run);
  return { file, slower: print(names.map((build) => ({ run, build }))), failed: run.failed.length };
}

function print(sides) {
  const { text, slower } = report(sides);
  console.log(`\n${text}`);
  return slower;
}

function save({ date, machine, in: where, version, rounds, builds, tests, failed }) {
  if (failed.length || o.only || builds.length !== 2) return console.log("not saved: the history takes only runs of two builds with all tests and without a failure");
  const list = Object.entries(tests), short = (v) => Number(median(v.flat()).toPrecision(4));
  const line = { date: date.slice(0, 10), machine, in: where, version, old: builds[0], new: builds[1], rounds,
    tests: Object.fromEntries(list.map(([t, { values: v, less }]) => [t, [...builds.map((b) => short(v[b])), ...(less ? ["less"] : [])]])),
    categories: Object.fromEntries(list.map(([t, { category }]) => [t, category])) };
  fs.appendFileSync(history, `${JSON.stringify(line)}\n`);
}

async function bench(names, where, rounds) {
  const root = path.resolve(import.meta.dirname, "..");
  const pods = select(o.only?.split(","), (await images()).toString("base64"));
  if (!names.length) execFileSync("mise", ["run", "build"], { cwd: root, stdio: "inherit" });
  const builds = [];
  for (const what of names.length ? names : [await latest(), root]) {
    const b = await build(what), same = builds.filter((x) => x.dist === b.dist || x.name === b.name).length;
    builds.push(same ? { ...b, name: `${b.name}#${same + 1}` } : b); // a build against itself shows the noise
  }
  const results = [];
  for (const name of where) results.push(await runIn(name, builds, pods, rounds));
  console.log(`\nkept in ${results.map((r) => r.file).join(", ")}`);
  if (results.some((r) => r.slower.length)) process.exitCode = 1;
  if (results.some((r) => r.failed)) process.exitCode = 2;
}

async function main() {
  const command = ["run", "diff", "history"].includes(positionals[0]) ? positionals.shift() : "run";
  const where = o.in?.split(","), rounds = Number(o.rounds);
  const wrong = where?.find((n) => !places.includes(n));
  if (wrong !== undefined) throw new Error(`--in ${wrong}: take ${places.join(", ")}`);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds needs a number from 1 on");
  if (command === "history") printHistory();
  else if (command === "run") await bench(positionals, where ?? ["chrome"], rounds);
  else if (pairs(positionals, where).map(print).some((slower) => slower.length)) process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop(); process.exit(130); });
await main().catch((e) => { console.error(e.message); process.exitCode = 2; }).finally(stop);
