// The frame in the page of a lab. It has the origin of the extension, so the browser lets it read the answers of the
// registries (host_permissions in the manifest). The page asks through a MessagePort.
import { isAllowed } from "./sites.js";
import { get, REGISTRIES } from "./registries.js";

// null: the user did not allow the page. The second argument of postMessage makes sure that the page is still the same one.
const origin = await chrome.runtime.sendMessage("origin");
// what the page needs of the answer. The rest can tell more, for example the address of the user (Docker Hub).
const HEADERS = ["content-type", "content-length", "docker-content-digest", "retry-after"];

if (origin) {
  const { port1, port2 } = new MessageChannel();
  // each message brings the port of one request
  port1.onmessage = ({ ports: [port] }) => {
    if (port) port.onmessage = ({ data }) => { port.onmessage = null; void answer(port, data); };
  };
  const { name, version } = chrome.runtime.getManifest();
  parent.postMessage({ type: "tabernetes-sidecar:connected", version: 1, extension: { name, version, registries: REGISTRIES } }, origin, [port2]);
}

async function answer(port, request) {
  port.postMessage({ accepted: true }); // the page then knows that the extension is still there
  try {
    // again, because the user may have taken it back
    if (!await isAllowed(origin)) throw new Error("the site is not allowed any more");
    const { status, headers, body } = await get(request);
    port.postMessage({ status, headers: Object.fromEntries([...headers].filter(([name]) => HEADERS.includes(name))), body }, body ? [body] : []);
  } catch (e) {
    port.postMessage({ error: e.message });
  }
}
