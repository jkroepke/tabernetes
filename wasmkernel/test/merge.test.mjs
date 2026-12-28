// The layers of an image as the kernel merges them (fs/tabfs, with the index of host/tabfs.mjs), against a
// model of what containerd makes of the same tar files: random layers with whiteouts, opaque directories,
// directories without an entry of their own, and files with several names. Skipped without its files:
//   INIT     the init of tabernetes
//   IMAGES   directory with the images of test/pull.sh (nginx: its find prints the trees)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { layerIndex } from "../host/tabfs.mjs";
import { loadImage, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";
import { kernel as loadKernel } from "./smp.mjs";

const env = process.env;
const skip = ["INIT", "IMAGES"].filter((n) => !env[n]).map((n) => n + " is not set").join(", ") || false;
const CASES = Number(env.MERGE_CASES ?? 150), SEED = Number(env.MERGE_SEED ?? 1);

let state = SEED;
const rnd = (n) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor(state / 2 ** 32 * n); };

// ---- the model: one layer after the other goes into a directory ----

const directory = (attributes = { mode: 0o755, uid: 0, gid: 0, mtime: 0 }) => ({ type: "d", ...attributes, names: new Map(), layer: -1 });
const split = (p) => p.split("/").filter(Boolean);
const find = (root, p) => split(p).reduce((d, name) => d?.names?.get(name), root);

// what is in a directory and not from this layer goes
function empty(dir, layer) {
  for (const [name, e] of dir.names) {
    if (e.layer !== layer) dir.names.delete(name);
    else if (e.type === "d") empty(e, layer);
  }
}

function apply(root, entries, layer) {
  let inode = layer * 1000;
  // the directory of an entry: it is made when it is missing, and now it is one of this layer too
  const parent = (parts) => parts.reduce((d, name) => {
    let e = d.names.get(name);
    if (e?.type !== "d") d.names.set(name, e = directory());
    e.layer = layer;
    return e;
  }, root);
  for (const [name, type, mode, uid, gid, mtime, size, , target] of entries) {
    const parts = split(name), last = parts.pop(), dir = parent(parts), attributes = { mode, uid, gid, mtime };
    if (last === ".wh..wh..opq") { empty(dir, layer); continue; }
    if (last.startsWith(".wh.")) {
      const e = dir.names.get(last.slice(4));
      if (e?.layer !== layer) dir.names.delete(last.slice(4));
      else if (e.type === "d") empty(e, layer);
      continue;
    }
    let e = { "0": { type: "f", ...attributes, size, inode: inode++ }, "2": { type: "l", ...attributes, target }, "1": find(root, target) }[type];
    if (type === "5") e = dir.names.get(last)?.type === "d" ? Object.assign(dir.names.get(last), attributes) : directory(attributes);
    e.layer = layer;
    dir.names.set(last, e);
  }
}

function* walk(dir, at = "") {
  for (const [name, e] of dir.names) { yield [at + name, e]; if (e.type === "d") yield* walk(e, `${at}${name}/`); }
}

// ---- a layer that changes the tree so far, as a builder writes it ----

function randomLayer(root) {
  const out = [], done = new Set(), files = new Set();
  const anywhere = (suffix = "") => Array.from({ length: 1 + rnd(3) }, () => "abcd"[rnd(4)] + suffix).join("/");
  const attributes = () => [0o600 + rnd(0o200), rnd(5), rnd(5), 1000 + rnd(1000)];
  const add = (name, type, size = 0, target = "") => out.push([name, type, ...attributes(), size, 0, target]);
  const under = (p) => split(p).map((_, i, parts) => parts.slice(0, i).join("/")).filter(Boolean);
  // free: this layer has nothing at the path, above it or below it that is in the way
  const free = (p) => !done.has(p) && !under(p).some((d) => files.has(d)) && ![...done].some((x) => x.startsWith(p + "/"));
  // the entries of the directories above, of which some builders leave out a few
  const above = (p) => {
    if (under(p).some((d) => !done.has(d) && (find(root, d)?.type ?? "d") !== "d")) return false;
    for (const d of under(p)) if (!done.has(d)) { done.add(d); if (rnd(4) || !find(root, d)) add(d + "/", "5"); }
    return true;
  };
  const existing = (type) => { const all = [...walk(root)].filter(([p, e]) => free(p) && (!type || e.type === type)); return all.length ? all[rnd(all.length)][0] : ""; };
  for (let i = 1 + rnd(5); i > 0; i--) {
    const kind = rnd(8), p = kind < 3 ? existing() : kind === 3 ? existing("d") : anywhere();
    if (!p || !free(p) || !above(p)) continue;
    done.add(p);
    if (kind < 3) {
      add([...split(p).slice(0, -1), ".wh." + split(p).at(-1)].join("/"), "0");
      if (rnd(3)) files.add(p);
      else { // rm -r p && mkdir p in one step
        add(p + "/", "5");
        if (rnd(2)) { add(p + "/new", "0", 1 + rnd(9)); done.add(p + "/new"); files.add(p + "/new"); }
      }
    } else if (kind === 3) {
      add(p + "/", "5");
      add(p + "/.wh..wh..opq", "0");
    } else if (kind === 4) add(p + "/", "5");
    else if (kind === 5) { add(p, "2", 0, `t${rnd(9)}`); files.add(p); }
    else {
      add(p, "0", 1 + rnd(9)); files.add(p);
      for (let n = rnd(3); n > 0; n--) { const q = anywhere("h"); if (free(q) && above(q)) { add(q, "1", 0, p); done.add(q); files.add(q); } }
    }
  }
  // some builders write the whiteouts first
  const whiteout = (e) => /\.wh\.(?!\.wh)/.test(e[0]);
  return rnd(2) ? out : [...out.filter(whiteout), ...out.filter((e) => !whiteout(e))];
}

