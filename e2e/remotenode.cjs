#!/usr/bin/env node
// Another browser as a node with a real kubelet (join --remote --kubelet real, web/src/realnode.js), on
// the real page (page.mjs, as for node.cjs): the connections of its kubelet, its pods and those of the tab
// and of a real node in the tab (join --here), a reload of the other browser, a phone and unjoin.
// Takes about two minutes and 4 GB of memory.
//
//   node remotenode.cjs [URL of page.mjs]
//   GUEST=firefox   the other browser is the one of FIREFOX (tab.cjs), the cluster stays in Chromium
//
// The node image must have the agent of this tree, as for node.cjs.
const { ntfy, openGuest, openTab } = require("./tab.cjs");

const url = process.argv[2] ?? "http://127.0.0.1:8079";
const t0 = Date.now();
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${name}${ok ? "" : `: ${String(detail).trim().slice(-600)}`}`);
}
const pod = (name, node) => `
apiVersion: v1
kind: Pod
metadata: {name: ${name}}
spec:
  nodeName: ${node}
  terminationGracePeriodSeconds: 0
  containers:
  - name: c
    image: busybox
    command: [sh, -c, "mkdir /w; echo hello-${name} | tee /w/index.html; head -c 8388608 /dev/urandom > /w/f; exec httpd -f -p 8080 -h /w"]
