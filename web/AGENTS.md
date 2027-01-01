# AGENTS.md of web

Notes for agents and humans who change the page: its workers, the terminal in it, the images
that it pulls, `proxy` and the npm API. They hold the design in detail, and what was tried and dropped. How
to measure, and the results, are in [BENCH.md](BENCH.md); here is only the number that decided something. The rules of the repository and the decisions that
concern all of it are in the [AGENTS.md](../AGENTS.md) at its root, and the Go side is in
[k8s/AGENTS.md](../k8s/AGENTS.md). Read the part that you are about to change or measure before
you start, and add what you learn to it in the same pull request. Paths start at the root of
the repository, or are names of files in `web/src` or [`ctab/`](../ctab).

## TypeScript

`web/src/`, `ctab/`, `ntab/`, `vm/api/` and `vm/host/` are TypeScript since 2026-12-28 (Joe), the code that runs in the
browser and nothing else: tests, build scripts, `vm/host/run.mjs` (a kernel in Node.js) and `proxy-sw.js`, which is copied as it is, stay JavaScript.

- Node.js runs the files without a build (tests, `k8s/snapshot.mjs`, `k8s/train.mjs`): it only removes the
  types. So no `enum`, no parameter properties (`erasableSyntaxOnly`), and imports name the `.ts` file.
- The servers of the browser tests of `vm/` send a `.ts` file without its types (`stripTypeScriptTypes` of Node.js).
- `tsc` only checks (`mise run lint`), esbuild makes the bundles. A change that is only about types must leave
  the bundles as they are: build before and after without `--minify` and compare. (With it, esbuild picks other short
  names, because it counts the letters of the types too.) `vm/api/index.ts` and `worker.ts` are in no bundle of the
  page: build and compare them on their own.
- esbuild adds `"use strict"` to a bundle that is no module when `tsconfig.json` has `strict`. The workers never had it,
  so `mise.toml` builds them with `--tsconfig-raw={}`.
- ESLint reads the files without their types, which Node.js replaces by spaces (`web/eslint.config.mjs`). So it needs no
  typescript-eslint, whose support for TypeScript 7 is experimental.
- **The types of the npm package are made from the code** (`web/npm/types.mjs`): the functions that `lib.ts`
  exports and all of `public.ts`, with their comments. What is exported but not part of the API has
  `@internal`. `web/npm/index.d.ts` is not in Git: `mise run lint` and `mise run npm` make it.
- `web/src/types.ts`, `ctab/types.ts` and `vm/host/types.ts` have the types that several files share, such as what Go puts on `globalThis.tabernetes`, `globals.d.ts`
  the globals. `vm/api/public.ts` has the types of the runtime API, `vm/api/index.check.ts` uses them like a page does.

## The page and its workers

- **Registries with the same images as another one** (`COPIES` in
  `vm/api/images.ts`, 2026-12-26): `public.ecr.aws/docker/...` (Argo
  CD) and `mirror.gcr.io` are Docker Hub, `reg.kyverno.io` is `ghcr.io`, with
  the same digests. They go through the mirror of the original, unless they have
  one of their own.
- **The worker of the first pod is made at the prompt, with warm code**
  (`prepareWorker` in `vm.ts`, `exercise` in `podworker.ts`, `warm` in
  `init.c`): the browser optimises the hot functions of the kernel and the
  CPU only after they ran for a while, so the first pod of a tab would run on
  baseline code. The tab makes the worker of its first pod at the prompt: it
  boots the VM, then a second VM gets the line `warm` instead of `go`, and
  init runs what a program start does (fork, exec, page faults, files, a
  pipe, TCP over loopback, a loop that the JIT compiles), then that VM is
  thrown away. Since 2026-12-25 it also starts a pod of its own in a child
  (`warm_pod`: the mount of tabfs, the namespaces, the first packet) and makes
  the system calls of servers: V8 compiles a Wasm function at its first call
  on the thread of the pod, and that took 24 of ~300 ms of an nginx start, now 3.7 ms
  ("Traces of a first pod" in `vm/BENCH.md`). A pod
  that starts meanwhile ends the warm-up. The tab makes
  the worker itself, not through the shared worker: that one is busy after
  the prompt, and its answer came 1-3 s late. Later spare workers do not
  warm up (the code is shared by the tab). A VM made ahead can grow to 1 GiB and the 24 MiB of `vmOverhead`
  (`resize.go`), so a pod with a limit of 1 GiB takes it too (2026-12-31): nginx answers after 211 -> 186 ms, 390 ->
  350 ms of CPU (28 pods each, headless Chromium, cloud). When: at the prompt. Started at
  page load, with the control plane boot, it made the prompt of a reload
  later.
