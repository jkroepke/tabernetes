import assert from "node:assert/strict";
import { test } from "node:test";
import { chained, compare, judge, values } from "./numbers.mjs";
import { pairs, report } from "./results.mjs";
import { select } from "./tests.mjs";

test("values: the lines of tools.sh, or the time of the pod", () => {
  assert.deepEqual(values("x", { ms: 5, console: "noise\nT a 1.5 MB/s\r\nT b 2e+3 /s\n" }), { a: { value: 1.5, unit: "MB/s" }, b: { value: 2000, unit: "/s" } });
  assert.deepEqual(values("start", { ms: 5, console: "done\n" }), { start: { value: 5, unit: "ms", less: true } });
  assert.throws(() => values("x", { ms: 5, console: "T a  MB/s\n" }), /no number: T a/);
  assert.throws(() => values("x", { ms: 5, console: "T a 0.00 MB/s\n" }), /no number/);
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

test("judge: slower only if it is slower in each pass", () => {
  const old = [100, 101, 99, 100, 102], bad = [80, 81, 79, 80, 80];
  assert.equal(judge([old], [bad]).verdict, "slower");
  assert.equal(judge([old, old], [bad, bad]).verdict, "slower");
  assert.equal(judge([old, bad], [bad, bad]).verdict, "same");
});

const run = (date, place, builds) => ({
  date, machine: "M", in: place, version: "V", rounds: 5, load: [1, 2], builds: Object.keys(builds), failed: [], cpu: {},
  tests: { a: { category: "synthetic", unit: "/s", values: Object.fromEntries(Object.entries(builds).map(([b, v]) => [b, [Array(5).fill(v)]])) } },
});
const runs = [run("2026-12-28T10:00", "node", { v3: 90 }), run("2026-12-28T09:00", "node", { v1: 100, v2: 120 }), run("2026-12-28T08:00", "chrome", { v1: 10, v2: 5 })];

test("pairs: the run that has both builds, or two runs", () => {
  const names = (...a) => pairs(...a, runs).map((p) => p.map((s) => `${s.build} ${s.run.in} ${s.run.date.slice(11, 13)}`));
  assert.deepEqual(names([], undefined), [["v1 node 09", "v2 node 09"]]);
  assert.deepEqual(names(["v2", "v1"], undefined), [["v2 node 09", "v1 node 09"], ["v2 chrome 08", "v1 chrome 08"]]);
  assert.deepEqual(names(["v2", "v1"], ["chrome"]), [["v2 chrome 08", "v1 chrome 08"]]);
  assert.deepEqual(names(["v1", "v3"], undefined), [["v1 node 09", "v3 node 10"]]);
  assert.throws(() => names(["v1", "v9"], undefined), /no results of the same tests of v1 and v9.*There are: v3 \(node\)/);
});

test("report: the same table for one build, two and more", () => {
  const all = runs.flatMap((r) => r.builds.map((build) => ({ run: r, build })));
  assert.match(report([all[0]]).text, /\na +\/s +90\.00 +± 0\.0 %/);
  assert.match(report([all[1], all[2]]).text, /\na +\/s +100\.0 +120\.0 +\+20\.0 % +faster +± 0\.0 %/);
  const { text, slower } = report([all[2], all[1], all[0]]);
  assert.match(text, /Not measured in turns/);
  assert.match(text, /\nmean +-16\.7 % +-25\.0 %/);
  assert.deepEqual(slower, ["a"]);
});

test("select: a category, a pod, or only some of its tools", () => {
  const all = select(undefined, "");
  assert.deepEqual([...new Set(Object.values(all).map((p) => p.category))], ["synthetic", "applications", "real world"]);
  assert.deepEqual(Object.keys(select(["synthetic"], "")), Object.keys(all).filter((n) => all[n].category === "synthetic"));
  const some = select(["java-start", "zstd", "stress-fft"], "class");
  assert.deepEqual(Object.keys(some), ["stress", "compression", "java-start"]);
  assert.equal(some["java-start"].command.at(-1), "class");
  assert.deepEqual(some.compression.command.slice(3), ["tools.sh", "zstd"]);
  assert.throws(() => select(["nothing"], ""), /--only nothing/);
});
