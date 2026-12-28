// Runs one pod of tests.mjs with one build: in the real page of tabernetes in a browser, or in Node.js.
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
export const work = path.join(root, ".build/bench");
const cache = path.join(work, "registry");
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const exists = (...p) => fs.existsSync(path.join(...p));

// --- the builds ---

/** the tag of the newest release */
export async function latest() {
  const r = await fetch("https://github.com/jkroepke/tabernetes/releases/latest", { redirect: "manual" });
  const tag = r.headers.get("location")?.split("/").pop();
  if (!tag) throw new Error(`GitHub does not say which release is the last one (${r.status})`);
  return tag;
}

const release = /^v\d+\.\d+\.\d+$/;
const describe = (dir, ...what) => execFileSync("git", ["-C", dir, "describe", "--tags", "--always", ...what], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commitOf = (dir, what) => { try { return execFileSync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", "--end-of-options", `${what}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return undefined; } };
// what the browser gets, without the licenses
function content(dist) {
  const files = fs.readdirSync(dist, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name)).sort();
  return sha(files.map((f) => `${path.relative(dist, f)} ${sha(fs.readFileSync(f))}\n`).join("")).slice(0, 8);
}

/**
 * The name of a build, and its commit if it has one, without getting it: results are kept with them.
 * @param {string} what as for `build`, or a revision of this checkout
 * @returns {{name: string, commit?: string}}
 */
export function who(what) {
  if (release.test(what)) return { name: what, commit: commitOf(root, `refs/tags/${what}`) };
  const dir = path.resolve(what);
  if (exists(dir, "dist/tabernetes.js")) {
    const name = describe(dir, "--dirty");
    // with changes, only the files themselves say which build it is
    return name.endsWith("-dirty") ? { name: `${name}-${content(path.join(dir, "dist"))}` } : { name, commit: commitOf(dir, "HEAD") };
  }
  if (exists(dir, "tabernetes.js")) return { name: `${path.basename(dir)}-${content(dir)}` };
  const commit = commitOf(root, what);
  if (!commit) throw new Error(`${what} is no release (v1.2.3), no checkout with a dist/, no unpacked tabernetes.tar.gz and no revision`);
  return { name: describe(root, commit), commit };
}

/**
 * @param {string} what the tag of a release, a checkout with its dist/, or an unpacked bundle
 * @returns {Promise<{name: string, commit?: string, dist: string, source?: string}>} source: the checkout, which only Node.js needs
 */
export async function build(what) {
  const b = who(what);
  if (!release.test(what)) {
    const dir = path.resolve(what);
    if (exists(dir, "dist/tabernetes.js")) return { ...b, dist: path.join(dir, "dist"), source: dir };
    if (exists(dir, "tabernetes.js")) return { ...b, dist: dir };
    // a revision: this checkout can be it
    if (exists(root, "dist/tabernetes.js") && who(root).commit === b.commit) return { ...b, dist: path.join(root, "dist"), source: root };
    throw new Error(`no build of ${what}: check it out, and then mise run build && mise run bench run .`);
  }
  const dir = path.join(work, "builds", what);
  if (!exists(dir, "dist/tabernetes.js")) {
    const url = `https://github.com/jkroepke/tabernetes/releases/download/${what}/tabernetes.tar.gz`;
    console.log(`getting ${what}`);
    const [tar, sum] = await Promise.all([url, `${url}.sha256`].map(async (u) => {
      const r = await fetch(u);
      if (!r.ok) throw new Error(`${u}: ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    }));
    if (sha(tar) !== sum.toString().split(" ")[0]) throw new Error(`${url} has another checksum than its .sha256`);
    fs.mkdirSync(path.join(dir, "part"), { recursive: true });
    execFileSync("tar", ["-xzf", "-", "-C", path.join(dir, "part")], { input: tar });
    fs.renameSync(path.join(dir, "part"), path.join(dir, "dist"));
  }
  return { ...b, dist: path.join(dir, "dist"), source: path.join(dir, "source"), tag: what };
}

// the JavaScript around the VM is only bundled for browsers, so Node.js takes that of the tag
function source(b) {
  if (!b.source) throw new Error(`${b.name} is only a bundle: Node.js needs a release or a checkout`);
  if (b.tag && !exists(b.source, "vm")) {
    if (!git("tag", "--list", b.tag)) git("fetch", "--quiet", "--depth", "1", "origin", `refs/tags/${b.tag}:refs/tags/${b.tag}`);
    // the name of vm/ until v2.4.0
    const vm = ["vm", "wasmkernel"].find((dir) => git("ls-tree", b.tag, `${dir}/test/pod.mjs`));
    if (!vm) throw new Error(`Node.js cannot run ${b.tag}: it is too old`);
    fs.mkdirSync(b.source, { recursive: true });
    execFileSync("tar", ["-x", "-C", b.source], { input: execFileSync("git", ["-C", root, "archive", b.tag, vm], { maxBuffer: 1 << 28 }) });
    if (vm !== "vm") fs.renameSync(path.join(b.source, vm), path.join(b.source, "vm"));
  }
  return b.source;
}

// --- the images ---

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

const oci = "application/vnd.oci.image";
const digest = (b) => ({ digest: `sha256:${sha(b)}`, size: Buffer.byteLength(b) });

// into the cache, as `upstream` of page.mjs writes it
function put(repo, kind, ref, type, data) {
  const file = path.join(cache, encodeURIComponent(`library/${repo}:${kind}:${ref}`));
  fs.writeFileSync(file, data);
  fs.writeFileSync(`${file}.json`, JSON.stringify({ type, digest: digest(data).digest }));
}

// what the image of WordPress has below ours
async function base(repo, tag) {
  const get = async (what, sum) => {
    const r = await fetch(`https://mirror.gcr.io/v2/library/${repo}/${what}`, { headers: { accept: `${oci}.index.v1+json, ${oci}.manifest.v1+json` } });
    if (!r.ok) throw new Error(`${repo}:${tag}: ${what}: ${r.status}`);
    const data = Buffer.from(await r.arrayBuffer());
    if (sum && digest(data).digest !== sum) throw new Error(`${repo}:${tag}: ${what} has another checksum`);
    return data;
  };
  const index = JSON.parse(await get(`manifests/${tag}`)), { digest: d } = index.manifests.find((m) => m.platform.architecture === "arm64");
  const { config, layers } = JSON.parse(await get(`manifests/${d}`, d));
  const [conf, ...blobs] = await Promise.all([config, ...layers].map((l) => get(`blobs/${l.digest}`, l.digest)));
  return { config: JSON.parse(conf), layers: layers.map((l, i) => ({ ...l, data: blobs[i] })) };
}

// an image of these layers and one more
function assemble(repo, { config, layers }, layer) {
  config.rootfs = { type: "layers", diff_ids: [...config.rootfs.diff_ids, digest(zlib.gunzipSync(layer)).digest] };
  delete config.history;
  const conf = JSON.stringify(config), all = [...layers, { mediaType: `${oci}.layer.v1.tar+gzip`, ...digest(layer), data: layer }];
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType: `${oci}.manifest.v1+json`, config: { mediaType: `${oci}.config.v1+json`, ...digest(conf) }, layers: all.map(({ data: _, ...l }) => l) });
  for (const blob of [conf, ...all.map((l) => l.data)]) put(repo, "blobs", digest(blob).digest, "application/octet-stream", blob);
  for (const ref of [digest(manifest).digest, "1"]) put(repo, "manifests", ref, `${oci}.manifest.v1+json`, manifest);
}

/** builds the images of bench/image, once, and puts them into the cache of e2e/page.mjs. sum: another one for other images */
export async function images() {
  const inputs = ["bench/image/Dockerfile", "bench/image/install.php", "bench/image/wp-config.php", "vm/test/user/Hello.java", "vm/cpu/test/loops.c"].map((f) => fs.readFileSync(path.join(root, f)));
  const out = path.join(work, "image"), sum = sha(Buffer.concat(inputs)), is = (file) => exists(file) && fs.readFileSync(file, "utf8") === sum;
  const read = (f) => fs.readFileSync(path.join(out, f));
  if (!is(path.join(out, ".sum"))) {
    console.log("building the images of the benchmarks (once, some minutes)");
    execFileSync("docker", ["build", "--output", `type=local,dest=${out}`, "-f", "bench/image/Dockerfile", "."], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
    fs.writeFileSync(path.join(out, ".sum"), sum);
  }
  if (!is(path.join(cache, ".sum"))) {
    fs.mkdirSync(cache, { recursive: true });
    const debian = { architecture: "arm64", os: "linux", config: { Cmd: ["bash"], Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"] }, rootfs: { diff_ids: [] } };
    assemble("tabernetes-bench", { config: debian, layers: [] }, read("layer.tar.gz"));
    const [, repo, tag] = inputs[0].toString().match(/^ARG WORDPRESS_IMAGE=\S*\/(\w+):(\S+)$/m);
    assemble("tabernetes-bench-wordpress", await base(repo, tag), read("wordpress.tar.gz"));
    fs.writeFileSync(path.join(cache, ".sum"), sum);
  }
  return { hello: read("Hello.class"), sum };
}

// an image as vm/test/pull.sh keeps it, from the registry of the page
async function unpacked(name, registry) {
  const dir = path.join(work, "images", name.replace(/[/:]/g, "_"));
  const [repo, tag] = name.split(":"), get = async (what) => {
    const r = await fetch(`${registry}/v2/${repo.includes("/") ? repo : `library/${repo}`}/${what}`);
    if (!r.ok) throw new Error(`${name}: ${what}: ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };
  let manifest = await get(`manifests/${tag}`);
  const one = JSON.parse(manifest).manifests?.find((m) => m.platform?.architecture === "arm64" && m.platform.os === "linux");
  if (one) manifest = await get(`manifests/${one.digest}`);
  if (exists(dir, "manifest.json") && fs.readFileSync(path.join(dir, "manifest.json")).equals(manifest)) return dir;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const { config, layers } = JSON.parse(manifest);
  fs.writeFileSync(path.join(dir, "config.json"), await get(`blobs/${config.digest}`));
  for (const l of layers) fs.writeFileSync(path.join(dir, `${l.digest.replace("sha256:", "")}.tar`), zlib.gunzipSync(await get(`blobs/${l.digest}`)));
  fs.writeFileSync(path.join(dir, "manifest.json"), manifest);
  return dir;
}

// --- where it runs ---

const programs = {
  chrome: { env: "CHROME", darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"], linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"], win32: ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"] },
  firefox: { env: "FIREFOX", darwin: ["/Applications/Firefox.app/Contents/MacOS/firefox"], linux: ["/usr/bin/firefox"], win32: ["C:\\Program Files\\Mozilla Firefox\\firefox.exe"] },
};
export const places = ["node", "chrome", "firefox", "safari", "webkitgtk"];

const started = [];
/** stops what runs beside the benchmarks */
export function stop() { for (const s of started.splice(0)) s(); }
function start(command, args, env) {
  const p = spawn(command, args, { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ...env } });
  started.push(() => p.kill());
  return p;
}
async function answers(url, what) {
  for (let i = 0; i < 300; i++) {
    if (await fetch(url).then(() => true, () => false)) return;
    await sleep(100);
  }
  throw new Error(`${what} does not answer at ${url}`);
}

const free = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const served = new Map();
// createCluster has the options of page.mjs since the release after v2.5.0. The older ones take data-* attributes
const query = (b) => (b.tag && b.tag.localeCompare("v2.5.0", "en", { numeric: true }) <= 0 ? "data" : undefined);
// a page of a build. A pod with several CPUs needs one that is cross-origin isolated
async function page(b, isolated = false) {
  const key = `${b.dist} ${isolated}`;
  if (!served.has(key)) {
    const port = await free(), url = `http://127.0.0.1:${port}`;
    start(process.execPath, [path.join(root, "e2e/page.mjs")], { DIST: b.dist, PORT: port, CACHE: cache, NPM: path.join(work, "none"), ...(isolated && { ISOLATED: "1" }) });
    served.set(key, url);
    await answers(url, "e2e/page.mjs");
  }
  return served.get(key);
}

/**
 * run() resolves with null if this place cannot run the pod at all.
 * @param {string} name one of places
 * @returns {Promise<{name: string, version: string, check(b: object): void, run(b: object, pod: object): Promise<{ms: number | number[], cpu?: number, memory?: number, console: string, cold?: boolean} | null>, rest(): Promise<void>}>}
 *   ms: one for each step; cold: the values are worse than those of the next runs; memory: the peak of all processes in MiB; check: throws if a build cannot run there; rest: after the last round of a pod
 */
export async function place(name) {
  if (name === "node") {
    if (!WebAssembly.Suspending) throw new Error(`Node.js ${process.versions.node} is too old for pods, take the one of mise.toml`);
    return { name, version: `Node.js ${process.versions.node}`, check: source, run: inNode, rest: async () => {} };
  }
  const env = {};
  if (programs[name]) {
    const { env: variable, [process.platform]: known = [] } = programs[name];
    env[variable] = process.env[variable] ?? known.find((p) => fs.existsSync(p));
    if (!env[variable]) throw new Error(`no ${name} found: set ${variable} to its program`);
  } else {
    const at = String(await free());
    env.WEBDRIVER = `http://127.0.0.1:${at}`;
    if (name === "safari") {
      if (process.platform !== "darwin") throw new Error("Safari runs on macOS only. webkitgtk has the same engine on Linux");
      start("safaridriver", ["--port", at]);
    } else webkitgtk(at, env);
    await answers(`${env.WEBDRIVER}/status`, name === "safari" ? "safaridriver" : "WebKitWebDriver");
  }
  return inBrowser(name, env);
}

function webkitgtk(at, env) {
  if (process.platform !== "linux") throw new Error("webkitgtk needs Linux");
  execFileSync("docker", ["build", "--quiet", "-t", "tabernetes-bench-webkitgtk", path.join(root, "bench/webkitgtk")], { stdio: ["ignore", "ignore", "inherit"] });
  const id = execFileSync("docker", ["run", "--rm", "--detach", "--network", "host", "--shm-size", "2g", "tabernetes-bench-webkitgtk", at], { encoding: "utf8" }).trim();
  started.push(() => execFileSync("docker", ["kill", id], { stdio: "ignore" }));
  env.WEBDRIVER_CAPS = JSON.stringify({ "webkitgtk:browserOptions": { binary: "/usr/local/bin/MiniBrowser", args: ["--automation"] } });
}

async function inNode(b, pod) {
  if (!pod.steps) return inProcess(b, pod);
  const all = [];
  for (const step of Object.values(pod.steps)) all.push(await inProcess(b, step));
  return { ms: all.map((r) => r.ms), cpu: all.reduce((a, r) => a + r.cpu, 0), memory: Math.max(...all.map((r) => r.memory)), console: "" };
}
async function inProcess(b, pod) {
  const from = source(b), dir = await unpacked(pod.image, await page(b));
  const env = { ...process.env, VM_DIST: path.join(b.dist, "vm"), WASMKERNEL_DIST: path.join(b.dist, "vm"), AHEAD: "1", ...(pod.cpus && { CPUS: pod.cpus }) };
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(import.meta.dirname, "node.mjs"), from, JSON.stringify({ ...pod, dir })], { stdio: ["ignore", "pipe", "pipe"], env });
    let text = "", errors = "";
    p.stdout.on("data", (d) => { text += d; });
    p.stderr.on("data", (d) => { errors += d; });
    p.on("close", (code) => (code ? reject(new Error(errors.match(/^\w*Error: [^]*/m)?.[0].slice(0, 2000) ?? errors.slice(-2000))) : resolve(text)));
  });
  return JSON.parse(out);
}

async function inBrowser(name, env) {
  Object.assign(process.env, env);
  const { launch, openTab } = createRequire(import.meta.url)(path.join(root, "e2e/tab.cjs"));
  // Safari and WebKitGTK forget everything with the browser
  const profiles = env.WEBDRIVER ? null : new Map();
  const empty = await launch();
  const version = await empty.context.version?.() ?? `${name} ${(await empty.page.evaluate(() => navigator.userAgent)).match(/Version\/([\d.]+)/)?.[1]}`;
  await empty.close();

  const phase = (pod) => `kubectl get pod ${pod} -o jsonpath='{.status.phase}'`;
  const done = (pod) => `until p=$(${phase(pod)}); [ "$p" = Succeeded ] || [ "$p" = Failed ]; do sleep 0.02; done; [ "$p" = Succeeded ]`;
  const manifest = (id, pod) => JSON.stringify({
    apiVersion: "v1", kind: "Pod", metadata: { name: id },
    spec: { restartPolicy: "Never", terminationGracePeriodSeconds: 0, containers: [{ name: "c", image: pod.image, command: pod.command, resources: { limits: { memory: `${pod.memory}Mi`, ...(pod.cpus && { cpu: String(pod.cpus) }) } } }] },
  });
  const create = (id, pod) => `kubectl create -f - > /dev/null <<'END-OF-POD'\n${manifest(id, pod)}\nEND-OF-POD\n`;
  const ok = async (tab, command, ms) => {
    const r = await tab.sh(command, ms);
    if (r.code !== 0) throw new Error(`${command.slice(0, 200)}: ${r.code} ${r.out.slice(-1000)}`);
    return r.out;
  };
  /** pulls the image, so that no test measures it */
  async function pull(tab, image) {
    await ok(tab, `${create("pull", { image, command: ["sh", "-c", "true"], memory: 256 })}${done("pull")}; kubectl delete pod pull > /dev/null`, 300000);
  }
  // Memory of all processes of the browser in MiB, and the peak of it while something runs. Pages that processes share
  // count for each of them. Not on Windows, and not for a browser that a driver started
  function memory(tab) {
    const main = tab.context.process?.()?.pid;
    if (!main || process.platform === "win32") return Promise.resolve(0);
    return new Promise((resolve) => {
      execFile("ps", ["-A", "-o", "pid=,ppid=,rss="], { maxBuffer: 1 << 24 }, (error, text) => {
        const all = error ? [] : text.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number)), family = new Set([main]);
        for (let size = 0; size !== family.size;) {
          size = family.size;
          for (const [pid, parent] of all) if (family.has(parent)) family.add(pid);
        }
        resolve(all.reduce((a, [pid, , rss]) => a + (family.has(pid) ? rss / 1024 : 0), 0));
      });
    });
  }
  async function peak(tab, work) {
    let most = 0;
    const look = async () => { most = Math.max(most, await memory(tab)); }, timer = setInterval(look, 500);
    try {
      const result = await work();
      await look();
      return { result, most };
    } finally { clearInterval(timer); }
  }
  // CPU time of all processes of the browser in ms: only Chrome says it
  async function cpu(tab) {
    if (name !== "chrome") return undefined;
    const s = await tab.context.target().createCDPSession();
    const { processInfo } = await s.send("SystemInfo.getProcessInfo");
    await s.detach();
    return processInfo.reduce((a, p) => a + p.cpuTime * 1000, 0);
  }

  const tabs = new Map(); // those that are open, by the name of their build
  /** closes the tabs */
  async function rest() {
    for (const tab of tabs.values()) await tab.close();
    tabs.clear();
  }
  // Safari and WebKitGTK forget the images with the browser
  async function profile(b, url, wanted) {
    const id = `${url} ${b.name}`; // a build against itself has two
    if (!profiles.has(id)) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tabernetes-bench-"));
      started.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
      profiles.set(id, { dir, images: new Set() });
    }
    const { dir, images } = profiles.get(id), missing = wanted.filter((i) => !images.has(i));
    if (missing.length) {
      const tab = await openTab({ url, query: query(b), profile: dir });
      try {
        for (const i of missing) { await pull(tab, i); images.add(i); }
        await sleep(2500); // the cluster is saved a moment after a change
      } finally { await tab.close(); }
    }
    return dir;
  }
  async function open(b, pod) {
    const url = await page(b, pod.cpus > 1), wanted = [...new Set((pod.steps ? Object.values(pod.steps) : [pod]).map((p) => p.image))];
    // as somebody who comes back: the images are there, the browser is new
    const tab = await openTab({ url, query: query(b), profile: profiles && await profile(b, url, wanted) });
    tabs.set(b.name, tab);
    if (!profiles) for (const i of wanted) await pull(tab, i);
    // the browser before may have been closed before the cluster was saved without its last pod
    await ok(tab, "kubectl delete pod --all --ignore-not-found > /dev/null");
    if (pod.steps) await sleep(3000); // what the page does after its prompt
    return tab;
  }
  /** one pod, from its creation until it answers or is done */
  async function one(tab, pod) {
    const wait = pod.http ? `ip=; until [ -n "$ip" ]; do ip=$(kubectl get pod bench -o jsonpath='{.status.podIP}'); done; until wget -qO- $ip:${pod.http} > /dev/null 2>&1; do sleep 0.01; done` : done("bench");
    const r = await tab.page.evaluate(async (c) => {
      const start = performance.now();
      let out = "";
      const code = await globalThis.tabernetesTerminal.capture(c, (s) => { out += s; });
      return { ms: performance.now() - start, code, out };
    }, create("bench", pod) + wait);
    const text = await tab.sh("kubectl logs bench");
    await tab.sh("kubectl delete pod bench > /dev/null");
    if (r.code !== 0) throw new Error(`the pod failed: ${r.out}${text.out}`.slice(-2000));
    return { ms: r.ms, console: text.out };
  }

  return {
    name,
    version,
    check() {},
    async run(b, pod) {
      // A start needs a new browser: a second one in the same browser finds the compiled code of the first. What a running
      // pod does can be measured in a new pod of the same tab, which saves the start of the browser and of the cluster.
      // The first pod of a tab compiles for the others: in the later ones, Redis is up to 20 % faster.
      const cold = !tabs.has(b.name) && !pod.steps, tab = tabs.get(b.name) ?? await open(b, pod);
      try {
        // WebKitGTK has no SharedArrayBuffer, not even in an isolated page
        if (pod.cpus > 1 && !await tab.page.evaluate(() => typeof SharedArrayBuffer !== "undefined")) return null;
        const before = await cpu(tab), { result, most } = await peak(tab, async () => {
          if (!pod.steps) return one(tab, pod);
          const ms = [];
          for (const step of Object.values(pod.steps)) ms.push((await one(tab, step)).ms);
          return { ms, console: "" };
        });
        const used = await cpu(tab) - before;
        return { ...result, cpu: Number.isNaN(used) ? undefined : used, memory: most, cold };
      } finally { if (pod.steps) await rest(); }
    },
    rest,
  };
}
