// A pod with several containers on the kernel: init (../init/init.c) gives each its PID and mount
// namespace. Skipped without its files:
//   INIT     the init of tabernetes
//   IMAGES   directory with the images of test/pull.sh (busybox)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadImage, tabfsRoot } from "./image.mjs";
import { filesIndex, modes } from "../host/tabfs.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";
import { warmRoot } from "../api/machine.mjs";

const env = process.env;
const dist = env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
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

const SLEEP = ["sh", "-c", "echo pid $$; exec sleep 1000"];

// a pod with the containers cs (args, and more fields of init's config), all of the busybox image;
// before(pod) runs before "go"
async function start(t, cs, conf = {}, before) {
  const kernel = { cpu: fs.readFileSync(path.join(dist, "a64-cpu.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")) };
  const image = loadImage(path.join(env.IMAGES, "busybox"));
  const one = podConfig({ args: [] }), dir = (i) => `/.tabernetes/c/${i}`;
  const container = (c, i, root) => ({ name: `c${i}`, root, env: [PATH], cwd: "/", user: "", console: i === 0, ...c });
  let mounts;
  if (cs.length === 1) {
    mounts = tabfsRoot(image, podFiles({ ...one, containers: [container(cs[0], 0, "/")], ...conf })).mounts;
  } else {
    const all = { ...one, containers: cs.map((c, i) => container(c, i, dir(i))), fs: cs.map((_, i) => ({ path: dir(i), options: `index=${i + 1}` })), start: cs.map((_, i) => String(i)), ...conf };
    mounts = [[filesIndex(Object.fromEntries(Object.entries(podFiles(all)).map(([p, data]) => [p, { mode: modes.S_IFREG | 0o644, mtime: 0, data }])))],
      ...cs.map(() => tabfsRoot(image).mounts[0])];
  }
  const pod = await startPod({ kernel, init: fs.readFileSync(env.INIT), memory: 128 << 20, tabfs: { mounts } });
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
  return pod;
}

async function until(pred, what) {
  for (const end = Date.now() + 20000; !pred();) {
    if (Date.now() > end) throw new Error("timeout: " + what());
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// the processes that container i sees, once its shells became the programs that they exec (also in /proc/<pid>/comm)
async function ps(pod, i) {
  for (;;) {
    const { out } = await exec(pod, i, "ps", "-o", "pid,args");
    const all = out.trim().split("\n").slice(1).map((l) => l.trim().replace(/\s+/g, " ")).filter((l) => !l.endsWith(" ps -o pid,args"));
    if (!all.some((l) => /; exec | \{sh\} /.test(l))) return all;
  }
}

// "warm" goes to a machine that the page throws away (exercise of ../api/machine.mjs): init starts a pod
// of its own there, in a child, so that the kernel has run the code of a pod start before the first pod.
test("warm starts a pod of its own and leaves the machine as it was", { skip, timeout: 60000 }, async (t) => {
  const warm = async (pod) => { pod.line.send("warm"); await pod.wait("warmed", (l) => l === "warmed"); };
  // the root that exercise gives the machine: the program of the pod is init itself, read from tabfs
  const kernel = { cpu: fs.readFileSync(path.join(dist, "a64-cpu.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")) };
  const init = fs.readFileSync(env.INIT);
  const spare = await startPod({ kernel, init, memory: 128 << 20, tabfs: { mounts: [warmRoot(init)] } });
  t.after(() => spare.vm.halt());
  await warm(spare);
  assert.ok(spare.stats.tabfs.reads > 0, "the program of the pod of warm comes from tabfs");
  // A machine with an image has no such program: warm runs it in init, and the pod starts after it
  // with its own address, route and mounts.
  const pod = await start(t, [{ args: SLEEP }], {}, warm);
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
  const all = (await ps(pod, 1)).map((l) => l.replace(/^\d+ /, ""));
  assert.ok(all.includes("sleep 1000") && all.includes("sleep 2000") && all[0].includes("init"), all.join("\n"));
  pod.line.send("kill 0 15");
  await pod.wait("exit", (l) => l === "exit 0 143");
});
