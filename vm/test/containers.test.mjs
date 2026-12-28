// A pod with several containers on the kernel: init (../init/init.c) gives each its PID and mount
// namespace. Skipped without its files:
//   INIT     the init of tabernetes
//   IMAGES   directory with the images of test/pull.sh (busybox)
//   KTEST_STATIC  aarch64-linux-gnu-gcc -O2 -pthread -static user/ktest.c (for one test)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadImage, tabfsRoot } from "./image.mjs";
import { filesIndex, modes } from "../host/tabfs.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";
import { cpus, kernel as loadKernel } from "./smp.mjs";
import { warmRoot } from "../api/machine.mjs";

const env = process.env;
const skip = ["INIT", "IMAGES"].filter((n) => !env[n]).map((n) => n + " is not set").join(", ") || false;
const enc = new TextEncoder(), dec = new TextDecoder();

// kubectl exec as the kubelet does it (k8s/tabernetes/vmexec.go): the output and the exit code or error
function exec(pod, container, ...cmd) {
  return new Promise((resolve, reject) => {
    const c = pod.network.connect(60250);
    let buf = Buffer.alloc(0), out = "";
    const t = setTimeout(() => reject(new Error(`timeout: exec ${cmd.join(" ")}: ${out}`)), 20000);
    const end = (r) => { clearTimeout(t); c.close(); resolve({ out, ...r }); };
    c.on("connect", () => c.write(enc.encode(JSON.stringify({ container, cmd }) + "\n")));
    c.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
        const type = buf[0], p = buf.subarray(5, 5 + buf.readUInt32BE(1));
        buf = buf.subarray(5 + p.length);
        if (type === 1 || type === 2) out += dec.decode(p);
        else if (type === 3) return end({ code: p.readInt32BE(0) });
        else if (type === 4) return end({ error: dec.decode(p) });
      }
    });
  });
}

// ask sends init a request that it answers itself: {out, error}
function ask(pod, req) {
  return new Promise((resolve, reject) => {
    const c = pod.network.connect(60250);
    let buf = Buffer.alloc(0), out = "";
    const t = setTimeout(() => reject(new Error(`timeout: ${JSON.stringify(req)}`)), 20000);
    const end = (r) => { clearTimeout(t); c.close(); resolve(r); };
    c.on("connect", () => c.write(enc.encode(JSON.stringify(req) + "\n")));
    c.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
        const type = buf[0], text = dec.decode(buf.subarray(5, 5 + buf.readUInt32BE(1)));
        buf = buf.subarray(5 + buf.readUInt32BE(1));
        if (type === 1) out += text;
        else return end(type === 3 ? { out } : { error: text });
      }
    });
  });
}

// what the containers use (session_stats of init): {number: [ms of CPU, KiB], net: [...], vol: {name: [...]}}
async function stats(pod) {
  const all = { vol: {} };
  for (const line of (await ask(pod, { stats: true })).out.trim().split("\n")) {
    const [i, ...n] = line.split(" ");
    if (i === "vol") all.vol[n.pop()] = n.map(Number);
    else all[i] = n.map(Number);
  }
  return all;
}

const SLEEP = ["sh", "-c", "echo pid $$; exec sleep 1000"];

