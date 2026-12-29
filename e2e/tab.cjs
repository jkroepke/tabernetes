// The real page of tabernetes in headless Chromium, for check.cjs and firstpod.cjs:
// page.mjs serves it. Needs playwright (NODE_PATH). FIREFOX=<path of firefox> takes a stock
// Firefox instead, over WebDriver BiDi: needs puppeteer-core. WEBDRIVER=<url>[,<url>] takes the
// browser of safaridriver or WebKitWebDriver (WEBDRIVER_CAPS: JSON with its capabilities): the
// second one is for the checks that open one more browser. CHROME=<path of chrome> takes an installed
// Chrome with puppeteer-core instead of the Chromium of playwright.

const fs = require("node:fs");
const http = require("node:http");

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** a context with the calls that this file needs: those that playwright and puppeteer share */
async function launch(profile, options) {
  if (process.env.WEBDRIVER) return require("./webdriver.cjs").launchWebDriver(process.env.WEBDRIVER, JSON.parse(process.env.WEBDRIVER_CAPS ?? "{}"));
  if (process.env.FIREFOX) {
    const browser = await require("puppeteer-core").launch({
      browser: "firefox", executablePath: process.env.FIREFOX, headless: true, userDataDir: profile,
      // the tabs that a command opens are no popups to block, as in headless Chromium
      extraPrefsFirefox: { "dom.disable_open_during_load": false, ...(options?.userAgent && { "general.useragent.override": options.userAgent }), ...JSON.parse(process.env.FIREFOX_PREFS ?? "{}") }, protocolTimeout: 1800000,
    });
    return { page: (await browser.pages())[0] ?? await browser.newPage(), context: browser, close: () => browser.close() };
  }
  if (process.env.CHROME) {
    const browser = await require("puppeteer-core").launch({
      executablePath: process.env.CHROME, headless: true, userDataDir: profile, protocolTimeout: 1800000,
      args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
    });
    return { page: (await browser.pages())[0] ?? await browser.newPage(), context: browser, close: () => browser.close() };
  }
  const { chromium } = require("playwright");
  const browser = profile ? null : await chromium.launch();
  const context = browser ? await browser.newContext(options) : await chromium.launchPersistentContext(profile, {});
  return { page: context.pages()[0] ?? await context.newPage(), context, async close() { await context.close().catch(() => {}); await browser?.close(); } };
}

/** waits for the terminal of a page */
async function prompt(page) {
  const t0 = Date.now(), ready = () => typeof globalThis.tabernetesTerminal?.capture === "function";
  while (!await page.evaluate(ready)) {
    if (Date.now() - t0 > 180000) throw new Error("no prompt after 3 minutes");
    await new Promise((res) => setTimeout(res, 50));
  }
}

/**
 * @param {object} o
 * @param {string} [o.url] of page.mjs
 * @param {string} [o.query] of the URL ("old", "phone" or "api": page.mjs)
 * @param {string} [o.profile] a directory for a profile on disk (OPFS of an incognito context is in memory)
 * @param {(text: string) => void} [o.log] console of the page and its workers
 * @returns {Promise<object>} the tab: {page, sh(command), until(command, test), close()}; prompt: ms to the prompt
 */
