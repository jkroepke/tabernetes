// A pod on the wasm kernel, as the tests and the benchmarks start it: the image over tabfs, the
// init of tabernetes (wasmkernel/init) in the initramfs, and the network.
// No Node.js API in here: it also runs in a worker of a browser (test/browser).
import { boot } from "../host/kernel.mjs";
import { net } from "../host/net.mjs";
import { podline } from "../host/podline.mjs";
import { tabfs, layerIndex, filesIndex, modes } from "../host/tabfs.mjs";
import { cpio } from "../host/cpio.mjs";

export const IP = "192.168.86.100", GATEWAY = "192.168.86.1";
export const PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** the config of a pod with one container for init (/.tabernetes/config.json) */
export function podConfig(c) {
  const one = { args: c.args, env: c.env ?? [PATH], cwd: c.cwd ?? "/", user: c.user ?? "", stdin: false, stdinOnce: false, tty: false };
  return { ...one, hostname: c.hostname ?? "pod", ip: c.ip ?? IP, gateway: c.gateway ?? GATEWAY, containers: [{ name: "c", root: "/", ...one, console: true }], start: ["0"] };
}

/** what the page puts into the root of a pod beside the image */
export function podFiles(conf) {
  return {
    ".tabernetes/config.json": JSON.stringify(conf),
    "etc/hosts": `127.0.0.1\tlocalhost\n${IP}\tpod\n`,
    "etc/resolv.conf": `nameserver ${GATEWAY}\n`,
  };
}

/**
 * Boots the kernel to the point where init waits for the pod ("ready"), then starts the pod.
 * @param {object} o
 * @param {object} o.kernel the modules for boot of host/kernel.mjs: {cpu, vmlinux}
 * @param {Uint8Array} o.init the init of tabernetes
 * @param {object} o.tabfs the root file system: {mounts} for host/tabfs.mjs (tabfsRoot)
 * @param {number} [o.memory]
 * @param {number} [o.reserve] see boot of host/kernel.mjs
 * @param {(text: string) => void} [o.log] console output
 * @param {string} [o.cmdline]
 * @param {number} [o.mtu]
 * @param {string} [o.ip]
 * @param {string} [o.gateway]
 * @returns the pod: {vm, network, control: lines of init, times: {ready, started}, stats, go(), wait(pred), get(port, path)}
 */
