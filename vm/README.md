# vm: Linux in a browser tab

A small virtual machine for your browser: a real Linux kernel, compiled to WebAssembly, that runs the unmodified
`linux/arm64` images of Docker Hub. It has no PC around it, no disk and no BIOS, so it boots in some 30 ms.
Tabernetes gives one to each pod of a tab.

## Try it

Open <https://jkroepke.de/tabernetes/> and type in its terminal:

```sh
kubectl run -it linux --image debian -- bash
```

Or run an image without a browser, in Node.js 24.20 or newer (the build needs Docker):

```sh
mise run vm                                # the kernel, the CPU and init, into vm/dist/
vm/test/pull.sh nginx:1.29 /tmp/nginx      # the layers of the image, from Docker Hub
INIT=vm/dist/init node vm/test/app.mjs /tmp/nginx --http 80/
```

## What is here

| | |
| --- | --- |
| [`cpu/`](cpu) | the CPU: runs the arm64 programs of an image |
| `host/` | the devices in JavaScript: files, network, console |
| `api/` | the runtime API: machines, containers and images for your own code |
| `init/` | the first process of a machine, in C |
| `test/` | tests and benchmarks |

## More to read

- [The VM](../docs/The%20VM.md): how it works, which images run, the runtime API, build and tests.
- [Pods in the tab](../docs/Pods.md) and [Pod network](../docs/Pod%20Network.md): what Tabernetes makes of it.
- [AGENTS.md](AGENTS.md): the design in detail, for those who change the code.
