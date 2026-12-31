# Releasing

Merging the release pull request creates a release. [semrel](https://www.semrel.io/guide/release-pr/)
keeps that pull request up to date from the titles of the merged ones, which follow
[Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`,
`chore:`, `docs:`).

```mermaid
flowchart LR
  pr["PR merged to main<br/>(squash, title = commit)"] --> rpr["semrel opens or updates<br/>chore(release): vX.Y.Z"]
  rpr -- "a maintainer merges it" --> sr["semrel creates the tag"]
  sr -- "workflow_dispatch" --> ci["CI on the tag"]
  ci --> dist["dist/ as tabernetes.tar.gz<br/>+ build provenance attestation"]
  ci --> img["ghcr.io/jkroepke/tabernetes:<version>, :latest"]
  ci --> npm["npm @jkroepke/tabernetes<br/>(if NPM_PUBLISH)"]
  dist --> rel["GitHub release"]
  rel --> blog["Blog pins the release<br/>(Renovate)"]
```

After each push to `main` with green checks, the job `Release` of CI opens or updates the pull
request `chore(release): vX.Y.Z` from the branch `semrel/release-main`. It has the next version
and its entry in `CHANGELOG.md`. `feat` makes a minor version, `fix`, `perf` and `revert` a patch
version, and a `!` in the title (`feat!: ...`) or a paragraph that starts with `BREAKING CHANGE:` in
the commit message a major version. Other types alone make no release. Changes on `main` wait as
long as the pull request stays open. Do not edit its branch, the next push to `main` overwrites it.

To release, click "Approve workflows to run" on the pull request, wait for the checks and merge it.
GitHub asks for the approval because the pull request comes from `GITHUB_TOKEN`, and asks again after
each update.

When the pull request is merged, the job creates the tag on its commit and starts CI on it (a tag
pushed with `GITHUB_TOKEN` does not start workflows by itself, a `workflow_dispatch` does). The tag run builds `dist/`, pushes the node image as
`ghcr.io/jkroepke/tabernetes:<version>` and `:latest`, and publishes the
GitHub release with `tabernetes.tar.gz` and a build provenance attestation.
The bundle of a release prints `docker run` with the node image of the same
version. `Create Tag` (`.github/workflows/tag.yaml`) tags by hand.

The configuration is `.semrel.yaml`. The repository has to allow it: Settings, Actions, General,
"Allow GitHub Actions to create and approve pull requests".

The tag run also packs the npm package
[`@jkroepke/tabernetes`](https://www.npmjs.com/package/@jkroepke/tabernetes)
(`web/npm`, `mise run npm`) and publishes it with npm trusted publishing when
the repository variable `NPM_PUBLISH` is `true`; npm must name `ci.yaml` of
this repository and the environment `npm` as the trusted publisher of the
package. The environment accepts only `v*` tags, so a run on a branch cannot
publish.

Check a download with:

```bash
gh attestation verify tabernetes.tar.gz --repo jkroepke/tabernetes
```

The blog does not build Tabernetes. It pins a release (`TABERNETES_VERSION` in
its `mise.toml`), downloads `tabernetes.tar.gz`, verifies its attestation and
unpacks it.
