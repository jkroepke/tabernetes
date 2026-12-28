# AGENTS.md of web

Notes for agents and humans who change the page: its workers, the terminal in it, the images
that it pulls, `proxy` and the npm API. They hold the design in detail, what was measured
and how, and what was tried and dropped. The rules of the repository and the decisions that
concern all of it are in the [AGENTS.md](../AGENTS.md) at its root, and the Go side is in
[k8s/AGENTS.md](../k8s/AGENTS.md). Read the part that you are about to change or measure before
you start, and add what you learn to it in the same pull request. Paths start at the root of
the repository, or are names of files in `web/src`.

## The page and its workers

- **Registries with the same images as another one** (`COPIES` in
  `wasmkernel/api/images.mjs`, 2026-12-26): `public.ecr.aws/docker/...` (Argo
  CD) and `mirror.gcr.io` are Docker Hub, `reg.kyverno.io` is `ghcr.io`, with
  the same digests. They go through the mirror of the original, unless they have
  one of their own.
- **The worker of the first pod is made at the prompt, with warm code**
  (`prepareWorker` in `vm.js`, `exercise` in `vmworker.js`, `warm` in
  `init.c`): the browser optimises the hot functions of the kernel and the
  CPU only after they ran for a while, so the first pod of a tab would run on
  baseline code. The tab makes the worker of its first pod at the prompt: it
  boots the VM, then a second VM gets the line `warm` instead of `go`, and
  init runs what a program start does (fork, exec, page faults, files, a
  pipe, TCP over loopback, a loop that the JIT compiles), then that VM is
  thrown away. Since 2026-12-25 it also starts a pod of its own in a child
  (`warm_pod`: the mount of tabfs, the namespaces, the first packet) and makes
  the system calls of servers: V8 compiles a Wasm function at its first call
  on the thread of the pod, and the first pod compiled 533 functions of the
  kernel itself (24 of ~300 ms of an nginx start in the bench page, now 68
  and 3.7 ms; `go` to the end 231 -> 215 ms, headless Chromium, 16 browsers
  each in turns; the real page varies by more than that, and its later pods
  are the same: "Traces of a first pod" in `wasmkernel/AGENTS.md`). A pod
  that starts meanwhile ends the warm-up. The tab makes
  the worker itself, not through the shared worker: that one is busy after
  the prompt, and its answer came 1-3 s late. Later spare workers do not
  warm up (the code is shared by the tab). When: at the prompt. Started at
  page load, with the control plane boot, it made the prompt of a reload
  later.
- **One worker compiles the hot code of all pods of a tab** (`compileWorker`
  in `vm.js`, `wasmkernel/host/ahead.mjs`, 2026-12-27): a module of the JIT cost
  the thread of the pod 0.5 ms (M4) or more, and the program stood still for it.
  Now it goes on in the interpreter meanwhile. One worker for all, because it
  takes 7 to 8 MiB and needs to know nothing of a pod. A pod compiles its code
  itself when that worker is late or gone, so its end harms nobody. The design
  and the numbers: "Another thread compiles" in `wasmkernel/cpu/AGENTS.md`.
- **Hibernation** (`web/src/hibernate.js`, `cluster.js`): when the last tab
  closes, the worker copies memory, Wasm globals (the build exports them as
  `g<i>`), the fs and `go._values` in one JavaScript task, gzips the memory
  (~360 MiB -> ~40 MB, ~5 s, CompressionStream) and puts it into IndexedDB
  (`cluster` store, key `hibernated`). The next worker takes it (read and
  delete), unpacks it while the tab sends the binary, and resumes instead of
  `runGo`: prompt ~3.4 s instead of ~9 s (Chromium, 2026-11-12). Measured
  stable over 8 chained resumes and after a faked 30 h and 60 h gap.
  Rules: the image matches only its build (`build` in the snapshot section);
  a joining tab voids it; the etcd saves pause while hibernated; a failed
  resume does not drop the etcd snapshot. Stand-ins of tab objects must stay
  recognisable (`standIns`): a Proxy looked like a plain object to the next
  capture, and the second resume of a chain crashed on `postMessage`. On
  resume the stand-ins' Go handlers get `onmessage({data: null})` and
  `onclose()`, which ends the goroutines of the old tabs. Tab numbers are
  the lowest free ones (tabs.go), else a hibernated cluster counts up
  forever. Firefox and Safari end the worker with the last tab: no image.
