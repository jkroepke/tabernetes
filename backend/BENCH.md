# Benchmarks of the backend

How fast pods start with parts of their image, and how to measure it. The design is in
[AGENTS.md](AGENTS.md). Add new results with the date, the machine, the browser and the number of
rounds.

## How to measure

`e2e/page.mjs` serves a build and slows its registry down: `RATE` is in MB/s (6 is about 50 Mbit/s),
`DELAY` in ms for each request. With `INDEXER`, the page starts pods with parts of an image.

```sh
(cd backend && go run . -index-dir /tmp/index -registry-mirror docker.io=http://127.0.0.1:8079) &
INDEXER=http://127.0.0.1:8090/index/docker.io RATE=6 DELAY=30 node e2e/page.mjs &
PORT=8089 FRAMES_PORT=8088 RATE=6 DELAY=30 node e2e/page.mjs &   # without parts
NODE_PATH=<playwright> node e2e/firstpod.cjs 5 http://127.0.0.1:8079 http://127.0.0.1:8089
```

- The service makes an index at the first pull of a layer, so pull an image once before you measure.
- Let the variants take turns, as `firstpod.cjs` does with several URLs, and compare medians.

## Results

### Whole image or parts (2026-12-26)

Headless Chromium, 4 cloud cores, 50 Mbit/s and 30 ms, first visit, 5 alternating rounds, medians:
from `kubectl run` until the program is up, and the CPU time of all processes until then.

| Image | Whole, s | Parts, s | CPU whole, s | CPU parts, s |
| --- | --- | --- | --- | --- |
| nginx | 10.5 | 3.7 | 4.2 | 2.8 |
| httpd | 7.9 | 2.7 | 3.6 | 2.2 |
| Node.js | 14.0 | 7.3 | 11.2 | 7.1 |
| Python | 11.1 | 8.4 | 13.4 | 12.9 |
| Java | 19.1 | 4.8 | 13.0 | 4.9 |
| Redis | 10.1 | 5.9 | 7.6 | 5.4 |

- The whole image of nginx is there after 11.3 instead of 10.5 s, for 5.4 instead of 4.2 s of CPU.
- On an unlimited link nginx does not start sooner (1034 against 1058 ms, 2 rounds), and a second pod
  right behind it took 371 instead of 231 ms.

### `no-store` and the learned parts (2026-12-26)

The same machine and browser, 2-3 rounds, first nginx pod, in seconds. "Before" is without `no-store`
and without a list of the parts that a start reads first.

| Link | Whole | Parts, before | Without a list | With a list |
| --- | --- | --- | --- | --- |
| 50 Mbit/s, 30 ms | 11.1 | 3.9 | 4.0 | 3.9 |
| 50 Mbit/s, 100 ms | 11.2 | 7.1 | 6.1 | 4.2 |
| 50 Mbit/s, 250 ms | 11.7 | 13.4 | 9.2 | 5.9 |
| 200 Mbit/s, 30 ms | 3.2 | 2.4 | 2.3 | 1.4 |
| 200 Mbit/s, 100 ms | 3.4 | 5.7 | 3.4 | 2.3 |

100 Mbit/s and 40 ms, parts before and with a list:

| Image | Before, s | With a list, s | CPU before, s | CPU with a list, s |
| --- | --- | --- | --- | --- |
| nginx | 3.3 | 1.7 | 3.6 | 3.0 |
| httpd | 2.3 | 1.3 | 2.5 | 2.1 |
| Node.js | 6.1 | 3.6 | 8.4 | 6.5 |
| Python | 7.5 | 5.3 | 15.3 | 13.2 |
| Java | 4.3 | 2.8 | 6.4 | 4.8 |
| Redis | 5.1 | 2.7 | 6.9 | 5.0 |

### A second pod while the first image still loads (2026-12-27)

HTTPD right behind nginx, before and after the loaders of all pods share the link. M4, 6 rounds,
medians.

| Where, link | Before | After | Both images whole |
| --- | --- | --- | --- |
| Tab, 50 Mbit/s and 30 ms | 2994 ms | 1650 ms | 2 % later |
| Tab, 200 Mbit/s and 100 ms | 2134 ms | 1374 ms | 10 % later |
| Real node | 5.9 s | 3.1 s | |
