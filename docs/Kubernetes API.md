# Kubernetes API

How a page uses the Kubernetes API of the cluster of the
[npm package](Embedding#npm-package). `cluster.api.fetch` is the `fetch` of the browser
for the kube-apiserver in the tab, so there is nothing more to install or to configure.

```js
import { createCluster } from "@jkroepke/tabernetes";

const cluster = createCluster({ terminal: document.getElementById("terminal"), assets: "/tabernetes/" });

const res = await cluster.api.fetch("/api/v1/namespaces/default/pods");
const { items } = await res.json();
console.log(items.map((pod) => pod.metadata.name));
```

- The control plane adds the login. The user is the admin of the terminal.
- The first request waits until the cluster runs. There is no need to wait for
  `cluster.ready`.
- A request does not wait for the terminal, unlike `cluster.kubectl`, `get` and `apply`.

`kubectl get pods -v 8` in the terminal prints the requests of a kubectl command, and the
[API reference](https://kubernetes.io/docs/reference/kubernetes-api/) has all paths.

## Requests with errors

`fetch` does not throw for a status such as 404. The body is then a `Status` object
that says why. This function does both, and the examples below use it:

```js
async function k8s(method, path, body, type = "application/json") {
  const res = await cluster.api.fetch(path, {
    method,
    headers: body && { "content-type": type },
    body: body && JSON.stringify(body),
  });
  const object = await res.json();
  if (!res.ok) throw new Error(object.message); // pods "web" not found
  return object;
}
```

## Create, change and delete

```js
const pods = "/api/v1/namespaces/default/pods";

await k8s("POST", pods, {
  metadata: { name: "web" },
  spec: { containers: [{ name: "nginx", image: "nginx:alpine" }] },
});
await k8s("PATCH", `${pods}/web`, { metadata: { labels: { app: "web" } } }, "application/merge-patch+json");
const pod = await k8s("GET", `${pods}/web`);
console.log(pod.metadata.labels.app, pod.status.phase);
```

`k8s("DELETE", ...)` with the path of an object deletes it. For YAML, `cluster.apply(yaml)`
is simpler.

## Watch

A watch is an answer that does not end, with an event as JSON on each line. The same
function reads the lines of a watch and of a log:

```js
async function* lines(path, signal) {
  const res = await cluster.api.fetch(path, { signal });
  if (!res.ok) throw new Error((await res.json()).message);
  let rest = "";
  for await (const text of res.body.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + text).split("\n");
    rest = parts.pop();
    yield* parts;
  }
  if (rest) yield rest;
}

for await (const line of lines(`${pods}?watch=1`)) {
  const { type, object } = JSON.parse(line); // ADDED, MODIFIED, DELETED
  const ready = object.status.containerStatuses?.[0].ready;
  console.log(type, object.metadata.name, ready);
  if (ready) break; // ends the watch, in the cluster too
}
```

The kube-apiserver ends a watch after some time, 30 to 60 minutes. A page that shows a
list for longer starts the watch again. With `signal`, an `AbortController` ends it
from outside of the loop.

## Logs

```js
for await (const line of lines(`${pods}/web/log?follow=1`)) { // kubectl logs -f web
  console.log(line);
  if (line.includes("ready for start up")) break;
}
```

## Run a command in a pod

`cluster.exec` runs a line of the terminal, and `kubectl exec` is one:

```js
const { stdout, stderr, exitCode } = await cluster.exec("kubectl exec -i web -- sh", {
  stdin: "cat /etc/hostname",
});
console.log(stdout, exitCode);
```

It waits for a command that runs in the terminal. `cluster.api.WebSocket` does not. It
speaks the protocol of the kube-apiserver, where the first byte of a message says what
it is: 1 is stdout, 2 is stderr, and 3 is the status at the end.

```js
const query = new URLSearchParams([["stdout", 1], ["stderr", 1], ["command", "ls"], ["command", "/"]]);
const ws = new cluster.api.WebSocket(`${cluster.api.server}${pods}/web/exec?${query}`, ["v5.channel.k8s.io"]);
ws.binaryType = "arraybuffer";
ws.onmessage = ({ data }) => {
  const bytes = new Uint8Array(data);
  console.log(bytes[0], new TextDecoder().decode(bytes.subarray(1)));
};
ws.onerror = ({ message }) => console.error(message); // why it did not open
```

For HTTP to a pod or a Service, use `cluster.fetch("http://...")`:
[Requests and pages of the cluster](Embedding#requests-and-pages-of-the-cluster).

## Another user

A request with an `Authorization` header is the user of that token, for example a
ServiceAccount, and RBAC applies:

```js
const { status } = await k8s("POST", "/api/v1/namespaces/default/serviceaccounts/default/token", { spec: {} });
const secrets = await cluster.api.fetch("/api/v1/secrets", {
  headers: { authorization: `Bearer ${status.token}` },
});
console.log(secrets.status); // 403
```

A WebSocket has no headers. There, the token goes into one more protocol,
`base64url.bearer.authorization.k8s.io.<token>`, encoded as base64url without `=`.
