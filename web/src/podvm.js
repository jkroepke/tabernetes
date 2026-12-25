// The VM of a pod: Linux, compiled to WebAssembly (wasmkernel/). The kernel is a wasm module
// and no guest: it runs at full speed and boots in ~30 ms. Only the programs of the image,
// linux/arm64, run on an emulator (a64-cpu.wasm). There is no emulated PC: the kernel calls
// functions of the host (wasmkernel/host) for the console, the line of init, the network and
// the files of the pod.
import { boot } from "../../wasmkernel/host/kernel.mjs";
import { tabfs } from "../../wasmkernel/host/tabfs.mjs";
import { net } from "../../wasmkernel/host/net.mjs";
import { podline } from "../../wasmkernel/host/podline.mjs";
import { cpio } from "../../wasmkernel/host/cpio.mjs";

// The console is /dev/hvc0. The clock of the kernel is performance.now().
const CMDLINE = "console=hvc0 quiet loglevel=3";

/**
 * The initramfs: init, and /dev/console, which init needs open before anything else (the
 * kernel has no built-in initramfs that brings it).
 * @param {Uint8Array} init wasmkernel/init for linux/arm64
 */
function initramfs(init) {
  return cpio([{ name: "dev", dir: true }, { name: "dev/console", dev: [5, 1] }, { name: "newroot", dir: true },
    { name: "init", mode: 0o755, data: init }]);
}

export class PodVM {
  /**
   * @param {object} o
   * @param {WebAssembly.Module | BufferSource} o.kernel vmlinux.wasm
   * @param {WebAssembly.Module | BufferSource} o.cpu a64-cpu.wasm
   * @param {Uint8Array} o.init
   * @param {number} o.memory bytes
   * @param {string} [o.ip] the address of the pod
   * @param {string} [o.gateway]
   * @param {number} [o.jitThreshold] jumps into a page until the CPU compiles it (0: its default)
   */
  constructor(o) {
    this.options = o;
    this.vm = null;
    this.running = false;
    /** @type {(bytes: Uint8Array) => void} gets what the kernel and the first container write to the console */
    this.onConsole = () => {};
    /** @type {(line: string) => void} gets the lines of init ("ready", "started 0", ...) */
    this.onLine = () => {};
    // The file systems of the pod (wasmkernel/host/tabfs.mjs): the worker fills `mounts` before
    // "go" (mount 0 is the root) and pushes more for a container that comes later. `exported`
    // has the tree of every mount with the option export as of the last sync of the pod,
    // `exports` counts them.
    const t = this.tabfs = { mounts: [], exported: new Map(), exports: 0, device: null };
    t.device = tabfs({ mounts: t.mounts, onExport: (id, entries) => { t.exported.set(id, entries); t.exports++; } });
    this.card = net({ ip: o.ip || "192.168.86.100", gateway: o.gateway || "192.168.86.1" });
    /** the other end of the network card: TCP/IP in JavaScript (wasmkernel/host/tcpip.mjs) */
    this.network = this.card.network;
    this.line = podline((l) => this.onLine(l));
    /** resolves with the reason when the kernel stops ("halt", "restart", a panic), rejects when it fails */
    this.done = new Promise((resolve, reject) => { this.ended = resolve; this.failed = reject; });
    this.done.catch(() => {});
  }

  /** Boots the kernel. init says "ready" once it waits for the pod. */
  async boot() {
    const o = this.options;
    this.running = true;
    const vm = await boot({
      cpu: o.cpu, vmlinux: o.kernel, memory: o.memory,
      initrd: initramfs(o.init), cmdline: CMDLINE,
      jitThreshold: o.jitThreshold || 0,
      write: (bytes) => this.onConsole(bytes),
      devices: [this.tabfs.device, this.card, this.line],
    });
    if (!this.running) { vm.halt(); return; }
    this.vm = vm;
    vm.done.then(this.ended, this.failed);
  }

  /** @param {string} line a command for init: "go ...", "start 0", "kill 0 15" */
  send(line) { this.line.send(line); }

  destroy() {
    this.running = false;
    this.onConsole = this.onLine = () => {};
    this.vm?.halt();
    this.vm = null;
  }
}