- **shutdown --keep** (`cluster.shutdown()`, 2026-12-27): the worker does what it does when the last
  tab closes, while the tabs are open: it drops their nodes, waits until the pods have
  written back their volumes, hibernates and closes. A tab that opens meanwhile must not void the
  image (`unhibernate`), it waits for the next worker.
- **poweroff, shutdown, reboot** (`terminal.js`, `cluster.js`): stop the
  control plane of every tab. The worker broadcasts a wall(1)-like message,
  the tabs end their pods, and the worker runs `forget` (cluster, `/root`,
  images, VM states) and closes like after a crash. Joe wants a wiped
  cluster, like on the first visit, not a kept one (2026-11-12). reboot
  then boots a new cluster in the same tab,
  in place (`restart` in `index.js`), not by a reload: the blog page sits
  behind a start button. The other tabs stay down until Enter. The tabs end
  the workers of their pods and close their WebRTC connections, so Docker
  nodes end too. A paired node does not end without a tab, so the worker
  sends it "gone" through the relay first (`sayAllGone` in `relay.js`;
  `unjoin` sends it too): the agent stops the kubelet, containerd and the
  pods and waits for `docker rm` (an exit would make Docker restart it),
  and a mark in its volume keeps it stopped after a restart. Without a
  SharedWorker, poweroff and reboot reload the page.
- **Image pulls** download and unpack up to 3 layers at once, like
  containerd's `max_concurrent_downloads`, each in a layer worker of the
  tab (`podWorker` in `vm.js`, `layerWorker` in `vmworker.js`, the same
  script). It was a worker of the worker of the pod until 2026-12-25; do not
  start workers in a worker: Firefox (162) can freeze the outer one for good
  (`WaitForIsDebuggerRegistered`, seen in some first pods with gdb). `DecompressionStream`, `crypto.subtle.digest` (it blocks the
  calling thread in Chromium, ~55 ms for 32 MB) and the OPFS writes all run
  on the thread that reads the stream, so the two large layers of nginx
  shared one thread before (~1.2 s for 64 MB: gunzip ~550 ms, writes
  ~120 ms, two fsyncs ~170 ms, hashing ~110 ms). The workers start once a layer is
  missing, while the config comes (not for a complete image: `kubectl run`
  of a `:latest` image asks the registry on every start); a manifest that an index chose for linux/arm64 downloads
  its layers while the config comes. The layers are not flushed (`flush()` is an fsync, ~80 ms per
  83 MB); `index()` checks the size of the tar instead. Without OPFS the layers unpack in the worker of the pod as before. They
  are written in blocks of 1 MiB (`batched` in `layers.mjs`): the chunks of
  gunzip are 16 KiB in Firefox, where a write to OPFS costs ~0.5 ms whatever
  its size (the largest layer of nginx: 2343 -> 98 ms). Measured 2026-11-14 in headless Chromium (nginx, fresh profile,
  `kubectl run` 3 s after the prompt, 8 alternating rounds, medians), start
  -> `started` of the first pod, layers from local disk (CPU bound):
  workers 1335 -> 1054 ms, no flush -> 921 ms (first pod 2051 -> 1896 ->
  1698 ms); early workers, layers before the config and the later restore
  895 -> 861 ms (noise level). With 40 ms per request and a shared 50 MB/s
  link: 2001 -> 1835 (workers, no flush) -> 1781 ms (all), first pod
  2770 -> 2466 ms. Later pods unchanged. Per large layer a worker is still ~550 ms busy: gunzip
  ~310 ms, OPFS writes ~85 ms, reads and copies ~65 ms; the tar index is
  ~5 ms. Tried without gain: reading the blob as fast as it comes and
  hashing it in the worker of the pod while the layer worker unpacks (start
  -> `started` +40-80 ms, more threads at once on 4 cores); a faster tar
  parser (not needed). A separate writer thread per layer could save
  ~150 ms more, but only on links over ~900 Mbit/s.

## Terminal in the page

- **Terminal output** (2026-11-18, ideas from ttyd): Go sends bytes
  (`jsWriter`), not strings: `string(b)` through syscall/js turned a UTF-8
  character split over two writes into U+FFFD, and xterm.js keeps the
  half itself. Flow control like ttyd: the tab acks every 64 KiB that
  xterm.js has shown (`ack`), and the writers of commands wait while more
  than 512 KiB are on the way (`waitOutput` in `tty.go`). With that and
  `seq` stopping at a failed write, Ctrl-C on `seq 1 100000000` gives the
  prompt back after 0.5 s (headless Chromium) instead of >120 s. The shared worker sends the
  output of one Go run as one message (`out` in `bridge.js`), not one per
  line. While `kubectl exec -t` owns the terminal, `convertEol` is off:
  the tty in the container adds the `\r` itself, and a lone `\n` of top
  or less means one line down. The WebGL renderer loads at the prompt
  (DOM without WebGL 2 or after a context loss); +36 KB gzip of
  `tabernetes.js` with the web links addon.
