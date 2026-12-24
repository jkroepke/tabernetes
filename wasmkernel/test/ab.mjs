#!/usr/bin/env node
// Alternating runs of pod-bench.mjs with different environments, each run a new process, and
// the medians of what the runs printed.
//   ab.mjs <repetitions> <workload> <rounds> <name>[:KEY=value[,KEY=value...]] ...
// Example: ab.mjs 5 nginx 4 9p erofs:MOUNT=erofs,INIT=/tmp/init-erofs
import { spawnSync } from "node:child_process";
import path from "node:path";

const [reps, workload, rounds, ...variants] = process.argv.slice(2);
const runs = new Map(variants.map((v) => [v.split(":")[0], []]));
for (let i = 0; i < Number(reps); i++) {
  for (const v of variants) {
    const [name, ...rest] = v.split(":");
    const env = { ...process.env };
    for (const kv of rest.join(":").split(",").filter(Boolean)) { const at = kv.indexOf("="); env[kv.slice(0, at)] = kv.slice(at + 1); }
    const r = spawnSync(process.execPath, ["--expose-gc", path.join(import.meta.dirname, "pod-bench.mjs"), workload, rounds], { env, encoding: "utf8", maxBuffer: 1 << 26 });
    const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
    if (!line) { console.error(`${name}: failed\n${r.stdout.slice(-2000)}\n${r.stderr.slice(-2000)}`); continue; }
    runs.get(name).push(JSON.parse(line.slice(7)));
  }
}
const median = (a) => { a = a.filter((v) => typeof v === "number").sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : NaN; };
const keys = ["ready", "started", "done", "total", "cpu", "pcpu", "p9", "p9ms", "blk", "blkms", "reads", "readms", "switches"];
const row = (name, what, rs) => console.log(`${name.padEnd(12)} ${what.padEnd(6)} ` + keys.map((k) => `${k} ${median(rs.map((r) => r?.[k])).toFixed(k.endsWith("ms") ? 1 : 0)}`).join("  "));
for (const [name, rs] of runs) {
  row(name, "first", rs.map((r) => r.first));
  if (rs[0]?.later) row(name, "later", rs.map((r) => r.later));
}