- **One worker compiles the hot code of all pods of a tab** (`compileWorker`
  in `vm.ts`, `vm/host/ahead.ts`, 2026-12-27): a module of the JIT cost
  the thread of the pod 0.5 ms (M4) or more, and the program stood still for it.
  Now it goes on in the interpreter meanwhile. One worker for all, because it
  takes 7 to 8 MiB and needs to know nothing of a pod. A pod compiles its code
  itself when that worker is late or gone, so its end harms nobody. The design
  and the numbers: "Another thread compiles" in `vm/cpu/AGENTS.md` and `vm/cpu/BENCH.md`.
- **Hibernation** (`web/src/hibernate.ts`, `cluster.ts`): when the last tab
  closes, the worker copies memory, Wasm globals (the build exports them as
  `g<i>`), the fs and `go._values` in one JavaScript task, gzips the memory
  (~190 MiB -> ~40 MB, ~3 s, CompressionStream) and puts it into IndexedDB
  (`cluster` store, key `hibernated`). The next worker takes it (read and
  delete), unpacks it while the tab sends the binary, and resumes instead of
  `runGo`: prompt ~3.4 s instead of ~9 s (Chromium, 2026-11-12).
  Rules: the image matches only its build (`build` in the snapshot section);
  a joining tab voids it; the etcd snapshot is saved right before the image (`saveCluster`),
  or a visit after an update misses the changes of the last second, and the saves pause while hibernated; a failed
  resume does not drop the etcd snapshot. Stand-ins of tab objects must stay
  recognisable (`standIns`): a Proxy looked like a plain object to the next
  capture, and the second resume of a chain crashed on `postMessage`. On
  resume the stand-ins' Go handlers get `onmessage({data: null})` and
  `onclose()`, which ends the goroutines of the old tabs. Tab numbers are
  the lowest free ones (tabs.go), else a hibernated cluster counts up
  forever. Firefox and Safari end the worker with the last tab: no image.
  A reload hibernates too when the new page is not there after some 100 ms. The tab that joins ends the compression
  (`voidHibernation`, 2026-12-31), which went on for 3 s for nothing: CPU of the browser in the 5 s after a reload
  4.4 -> 1.9 s (headless Chromium, cloud, 4 reloads each).
  **The tab unpacks the image** (2026-12-31): a `DecompressionStream` runs on the thread of its owner, so the shared
  worker did not even answer the tab for 0.4 s. The memory is in gzipped pieces of 24 MiB now, and the workers of
  `unzstd.ts` unpack two at a time; with four, the binary came later. The worker unpacks what a tab that closed
  did not. The index of the binary (`k8s/pack.mjs`) has the build, so an image of another build is not unpacked at all,
  and `instantiate` leaves out the 62 MiB of the heap snapshot when an image follows (20 ms). Prompt of a return visit
  885 -> 772 ms (CPU the same), with 4000 files in `/root` 1142 -> 960 ms, of the first visit after an update
  2196 -> 1962 ms (CPU 6.7 -> 6.4 s; headless Chromium, cloud, medians of 3 to 4 alternating visits). An `unzstd.js`
  of v3.3.0 from the cache of the browser answers a Blob with no bytes and no error, so the worker checks the length.
  Test: `e2e/resume.cjs`.
  Not tried: frames of their own for the heap snapshot, so that a resume need not unpack them either.
  Dropped: sharing the discovery of several `cluster.wait` calls, 1 to 3 ms per request.
