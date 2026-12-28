# e2e: the browser tests

These tests open the real page of Tabernetes in a browser and use it as a visitor does: start pods,
join nodes, open a second tab, come back later.

```sh
mise run build                                 # or unpack tabernetes.tar.gz of a release into dist/
node e2e/page.mjs &                            # serves dist/ and a stand-in for the registry mirror
NODE_PATH="$(npm root -g)" node e2e/check.cjs  # what a pod must do; needs Playwright
```

The first lines of each script say what it checks and what it needs. `ci.sh` starts one of the checks
with everything around it, as the workflow "Release checks" does. More is in
[Building](../docs/Building.md#checks-before-a-release).
