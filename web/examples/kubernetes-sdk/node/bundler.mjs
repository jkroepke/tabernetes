// The settings for the bundler: which modules of Node.js and packages the files of this
// directory stand for. build.mjs (esbuild) and vite.config.js use it.
import path from "node:path";

const own = (file) => path.join(import.meta.dirname, file);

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

export const alias = Object.fromEntries([
  ...Object.entries(used).map(([name, file]) => [name, own(file)]),
  ...unused.map((name) => [name, own("unused.cjs")]),
]);
// the module with the globals of Node.js, and their names
export const globals = own("globals.js");
export const inject = Object.fromEntries(["Buffer", "process", "setTimeout"].map((name) => [name, [globals, name]]));
