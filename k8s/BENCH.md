# Benchmarks of the control plane

What was measured of the start of the control plane, its CPU time, the first pod and the way of the network
through Go, and how. The design is in [AGENTS.md](AGENTS.md). Add new results with the date, the machine, the
browser and the number of rounds.

Without another note, a result is from headless Chromium in the cloud (4 cores), a median of alternating rounds
of two builds, with `kubectl run` of nginx 3 s after the prompt. `before -> after` is in ms.

## How to measure

```sh
node e2e/page.mjs &                                                    # serves dist/
NODE_PATH=<playwright> node e2e/firstpod.cjs 8 http://127.0.0.1:8079   # the prompt and the first pods
NODE_PATH=<playwright> node e2e/netbench.cjs 4                         # the network of the pods
```

- To compare two builds, serve each with its own `DIST` and `PORT` and give both URLs: the builds take turns.
- Rounds of `kubectl` work one after the other vary by 15 % and more. Open one tab per build and send each job
  round the tabs, so that a slow minute hits all of them, and repeat with other tabs: a tab with a garbage
  collection in the job shows twice the time.
- Two builds of the same source are not the same binary. Before a small difference counts, build both sides twice.
- Marks in the Go code and CPU profiles come from the shared worker over CDP. DevTools makes the console look
  expensive: with it attached, `console.debug` of each log line looked like ~1 s, and without it, nothing was
  gained from dropping the lines (6 rounds).

## The prompt

| Change | Date | First visit | Return visit | Rounds |
| --- | --- | --- | --- | --- |
| Lazy OpenAPI specs, hooks without a wait, data past the compiler, GOGC 400 | 2026-11-14 | 7960 -> 5793 | 6209 -> 4477 | 8 |
| GOGC 400 alone | 2026-11-14 | 6385 -> 6145 | 4782 -> 4668 | 8 |
| Start from a seed | 2026-11-14 | 5925 -> 4338 | 4567, unchanged | 8 |
| etcd shim without gRPC | 2026-11-14 | 4354 -> 3802 | 4585 -> 4111 | 8 |
| More of the OpenAPI work on the first request | 2026-11-14 | 3923 -> 3740 | 4013 -> 3902 | 18 and 8 |
| Go 1.27.5 -> 1.28rc1 | 2026-12-25 | 7075 -> 5705 | 7404 -> 5250 | 5 |
| No method called by its name | 2026-12-25 | 5600, unchanged | 4700, unchanged | 6-7 |

- Go 1.28rc1 also took the CPU time of the renderer to the prompt from 12.9 to 9.3 s, and `tabernetes.wasm.zst` from
  30.2 to 28.2 MB.
- No method called by its name: the binary has 228 instead of 278 MB before the heap snapshot, and the download
  25.2 instead of 28.2 MB.
- The boot of the seed in Node.js took 4.2 instead of 5.4 s without gRPC.

### Hot code first, and the tables of Go later (2026-12-26)

M4, Chrome 159, medians, both changes together.

| | 10 visits on a fast link | 6 visits at 50 Mbit/s |
| --- | --- | --- |
| Prompt | 1053 -> 1033 | 6136 -> 4914 |
| CPU to the prompt | 3660 -> 3460 | 6280 -> 6210 |
| First pod to HTTP | 321 -> 324 | 10331 -> 10308 |

The first `kubectl exec -it` of a visit, once its code was in the first part (2026-12-27, 4 rounds): prompt of the container
625 -> 160 ms, CPU 1.3 -> 0.35 s.

### Where the time of a first visit went (2026-11-14, before the changes above)

| Step | Seconds |
| --- | --- |
| Binary sent and compiled | 1.2 (0.75 of it feeding the compiler) |
| PKI and etcd | 0.1 |
| kube-apiserver `NewConfig` | 0.5 |
| `CreateServerChain` | 1.25 |
| `PrepareRun` | 1.4 (OpenAPI v2 and v3 0.75, v3 discovery of the aggregator 0.55) |
| Hooks after the start, to `/readyz` | 2.4 (1 the first wait of two hooks, 0.7 all v3 specs) |
| Addons | 1.05 |

A return visit had the same part of kube-apiserver (~5.2 s) without the addons.

## The first pod

