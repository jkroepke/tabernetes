// Tests of ../init on the host (Linux only): init runs as a normal process
// with TABERNETES_INIT_TEST, so it mounts nothing and takes the config from
// a file. The tests talk the exec protocol of the kubelet
// (k8s/tabernetes/vmexec.go) to it over TCP.
//
//   node --test vm/test/init.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const linux = process.platform === "linux";
const dir = linux ? fs.mkdtempSync(path.join(os.tmpdir(), "tabernetes-init-")) : "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const te = new TextEncoder();
const td = new TextDecoder();

before(() => {
  if (!linux) return;
  const src = new URL("../init/init.c", import.meta.url).pathname;
  execFileSync(process.env.CC || "cc", [...(process.env.CFLAGS || "-O2").split(" "), "-Wall", "-Wextra", "-Werror", "-o", path.join(dir, "init"), src], { stdio: "inherit" });
});
after(() => linux && fs.rmSync(dir, { recursive: true, force: true }));

// below 32768: Linux takes the ports of outgoing connections from there on, also those of the
// tests that run beside this one
let ports = 20000 + (process.pid % 10000);

const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin"];

// start runs init with the container config c (or a pod with containers)
// and waits for its first line, or for its port when no container starts.
async function start(c) {
  const port = ports++;
  const conf = path.join(dir, `config-${port}.json`);
  const pod = c.containers ? c : { containers: [{ env: ENV, console: true, ...c }], start: ["0"] };
  fs.writeFileSync(conf, JSON.stringify(pod));
  const p = spawn(path.join(dir, "init"), [], {
    env: { TABERNETES_INIT_TEST: conf, TABERNETES_INIT_PORT: String(port) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = [];
  let rest = "";
  p.stdout.on("data", (b) => {
    rest += b;
    const l = rest.split("\n");
    rest = l.pop();
    lines.push(...l.map((s) => s.replace(/\r$/, "")));
  });
  // send writes a command line of the page (start, kill, add)
  const vm = { p, port, lines, stop: () => p.kill("SIGKILL"), send: (l) => p.stdin.write(l + "\n") };
  if (pod.start.length) await until(() => lines.length > 0);
  else for (let up = false; !up;) up = await new Promise((r) => { const c = net.connect(port, "127.0.0.1", () => { c.destroy(); r(true); }).on("error", () => setTimeout(r, 10, false)); });
  return vm;
}

async function until(pred, ms = 5000) {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error("timeout");
    await sleep(10);
  }
}

function frame(t, b = new Uint8Array()) {
  if (typeof b === "string") b = te.encode(b);
  const f = Buffer.alloc(5 + b.length);
  f[0] = t;
  f.writeUInt32BE(b.length, 1);
  f.set(b, 5);
  return f;
}

// session connects to init and sends the request line.
function session(vm, req) {
  return new Promise((resolve, reject) => {
    const c = net.connect(vm.port, "127.0.0.1");
    const s = { c, out: "", err: "", offset: null, exit: null, error: null, acks: 0, closed: false };
    let buf = Buffer.alloc(0);
    s.send = (t, b) => c.write(frame(t, b));
    s.resize = (rows, cols) => {
      const b = Buffer.alloc(4);
      b.writeUInt16BE(rows, 0);
      b.writeUInt16BE(cols, 2);
      s.send(2, b);
    };
    s.wait = (pred, ms) => until(() => pred(s), ms).catch(() => {
      throw new Error("timeout: " + JSON.stringify({ out: s.out, err: s.err, exit: s.exit, error: s.error, acks: s.acks, closed: s.closed }));
    });
    s.done = () => s.wait((s) => s.closed);
    c.on("connect", () => {
      c.write(JSON.stringify(req) + "\n");
      resolve(s);
    });
    c.on("error", reject);
    c.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const n = buf.readUInt32BE(1);
        if (buf.length < 5 + n) break;
        const t = buf[0], p = buf.subarray(5, 5 + n);
        buf = buf.subarray(5 + n);
        if (t === 1) s.out += td.decode(p);
        else if (t === 2) s.err += td.decode(p);
        else if (t === 3) s.exit = p.readInt32BE(0);
        else if (t === 4) s.error = td.decode(p);
        else if (t === 5) s.acks++;
        else if (t === 6) s.started = true;
        else if (t === 7) s.offset = Number(p.readBigUInt64BE(0)) + s.out.length;
      }
    });
    c.on("close", () => (s.closed = true));
  });
}

