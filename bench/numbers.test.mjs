import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chained, compare, judge, noise, values } from "./numbers.mjs";
import { files, known, merge, report } from "./results.mjs";
import { key, select } from "./tests.mjs";

test("values: the lines of tools.sh, or the time of each step", () => {
  const pod = { tools: ["x"] };
  assert.deepEqual(values(pod, { ms: 5, console: "noise\nT a 1.5 MB/s\r\nT b 2e+3 /s\n" }), { a: { value: 1.5, unit: "MB/s" }, b: { value: 2000, unit: "/s" } });
  assert.deepEqual(values({ steps: { one: {}, two: {} } }, { ms: [5, 6], console: "" }), { one: { value: 5, unit: "ms", less: true }, two: { value: 6, unit: "ms", less: true } });
  assert.throws(() => values(pod, { ms: 5, console: "T a  MB/s\n" }), /no number: T a/);
  assert.throws(() => values(pod, { ms: 5, console: "T a 0.00 MB/s\n" }), /no number/);
  assert.throws(() => values(pod, { ms: 5, console: "killed\n" }), /no numbers: killed/);
});

test("compare: slower only if it is clear", () => {
  const old = [100, 101, 99, 100, 102];
  assert.equal(compare({ old, new: [90, 91, 89, 92, 90] }).verdict, "slower");
  assert.equal(compare({ old, new: [110, 111, 109, 112, 110] }).verdict, "faster");
  assert.equal(compare({ old, new: [99, 98, 100, 99, 98] }).verdict, "same", "a small difference");
  assert.equal(compare({ old: [100, 60, 130, 90, 110], new: [95, 120, 70, 85, 105] }).verdict, "same", "noise");
  assert.equal(compare({ old: [100, 101], new: [50, 51] }).verdict, "same", "too few values");
  const time = compare({ less: true, old, new: old.map((x) => x * 2) });
  assert.equal(time.verdict, "slower");
  assert.equal(time.speed, 0.5);
});

test("noise: one value of four that jumps is part of it", () => {
  assert.equal(noise([100, 100, 100]), 0);
  assert.equal(noise([99, 100, 101]), 0.01);
  assert.equal(noise([150, 100, 100, 100]), 0.25);
  assert.equal(noise([200, 100, 101, 99, 100]), 0.005);
});

test("chained: ratios of runs of different days are multiplied", () => {
  const { releases, tests } = chained([
    { old: "v1", new: "v2", tests: { a: [100, 150], ms: [100, 50, "less"] } },
    { old: "v2", new: "v3", tests: { a: [300, 600], ms: [10, 20, "less"], later: [1, 2] } },
  ]);
  assert.deepEqual(releases, ["v1", "v2", "v3"]);
  assert.deepEqual(tests.a, [1, 1.5, 3]);
  assert.deepEqual(tests.ms, [1, 2, 1]);
  assert.deepEqual(tests.later, [undefined, 1, 2]);
});

test("judge: slower or faster only if it is so in each pass", () => {
  const old = [100, 101, 99, 100, 102], bad = [80, 81, 79, 80, 80];
  assert.equal(judge([old], [bad]).verdict, "slower");
  assert.equal(judge([old, old], [bad, bad]).verdict, "slower");
  assert.equal(judge([old, bad], [bad, bad]).verdict, "same");
  assert.equal(judge([bad, bad], [old, old]).verdict, "faster");
  assert.equal(judge([bad, old], [old, old]).verdict, "same");
  assert.equal(judge([old, bad], [bad, old]).verdict, "same");
});

// two pods with one test each, "a" and "b"
const run = (date, place, builds, more) => {
  const values = Object.fromEntries(Object.entries(builds).map(([b, v]) => [b, [Array(5).fill(v)]]));
  return {
    date, machine: "M", in: place, version: "V", rounds: 5, load: [1, 2], builds: Object.keys(builds), commits: { v1: "c1" }, failed: [], cpu: { pa: { category: "synthetic", values } }, memory: {},
    pods: { pa: { key: "k", rounds: 5 }, pb: { key: "k", rounds: 5 } },
    tests: { a: { category: "synthetic", pod: "pa", unit: "/s", values }, b: { category: "applications", pod: "pb", unit: "ms", less: true, values } }, ...more,
  };
};
const runs = [run("2026-12-28T10:00", "node", { v3: 90 }), run("2026-12-28T09:00", "node", { v1: 100, v2: 120 }), run("2026-12-28T08:00", "node", { v1: 1, v2: 1 })];
const here = { machine: "M", in: "node", version: "V" }, pods = { pa: { key: "k", rounds: 5 } };

