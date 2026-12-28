// The results of the benchmarks: the files of the runs, and the one table that `run` and `diff` print.
import fs from "node:fs";
import path from "node:path";
import { geomean, judge, median, noise } from "./numbers.mjs";
import { work } from "./run.mjs";
import { categories } from "./tests.mjs";

const dir = path.join(work, "results");

/**
 * One run in one place.
 * @typedef {{date: string, machine: string, in: string, version: string, rounds: number, load: number[], builds: string[],
 *   tests: Record<string, {category: string, unit: string, less?: boolean, values: Record<string, number[][]>}>,
 *   cpu: Record<string, {category: string, values: Record<string, number[][]>}>, failed: {pod: string, build: string, error: string}[]}} Run
 *   values: of each build, those of the first pass, and of the second one if there was one; cpu: ms of each pod
 * @typedef {{run: Run, build: string}} Side one build of a run
 */

/** @param {Run} run */
export function write(run) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${run.date.slice(0, 19).replaceAll(":", "-")}-${run.in}.json`);
  fs.writeFileSync(file, `${JSON.stringify(run)}\n`);
  return path.relative(process.cwd(), file);
}

const parse = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
/** @returns {Run[]} the newest one first */
const all = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse().map((f) => parse(path.join(dir, f))) : []);

/**
 * What `diff` compares, one pair for each place that has both.
 * @param {string[]} names two builds or files of results; none: the first and the last build of the last run
 * @param {string[]} [places]
 * @param {Run[]} [runs]
 * @returns {Side[][]}
 */
export function pairs(names, places, runs = all()) {
  if (names.length !== 0 && names.length !== 2) throw new Error("diff needs two builds or two files of results, or nothing for the last run");
  const known = runs.filter((r) => !places || places.includes(r.in));
  if (!names.length) {
    const last = known.find((r) => r.builds.length > 1);
    if (!last) throw new Error("no run with two builds yet");
    return [[{ run: last, build: last.builds[0] }, { run: last, build: last.builds.at(-1) }]];
  }
  const files = names.map((n) => (n.endsWith(".json") ? parse(n) : undefined));
  // of a file with several builds, the last one: it is the new one
  const found = [];
  for (const where of new Set([...files.filter(Boolean), ...known].map((r) => r.in))) {
    const here = known.filter((r) => r.in === where);
    // The values of one run are better than those of two: both builds took turns. Two runs need tests in common.
    const side = (i, run) => (files[i] ? run === files[i] && { run, build: run.builds.at(-1) } : run.builds.includes(names[i]) && { run, build: names[i] });
    const of = (i) => (files[i] ? [files[i]] : here).map((run) => side(i, run)).filter(Boolean), all = of(1).flatMap((b) => of(0).map((a) => [a, b]));
    const two = all.find(([a, b]) => a.run === b.run) ?? all.find(([a, b]) => Object.keys(a.run.tests).some((t) => t in b.run.tests));
    if (two?.every((s) => s.run.in === where)) found.push(two);
  }
  if (!found.length) throw new Error(`no results of the same tests of ${names.join(" and ")} in the same place. There are: ${[...new Set(known.flatMap((r) => r.builds.map((b) => `${b} (${r.in})`)))].join(", ") || "none"}`);
  return found;
}

export const percent = (x) => `${x >= 1 ? "+" : ""}${((x - 1) * 100).toFixed(1)} %`;
const number = (x) => (x >= 1000 ? x.toFixed(0) : x.toPrecision(4));

/** @param {string[][]} rows the first column is on the left, the others on the right; one text alone: a line */
export function table(rows) {
  const wide = rows.filter((r) => r.length > 1), widths = wide[0].map((_, i) => Math.max(...wide.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => (r.length > 1 ? r.map((c, i) => (i ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ") : r[0] ?? "").trimEnd()).join("\n");
}

/**
 * The table. The first side is what the others are compared with.
 * @param {Side[]} sides
 * @returns {{text: string, slower: string[]}}
 */
export function report(sides) {
  const [base, ...others] = sides, runs = [...new Set(sides.map((s) => s.run))], slower = new Set();
  const head = (r) => `${r.version} on ${r.machine}, ${r.date.slice(0, 16).replace("T", " ")} UTC, ${r.rounds} rounds, load ${r.load.map((l) => l.toFixed(1)).join(" to ")}`;
  const rows = [["", "", base.build, ...others.flatMap((s) => [s.build, "speed", ""]), "noise"]];
  const tests = {};
  for (const r of runs) for (const [name, t] of Object.entries(r.tests)) tests[name] ??= t;
  for (const category of categories.filter((c) => Object.values(tests).some((t) => t.category === c))) {
    const speeds = others.map(() => []);
    rows.push([], [category.toUpperCase()]);
    for (const [name, { unit, less }] of Object.entries(tests).filter(([, t]) => t.category === category)) {
      const of = sides.map((s) => s.run.tests[name]?.values[s.build]), [first] = of;
      const cells = [name, unit, first ? number(median(first.flat())) : "-"];
      of.slice(1).forEach((v, i) => {
        if (!v || !first) return cells.push(v ? number(median(v.flat())) : "-", "", "");
        const c = judge(first, v, less);
        if (c.verdict === "slower") slower.add(name);
        speeds[i].push(c.speed);
        cells.push(number(c.new), percent(c.speed), { slower: "SLOWER", faster: "faster", same: "" }[c.verdict]);
      });
      const enough = of.filter(Boolean).map((v) => v.flat()).filter((v) => v.length > 3);
      rows.push([...cells, enough.length ? `± ${(Math.max(...enough.map(noise)) * 100).toFixed(1)} %` : ""]);
    }
    if (others.length) rows.push(["mean", "", "", ...speeds.flatMap((s) => ["", s.length ? percent(geomean(s)) : "-", ""]), ""]);
    // one run of each pod, only of the pods that every side has
    const pods = Object.entries(base.run.cpu).filter(([pod, c]) => c.category === category && sides.every((s) => s.run.cpu[pod]?.values[s.build]));
    if (pods.length) {
      const [first, ...sums] = sides.map((s) => pods.reduce((a, [pod]) => a + median(s.run.cpu[pod].values[s.build].flat()), 0) / 1000);
      rows.push(["CPU time", "s", number(first), ...sums.flatMap((x) => [number(x), percent(first / x), ""]), ""]);
    }
  }
  const failed = sides.flatMap((s) => s.run.failed.filter((f) => f.build === s.build).map((f) => `FAILED  ${f.pod}, ${f.build}`));
  const text = [...runs.map(head), ...(runs.length > 1 ? ["Not measured in turns: small differences can come from the computer"] : []),
    `Medians. ${others.length ? `Speed against ${base.build}: + is faster, for times too` : "Of ms and s, less is better"}`, "", table(rows), ...new Set(failed)].join("\n");
  return { text, slower: [...slower] };
}
