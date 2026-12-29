#!/usr/bin/env node
// The benchmarks of the pods: `mise run bench` (docs/Benchmarks.md).
//
//   bench.mjs [run] [options] [build...]    measures the builds in turns, prints the table and keeps the result
//   bench.mjs diff [options] [A B]          the same table for two builds, but measures only what no earlier run has
//   bench.mjs history                       the speed of all releases that --save has added
//
// build           the tag of a release (v2.5.0), a checkout with its dist/ or an unpacked bundle.
//                 Default: the last release against this checkout, which is built first (mise run build)
// A, B            also a revision of Git that was measured before, or two files of .build/bench/results
// --in <places>   node, chrome (default), firefox, safari (macOS), webkitgtk (Linux, with Docker); several with commas
// --rounds <n>    how often each build runs each pod (default 4; the first one in a tab does not count)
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
import { all, files, known, merge, percent, report, table, write } from "./results.mjs";
import { build, images, latest, place, places, stop, who } from "./run.mjs";
import { key, select } from "./tests.mjs";

const history = path.join(import.meta.dirname, "history.jsonl");
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: {
  in: { type: "string" }, rounds: { type: "string", default: "4" }, only: { type: "string" }, save: { type: "boolean" },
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
    const { rounds } = run;
    for (let r = 0; r < rounds; r++) {
      // each build is the first one equally often: the later ones of a round are a little faster
      for (let i = 0; i < builds.length; i++) {
        const b = builds[(i + r) % builds.length];
        process.stderr.write(`\r\x1b[K${name}, round ${r + 1} of ${rounds}: ${b.name}`);
        try {
          const result = await where.run(b, pod);
          if (!result) { await where.rest(); console.log(`\r\x1b[Kleft out: ${name}, ${where.version} has no shared memory here`); continue pods; }
          if (result.cold && rounds > 1) continue;
          for (const [test, { value, ...t }] of Object.entries(values(pod, result))) add(run.tests, test, { category: pod.category, pod: name, ...t }, b.name, value);
          for (const kind of ["cpu", "memory"]) if (result[kind]) add(run[kind], name, { category: pod.category }, b.name, result[kind]);
        } catch (e) {
          await where.rest(); // the next round gets a new browser
          run.failed.push({ pod: name, build: b.name, error: e.message });
          console.log(`\r\x1b[KFAILED  ${name}, ${b.name}: ${e.message}`);
        }
      }
    }
    await where.rest();
    write(run); // what is there already, if somebody stops it
  }
  process.stderr.write("\r\x1b[K");
}

/** what looks slower or faster than the first build */
const different = ({ builds: [base, ...others], tests }) => Object.entries(tests)
  .filter(([, { values: v, less }]) => v[base] && others.some((n) => v[n] && judge(v[base], v[n], less).verdict !== "same"));
const some = (pods, names) => Object.fromEntries(Object.entries(pods).filter(([n]) => names.includes(n)));

/** measures the pods with the builds in turns and keeps the result; again: what looks different runs once more */
async function record(where, builds, pods, rounds, again) {
  builds.forEach(where.check); // says at once if one cannot run there
  const load = () => os.loadavg()[0];
  const run = {
    date: new Date().toISOString(), machine: os.cpus()[0].model, in: where.name, version: where.version, rounds, load: [load()],
    builds: builds.map((b) => b.name), commits: Object.fromEntries(builds.map((b) => [b.name, b.commit])),
    pods: Object.fromEntries(Object.entries(pods).map(([n, p]) => [n, { key: p.key, rounds }])), tests: {}, cpu: {}, memory: {}, failed: [],
  };
  await measure(where, builds, pods, run, 0);
  const tests = again ? different(run) : [];
  if (tests.length) {
    console.log(`again, because they looked different: ${tests.map(([t]) => t).join(", ")}`);
    await measure(where, builds, some(pods, tests.map(([, t]) => t.pod)), run, 1);
  }
  run.load.push(load());
  console.log(`kept in ${write(run)}`);
  return run;
}

function print(run) {
  const { text, slower } = report(run);
  console.log(`\n${text}`);
  if (slower.length) process.exitCode = 1;
  if (run.failed.length) process.exitCode = 2;
}

