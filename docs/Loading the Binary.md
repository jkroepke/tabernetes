# Loading the binary

The Go binary is around 260 MB, or 28 MB with zstd. GitHub Pages does not send
`Content-Encoding` for it, and `DecompressionStream` has no zstd. The page
fetches the `.zst` file and unpacks it with
[zstddec](https://github.com/donmccurdy/zstddec) (zstd compiled to
WebAssembly) in Web Workers, frame by frame while it downloads.

```mermaid
flowchart LR
  net["fetch tabernetes.wasm.zst"] -- "first module<br/>(32 MiB zstd frames)" --> u["unzstd workers"]
  u --> tab["First tab"]
  tab -- "chunks" --> sw["Shared worker:<br/>streaming compile"]
  tab -- "data segments<br/>(heap snapshot)" --> sw
  sw --> run["main() from the snapshot"]
  net -- "tables of Go about<br/>rarely used code" --> run
  net -- "parts of rarely used code<br/>(one zstd frame each)" --> kept["kept packed in<br/>the shared worker"]
  kept -- "when a function<br/>is called" --> run
  cache[("Cache Storage")] -.-> net
```

The browser compiles the WebAssembly while the bytes arrive, so download,
unpacking and compiling overlap. The first tab hands the unpacked bytes on to
the shared worker of the control plane: a shared worker cannot start workers
of its own and would unpack the frames one after the other, about 1.5 s
longer.

## Code that comes later

Fewer than a fifth of the functions in the binary run on a normal first visit.
The rest is for resources and options that few people use. The build moves them
out of the binary into about ten smaller modules (`k8s/split.mjs`). They are at
the end of the same file, so the cluster starts after half of the download, and
the browser has less to compile.

`k8s/hot.txt` names the functions that run. `mise run train` writes it: it boots
the cluster in Node.js and runs common commands. That is only needed after an
update of Kubernetes, see [Building](Building#update-kubernetes), or for a
common command that is slow at its first use: it belongs into the commands of
`k8s/train.mjs`. Every build also boots the cluster up to its first pod, and
adds the functions that are newer than the list.

A stub takes the place of a function that was moved. When Go calls it, the
goroutine waits, the page unpacks and compiles the module with that function,
and the call goes on. The first use of such a command takes a moment longer.
Other goroutines run on meanwhile.

Go also has tables about every function: its name, its lines, and which words
on its stack are pointers. The tables of the functions that were moved are a
module of their own, the first one after the binary. The page puts them into
the memory of Go right after the start.

## Heap snapshot

The binary holds a snapshot of its own heap after the init of all Go packages
(`k8s/snapshot.mjs`, at build time). That init takes about 0.9 s in the
browser. The page starts the program from the snapshot instead, in the tab and
in the shared worker, so `main` runs after a few milliseconds.

The build also boots the control plane once and keeps the etcd data right
after the addons as a seed in the binary, so a first visit starts like a
return visit (see [Persistence](Persistence)).

## Cache

The blog fingerprints the files with Hugo, so the name of the binary changes
with its content. The page keeps the binary in the Cache Storage of the
browser and the next visit downloads nothing. GitHub Pages itself sends only
`max-age=600`.

A return visit after the last tab closed can resume a hibernated control
plane instead of booting it (see [Persistence](Persistence#hibernation)).