export async function startPod(o) {
  const lines = [], waiting = [];
  let con = "";
  const stats = { net: {}, tabfs: {} };
  const line = podline((l) => {
    lines.push(l);
    for (const w of waiting.splice(0)) w();
  });
  const wait = async (what, pred, ms = 60000) => {
    const end = performance.now() + ms;
    for (;;) {
      const hit = lines.find(pred);
      if (hit !== undefined) return hit;
      const left = end - performance.now();
      if (left <= 0) throw new Error(`timeout: ${what}; init said: ${lines.join(" | ")}; console: ${con.slice(-2000)}`);
      await new Promise((resolve) => { waiting.push(resolve); setTimeout(resolve, Math.min(left, 1000)); });
    }
  };
  const card = net({ ip: o.ip ?? IP, gateway: o.gateway ?? GATEWAY, mtu: o.mtu, stats: stats.net }), { network } = card;
  const dec = new TextDecoder();
  const files = tabfs({ ...o.tabfs, stats: stats.tabfs });
  const t0 = performance.now();
  // the kernel of a node begins 48 MiB later in the memory, behind the room for four CPUs
  const more = o.kernel.smp ? 48 << 20 : 0;
  const vm = await boot({
    ...o.kernel, memory: (o.memory ?? 256 << 20) + more, reserve: o.reserve && o.reserve + more,
    // /dev/console: the wasm kernel has no built-in initramfs that brings it, and init needs
    // its standard files open before it opens anything else
    initrd: cpio([{ name: "dev", dir: true }, { name: "dev/console", dev: [5, 1] }, { name: "newroot", dir: true },
      { name: "init", mode: 0o755, data: o.init }]),
    cmdline: o.cmdline ?? "console=hvc0 quiet loglevel=3",
    write: (bytes) => { const text = dec.decode(bytes); con += text; o.log?.(text); },
    devices: [files, card, line],
  });
  const times = { boot: performance.now() - t0 };
  vm.done.then((how) => { lines.push(`halt ${how}`); for (const w of waiting.splice(0)) w(); }, (e) => { lines.push(`halt ${e?.stack ?? e}`); for (const w of waiting.splice(0)) w(); });
  const failed = (l) => l.startsWith("fail ") || l.startsWith("halt ");
  const check = (l) => { if (failed(l)) throw new Error(`${l}; console: ${con.slice(-2000)}`); return l; };
  check(await wait("ready", (l) => l === "ready" || failed(l)));
  times.ready = performance.now() - t0;
  const pod = {
    vm, network, control: lines, times, stats, wait, line, tabfs: files,
    console: () => con,
    /** "go": init mounts the root, sets up the network and starts the containers */
    async go() {
      const seed = new Uint8Array(32);
      crypto.getRandomValues(seed);
      const tg = performance.now();
      line.send(`go ${Date.now()} ${[...seed].map((b) => b.toString(16).padStart(2, "0")).join("")}`);
      check(await wait("started", (l) => l === "started 0" || l.startsWith("exit ") || l.startsWith("error ") || failed(l)));
      times.started = performance.now() - tg;
      times.go = tg;
    },
    /** one HTTP request to a port of the pod: the status line, or with body the whole answer; null if nothing listens */
    get(port = 80, path = "/", body = false, timeout = 500) {
      return new Promise((resolve) => {
        const c = network.connect(port);
        let got = "";
        c.on("connect", () => c.write(new TextEncoder().encode(`GET ${path} HTTP/1.0\r\nHost: x\r\n\r\n`)));
        c.on("data", (d) => { got += new TextDecoder().decode(d); if (!body && got.includes("\r\n\r\n")) { resolve(got.split("\r\n")[0]); c.close(); } });
        const fin = () => resolve(got ? (body ? got : got.split("\r\n")[0]) : null);
        c.on("close", fin);
        c.on("shutdown", fin);
        setTimeout(() => (body ? fin() : resolve(null)), body ? 20000 : timeout);
      });
    },
    /** waits until the port answers HTTP: the status line */
    async http(port = 80, ms = 60000) {
      const end = performance.now() + ms;
      for (;;) {
        const s = await pod.get(port);
        if (s && s.startsWith("HTTP/")) return s;
        if (performance.now() > end) throw new Error(`no HTTP on port ${port}; console: ${con.slice(-2000)}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
  return pod;
}

/**
 * The root file system of a pod with one container for host/tabfs.mjs: the indexes of the layers, made
 * once per image and kept with it (as the page keeps them beside the layers), and the files of the pod
 * as the top layer.
 * @param image {indexes: [[id, entries of the tar index]], layers: Map(id -> {read, readInto})}, as loadImage of image.mjs makes it
 * @param {Record<string, string|Uint8Array>} [extra] path -> content
 * @param {number} [size] of the file system for df
 * @returns {{mounts: Array}} for o.tabfs of startPod
 */
export function tabfsRoot(image, extra = {}, size = 0) {
  image.tabfs ??= image.indexes.map(([id, entries]) => ({ index: layerIndex(entries), blob: image.layers.get(id) })).reverse();
  const now = Math.floor(Date.now() / 1000), files = {};
  for (const [p, data] of Object.entries(extra)) files[p] = { mode: modes.S_IFREG | (/(^|\/)bin\/|\/init$/.test(p) ? 0o755 : 0o644), mtime: now, data };
  for (const d of ["dev", "proc", "sys", "tmp"]) files[d] = { mode: modes.S_IFDIR | 0o1777, mtime: now, implicit: true };
  return { mounts: [[filesIndex(files, size), ...image.tabfs]] };
}