// a pod with the containers cs (args, and more fields of init's config), all of the busybox image,
// and more files; before(pod) runs before "go"
async function start(t, cs, conf = {}, { files = {}, before, memory = 128 << 20, reserve, cmdline } = {}) {
  const kernel = await loadKernel(), { room = 0 } = kernel;
  if (conf.memory) conf = { ...conf, memory: conf.memory + room };
  const image = loadImage(path.join(env.IMAGES, "busybox"));
  const one = podConfig({ args: [] }), dir = (i) => `/.tabernetes/c/${i}`;
  const container = (c, i, root) => ({ name: `c${i}`, root, env: [PATH], cwd: "/", user: "", console: i === 0, ...c });
  let mounts;
  if (cs.length === 1) {
    mounts = tabfsRoot(image, { ...podFiles({ ...one, containers: [container(cs[0], 0, "/")], ...conf }), ...files }).mounts;
  } else {
    const all = { ...one, containers: cs.map((c, i) => container(c, i, dir(i))), fs: cs.map((_, i) => ({ path: dir(i), options: `index=${i + 1}` })), start: cs.map((_, i) => String(i)), ...conf };
    mounts = [[filesIndex(Object.fromEntries(Object.entries({ ...podFiles(all), ...files }).map(([p, data]) => [p, { mode: modes.S_IFREG | 0o644, mtime: 0, data }])))],
      ...cs.map(() => tabfsRoot(image).mounts[0])];
  }
  const pod = await startPod({ kernel, init: fs.readFileSync(env.INIT), memory, reserve, cmdline, tabfs: { mounts } });
  pod.room = room;
  t.after(() => pod.vm.halt());
  if (before) await before(pod);
  await pod.go();
  for (let i = 0; i < cs.length; i++) await pod.wait(`started ${i}`, (l) => l === `started ${i}`);
  let next = cs.length;
  // kubectl debug
  pod.debug = async (c, i = next++) => {
    const at = mounts.length, json = JSON.stringify(container(c, i, dir(i)));
    mounts.push(tabfsRoot(image).mounts[0], [filesIndex({ "ctr.json": { mode: modes.S_IFREG | 0o644, mtime: 0, data: json } })]);
    for (const l of [`mount index=${at} ${dir(i)}`, `mount index=${at + 1} /.tabernetes/add/${i}`, `add ${i} /.tabernetes/add/${i}/ctr.json`, `start ${i}`]) pod.line.send(l);
    return pod.wait(`start of ${i}`, (l) => l === `started ${i}` || l.startsWith(`error ${i} `));
  };
  // starts container i again with the files of its image, as renew of ../api/machine.mjs does it
  const roots = cs.map((_, i) => cs.length === 1 ? 0 : i + 1);
  pod.renew = async (i) => {
    roots[i] ||= mounts.push(tabfsRoot(image).mounts[0]) - 1;
    pod.control.length = 0;
    for (const l of [`renew ${i} index=${roots[i]} ${dir(i)}`, `start ${i}`]) pod.line.send(l);
    return pod.wait(`new start of ${i}`, (l) => l === `started ${i}` || l.startsWith(`error ${i} `));
  };
  // new files for a volume, as updateVolume of ../api/machine.mjs sends them: a string is a file, {to} a link
  pod.update = async (volume, files) => {
    const at = mounts.length, entry = (f) => f === null ? { mode: modes.S_IFDIR | 0o755 }
      : f.to ? { mode: modes.S_IFLNK | 0o777, target: f.to } : { mode: modes.S_IFREG | 0o440, uid: 5, gid: 6, data: f };
    mounts.push([filesIndex(Object.fromEntries(Object.entries(files).map(([p, f]) => [p, { mtime: 0, ...entry(f) }])))]);
    for (const l of [`mount index=${at} /.tabernetes/update/${at}`, `update ${at} /.tabernetes/update/${at} ${volume}`]) pod.line.send(l);
    await pod.wait(`update ${at}`, (l) => l === `updated ${at}`);
  };
  return pod;
}

async function until(pred, what) {
  for (const end = Date.now() + 20000; !pred();) {
    if (Date.now() > end) throw new Error("timeout: " + what());
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// the processes that container i sees, once its shells became the programs that they exec (also in /proc/<pid>/comm)
async function ps(pod, i, { shared = false } = {}) {
  for (;;) {
    const { out } = await exec(pod, i, "ps", "-o", "pid,args");
    const all = out.trim().split("\n").slice(1).map((l) => l.trim().replace(/\s+/g, " ")).filter((l) => !l.endsWith(" ps -o pid,args"));
    // a container is init until its exec, and in the middle of an exec a process has no arguments:
    // ps shows [sh]. In a shared PID namespace, PID 1 stays init, and kernel threads look like that too
    if (!all.some((l) => (/; exec | \{sh\} | \/init$/.test(l) && !(shared && l === "1 /init")) || (!shared && / \[[^\]]+\]$/.test(l)))) return all;
  }
}

// "warm" goes to a machine that the page throws away (exercise of ../api/machine.mjs): init starts a pod
// of its own there, in a child, so that the kernel has run the code of a pod start before the first pod.
test("warm starts a pod of its own and leaves the machine as it was", { skip, timeout: 60000 }, async (t) => {
  const warm = async (pod) => { pod.line.send("warm"); await pod.wait("warmed", (l) => l === "warmed"); };
  // the root that exercise gives the machine: the program of the pod is init itself, read from tabfs
  const kernel = await loadKernel();
  const init = fs.readFileSync(env.INIT);
  const spare = await startPod({ kernel, init, memory: 128 << 20, tabfs: { mounts: [warmRoot(init)] } });
  t.after(() => spare.vm.halt());
  await warm(spare);
  assert.ok(spare.stats.tabfs.reads > 0, "the program of the pod of warm comes from tabfs");
  // A machine with an image has no such program: warm runs it in init, and the pod starts after it
  // with its own address, route and mounts.
  const pod = await start(t, [{ args: SLEEP }], {}, { before: warm });
  const r = await exec(pod, 0, "sh", "-c", "ip -4 addr show eth0 | grep -c inet; ip route | grep -c default; grep -c newroot /proc/mounts; ls -d /warm.d /warm 2>/dev/null | wc -l; echo pid $$");
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.out, /^1\n1\n0\n0\npid \d+\n$/);
});

