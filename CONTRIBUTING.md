# Contributing Guidelines

Contributions are welcome via GitHub pull requests. This document outlines
the process to help get your contribution accepted.

These guidelines apply to everyone, whether a change is written by hand or
with the help of AI tools. AI agents read the same rules through
[AGENTS.md](./AGENTS.md).

## Sign off Your Work

The Developer Certificate of Origin (DCO) is a lightweight way for
contributors to certify that they wrote or otherwise have the right to submit
the code they are contributing to the project. Here is the full text of the
[DCO](http://developercertificate.org/). Contributors must sign-off that they
adhere to these requirements by adding a `Signed-off-by` line to commit
messages.

```text
This is my commit message

Signed-off-by: Random J Developer <random@developer.example.org>
```

See `git help commit`:

```text
-s, --signoff
    Add Signed-off-by line by the committer at the end of the commit log
    message. The meaning of a signoff depends on the project, but it typically
    certifies that committer has the rights to submit this work under the same
    license and agrees to a Developer Certificate of Origin (see
    http://developercertificate.org/ for more information).
```

## How to Contribute

1. Fork this repository, develop, and test your changes
1. Remember to sign off your commits as described above
1. Submit a pull request

### Technical Requirements

* Must pass [DCO check](#sign-off-your-work)
* Must pass the CI jobs (build, tests, lint)
* Must pass the [tests](#build-and-test) of the parts it changes

### Pull Request Conventions

* **PR title format**: must start with `feat`, `fix`, `chore` or `docs`
  ([Conventional Commits](https://www.conventionalcommits.org/), checked by
  `pr-check.yaml`).
* **Squash merge only**: the PR title becomes the commit message on `main`,
  and semantic-release creates the next release from it. Add new commits when
  you address review feedback instead of squashing your history.
* **Force push**: ask the maintainer before you force push a branch that is
  under review.
* **Dependencies**: Renovate manages all dependency updates. passt (pasta) is
  pinned to a fixed commit on purpose and has no Renovate rule.

## Development

### Repository Layout

* `k8s/`: the Wasm binary (Kubernetes control plane, kubectl, the shell, the
  etcd shim) and the patches of the Kubernetes tree (`patch.go`, `_overlay`).
* `web/`: the terminal, the workers, the npm API and the page side of Tabernetes.
* `ctab/`: runs the pods of a tab: the JavaScript around the VM (images, volumes, network).
* `ntab/`: runs the node of `join --here`, on top of `ctab/`.
* `vm/`: the VM of the pods and of that node: the build of the kernel, the AArch64 CPU,
  the devices in JavaScript, `init`, the runtime API and their tests.
* `backend/`: the optional server of a page: images of registries, their index for pods that
  start before their whole image is there, the relay of `join`, and the gateway to the internet.
* `contrib/`: templates that Tabernetes itself does not need. `contrib/cloudflare/`: the mirror for the images as a Cloudflare Worker, for pages without a server.
* `node/`: the Docker node image and its agent.
* `e2e/`: the browser tests of the whole page: pods, nodes, joining, the npm API,
  the conformance tests of Kubernetes.
* `bench/`: compares the speed of pods in two builds (`mise run bench`).
* `docs/`: the pages of the [wiki](https://github.com/jkroepke/tabernetes/wiki),
  published on every push to `main`.

The [wiki](https://github.com/jkroepke/tabernetes/wiki) (`docs/`) explains how
Tabernetes works.
[AGENTS.md](./AGENTS.md) holds the decisions, constraints and gotchas behind
it that are not obvious from the code, and says which directories have an
`AGENTS.md` of their own with the details. Read them before you change something.

### Build and Test

The tasks live in `mise.toml`. See
[Building](https://github.com/jkroepke/tabernetes/wiki/Building) in the wiki.

```bash
mise run build       # everything into dist/
mise run test        # etcd shim tests, shell tests, VM init tests, go vet of the agent
mise run lint        # ESLint, Oxlint for forgotten awaits, and tsc for the types
```

A change of the `data-*` contract of `web/src/index.ts` needs a change of the
shortcode in [jkroepke/blog](https://github.com/jkroepke/blog) after the
release.

### Style

* Write docs and comments in plain English (B2 level): short sentences that
  explain the why.
* Tabernetes runs upstream Kubernetes components. When a tab feature prints
  events or status, copy the upstream messages from the Kubernetes source
  instead of inventing text.
* Browser features that only some browsers have must degrade silently
  (feature detection, fallback, no errors in other browsers).

### Performance Changes

A change that claims to be faster must say how it was measured: the
workload, before and after, and how many rounds. Run-to-run variance is
about one second, so measure in several alternating rounds and report
medians. Put the numbers in the PR description. For pods, `mise run bench`
does this ([Benchmarks](https://github.com/jkroepke/tabernetes/wiki/Benchmarks)).

### AI Guidance

Using AI tools to help write your PR is acceptable, but as the author, you
are responsible for understanding every change. If you used AI tools in
preparing your PR, you must disclose this in the description of your PR. For
example, including "This PR was written in part with the assistance of
generative AI," in the PR description is sufficient.

Listing AI tooling as a co-author, co-signing commits using an AI tool, or
using the assisted-by, co-developed or similar commit trailer is not allowed.

The commit message or the PR description is the primary way in which you
communicate the intention of a pull request to maintainers and other
contributors.

Please do not use AI to generate the commit message, as it can often turn
into an unnecessary wall of text, with code-level details about the change,
without capturing original motivations for it. If such a description is
raised, it will be ignored for review until rectified.

Do not leave the first review of AI generated changes to the reviewers.
Verify the changes (code review, testing, etc.) before submitting your PR.
Reviewers may ask questions about your AI-assisted code, and if you cannot
explain why a change was made, the PR will be closed.

When responding to review comments, you must do so without relying on AI
tools. Reviewers want to engage directly with you, not with generated
responses. If you do not engage directly with reviewers, the PR will be
closed.

## Community Requirements

This project is released with a [Contributor Covenant](./CODE_OF_CONDUCT.md).
By participating in this project you agree to abide by its terms.
