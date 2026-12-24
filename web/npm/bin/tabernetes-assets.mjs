#!/usr/bin/env node
// tabernetes-assets <dir> copies the assets of the package (the binary, the
// workers, the VM) to <dir>, the directory that the page serves as the
// option assets of createCluster.
import { cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const dir = process.argv[2];
if (!dir || dir === "-h" || dir === "--help") {
  console.error("usage: tabernetes-assets <dir>\n\ncopies the assets of tabernetes to <dir>; serve it from the origin of the page");
  process.exit(dir ? 0 : 2);
}
const from = fileURLToPath(new URL("../assets/", import.meta.url));
const to = resolve(dir);
// Over the files of an older version: the names stay the same, the URLs
// of a new version differ by their ?v= (index.js).
await cp(from, to, { recursive: true, force: true });
console.log(`tabernetes: copied the assets to ${to}`);