test("a container has a PID namespace of its own", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: ["sh", "-c", "echo pid $$; trap 'echo term; exit 3' TERM; while :; do sleep 0.1; done"] }]);
  await until(() => /^pid 1\r?$/m.test(pod.console()), () => pod.console());
  const r = await exec(pod, 0, "sh", "-c", "cat /proc/1/comm; grep PPid /proc/self/status; grep -c ' /proc ' /proc/mounts; cat /proc/uptime >/dev/null && echo $?; tty; exit 7");
  assert.deepEqual([r.out.split("\n").slice(0, 4).map((l) => l.trim()), r.code], [["sh", r.out.split("\n")[1].trim(), "1", "0"], 7]);
  // init is not there, and its children are not either
  assert.ok((await ps(pod, 0)).every((l) => !l.includes("init")));
  // a process that lost its parent belongs to the entrypoint, not to init
  await exec(pod, 0, "sh", "-c", "sleep 777 >/dev/null 2>&1 & exit 0");
  assert.equal((await exec(pod, 0, "sh", "-c", "for p in /proc/[0-9]*; do grep -q 777 $p/cmdline 2>/dev/null && grep PPid $p/status; done")).out.split("\n").filter((l) => /PPid:\s+1$/.test(l)).length, 1);
  // SIGTERM goes to the entrypoint, and the rest ends with it
  pod.line.send("kill 0 15");
  await pod.wait("exit", (l) => l === "exit 0 3");
  assert.match(pod.console(), /term/);
  assert.equal((await exec(pod, 0, "true")).error, "container not running");
  // it starts again, as PID 1
  pod.line.send("start 0");
  await until(() => pod.console().split("pid 1").length === 3, () => pod.console());
  assert.deepEqual((await exec(pod, 0, "sh", "-c", "exit 0")).code, 0);
});

test("a signal without a handler does not end PID 1, SIGKILL does", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }]);
  for (const end = Date.now() + 10000; (await ps(pod, 0))[0] !== "1 sleep 1000" && Date.now() < end;); // the exec of the shell
  pod.line.send("kill 0 15");
  assert.equal((await exec(pod, 0, "kill", "1")).code, 0);
  assert.deepEqual(await ps(pod, 0), ["1 sleep 1000"]);
  pod.line.send("kill 0 9");
  await pod.wait("exit", (l) => l === "exit 0 137");
});

test("containers do not see each other, kubectl debug --target sees one", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }, { args: ["sh", "-c", "echo two > /mark; exec sleep 2000"] }]);
  assert.deepEqual([await ps(pod, 0), await ps(pod, 1)], [["1 sleep 1000"], ["1 sleep 2000"]]);
  // the root of a container is the root of its mounts
  const m = (await exec(pod, 1, "cat", "/proc/self/mountinfo")).out;
  assert.ok(m.split("\n").some((l) => l.split(" ")[4] === "/" && l.includes("overlay")), m);
  assert.doesNotMatch(m, /\.tabernetes\/c/);
  assert.equal((await exec(pod, 1, "ls", "-A", "/")).out.includes(".tabernetes"), false);

  assert.equal(await pod.debug({ args: ["sleep", "3000"], target: 1 }), "started 2");
  assert.deepEqual((await ps(pod, 2)).map((l) => l.replace(/^\d+ /, "")), ["sleep 2000", "sleep 3000"]);
  assert.equal((await exec(pod, 2, "cat", "/proc/1/root/mark")).out, "two\n");
  assert.equal((await exec(pod, 2, "ls", "/mark")).code, 1, "the files are the ones of its own image");
  assert.equal(await pod.debug({ args: ["sleep", "4000"] }), "started 3");
  assert.deepEqual(await ps(pod, 3), ["1 sleep 4000"]);

  // the debug container ends with the processes of its target
  pod.line.send("kill 1 9");
  await pod.wait("exit of the target", (l) => l === "exit 1 137");
  await pod.wait("exit of the debug container", (l) => l === "exit 2 137");
  assert.equal(await pod.debug({ args: ["sleep", "1"], target: 1 }), "error 4 target container is not running");
  assert.deepEqual(await ps(pod, 0), ["1 sleep 1000"]);
});

test("shareProcessNamespace", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: ["sleep", "1000"] }, { args: ["sleep", "2000"] }], { sharePID: true });
  const all = (await ps(pod, 1, { shared: true })).map((l) => l.replace(/^\d+ /, ""));
  assert.ok(all.includes("sleep 1000") && all.includes("sleep 2000") && all[0].includes("init"), all.join("\n"));
  pod.line.send("kill 0 15");
  await pod.wait("exit", (l) => l === "exit 0 143");
});

