# Terminal

The terminal runs a real POSIX shell:
[mvdan.cc/sh](https://github.com/mvdan/sh), a shell interpreter in Go,
compiled into the same binary as the control plane. Pipes, variables, loops,
`$(...)`, redirects and here-documents work.

There are no processes, so every command is a function:

- kubectl runs in-process.
- A few coreutils (`grep`, `head`, `wc`, `xargs`, ...) live in
  `k8s/tabernetes/coreutils.go`.
- `join`, `logs` and `clear` are JavaScript.

Files land in the in-memory file system, so `kubectl get cm x -o yaml > cm.yaml`
works. Tab completes commands and files, and kubectl through its own
`__complete` command, so resource types and names come from the cluster.

## History and jobs

- `history` lists the command lines of the tab, and Ctrl-R searches them
  backwards like Bash. The history ends with the tab.
- `cmd &` runs in the background, `jobs` lists the jobs, `kill %1` stops one.
- Ctrl-C stops the foreground command, `kubectl port-forward` and
  `kubectl proxy` included. On Windows and Linux, Ctrl-C copies instead while
  text is selected, and Ctrl-V pastes.

## Network from the terminal

- `wget` downloads through the `fetch()` of the browser, so it only works for
  servers that allow CORS, for example `raw.githubusercontent.com`.
- `localhost` and `127.0.0.1` stay in the in-process network of the Wasm, so
  `k port-forward deploy/web 8080:80 &` and `wget -qO- localhost:8080` work.
- The terminal is not in the pod network, but `wget 10.244.0.2` still reaches
  a pod: a pod IP or a ClusterIP goes through the port-forward of the
  apiserver to the pod, or to a ready endpoint of the Service
  (`k8s/tabernetes/podnet.go`).

## `proxy` and `vnc`

`proxy 8080` opens `localhost:8080` of the Wasm in a new browser tab:

```mermaid
sequenceDiagram
  participant B as New browser tab
  participant SW as Service worker /tabernetes-proxy/
  participant T as Terminal tab
  participant G as In-process network (Go)

  B->>SW: GET /tabernetes-proxy/<terminal>/8080/...
  SW->>T: request
  T->>G: dial localhost:8080
  G-->>T: response
  T-->>SW: response
  SW-->>B: response
```

The service worker (`web/proxy-sw.js`) hands every request of that tab to the
terminal tab, so the tab works as long as the terminal tab is open. With the
control plane in a shared worker, all terminal tabs share one `localhost`
(the one of the worker); without it, every tab has its own. The service worker
remembers which tab answers for a port, and it unregisters when the last
terminal tab that used it is gone. While `kubectl port-forward` runs, the
status line under the terminal links each of its local ports the same way
(`k8s/tabernetes/forwards.go`).

`vnc <port>` shows a VNC server on `localhost` of the Wasm (a
`kubectl port-forward`) on top of the terminal.
[noVNC](https://github.com/novnc/noVNC) speaks RFB, and `tabernetes.dial`
(`k8s/tabernetes/dial.go`) gives it a TCP connection into the in-process
network. `doom` uses it: it starts
[KubeDoom](https://github.com/storax/kubedoom) on the node with a Deployment
of five pause pods (`k8s/tabernetes/doom/kubedoom.yaml`), and every pod of the
default namespace is a monster. Shoot one, and KubeDoom deletes the pod.

## A tty for kubectl

The terminal has no tty device, but kubectl gets one: the js variant of
`github.com/moby/term` (`k8s/_overlay/`) reports the terminal of the page as a
tty, so `kubectl exec -it`, `attach -it` and `run -it --rm` go to raw mode and
send every key to the container (`k8s/tabernetes/ttyexec.go`). A workload
without a tty of its own (llm) gets the line editing of a tty in canonical
mode from the kubelet. `kubectl exec -i` without `-t` edits the lines on the
terminal and sends Ctrl-C as `\x03` (`k8s/tabernetes/exec.go`).

Only one `kubectl exec -t`, `attach -t` or `edit` runs at a time; another tab
waits for it, because the terminal hooks of kubectl are process wide.

## `vi` and `kubectl edit`

`vi` (`k8s/tabernetes/vi.go`) is a small vi for manifests. It runs in raw
mode: while it runs, the terminal sends every key to it. `kubectl edit` opens
it in-process, because js/Wasm cannot start an editor process.

## `free`

`free` shows the WebAssembly memory (wasm32 ends at 4 GiB, and the linear
memory never shrinks), the Go heap and the number of goroutines.
