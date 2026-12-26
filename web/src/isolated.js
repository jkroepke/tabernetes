// A machine with several CPUs has a worker for each, and they share its memory. A browser allows that
// only in a page that is cross-origin isolated. That takes headers, which GitHub Pages does not
// send, and they would forbid the page around the terminal things that it needs. With
// Document-Isolation-Policy a frame is isolated whatever the page around it is, and the service
// worker of proxy (web/proxy-sw.js) can send that header. Chrome and Edge know it since version
// 137. Firefox and Safari do not: a machine has one CPU there, unless the page itself is
// isolated.

// how long the frame may take to say that it is there: once it is loaded, and in all
const SILENT = 1000;
const LATEST = 15000;

// isolatedWorkers returns a function that starts a worker (vmworker.js) in a frame of its own: (url, port,
// failed). The worker gets the port, which carries all of its messages, and failed(event) its
// errors. It resolves to terminate(), or to null when the browser or the policy of the page
// does not allow such a frame; the port is still there then.
export function isolatedWorkers(host) {
  return async (url, port, failed) => {
    const frame = document.createElement("iframe");
    // Not hidden: Chrome gives the process of a frame that it does not draw less CPU time.
    frame.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
    frame.tabIndex = -1;
    frame.ariaHidden = "true";
    const gone = new AbortController();
    const terminate = () => { gone.abort(); frame.remove(); };
    try {
      const isolated = await new Promise((resolve, reject) => {
        // whatever happens to the frame, the machine starts
        setTimeout(resolve, LATEST, false);
        addEventListener("message", ({ source, data }) => {
          if (source !== frame.contentWindow || data?.type !== "tabernetes-isolated") return;
          if (data.error) failed(data.error);
          else resolve(data.isolated);
        }, { signal: gone.signal });
        // The policy of the page may forbid the frame: Chrome shows an error page then, which
        // loads too, and Firefox nothing.
        for (const type of ["load", "error"]) frame.addEventListener(type, () => setTimeout(resolve, SILENT, false), { once: true });
        host.hello().then(() => {
          if (gone.signal.aborted) return;
          frame.src = `${host.scope}isolated`;
          document.body.append(frame);
        }).catch(reject);
      });
      if (isolated) {
        frame.contentWindow.postMessage({ url }, location.origin, [port]);
        return terminate;
      }
    } catch (e) {
      console.debug("tabernetes: no isolated frame:", e);
    }
    terminate();
    return null;
  };
}