test("groups, capabilities, no new privileges, a read-only root", { skip, timeout: 60000 }, async (t) => {
  // CHOWN and NET_RAW
  const pod = await start(t, [{ args: SLEEP, user: "1000:3000", groups: ["2000", "4000"], readOnly: true, noNewPrivs: true }, { args: SLEEP, caps: 2 ** 0 + 2 ** 13 }, { args: SLEEP }, { args: SLEEP, strictGroups: true }]);
  const status = async (i) => Object.fromEntries((await exec(pod, i, "cat", "/proc/1/status")).out.split("\n").map((l) => l.split(/:\s*/)));
  const a = await status(0), b = await status(1), c = await status(2);
  assert.deepEqual([a.Groups.trim(), a.CapEff, a.NoNewPrivs], ["2000 3000 4000", "0000000000000000", "1"]);
  assert.deepEqual([b.CapBnd, b.CapEff, b.NoNewPrivs], ["0000000000002001", "0000000000002001", "0"]);
  assert.equal(c.CapEff, "000001ffffffffff");
  // root is in the groups of /etc/group
  assert.match((await exec(pod, 2, "id")).out, /^uid=0\(root\) gid=0\(root\) groups=0\(root\),10\(wheel\)$/m);
  assert.equal((await exec(pod, 0, "id")).out.trim(), "uid=1000 gid=3000 groups=2000,3000,4000");
  // what the status of the pod tells, and without the groups of the image
  for (const l of ["user 0 1000 3000 3000,2000,4000", "user 2 0 0 0,10", "user 3 0 0 0"]) assert.ok(pod.control.includes(l), l);
  // kubectl exec has the same
  assert.match((await exec(pod, 1, "grep", "CapEff", "/proc/self/status")).out, /0000000000002001/);
  assert.match((await exec(pod, 1, "hostname", "x")).out, /not permitted/);
  assert.match((await exec(pod, 0, "touch", "/tmp/x")).out, /Read-only file system/);
  assert.equal((await exec(pod, 0, "sh", "-c", "echo x > /dev/shm/x && cat /dev/shm/x")).out, "x\n");
  assert.equal((await exec(pod, 1, "touch", "/tmp/x")).code, 0);
  // again after a restart
  pod.line.send("kill 0 9");
  await pod.wait("exit", (l) => l === "exit 0 137");
  pod.control.length = 0;
  pod.line.send("start 0");
  await pod.wait("started again", (l) => l === "started 0");
  assert.match((await exec(pod, 0, "touch", "/tmp/x")).out, /Read-only file system/);
});

test("the console has what the container wrote, a tty makes \\r\\n of \\n", { skip, timeout: 60000 }, async (t) => {
  for (const [tty, want] of [[false, "one\n\ttwo\r\nend\n"], [true, "one\r\n\ttwo\r\r\nend\r\n"]]) {
    const pod = await start(t, [{ args: ["sh", "-c", "printf 'one\\n\\ttwo\\r\\nend\\n'; exec sleep 1000"], tty }]);
    await until(() => pod.console().includes("end\n") || pod.console().includes("end\r\n"), pod.console);
    assert.equal(pod.console().replace(/^\[ .*\n/gm, ""), want); // without the messages of the kernel
  }
});

test("the termination log comes with the exit, one for each container and run", { skip, timeout: 60000 }, async (t) => {
  const terminationLog = "/dev/termination-log";
  const args = (text) => ["sh", "-c", `cat ${terminationLog}; ls -l ${terminationLog}; [ -e /again ] || printf '${text}' > ${terminationLog}; touch /again; exit 4`];
  const pod = await start(t, [{ args: args("one\\nmore"), terminationLog }, { args: args("two"), terminationLog, user: "1000" }, { args: SLEEP, terminationLog }]);
  const message = async (i) => Buffer.from((await pod.wait(`exit ${i}`, (l) => l.startsWith(`exit ${i} `))).split(" ")[3] ?? "", "base64").toString();
  assert.deepEqual([await message(0), await message(1)], ["one\nmore", "two"]);
  assert.match(pod.console(), /^-rw-rw-rw-/m);
  pod.control.length = 0;
  pod.line.send("start 0");
  assert.equal(await message(0), "");
  assert.ok(pod.control.includes("exit 0 4"), pod.control.join("|"));
  assert.equal((await exec(pod, 2, "sh", "-c", `echo x > ${terminationLog}; cat ${terminationLog}`)).out, "x\n");
});

test("a container that starts again has the files of its image", { skip, timeout: 60000 }, async (t) => {
  const c = { args: SLEEP, mounts: [{ src: "/.tabernetes/v/data", dst: "/data" }], terminationLog: "/dev/termination-log" };
  for (const cs of [[c], [{ args: SLEEP }, c, { args: SLEEP, mounts: c.mounts }]]) {
    const i = cs.indexOf(c), pod = await start(t, cs, { tmpfs: [{ path: "/.tabernetes/v/data", options: "" }] });
    const sh = async (cmd, n = i) => (await exec(pod, n, "sh", "-c", cmd)).out;
    for (let run = 0; run < 3; run++) {
      assert.equal(await sh(`ls /mine /etc/passwd /data/${run} 2>/dev/null; echo ${run} > /mine; echo x > /etc/passwd; echo bye > /dev/termination-log; touch /data/${run + 1}`), run ? `/data/${run}\n/etc/passwd\n` : "/etc/passwd\n");
      if (cs.length > 1) assert.equal(await sh(`ls /data/${run + 1}`, 2), `/data/${run + 1}\n`);
      pod.line.send(`kill ${i} 9`);
      await pod.wait("exit", (l) => l.startsWith(`exit ${i} 137 `));
      assert.equal(await pod.renew(i), `started ${i}`);
      assert.match(await sh("cat /etc/passwd"), /^root:/);
      assert.equal(await sh("cat /dev/termination-log"), "");
    }
  }
});

test("sysctls", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP, user: "1000" }], { sysctls: ["net.ipv4.ip_unprivileged_port_start=0", "net.ipv4.ping_group_range=0 2147483647", "net.ipv4.conf.lo.forwarding=1"] });
  assert.equal((await exec(pod, 0, "sh", "-c", "cd /proc/sys/net/ipv4; cat ip_unprivileged_port_start conf/lo/forwarding ping_group_range")).out, "0\n1\n0\t2147483647\n");
  assert.equal((await exec(pod, 0, "timeout", "0.2", "nc", "-l", "-p", "80")).code, 143);
});

