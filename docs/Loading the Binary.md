# Loading the binary

The binary is around 290 MB, or 28 MB with zstd (gzip: 45 MB). GitHub Pages
does not send `Content-Encoding` for it, and `DecompressionStream` has no
zstd. The page fetches the `.zst` file and unpacks it with
[zstddec](https://github.com/donmccurdy/zstddec) (zstd compiled to
WebAssembly) in Web Workers, frame by frame while it downloads.

```mermaid
flowchart LR
  net["fetch tabernetes.wasm.zst<br/>(32 MiB zstd frames)"] --> u1["unzstd worker"]
  net --> u2["unzstd worker"]
  net --> u3["unzstd worker"]
  u1 --> tab["First tab"]
  u2 --> tab
  u3 --> tab
  tab -- "chunks" --> sw["Shared worker:<br/>streaming compile"]
  tab -- "data segments<br/>(heap snapshot)" --> sw
  sw --> run["main() from the snapshot"]
  cache[("Cache Storage")] -.-> net
```

The browser compiles the WebAssembly while the bytes arrive, so download,
unpacking and compiling overlap. The first tab hands the unpacked bytes on to
the shared worker of the control plane: a shared worker cannot start workers
of its own and would unpack the frames one after the other, about 1.5 s
longer.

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
