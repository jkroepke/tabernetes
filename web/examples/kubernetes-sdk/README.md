# The Kubernetes client for JavaScript with a cluster in the tab

A page that uses the official client,
[`@kubernetes/client-node`](https://github.com/kubernetes-client/javascript), with
the cluster of `@jkroepke/tabernetes`: it creates and deletes ConfigMaps, and an
informer keeps the list up to date, also when you use `kubectl` in the terminal. A
second form runs a command in a pod.

[Kubernetes client](https://github.com/jkroepke/tabernetes/wiki/Kubernetes-Client) in the
wiki explains the setup step by step, for your own page.

```sh
npm install
npm run build # the page, with everything it needs, in dist/
npm start     # http://localhost:8000
```

Pods need a [registry mirror](https://github.com/jkroepke/tabernetes/wiki/Registry-Mirrors):
open the page with `?registry=https://mirror.example.com`.

It needs a release of `@jkroepke/tabernetes` with `cluster.api`. With a build of this
repository (`mise run npm`), run `TABERNETES=../../../.build/npm npm run build`.

- `main.js`: the page. `cluster.api` has the URL, the `fetch` and the `WebSocket` for
  the client.
- `build.mjs`: bundles it with esbuild. `vite.config.js` does the same with Vite.
- `node/`: the client is made for Node.js, so the bundler puts these files in the place
  of some modules. `node/bundler.mjs` has the settings for that. Copy the directory into
  your project.
- `node/undici.js`: the client sends every request with the `fetch` of the package
  `undici`. This file sends them to the cluster instead.
- `node/isomorphic-ws.js`: the same for the WebSockets of `Exec`, `Attach` and
  `PortForward`.

It was tested with version 2.0.3 of the client. What works: the API classes, `Watch`,
informers, `Log`, `Exec`, `Attach` and `PortForward`. What does not: `Cp`, because it
copies from and to local files.

The client ends a watch after 30 seconds without an event. An informer connects again
by itself. With `Watch`, start a new one in the callback `done`.