---`;

(async () => {
  const relay = await ntfy(), say = process.env.VERBOSE ? console.log : () => {};
  const { FIREFOX } = process.env;
  delete process.env.FIREFOX;
  const tab = await openTab({ url, log: say });
  if (process.env.GUEST === "firefox") process.env.FIREFOX = FIREFOX;
  const invite = () => tab.page.evaluate(async (via) => (await globalThis.tabernetesTerminal.nodes.join({ remote: true, kubelet: "real", relay: via }, async () => true)).url, relay.url);
  const isReady = (name) => tab.until(`kubectl get node ${name} -o wide --no-headers`, (x) => / Ready /.test(x.out), 90000);
  let guest, phone;
  try {
    await tab.type(`join --remote --kubelet real --relay ${relay.url}\r`);
    const text = await tab.shows((t) => /Waiting for the browser/.test(t));
    const link = text.slice(text.lastIndexOf("any browser: ") + 13, text.lastIndexOf("That browser runs")).replace(/\s/g, "");
    guest = await openGuest(link, say);
    await guest.press();
    await guest.shows(/is the node node-1/);
    await tab.shows((t) => /node-1 joined/.test(t));
    let r = await isReady("node-1");
    check("the other browser is a real node", r.ok && /containerd:/.test(r.out), r.out + await guest.text());
    await guest.shows(/It is Ready/, 5000).then(() => check("its page says so", true), (e) => check("its page says so", false, e.message));
    r = await tab.sh("kubectl get node node-1 -o jsonpath='{.status.capacity.cpu}'");
    check(`it has ${r.out} CPUs`, process.env.GUEST === "firefox" ? r.out === "1" : Number(r.out) > 1, r.out);
    const seen = await tab.page.evaluate(() => globalThis.cluster?.nodes?.find((n) => n.name === "node-1"));
    check("cluster.nodes has it as remote", seen?.remote === true && seen.state === "connected", JSON.stringify(seen));

    await tab.type("join --here\r");
    r = await isReady("node-2");
    check("a real node in the tab joins too", r.ok, r.out);
    const nodes = { tab: "tab-1", remote: "node-1", here: "node-2" }, names = Object.keys(nodes);
    await tab.sh(`kubectl apply -f - <<'EOF'${names.map((n) => pod(n, nodes[n])).join("")}\nEOF`);
    r = await tab.sh("kubectl wait --for=condition=Ready pod --all --timeout=90s");
    check("a pod on each", !r.code, r.out);
    r = await tab.until("kubectl logs remote", (x) => /hello-remote/.test(x.out), 10000);
    check("logs", r.ok, r.out);
    r = await tab.sh("kubectl exec remote -- sh -c 'uname -m; exit 3'");
    check("exec", /aarch64/.test(r.out) && r.code === 3, `${r.code} ${r.out}`);
    const ips = {}, sums = {};
    for (const n of names) {
      ips[n] = (await tab.sh(`kubectl get pod ${n} -o jsonpath='{.status.podIP}'`)).out.trim();
      sums[n] = (await tab.sh(`kubectl exec ${n} -- md5sum /w/f`)).out.slice(0, 32);
      const more = "for i in 1 2 3; do md5sum /w/f; done; sha1sum /w/f; sha256sum /w/f; cat /w/f | md5sum; wc -c /w/f; ls -l --full-time /w/f; date; cksum /w/f";
      console.log("DIAG", n, "first", sums[n], (await tab.sh(`kubectl exec ${n} -- sh -c '${more}'`)).out);
    }
    for (const from of names) for (const to of names) {
      if (from === to) continue;
      // flannel has its routes a moment after the node is Ready
      r = await tab.until(`kubectl exec ${from} -- wget -T 5 -qO- http://${ips[to]}:8080`, (x) => x.out.includes(`hello-${to}`), 20000);
      const t = Date.now();
      const large = r.ok && await tab.sh(`kubectl exec ${from} -- sh -c 'wget -T 30 -qO- http://${ips[to]}:8080/f | md5sum'`);
      check(`${from} -> ${to}, 8 MiB in ${Date.now() - t} ms`, r.ok && large.out.startsWith(sums[to]), `${r.out} ${large?.out}`);
    }

    for (const n of names) console.log("DIAG later", n, (await tab.sh(`kubectl exec ${n} -- sh -c 'md5sum /w/f; sha1sum /w/f; sha256sum /w/f; cksum /w/f; wc -c /w/f'`)).out);
    return;
    const next = await guest.page.evaluate(() => location.href);
    await guest.page.goto("about:blank");
    r = await tab.until("kubectl get nodes", (x) => !x.out.includes("node-1"), 15000);
    check("the node leaves with its page", r.ok, r.out);
    await guest.page.goto(next);
    await guest.shows(/is the node node-\d/);
    const name = /is the node (node-\d)/.exec(await guest.text())[1];
    r = await isReady(name);
    check("a reload joins again", r.ok, r.out);

    // a node that ends by itself: its agent stops
    const second = await openGuest(await invite(), say);
    await second.press();
    await second.shows(/is the node node-\d/);
    const ends = /is the node (node-\d)/.exec(await second.text())[1];
    await isReady(ends);
    await tab.sh(`kubectl run kill --image=busybox --restart=Never --overrides='{"spec":{"nodeName":"${ends}","hostPID":true,"containers":[{"name":"kill","image":"busybox","securityContext":{"privileged":true},"command":["sh","-c","kill 1; sleep 60"]}]}}'`);
    const over = await second.shows(/is not in the cluster/, 30000).then(() => "", (e) => e.message);
    check("the page tells when the node ends", !over, `${over} ${(await tab.sh("kubectl get pods -o wide; kubectl logs kill")).out}`);
    r = await tab.until("kubectl get nodes", (x) => !x.out.includes(ends), 10000);
    check("and the node leaves the cluster", r.ok, r.out);
    await second.close();

    phone = await openGuest(await invite(), say, { options: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1" } });
    await phone.press();
    const no = await phone.shows(/more than a phone or tablet gives a page/).then(() => "", (e) => e.message);
    check("a phone is refused", !no, no);

    await tab.type(`unjoin ${name}\r`);
    await guest.shows(/removed this browser/).then(() => check("unjoin", true), (e) => check("unjoin", false, e.message));
    r = await tab.until("kubectl get nodes", (x) => !x.out.includes(name), 10000);
    check("the node is gone", r.ok, r.out);
  } catch (e) {
    check("the test", false, `${e.stack} ${await guest?.text().catch(() => "")}`);
  } finally {
    await phone?.close();
    await guest?.close();
    await tab.close();
    relay.close();
  }
  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
