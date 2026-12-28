# a64-cpu: an arm64 CPU for the browser

It runs the programs of `linux/arm64` images in a browser tab: an emulator of the user mode of AArch64, written in Rust
and compiled to WebAssembly. An interpreter starts at once, and a JIT turns hot code into WebAssembly
that the browser compiles. The kernel of the [VM](..) is no part of it: that is WebAssembly itself.

## Try it

Open <https://jkroepke.de/tabernetes/> and look at the CPU from the inside:

```sh
kubectl run -it cpu --image debian -- lscpu
```

`./build.sh` builds it with cargo, into `../dist/a64-cpu.wasm`.

## More to read

- [The VM](../../docs/The%20VM.md#the-cpu): how the CPU works, what it emulates, and its tests.
- [AGENTS.md](AGENTS.md): the design in detail, every step of the JIT with its numbers, and how to measure.
