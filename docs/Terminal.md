# Terminal

The terminal runs a real POSIX shell:
[mvdan.cc/sh](https://github.com/mvdan/sh), a shell interpreter in Go,
compiled into the same binary as the control plane. Pipes, variables, loops,
`$(...)`, redirects and here-documents work.

There are no processes, so every command is a function:

- kubectl and [helm](#helm) run in-process. `kustomize build` is the kustomize in
  kubectl.
- The usual tools (`grep`, `sed`, `awk`, `jq`, `find`, `watch`, ...) are Go
  functions of `k8s/tabernetes/`, see [Tools](#tools).
- `join`, `logs` and `clear` are JavaScript.

Files land in the in-memory file system, so `kubectl get cm x -o yaml > cm.yaml`
works. Tab completes commands and files, and kubectl and helm through their own
`__complete` command, so resource types and names come from the cluster. `k` is
kubectl, too. For another short name, do what the Kubernetes documentation says:

```sh
alias kc=kubectl
complete -o default -F __start_kubectl kc
```

`~/.bashrc` runs when a terminal starts, so aliases and variables in it are
there on the next visit.

## Tools

`help` lists all commands. The tools know the common options and print what the
GNU tools print, so the commands and scripts of most guides work as they are:

- **Text**: `cat`, `cut`, `diff`, `grep`, `head`, `less`, `sed`, `sort`, `tail`,
  `tr`, `uniq`, `wc` and more. `kubectl diff` uses this `diff`.
- **JSON**: `jq` is [gojq](https://github.com/itchyny/gojq). It sorts the keys
  of objects, and big integers stay exact.
- **`awk`** is [GoAWK](https://github.com/benhoyt/goawk).
- **`openssl`** makes and shows the keys, requests and certificates of guides:
  `genrsa`, `ecparam`, `req`, `x509`, `verify`, `rand`, `dgst`, `base64` and
  `passwd -apr1`. `openssl s_client -connect 100.80.0.1:443` shows the
  certificate of a server in the cluster. It does not ask questions, so a new
  request needs `-subj` or a configuration file, and it does not encrypt
  private keys, so a new key needs `-noenc`.
- **Files**: `cp`, `dd`, `du`, `find`, `ln`, `ls`, `mkdir`, `mktemp`, `mv`, `rm`,
  `split`, `stat`, `touch`, `tree`, `truncate`, `gzip`, `unzip`, `sha256sum`, ...
- **Bytes**: `hexdump -C`, `od` and `xxd`, for example to see that a Secret is
  encrypted in etcd. `/dev/urandom`, `/dev/zero` and `/dev/null` are there, and
  `/dev/stdin` works as a filename, also for `kubectl` and `helm`.
- **`tar`** packs, lists and unpacks archives (`tar czf`, `tar tf`, `tar xzf`),
  also with `--exclude`, `--strip-components` and `-O`. It reads `.tar.bz2`
  too, but not `.tar.xz` and `.tar.zst`.
- **`git clone`** gets a public repository from GitHub, also a branch or a tag
  (`-b v1.2.0`), `git checkout` changes to another one, and `git pull` gets the
  newest files. The files show up at once, and the content of each one comes
  when a program opens it. There is no history and no `git commit`. GitHub
  allows 60 requests per hour and address without a login, and a clone takes
  two. After that, a [backend or a CORS proxy](Outgoing%20Connections#git) of the page gets the files.
- **Scripts**: `sh script.sh`, `sh -c '...'`, `curl ... | sh`, and
  `./script.sh` after `chmod +x`. `sh` and `bash` are the same shell, with the
  arrays and `[[ ]]` of Bash. Binaries do not run here, programs run in pods.
- **Running commands**: `watch kubectl get pods`, `timeout`, `xargs`, `env`,
  `sleep`, and `envsubst < template.yaml | kubectl apply -f -`. You are `root`,
  so `sudo` only runs the command.
- **`<(command)`** works, as in `diff <(helm template .) <(helm get manifest web)`.
  The command must end before its output is read. `>(command)` does not work.

## helm

`helm` is [Helm 4](https://helm.sh), with `install`, `upgrade`, `rollback`,
`template`, `test`, `create` and the rest:

```sh
helm repo add podinfo https://stefanprodan.github.io/podinfo
helm install web podinfo/podinfo --wait
helm list
```

A chart can come from three places:

- **A chart repository.** The browser downloads the index and the chart, so
  the server must allow other pages to read them (CORS). GitHub Pages does.
  Many repositories have their index there, but their charts in GitHub
  releases, which do not allow it.
- **An OCI registry**, such as
  `helm install web oci://ghcr.io/stefanprodan/charts/podinfo`. This goes
  through the [registry mirrors](Registry%20Mirrors) of the page, like the
  images. Most projects have their charts in a registry too.
- **A file.** Download the chart and
  [drop it on the terminal](#files-of-your-computer):
  `helm install web ./podinfo-7.1.0.tgz`.

The repositories and the downloaded charts are in `~`, so they are still there
after a reload. Plugins are not supported, because there are no processes.

## Links with commands

A link to the page can bring commands, for example in a blog post or a chat:

```text
https://jkroepke.de/tabernetes/#run=kubectl+create+deployment+web+--image=nginx&run=kubectl+get+pods
```

They only get onto the prompt, one after the other as in the `tour`. Nothing
runs before you press Enter, and Ctrl-C drops them. So read them first, as with
any command that somebody else gives you.

`share 'kubectl get nodes' 'kubectl get pods -A'` prints such a link, and
`share` alone one with your last command line. A link on the page of the
terminal itself works, too, while the cluster runs
(`web/src/tour.ts`).

## Files of your computer

Drop files or directories on the terminal: they land in the working directory,
and in a command line that you have begun, their names are filled in, as in
other terminals. So type `kubectl apply -f`, drop a manifest and press Enter.

- `upload [directory]` does the same with the file picker of the browser.
- `download <file>...` saves files of the shell to your computer, for example
  after `kubectl get deploy web -o yaml > web.yaml`.

The files stay in the browser. Those in `~` are still there after a reload.
One file can have up to 256 MB, because the file system is in memory
(`web/src/files.ts`).

## On a phone or a tablet

The keyboard of a phone has no Tab, Ctrl, Esc or arrow keys, so there is a row
of keys under the terminal: Tab completes, `^C` stops a command such as
`kubectl logs -f`, and the arrows go through the history. Paste takes the text
of the clipboard, the browser may ask for permission first. One finger scrolls
the terminal, and in `vi` it moves the cursor. The font gets smaller on a
narrow screen, so that the tables of kubectl have more room
(`web/src/touch.ts`).

## History and jobs

- `history` lists the command lines of the tab, and Ctrl-R searches them
  backwards like Bash. The history ends with the tab.
- `cmd &` runs in the background, `jobs` lists the jobs, `kill %1` or `kill $!`
  stops one.
- Ctrl-C stops the foreground command, `kubectl port-forward` and
  `kubectl proxy` included. On Windows and Linux, Ctrl-C copies instead while
  text is selected, and Ctrl-V pastes.

## Network from the terminal

- `wget`, `curl` and `kubectl apply -f https://...` download through the
  `fetch()` of the browser, so they only work for servers that allow CORS, for
  example `raw.githubusercontent.com`. The examples of the Kubernetes
  documentation work too: `https://k8s.io/examples/...` is the same file there.
  For the files of a GitHub release, see [Add-ons](Add-ons#manifests).
- `wget` knows `-q`, `-O`, `-P`, `-S`, `-T`, `-t`, `-U`, `--header`,
  `--post-data` and `--spider`.
- `curl` (`k8s/tabernetes/curl.go`) knows the common flags: `-X`, `-d`,
  `--json`, `-F`, `-G`, `--data-urlencode`, `-H`, `-u`, `-A`, `-e`, `-b`, `-c`,
  `-i`, `-I`, `-D`, `-v`, `-s`, `-S`, `-f`, `-L`, `-o`, `-O`, `-w`, `-m`, `-k`,
  `--cacert`, `--resolve` and `--retry`. Inside the cluster it speaks TLS itself
  and keeps cookies, so `-k`, `--resolve` and `-c` work there. Outside, the
  browser does all of that.
- `localhost` and `127.0.0.1` stay in the in-process network of the Wasm, so
  `k port-forward deploy/web 8080:80 &` and `wget -qO- localhost:8080` work.
- The terminal stands where a node stands: `curl 10.244.0.2` reaches a pod,
  and a ClusterIP, a node port or the address of a LoadBalancer Service reaches
  a ready endpoint of the Service (`k8s/tabernetes/podnet.go`). It does not
  know the names of the cluster DNS: for `curl http://web.default`, the message
  has the IP of the Service.

## `proxy` and `vnc`

`proxy` opens something inside the cluster in a new browser tab:

- `proxy 8080`: `localhost:8080` of the Wasm, for `kubectl port-forward`
- `proxy grafana` or `proxy grafana.monitoring:3000`: a Service by its name, in
  another namespace than `default` with `.<namespace>`. Without a port, it takes
  port 80 or the first one of the Service. Tab completes the names.
- `proxy 10.0.2.1` or `proxy 10.96.12.34:8080`: an address of a Service, a pod
  or a node port
- `proxy https://web.example.com/login`: the host of an Ingress or of an
  HTTPRoute (Gateway API). The request goes to the address in the status of the
  Ingress or the Gateway with that `Host` header, so no DNS name is needed.
  Certificates are not checked.

```mermaid
sequenceDiagram
  participant B as New browser tab
  participant SW as Service worker /tabernetes-proxy/
  participant T as Terminal tab
  participant G as In-process network (Go)

  B->>SW: GET /tabernetes-proxy/<terminal>/<address>/...
  SW->>T: request
  T->>G: dial the address
  G-->>T: response
  T-->>SW: response
  SW-->>B: response
```

The service worker (`web/proxy-sw.js`) hands every request of that tab to the
terminal tab, so the tab works as long as the terminal tab is open. With the
control plane in a shared worker, all terminal tabs share one `localhost`
(the one of the worker); without it, every tab has its own. The service worker
remembers which tab answers for a port, and it unregisters when the last
terminal tab that used it is gone. The status line under the terminal links
every port of a running `kubectl port-forward` and of a LoadBalancer Service
the same way (`k8s/tabernetes/forwards.go`).

The page of the application lives under a path of this site, not at `/`. The
service worker puts a small script into each page, so that most applications do
not notice:

- Links, forms, frames and workers that start with `/` or have the hostname of
  the application stay in the application, and it gets its own address as
  `Origin` and `Referer`.
- A page with scripts sees the path that it would have on its own server, and
  the address bar shows that one. F5 loads such a page again, but the reload
  button of the browser asks this site for it and finds nothing.
- WebSockets to the application go through the terminal tab as well, and an
  answer that never ends (a watch, a log, server-sent events) arrives piece by
  piece. So the web UIs of [add-ons](Add-ons#web-uis) update by themselves.

The proxy keeps the cookies itself, because a browser takes none from a service
worker.

A page that embeds the terminal has the same as an API: `cluster.fetch` and
`cluster.open` ([Embedding](Embedding#requests-and-pages-of-the-cluster)).

`vnc <port>` shows a VNC server on `localhost` of the Wasm (a
`kubectl port-forward`) on top of the terminal.
[noVNC](https://github.com/novnc/noVNC) speaks RFB, and `tabernetes.dial`
(`k8s/tabernetes/dial.go`) gives it a TCP connection into the in-process
network. `doom` uses it: it starts
[KubeDoom](https://github.com/storax/kubedoom) on the node with a Deployment
of five pause pods (`k8s/tabernetes/doom/kubedoom.yaml`), and every pod of the
default namespace is a monster. Shoot one, and KubeDoom deletes the pod. `doom` is
off by default in a page that uses `createCluster`: the option `doom: true` turns it
on ([Embedding](Embedding)).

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
