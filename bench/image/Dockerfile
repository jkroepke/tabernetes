# The image of the benchmarks (docs/Benchmarks.md): Debian for linux/arm64 with the programs that tools.sh
# measures. Nothing of it runs while it is built, so any computer can build it without QEMU:
#
#   docker build --output type=local,dest=out -f bench/image/Dockerfile .
#
# writes layer.tar.gz, the root file system, wordpress.tar.gz, a layer for the image of WordPress, and Hello.class.
#
# Every part is pinned, and Renovate leaves it alone (renovate.json): the history compares releases with the same programs.
ARG DEBIAN_IMAGE=mirror.gcr.io/library/debian:trixie-20261218-slim
ARG JDK_IMAGE=mirror.gcr.io/library/eclipse-temurin:21.0.13_9-jdk-noble
# tests.mjs and run.mjs have the image that the layer goes on
ARG WORDPRESS_IMAGE=mirror.gcr.io/library/wordpress:7.2.0-php8.5-apache

FROM --platform=linux/arm64 ${DEBIAN_IMAGE} AS base

FROM --platform=$BUILDPLATFORM ${DEBIAN_IMAGE} AS build
ARG SNAPSHOT=http://snapshot.debian.org/archive DATE=20261218T000000Z
RUN rm -f /etc/apt/sources.list.d/* \
  && for repo in "debian/${DATE} trixie" "debian-security/${DATE} trixie-security"; do \
    echo "deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] ${SNAPSHOT}/${repo} main"; done > /etc/apt/sources.list \
  && dpkg --add-architecture arm64 \
  && apt-get -o Acquire::Retries=5 update \
  && apt-get -o Acquire::Retries=5 install -y gcc-aarch64-linux-gnu
COPY --from=base / /root-arm64/
# what apt would install in the arm64 image, unpacked only
RUN mkdir -p /debs/partial \
  && apt-get -o Acquire::Retries=5 -o APT::Architecture=arm64 -o APT::Architectures::=arm64 -o Dir::State::status=/root-arm64/var/lib/dpkg/status \
    -o Dir::Cache::archives=/debs install -y --no-install-recommends --download-only \
    7zip luajit lz4 openssl python3 sqlite3 stress-ng sysbench zstd \
  && for deb in /debs/*.deb; do dpkg-deb --fsys-tarfile "$deb" | tar -x --keep-directory-symlink -C /root-arm64 || exit 1; done
ADD --checksum=sha256:ea88c9859f58d4831784b2523a7cde7b4706b7024d8605a7adeae0867bcef240 https://github.com/eembc/coremark/archive/96a71e474305e2ba177bcc5427a46f5429582bc8.tar.gz /coremark.tar.gz
RUN mkdir /coremark && tar -xzf /coremark.tar.gz -C /coremark --strip-components=1 && cd /coremark \
  && mkdir -p /root-arm64/bench \
  && aarch64-linux-gnu-gcc -O2 -static -Iposix -I. -DFLAGS_STR='"-O2"' -DITERATIONS=0 -o /root-arm64/bench/coremark core_*.c posix/core_portme.c
COPY vm/cpu/test/loops.c /
RUN aarch64-linux-gnu-gcc -static -nostdlib -O2 -ffreestanding -fno-stack-protector -ffast-math -march=armv8.2-a -o /root-arm64/bench/loops /loops.c
# 8 MiB to compress: text, then a program. The graphics drivers that stress-ng brings are half of the image, and nothing loads them
RUN cd /root-arm64 && { find usr/lib/python3* -name '*.py' | LC_ALL=C sort | xargs cat | head -c 5242880; head -c 3145728 usr/bin/stress-ng; } > bench/data \
  && rm -f usr/lib/aarch64-linux-gnu/libLLVM* usr/lib/aarch64-linux-gnu/libgallium* usr/lib/aarch64-linux-gnu/libz3* \
  && rm -rf usr/share/doc usr/share/man usr/share/locale usr/share/john var/lib/apt/lists \
  && mkdir /out && tar --sort=name --mtime=@0 --numeric-owner -c . | gzip -n > /out/layer.tar.gz

FROM --platform=$BUILDPLATFORM ${JDK_IMAGE} AS java
COPY vm/test/user/Hello.java /
RUN javac --release 21 -d /out /Hello.java

# WordPress as after its installation, with SQLite instead of a second pod for its database. The entrypoint of the
# image copies /usr/src/wordpress when it starts
FROM --platform=$BUILDPLATFORM ${WORDPRESS_IMAGE} AS wordpress
ADD --checksum=sha256:931fb6767b8296e69eb6e681725f4b194cc7faabb9b0976150553d14277bf798 https://downloads.wordpress.org/plugin/sqlite-database-integration.3.2.1.zip /plugin.zip
COPY bench/image/wp-config.php bench/image/install.php /usr/src/wordpress/
WORKDIR /usr/src/wordpress
RUN php install.php && rm install.php && chown -R www-data:www-data . && mkdir /out \
  && tar --sort=name --numeric-owner -cz -f /out/wordpress.tar.gz -C / usr/src/wordpress/wp-config.php usr/src/wordpress/wp-content/db.php \
    usr/src/wordpress/wp-content/database usr/src/wordpress/wp-content/plugins/sqlite-database-integration

FROM scratch
COPY --from=build /out/ /
COPY --from=java /out/ /
COPY --from=wordpress /out/ /