- **shutdown --keep** (`cluster.shutdown()`, 2026-12-27): the worker does what it does when the last
  tab closes, while the tabs are open: it drops their nodes, waits until the pods have
  written back their volumes, hibernates and closes. A tab that opens meanwhile must not void the
  image (`unhibernate`), it waits for the next worker.
- **poweroff, shutdown, reboot** (`terminal.ts`, `cluster.ts`): stop the
  control plane of every tab. The worker broadcasts a wall(1)-like message,
  the tabs end their pods, and the worker runs `forget` (cluster, `/root`,
  images, VM states) and closes like after a crash. Joe wants a wiped
  cluster, like on the first visit, not a kept one (2026-11-12). reboot
  then boots a new cluster in the same tab,
  in place (`restart` in `index.ts`), not by a reload: the blog page sits
  behind a start button. The other tabs stay down until Enter. The tabs end
  the workers of their pods and close their WebRTC connections, so Docker
  nodes end too. A paired node does not end without a tab, so the worker
  sends it "gone" through the relay first (`sayAllGone` in `relay.ts`;
  `unjoin` sends it too): the agent stops the kubelet, containerd and the
  pods and waits for `docker rm` (an exit would make Docker restart it),
  and a mark in its volume keeps it stopped after a restart. Without a
  SharedWorker, poweroff reloads the page. reboot does not (`rebootHere` in
  `terminal.ts`, 2026-12-29): a page that embeds the cluster waits for its
  `cluster.reset()`. Nothing ends a Go program from outside, so `stopGo`
  (`wasm.ts`) takes its `_resume`, timers and memory away: what still calls
  into it does nothing. Whatever Go started in the page has to end there
  too (`end` in `bootHere`). Test: `e2e/reset.cjs`.
  Before `forget`, both ways waited 0.5 s for the locks of the layers. They are free after 5 to 25 ms, so since
  2027-01-01 each tab says when it ended its pods (`podsEnded`) and `layersFree` looks at the locks; 0.5 s is the limit, for a
  tab that is frozen. `cluster.reset()` with three pods took 2.6 -> 2.2 s, without one 3.3 -> 2.1 s (headless Chromium, cloud, 2 to
  3 each). A file may be open a moment longer than the lock of its worker, so `removeLayer` tries again. No files were left
  by 7 resets, 0 to 700 ms into a pull.
- **Image pulls** download and unpack up to 3 layers at once, like
  containerd's `max_concurrent_downloads`, each in a layer worker of the
  tab (`podWorker` in `vm.ts`, `layerWorker` in `podworker.ts`, the same
  script). It was a worker of the worker of the pod until 2026-12-25; do not
  start workers in a worker: Firefox (162) can freeze the outer one for good
  (`WaitForIsDebuggerRegistered`, seen in some first pods with gdb). `DecompressionStream`, `crypto.subtle.digest` (it blocks the
  calling thread in Chromium, ~55 ms for 32 MB) and the OPFS writes all run
  on the thread that reads the stream, so the two large layers of nginx
  shared one thread before (~1.2 s for 64 MB). The workers start once a layer is
  missing, while the config comes (not for a complete image: `kubectl run`
  of a `:latest` image asks the registry on every start); a manifest that an index chose for linux/arm64 downloads
  its layers while the config comes. The layers are not flushed (`flush()` is an fsync, ~80 ms per
  83 MB); `index()` checks the size of the tar instead. Without OPFS the layers unpack in the worker of the pod as before. They
  are written in blocks of 1 MiB (`batched` in `layers.ts`): the chunks of
  gunzip are 16 KiB in Firefox, where a write to OPFS costs ~0.5 ms whatever
  its size (the largest layer of nginx: 2343 -> 98 ms). The layer workers and
  no flush took the start of the first nginx container from 1335 to 921 ms (2026-11-14). Tried without gain: reading the blob as fast as it comes and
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
  output of one Go run as one message (`out` in `bridge.ts`), not one per
  line. While `kubectl exec -t` owns the terminal, `convertEol` is off:
  the tty in the container adds the `\r` itself, and a lone `\n` of top
  or less means one line down. The DOM renderer of xterm.js draws, always.
  Until 2026-12-29 the WebGL addon took over at the prompt. It rounds the
  width of a letter down to whole device pixels: 14 px Consolas has 7.7 px
  and got 7, so on Windows the text moved together at the prompt and looked
  like another font. 50,000 colored lines take the DOM renderer 0.57 s
  (headless Chromium), and `tabernetes.js` is 36 KB gzip smaller without the addon.
  But it lets the cursor blink with a CSS animation, and for one that runs, Chrome
  draws every frame of the screen, although this one changes twice per second. So it
  stands still, and a timer moves it on (`blink` in `screen.ts`, 2027-01-01): an idle page
  whose terminal has the focus takes 42 instead of 79 ms of CPU per second (M4, Chrome in a visible
  window, median). Without the focus it is 17, because each change of the cursor draws the window.
  So it stops to blink when nothing has happened for 10 s, as in the programs of GTK, and then the page
  draws nothing: 33.5 -> 14.3 ms with the focus, 10 without it (M4, headless). The text field that
  xterm.js hides behind the terminal has a cursor of its own. Its blinking drew nothing, but made two
  more frames per second (`caret-animation`).
