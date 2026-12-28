// A page over WebDriver, for Safari (safaridriver) and WebKitGTK (WebKitWebDriver), which
// playwright and puppeteer cannot drive in the versions that run pods. It has the calls of
// playwright that tab.cjs and check.cjs use.
//
// A WebDriver session does one command after the other, so evaluate() only starts the function in
// the page and asks for its result later: a command that waits blocks nothing else.

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** what the page runs first: errors and the console are kept for the log */
const collect = `if (!globalThis.webdriverLog) {
  const log = globalThis.webdriverLog = [];
  for (const type of ["debug", "log", "info", "warn", "error"]) {
    const was = console[type];
    console[type] = function (...args) { log.push([type, args.map(String).join(" ")]); return was.apply(this, args); };
  }
  addEventListener("error", (e) => log.push(["pageerror", String(e.message)]));
  addEventListener("unhandledrejection", (e) => log.push(["pageerror", String(e.reason?.stack ?? e.reason)]));
}`;

class Session {
  #url; #last = Promise.resolve();
  constructor(url) { this.#url = url; }

  async #request(method, path, body) {
    const r = await fetch(this.#url + path, {
      method, headers: { "content-type": "application/json; charset=utf-8" }, body: body && JSON.stringify(body),
    });
    const { value } = await r.json();
    if (value?.error) throw new Error(`${value.error}: ${value.message}`);
    return value;
  }

  async open(capabilities) {
    const { sessionId } = await this.#request("POST", "/session", { capabilities: { alwaysMatch: capabilities } });
    this.#url += `/session/${sessionId}`;
  }

  /** does commands, one group at a time: [method, path, body]; in a window, if one is given */
  do(window, ...commands) {
    const run = async () => {
      let value;
      if (window) await this.#request("POST", "/window", { handle: window });
      for (const c of commands) value = await this.#request(...c);
      return value;
    };
    const result = this.#last.then(run);
    this.#last = result.catch(() => {});
    return result;
  }
}

class Page {
  #session; #url = ""; #calls = 0; #on = {};
  constructor(session, handle) { this.#session = session; this.handle = handle; }

  #script(script, ...args) { return this.#session.do(this.handle, ["POST", "/execute/sync", { script, args }]); }
  on(event, listener) { this.#on[event] = listener; }
  url() { return this.#url; }
  close() { return this.#session.do(this.handle, ["DELETE", "/window"]); }

  async goto(url) {
    this.#url = url;
    await this.#session.do(this.handle, ["POST", "/url", { url }]);
    await this.#script(collect);
  }

  async evaluate(f, arg) {
    const id = `${this.handle}-${this.#calls++}`;
    await this.#script(`const [id, arg] = arguments, all = globalThis.webdriverCalls ??= {};
      (async () => (${f})(arg))().then((value) => { all[id] = { value }; }, (e) => { all[id] = { error: String(e?.stack ?? e) }; });`, id, arg ?? null);
    for (let wait = 5; ; wait = Math.min(wait * 1.5, 100)) {
      const [done, log] = await this.#script(`const all = globalThis.webdriverCalls ?? {}, done = all[arguments[0]];
        delete all[arguments[0]];
        return [done ?? null, globalThis.webdriverLog?.splice(0) ?? []];`, id);
      for (const [type, text] of log) {
        if (type === "pageerror") this.#on.pageerror?.(new Error(text));
        else this.#on.console?.({ type: () => type, text: () => text });
      }
      if (done?.error) throw new Error(done.error);
      if (done) return done.value;
      await sleep(wait);
    }
  }

  click(selector) { return this.evaluate((s) => document.querySelector(s).click(), selector); }
}

const busy = new Set();

/**
 * @param {string} urls of the drivers, separated by commas: a driver has one browser at a time
 * @param {object} capabilities
 * @returns {Promise<object>} the page and its context, as launch() of tab.cjs returns them
 */
async function launchWebDriver(urls, capabilities = {}) {
  const url = urls.split(",").find((u) => !busy.has(u));
  if (!url) throw new Error("no free driver for one more browser: name another one in WEBDRIVER");
  busy.add(url);
  const session = new Session(url);
  await session.open(capabilities).catch((e) => { busy.delete(url); throw e; });
  const pages = new Map();
  const page = (handle) => pages.get(handle) ?? pages.set(handle, new Page(session, handle)).get(handle);
  const context = {
    pages: async () => (await session.do(null, ["GET", "/window/handles"])).map(page),
    newPage: async () => page((await session.do(null, ["POST", "/window/new", { type: "tab" }])).handle),
  };
  return { page: (await context.pages())[0], context, close: () => session.do(null, ["DELETE", ""]).finally(() => busy.delete(url)) };
}

module.exports = { launchWebDriver };