test("programs get the same addresses at every start, the stack and the mappings apart in the TLB", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }]);
  const maps = async () => (await exec(pod, 0, "cat", "/proc/self/maps")).out;
  const first = await maps(), at = (name) => BigInt("0x" + first.split("\n").find((l) => l.endsWith(name)).split("-")[0]);
  assert.equal(await maps(), first);
  // the data TLB of the CPU has the low 14 bits of the page number as its index
  const entry = (a) => Number((a >> 12n) & 0x3fffn);
  assert.ok(entry(at("[stack]")) - entry(at("[vdso]")) > 0x2000, first);
});

test("the files of a volume change while the container runs", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP, mounts: [{ src: "/.tabernetes/v/conf", dst: "/conf", ro: true }] }], {}, { files: { ".tabernetes/v/conf/..0/a": "old" } });
  const sh = async (c) => (await exec(pod, 0, "sh", "-c", c)).out;
  const big = "0123456789abcde\n".repeat(1000);
  await pod.update("/.tabernetes/v/conf", { "..1": null, "..data": { to: "..1" }, "..1/a": "one", "..1/dir/b": "two", a: { to: "..data/a" }, dir: { to: "..data/dir" } });
  assert.equal(await sh("cd /conf; ls -A | xargs; cat a dir/b; stat -L -c ' %a %u %g' a"), "..1 ..data a dir\nonetwo 440 5 6\n");
  // a program that has the old file open reads it to its end
  const reader = exec(pod, 0, "sh", "-c", "exec 3< /conf/a; touch /tmp/open; while [ ! -e /tmp/go ]; do sleep 0.1; done; cat <&3; cat /conf/a");
  await sh("while [ ! -e /tmp/open ]; do sleep 0.1; done");
  await pod.update("/.tabernetes/v/conf", { "..2": null, "..data": { to: "..2" }, "..2/a": "new", "..2/c": big, a: { to: "..data/a" }, c: { to: "..data/c" } });
  assert.equal(await sh("cd /conf; ls -A | xargs; readlink ..data; cat a; md5sum < c; ls /.tabernetes/update; grep -c tabernetes/update /proc/mounts"),
    `..2 ..data a c\n..2\nnew${createHash("md5").update(big).digest("hex")}  -\n0\n`);
  await sh("touch /tmp/go");
  assert.equal((await reader).out, "onenew");
});

test("the CPU and the memory that each container uses", { skip, timeout: 60000 }, async (t) => {
  const tmpfs = [{ path: "/.tabernetes/v/cache", options: "size=1m" }];
  const pod = await start(t, [{ args: SLEEP, mounts: [{ src: "/.tabernetes/v/cache", dst: "/cache" }] }, { args: ["sh", "-c", "a=$(head -c 3000000 /dev/zero | tr '\\0' x); while :; do :; done"] }], { tmpfs }, { files: { ".tabernetes/v/data/a": "x", ".tabernetes/v/.own/a": "x" } });
  const busy = "i=0; while [ $i -lt 60000 ]; do i=$((i+1)); done; cut -d' ' -f14,15 /proc/$$/stat";
  const before = await stats(pod), t0 = performance.now();
  const [user, system] = (await exec(pod, 0, "sh", "-c", busy)).out.trim().split(" ").map(Number);
  const after = await stats(pod), ms = performance.now() - t0;
  // the program of the exec has ended, and its time stays with the container
  const cpu = [0, 1].map((i) => after[i][0] - before[i][0]);
  assert.ok(user + system > 2 && Math.abs(cpu[0] - (user + system) * 10) <= Math.max(60, cpu[0] * 0.05), `container 0: ${cpu[0]} ms, the program: ${user} + ${system} ticks`);
  assert.ok(cpu[1] > 0 && cpu[0] + cpu[1] < ms * Math.max(cpus, 1) * 1.1 + 40 && cpu[0] + cpu[1] > ms * 0.6, `${cpu} ms of ${ms}`);
  assert.ok(after[0][1] > 0 && after[0][1] < 2000 && after[1][1] > 3000, `memory: ${after[0][1]} and ${after[1][1]} KiB`);
  // its network, and the file systems of the volumes
  assert.equal(after.net.length, 8);
  assert.ok(after.net[0] > before.net[0] && after.net[4] > before.net[4], `network: ${before.net} and ${after.net}`);
  assert.deepEqual(Object.keys(after.vol).sort(), ["cache", "data"]);
  assert.deepEqual(before.vol.cache.slice(0, 2), [1048576, 1048576]);
  await exec(pod, 0, "sh", "-c", "head -c 8192 /dev/zero > /cache/x");
  assert.equal((await stats(pod)).vol.cache[1], 1048576 - 8192);
});