- **Phones** (`web/src/touch.ts`, 2026-12-26): a keyboard of Android composes
  whole words, and xterm.js sends a word when it is finished. So the keys
  under the terminal are `keydown` events on the textarea of xterm.js, not
  `term.input`: xterm.js then sends the unfinished word first and knows the
  application cursor mode. xterm.js 6.0 does not scroll with a finger; 6.1
  (beta in 2026-11) has `handleTouchScroll`, `touchScroll` can go then. Not tested on a real phone.

## Web applications of pods, and the npm API

- **`proxy <address>`** (`proxy.go`, `web/src/proxy.ts`, `web/proxy-sw.js`,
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
- **`cluster.fetch` and `cluster.open`** (`web/src/fetch.ts`, `open.ts`, `frame.ts`,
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
- **`cluster.destroy`** (`lib.ts`, `leave` in `tabs.ts` and `cluster.ts`, 2026-12-29): for a component that comes and
  goes. A shared worker lives as long as the page that made it, not as its port, so the worker ends by itself
  30 s after the last tab left, and tells the page its next name (Firefox, see `GENERATION`). To stop it at once and
  hibernate took 4.5 s, and a new cluster after that 6.7 s; now 0.2 s (headless Chromium). It hibernates only
  after 3 s: each hibernation that a returning component made void still compressed for 4 s. Without a shared worker,
  it waits 2.5 s for the next save. What a cluster adds to the page needs the signal `gone`. Test: `e2e/lab.cjs`.
- **`cluster.wait`** (`wait.ts`, 2026-12-29) is a watch and not `kubectl wait`: the session has one shell, and a lab
  waits for what the visitor types there.
- **Commands of the page** (`addCommand`, `pageCommands` in `terminal.ts`, `execJS` in `shell.go`, 2026-12-29): the shell
  holds its lock while it waits for such a command, so `exec` of a command, and `cluster.get` in it, waited forever. They run in a
  child of the shell now, like `sh -c`.
- **`cluster.api`** (`web/src/api.ts`, `apiJS` in `proxyport.go`, 2026-12-26): Joe wants
  no Kubernetes client in the package, but a way for the page to reach the API. It is a
  `fetch` and not a URL, because a URL needs the service worker, which not every
  page has, and which never sees a WebSocket: that is a class (`web/src/socket.ts`). Go
  adds the token of the admin. It is a call of its own (`tabernetes.api`)
  and not a target of `serve`: the scripts of the pods can send any request there
  with the option `frames`, and would be the admin. The guide shows plain requests
  (`docs/Kubernetes API.md`). An example with the official client, `@kubernetes/client-node`,
  was built and dropped (Joe): it imports `fetch` from `undici` and has no option for
  another one, so a page had to replace a dozen modules of Node.js in its bundle. gorilla
  sends a long message of a client in several frames, and kube-apiserver (x/net) takes each
  for a message with a channel: stdin of more than 33 KB in one message lost its rest, so
  `writeChannel` splits it. Test: `e2e/kubeapi.cjs`.
- **stdout and stderr of `cluster.exec`** (2026-12-26): only for `exec` of the package, not
  for the terminal, which needs one stream. Go says with each write which one it is
  (`holdWriter.stderr`), and `bridge.ts` keeps the order of both, so `output` is what the
  terminal would show.
- **Another browser is a node** (`join --remote`, `web/src/guest.ts`, Joe, 2026-12-27: "another
  device or browser", not only a phone): the session
  of a thin tab, whose messages go over a data channel. `wire.ts` carries MessagePorts, also
  those inside of messages (the ways between pods), so `vm.ts` and `podworker.ts` do not know
  about it. The tab of the cluster is the tab side of the session and passes on only
  `spawn`, so the guest reaches no shell and no API. It runs only the files of its own
  page (`ownFiles`), and drops volumes of its own browser. The full node (`join --here`) needs 1.5
  to 4 GB, more than iOS gives a page (about 1.5 GB), so it is an option
  since 2026-12-28 (`--kubelet real`, next entry), not the default. Phones and
  tablets (`handheld`) get no spare VM, 1 GiB and four pods, for their memory, and a pod reserves 512 MiB instead of 1 GiB: Safari on an iPhone 11 (4 GB of RAM) refuses the fifth Wasm memory of 1 GiB, also when nothing is written to them (Joe, 2026-12-27); a computer is like a tab. A spare buffer that a pod hands back to another one
  (`link` in `podworker.ts`) does not cross the wire. Both sides must have the same version
  of Tabernetes. The relay counts messages (ntfy.sh: per address and day), so a guest
  whose cluster is gone stops after five tries. Test: `e2e/guest.cjs`.
- **When the way to another browser breaks** (2026-12-29, headless Chromium 159, a link of two TUN devices with delay, loss
  and cuts between the browsers; TCP, UDP and ping between all pairs of pods):
  - Packets between pods get lost once 256 frames or 2 MiB of them wait (`full` in `wire.ts`). Without that, a UDP
    flood of 5 s on a link with 20 Mbit/s put 1.5 GiB into the queue, `kubectl exec` timed out, and the liveness probe
    killed a pod that had no part in it. With it, `exec` takes 2 to 3 s during the flood. Only packets count and only they get
    lost: a download over the same wire must not push them out, and everything else has no one who sends it again.
    TCP is as fast as before: 100 MiB at 157 to 197 Mbit/s, before and after (12 runs).
  - One ordered channel carries everything, so a lost packet holds up all of it: 50 ms and 2 % loss give peaks of
    0.4 to 0.7 s, 10 % give 1.1 to 1.4 s. Two pods of the same guest talk over the wire and back, twice the way.
  - A short cut heals by itself: a connection is `disconnected` after 5 to 10 s, and `failed` after 16.5 s in Chromium and 22 s in
    Firefox. Until 2026-12-29 the guest was out then, and joined again without its pods.
  - Now both sides keep everything for 5 minutes (`LOST` in `guest.ts`, Joe, 2026-12-29: "Yes, for up to 5 minutes"), and the guest
    goes on over a new WebRTC connection: `wire.ts` counts the frames, keeps what the other side has not confirmed, and sends it again
    (`resume`, `accept`). The new connection is a normal offer through the relay with the key of the guest; its first message says whether it
    goes on (`RESUME`) or begins (a reload has lost its pods). The old one stays until then, because it may come back
    by itself, also without a relay. With cuts of 13, 45, 75 and 131 s, all open TCP connections between pods of both
    browsers went on 1 to 8 s after the network was back, with Chromium and Firefox on either side.
  - An ICE restart instead (tried first): Firefox closes the data channels when the connection fails, so it has only about 20 s.
    For the Docker nodes it is used, see `node/AGENTS.md`.
  - Who ends on purpose closes the data channel while the connection works (`works`): then the other side ends at once. A closed tab does that
    too (`pagehide`). So a guest closes its old connection only after the cluster has taken the new one: the old one may have come back there. A crash looks like an outage, so the node stays `NotReady` for 5 minutes.
  - The kubelet of a guest runs in the control plane and does not notice an outage. `nodeAway` tells it (`setAway` in
    `tabnode.go`): no lease, so the node is `NotReady` after about 50 s, and failed probes do not count. A wire that gets no confirmation for
    3 s says so before the browser does: a liveness probe with a period of 1 s and three tries would kill the container first.
    One that gives up sooner still does.
    Afterwards the kubelet writes the status of the pods again: the node lifecycle controller has marked them as not ready, and never takes that back.
  - At most 64 MiB wait for the other side (`KEPT` in `wire.ts`), then the guest is out: a pod that logs 1 MB/s has a minute, not five.
  - The key of the link is in the tab that made it. When that one closes or reloads, the guest calls nobody.
- **A real kubelet in another browser** (`join --remote --kubelet real`, `web/src/realnode.ts`, Joe,
  2026-12-28: a choice between the virtual and the real kubelet): the guest runs `nodeVM` of `vmnode.ts`,
  with the image and registry of the cluster, the files of its own page. For the cluster it is a Docker
  node: a data channel `api` for each connection to the kube-apiserver, one that the tab opens for each
  to the kubelet. The uplink (`nodeNet`) and the packets between nodes (the BroadcastChannel of
  `nodeNetwork`, which ends at the browser) go over the wire. The worker of a VM takes many messages,
  so `ownUplink` lets only those about flows through. The VM has a BroadcastChannel name of its own: a guest in the
  browser of the cluster would get each packet twice. Packets are dropped when too many wait (`full` in `wire.ts`). After an outage the VM goes on over another connection
  like the pods of any guest (`use`), only the data channels between kubelet and kube-apiserver end, and both make new ones. Test: `e2e/remotenode.cjs`.
- **`cluster.usage`** (`web/src/usage.ts`, `session_usage` of init, 2026-12-27): for a meter on
  the page of the blog, which calls `tabernetesTerminal.usage()`. A browser tells a page neither
  its CPU time nor its memory, so the control plane counts the time inside of Go (`go._resume`)
  and says how large its memory is, and each machine answers from `/proc`. It needs no shell, so
  it works while a command runs. The CPU time of a machine is the time in which its worker did not sleep (`busy` of
  `kernel.ts`), not the one of `/proc/stat`: that samples at the tick of 100 Hz, and a program that worked
  3 ms and slept 1 ms, again and again, had 10 % there while its worker had 64 % of a core (Joe saw 73 %
  beside 100 % in the task manager of Chrome, with Geekbench). The threads of V8 and the compile helper are not in it, 7 to 20 %
  of a core while a program starts.
- **The page of the blog uses the API of the package** (Joe, 2026-12-27): `tabernetes.js`
  exports `createCluster`, and what the page had to read from the terminal, the status line
  or a global became a call: `runningCluster` (`running.ts`: a Web Lock of the shared worker,
  because looking for a shared worker starts it), `links`, `onNodes`, `onBusy`, `type`,
  `usage`. The `data-*` attributes stay until the blog has moved: Renovate bumps the
  release there on its own. `ready` of `join` asks the kube-apiserver and not `kubectl`, which
  waits for the command line of the terminal. Test: `e2e/embed.cjs`.
- **One option for the connections out of the page** (`outgoing`, `web/src/outgoing.ts`, Joe, 2026-12-29): an ordered list
  for the images and one for the pods, in place of an option for each (`registry`, `gateway`, and a `nodeMirror` that was in no release). A new connection
  is a new word or object in a list, not a new option. Plain strings are only the fixed words, a server is a
  `URL` object or `{ url }`, so `tsc` finds a typo, and options that come as JSON still work.
  The browser's own `fetch()` is always the last one and has no word. `join` (relay, STUN, TURN) is not part of it, and the terminal has a choice only for `git clone` after the limit of GitHub (`git`).
  The browser extension is `"extension"`, only for images. The images ask the next one after a failure (`ctab/connections.ts`, `Pull.get`), but not after a 404 for a manifest. The pods do not: a
  server counts as there, a node while it is connected. The containerd of `join --here` asks the servers of the list one after the other (`askMirrors` in `ntab/nodenet.ts`, 2026-12-31), but not the extension or a node. `helm` knows one mirror per registry, the first one.