test("tabfs: random layers", { skip, timeout: 120000 }, async () => {
  const cases = Array.from({ length: CASES }, () => {
    const root = directory(), layers = [];
    for (let i = 0, n = 1 + rnd(5); i < n; i++) { layers.push(randomLayer(root)); apply(root, layers[i], i); }
    return { root, layers };
  });
  // twice: the link count of a directory is 1 until somebody looks into it
  const conf = podConfig({ args: ["/bin/sh", "-c", `for i in $(seq ${CASES}); do echo CASE $i; cd /m$i; find . > /dev/null; find . -mindepth 1 -printf '%P %y %m %U %G %T@ %s %n %i %l\\n'; done; echo END`], env: [PATH] });
  conf.fs = cases.map((_, i) => ({ path: `/m${i + 1}`, options: `index=${i + 1}` }));
  const mounts = tabfsRoot(loadImage(path.join(env.IMAGES, "nginx"), {}), podFiles(conf));
  for (const { layers } of cases) mounts.mounts.push(layers.map((l) => ({ index: layerIndex(l), blob: { data: new Uint8Array(16) } })).reverse());
  const pod = await startPod({ kernel: await loadKernel(), init: fs.readFileSync(env.INIT), memory: 192 << 20, cmdline: "console=hvc0 loglevel=4", tabfs: mounts });
  await pod.go();
  await pod.wait("exit", (l) => l.startsWith("exit ") || l.startsWith("halt "), 110000);
  const out = pod.console().replaceAll("\r", "");
  pod.vm.halt();
  assert.match(out, /^END$/m, out.slice(-2000));
  assert.doesNotMatch(out, /WARNING|BUG:|Call Trace/, out.slice(-3000));

  // not compared: the link count of a file, which also has the names that an upper layer hides, as in overlayfs
  const wrong = [];
  for (const [i, text] of out.split(/^CASE \d+\n/m).slice(1).entries()) {
    const { root, layers } = cases[i], all = [...walk(root)], inodes = new Map();
    const names = Map.groupBy(all, ([, e]) => e.inode);
    const got = text.split("\n").filter((l) => l && l !== "END").map((l) => {
      const [p, type, mode, uid, gid, mtime, size, links, inode, target] = l.split(" ");
      if (type === "f") inodes.set(p, inode);
      return [p, type, type === "l" ? "" : mode, uid, gid, parseInt(mtime, 10), type === "f" ? size : "", type === "d" ? links : "", target].join(" ");
    });
    const want = all.map(([p, e]) => [p, e.type, e.type === "l" ? "" : e.mode.toString(8), e.uid, e.gid, e.mtime, e.size ?? "",
      e.type === "d" ? 2 + [...e.names.values()].filter((x) => x.type === "d").length : "", e.target ?? ""].join(" "));
    const extra = got.filter((l) => !want.includes(l)), missing = want.filter((l) => !got.includes(l));
    for (const [inode, list] of names) if (inode !== undefined && new Set(list.map(([p]) => inodes.get(p))).size !== 1) missing.push(`one inode for ${list.map(([p]) => p)}`);
    if (extra.length || missing.length) wrong.push({ case: i + 1, layers: layers.map((l) => l.map((e) => e[0] + (e[8] && ` -> ${e[8]}`))), extra, missing });
  }
  assert.equal(wrong.length, 0, `${wrong.length} of ${CASES} are wrong, the first: ${JSON.stringify(wrong[0], null, 1)}`);
});
