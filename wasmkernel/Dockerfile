# What a pod of the runtime "wasm" is made of (README.md): the kernel, the CPU
# of its programs and PID 1.
#
#   docker build --build-context init=vm/init --output type=local,dest=out wasmkernel
#
# writes vmlinux.wasm, a64-cpu.wasm, init and licenses/ to out/ (mise run
# wasmkernel: to wasmkernel/dist/).
ARG PYTHON_IMAGE=mirror.gcr.io/library/python:3.15-alpine
ARG RUST_IMAGE=mirror.gcr.io/library/rust:1.97-slim

# Linux compiled to WebAssembly, built and released by jkroepke/linux
# (arch/wasm and tabernetes/ on its branch tabernetes/<series>-wasm). The tag
# is the source of the kernel; Renovate updates it with the checksum
# (renovate.json). To try a kernel without a release, pass its build:
#
#   docker build --build-context kernel=<jkroepke/linux>/out/kernel ... wasmkernel
FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS kernel-release
ADD --checksum=sha256:6c8ff3d0404605593b12b2ccbedacb76e61a060f6771a8962fe6c35bab932933 https://github.com/jkroepke/linux/releases/download/v7.4.0-tabernetes-wasm.1/kernel.tar.gz /kernel.tar.gz
RUN mkdir /out && tar -xzf /kernel.tar.gz -C /out

FROM scratch AS kernel
COPY --from=kernel-release /out/ /

# The CPU that runs the linux/arm64 programs of the image (cpu/)
FROM --platform=$BUILDPLATFORM ${RUST_IMAGE} AS cpu
RUN rustup target add wasm32-unknown-unknown
WORKDIR /src
COPY cpu/ /src/
RUN cargo build --release --locked \
  && mkdir /out \
  && cp target/wasm32-unknown-unknown/release/a64_cpu.wasm /out/a64-cpu.wasm

# PID 1, the same source as in v86 (vm/Dockerfile)
FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS init-build
# renovate: pypi=ziglang
ARG ZIG_VERSION=0.17.1
RUN pip install --no-cache-dir "ziglang==${ZIG_VERSION}"
COPY --from=init init.c /src/init.c
RUN mkdir /out \
  && python -m ziglang cc -target aarch64-linux-musl -static -Os -s -Wall -Wextra -Werror -o /out/init /src/init.c

FROM scratch
COPY --from=kernel /vmlinux.wasm /vmlinux.wasm
COPY --from=kernel /licenses/ /licenses/
COPY --from=cpu /out/a64-cpu.wasm /a64-cpu.wasm
COPY --from=init-build /out/init /init
