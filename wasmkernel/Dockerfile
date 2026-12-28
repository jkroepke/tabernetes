# What the VM of a pod is made of (README.md): the kernel, the CPU of its
# programs and PID 1.
#
#   docker build --output type=local,dest=out wasmkernel
#
# (with --build-arg OPTIMIZE=1 the smaller files of a release, 1-2 minutes more)
# writes vmlinux.wasm, node/vmlinux.wasm (the kernel of join --here),
# a64-cpu.wasm, init and licenses/ to out/ (mise run wasmkernel: to
# wasmkernel/dist/).
ARG PYTHON_IMAGE=mirror.gcr.io/library/python:3.15-alpine
ARG RUST_IMAGE=mirror.gcr.io/library/rust:1.97-slim
ARG NODE_IMAGE=mirror.gcr.io/library/node:26-alpine

# Linux compiled to WebAssembly, built and released by jkroepke/linux
# (arch/wasm and tabernetes/ on its branch tabernetes/<series>-wasm). The tag
# is the source of the kernel; Renovate updates it with the checksum
# (renovate.json). To try a kernel without a release, pass its build:
#
#   docker build --build-context kernel=<jkroepke/linux>/out/kernel ... wasmkernel
FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS kernel-release
ADD --checksum=sha256:bc35831af6ea1affba85dd71bfd81c4113b53b92b310d746ceaa1930fb74b231 https://github.com/jkroepke/linux/releases/download/v7.3.11-tabernetes-wasm.3/kernel.tar.gz /kernel.tar.gz
RUN mkdir /out && tar -xzf /kernel.tar.gz -C /out

FROM scratch AS kernel
COPY --from=kernel-release /out/ /

# The CPU that runs the linux/arm64 programs of the image (cpu/), and the ones
# of a machine with several CPUs
FROM --platform=$BUILDPLATFORM ${RUST_IMAGE} AS cpu
RUN rustup target add wasm32-unknown-unknown
WORKDIR /src
COPY cpu/ /src/
RUN cargo build --release --locked \
  && mkdir /out \
  && cp target/wasm32-unknown-unknown/release/a64_cpu.wasm /out/a64-cpu.wasm \
  && ./build-smp.sh /out/smp

# The kernel of a node runs on several CPUs: one file with their module
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS node-kernel
COPY smp.mjs cpu/anycpu.mjs /src/
COPY --from=kernel /node/vmlinux.wasm /src/
COPY --from=cpu /out/smp/ /src/
RUN cd /src && node anycpu.mjs cpu1.wasm cpu2.wasm cpu.wasm && node smp.mjs vmlinux.wasm cpu.wasm /vmlinux.wasm

# PID 1 (init/)
FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS init-build
# renovate: pypi=ziglang
ARG ZIG_VERSION=0.17.1
RUN pip install --no-cache-dir --root-user-action=ignore "ziglang==${ZIG_VERSION}"
COPY init/init.c /src/init.c
RUN mkdir /out \
  && python -m ziglang cc -target aarch64-linux-musl -static -Os -s -Wall -Wextra -Werror -o /out/init /src/init.c

FROM scratch AS files
COPY --from=kernel / /
COPY --from=node-kernel /vmlinux.wasm /node/vmlinux.wasm
COPY --from=cpu /out/a64-cpu.wasm /a64-cpu.wasm
COPY --from=init-build /out/init /init

# A release has smaller files (OPTIMIZE in mise.toml, numbers in AGENTS.md, "Size"): without the
# names of the functions, and through wasm-opt
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS optimized
# renovate: npm=binaryen
ARG BINARYEN_VERSION=134.0.0
ARG OPTIMIZE=
COPY optimize.sh /
COPY --from=files / /out/
RUN if [ -n "$OPTIMIZE" ]; then \
    npm install --no-audit --no-fund --prefix /binaryen "binaryen@${BINARYEN_VERSION}" \
    && PATH="/binaryen/node_modules/.bin:$PATH" sh /optimize.sh /out; \
  fi

FROM scratch
COPY --from=optimized /out/ /