// lscpu takes a vendor and a revision as arm64 has them ("CPU implementer", "CPU revision") beside these for another kind of CPU,
// and gcc needs an implementer, else -march=native leaves the features out
test("the names of the machine: /proc/cpuinfo, /sys/class/dmi/id", { skip, timeout: 60000 }, async (t) => {
  for (const [release, product] of [["", ""], ["1.2.3", "tabernetes in Chrome 159 on macOS"]]) {
    const pod = await start(t, [{ args: SLEEP }], {}, { cmdline: `console=hvc0 quiet loglevel=3${release && ` wasm.release=${release} wasm.product="${product}"`}` });
    const blocks = (await exec(pod, 0, "cat", "/proc/cpuinfo")).out.trim().split("\n\n").map((b) => b.split("\n").map((l) => l.split(/\s*: /)));
    assert.equal(blocks.length, Math.max(cpus, 1));
    for (const [i, b] of blocks.entries()) {
      assert.deepEqual(b.map(([k]) => k), ["processor", "vendor_id", "model name", ...release ? ["revision"] : [], "BogoMIPS", "Features", "implementer",
        "CPU architecture", "CPU variant", "CPU part", ...release ? [] : ["CPU revision"]]);
      const f = Object.fromEntries(b);
      assert.deepEqual([f.processor, f.vendor_id, f["model name"], f.revision ?? f["CPU revision"], f.implementer], [`${i}`, "jkroepke", "tabernetes", release || "0", "0x00"]);
      assert.match(f.Features, /^fp asimd .*atomics/);
    }
    const { out } = await exec(pod, 0, "sh", "-c", "cd /sys/class/dmi/id && grep . *_*");
    assert.deepEqual(out.trim().split("\n"), ["board_name:tabernetes", "board_vendor:jkroepke", `product_name:${product || "tabernetes"}`,
      ...release ? [`product_version:${release}`] : [], "sys_vendor:jkroepke"]);
  }
});

test("what all of the machine uses", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }]);
  const usage = async () => Object.fromEntries((await ask(pod, { usage: true })).out.trim().split("\n").map((l) => l.split(" ")).map(([k, ...v]) => [k, v.map(Number)]));
  const before = await usage(), t0 = performance.now();
  const [user, system] = (await exec(pod, 0, "sh", "-c", "i=0; while [ $i -lt 60000 ]; do i=$((i+1)); done; cut -d' ' -f14,15 /proc/$$/stat")).out.trim().split(" ").map(Number);
  const after = await usage(), ms = performance.now() - t0, cpu = after.cpu[0] - before.cpu[0];
  assert.ok(cpu >= (user + system) * 10 * 0.9 - 20 && cpu <= ms * Math.max(cpus, 1) * 1.1 + 40, `${cpu} ms of ${ms}, the program: ${user} + ${system} ticks`);
  assert.ok(after.mem[0] > 1000 && after.mem[0] < 200000, `memory: ${after.mem[0]} KiB`);
  assert.ok(after.net[0] > before.net[0] && after.net[4] > before.net[4], `network: ${before.net} and ${after.net}`);
  // a machine that has nothing to do uses nothing, however often one asks
  const idle = (await usage()).cpu[0];
  await new Promise((r) => setTimeout(r, 1000));
  const later = (await usage()).cpu[0];
  assert.ok(later - idle < 100, `idle: ${later - idle} ms in a second`);
});

// what the containers wrote into their root file systems and into the volumes, in bytes
const disk = async (pod, ...volumes) => Object.fromEntries((await ask(pod, { disk: volumes })).out.trim().split("\n").map((l) => l.replace(/^vol (\d+) (.*)$/, "$2 $1").split(" ")).map(([k, n]) => [k, Number(n)]));