async function run(vm, req, fn) {
  const s = await session(vm, req);
  if (fn) await fn(s);
  await s.done();
  return s;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("exec", { skip: !linux }, async (t) => {
  const vm = await start({ args: ["sleep", "1000"] });
  t.after(vm.stop);
  assert.deepEqual(vm.lines, ["started 0"]);

  await t.test("output and exit code", async () => {
    let s = await run(vm, { cmd: ["echo", "hi"] });
    assert.deepEqual([s.out, s.exit], ["hi\n", 0]);
    s = await run(vm, { cmd: ["sh", "-c", "echo out; echo err >&2; exit 3"] });
    assert.deepEqual([s.out, s.err, s.exit], ["out\n", "err\n", 3]);
  });

  await t.test("a writer to a closed pipe ends with SIGPIPE", async () => {
    const s = await run(vm, { cmd: ["sh", "-c", "(yes; echo $? >&2) | head -n 1"] });
    assert.deepEqual([s.out, s.err], ["y\n", "141\n"]);
  });
  await t.test("a command that does not start", async () => {
    let s = await run(vm, { cmd: ["does-not-exist"] });
    assert.deepEqual([s.error, s.exit], ['exec: "does-not-exist": executable file not found in $PATH', null]);
    s = await run(vm, { cmd: [path.join(dir, "config-0.json")] });
    assert.match(s.error, /no such file or directory$/);
  });

  await t.test("stdin is acknowledged after each frame", async () => {
    const s = await run(vm, { cmd: ["cat"], stdin: true }, async (s) => {
      s.send(0, "abc");
      await s.wait((s) => s.acks === 1);
      s.send(0, "def");
      await s.wait((s) => s.acks === 2);
      s.send(1);
    });
    assert.deepEqual([s.out, s.exit, s.acks], ["abcdef", 0, 2]);
  });

  await t.test("large streams", async () => {
    let s = await run(vm, { cmd: ["sh", "-c", "head -c 4194304 /dev/zero | tr '\\0' x"] });
    assert.deepEqual([s.out.length, s.exit], [4194304, 0]);
    s = await run(vm, { cmd: ["wc", "-c"], stdin: true }, async (s) => {
      for (let i = 0; i < 64; i++) {
        s.send(0, new Uint8Array(32 << 10));
        await s.wait((s) => s.acks === i + 1);
      }
      s.send(1);
    });
    assert.deepEqual([s.out.trim(), s.exit], [String(64 * (32 << 10)), 0]);
  });

  await t.test("frames that are larger than the pipe arrive whole", async () => {
    const data = randomBytes(256 << 10), all = createHash("sha256");
    const s = await run(vm, { cmd: ["sh", "-c", "sleep 0.1; dd bs=5000 2>/dev/null | sha256sum"], stdin: true }, async (s) => {
      for (let i = 0; i < 4; i++) {
        data[0] = i;
        all.update(data);
        s.send(0, data);
        await s.wait((s) => s.acks === i + 1);
      }
      s.send(1);
    });
    assert.deepEqual([s.out.split(" ")[0], s.exit], [all.digest("hex"), 0]);
  });

  await t.test("a frame before the acknowledgement ends the session", async () => {
    // the command does not read stdin: the second frame comes too early
    const s = await session(vm, { cmd: ["sh", "-c", "echo $$; exec sleep 300"], stdin: true });
    await s.wait((s) => s.out.includes("\n"));
    const big = new Uint8Array(1 << 20);
    for (let i = 0; i < 3; i++) s.send(0, big);
    await s.done();
    await until(() => !alive(+s.out.trim()));
  });

  await t.test("tty, resize and ^D at the end of stdin", async () => {
    let s = await run(vm, { cmd: ["sh"], tty: true, stdin: true, rows: 30, cols: 100 }, async (s) => {
      s.send(0, "stty size; echo T=$TERM; tty\n");
      await s.wait((s) => s.out.includes("/dev/pts/"));
      s.resize(40, 120);
      await sleep(50);
      s.send(0, "stty size; exit 5\n");
    });
    assert.ok(s.out.includes("30 100"), s.out);
    assert.ok(s.out.includes("T=xterm"), s.out);
    assert.ok(s.out.includes("40 120"), s.out);
    assert.deepEqual([s.err, s.exit], ["", 5]);
    s = await run(vm, { cmd: ["sh"], tty: true, stdin: true }, async (s) => {
      s.send(0, "echo x\n");
      await s.wait((s) => s.out.includes("x\r\n"));
      s.send(1);
    });
    assert.equal(s.exit, 0);
  });

  await t.test("a dropped connection kills the process group", async () => {
    const s = await session(vm, { cmd: ["sh", "-c", "sleep 300 & echo $! $$; wait"], stdin: true });
    await s.wait((s) => s.out.includes("\n"));
    const pids = s.out.trim().split(" ").map(Number);
    s.c.destroy();
    await until(() => !pids.some(alive));
  });

  await t.test("exit after one second when a background process keeps the output open", async () => {
    const t0 = Date.now();
    const s = await run(vm, { cmd: ["sh", "-c", "(sleep 5; echo late) & echo early"] });
    assert.deepEqual([s.out, s.exit], ["early\n", 0]);
    assert.ok(Date.now() - t0 < 3000);
  });

  await t.test("parallel sessions", async () => {
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => run(vm, { cmd: ["sh", "-c", `echo ${i}`] })));
    assert.deepEqual(all.map((s) => s.out + s.exit), Array.from({ length: 8 }, (_, i) => `${i}\n0`));
  });
});

