// The results of the benchmarks: the files of the runs, and the one table that `run` and `diff` print.
import fs from "node:fs";
import path from "node:path";
import { geomean, judge, median, noise } from "./numbers.mjs";
import { work } from "./run.mjs";
import { categories } from "./tests.mjs";

const dir = path.join(work, "results");

/**
 * One run in one place.
 * @typedef {{date: string, machine: string, in: string, version: string, rounds: number, load: number[], builds: string[], commits: Record<string, string>,
 *   pods: Record<string, {key: string, rounds: number}>, tests: Record<string, {category: string, pod: string, unit: string, less?: boolean, values: Record<string, number[][]>}>,
 *   cpu: Record<string, {category: string, values: Record<string, number[][]>}>, memory: Run["cpu"], failed: {pod: string, build: string, error: string}[]}} Run
 *   pods: what each pod was (`key` of tests.mjs); values: of each build, those of the first pass, and of the second one if there was one;
 *   cpu: ms of each pod; memory: its peak in MiB
 * @typedef {{name: string, commit?: string}} Who a build, by its name or its commit
 */

/** @param {Run} run */
export function write(run) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${run.date.slice(0, 23).replaceAll(":", "-")}-${run.in}.json`);
  fs.writeFileSync(file, `${JSON.stringify(run)}\n`);
  return path.relative(process.cwd(), file);
}

export const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
/** @returns {Run[]} the newest one first */
export const all = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse().map((f) => read(path.join(dir, f))) : []);

const named = (run, who) => run.builds.find((n) => n === who.name || who.commit && run.commits?.[n] === who.commit);

/**
 * What earlier runs know about two builds: for each pod the newest run with both, or the newest one of each.
 * @param {Run[]} runs the newest one first
 * @param {{machine: string, in: string, version: string}} here only what was measured in the same place counts
 * @param {Who[]} two
 * @param {Record<string, {key: string, rounds: number}>} pods with this key, and at least so many rounds
 * @returns {{found: Record<string, Run[]>, missing: Record<string, Who[]>}} by pod: the runs of both builds, or the builds without one
 */
export function known(runs, here, two, pods) {
  const place = runs.filter((r) => ["machine", "in", "version"].every((k) => r[k] === here[k]));
  const found = {}, missing = {};
  for (const [pod, { key, rounds }] of Object.entries(pods)) {
    const has = (r, who) => {
      const name = named(r, who);
      return name && r.pods?.[pod]?.key === key && r.pods[pod].rounds >= rounds && !r.failed.some((f) => f.pod === pod && f.build === name)
        && Object.values(r.tests).some((t) => t.pod === pod && t.values[name]);
    };
    const both = place.find((r) => two.every((w) => has(r, w))), each = both ? [both, both] : two.map((w) => place.find((r) => has(r, w)));
    if (each.every(Boolean)) found[pod] = each;
    else missing[pod] = two.filter((_, i) => !each[i]);
  }
  return { found, missing };
}

/**
 * One result of two builds from what `known` found.
 * @param {Record<string, Run[]>} found
 * @param {Who[]} two
 * @returns {Run & {from: Run[], apart: string[]}} from: the runs in it; apart: the pods whose builds did not take turns
 */
export function merge(found, two) {
  const from = [...new Set(Object.values(found).flat())], names = two.map((w) => w.name);
  if (names[0] === names[1]) names[1] += "#2";
  const run = { ...from[0], builds: names, tests: {}, cpu: {}, memory: {}, failed: from.flatMap((r) => r.failed.filter((f) => two.some((w) => named(r, w) === f.build) && found[f.pod]?.includes(r))), from, apart: [] };
  for (const [pod, each] of Object.entries(found)) {
    if (each[0] !== each[1]) run.apart.push(pod);
    each.forEach((r, i) => {
      const build = named(r, two[i]);
      const add = (to, name, { values, ...more }) => { if (values[build]) (to[name] ??= { ...more, values: {} }).values[names[i]] = values[build]; };
      for (const [name, t] of Object.entries(r.tests)) if (t.pod === pod) add(run.tests, name, t);
      for (const kind of ["cpu", "memory"]) if (r[kind]?.[pod]) add(run[kind], pod, r[kind][pod]);
    });
  }
  return run;
}

/** Two files of results: of one with several builds, the last one, which is the new one. */
export function files(names) {
  const two = names.map(read), who = two.map((r) => ({ name: r.builds.at(-1) }));
  const pods = two.map((r) => new Set(Object.values(r.tests).map((t) => t.pod)));
  const both = [...pods[0]].filter((p) => pods[1].has(p));
  if (!both.length) throw new Error("these two files have no tests in common");
  return merge(Object.fromEntries(both.map((p) => [p, two])), who);
}

export const percent = (x) => `${x >= 1 ? "+" : ""}${((x - 1) * 100).toFixed(1)} %`;
const number = (x) => (x >= 1000 ? x.toFixed(0) : x.toPrecision(4));

/** @param {string[][]} rows the first column is on the left, the others on the right; one text alone: a line */
export function table(rows) {
  const wide = rows.filter((r) => r.length > 1), widths = wide[0].map((_, i) => Math.max(...wide.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => (r.length > 1 ? r.map((c, i) => (i ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ") : r[0] ?? "").trimEnd()).join("\n");
}

/**
 * The table. The first build is what the others are compared with.
 * @param {Run & {from?: Run[], apart?: string[]}} run
 * @returns {{text: string, slower: string[]}}
 */
export function report(run) {
  const [base, ...others] = run.builds, { from = [run], apart = [], tests } = run, slower = new Set();
  const head = (r) => `${r.version} on ${r.machine}, ${r.date.slice(0, 16).replace("T", " ")} UTC, ${r.rounds} rounds, load ${r.load.map((l) => l.toFixed(1)).join(" to ")}${from.length > 1 ? `: ${r.builds.join(", ")}` : ""}`;
  const rows = [["", "", base, ...others.flatMap((b) => [b, "speed", ""]), "noise"]];
  for (const category of categories.filter((c) => Object.values(tests).some((t) => t.category === c))) {
    const speeds = others.map(() => []);
    rows.push([], [category.toUpperCase()]);
    for (const [name, { unit, less, values }] of Object.entries(tests).filter(([, t]) => t.category === category)) {
      const of = run.builds.map((b) => values[b]), [first] = of;
      const cells = [name, unit, first ? number(median(first.flat())) : "-"];
      of.slice(1).forEach((v, i) => {
        if (!v || !first) return cells.push(v ? number(median(v.flat())) : "-", "", "");
        const c = judge(first, v, less);
        if (c.verdict === "slower") slower.add(name);
        speeds[i].push(c.speed);
        cells.push(number(c.new), percent(c.speed), { slower: "SLOWER", faster: "faster", same: "" }[c.verdict]);
      });
      const enough = of.filter(Boolean).map((v) => v.flat()).filter((v) => v.length > 2);
      rows.push([...cells, enough.length ? `± ${(Math.max(...enough.map(noise)) * 100).toFixed(1)} %` : ""]);
    }
    if (others.length) rows.push(["mean", "", "", ...speeds.flatMap((s) => ["", s.length ? percent(geomean(s)) : "-", ""]), ""]);
    // of the pods that every build has: the CPU time of one run of each, and the mean of their peaks
    for (const [label, unit, all, size, mean] of [["CPU time", "s", run.cpu, 1000], ["peak memory", "MiB", run.memory ?? {}, 1, true]]) {
      const pods = Object.values(all).filter((c) => c.category === category && run.builds.every((b) => c.values[b]));
      if (!pods.length) continue;
      const [first, ...more] = run.builds.map((b) => pods.reduce((a, c) => a + median(c.values[b].flat()), 0) / size / (mean ? pods.length : 1));
      rows.push([label, unit, number(first), ...more.flatMap((x) => [number(x), percent(first / x), ""]), ""]);
    }
  }
  const failed = run.failed.map((f) => `FAILED  ${f.pod}, ${f.build}`);
  const text = [...from.map(head), ...(apart.length ? [`Not measured in turns, so small differences can come from the computer: ${apart.join(", ")}`] : []),
    `Medians. ${others.length ? `Speed against ${base}: + is better, so less time and less memory too` : "Of ms, s and MiB, less is better"}`, "", table(rows), ...new Set(failed)].join("\n");
  return { text, slower: [...slower] };
}
