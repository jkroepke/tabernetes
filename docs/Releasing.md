# Releasing

Releases are automatic. Pull request titles follow
[Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`,
`chore:`, `docs:`).

```mermaid
flowchart LR
  pr["PR merged to main<br/>(squash, title = commit)"] --> sr["semantic-release<br/>creates the tag"]
  sr -- "workflow_dispatch" --> ci["CI on the tag"]
  ci --> dist["dist/ as tabernetes.tar.gz<br/>+ build provenance attestation"]
  ci --> img["ghcr.io/jkroepke/tabernetes:<version>, :latest<br/>(and Docker Hub)"]
  ci --> npm["npm @jkroepke/tabernetes<br/>(if NPM_PUBLISH)"]
  dist --> rel["GitHub release"]
  rel --> blog["Blog pins the release<br/>(Renovate)"]
```

On every push to `main`, [semantic-release](https://semantic-release.gitbook.io/)
creates the next tag from the titles and starts CI on it (a tag pushed with
`GITHUB_TOKEN` does not start workflows by itself, a `workflow_dispatch`
does). The tag run builds `dist/`, pushes the node image as
`ghcr.io/jkroepke/tabernetes:<version>` and `:latest`, and publishes the
GitHub release with `tabernetes.tar.gz` and a build provenance attestation.
The bundle of a release prints `docker run` with the node image of the same
version. `Create Tag` (`.github/workflows/tag.yaml`) tags by hand.

`join --here` pulls the node image in the browser, and ghcr.io sends no CORS
headers. So the tag run also pushes it to Docker Hub as `jkroepke/tabernetes`,
where the registry mirror of the page finds it. This needs the repository
variable `DOCKERHUB_USERNAME` and the secret `DOCKERHUB_TOKEN`, an access token
that can read and write. Without the variable, only ghcr.io gets the image.

The repository variable `RELEASES_ENABLED` (Settings, Secrets and variables,
Actions, Variables) switches the automatic releases on. Only the value `true`
creates releases; without it, changes on `main` wait for the next release.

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