| Change | Date | Before -> after | Rounds |
| --- | --- | --- | --- |
| Limits of the kubelet, scheduler first, pod CIDR early: `kubectl run` to the start message at the prompt | 2026-11-14 | 2800-3200 -> 830-880 | 16 |
| The same, 1.5 s after the prompt | 2026-11-14 | 1640 -> 1250 | 8 |
| The same, 3 s after the prompt | 2026-11-14 | 121-140 -> 90 | 16 |
| The same, later pods | 2026-11-14 | 66-77 -> 50 | 16 |
| The same, first pod to HTTP at the prompt | 2026-11-14 | 4360-4840 -> 3210-3310 | 16 |
| 20 ms between two controllers: first pod to HTTP at the prompt | 2026-11-14 | 3588 -> 3206 | 14 |
| The same, 1.5 s after the prompt | 2026-11-14 | 2102 -> 1610 | 14 |
| The same, 3 s after the prompt (noise) | 2026-11-14 | 1538 -> 1574 | 14 |
| Controllers share one client: first pod, 1.5 s after the prompt | 2026-11-14 | 3160 -> 1861, 2972 -> 2200 | 6, 8 |
| The same, at the prompt | 2026-11-14 | 2792 -> 2092 | 6 |
| Seed: first pod, later pods | 2026-11-14 | 1469 -> 1526, 594 -> 645 | 8 |
| More of the OpenAPI work on the first request: first pod | 2026-11-14 | 1516 -> 1395 | 18 |
| Go 1.28rc1: first pod of a first and a return visit | 2026-12-25 | 2415 -> 1966, 1052 -> 962 | 5 |
| Go 1.28rc1: second pod of a first visit | 2026-12-25 | 679 -> 489 (CPU 1660 -> 1020) | 5 |
| `kubectl run` compiled while it is typed, 2 s after the prompt: return visit, first visit (noise) | 2026-12-25 | 1036 -> 916, 2226 -> 2160 | 8 |
| Garbage collection once the worker is idle, M1 | 2026-12-25 | 780 -> 693 | 6 |

### Reads of the watch cache wait no more (2026-12-27)

M4, Chrome 159, 8 rounds, mean (slowest) in ms.

| | Before | Now |
| --- | --- | --- |
| A small pod, until it has ended | 188 (241) | 150 (237) |
| 6 at once | 1263 (1319) | 750 (802) |
| A Deployment with 3 replicas | 178 (265) | 100 (126) |
| Its rolling update | 465 (475) | 179 (228) |
| The first nginx pod of a return visit | 194 | 166 |

### Code in the first part, and a discovery cache that is parsed once (2026-12-30)

M4, Chrome 159, `mise run bench --only starts`, medians of 12 rounds in ms. The same build twice differed by up to 1.2 %.

| | Before | Now |
| --- | --- | --- |
| nginx, the first pod | 189 | 166 |
| Python (the garbage collection moved here) | 1118 | 1143 |
| Node.js | 209 | 207 |
| Java | 1003 | 979 |
| Redis | 242 | 137 |
| PostgreSQL | 3611 | 3598 |
| WordPress | 2282 | 2255 |
| CPU time of all, s | 19.3 | 17.5 |
| Go time of a `kubectl get pod` | 10.4 | 4.5 |

### The first command after a key or the pointer (2026-12-31)

M4, Chrome 159, return visits, 6 rounds in a new browser each, medians in ms. The key, or the pointer in the terminal, comes 1 s
before the command. "Itself": the control plane warmed up in each visit once it was idle, dropped.

| First command, 4 s after the prompt | Neither | Key, before | Key, now | Pointer, now | Itself |
| --- | --- | --- | --- | --- | --- |
| `kubectl get pods` | 47 | 25 | 21 | 24 | 25 |
| `kubectl create -f` | 89 | 57 | 28 | 35 | 34 |
| `kubectl run` of nginx, to its first HTTP answer | 153 | 128 | 126 | 130 | 132 |
| CPU time of a visit against neither, s | | +0.1 to 0.3 | +0.2 to 0.3 | +0.3 to 0.4 | +0.3 to 0.4 |

"Itself" is from another run (there: neither 49, 82, 156). Without a key or the pointer, a visit costs what it did before.

### Fewer waits for the tab node (2027-01-01)

Headless Chromium on a cloud machine, main (eebef68) -> branch, builds taking turns, medians.

| | Before | After |
| --- | --- | --- |
| A waiting pod runs in a new second tab, from the load of the page (10 tabs), ms | 329 | 243 |
| `kubectl apply` of a pod with two init containers until Running (16 pods), ms | 238 | 218 |
| Requests for that pod, reads / status writes | 9 / 7 | 2 / 6 |
| First DNS query of a pod 1.5 s after a boot from the saved cluster, ms | 170 | 70 |

## CPU time

