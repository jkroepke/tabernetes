# indexer: pods that start before their image is there

A container image is often large, and a program reads only a small part of it to start. This small
service stands next to a registry mirror and tells the page where the files of an image are. So a pod
starts as soon as the first parts have arrived, and the rest follows in the background. With a
connection of 50 Mbit/s, nginx is up after about 4 seconds instead of 10.

You don't change your images, and Tabernetes works without the service too. Chrome and Edge use it,
Firefox and Safari download whole images as before.

## Try it

You need a registry mirror, here on port 5000 of the same computer:

```sh
cd indexer
go run . -upstream http://127.0.0.1:5000 -dir /tmp/index   # listens on 127.0.0.1:5001
```

`go run . -help` lists the options.

## More to read

- [Registry Mirrors](../docs/Registry%20Mirrors.md): how to run it next to your mirror and tell the
  page about it.
- [AGENTS.md](AGENTS.md): the design, for those who change the code.
- [BENCH.md](BENCH.md): how fast it is, and how to measure it.