- **Phones** (`web/src/touch.js`, 2026-12-26): a keyboard of Android composes
  whole words, and xterm.js sends a word when it is finished. So the keys
  under the terminal are `keydown` events on the textarea of xterm.js, not
  `term.input`: xterm.js then sends the unfinished word first and knows the
  application cursor mode. xterm.js 6.0 does not scroll with a finger; 6.1
  (beta in 2026-11) has `handleTouchScroll`, `touchScroll` can go then. Playwright's
  device emulation with WebGL draws the terminal several times too large
  (the size of the canvas in device pixels is wrong there): test with
  `--disable-3d-apis`. Not tested on a real phone.

## Web applications of pods, and the npm API

- **`proxy <address>`** (`proxy.go`, `web/src/proxy.js`, `web/proxy-sw.js`,
  2026-12-25): the target is part of the path
  (`/tabernetes-proxy/<terminal>/[https:][<host>:]<port>/...`), so one service
  worker serves all of them. The host of an Ingress or an HTTPRoute goes to
  the address in the status of the Ingress or the Gateway, which is what DNS
  does elsewhere. Go keeps the cookies: a browser
  ignores `Set-Cookie` in the response of a service worker. Since 2026-12-26 the
  service worker puts `inPage` into every HTML document, because it does not see
  a WebSocket, nor a navigation out of its scope. A router in JavaScript
  (Argo CD) shows nothing below our path, so a page with scripts gets its own
  path by `replaceState` before its scripts run. The service worker still knows it:
  `client.url` stays the URL that the page was loaded from. Not in a frame:
  `showPage` compares the address of the frame and would load it again without
  end. Workers and frames ask the service worker by their own address, not by the
  one of the page, so `inPage` changes that as well. Origin and Referer are the
  ones of the application: Grafana answers 403 to its own scripts with another
  Origin once the cookie of the login is there. Answers and WebSockets go over a
  MessagePort with a window (`proxyport.go`), so a watch arrives while it runs.
  Tried with that: Headlamp, Argo CD, Grafana, Prometheus. What does not work: a
  reload with the button of the browser after the application changed the
  address (an address set in `beforeunload` comes too late).
- **`cluster.fetch` and `cluster.open`** (`web/src/fetch.js`, `open.js`, `frame.js`,
  2026-12-26): the npm API for what `proxy` does. Tried in Chromium 159: a
  frame with an opaque origin (`sandbox` without `allow-same-origin`, or the CSP
  header `sandbox` in the answer of the service worker) gets its scripts and
  `fetch` from the network, not from the service worker. So `open` has a
  sandbox without scripts on the origin of the page, and scripts only on
  another origin (option `frames`): `proxy-frame.html` there has a service worker of its
  own and hands the requests to the page over a MessagePort. A Ctrl-click opens a
  link in a tab without the sandbox of the iframe, and the scripts of the pod ran
  there: the routes without scripts (`~` in the path) also get the CSP `sandbox`
  from the service worker. Never put
  `allow-scripts` and `allow-same-origin` together on the origin of the page.
- **`cluster.api`** (`web/src/api.js`, `apiJS` in `proxyport.go`, 2026-12-26): Joe wants
  no Kubernetes client in the package, but a way for the page to reach the API. It is a
  `fetch` and not a URL, because a URL needs the service worker, which not every
  page has, and which never sees a WebSocket: that is a class (`web/src/socket.js`). Go
  adds the token of the admin. It is a call of its own (`tabernetes.api`)
  and not a target of `serve`: the scripts of the pods can send any request there
  with the option `frames`, and would be the admin. The guide shows plain requests
  (`docs/Kubernetes API.md`). An example with the official client, `@kubernetes/client-node`,
  was built and dropped (Joe): it imports `fetch` from `undici` and has no option for
  another one, so a page had to replace a dozen modules of Node.js in its bundle. gorilla
  sends a long message of a client in several frames, and kube-apiserver (x/net) takes each
  for a message with a channel: stdin of more than 33 KB in one message lost its rest, so
  `writeChannel` splits it. Test: `wasmkernel/test/browser/kubeapi.cjs`.