test("what a pod wrote, for its ephemeral-storage limit", { skip, timeout: 60000 }, async (t) => {
  const files = { "opt/image": "x".repeat(20000), ".tabernetes/v/a/.keep": "", ".tabernetes/v/b/.keep": "", ".tabernetes/v/conf/x": "0123456789" };
  const mounts = ["a", "b"].map((v) => ({ src: `/.tabernetes/v/${v}`, dst: `/${v}` }));
  const write = "head -c 5000000 /dev/zero > /big; mkdir -p /a/d; head -c 70000 /dev/zero > /a/d/x; ln -s /big /a/link; head -c 100 /dev/zero > /b/y";
  // the size of a root file system is in pages
  const wrote = async (pod, want) => {
    const got = await disk(pod, "a", "b");
    for (const i of [0, 1]) if (Math.abs(got[i] - want[i]) <= 4096) got[i] = want[i];
    assert.deepEqual(got, want);
  };
  // one container: its root is the one of the pod and has the volumes
  const alone = await start(t, [{ args: SLEEP, mounts }], {}, { files });
  await wrote(alone, { 0: 0, a: 0, b: 0 });
  await exec(alone, 0, "sh", "-c", write);
  await wrote(alone, { 0: 5000000, a: 70004, b: 100 });
  // files of the image that are gone do not count
  await exec(alone, 0, "rm", "/big", "/opt/image");
  assert.equal((await disk(alone, "a", "b"))[0], 0);
  // several containers, each with a root of its own
  const pod = await start(t, [{ args: SLEEP, mounts }, { args: SLEEP, mounts }], {}, { files });
  await exec(pod, 1, "sh", "-c", write);
  await wrote(pod, { 0: 0, 1: 5000000, a: 70004, b: 100 });
  // the second run has the files of the image again, and those of the volumes
  pod.line.send("kill 1 9");
  await pod.wait("exit 1", (l) => l.startsWith("exit 1 "));
  await pod.renew(1);
  await wrote(pod, { 0: 0, 1: 0, a: 70004, b: 100 });
});

test("a file of a volume, for a variable of a container", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP, mounts: [{ src: "/.tabernetes/v/work", dst: "/work" }] }], { dirs: ["/.tabernetes/v/work"] }, { files: { ".tabernetes/v/work/.keep": "", ".tabernetes/v/other/secret": "no" } });
  const file = (name, volume = "work") => ask(pod, { volume, file: name });
  const big = "0123456789abcde\n".repeat(2000);
  await exec(pod, 0, "sh", "-c", "cd /work; mkdir d; echo \"A='1'\" > d/env; ln -s d/env link; ln -s ../other/secret out; ln -s /d/env abs; mkfifo pipe; i=0; while [ $i -lt 2000 ]; do echo 0123456789abcde; i=$((i+1)); done > big");
  assert.deepEqual(await file("d/env"), { out: "A='1'\n" });
  assert.deepEqual(await file("link"), { out: "A='1'\n" });
  assert.deepEqual(await file("abs"), { out: "A='1'\n" });
  assert.deepEqual(await file("big"), { out: big });
  for (const name of ["nothing", "out", "../other/secret"]) assert.deepEqual(await file(name), { error: "no such file or directory" });
  assert.deepEqual(await file("env", "work/d"), { error: "no such file or directory" });
  for (const name of ["pipe", "d"]) assert.deepEqual(await file(name), { error: "not a regular file, or too large" });
});

const MiB = 2 ** 20;
// a file of n MiB in a tmpfs takes RAM until it is deleted
const fill = (n, file = "/dev/shm/x") => `dd if=/dev/zero of=${file} bs=1M count=${n} 2>/dev/null`;
const total = async (pod) => Number(/^MemTotal: +(\d+) kB$/m.exec((await exec(pod, 0, "cat", "/proc/meminfo")).out)[1]) / 1024;
const setLimit = async (pod, mib) => {
  const bytes = mib * MiB + pod.room;
  pod.control.length = 0;
  pod.line.send(`memory ${bytes}`);
  return (await pod.wait("memory", (l) => l.startsWith(`memory ${bytes}`))).split(" ").slice(2).join(" ");
};

test("the kernel takes RAM when a program needs it, and the limit changes while it runs", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }], { memory: 512 * MiB }, { memory: 1024 * MiB, reserve: 1024 * MiB });
  const limit = (mib) => setLimit(pod, mib);
  // the kernel of a node is larger
  const near = async (mib) => { const got = await total(pod); assert.ok(got > mib * 0.85 - (cpus ? 4 : 0) && got <= mib, `MemTotal ${got} of ${mib} MiB`); };
  await near(512);
  assert.equal(await limit(1024), "");
  await near(1024);
  assert.equal((await exec(pod, 0, "sh", "-c", `mount -o remount,size=900m /dev/shm 2>/dev/null; ${fill(400)}; md5sum < /dev/shm/x`)).out,
    `${createHash("md5").update(Buffer.alloc(400 * MiB)).digest("hex")}  -\n`);
  assert.match(await limit(256), /busy/i);
  await near(1024);
  await exec(pod, 0, "rm", "/dev/shm/x");
  // the RAM that the programs gave back can go, and come again
  for (const mib of [256, 128, 900]) {
    assert.equal(await limit(mib), "");
    await near(mib);
  }
  assert.equal((await exec(pod, 0, "sh", "-c", `${fill(400)}; stat -c %s /dev/shm/x`)).out, `${400 * MiB}\n`);
});

test("a limit below what the programs use is refused, and no program dies for it", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: ["sh", "-c", `${fill(100)}; for i in 1 2 3; do while ${fill(2, "/dev/shm/$i")}; do rm /dev/shm/$i; done & done; echo ready; wait`] }],
    {}, { memory: 300 * MiB, reserve: 300 * MiB });
  await pod.wait("ready", () => /ready/.test(pod.console()));
  for (let i = 0; i < 100; i++) assert.match(await setLimit(pod, 60), /busy/i);
  assert.equal((await exec(pod, 0, "stat", "-c", "%s", "/dev/shm/x")).out, `${100 * MiB}\n`);
});

