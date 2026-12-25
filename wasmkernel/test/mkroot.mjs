#!/usr/bin/env node
// An initramfs from the tar of a root file system, with an init script and extra files.
//   mkroot.mjs <root.tar[.gz]> <out.cpio> <init script file> [name=file ...]
import fs from "node:fs";
import { cpio } from "../host/cpio.mjs";
import { tarRoot } from "./tarroot.mjs";

const [tar, out, initFile, ...extra] = process.argv.slice(2);
const entries = tarRoot(tar).filter((e) => e.name !== "init" && e.name !== "dev/console" && e.name !== "dev/null");
const have = new Set(entries.map((e) => e.name));
for (const d of ["dev", "proc", "sys", "tmp"]) if (!have.has(d)) entries.push({ name: d, dir: true });
entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
entries.push({ name: "dev/console", dev: [5, 1] }, { name: "dev/null", dev: [1, 3], mode: 0o666 },
  { name: "init", mode: 0o755, data: fs.readFileSync(initFile) },
  ...extra.map((e) => { const [name, file] = e.split("="); return { name, mode: 0o755, data: fs.readFileSync(file) }; }));
fs.writeFileSync(out, cpio(entries));