| What | Date | Before -> after |
| --- | --- | --- |
| Idle page, shared worker, per second | 2026-12-25 | 81 -> 32 |
| Idle page, all processes, per second | 2026-12-25 | 134 -> 85 |
| Idle page, wake-ups per second | 2026-12-25 | 215 -> 76 |
| Idle page, shared worker, per second, headless Chromium in the cloud, 6 windows | 2026-12-30 | 25 -> 11 |
| The same, wake-ups per second (Wasm in Node.js) | 2026-12-30 | 79 -> 22 |
| A message of 16 / 64 KiB from a joined node, µs (Wasm in Node.js) | 2026-12-30 | 35 / 100 -> 15 / 16 |
| 200 ConfigMaps (apply, get, describe, delete) and a shell loop, 4 series | 2026-12-25 | 15-24 % less |
| Memory that 40 `kubectl` leave behind | 2026-12-25 | 29 -> 1 MiB |

### `kubectl apply` of a Deployment and a Service (2026-12-25)

3 alternating rounds.

| | Before -> after |
| --- | --- |
| First apply of a tab | 1436 -> 445 (CPU of all processes 2290 -> 1050) |
| Another new object | 554 -> 305 |
| First apply without a change | 818 -> 157 |
| The next one | 343 -> 69 |

## Network through Go

nginx:alpine in a tab. How fast the kernels are among themselves is in
[vm/BENCH.md](../vm/BENCH.md#network).

### Requests of the proxy to the name of a Service (2027-01-01)

`cluster.fetch("http://web/")`, nginx in a tab pod, headless Chromium on a cloud machine, 4 rounds of 40 requests.

| | Before | After | By IP |
| --- | --- | --- | --- |
| One after the other, the first 40, ms each | 4.2 | 1.9 | 1.8-2.2 |
| One after the other, later, ms each | 53 | 1.4-1.8 | 1.6-1.9 |
| 40 at once, the first time, ms | 99 | 31 | 40-45 |
| 40 at once, later, ms | 2400 | 23-140 | 22-35 |

### Large transfers (2026-12-25)

`netbench.cjs`, 4 alternating rounds, new browsers.

| | Before -> after |
| --- | --- |
| Pod to pod through a Service | 529 -> 1034 MB/s |
| Pod to the pod IP | 676 -> 1226 MB/s |
| Pod to pod in two tabs (within the noise) | 308 -> 377 MB/s |
| Request on an open connection | 1.1 -> 1.0 ms |
| Terminal to pod, `wget <pod IP>` | 136 -> 385 MB/s |
| Connect of a pod to a Service | 1.2 -> 0.9 ms |
| DNS lookup | 2.0 -> 1.6 ms |
| Small file with `wget <pod IP>` | 2.5 -> 1.8 ms |
| Small file through a port-forward | 4.7 -> 3.7 ms |
| First pod of a fresh visitor, of a return visit (8 rounds) | 1306 -> 1208, 604 -> 607 ms |
| Second pods (8 rounds) | 321 -> 344, 377 -> 350 ms |

Without TLS for exec and port-forward (2026-12-25, 32 MiB, 3 rounds): port-forward 18 -> 122 MB/s, the output of
exec 20 -> 34 MB/s (33-69).

### From worker to worker instead of through Go (2026-12-25)

nginx:alpine and busybox, 32 MiB through a Service, two alternating pairs of pages, medians of 3 rounds.

| | Same tab | Two tabs |
| --- | --- | --- |
| Transfer, MB/s | 49 / 66 -> 305 / 373 | 58 / 82 -> 152 / 197 |
| Small request with the start of `wget`, ms | 14.5 / 10.5 -> 10.5 / 9 | 17.5 / 13 -> 13 / 10.5 |
| UDP round trip, ms | 0.2-0.3 | 0.65 |
| Transfer in Firefox, MB/s | 134 | 129 |

The first pod did not change (8 rounds): 3032 -> 2930 ms, return visit 1306 -> 1298 ms.

### Pods of `join --here` (2026-12-27)

64 MiB from nginx, one run.

| | Before | After |
| --- | --- | --- |
| Tab pod from the node | 21-31 MB/s, small request 69-101 ms | 129-235 MB/s, 5-8 ms |
| Pod of the node from the tab | impossible | 84-104 MB/s, 4-12 ms |

### The first network of the pods (2026-11-15, still with v86)

4 MiB file, new profile, 3 alternating rounds.

| | Before | Go and JavaScript | And the new adapter |
| --- | --- | --- | --- |
| `wget <pod IP>`, MB/s | 2.6-3.2 | 17-21 | 59-72 |
| `wget <pod IP>`, small file, ms | 96-99 | 4.6-6 | 4.7-6 |
| `kubectl port-forward`, MB/s | 2.7-3.3 | 18.5-26.5 | 30-35 |
| `kubectl exec -i ... < file`, MB/s | 0.6 | 0.6 | 4.5-5.3 |

Collecting stdin while init works on the frame before (2026-12-25, two alternating pairs of pages): 4.9 / 7.2 -> 8.6 /
11.1 MB/s.
