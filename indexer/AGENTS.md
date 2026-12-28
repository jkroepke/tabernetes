# AGENTS.md of indexer

Notes for agents and humans who change the index service, or how the page uses it. The rules of the repository and the decisions that concern
all of it are in the [AGENTS.md](../AGENTS.md) at its root. Read this before you change or measure
something here, and add what you learn to it in the same pull request. Paths start at the root of
the repository. How to measure, and all results, are in [BENCH.md](BENCH.md); here is only the number
that decided something.

## Design

- **A pod starts with parts of its image** (`indexer/`, `wasmkernel/api/parts.mjs`,
  2026-12-26): off unless the mirror in `registry` has `parts`, the URL of an
  index service. A first visitor waited for the download (nginx: 62 MB, 10 s at
  50 Mbit/s), and a start reads a small part of it. Images stay unmodified, and
  the index is made from the layer at its first pull, so nobody maintains
  profiles.
  - The index has the tar without the data of its files, and a place every 256
    KiB from which the gzip file unpacks: `DecompressionStream` gets the 32 KiB
    before the place as a small deflate stream (the prelude), the bytes of a
    range request and an empty last block. 2-7 % of the layer.
  - One loader worker per pod fetches what a read of tabfs waits for (the kernel
    could already wait for a read), plus one part ahead, and the rest once
    nobody asked for 100 ms. It ends with its pod, and the next pod with the
    layer goes on. The pages share the file by `readwrite-unsafe` handles, which only
    Chromium has: Firefox pulls whole layers, as without the index.
  - The digest of the whole tar is checked at the end (`rootfs.diff_ids`), so a
    pod runs on unchecked data until then. If it is wrong, the layer is not
    kept, and the next pull takes the whole one.
  - The indexer deletes what nobody asked for in a week (`-keep`). A page may have
    kept the head of an index that is gone: the 404 for the preludes makes the
    indexer make it again, and after the third one the page takes the layer from
    its start.
  - The index service learns the parts that a start reads first
    (`indexer/first.go`, 2026-12-26). A start reads ~25 places of nginx one after
    the other, and each waited for a round trip. The reader tells the order once
    its program read no new part of any layer for 3 s or ended (a layer alone is
    quiet while the program waits for another one, so on a slow link the list of
    it was one part long), if that differs from the list of the service, and the
    loader of the next visitor gets these parts at once. The service keeps the
    last 5 reports per image, because images share their base layer and read
    other parts of it, and nobody maintains them.
  - Range requests need `cache: "no-store"`: the HTTP cache of Chromium does
    one request after the other for the same URL, whatever range each has.
  - Without a list and with answers that take over 60 ms to begin, the background
    goes on while a reader waits, behind the parts that were asked for last.
  - All pods share the link, also those of other tabs (2026-12-27). A loader whose
    program waits says so on a BroadcastChannel, and the others stop their background
    (`#yield` in `parts.mjs`). A request of the background that is larger than what
    comes in one round trip ends then, and the rest of it comes later. Before, a pod
    waited for the rest of the image of the one before: HTTPD right behind nginx
    takes 1650 instead of 2994 ms (M4, 50 Mbit/s and 30 ms). The price: both
    images are whole a little later.
  - A `registry:3` answers a range request with the whole layer (200) while the
    layer is not in its cache, and keeps it only if somebody reads it to the
    end: then the loader does that.
  - What it brings: nginx starts in 3.7 instead of 10.5 s on a link of 50 Mbit/s,
    and not sooner on an unlimited one. The whole image comes a little later and
    costs more CPU time. Before the learned parts and `no-store`, parts were slower
    than the whole image for a visitor far away (200 Mbit/s and 100 ms).
  - No gain beyond the noise: places every 64 or 128 KiB, none or two parts
    ahead, a read-ahead that grows (on a near link).
  - Test: `e2e/parts.cjs`, with the indexer.