test("a user that is not root", { skip: !linux || process.getuid() !== 0 }, async (t) => {
  // images link their log files to /dev/stderr and /dev/stdout
  const vm = await start({ args: ["sh", "-c", "echo out >/dev/stdout; echo err >/dev/stderr; id -u"], user: "65534", console: false });
  t.after(vm.stop);
  await until(() => vm.lines.some((l) => l.startsWith("exit ")));
  assert.ok(vm.lines.includes("exit 0 0"), vm.lines.join("\n"));
  const out = vm.lines.filter((l) => l.startsWith("log 0 ")).map((l) => Buffer.from(l.split(" ")[2], "base64").toString());
  assert.deepEqual(out.join("").trim().split("\n").toSorted(), ["65534", "err", "out"]);
});

test("a working directory that is closed to the user", { skip: !linux || process.getuid() !== 0 }, async (t) => {
  // goldpinger: the home of its image has 0700 and the pod sets another runAsUser
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tabernetes-cwd-"));
  t.after(() => fs.rmdirSync(cwd));
  const vm = await start({ args: ["sh", "-c", "id -u; pwd; ls 2>/dev/null || echo closed"], user: "65534", cwd, console: false });
  t.after(vm.stop);
  await until(() => vm.lines.some((l) => l.startsWith("exit ")));
  const out = vm.lines.filter((l) => l.startsWith("log 0 ")).map((l) => Buffer.from(l.split(" ")[2], "base64").toString());
  assert.equal(out.join(""), `65534\n${cwd}\nclosed\n`, vm.lines.join("\n"));
});

