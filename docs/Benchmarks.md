# Benchmarks

`mise run bench` compares the speed of pods in two builds of Tabernetes. Both builds take turns on your computer, and at
the end you get one table.

```bash
mise run bench                                  # builds this checkout and compares it with the last release
mise run bench v2.4.0 v2.5.0                    # two releases, nothing to build
mise run bench --in node,firefox v2.5.0 .       # this checkout as it was built last, in Node.js and in Firefox
mise run bench --only start-nginx,zstd          # only some of the tests
mise run bench --rounds 10                      # more rounds, less noise (default: 5)
```

A build is the tag of a release, a checkout with its `dist/`, or a directory with an unpacked `tabernetes.tar.gz`. All tests
in one browser take about half an hour. Close other programs, and connect a laptop to power.

## Where it runs

| `--in` | What it measures | What it needs |
| --- | --- | --- |
| `chrome` (default) | The real page in headless Chrome | Chrome, or `CHROME=<program>` |
| `firefox` | The real page in headless Firefox | Firefox 153 or newer, or `FIREFOX=<program>` |
| `safari` | The real page in Safari, in a window | macOS, Safari 27, and once `safaridriver --enable` |
| `webkitgtk` | The real page in the engine of Safari on Linux | Linux and Docker |
| `node` | Only the VM of the pods, without the page and Kubernetes | Node.js, as in `mise.toml` |

Chrome decides whether a change is faster. Node.js is good for a quick look. WebKitGTK shows how a change
behaves in JavaScriptCore if you have no Mac, but its numbers are not those of Safari.

Docker also builds the image with the test programs, once. The builds, the images and the results of that are in
`.build/bench`.

## What it measures

`bench/tests.mjs` has the list. It is fixed, so results of different releases can be compared.

- **Starts**: nginx until its first HTTP answer, a Python program with the imports of a web server, a small Java program.
  The image is already in the browser.
- **Crypto and compression**: OpenSSL, zstd, lz4, 7-Zip.
- **Programs**: CoreMark, sysbench, LuaJIT, SQLite, Python, Redis.
- **Numbers**: methods of `stress-ng --cpu`, for example matrices, floats and a sieve.
- **Kernel**: starting processes, and data through a pipe.
- **Cores**: four busy processes in a pod with four CPUs. Left out in WebKitGTK, which has no
  shared memory for them.

Every run is a new browser (or a new Node.js process) with one pod.

## Reading the table

The columns are the medians of both builds, and the speed of the new one: `+10 %` is faster, for times too. The noise is half
of the range of the middle half of the values.

A test counts as slower if its median is more than 3 % worse, and if the new build loses at least 90 % of all pairs of an
old and a new value. With this many tests, one of them looks slower by chance now and then. So `bench` runs what looks slower
again, and only what is slower both times gets `SLOWER`. The command then ends with exit code 1.

GitHub's machines vary too much for this, so CI does not run it.

## From release to release

```bash
mise run bench --save v2.5.0 v2.6.0             # adds the medians to bench/history.jsonl
mise run bench --history                        # the speed of all releases against the first one
```

A computer is not equally fast every day, so the values of two days cannot be compared. The history compares each release with
the one before it, both measured in turns on the same day, and multiplies the results.
