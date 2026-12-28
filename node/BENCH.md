# Benchmarks of the node

What was measured of the nodes that join a cluster, and how. The design is in [AGENTS.md](AGENTS.md). Add new
results with the date, the machine, the browser and the number of rounds. The start of a node in the tab and
the speed of its CPU are in [wasmkernel/AGENTS.md](../wasmkernel/AGENTS.md) ("A real node").

## How to measure

```sh
node e2e/page.mjs &                                       # serves dist/
(cd node/agent && go build -o /tmp/agent .)
AGENT_BIN=/tmp/agent node e2e/nodegateway.cjs             # a node as the gateway, without Docker
node e2e/docker.cjs                                       # the whole node in Docker
node e2e/netbench.cjs 3                                   # the network of the pods, 3 rounds
```

The scripts need Playwright (`NODE_PATH`). Their first lines say what else.

## Results

### The gateway: 32 MiB to a pod (2026-12-28)

Cloud, headless Chromium, everything on one machine.

| Way | MiB/s |
| --- | --- |
| Data channel to the agent | 31-36 |
| The same, through pasta in Docker | 21 |
| WebSocket to the server of `backend/`, for comparison | 52-62 |

### The gateway: until another node takes over (2026-12-28)

Cloud, headless Chromium.

| How the node ends | Until the next connection works |
| --- | --- |
| Clean stop | at once |
| `SIGKILL` | 17-18 s, when WebRTC reports `failed` |

### Several CPUs for a node in the tab (2026-12-26)

M4.

| Change | Result |
| --- | --- |
| 8 instead of 4 CPUs, programs with 8 busy threads | 1.2 to 1.4 times as fast |
| 8 instead of 4 CPUs, memory of the browser for each node | 270 MiB more |
| First pod of a tab with the kernel for several CPUs | 425 instead of 345 ms |