test("known: the newest run with both builds, or one of each, or what is missing", () => {
  const find = (a, b, more) => { const { found, missing } = known(more?.runs ?? runs, more?.here ?? here, [a, b].map((name) => ({ name })), more?.pods ?? pods); return found.pa?.map((r) => r.date.slice(11, 13)) ?? missing.pa.map((w) => w.name); };
  assert.deepEqual(find("v1", "v2"), ["09", "09"]);
  assert.deepEqual(find("v1", "v3"), ["09", "10"]);
  assert.deepEqual(find("v1", "v9"), ["v9"]);
  assert.deepEqual(find("v1", "v2", { here: { ...here, version: "newer" } }), ["v1", "v2"], "another browser");
  assert.deepEqual(find("v1", "v2", { pods: { pa: { key: "other", rounds: 5 } } }), ["v1", "v2"], "the test has changed");
  assert.deepEqual(find("v1", "v2", { pods: { pa: { key: "k", rounds: 6 } } }), ["v1", "v2"], "too few rounds");
  assert.deepEqual(find("v1", "v2", { runs: [run("2026-12-28T11:00", "node", { v1: 1, v2: 1 }, { failed: [{ pod: "pa", build: "v2" }] })] }), ["v2"], "a failure is no result");
  assert.deepEqual(known(runs, here, [{ name: "v1.0-tagged-later", commit: "c1" }, { name: "v3" }], pods).found.pa.length, 2, "by the commit");
});

test("merge and report: the same table for one build, two and more", () => {
  const text = (r) => report(r).text;
  assert.match(text(runs[0]), /\na +\/s +90\.00 +± 0\.0 %\n/);
  assert.match(text(runs[1]), /\na +\/s +100\.0 +120\.0 +\+20\.0 % +faster +± 0\.0 %\n/);
  const two = [{ name: "tagged", commit: "c1" }, { name: "v3" }], both = merge(known(runs, here, two, { ...pods, pb: { key: "k", rounds: 5 } }).found, two), r = report(both);
  assert.deepEqual(both.builds, ["tagged", "v3"]);
  assert.match(r.text, /Not measured in turns.*: pa, pb\n/);
  assert.match(r.text, /\na +\/s +100\.0 +90\.00 +-10\.0 % +SLOWER/);
  assert.match(r.text, /\nCPU time +s +0\.1000 +0\.09000 +\+11\.1 %/);
  assert.deepEqual(r.slower, ["a"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-test-")), file = (i) => { const f = path.join(dir, `${i}.json`); fs.writeFileSync(f, JSON.stringify(runs[i])); return f; };
  try { assert.match(report(files([file(1), file(0)])).text, /v2 +v3[^]*\na +\/s +120\.0 +90\.00 +-25\.0 %/); } finally { fs.rmSync(dir, { recursive: true }); }
});

test("select: a category, a pod, or only some of its tools", () => {
  const all = select(undefined, "");
  assert.deepEqual([...new Set(Object.values(all).map((p) => p.category))], ["synthetic", "applications", "real world"]);
  assert.deepEqual(Object.keys(select(["synthetic"], "")), Object.keys(all).filter((n) => all[n].category === "synthetic"));
  const some = select(["java-start", "zstd", "stress-fft"], "class");
  assert.deepEqual(Object.keys(some), ["stress", "compression", "starts"]);
  assert.equal(some.starts.steps["java-start"].command.at(-1), "class");
  assert.deepEqual(some.starts, select(undefined, "class").starts, "a step alone would be another test");
  assert.deepEqual(some.compression.command.slice(3), ["tools.sh", "zstd"]);
  assert.throws(() => select(["nothing"], ""), /--only nothing/);
});

test("key: another one if the pod or its image changes", () => {
  const pod = select(["sqlite"], "").sqlite;
  assert.equal(key(pod, "sum"), key({ ...pod }, "sum"));
  assert.notEqual(key(pod, "sum"), key(pod, "other"));
  assert.notEqual(key(pod, "sum"), key({ ...pod, memory: 1 }, "sum"));
});
