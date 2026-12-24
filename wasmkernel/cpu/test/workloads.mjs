// SPDX-License-Identifier: MIT
// The workloads of bench.mjs and bench-browser.mjs.
export const data = (n) => { const b = new Uint8Array(n); let x = 12345; for (let i = 0; i < n; i++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; b[i] = (x >>> 16) & (i & 4096 ? 255 : 15); } return b; };

export const workloads = {
  // [program, argv, bytes of stdin]; the busybox ones run the same on v86 (--v86)
  hello: ["busybox", ["echo", "hello"]],
  shloop: ["busybox", ["sh", "-c", "i=0; while [ $i -lt 10000 ]; do i=$((i+1)); done; echo $i"]],
  sha256: ["busybox", ["sha256sum"], 4 << 20],
  md5: ["busybox", ["md5sum"], 4 << 20],
  gzip: ["busybox", ["gzip", "-c"], 2 << 20],
  awk: ["busybox", ["awk", 'BEGIN { x=0; for (i=1;i<=30000;i++) x+=sqrt(i)/3.7+i%7; printf "%.3f\\n", x }']],
  seq: ["busybox", ["seq", "1", "200000"]],
  int: ["prog", ["work", "3000000", "7"]],
  mem: ["prog", ["mem", "200"]],
  fp: ["prog", ["fploop", "2000000"]],
  neon: ["prog", ["neon", "300"]],
};