test("attach", { skip: !linux }, async (t) => {
  const main = ["sh", "-c", "while read l; do echo got:$l; done; echo bye; exit 4"];

  await t.test("output, stdin and a disconnect", async (t) => {
    const vm = await start({ args: main, stdin: true });
    t.after(vm.stop);
    const a = await session(vm, { attach: true, stdin: true });
    a.send(0, "hello\n");
    await a.wait((s) => s.acks === 1 && s.out.includes("got:hello"));
    const b = await session(vm, { attach: true, stdin: true });
    a.c.destroy();
    b.send(0, "two\n");
    await b.wait((s) => s.out.includes("got:two"));
    // the main process lives on after a disconnect
    await sleep(100);
    assert.deepEqual(vm.lines, ["started 0"]);
    b.c.destroy();
  });

  await t.test("how much output came before", async (t) => {
    const vm = await start({ args: ["sh", "-c", "echo one; read l; echo two; read l"], stdin: true, console: false });
    t.after(vm.stop);
    await until(() => vm.lines.some((l) => l.startsWith("log 0 ")));
    const a = await session(vm, { attach: true, stdin: true, offset: true });
    await a.wait((s) => s.offset !== null);
    assert.deepEqual([a.offset, a.out], [4, ""]);
    a.send(0, "\n");
    await a.wait((s) => s.out === "two\n");
    const b = await session(vm, { attach: true, offset: true });
    await b.wait((s) => s.offset === 8);
    a.send(0, "\n");
    await b.done();
    assert.equal(b.exit, 0);
  });

  await t.test("stdinOnce: the end of stdin is EOF for the main process", async (t) => {
    const vm = await start({ args: main, stdin: true, stdinOnce: true });
    t.after(vm.stop);
    const a = await session(vm, { attach: true, stdin: true });
    a.send(0, "hello\n");
    await a.wait((s) => s.acks === 1 && s.out.includes("got:hello"));
    a.send(1);
    await a.done();
    assert.deepEqual([a.out, a.exit], ["got:hello\nbye\n", 4]);
    await until(() => vm.lines.includes("exit 0 4"));
  });
});

test("a container with stream", { skip: !linux }, async (t) => {
  // more on stdout than the sockets of the host hold, then a line on stderr
  const size = 32 << 20;
  const pod = { containers: [{ name: "main", env: ENV, stream: true, args: ["sh", "-c", `head -c ${size} /dev/zero; echo end >&2; exit 5`] }], start: [] };
  const attach = { attach: true, start: true, started: true };

  await t.test("the session that starts it gets all of its output", async (t) => {
    const vm = await start({ ...pod, containers: [...pod.containers, { name: "bad", env: ENV, stream: true, args: ["no-such-program"] }] });
    t.after(vm.stop);
    for (let i = 0; i < 2; i++) {
      const s = await run(vm, attach);
      assert.deepEqual([s.out.length, s.err, s.exit, s.started], [size, "end\n", 5, true]);
    }
    assert.ok(!vm.lines.some((l) => l.startsWith("log ")), "nothing goes to the log");
    const bad = await run(vm, { ...attach, container: 1 });
    assert.match(bad.error, /executable file not found/);
    assert.ok(!bad.started);
  });

  await t.test("a slow reader holds it up", async (t) => {
    const vm = await start(pod);
    t.after(vm.stop);
    const s = await session(vm, attach);
    s.c.pause();
    await sleep(1500); // longer than the time to drain the output of a process that has exited
    assert.ok(!vm.lines.some((l) => l.startsWith("exit ")));
    s.c.resume();
    await s.done();
    assert.deepEqual([s.out.length, s.err, s.exit], [size, "end\n", 5]);
  });

  await t.test("a signal ends the process of the session", async (t) => {
    const vm = await start({ containers: [{ name: "main", env: ENV, stream: true, args: ["sleep", "1000"] }], start: [] });
    t.after(vm.stop);
    const main = await session(vm, attach);
    await main.wait((s) => s.started);
    const s = await run(vm, { cmd: ["sleep", "1000"], started: true }, async (s) => {
      await s.wait((s) => s.started);
      s.send(3, Uint8Array.of(9));
    });
    assert.equal(s.exit, 137);
    assert.equal(main.exit, null);
    main.send(3, Uint8Array.of(15));
    await main.done();
    assert.equal(main.exit, 143);
  });
});

