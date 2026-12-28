#!/usr/bin/env node
// An initramfs with a static busybox (linux/arm64) and an init script.
//   mkinitramfs.mjs <busybox> <out.cpio> [init script file] [name=file ...]
import fs from "node:fs";
import { cpio } from "../host/cpio.mjs";

const [busybox, out, initFile, ...extra] = process.argv.slice(2);
const applets = ["sh", "ls", "cat", "echo", "true", "false", "mount", "ps", "uname", "sleep", "seq", "wc", "head", "sha256sum",
  "dmesg", "free", "kill", "env", "time", "mkdir", "rm", "grep", "sed", "awk", "gzip", "find", "dd", "date", "id", "poweroff", "md5sum", "tail", "sysctl", "awk", "wget", "nc", "ifconfig", "ip", "ping", "httpd", "vi", "top", "stat", "df", "ln", "cp", "mv", "touch", "chmod", "test", "expr", "tr", "sort", "uniq", "cut", "xargs", "tar", "gunzip", "hostname", "nproc"];
const init = initFile ? fs.readFileSync(initFile, "utf8") : `#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sys /sys
exec /bin/sh
`;
const entries = [
  ...["bin", "dev", "proc", "sys", "tmp", "etc", "root"].map((name) => ({ name, dir: true })),
  { name: "dev/console", dev: [5, 1] },
  { name: "dev/null", dev: [1, 3], mode: 0o666 },
  { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(busybox) },
  ...applets.map((a) => ({ name: "bin/" + a, link: "busybox" })),
  { name: "etc/passwd", data: "root:x:0:0:root:/root:/bin/sh\n" },
  { name: "init", mode: 0o755, data: init },
  ...extra.map((e) => { const [name, file] = e.split("="); return { name, mode: 0o755, data: fs.readFileSync(file) }; }),
];
fs.writeFileSync(out, cpio(entries));
