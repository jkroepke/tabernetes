---
name: tabernetes-maintenance
description: "Run the maintenance routine of Tabernetes: Renovate PRs, Kubernetes and pod kernel bumps, tests, measurements, PRs and merges."
---

# Tabernetes maintenance

Repositories: `jkroepke/tabernetes` (product) and `jkroepke/linux` (the kernel of the pods, a fork; Tabernetes pins a release of it). Read `AGENTS.md`, `CONTRIBUTING.md` and `wasmkernel/README.md` of `tabernetes` and `tabernetes/README.md` of the kernel branch first.

## Rules

- Set the Git user to the maintainer before the first commit and use `git commit -s`. No AI trailers or agent names in commit messages.
- PR titles start with `feat`, `fix`, `chore` or `docs`. The PR description discloses AI use in one sentence.
- The maintainer decides who merges. Merge only when CI is green. Ask before a force push.
- Make one change at a time, in this order: dependencies, kernel, CPU. Measure each against the state before it.

## 1. Take stock

1. List open PRs, open issues, the Renovate dashboard issue, recent CI runs and the last release.
2. For every failing Renovate PR, read the log of the failed job before changing anything.
3. Leave PRs of others alone, but say that they exist.

## 2. Dependencies and Kubernetes

1. If a Renovate PR fails, make one PR that contains its bumps plus the fixes, and say that it replaces the Renovate PR.
2. A Kubernetes minor usually breaks `k8s/patch.go`. For each edit that no longer applies, look at the upstream change first: drop the edit if upstream now does the same, otherwise port it.
3. Check the vendoring of mvdan.cc/sh (new internal packages) and name clashes with our hooks.
4. Build without mise as described in `AGENTS.md` ("Testing without the maintainer's hosts"). The build boots the control plane in Node.js for the seed.
5. After a Kubernetes minor, or when the build says that too many names of `k8s/hot.txt` are gone, run `mise run train` (without mise: `TRAIN=1 k8s/build.sh ...`) and commit `k8s/hot.txt`.
6. Run vet for `js/wasm`, the etcd shim tests and the shell tests (Wasm tests need `env -i`).
7. Compare the browser start with the last release: the release tarball against the same tarball with the new binary, headless Chromium, alternating rounds, medians. Type `kubectl run` at the prompt, 3 s after it and 10 s after it. A prompt that comes sooner makes the 3 s case look slower, because the command then meets the start of the controller-manager.
8. After a Kubernetes minor, run its conformance tests against the page (`wasmkernel/test/browser/conformance.cjs`), and update the count and the list of the tests that fail in `docs/Building.md`.

## 3. Pod kernel

The kernel is Linux compiled to WebAssembly (`arch/wasm`), built and released in `jkroepke/linux`, branch `tabernetes/<series>-wasm`. That repository has no scheduled job on purpose: this routine merges the stable releases. The branches with `-x86` are the kernels of older releases of Tabernetes: leave them and their tags as they are.

1. Clone the branch (`git clone --depth 1 -b tabernetes/7.3-wasm https://github.com/jkroepke/linux`), set the Git user and run `tabernetes/merge-stable.sh`: it merges the newest stable release of the series. A merge that touches what `arch/wasm`, `fs/tabfs` or the few changed files outside of them replace needs work by hand: `git diff <the stable release that is merged>..HEAD --stat` lists them.
2. Build it before the push (`tabernetes/README.md` there), put `vmlinux.wasm` into `wasmkernel/dist/` and run the tests of `mise run test-wasmkernel`.
3. Push the branch. Every push of a changed kernel makes a release, `v<version>-tabernetes-wasm.<n>`, so collect the changes first. Never delete or move a tag there: it is the GPL source of a kernel that we shipped.
4. Put the version and the sha256 of the new `kernel.tar.gz` (`SHA256SUMS` of the release) into `wasmkernel/Dockerfile`, or take the PR of Renovate if there is one.
5. Stay on 7.3: it is a longterm series with fixes until October 2028, and a normal one gets them for about three months. For the next longterm series (<https://www.kernel.org/category/releases.html>), ask the maintainer, make a new branch from its tag and take our commits over. Then update the version in `docs/`, `AGENTS.md`, `README.md`, `wasmkernel/` and `allowedVersions` in `renovate.json`.
6. Run the checks of the real page in Chromium and Firefox (`wasmkernel/test/browser/check.cjs`), and compare the first pod of the old and the new build with `firstpod.cjs`, several rounds in turns.

## 4. CPU of the pods

1. Bump Rust in `wasmkernel/Dockerfile`. The JIT is sensitive to the compiler: compare `wasmkernel/cpu/test/bench.mjs` and `test/pod-bench.mjs` before and after.
2. Run `node wasmkernel/cpu/test/difftest.mjs` against `qemu-aarch64` with a new seed, also with `--jit force`.
3. A new version of V8 or SpiderMonkey can change the numbers behind the thresholds of the JIT (`threshold` in `cpu/src/jit.rs`). Measure in a new browser per run: V8 shares compiled code inside a process.

## 5. Finish

1. Watch CI of each PR, fix failures, and check that the release run succeeds after the merge.
2. Report what changed, the numbers before and after, what was not tested, and what is left.
3. Add what the next run has to know to this skill.
