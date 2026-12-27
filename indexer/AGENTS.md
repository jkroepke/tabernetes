# AGENTS.md of indexer

Notes for agents and humans who change the index service, or how the page uses it. The rules of the repository and the decisions that concern
all of it are in the [AGENTS.md](../AGENTS.md) at its root. Read this before you change or measure
something here, and add what you learn to it in the same pull request. Paths start at the root of
the repository.

## Design and numbers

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
    waited for the rest of the image of the one before. HTTPD right behind nginx,
    M4, 6 rounds, medians: 2994 -> 1650 ms with 50 Mbit/s and 30 ms, 2134 -> 1374
    ms with 200 Mbit/s and 100 ms, on a real node 5.9 -> 3.1 s. The price: both
    images are whole later, 2 % on the first link and 10 % on the second.
  - A `registry:3` answers a range request with the whole layer (200) while the
    layer is not in its cache, and keeps it only if somebody reads it to the
    end: then the loader does that.
  - Headless Chromium, 4 cloud cores, 50 Mbit/s and 30 ms, first visit, 5
    alternating rounds, medians, `kubectl run` until the program is up (CPU of
    all processes until then): nginx 10.5 -> 3.7 s (4.2 -> 2.8), httpd 7.9 ->
    2.7 (3.6 -> 2.2), Node.js 14.0 -> 7.3 (11.2 -> 7.1), Python 11.1 -> 8.4
    (13.4 -> 12.9), Java 19.1 -> 4.8 (13.0 -> 4.9), Redis 10.1 -> 5.9 s (7.6 ->
    5.4). The whole image of nginx is there after 11.3 instead of 10.5 s, for 5.4
    instead of 4.2 s of CPU. On an unlimited link nginx does not start sooner
    (1034 against 1058 ms, 2 rounds), and a second pod right behind it took
    371 instead of 231 ms.
  - With `no-store` and the learned parts, the same but 2-3 rounds, first nginx
    whole / in parts before / without a list / with one: 50 Mbit/s and 30 ms
    11.1 / 3.9 / 4.0 / 3.9 s, 100 ms 11.2 / 7.1 / 6.1 / 4.2 s, 250 ms 11.7 /
    13.4 / 9.2 / 5.9 s; 200 Mbit/s and 30 ms 3.2 / 2.4 / 2.3 / 1.4 s, 100 ms 3.4
    / 5.7 / 3.4 / 2.3 s. Before, parts were slower than the whole image for a
    visitor far away. 100 Mbit/s and 40 ms, before -> with a list (CPU): nginx
    3.3 -> 1.7 s (3.6 -> 3.0), httpd 2.3 -> 1.3 (2.5 -> 2.1), Node.js 6.1 -> 3.6
    (8.4 -> 6.5), Python 7.5 -> 5.3 (15.3 -> 13.2), Java 4.3 -> 2.8 (6.4 ->
    4.8), Redis 5.1 -> 2.7 (6.9 -> 5.0).
  - No gain beyond the noise: places every 64 or 128 KiB, none or two parts
    ahead, a read-ahead that grows (on a near link).
  - Test: `wasmkernel/test/browser/parts.cjs`, with the indexer.
