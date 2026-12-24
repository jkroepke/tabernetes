# The VM of a pod that runs a container image on a tab node
# (k8s/tabernetes/v86.go): the kernel and PID 1 that v86 boots. There is no
# BIOS: the page starts the kernel itself (web/src/kernelboot.js).
#
#   docker build --output type=local,dest=out vm
#
# writes vmlinux and init to out/ (mise run vm).
ARG PYTHON_IMAGE=mirror.gcr.io/library/python:3.15-alpine

# Linux for i386 with the changes for pods, built and released by
# jkroepke/linux (tabernetes/ on its branch tabernetes/<series>-x86 has the
# configuration and the reasons). The tag is the source of the kernel;
# Renovate updates it with the checksum (renovate.json). To try a kernel
# without a release, pass its build:
#
#   docker build --build-context kernel=<jkroepke/linux>/out/kernel ... vm
FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS kernel-release
ADD --checksum=sha256:e97ad7e2af281bb82b03190ed72d037305b0f6db1667da730dcd0e40f7266f8b https://github.com/jkroepke/linux/releases/download/v7.4.0-tabernetes-x86.1/kernel.tar.gz /kernel.tar.gz
RUN mkdir /out && tar -xzf /kernel.tar.gz -C /out

FROM scratch AS kernel
COPY --from=kernel-release /out/ /

# PID 1 of the VM, a static binary for linux/386 with musl. zig cc comes
# with musl for i386 and cross-compiles on any build platform (an i386
# image would need emulation on arm64).
FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS init
# renovate: pypi=ziglang
ARG ZIG_VERSION=0.17.1
RUN pip install --no-cache-dir "ziglang==${ZIG_VERSION}"
COPY init/init.c /src/init.c
RUN mkdir /out \
  && python -m ziglang cc -target x86-linux-musl -static -Os -s -Wall -Wextra -Werror -o /out/init /src/init.c

FROM scratch
COPY --from=kernel /vmlinux /vmlinux
COPY --from=kernel /licenses/ /licenses/
COPY --from=init /out/init /init
