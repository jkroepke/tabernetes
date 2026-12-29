# Benchmarks

`mise run bench` compares the speed of pods in two builds of Tabernetes. Both builds take turns on your computer, and at
the end you get one table. You can also give it one build, or more than two.

```bash
mise run bench                                  # builds this checkout and compares it with the last release
mise run bench v2.4.0 v2.5.0                    # two releases, nothing to build
mise run bench --in node,firefox v2.5.0 .       # this checkout as it was built last, in Node.js and in Firefox
mise run bench --only nginx-start,zstd          # only some of the tests
mise run bench --only "real world"              # or a category of them
mise run bench --rounds 10                      # more rounds, less noise (default: 4)
mise run bench diff v2.5.0 .                    # takes results from before, and measures only what is missing
```

A build is the tag of a release, a checkout with its `dist/`, or a directory with an unpacked `tabernetes.tar.gz`. All tests
in one browser take about 15 minutes for two builds (13:39 on an M4), plus the download of the images the first time, and a second
run of what looks different. Close other programs, and connect a laptop to power.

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

All starts of a round run one after the other in a new browser. So `nginx-start` is the first pod of a visitor, and the others
find a kernel that the browser has already compiled, but not their programs. The rounds of the other tests are new pods in one tab, and
the first one does not count: there the browser still compiles. In Node.js every pod has a new process.

## Reading the table

```text
                    v2.4.0  v2.5.0    speed            noise

REAL WORLD
nginx-start     ms   80.00   72.00  +11.1 %  faster  ± 1.2 %
nginx-requests  /s    5000    5050   +1.0 %          ± 0.8 %
mean                                 +5.9 %
CPU time         s   3.200   3.100   +3.2 %
peak memory    MiB    1020    1000   +2.0 %
```

(The numbers are made up.) The columns are the medians of the builds, and the speed against the first one: `+` is
better, so less time and less memory too. The noise is half of the range of the middle half of the values, or of all of
them if there are at most four. The last two lines have all processes of the browser:

- **CPU time** of one round. Only Chrome and Node.js say it.
- **Peak memory**, the mean of the pods, with the page and the cluster. It is the resident memory twice a second, so it counts memory that
  processes share more than once, and it misses short peaks. Not in Safari and WebKitGTK, and not on Windows.

A test counts as slower if its median is more than 3 % worse, and if the new build loses at least 90 % of all pairs of an
old and a new value. The same goes for faster. But one tab can be a little faster than the next one for as long as it is open, and
the noise does not show that, because it has the values of one tab. So `bench` runs what looks different again in new tabs, and
only what is slower both times gets `SLOWER`, and only what is faster both times gets `faster`. With a slower test the command ends
with exit code 1.

Less than 3 % in one test means nothing: a release against itself differs by up to 2.5 % in many of them. Short starts, as the one
of Redis, sometimes take a third longer, with every build, which moves the mean of the real world by up to 2 %.

GitHub's machines vary too much for this, so CI does not run it.

## Not measuring twice

Every run is kept with all its values in `.build/bench/results`. `diff` prints the same table as `run`, but takes what is there and
measures only the rest:

```bash
mise run bench diff                             # the last release and this checkout, which is built first
mise run bench diff v2.5.0 .                    # a release and this checkout as it was built last
mise run bench diff v2.5.0 HEAD~1               # a revision that was measured before
mise run bench diff --only sqlite v2.4.0 v2.5.0 # only some of the tests
mise run bench diff a.json b.json               # two files of results
```

A result belongs to the tag of a release or to a commit. For a checkout with changes it belongs to the files in `dist/`. `diff` takes a
result only if the computer, the version of the browser and the test are still the same, and if it has enough rounds.

A computer is not equally fast every day. So if the two results come from different runs, `diff` says so, and it measures what
looks different again, with both builds in turns.

## From release to release

```bash
mise run bench --save v2.5.0 v2.6.0             # adds the medians to bench/history.jsonl
mise run bench history                          # the speed of all releases against the first one
```

A computer is not equally fast every day, so the values of two days cannot be compared. The history compares each release with
the one before it, both measured in turns on the same day, and multiplies the results. A test that is newer than the first release starts
with +0.0 % at the older one of the two builds that it first ran with.
