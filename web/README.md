# web: the page of Tabernetes, and its npm package

Everything of Tabernetes that is JavaScript in the browser: the terminal, the workers that keep the cluster and
the pods running, and the API with which your page starts a cluster of its own.

- **For a visitor** it is a terminal with `kubectl`. Type `tour` for a walk through it, or `help`.
- **For your page** it is one function, `createCluster`, from the npm package
  [`@jkroepke/tabernetes`](npm/README.md).

## Try it

Open <https://jkroepke.de/tabernetes/>, or put a cluster on your own page:

```sh
npm install @jkroepke/tabernetes
npx tabernetes-assets public/tabernetes   # the files that your page has to serve
```

```js
import { createCluster } from "@jkroepke/tabernetes";

const cluster = createCluster({ terminal: document.getElementById("terminal"), assets: "/tabernetes/" });
await cluster.ready;
await cluster.type("kubectl get nodes");
```

## More to read

- [The npm package](npm/README.md): all that the API can do.
- [Embedding](../docs/Embedding.md): what your page needs, and each option.
- [Terminal](../docs/Terminal.md) and [Kubernetes API](../docs/Kubernetes%20API.md).
- [Tabs and the shared worker](../docs/Tabs%20and%20the%20Shared%20Worker.md): how several tabs share a cluster.
- [AGENTS.md](AGENTS.md): the design, for those who change the code.
- [BENCH.md](BENCH.md): what was measured, and how.
