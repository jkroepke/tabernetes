# Benchmarks

`mise run bench` compares the speed of pods in two builds of Tabernetes. Both builds take turns on your computer, and at
the end you get one table. You can also give it one build, or more than two.

```bash
mise run bench                                  # builds this checkout and compares it with the last release
mise run bench v2.4.0 v2.5.0                    # two releases, nothing to build
mise run bench --in node,firefox v2.5.0 .       # this checkout as it was built last, in Node.js and in Firefox
mise run bench --only nginx-start,zstd          # only some of the tests
mise run bench --only "real world"              # or a category of them
mise run bench --rounds 10                      # more rounds, less noise (default: 5)
mise run bench diff v2.4.0 v2.5.0               # the table again, for two builds that were measured before
```

A build is the tag of a release, a checkout with its `dist/`, or a directory with an unpacked `tabernetes.tar.gz`. All tests
in one browser take about an hour. Close other programs, and connect a laptop to power.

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

Docker also builds the images with the test programs and WordPress, once. The builds, the images and the results of that are in
`.build/bench`.

## What it measures

`bench/tests.mjs` has the list. It is fixed, so results of different releases can be compared. There are three categories,
and each has its own mean:

| Category | What is in it |
| --- | --- |
| Synthetic: the raw speed of the CPU and the kernel | CoreMark, inner loops as image filters and neural networks have them, methods of `stress-ng --cpu`, starting processes, data through a pipe, four busy processes with four CPUs |
| Applications: programs that measure themselves, or one job for a program | sysbench, OpenSSL, zstd, lz4, 7-Zip, LuaJIT, small Python programs, SQLite |
| Real world: images from Docker Hub as people run them | nginx, Python, Node.js, Java, Redis, PostgreSQL, WordPress (PHP and Apache) |

In the last category, `-start` is the time until the pod answers: the first page of nginx and WordPress, a new PostgreSQL
database, or the end of a small program for Python and Java. The other tests are what a running pod does: pages, requests, transactions,
or compiling Python files. The image is already in the browser. WordPress has SQLite instead of a second pod for
its database. The test with four CPUs is left out in WebKitGTK, which has no shared memory for them.

Every run is a new browser (or a new Node.js process) with one pod.

## Reading the table

```text
                    v2.4.0  v2.5.0    speed            noise

REAL WORLD
nginx-start     ms   80.00   72.00  +11.1 %  faster  ± 1.2 %
nginx-requests  /s    5000    5050   +1.0 %          ± 0.8 %
mean                                 +5.9 %
CPU time         s   3.200   3.100   +3.2 %
```

(The numbers are made up.) The columns are the medians of the builds, and the speed against the first one: `+10 %` is
faster, for times too. The noise is half of the range of the middle half of the values. The CPU time is that of all processes
of the browser, for one run of each pod; only Chrome and Node.js say it.

A test counts as slower if its median is more than 3 % worse, and if the new build loses at least 90 % of all pairs of an
old and a new value. With this many tests, one of them looks slower by chance now and then. So `bench` runs what looks slower
again, and only what is slower both times gets `SLOWER`. The command then ends with exit code 1.

GitHub's machines vary too much for this, so CI does not run it.

## Comparing results later

Every run is kept with all its values in `.build/bench/results`, and `diff` prints the same table from them:

```bash
mise run bench diff                             # the first and the last build of the last run
mise run bench diff v2.4.0 v2.5.0               # two builds by their names in the table, in every place that has both
mise run bench diff --in firefox v2.4.0 v2.5.0  # only in Firefox
mise run bench diff a.json b.json               # two files of results
```

If both builds were in one run, `diff` takes that run. Otherwise it takes the newest run of each and says so: the
computer may have been slower on one of the days, so do not trust small differences then.

## From release to release

```bash
mise run bench --save v2.5.0 v2.6.0             # adds the medians to bench/history.jsonl
mise run bench history                          # the speed of all releases against the first one
```

A computer is not equally fast every day, so the values of two days cannot be compared. The history compares each release with
the one before it, both measured in turns on the same day, and multiplies the results.
