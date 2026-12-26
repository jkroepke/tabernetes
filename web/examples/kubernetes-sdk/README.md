# The Kubernetes client for JavaScript with a cluster in the tab

A page that uses the official client,
[`@kubernetes/client-node`](https://github.com/kubernetes-client/javascript), with
the cluster of `@jkroepke/tabernetes`: it creates and deletes ConfigMaps, and an
informer keeps the list up to date, also when you use `kubectl` in the terminal.

```sh
npm install
npm run build # the page, with everything it needs, in dist/
npm start     # http://localhost:8000
```

It needs a release of `@jkroepke/tabernetes` with `cluster.api`. With a build of this
repository (`mise run npm`), run `TABERNETES=../../../.build/npm npm run build`.

- `main.js`: the page. `cluster.api` has the URL and the `fetch` for the client.
- `build.mjs`: bundles it with esbuild. The client is made for Node.js, so the
  bundler puts the files of `node/` in the place of some modules. Copy both into your
  project.
- `node/undici.js`: the client sends every request with the `fetch` of the package
  `undici`. This file sends them to the cluster instead.

It was tested with version 2.0.3 of the client. What works: the API classes, `Watch`,
informers and `Log`. What does not: `Exec`, `Attach`, `PortForward` and `Cp`, because
they need WebSockets. `cluster.exec("kubectl exec ...")` runs a command in a pod.

The client ends a watch after 30 seconds without an event. An informer connects again
by itself. With `Watch`, start a new one in the callback `done`.
