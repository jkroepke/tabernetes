// A pod on the wasm kernel, as the tests and the benchmarks start it: the image over 9p, the
// init of tabernetes (vm/init) in the initramfs, the network of fetch_network.js of v86.
// No Node.js API in here: it also runs in a worker of a browser (test/browser).
import { p9 } from "../host/p9.mjs";
import { net } from "../host/net.mjs";
import { podline } from "../host/podline.mjs";
import { blk } from "../host/blk.mjs";
import { tabfs, layerIndex, filesIndex } from "../host/tabfs.mjs";
import { cpio } from "../host/cpio.mjs";
import { Tree, LayerStorage, modes } from "../../web/src/rootfs.js";

export const IP = "192.168.86.100", GATEWAY = "192.168.86.1";
export const PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** the config of a pod with one container for init (/.tabernetes/config.json) */
export function podConfig(c) {
  const one = { args: c.args, env: c.env ?? [PATH], cwd: c.cwd ?? "/", user: c.user ?? "", stdin: false, stdinOnce: false, tty: false };
  return { ...one, hostname: "pod", ip: IP, gateway: GATEWAY, containers: [{ name: "c", root: "/", ...one, console: true }], start: ["0"] };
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
 * @param {Function} o.boot of host/kernel.mjs (arm64) or host/kernel-i386.mjs
 * @param {object} o.kernel the modules for boot: {cpu, vmlinux} or {v86, vmlinux}
 * @param {Uint8Array} o.init vm/init of tabernetes, for the architecture of the image
 * @param {object} o.lib FS, Virtio9p and FetchNetworkAdapter of v86 (host/v86.mjs)
 * @param {object} [o.fs] FS of v86 with the root file system of the pod (mounted as "overlay")
 * @param {object} [o.tabfs] instead of o.fs: {mounts} for host/tabfs.mjs (tabfsRoot), the root as tabfs
 * @param {object} [o.root] instead of o.fs: {devices} for host/blk.mjs, the root as erofs (test/erofs-root.mjs)
 * @param {number} [o.memory]
 * @param {(text: string) => void} [o.log] console output
 * @param {string} [o.cmdline]
 * @param {number} [o.mtu]
 * @returns the pod: {vm, adapter, control: lines of init, times: {ready, started}, stats, go(), wait(pred), get(port, path)}
 */
export async function startPod(o) {
  const lines = [], waiting = [];
  let con = "";
  const stats = { p9: {}, net: {}, blk: {}, tabfs: {} };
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
  const network = net({ adapter: (bus, config) => new o.lib.FetchNetworkAdapter(bus, config), ip: IP, gateway: GATEWAY, mtu: o.mtu, stats: stats.net });
  const dec = new TextDecoder();
  const tabfsDevice = o.tabfs ? tabfs({ ...o.tabfs, stats: stats.tabfs }) : null;
  const t0 = performance.now();
  const vm = await o.boot({
    ...o.kernel, memory: o.memory ?? 256 << 20,
    // /dev/console: the wasm kernel has no built-in initramfs that brings it, and init needs
    // its standard files open before it opens anything else
    initrd: cpio([{ name: "dev", dir: true }, { name: "dev/console", dev: [5, 1] }, { name: "newroot", dir: true },
      { name: "init", mode: 0o755, data: o.init }]),
    cmdline: o.cmdline ?? "console=hvc0 quiet loglevel=3",
    write: (bytes) => { const text = dec.decode(bytes); con += text; o.log?.(text); },
    devices: [p9({ Virtio9p: o.lib.Virtio9p, mounts: o.fs ? { overlay: o.fs } : {}, stats: stats.p9 }), network, line,
      ...(o.root ? [blk(o.root.devices, stats.blk)] : []), ...(tabfsDevice ? [tabfsDevice] : [])],
  });
  const times = { boot: performance.now() - t0 };
  vm.done.then((how) => { lines.push(`halt ${how}`); for (const w of waiting.splice(0)) w(); }, (e) => { lines.push(`halt ${e?.stack ?? e}`); for (const w of waiting.splice(0)) w(); });
  const failed = (l) => l.startsWith("fail ") || l.startsWith("halt ");
  const check = (l) => { if (failed(l)) throw new Error(`${l}; console: ${con.slice(-2000)}`); return l; };
  check(await wait("ready", (l) => l === "ready" || failed(l)));
  times.ready = performance.now() - t0;
  const pod = {
    vm, adapter: network.adapter, control: lines, times, stats, wait, line, tabfs: tabfsDevice,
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
        const c = network.adapter.connect(port);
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
 * The root file system of a pod with one container: the tree of the image with extra files.
 * @param image {indexes: [[id, entries of the tar index]], layers: Map(id -> {read, readInto})}, as loadImage of image.mjs makes it
 * @param {Record<string, string|Uint8Array>} [extra] path -> content
 */
export function rootTree(image, extra = {}) {
  const tree = new Tree();
  for (const [id, entries] of image.indexes) { tree.addLayer(id, entries); tree.layer++; }
  const now = Math.floor(Date.now() / 1000), mem = new Map(), enc = new TextEncoder();
  for (const [p, d] of Object.entries(extra)) {
    const data = typeof d === "string" ? enc.encode(d) : d, key = `mem:${mem.size}`;
    mem.set(key, data);
    tree.set(p, { uid: 0, gid: 0, mtime: now, mode: modes.S_IFREG | (p.endsWith("/init") ? 0o755 : 0o644), size: data.length, key });
  }
  for (const d of ["dev", "proc", "sys", "tmp"]) if (!tree.files.has(d)) tree.set(d, { uid: 0, gid: 0, mtime: now, mode: modes.S_IFDIR | 0o1777 });
  return { tree, storage: new LayerStorage(image.layers, mem) };
}

/**
 * The same root for tabfs (host/tabfs.mjs): the indexes of the layers, made once per image and kept
 * with it (as the page keeps them beside the layers), and the files of the pod as the top layer.
 * @returns {{mounts: Array}} for o.tabfs of startPod
 */
export function tabfsRoot(image, extra = {}, size = 0) {
  image.tabfs ??= image.indexes.map(([id, entries]) => ({ index: layerIndex(entries), blob: image.layers.get(id) })).reverse();
  const now = Math.floor(Date.now() / 1000), files = {};
  for (const [p, data] of Object.entries(extra)) files[p] = { mode: modes.S_IFREG | (p.endsWith("/init") ? 0o755 : 0o644), mtime: now, data };
  for (const d of ["dev", "proc", "sys", "tmp"]) files[d] = { mode: modes.S_IFDIR | 0o1777, mtime: now, implicit: true };
  return { mounts: [[filesIndex(files, size), ...image.tabfs]] };
}
