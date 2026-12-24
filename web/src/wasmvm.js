// The VM of a pod on the kernel that is compiled to WebAssembly (wasmkernel/): an
// experiment, chosen by the page with podRuntime "wasm" (lib.js). The kernel is a wasm
// module, and an emulator (a64-cpu.wasm) runs only the linux/arm64 programs of the image.
//
// WasmVM has what vmworker.js uses of the V86 class of v86, so the worker of a pod is the
// same for both: the two serial ports (the console, and the line of vm/init) and the network
// adapter of v86 with its hooks. The file systems are not the 9p server of v86 but tabfs
// (wasmkernel/host/tabfs.mjs): the worker fills `tabfs.mounts`. The network adapter is from
// the sources of jkroepke/v86 (the npm package has only the compiled emulator), so this file
// is a bundle of its own (dist/wasm/wasmvm.js, `mise run wasmkernel`) that vmworker.js loads
// when the page asks for this runtime. The default build does not have it.
import { boot } from "../../wasmkernel/host/kernel.mjs";
import { tabfs } from "../../wasmkernel/host/tabfs.mjs";
import { net } from "../../wasmkernel/host/net.mjs";
import { podline } from "../../wasmkernel/host/podline.mjs";
import { cpio } from "../../wasmkernel/host/cpio.mjs";
import { FetchNetworkAdapter } from "../../wasmkernel/host/v86-entry.mjs";

// The console is /dev/hvc0. The clock of the kernel is performance.now().
const CMDLINE = "console=hvc0 quiet loglevel=3";

/**
 * The initramfs: init, and /dev/console, which init needs open before anything else (the
 * kernel has no built-in initramfs that brings it).
 * @param {Uint8Array} init vm/init for linux/arm64
 */
function initramfs(init) {
  return cpio([{ name: "dev", dir: true }, { name: "dev/console", dev: [5, 1] }, { name: "newroot", dir: true },
    { name: "init", mode: 0o755, data: init }]);
}

export class WasmVM {
  /**
   * @param {object} o
   * @param {WebAssembly.Module | BufferSource} o.kernel vmlinux.wasm
   * @param {WebAssembly.Module | BufferSource} o.cpu a64-cpu.wasm
   * @param {Uint8Array} o.init vm/init for linux/arm64
   * @param {number} o.memory_size bytes
   * @param {{vm_ip?: string, router_ip?: string}} [o.net_device]
   * @param {number} [o.jit_threshold] jumps into a page until the CPU compiles it (0: its default)
   */
  constructor(o) {
    this.options = o;
    this.listeners = new Map();
    this.running = false;
    this.vm = null;
    // The file systems of the pod (wasmkernel/host/tabfs.mjs): the worker fills `mounts` before
    // "go" (mount 0 is the root) and pushes more for a container that comes later. `exported`
    // has the tree of every mount with the option export as of the last sync of the guest,
    // `exports` counts them.
    const t = this.tabfs = { mounts: [], exported: new Map(), exports: 0, device: null };
    t.device = tabfs({ mounts: t.mounts, onExport: (id, entries) => { t.exported.set(id, entries); t.exports++; } });
    this.network = net({
      adapter: (bus, config) => new FetchNetworkAdapter(bus, config),
      ip: o.net_device?.vm_ip || "192.168.86.100", gateway: o.net_device?.router_ip || "192.168.86.1",
    });
    this.network_adapter = this.network.adapter;
    this.line = podline((l) => {
      for (let i = 0; i < l.length; i++) this.emit("serial1-output-byte", l.charCodeAt(i));
      this.emit("serial1-output-byte", 10);
    });
    /** resolves with the reason when the kernel stops ("halt", "restart", a panic), rejects when it fails */
    this.done = new Promise((resolve, reject) => { this.ended = resolve; this.failed = reject; });
    this.done.catch(() => {});
  }

  add_listener(name, fn) {
    const l = this.listeners.get(name);
    if (l) l.push(fn);
    else this.listeners.set(name, [fn]);
  }

  emit(name, value) {
    const l = this.listeners.get(name);
    if (l) for (const fn of l) fn(value);
  }

  /** Boots the kernel. init reports on the second serial port ("ready") once it waits for the pod. */
  async boot() {
    const o = this.options;
    this.running = true;
    const vm = await boot({
      cpu: o.cpu, vmlinux: o.kernel, memory: o.memory_size,
      initrd: initramfs(o.init), cmdline: CMDLINE,
      jitThreshold: o.jit_threshold || 0,
      write: (bytes) => { for (let i = 0; i < bytes.length; i++) this.emit("serial0-output-byte", bytes[i]); },
      devices: [this.tabfs.device, this.network, this.line],
    });
    if (!this.running) { vm.halt(); return; }
    this.vm = vm;
    vm.done.then(this.ended, this.failed);
  }

  // the kernel runs from its boot on
  run() {}
  is_running() { return this.running; }

  /** @param {number} port 0: the console, 1: the line of init */
  serial_send_bytes(port, bytes) {
    if (port === 1) this.line.sendBytes(bytes);
    else this.vm?.input(bytes);
  }

  destroy() {
    this.running = false;
    this.listeners.clear();
    this.vm?.halt();
    this.vm = null;
  }
}
