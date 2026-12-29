// A machine with several CPUs has a worker for each, and they share its memory. A browser allows that
// only in a page that is cross-origin isolated. That takes headers, which GitHub Pages does not
// send, and they would forbid the page around the terminal things that it needs. With
// Document-Isolation-Policy a frame is isolated whatever the page around it is, and the service
// worker of proxy (web/proxy-sw.js) can send that header. Chrome and Edge know it since version
// 137. Firefox and Safari do not: a machine has one CPU there, unless the page itself is
// isolated.

import { toExtension } from "./extension.ts";
import type { WorkerFailure } from "./types.ts";

// how long the frame may take to say that it is there: once it is loaded, and in all
const SILENT = 1000;
const LATEST = 15000;
// how long it stays without a machine: the next one starts sooner in it
const KEEP = 60000;

// An Arm computer must have the atomic instructions of Armv8.1, which no browser tells ("Several
// CPUs" in tabernetes/README.md of jkroepke/linux): every Mac has them and every computer that
// Windows 11 runs on, but not, for example, a Raspberry Pi 4.
export async function atomics() {
  const { userAgentData: ua, platform } = navigator;
  // Chromium has the platform "Linux x86_64" on every Linux
  const name = ua ? `${(await ua.getHighEntropyValues(["architecture"])).architecture} ${ua.platform}` : platform;
  return /x86|mac|win/i.test(name);
}

// isolatedWorkers returns a function that starts a worker (podworker.ts) in the isolated frame of this
// page: (url, kernelURL, port, failed). The worker gets the port, which carries all of its messages,
// and the kernel from the frame, which keeps it compiled for the next machine; failed(event) gets
// its errors. It resolves to terminate(), or to null when the browser or the policy of the page
// does not allow such a frame; the port is still there then.
export function isolatedWorkers(host: { scope: string; hello(): Promise<unknown> }) {
  let opening: Promise<{ port: MessagePort; close(): void } | null> | null = null; // promise of what open returned
  let last = 0, timer = 0;
  const workers = new Map<number, (e: WorkerFailure) => void>(); // number -> failed

  // open makes the frame: {port: to its script (inIsolated in proxy-sw.js), close()}, or null
  async function open(): Promise<{ port: MessagePort; close(): void } | null> {
    const frame = document.createElement("iframe");
    // Not hidden: Chrome gives the process of a frame that it does not draw less CPU time.
    frame.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
    frame.tabIndex = -1;
    frame.ariaHidden = "true";
    const settled = new AbortController(), { signal } = settled;
    const there = await new Promise<{ port: MessagePort; lock: string } | null>((resolve) => { // {port, lock}, or null
      // whatever happens to the frame, the machine starts, and the next one tries again
      setTimeout(() => { if (!signal.aborted) { opening = null; resolve(null); } }, LATEST);
      addEventListener("message", ({ source, data, ports }) => {
        if (source === frame.contentWindow && data?.type === "tabernetes-isolated") resolve(data.isolated ? { port: ports[0], lock: data.lock } : null);
      }, { signal });
      // The policy of the page may forbid the frame: Chrome shows an error page then, which
      // loads too, and Firefox nothing.
      for (const type of ["load", "error"]) frame.addEventListener(type, () => setTimeout(resolve, SILENT, null), { signal });
      host.hello().then(() => {
        if (signal.aborted) return;
        frame.src = `${host.scope}isolated`;
        document.body.append(frame);
      }).catch((e) => { console.debug("tabernetes: no isolated frame:", e); resolve(null); });
    });
    settled.abort();
    if (!there) { frame.remove(); return null; }
    const { port, lock } = there, life = new AbortController();
    const close = () => { opening = null; life.abort(); port.close(); frame.remove(); };
    port.onmessage = ({ data }) => (data.extension ? toExtension(data.extension.registry, data.extension.port) : workers.get(data.id)?.(data.error));
    // We get the lock when the process of the frame is gone, for example for lack of memory. The event
    // close of the port does not come then (Chromium 159).
    navigator.locks.request(lock, { signal: life.signal }, () => {
      close();
      for (const failed of workers.values()) failed({ message: "the browser ended the process of the VM" });
      workers.clear();
    }).catch(() => {}); // closed
    return { port, close };
  }

  return async (url: string, kernelURL: string, port: MessagePort, failed: (e: WorkerFailure) => void) => {
    clearTimeout(timer);
    const id = ++last;
    workers.set(id, failed);
    const frame = await (opening ??= open());
    if (!frame) { workers.delete(id); return null; }
    frame.port.postMessage({ id, url, kernelURL, port }, [port]);
    return () => {
      if (!workers.delete(id)) return;
      frame.port.postMessage({ id });
      if (!workers.size) timer = setTimeout(frame.close, KEEP);
    };
  };
}