- **stdout and stderr of `cluster.exec`** (2026-12-26): only for `exec` of the package, not
  for the terminal, which needs one stream. Go says with each write which one it is
  (`holdWriter.stderr`), and `bridge.js` keeps the order of both, so `output` is what the
  terminal would show.
- **Another browser is a node** (`join --remote`, `web/src/guest.js`, Joe, 2026-12-27: "another
  device or browser", not only a phone): the session
  of a thin tab, whose messages go over a data channel. `wire.js` carries MessagePorts, also
  those inside of messages (the ways between pods), so `vm.js` and `vmworker.js` do not know
  about it. The tab of the cluster is the tab side of the session and passes on only
  `spawn`, so the guest reaches no shell and no API. It runs only the files of its own
  page (`ownFiles`), and drops volumes of its own browser. The full node (`join --here`) needs 1.5
  to 4 GB, more than iOS gives a page (about 1.5 GB), so it is an option
  since 2026-12-28 (`--kubelet real`, next entry), not the default. Phones and
  tablets (`handheld`) get no spare VM, 1 GiB and four pods, for their memory, and a pod reserves 512 MiB instead of 1 GiB: Safari on an iPhone 11 (4 GB of RAM) refuses the fifth Wasm memory of 1 GiB, also when nothing is written to them (Joe, 2026-12-27); a computer is like a tab. A spare buffer that a pod hands back to another one
  (`link` in `vmworker.js`) does not cross the wire. 20 MB from a pod of the guest to a pod
  of the tab: 21 to 25 MB/s (two headless Chromium on one machine). Both sides must have the same version
  of Tabernetes. The relay counts messages (ntfy.sh: per address and day), so a guest
  whose cluster is gone stops after five tries. Test: `wasmkernel/test/browser/guest.cjs`.
- **A real kubelet in another browser** (`join --remote --kubelet real`, `web/src/realnode.js`, Joe,
  2026-12-28: a choice between the virtual and the real kubelet): the guest runs `nodeVM` of `vmnode.js`,
  with the image and registry of the cluster, the files of its own page. For the cluster it is a Docker
  node: a data channel `api` for each connection to the kube-apiserver, one that the tab opens for each
  to the kubelet. The uplink (`nodeNet`) and the packets between nodes (the BroadcastChannel of
  `nodeNetwork`, which ends at the browser) go over the wire. The worker of a VM takes many messages,
  so `ownUplink` lets only those about flows through. The VM has a BroadcastChannel name of its own: a guest in the
  browser of the cluster would get each packet twice. Packets are dropped once the wire is 256 frames behind. Two
  headless Chromium on one machine with 4 cores: Ready 11 s after the start of `join`, 8 MiB between a
  pod there and one of the tab or of `join --here` in 0.6 to 0.9 s. A lost connection ends the VM, there is
  no pairing. Test: `wasmkernel/test/browser/remotenode.cjs`.
- **`cluster.usage`** (`web/src/usage.js`, `session_usage` of init, 2026-12-27): for a meter on
  the page of the blog, which calls `tabernetesTerminal.usage()`. A browser tells a page neither
  its CPU time nor its memory, so the control plane counts the time inside of Go (`go._resume`)
  and says how large its memory is, and each machine answers from `/proc`. It needs no shell, so
  it works while a command runs. With one pod and one node a call takes 3 to 15 ms (headless
  Chromium). The CPU time of a machine is the time in which its worker did not sleep (`busy` of
  `kernel.mjs`), not the one of `/proc/stat`: that samples at the tick of 100 Hz, and a program that worked
  3 ms and slept 1 ms, again and again, had 10 % there while its worker had 64 % of a core (Joe saw 73 %
  beside 100 % in the task manager of Chrome, with Geekbench). The threads of V8 and the compile helper are not in it, 7 to 20 %
  of a core while a program starts.
- **The page of the blog uses the API of the package** (Joe, 2026-12-27): `tabernetes.js`
  exports `createCluster`, and what the page had to read from the terminal, the status line
  or a global became a call: `runningCluster` (`running.js`: a Web Lock of the shared worker,
  because looking for a shared worker starts it), `links`, `onNodes`, `onBusy`, `type`,
  `usage`. The `data-*` attributes stay until the blog has moved: Renovate bumps the
  release there on its own. `ready` of `join` asks the kube-apiserver and not `kubectl`, which
  waits for the command line of the terminal. Test: `wasmkernel/test/browser/embed.cjs`.
