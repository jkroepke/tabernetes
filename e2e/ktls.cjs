// nginx with TLS in a pod, which uses kernel TLS without a setting (ctab/ktls.ts): for check.cjs, and for node.cjs on a real node.
// The statistics of kernel TLS are those of the network of the pod.
const setup = `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=localhost -keyout /tmp/key -out /tmp/crt 2>/dev/null &&
head -c 3000000 /dev/urandom > /usr/share/nginx/html/f &&
echo "server { listen 443 ssl; ssl_certificate /tmp/crt; ssl_certificate_key /tmp/key; root /usr/share/nginx/html; }" > /etc/nginx/conf.d/tls.conf &&
exec nginx -g "daemon off;"`;

/** the command that starts the pod tls; env: more variables */
exports.pod = (spec = {}, env = []) => `kubectl apply -f - <<'EOF'
${JSON.stringify({ apiVersion: "v1", kind: "Pod", metadata: { name: "tls" }, spec: { ...spec, containers: [{ name: "tls", image: "nginx", command: ["sh", "-c", setup], env, readinessProbe: { tcpSocket: { port: 443 }, periodSeconds: 1 } }] } })}
EOF`;
/** prints "same <connections that send with kernel TLS>" */
exports.ask = "kubectl exec tls -- sh -c 'curl -sk https://localhost/f | cmp - /usr/share/nginx/html/f && echo same $(sed -n \"s/^TlsTxSw[^0-9]*//p\" /proc/net/tls_stat)'";