test("a limit above what the programs use is taken right after they gave back memory", { skip: skip || (!env.KTEST_STATIC && "KTEST_STATIC is not set"), timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }], {}, { memory: 1024 * MiB, reserve: 1024 * MiB, files: { "ktest.bin/init": fs.readFileSync(env.KTEST_STATIC) } });
  for (let i = 0; i < 3; i++) {
    assert.equal((await exec(pod, 0, "/ktest.bin/init", "free-memory")).out, "ktest: all ok\n");
    assert.equal(await setLimit(pod, 80), "");
    assert.equal(await setLimit(pod, 1000), "");
  }
});

test("a cache of files does not take the RAM that programs may have", { skip, timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }], {}, { memory: 1024 * MiB, reserve: 1024 * MiB });
  const { out } = await exec(pod, 0, "sh", "-c", `${fill(500, "/big")}; sync; dd if=/big of=/dev/null bs=1M 2>&1 | grep copied; grep ^Cached: /proc/meminfo; ${fill(300)}; stat -c %s /dev/shm/x`);
  const [read, cached, shm] = out.split("\n");
  assert.ok(read.startsWith(`${500 * MiB} bytes`), read);
  assert.equal(shm, `${300 * MiB}`);
  assert.ok(Number(cached.match(/\d+/)[0]) < 256 * 1024, cached);
});

test("a long system call leaves the CPU to other programs, and the host its turns", { skip: skip || (!env.KTEST_STATIC && "KTEST_STATIC is not set"), timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }], {}, { files: { "ktest.bin/init": fs.readFileSync(env.KTEST_STATIC) } });
  const before = pod.vm.stats.yields, t0 = performance.now();
  const { out } = await exec(pod, 0, "/ktest.bin/init", "long-calls");
  const turns = pod.vm.stats.yields - before, ms = performance.now() - t0;
  assert.match(out, /^ktest: all ok$/m, out);
  assert.ok(turns > ms / 50, `${turns} turns of the host in ${ms} ms`);
});

test("the rings of tcpdump work while the RAM is full of cached files", { skip: skip || (!env.KTEST_STATIC && "KTEST_STATIC is not set"), timeout: 60000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }], {}, { memory: 128 * MiB, files: { "ktest.bin/init": fs.readFileSync(env.KTEST_STATIC) } });
  await exec(pod, 0, "sh", "-c", `${fill(300, "/big")}; cat /big > /dev/null`);
  const { out } = await exec(pod, 0, "/ktest.bin/init", "packet-rings");
  assert.match(out, /^ktest: all ok$/m, out);
});

test("a container cannot cut the line between init and the host", { skip, timeout: 30000 }, async (t) => {
  const pod = await start(t, [{ args: SLEEP }]);
  // the end of a session hangs its terminal up
  await exec(pod, 0, "setsid", "sh", "-c", "exec 3</dev/hvc1");
  pod.line.send("kill 0 9");
  assert.equal(await pod.wait("exit 0", (l) => l.startsWith("exit 0 "), 10000), "exit 0 137");
});

test("out of memory ends the container, the others go on", { skip, timeout: 60000 }, async (t) => {
  // tail keeps the last line, which never ends; the shell would go on after it
  const pod = await start(t, [{ args: SLEEP }, { args: ["sh", "-c", "tail /dev/zero; echo went on"] }], {}, { memory: 1024 * MiB, reserve: 1024 * MiB });
  assert.equal(await pod.wait("exit 1", (l) => l.startsWith("exit 1 ")), "exit 1 137");
  assert.ok(pod.control.includes("oom 1"), pod.control.join("|"));
  assert.doesNotMatch(pod.console(), /went on/);
  assert.equal((await exec(pod, 0, "echo", "fine")).out, "fine\n");
  // a kill is no lack of memory
  pod.control.length = 0;
  pod.line.send("kill 0 9");
  assert.equal(await pod.wait("exit 0", (l) => l.startsWith("exit 0 ")), "exit 0 137");
  assert.ok(!pod.control.includes("oom 0"));
});

test("out of memory ends a program whose own pages are the last ones", { skip: skip || (!env.KTEST_STATIC && "KTEST_STATIC is not set"), timeout: 30000 }, async (t) => {
  // two pages of its file take the place of each other: the kernel hung, and no message came through
  const pod = await start(t, [{ args: ["/ktest.bin/init", "take-all-memory"] }], {}, { files: { "ktest.bin/init": fs.readFileSync(env.KTEST_STATIC) } });
  assert.equal(await pod.wait("exit 0", (l) => l.startsWith("exit 0 "), 20000), "exit 0 137");
  assert.ok(pod.control.includes("oom 0"), pod.control.join("|"));
});
