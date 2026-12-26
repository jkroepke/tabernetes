#!/usr/bin/env node
// tabernetes-assets <dir> copies the assets of the package (the binary, the
// workers, the VM) to <dir>, the directory that the page serves as the
// option assets of createCluster.
//
// tabernetes-assets --frames <dir> <origin>... writes the files for the other
// origin of the option frames. The origins are the ones of the pages that may
// use it.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const frames = args[0] === "--frames" && args.shift();
const [dir, ...parents] = args;
const usage = (code) => {
  console.error(`usage: tabernetes-assets <dir>
       tabernetes-assets --frames <dir> <origin of the page>...

copies the assets of tabernetes to <dir>; serve it from the origin of the page
--frames: only the files of the option frames; serve them from another origin`);
  process.exit(code);
};
if (dir === "-h" || dir === "--help") usage(0);
if (!dir || dir.startsWith("-") || Boolean(frames) !== parents.length > 0) usage(2);
const from = fileURLToPath(new URL("../assets/", import.meta.url));
const to = resolve(dir);
if (frames) {
  // new URL throws for what is no URL, and .origin leaves no quotes
  const origins = parents.map((p) => new URL(p).origin);
  await mkdir(to, { recursive: true });
  const html = await readFile(join(from, "proxy-frame.html"), "utf8");
  await writeFile(join(to, "proxy-frame.html"), html.replace('data-parents=""', `data-parents="${origins.join(" ")}"`));
  for (const f of ["proxy-frame.js", "proxy-sw.js"]) await cp(join(from, f), join(to, f));
  console.log(`tabernetes: wrote the files of the option frames to ${to}, for ${origins.join(" ")}`);
} else {
  // Over the files of an older version: the names stay the same, the URLs
  // of a new version differ by their ?v= (index.js).
  await cp(from, to, { recursive: true, force: true });
  console.log(`tabernetes: copied the assets to ${to}`);
}
