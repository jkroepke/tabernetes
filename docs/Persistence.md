# Persistence

The cluster survives a reload (`k8s/tabernetes/state.go`, `web/src/state.ts`).

```mermaid
flowchart LR
  cp["Control plane"] -- "snapshot of the etcd shim,<br/>PKI, tokens, kubeconfigs" --> idb[("IndexedDB")]
  root["/root of the terminal"] -- "one record per file" --> idb
  pods["Pods, and nodes<br/>of join --here"] -- "image layers,<br/>PersistentVolumes" --> opfs[("OPFS")]
  llm["llm pods"] -- "model weights" --> cache[("Cache Storage")]
```

## The cluster

Once the boot is complete, and then one second after something other than a
heartbeat lease changed, the control plane saves a snapshot of the shim (the
newest revision of every key and the leases, `etcdshim/snapshot.go`), with all
changes of that second, together with the PKI, the tokens and the kubeconfigs to IndexedDB.

The next boot starts from it:

- The store is compacted at the saved revision, so the informers list again,
  and every lease gets its full TTL.
- The nodes of the last visit are gone with their tabs, so the control plane
  deletes them with their pods before the controllers start. Deployments and
  DaemonSets start their pods again on the new nodes. Nodes of
  `join --keep` stay (see [Joining nodes](Joining%20Nodes#paired-nodes)).
- The addons are applied again only when the build brings other ones.
- A snapshot of another Kubernetes minor version or a broken one is ignored,
  and a snapshot that does not boot is deleted.

A first visit starts from a seed: the build boots the control plane once and
keeps its etcd data right after the addons in the binary. The PKI, the tokens
and the kubeconfigs are not in it; every cluster makes its own.

## Files

The files below `/root` of the terminal (not `~/.kube`) go to IndexedDB, too,
one record per file, a moment after each change. Another tab sees a new file
in `~` after its next reload.

## `shutdown --keep`, `forget`, `poweroff` and `reboot`

- `shutdown --keep` stops the control plane, the pods and the nodes in the tabs, for every tab, and
  gives their memory back. Everything is kept: Enter or the next visit starts the cluster again,
  as after the last tab was closed.
- `forget` deletes the cluster, the files, the images and the models of
  `llm`. The layers of a pod that still runs stay until the pod is gone; the
  next visit deletes them.
- `poweroff` (or `shutdown`) stops the control plane for every tab and
  deletes what `forget` deletes.
- `reboot` does the same, then the tab boots a new cluster, like on the first
  visit, and the other tabs join it on Enter.

## Hibernation

The shared worker takes a snapshot of the running control plane when the last
tab closes (`web/src/hibernate.ts`): the linear memory, the Wasm globals, the
in-memory file system and the JavaScript values that Go holds, the memory
gzipped to about 40 MB in IndexedDB.

```mermaid
sequenceDiagram
  participant T as Last tab
  participant W as Shared worker
  participant DB as IndexedDB
  participant N as Next visit

  T->>W: closes
  W->>W: copy memory, globals, fs, Go values (one task, ~0.25 s pause)
  W->>DB: gzipped image (key "hibernated")
  N->>DB: read and delete the image
  N->>N: compile the binary as always, and unpack the image in workers meanwhile
  N->>N: resume the image instead of booting kube-apiserver
```

Go is paused between two JavaScript tasks, so a copy taken in a task of its
own is consistent. The next visit compiles the binary as always, but resumes
the image instead of booting kube-apiserver: the prompt comes after about 1 s
instead of 2 s.

Callbacks of `js.FuncOf` are made again by their Go ID, objects that Go built
are rebuilt from their parts, and objects of the closed tabs (MessagePorts,
data channels) become stand-ins that are closed at once, so the goroutines
that used them end.

The image runs only in the build that wrote it. The first bytes of the binary say which build it is, so
an image of another one is not unpacked. After an update of the page, the next
visit boots from the snapshot of the etcd shim instead, so the worker saves that one, too,
right before the image.

The image is good for one start: the next visit deletes it as it reads it, and
a tab that joins the running worker deletes it too. Only Chrome 148+ keeps the
worker alive after the last tab (`extendedLifetime`), long enough to write the
image; other browsers boot as before.
