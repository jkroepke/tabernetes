# Releasing

Releases are automatic. Pull request titles follow
[Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`,
`chore:`, `docs:`).

```mermaid
flowchart LR
  pr["PR merged to main<br/>(squash, title = commit)"] --> sr["semantic-release<br/>creates the tag"]
  sr -- "workflow_dispatch" --> ci["CI on the tag"]
  ci --> dist["dist/ as tabernetes.tar.gz<br/>+ build provenance attestation"]
  ci --> img["ghcr.io/jkroepke/tabernetes:<version>, :latest"]
  ci --> npm["npm @jkroepke/tabernetes<br/>(if NPM_PUBLISH)"]
  dist --> rel["GitHub release"]
  rel --> blog["Blog pins the release<br/>(Renovate)"]
```

On every push to `main`, [semantic-release](https://semantic-release.gitbook.io/)
creates the next tag from the titles and starts CI on it (a tag pushed with
`GITHUB_TOKEN` does not start workflows by itself, a `workflow_dispatch`
does). A breaking change needs both a paragraph that starts with
`BREAKING CHANGE:` in a commit message of the pull request, which makes a major
version, and a `!` in the title (`feat!: ...`), which sorts it in the release
notes. With the `!` alone there is no release at all. The tag run builds `dist/`, pushes the node image as
`ghcr.io/jkroepke/tabernetes:<version>` and `:latest`, and publishes the
GitHub release with `tabernetes.tar.gz` and a build provenance attestation.
The bundle of a release prints `docker run` with the node image of the same
version. `Create Tag` (`.github/workflows/tag.yaml`) tags by hand.

The repository variable `RELEASES_ENABLED` (Settings, Secrets and variables,
Actions, Variables) switches the automatic releases on. Only the value `true`
creates releases; without it, changes on `main` wait for the next release.
To release them once and leave the variable as it is, start the workflow `CI`
by hand (Actions, CI, Run workflow) on `main` and tick "Create a release from
main".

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
