// Real root file systems and threads on the kernel: a musl root (Alpine), a glibc root
// (Debian) with the C tests of user/ktest.c (memory, signals, threads, ptrace), and a
// static Go program. Each test needs files from outside and is skipped without them:
//   ALPINE_ROOT   alpine-minirootfs-*-aarch64.tar.gz
//   DEBIAN_ROOT   `docker export` of debian:stable-slim for linux/arm64
//   KTEST         aarch64-linux-gnu-gcc -O2 -pthread user/ktest.c
//   KTEST_STATIC  the same with -static
//   SMPTEST       aarch64-linux-gnu-gcc -O2 -static -pthread user/smptest.c
//   GOTEST        CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build ./user/gotest
//   BUSYBOX       a static linux/arm64 busybox (for the last two)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boot } from "../host/kernel.mjs";
import { cpio } from "../host/cpio.mjs";
import { tarRoot } from "./tarroot.mjs";
import { kernel } from "./smp.mjs";

const env = process.env;
const need = (...names) => names.filter((n) => !env[n]).map((n) => n + " is not set").join(", ") || false;
const noWarnings = "dmesg | grep -E 'WARNING|BUG:|Call Trace|segfault' ; echo warnings=$?";

async function run(entries, script, { memory = 512 << 20 } = {}) {
  const have = new Set(entries.map((e) => e.name));
  const initrd = cpio([
    ...entries.filter((e) => !["init", "dev/console", "dev/null"].includes(e.name)),
    ...["dev", "proc", "sys", "tmp"].filter((d) => !have.has(d)).map((name) => ({ name, dir: true })),
    { name: "dev/console", dev: [5, 1] },
    { name: "dev/null", dev: [1, 3], mode: 0o666 },
    { name: "init", mode: 0o755, data: "#!/bin/sh\nmount -t proc proc /proc\nmount -t tmpfs tmp /tmp\n" + script + "\n" },
  ]);
  let out = "";
  const vm = await boot({
    ...await kernel(),
    initrd, memory, cmdline: "console=hvc0 quiet panic=-1",
    // JIT_THRESHOLD=1: every page is compiled at its first jump
    jit: env.JIT !== "0", jitThreshold: Number(env.JIT_THRESHOLD ?? 0),
    write: (bytes) => { out += Buffer.from(bytes).toString(); },
  });
  await vm.done;
  return out;
}

const file = (name, from) => ({ name, mode: 0o755, data: fs.readFileSync(from) });

test("a musl root: Alpine", { skip: need("ALPINE_ROOT") }, async () => {
  const out = await run(tarRoot(env.ALPINE_ROOT), `cat /etc/alpine-release; uname -m; apk --version
grep -c ld-musl /proc/self/maps; seq 1 100 | awk '{s+=$1} END {print "sum=" s}'
${noWarnings}`);
  assert.match(out, /^3\.\d+\.\d+\r?\naarch64\r?\napk-tools /m, out);
  assert.match(out, /^sum=5050\r?$/m, out);
  assert.match(out, /^warnings=1\r?$/m, out);
});

test("a glibc root: Debian, with memory, signals, threads and ptrace", { skip: need("DEBIAN_ROOT", "KTEST", "KTEST_STATIC") }, async () => {
  const out = await run([...tarRoot(env.DEBIAN_ROOT), file("ktest", env.KTEST), file("ktest-static", env.KTEST_STATIC)],
    `cat /etc/debian_version; /ktest; echo dynamic=$?; /ktest-static; echo static=$?\n${noWarnings}`);
  assert.doesNotMatch(out, /^FAIL/m, out);
  assert.match(out, /^dynamic=0\r?$/m, out);
  assert.match(out, /^static=0\r?$/m, out);
  assert.match(out, /^warnings=1\r?$/m, out);
});

// a root with busybox and one more program
const small = (name, from) => [
  ...["bin", "dev", "proc", "tmp"].map((d) => ({ name: d, dir: true })),
  file("bin/busybox", env.BUSYBOX),
  ...["sh", "mount", "ifconfig", "dmesg", "grep", "echo"].map((a) => ({ name: "bin/" + a, link: "busybox" })),
  file(`bin/${name}`, from),
];

test("what CPUs share: memory and its order, code, translations, the clock", { skip: need("BUSYBOX", "SMPTEST") }, async () => {
  const out = await run(small("smptest", env.SMPTEST), `/bin/smptest\n${noWarnings}`);
  assert.doesNotMatch(out, /^FAIL/m, out);
  assert.match(out, /^0 failed\r?$/m, out);
  assert.match(out, /^warnings=1\r?$/m, out);
});

test("a Go program: goroutines on threads, signals, preemption, TCP", { skip: need("BUSYBOX", "GOTEST") }, async () => {
  const out = await run(small("gotest", env.GOTEST), `ifconfig lo 127.0.0.1 up; /bin/gotest; echo rc=$?\n${noWarnings}`, { memory: 256 << 20 });
  assert.doesNotMatch(out, /^FAIL/m, out);
  assert.match(out, /^gotest: all ok arm64\r?\nrc=0\r?$/m, out);
  assert.match(out, /^warnings=1\r?$/m, out);
});
