// The workloads of pod-bench.mjs and of the page in browser/: [image, container]. No Node.js API.
import { PATH } from "./pod.mjs";

// the scripts of tools/pod-bench/core.mjs of jkroepke/v86
const CPU_SCRIPT = "i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done; cat /bin/busybox /bin/busybox /bin/busybox /bin/busybox > /tmp/b; gzip -c /tmp/b > /tmp/b.gz; gunzip -c /tmp/b.gz | sha256sum; sha256sum /tmp/b; echo done";
const GLIBC_SCRIPT = "find / -xdev -name '*.pm' | xargs cat > /tmp/a; cat /tmp/a /tmp/a /tmp/a /tmp/a > /tmp/b; grep -c sub /tmp/b; grep -ci 'return undef' /tmp/b; sort /tmp/b | uniq | wc -l; tr a-z A-Z < /tmp/b | grep -c SUB; sed 's/my /our /g' /tmp/b | wc -c; awk '{n+=length($0)} END {print n}' /tmp/b; cut -c1-20 /tmp/b | sort -u | wc -l; cmp /tmp/b /tmp/b; sha256sum /tmp/b; sha256sum < /tmp/b; echo done";
const WARM_SCRIPT = "httpd -p 127.0.0.1:8080 -h /etc; for i in 1 2 3 4 5 6 7 8; do wget -q -O /tmp/p http://127.0.0.1:8080/passwd; ls -l /usr/bin /lib > /dev/null; cat /etc/* 2>/dev/null | gzip | wc -c > /dev/null; done; find / -xdev > /tmp/b; sha256sum /tmp/b; sha256sum < /tmp/b; echo done";
// many files: every file of the image is read once (what a first start of a large program does)
const FILES_SCRIPT = "find /usr /etc /var /bin /sbin /lib -xdev -type f | xargs cat | wc -c; find / -xdev | wc -l; echo done";
// a web server and one request to it
const NODE_SCRIPT = "const http = require('http'); const s = http.createServer((q, r) => r.end(JSON.stringify({ a: [1, 2, 3] }))); s.listen(8080, () => http.get('http://127.0.0.1:8080', (r) => { r.resume(); r.on('end', () => { console.log('done'); s.close(); }); }));";
// the speed of OpenSSL with blocks of 8 KiB: the console has a line +F:<n>:<name>:<bytes per second> for each
const CRYPTO_SCRIPT = "for a in aes-128-gcm aes-256-gcm aes-128-ctr aes-128-cbc sha1 sha256 sha512; do openssl speed -elapsed -mr -seconds 1 -bytes 8192 -evp $a 2>/dev/null | grep ^+F; done; echo done";
const nginx = { args: ["/docker-entrypoint.sh", "nginx", "-g", "daemon off;"], env: [PATH, "NGINX_VERSION=1"], http: 80 };
const sh = (script) => ({ args: ["/bin/sh", "-c", script], env: [PATH] });
export const workloads = {
  nginx: ["nginx", nginx], "nginx-alpine": ["nginx-alpine", nginx],
  glibc: ["nginx", sh(globalThis.process?.env?.SCRIPT ?? GLIBC_SCRIPT)], files: ["nginx", sh(FILES_SCRIPT)], crypto: ["nginx", sh(CRYPTO_SCRIPT)],
  // four busy shells at once, for a kernel with more CPUs
  parallel: ["alpine", sh("nproc; for i in 1 2 3 4; do (j=0; while [ $j -lt 100000 ]; do j=$((j+1)); done) & done; wait; echo done")],
  // disk I/O (test/user/iobench.c): a large file of the image, then files that the pod writes
  io: ["postgres", { args: ["/bin/iobench", "/tmp", globalThis.process?.env?.IO_MIB ?? "128", "/usr/lib/aarch64-linux-gnu/libLLVM.so.19.1"], env: [PATH], files: { "bin/iobench": "iobench" } }],
  // the start of a large program: the imports of a Python web server
  python: ["python-3.14-slim", { args: ["python3", "-c", "import http.server, ssl, sqlite3, json; print('done')"], env: [PATH] }],
  warm: ["alpine", sh(WARM_SCRIPT)], cpu: ["alpine", sh(globalThis.process?.env?.SCRIPT ?? CPU_SCRIPT)], tiny: ["alpine", sh("echo done")],
  // the workloads of browser/trace.cjs beside nginx and python. until: the console says so
  busybox: ["busybox", sh(CPU_SCRIPT)],
  node: ["node-24-slim", { args: ["node", "-e", NODE_SCRIPT], env: [PATH] }],
  // test/user/Hello.java, compiled by `javac --release 21 -d $BIN`
  java: ["eclipse-temurin-21-jre", { args: ["/opt/java/openjdk/bin/java", "-cp", "/tmp", "Hello"], env: [PATH, "JAVA_HOME=/opt/java/openjdk"], files: { "tmp/Hello.class": "Hello.class" } }],
  postgres: ["postgres-18", { args: ["docker-entrypoint.sh", "postgres"], env: [PATH + ":/usr/lib/postgresql/18/bin", "PGDATA=/var/lib/postgresql/18/docker", "LANG=en_US.utf8", "PG_MAJOR=18", "POSTGRES_PASSWORD=x"], until: "init process complete[^]*ready to accept connections" }],
  mysql: ["mysql-8.4", { args: ["docker-entrypoint.sh", "mysqld"], env: [PATH, "MYSQL_MAJOR=8.4", "MYSQL_ROOT_PASSWORD=x"], until: "init process done[^]*ready for connections" }],
};
