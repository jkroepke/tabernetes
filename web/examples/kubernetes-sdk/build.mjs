// Bundles main.js with the official Kubernetes client for the browser. The client is
// made for Node.js: node/ has what it needs of it. Another bundler can take the
// same files (resolve.alias of Vite and webpack, inject of esbuild).
//
// dist/ is the whole page then. TABERNETES=<dir> takes the package from there and
// not from node_modules (.build/npm of "mise run npm").
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const dir = import.meta.dirname;
const dist = path.join(dir, "dist");
const tabernetes = path.resolve(process.env.TABERNETES ?? path.join(dir, "node_modules/@jkroepke/tabernetes"));
const own = (file) => path.join(dir, "node", file);

// what the client uses in a page
const used = {
  undici: "undici.js",
  url: "url.js",
  "isomorphic-ws": "isomorphic-ws.js",
  "node:querystring": "querystring.js",
  "node:stream": "stream.js",
  "node:readline": "readline.js",
  "node:timers/promises": "timers.js",
};
// what it only loads: kubeconfig files, proxies, certificates, logins and cp
const unused = [
  "node:buffer", "node:child_process", "node:fs", "node:http", "node:https", "node:net", "node:path", "node:tls",
  "hpagent", "openid-client", "socks", "socks-proxy-agent", "stream-buffers", "tar-fs",
];

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(tabernetes, "assets"), path.join(dist, "tabernetes"), { recursive: true });
fs.copyFileSync(path.join(dir, "index.html"), path.join(dist, "index.html"));
await build({
  absWorkingDir: dir,
  entryPoints: ["main.js"],
  outdir: dist,
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  inject: [own("globals.js")],
  alias: Object.fromEntries([
    ["@jkroepke/tabernetes", tabernetes],
    ...Object.entries(used).map(([name, file]) => [name, own(file)]),
    ...unused.map((name) => [name, own("unused.cjs")]),
  ]),
});