test("start errors", { skip: !linux }, async (t) => {
  const vm = await start({ args: ["does-not-exist"] });
  t.after(vm.stop);
  await until(() => vm.lines.length >= 2);
  assert.deepEqual(vm.lines, ['error 0 exec: "does-not-exist": executable file not found in $PATH', "exit 0 128"]);
  const dir = await start({ args: ["true"], cwd: "/does-not-exist" });
  t.after(dir.stop);
  await until(() => dir.lines.length >= 2);
  assert.deepEqual(dir.lines, ['error 0 chdir to cwd ("/does-not-exist") set in config.json failed: no such file or directory', "exit 0 128"]);
});

test("exit code of the main process", { skip: !linux }, async (t) => {
  const vm = await start({ args: ["sh", "-c", "exit 7"] });
  t.after(vm.stop);
  await until(() => vm.lines.length >= 2);
  assert.deepEqual(vm.lines, ["started 0", "exit 0 7"]);
});

test("several containers", { skip: !linux }, async (t) => {
  const log = (vm, i) => vm.lines.filter((l) => l.startsWith(`log ${i} `)).map((l) => Buffer.from(l.split(" ")[2], "base64").toString()).join("");
  const vm = await start({
    containers: [
      { name: "init", env: ENV, args: ["sh", "-c", "echo init done"] },
      { name: "main", env: ENV, console: true, args: ["sleep", "1000"] },
      { name: "side", env: [...ENV, "WHO=side"], args: ["sh", "-c", "echo $WHO; exec sleep 1000"] },
    ],
    start: ["0"],
  });
  t.after(vm.stop);

  await t.test("an init container runs first, its output comes as log lines", async () => {
    await until(() => vm.lines.includes("exit 0 0"));
    assert.equal(log(vm, 0), "init done\n");
    assert.deepEqual(vm.lines.filter((l) => !l.startsWith("log ")), ["started 0", "exit 0 0"]);
  });

  await t.test("the page starts the others", async () => {
    vm.send("start 1");
    vm.send("start 2");
    await until(() => vm.lines.includes("started 1") && vm.lines.includes("started 2"));
    await until(() => log(vm, 2) === "side\n");
  });

  await t.test("exec and attach pick the container", async () => {
    const s = await run(vm, { cmd: ["sh", "-c", "echo $WHO"], container: 2 });
    assert.deepEqual([s.out, s.exit], ["side\n", 0]);
    const e = await run(vm, { cmd: ["true"], container: 7 });
    assert.equal(e.error, "container not found");
  });

  await t.test("kill ends a container, start restarts it", async () => {
    vm.send("kill 2 15");
    await until(() => vm.lines.includes("exit 2 143"));
    vm.send("start 2");
    await until(() => vm.lines.filter((l) => l === "started 2").length === 2);
    assert.ok(!vm.lines.some((l) => l.startsWith("exit 1 ")), "the other container runs on");
  });

  await t.test("add takes a container from a file (kubectl debug)", async () => {
    const f = path.join(dir, `debug-${vm.port}.json`);
    fs.writeFileSync(f, JSON.stringify({ name: "debugger", env: ENV, args: ["sh", "-c", "echo debug; exit 3"] }));
    vm.send(`add 3 ${f}`);
    vm.send("start 3");
    await until(() => vm.lines.includes("exit 3 3"));
    assert.equal(log(vm, 3), "debug\n");
  });

  await t.test("a container that does not start", async () => {
    vm.send("start 9");
    fs.writeFileSync(path.join(dir, `bad-${vm.port}.json`), JSON.stringify({ name: "bad", env: ENV, args: ["no-such-program"] }));
    vm.send(`add 5 ${path.join(dir, `bad-${vm.port}.json`)}`);
    vm.send("start 4"); // the page has no container 4: its image did not come
    vm.send("start 5");
    await until(() => vm.lines.includes("exit 4 128") && vm.lines.includes("exit 5 128"));
    assert.ok(vm.lines.includes('error 5 exec: "no-such-program": executable file not found in $PATH'));
  });
});
