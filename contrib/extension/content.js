// Runs in the pages of the allowed sites and does one thing: it gives a page that asks the frame of the extension.
(() => {
  // the one from before an update of the extension
  globalThis.tabernetesSidecar?.abort();
  const { signal } = globalThis.tabernetesSidecar = new AbortController();
  // The browser runs this for every port of a host, and also in a page whose site was removed after it was loaded.
  const allowed = async () => (await chrome.storage.local.get({ sites: [] })).sites.includes(location.origin);
  let frame;
  addEventListener("message", async ({ source, data }) => {
    if (source !== window || data?.type !== "tabernetes-sidecar:connect" || data.version !== 1 || !await allowed()) return;
    frame?.remove();
    frame = document.createElement("iframe");
    // Not hidden: Chrome gives the process of a frame that it does not draw less CPU time.
    frame.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
    frame.tabIndex = -1;
    frame.ariaHidden = "true";
    frame.credentialless = true; // else a page that is cross-origin isolated refuses it (Chromium)
    frame.src = chrome.runtime.getURL("frame.html");
    document.documentElement.append(frame);
  }, { signal });
  // for a page that was open before the user allowed it
  void allowed().then((yes) => { if (yes) postMessage({ type: "tabernetes-sidecar:available", version: 1 }, location.origin); });
})();