function save({ date, machine, in: where, version, rounds, builds, tests, failed }) {
  if (failed.length || o.only || builds.length !== 2) return console.log("not saved: the history takes only runs of two builds with all tests and without a failure");
  const list = Object.entries(tests), short = (v) => Number(median(v.flat()).toPrecision(4));
  const line = { date: date.slice(0, 10), machine, in: where, version, old: builds[0], new: builds[1], rounds,
    tests: Object.fromEntries(list.map(([t, { values: v, less }]) => [t, [...builds.map((b) => short(v[b])), ...(less ? ["less"] : [])]])),
    categories: Object.fromEntries(list.map(([t, { category }]) => [t, category])) };
  fs.appendFileSync(history, `${JSON.stringify(line)}\n`);
}

const root = path.resolve(import.meta.dirname, "..");
const chosen = async () => {
  const { hello, sum } = await images(), pods = select(o.only?.split(","), hello.toString("base64"));
  for (const p of Object.values(pods)) p.key = key(p, JSON.stringify(p).includes("tabernetes-bench") && sum);
  return pods;
};
/** the builds of the command line, or the last release and this checkout */
async function defaults(names) {
  if (names.length) return names;
  execFileSync("mise", ["run", "build"], { cwd: root, stdio: "inherit" });
  return [await latest(), root];
}

async function bench(names, places, rounds) {
  const pods = await chosen(), builds = [];
  for (const what of await defaults(names)) {
    const b = await build(what), same = builds.filter((x) => x.dist === b.dist || x.name === b.name).length;
    builds.push(same ? { ...b, name: `${b.name}#${same + 1}`, commit: undefined } : b); // a build against itself shows the noise
  }
  for (const name of places) {
    const run = await record(await place(name), builds, pods, rounds, true);
    if (o.save) save(run);
    print(run);
  }
}

async function diff(names, places, rounds) {
  if (names.length && names.length !== 2) throw new Error("diff needs two builds, or two files of results");
  if (names.some((n) => n.endsWith(".json"))) return print(files(names));
  const pods = await chosen(), two = (await defaults(names)).map((what) => ({ ...who(what), what }));
  if (two[0].name === two[1].name) throw new Error(`both are ${two[0].name}. A build against itself: mise run bench run ${names.join(" ")}`);
  const wanted = Object.fromEntries(Object.entries(pods).map(([n, p]) => [n, { key: p.key, rounds }]));
  for (const name of places) {
    const where = await place(name), here = { machine: os.cpus()[0].model, in: name, version: where.version };
    const get = () => known(all(), here, two, wanted);
    const { missing } = get();
    for (const [i, { name: n }] of two.entries()) console.log(`${n}: ${Object.keys(pods).length - Object.values(missing).filter((m) => m.includes(two[i])).length} of ${Object.keys(pods).length} pods were measured before`);
    const builds = new Map(); // all of them first: one that is not there should not cost an hour
    for (const w of new Set(Object.values(missing).flat())) builds.set(w, await build(w.what));
    // the builds that miss the same pods take turns
    for (const [, group] of Map.groupBy(Object.entries(missing), ([, m]) => m.map((w) => w.name).join())) {
      await record(where, group[0][1].map((w) => builds.get(w)), some(pods, group.map(([pod]) => pod)), rounds, true);
    }
    let { found } = get();
    if (!Object.keys(found).length) throw new Error("every pod failed");
    // A computer is not equally fast every day. So what looks different counts only if it is so in turns too
    const { apart, ...first } = merge(found, two), again = [...new Set(different(first).map(([, t]) => t.pod))].filter((pod) => apart.includes(pod));
    if (again.length) {
      console.log(`both builds in turns, because they looked different: ${again.join(", ")}`);
      await record(where, [await build(two[0].what), await build(two[1].what)], some(pods, again), rounds, false);
      ({ found } = get());
    }
    print(merge(found, two));
  }
}

async function main() {
  const command = ["run", "diff", "history"].includes(positionals[0]) ? positionals.shift() : "run";
  const where = o.in?.split(",") ?? ["chrome"], rounds = Number(o.rounds);
  const wrong = where.find((n) => !places.includes(n));
  if (wrong !== undefined) throw new Error(`--in ${wrong}: take ${places.join(", ")}`);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds needs a number from 1 on");
  if (command === "history") printHistory();
  else await (command === "run" ? bench : diff)(positionals, where, rounds);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop(); process.exit(130); });
await main().catch((e) => { console.error(e.message); process.exitCode = 2; }).finally(stop);
// Chrome can start its updater, which keeps running and would keep this process open
process.exit();
