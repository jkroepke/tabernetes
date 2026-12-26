// The WebSocket classes of the npm package: cluster.WebSocket for the servers of the
// cluster (fetch.js) and cluster.api.WebSocket for kube-apiserver (api.js). Go opens
// the connection (messages in k8s/tabernetes/proxyport.go), and the messages go over
// a MessagePort. web/proxy-sw.js has one of its own for the pages of the pods, which
// must be in that file.

// portWebSocket makes the class. request(address) is {url, request}, or null for an
// address that is not of the cluster. connect resolves with send(request, port, gone)
// as streamed takes it (portfetch.js), once the cluster runs.
export function portWebSocket(connect, request) {
  return class WebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    CONNECTING = 0;
    OPEN = 1;
    CLOSING = 2;
    CLOSED = 3;
    binaryType = "blob";
    bufferedAmount = 0;
    extensions = "";
    protocol = "";
    readyState = 0;
    #port;
    #forget;
    #sent = Promise.resolve(); // a Blob takes a moment, and the order counts
    #on = {};

    constructor(url, protocols = []) {
      super();
      const to = request(url);
      if (!to) throw new DOMException(`WebSocket: ${url} is not an address of the cluster`, "SyntaxError");
      this.url = to.url;
      const { port1, port2 } = new MessageChannel();
      this.#port = port1;
      port1.onmessage = ({ data }) => this.#message(data);
      const failed = (why) => this.#closed({ code: 1006, reason: "", error: why });
      connect().then((send) => {
        if (this.readyState) return; // closed meanwhile
        this.#forget = send({ ...to.request, protocols: [protocols].flat().map(String) }, port2, () => failed("the control plane is gone"));
      }).catch((err) => failed(err.message));
    }

    #message(m) {
      if (m.close) {
        this.#closed(m);
      } else if (m.open) {
        if (this.readyState) return;
        this.readyState = 1;
        this.protocol = m.protocol;
        this.dispatchEvent(new Event("open"));
      } else if (this.readyState === 1) {
        const data = typeof m === "string" ? m : this.binaryType === "blob" ? new Blob([m]) : m.buffer;
        this.dispatchEvent(new MessageEvent("message", { data, origin: new URL(this.url).origin }));
      }
    }

    #closed({ code, reason, error }) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.#forget?.();
      this.#port.close();
      // The browser does not say why. Here it helps: a pod that is not there, no rights.
      if (error) this.dispatchEvent(Object.assign(new Event("error"), { message: `WebSocket ${this.url}: ${error}` }));
      this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: code !== 1006 }));
    }

    send(data) {
      if (!this.readyState) throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
      if (this.readyState > 1) return;
      // a copy: the page may change its buffer after the call
      const copy = data instanceof Blob ? data.arrayBuffer()
        : data instanceof ArrayBuffer ? data.slice()
          : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() : String(data);
      this.#sent = this.#sent.then(async () => this.#port.postMessage(await copy));
    }

    close(code, reason = "") {
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException(`The close code must be 1000 or from 3000 to 4999, ${code} is neither.`, "InvalidAccessError");
      if (this.readyState > 1) return;
      const early = !this.readyState;
      this.readyState = 2;
      if (!early) {
        this.#sent = this.#sent.then(() => this.#port.postMessage({ close: true, code, reason: String(reason) }));
        return;
      }
      this.#port.postMessage(null);
      queueMicrotask(() => this.#closed({ code: 1006, reason: "", error: "closed before the connection was there" }));
    }

    #handler(type, fn) {
      this.removeEventListener(type, this.#on[type]);
      this.#on[type] = typeof fn === "function" ? fn : null;
      this.addEventListener(type, this.#on[type]);
    }

    get onopen() { return this.#on.open ?? null; }
    set onopen(fn) { this.#handler("open", fn); }
    get onmessage() { return this.#on.message ?? null; }
    set onmessage(fn) { this.#handler("message", fn); }
    get onerror() { return this.#on.error ?? null; }
    set onerror(fn) { this.#handler("error", fn); }
    get onclose() { return this.#on.close ?? null; }
    set onclose(fn) { this.#handler("close", fn); }
  };
}
