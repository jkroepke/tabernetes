---
name: tabernetes-maintenance
description: "Run the maintenance routine of Tabernetes: Renovate PRs, Kubernetes and kernel bumps, rebase of the v86 fork, tests, measurements, PRs and merges."
---

# Tabernetes maintenance

Repositories: `jkroepke/tabernetes` (product), `jkroepke/v86` (emulator fork) and `jkroepke/linux` (kernel fork). Tabernetes pins a build of both forks. Read `AGENTS.md` and `CONTRIBUTING.md` of `tabernetes` and `v86` and `tabernetes/README.md` of the kernel branch first.

## Rules

- Set the Git user to the maintainer before the first commit and use `git commit -s`. No AI trailers or agent names in commit messages.
- PR titles start with `feat`, `fix`, `chore` or `docs`. The PR description discloses AI use in one sentence.
- The maintainer decides who merges. Merge only when CI is green. Ask before a force push.
- Make one change at a time, in this order: dependencies, kernel, v86. Measure each against the state before it.

## 1. Take stock

1. List open PRs, open issues, the Renovate dashboard issue, recent CI runs and the last release.
2. For every failing Renovate PR, read the log of the failed job before changing anything.
3. Leave PRs of others alone, but say that they exist.

## 2. Dependencies and Kubernetes

1. If a Renovate PR fails, make one PR that contains its bumps plus the fixes, and say that it replaces the Renovate PR.
2. A Kubernetes minor usually breaks `k8s/patch.go`. For each edit that no longer applies, look at the upstream change first: drop the edit if upstream now does the same, otherwise port it.
3. Check the vendoring of mvdan.cc/sh (new internal packages) and name clashes with our hooks.
4. Build without mise as described in `AGENTS.md` ("Testing without the maintainer's hosts"). The build boots the control plane in Node.js for the seed.
5. Run vet for `js/wasm`, the etcd shim tests and the shell tests (Wasm tests need `env -i`).
6. Compare the browser start with the last release: the release tarball against the same tarball with the new binary, headless Chromium, alternating rounds, medians. Type `kubectl run` at the prompt, 3 s after it and 10 s after it. A prompt that comes sooner makes the 3 s case look slower, because the command then meets the start of the controller-manager.

## 3. Pod kernel

The kernel is built and released in `jkroepke/linux`, branch `tabernetes/<series>-x86`. That repository has no scheduled job on purpose: this routine merges the stable releases.

1. Clone the branch (`git clone --depth 1 -b tabernetes/7.4-x86 https://github.com/jkroepke/linux`), set the Git user and run `tabernetes/merge-stable.sh`. It merges the newest stable release of the series, or says that the branch has it. If it reports conflicts, merge by hand.
2. Push the branch. The push builds the kernel and releases it as `v<version>-tabernetes-x86.<n>` in about 7 minutes. The build fails when the function order is stale. Never delete or move a tag there: it is the GPL source of a kernel that we shipped.
3. Put the version and the sha256 of the new `kernel.tar.gz` (`SHA256SUMS` of the release) into `vm/Dockerfile`, or take the PR of Renovate if there is one. CI runs the boot test.
4. For a new minor (7.5), make a new branch as `tabernetes/README.md` there describes, and renew the function order (`tabernetes/kernel-order.md` there). Then update the version in `docs/` and `AGENTS.md`.
5. Do the same for the branch `tabernetes/<series>-wasm`, the kernel of the experimental arm64 pods: its release goes into `wasmkernel/Dockerfile`, and `mise run test-wasmkernel` (in CI) decides. A merge that touches what `arch/wasm` replaces may need work there.
6. Compare the old and the new kernel with `tools/pod-bench` of `v86` (nginx, goapp, glibc).
7. To build a kernel in a sandbox, start dockerd by hand; it takes about 10 minutes on 4 cores.

## 4. Rebase the v86 fork on copy/v86

1. Run `git fetch --unshallow origin` if the clone is shallow, otherwise there is no merge base. Fetch `master` of `https://github.com/copy/v86`.
2. Build a release of the current `master` first and copy `build/v86.wasm` and `build/libv86.mjs` aside: this is the baseline. A worktree of the old `master` tells old failures from new ones.
3. Rebase on a work branch, not on `master`. Check the result with `git range-diff`: only commits with conflicts should differ.
4. Install `rustup target add wasm32-unknown-unknown`, `nasm`, `gdb`, `gcc-multilib` and `wabt`. The tests need disk images in `images/`; do not commit them.
5. Run `nasmtests`, `nasmtests-force-jit`, `rust-test`, `kvm-unit-test`, `jitpagingtests`, `expect-tests`, `tests/api` and `tests/devices`.
6. Run every failure on the old `master` as well. Known without a rebase (2026-12-24): `expect-tests` with SIMD (old libwabt), `while-do` and `xor8`, `tests/api/floppy.js` (`RegExp.escape` is missing in Node.js 22). If upstream changed the code generator on purpose, accept the new expected files (`--accept-all`) in a commit of their own.
7. Compare old and new with pod-bench: at least 8 rounds of nginx, with the order flipped every round. A fixed order once showed a 15 % slowdown that did not exist. Check `IDLE_MS` too.
8. Moving `master` to the rebased branch is a force push: ask first, push the old `master` to `backup/master-<date>`, and use `--force-with-lease`.
9. From a clean checkout of the new `master`, run `tools/dist.sh --push`. Then set the new commit of `dist` in `web/package.json`, run `npm install` in `web/` and open a PR. The saved VM states are keyed by the v86 version, so nothing else has to change.

## 5. Finish

1. Watch CI of each PR, fix failures, and check that the release run succeeds after the merge.
2. Report what changed, the numbers before and after, what was not tested, and what is left.
3. Add what the next run has to know to this skill.
