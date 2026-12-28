import assert from "node:assert/strict";
import { test } from "node:test";
import { chained, compare, values } from "./numbers.mjs";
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

test("select: a pod, or only some of its tools", () => {
  assert.deepEqual(Object.keys(select(undefined, "")).length, 9);
  const some = select(["start-java", "zstd", "stress-fft"], "class");
  assert.deepEqual(Object.keys(some), ["start-java", "compression", "numbers"]);
  assert.equal(some["start-java"].command.at(-1), "class");
  assert.deepEqual(some.compression.command.slice(3), ["tools.sh", "zstd"]);
  assert.throws(() => select(["nothing"], ""), /--only nothing/);
});
