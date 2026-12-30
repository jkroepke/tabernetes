// Kernel TLS (net/tls of the kernel) with real programs: nginx sends and receives with it, and the
// records go to Web Crypto (drivers/crypto/wasm_gcm.c, host/gcm.ts). curl has TLS in OpenSSL on the other side:
// it gives OpenSSL no socket.
// Needs IMAGES (nginx of test/pull.sh), INIT, and openssl on the host for a certificate.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { loadImage, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles } from "./pod.mjs";
import { dist, kernel as loadKernel } from "./smp.mjs";

const env = process.env, skip = env.IMAGES ? false : "IMAGES is not set";

const nginx = `worker_processes 1; error_log /dev/stderr warn; events {}
http {
  access_log off; sendfile on; root /srv; ssl_certificate /etc/cert.pem; ssl_certificate_key /etc/key.pem;
  server { listen 8443 ssl; ssl_conf_command Options KTLS; }
  server { listen 8444 ssl; ssl_conf_command Options KTLS; location / { proxy_pass http://127.0.0.1:8080; } }
  server { listen 8080; }
  # nginx is the client here, and receives
  proxy_ssl_conf_command Options KTLS;
  server { listen 8081; location / { proxy_pass https://127.0.0.1:8443; proxy_ssl_protocols TLSv1.2; proxy_ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256; } }
  server { listen 8082; location / { proxy_pass https://127.0.0.1:8443; proxy_ssl_protocols TLSv1.3; } }
}`;
// a file goes out with sendfile, and proxy_pass writes the answer
const script = `
head -c 5000000 /dev/urandom > /srv/big
for n in 1 1000 5000 17000 100000; do head -c $n /srv/big > /srv/$n; done
nginx; until curl -s localhost:8080/1 > /dev/null; do sleep 0.05; done
for tls in "--tls-max 1.2 --ciphers ECDHE-ECDSA-AES128-GCM-SHA256" "--tlsv1.3 --tls13-ciphers TLS_AES_128_GCM_SHA256" "--tlsv1.3 --tls13-ciphers TLS_AES_256_GCM_SHA384"; do
  for port in 8443 8444; do for f in 1 1000 5000 17000 100000 big; do
    curl -sk --http1.1 $tls https://localhost:$port/$f | cmp - /srv/$f && echo same || echo "differs: $tls $port $f"
  done; done
done
for port in 8081 8082; do for f in 1 1000 5000 17000 100000 big; do
  curl -s http://localhost:$port/$f | cmp - /srv/$f && echo same || echo "differs: $port $f"
done; done
# a cipher that the kernel has not stays in OpenSSL
curl -sk --tlsv1.3 --tls13-ciphers TLS_CHACHA20_POLY1305_SHA256 https://localhost:8443/big | cmp - /srv/big && echo same
# side by side, and half of them end in the middle
for i in 1 2 3 4; do
  (curl -s http://localhost:808$((i % 2 + 1))/big | cmp - /srv/big && echo same) &
  curl -sk https://localhost:8443/big | head -c 200000 > /dev/null &
done
wait $(jobs -p)
# a busy program lets the answers of Web Crypto in
(while :; do :; done) & busy=$!
s=$(date +%s%N)
curl -sk https://localhost:8444/big | cmp - /srv/big && echo same
echo "busy $((($(date +%s%N) - s) / 1000000)) ms"
kill $busy
grep -E "CurrTxSw|CurrRxSw|TxSw|RxSw|Error" /proc/net/tls_stat`;

test("kernel TLS: nginx and curl, the records go to Web Crypto", { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tls-")), pem = (n) => path.join(dir, n);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", pem("key"), "-out", pem("cert")], { stdio: "ignore" });
  const image = loadImage(path.join(env.IMAGES, "nginx"));
  const conf = podConfig({ args: ["/bin/sh", "-c", script], env: image.config.Env, user: "0" });
  const files = { ...podFiles(conf), "etc/nginx/nginx.conf": nginx, "etc/cert.pem": fs.readFileSync(pem("cert")), "etc/key.pem": fs.readFileSync(pem("key")), "srv/empty": "" };
  fs.rmSync(dir, { recursive: true });
  const pod = await startPod({ kernel: await loadKernel(), init: fs.readFileSync(env.INIT ?? path.join(dist, "init")), tabfs: tabfsRoot(image, files), memory: 512 << 20 });
  try {
    await pod.go();
    await pod.wait("the end", (l) => l.startsWith("exit "), 120000);
    const out = pod.console().replaceAll("\r", ""), stat = (name) => Number(out.match(new RegExp(`^${name}\\s+(\\d+)$`, "m"))?.[1]);
    assert(!out.includes("differs") && !/\bEOF\b/.test(out), out);
    assert.equal(out.match(/^same$/gm)?.length, 36 + 12 + 1 + 4 + 1, out);
    assert.deepEqual([stat("TlsCurrTxSw"), stat("TlsCurrRxSw"), stat("TlsDecryptError")], [0, 0, 0], out);
    assert(stat("TlsTxSw") >= 60 && stat("TlsRxSw") >= 60, out);
    // the large file 13 times out and 6 times in, and a record has at most 16 KiB
    const { requests, decrypted } = pod.stats.gcm, busy = Number(out.match(/^busy (\d+) ms$/m)[1]);
    assert(requests - decrypted > 12 * 5e6 / 16384 && decrypted >= 6 * 5e6 / 16384, `Web Crypto had ${requests} records, ${decrypted} to decrypt`);
    // 1.6 s when each record waits for the next turn of the host, after 5 ms, and up to 0.9 s on a busy computer
    assert(busy < 1300, `${busy} ms beside a busy program`);
  } finally { pod.vm.halt(); }
});
