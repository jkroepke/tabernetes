# backend: what a browser cannot do itself

Tabernetes runs Kubernetes in a browser tab, and a tab has limits: it cannot read from Docker Hub, and it
cannot open a TCP connection. This small server helps with that. You run it yourself, next to your page:

- **Images**: pods pull from Docker Hub, ghcr.io and other registries through it.
- **Fast starts**: a pod starts while its image still downloads. With a connection of 50 Mbit/s, nginx is up
  after about 4 seconds instead of 10. Chrome and Edge can do that.
- **Manifests**: `kubectl apply -f` takes the links to GitHub releases that many install guides have.
- **Joining**: another browser or a Docker node finds your cluster through it, without a public service.
- **Connections**: if you turn it on, a TURN server connects browsers that find no direct way to each other.
- **Internet**: if you want it, the pods open any connection, ping, and use real DNS.

## Try it

You need Go and a page with Tabernetes on `localhost`:

```sh
cd backend
go run .   # listens on 127.0.0.1:8090
```

```js
createCluster({ terminal: element, assets: "/tabernetes/", backend: "http://localhost:8090" });
```

`go run . -help` lists the options.

## More to read

- [Backend](../docs/Backend.md): how to run it on a server, and who can use it.
- [AGENTS.md](AGENTS.md): the design, for those who change the code.
- [BENCH.md](BENCH.md): how fast pods start with it, and how to measure that.