async function openTab(o = {}) {
  const url = `${o.url ?? "http://127.0.0.1:8079"}/${o.query ? "?" + o.query : ""}`;
  const { page, context, close } = await launch(o.profile);
  page.on("console", (m) => o.log?.(`[${m.type()}] ${m.text()}`));
  // Firefox 162 says this about a worker that was ended while a function of WebAssembly.promising ran for the first
  // time: the promise is not even returned yet, so nothing can catch it. The page gets no event.
  const ended = (e) => process.env.FIREFOX && e.message === "uncaught exception: undefined";
  page.on("pageerror", (e) => { if (!ended(e)) o.log?.(`[pageerror] ${e.message}`); });
  page.on("worker", (w) => w.on("console", (m) => o.log?.(`[worker ${m.type()}] ${m.text()}`)));
  const t0 = Date.now();
  await page.goto(url);
  await prompt(page);
  const tab = {
    page, context, prompt: Date.now() - t0,
    /** runs a command line in the shell of the terminal: {out, code} */
    sh(command, timeout = 120000) {
      let timer;
      return Promise.race([
        page.evaluate(async (c) => { let out = ""; const code = await globalThis.tabernetesTerminal.capture(c, (s) => { out += s; }); return { out, code }; }, command),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout: ${command}`)), timeout); }),
      ]).finally(() => clearTimeout(timer));
    },
    /** repeats a command until test(result) holds; returns the last result (ok: it held) */
    async until(command, test, ms = 90000, every = 500) {
      const end = Date.now() + ms;
      let r;
      for (;;) {
        r = await tab.sh(command).catch((e) => ({ out: String(e), code: -1 }));
        if (test(r)) return { ...r, ok: true };
        if (Date.now() > end) return { ...r, ok: false };
        await new Promise((res) => setTimeout(res, every));
      }
    },
    /** types into the terminal, as a person does */
    type(text) { return page.evaluate((t) => globalThis.tabernetesTerminal.term.paste(t), text); },
    /** the text of the terminal */
    screen() {
      return page.evaluate(() => {
        const b = globalThis.tabernetesTerminal.term.buffer.active, lines = [];
        for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
        return lines.join("\n").trimEnd();
      });
    },
    /** waits until the terminal shows what test wants; returns its text */
    async shows(test, ms = 30000) {
      const end = Date.now() + ms;
      for (;;) {
        const text = await tab.screen();
        if (test(text)) return text;
        if (Date.now() > end) throw new Error(`the terminal shows: ${text.slice(-300)}`);
        await new Promise((res) => setTimeout(res, 100));
      }
    },
    /** the text of the browser tab that go() opens, once test(text) holds */
    async opens(go, test, ms = 20000) {
      const before = await context.pages(), end = Date.now() + ms;
      await go();
      for (let text = "no new tab"; ; await new Promise((res) => setTimeout(res, 100))) {
        const other = (await context.pages()).find((p) => !before.includes(p));
        if (other) text = await other.evaluate(() => document.body?.innerText ?? "").catch(String);
        if (!test(text) && Date.now() < end) continue;
        await other?.close();
        return text;
      }
    },
    close: () => close().catch(() => {}),
  };
  return tab;
}

// the CPU time of the browser in ms (Linux)
function cpu() {
  let ticks = 0;
  if (process.platform !== "linux") return NaN;
  for (const pid of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try {
      if (!/chrom|headless_shell|firefox/i.test(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0])) continue;
      const f = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
      ticks += Number(f[11]) + Number(f[12]);
    } catch { /* it has ended */ }
  }
  return ticks * 10;
}

// ntfy: POST /<topic> publishes, GET /<topic>/sse subscribes
function ntfy() {
  const topics = new Map(), seen = [];
  const server = http.createServer((q, s) => {
    const [, topic, sse] = q.url.split("/");
    const head = { "Access-Control-Allow-Origin": "*" };
    if (sse) {
      if (!topics.has(topic)) topics.set(topic, new Set());
      topics.get(topic).add(s);
      s.writeHead(200, { ...head, "Content-Type": "text/event-stream" });
      s.write(`event: open\ndata: {"event":"open"}\n\n`);
      q.on("close", () => topics.get(topic).delete(s));
      return;
    }
    let message = "";
    q.on("data", (b) => { message += b; });
    q.on("end", () => {
      seen.push({ topic, message });
      for (const to of topics.get(topic) ?? []) to.write(`data: ${JSON.stringify({ event: "message", message })}\n\n`);
      s.writeHead(200, head).end("{}");
    });
  });
  return new Promise((resolve) => { server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, close() { server.closeAllConnections(); server.close(); } })); });
}

// the guest (join --remote): a browser of its own, with another storage
// (context: in that of the cluster)
async function openGuest(link, log, { context, options } = {}) {
  const env = { ...process.env };
  if (process.env.GUEST !== "firefox") delete process.env.FIREFOX;
  if (process.env.GUEST !== "webdriver") delete process.env.WEBDRIVER;
  const { page, close } = context ? await context.newPage().then((page) => ({ page, close: () => page.close() })) : await launch(undefined, options);
  Object.assign(process.env, env);
  page.on?.("console", (m) => log(`[guest ${m.type()}] ${m.text()}`));
  await page.goto(link);
  const button = () => page.evaluate(() => !!document.querySelector(".tabernetes-guest button"));
  for (const end = Date.now() + 20000; !await button() && Date.now() < end;) await sleep(50);
  const text = () => page.evaluate(() => document.querySelector(".tabernetes-guest")?.innerText ?? "");
  return {
    page, close, text,
    press: () => page.evaluate(() => document.querySelector(".tabernetes-guest button").click()),
    async shows(want, ms = 40000) {
      for (const end = Date.now() + ms; ;) {
        const t = await text();
        if (want.test(t)) return t;
        if (Date.now() > end) throw new Error(`the guest shows: ${t}`);
        await sleep(100);
      }
    },
  };
}

module.exports = { ntfy, openGuest, cpu, launch, openTab, prompt };
