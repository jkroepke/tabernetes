# Benchmarks of the page

What was measured of the page, its workers and the npm API, and how. The design is in [AGENTS.md](AGENTS.md).
Add new results with the date, the machine, the browser and the number of rounds.

## How to measure

```sh
node e2e/page.mjs &                                          # serves dist/
NODE_PATH=<playwright> node e2e/firstpod.cjs 5 http://127.0.0.1:8079   # the first pod, 5 rounds
NODE_PATH=<playwright> node e2e/netbench.cjs 3               # the network of the pods, 3 rounds
```

- To compare two builds, serve each with its own `DIST` and `PORT` and give both URLs: the builds take turns.
- Measure the first pod in a new browser, and compare medians of several rounds.

## Results

### Warm code for the first pod (2026-12-25)

The worker of the first pod starts a pod of its own at the prompt. Headless Chromium, the bench page, an nginx
start, 16 browsers each in turns. The real page varies by more than that, and its later pods are the same.

| | Before | With `warm_pod` |
| --- | --- | --- |
| Functions of the kernel that the first pod compiles | 533 | 68 |
| Time for that, ms | 24 | 3.7 |
| From `go` to the end, ms | 231 | 215 |

### Hibernation (2026-11-12)

Chromium. The memory of the worker is about 360 MiB.

| | Result |
| --- | --- |
| Size of the image, after gzip | about 40 MB |
| Time to write it | about 5 s |
| Prompt after a resume, instead of a new start | about 3.4 instead of 9 s |
| Resumes in a chain | 8, stable |
| Gaps between them, faked | 30 h and 60 h |

### Image pulls in layer workers (2026-11-14)

Headless Chromium, nginx, new profile, `kubectl run` 3 s after the prompt, 8 alternating rounds, medians in ms. Each
column has the change of the ones before it. Later pods did not change.

| | One thread | Layer workers | No flush | Early workers, layers before the config |
| --- | --- | --- | --- | --- |
| Local disk, start to `started` | 1335 | 1054 | 921 | 861 (from 895, noise) |
| Local disk, first pod | 2051 | 1896 | 1698 | |
| 40 ms per request, 50 MB/s, start to `started` | 2001 | | 1835 | 1781 |
| 40 ms per request, 50 MB/s, first pod | 2770 | | | 2466 |

Where the time goes:

| Work | One thread for the two large layers (64 MB), ms | A worker for one large layer, ms |
| --- | --- | --- |
| gunzip | 550 | 310 |
| Writes to OPFS | 120 | 85 |
| Two fsyncs | 170 | none |
| Hashing | 110 | |
| Reads and copies | | 65 |
| Index of the tar | | 5 |
| All | 1200 | 550 |

Writes in blocks of 1 MiB instead of the 16 KiB chunks of gunzip in Firefox, for the largest layer of nginx: 2343 -> 98 ms.

### Terminal output (2026-11-18)

Headless Chromium: Ctrl-C on `seq 1 100000000` gives the prompt back after 0.5 s, before the flow control
after more than 120 s.

### Another browser as a node

Two headless Chromium on one machine.

| | Date | Result |
| --- | --- | --- |
| `join --remote`: 20 MB from a pod of the guest to one of the tab | 2026-12-27 | 21-25 MB/s |
| `--kubelet real`: from the start of `join` to Ready, 4 cores | 2026-12-28 | 11 s |
| `--kubelet real`: 8 MiB between a pod there and one of the tab or of `join --here`, 4 cores | 2026-12-28 | 0.6-0.9 s |

### `cluster.usage` (2026-12-27)

Headless Chromium, one pod and one node: a call takes 3 to 15 ms.
