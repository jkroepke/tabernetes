# Tabernetes: a Kubernetes node that joins a control plane running in a browser.
ARG GO_IMAGE=mirror.gcr.io/library/golang:1.27-trixie
ARG BASE_IMAGE=mirror.gcr.io/library/alpine:3.25
# KUBERNETES_VERSION comes from mise.toml (mise run node-image, CI).

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS agent
ARG TARGETOS TARGETARCH
WORKDIR /src/node/agent
# backend/ of the repository: the agent is a gateway for the pods in the browser too
COPY --from=backend . /src/backend/
COPY agent/go.mod agent/go.sum ./
RUN go mod download
COPY agent/ ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /tabernetes .

FROM ${BASE_IMAGE} AS download
ARG TARGETARCH
ARG KUBERNETES_VERSION
ARG CONTAINERD_VERSION=2.4.2
# renovate: github-releases=opencontainers/runc
ARG RUNC_VERSION=v1.6.1
# renovate: github-releases=containernetworking/plugins
ARG CNI_PLUGINS_VERSION=v1.10.0
# renovate: github-releases=kubernetes-sigs/cri-tools
ARG CRICTL_VERSION=v1.38.0
RUN apk add --no-cache binutils curl
WORKDIR /out
# Every download is checked against the sha256 its release publishes. That
# catches broken or swapped files on the way, not a compromised release.
RUN set -eux; \
    get() { \
      name="${1##*/}"; \
      curl -fsSLo "/tmp/${name}" "$1"; \
      sum="$(curl -fsSL "$2" | awk -v f="${name}" 'NF == 1 { print $1; exit } $2 == f || $2 == "*" f { print $1; exit }')"; \
      [ -n "${sum}" ] || { echo "no checksum for ${name} in $2" >&2; exit 1; }; \
      echo "${sum}  /tmp/${name}" | sha256sum -c -; \
    }; \
    # a directory for each layer of the image below
    mkdir -p kubelet/usr/local/bin containerd/usr/local cni/opt/cni/bin late/usr/local/bin; \
    url="https://dl.k8s.io/release/${KUBERNETES_VERSION}/bin/linux/${TARGETARCH}/kubelet"; \
    get "${url}" "${url}.sha256"; \
    mv /tmp/kubelet kubelet/usr/local/bin/; \
    # the static build: the other one needs glibc
    url="https://github.com/containerd/containerd/releases/download/v${CONTAINERD_VERSION}/containerd-static-${CONTAINERD_VERSION}-linux-${TARGETARCH}.tar.gz"; \
    get "${url}" "${url}.sha256sum"; \
    tar -xzf "/tmp/${url##*/}" -C containerd/usr/local bin/containerd bin/containerd-shim-runc-v2; \
    url="https://github.com/opencontainers/runc/releases/download/${RUNC_VERSION}"; \
    get "${url}/runc.${TARGETARCH}" "${url}/runc.sha256sum"; \
    mv "/tmp/runc.${TARGETARCH}" late/usr/local/bin/runc; \
    url="https://github.com/containernetworking/plugins/releases/download/${CNI_PLUGINS_VERSION}/cni-plugins-linux-${TARGETARCH}-${CNI_PLUGINS_VERSION}.tgz"; \
    get "${url}" "${url}.sha256"; \
    tar -xzf "/tmp/${url##*/}" -C cni/opt/cni/bin ./host-local ./loopback ./portmap ./ptp; \
    url="https://github.com/kubernetes-sigs/cri-tools/releases/download/${CRICTL_VERSION}/crictl-${CRICTL_VERSION}-linux-${TARGETARCH}.tar.gz"; \
    get "${url}" "${url}.sha256"; \
    tar -xzf "/tmp/${url##*/}" -C late/usr/local/bin crictl; \
    rm -f /tmp/*.tar.gz /tmp/*.tgz; \
    # crictl and the CNI plugins ship with symbols: about 12 MB less compressed
    strip late/usr/local/bin/crictl cni/opt/cni/bin/*; \
    chmod +x */usr/local/bin/*; \
    # the pause image of this containerd, for the images stage
    containerd/usr/local/bin/containerd config default | sed -n "s/^ *sandbox = [\"']\(.*\)[\"']\$/\1/p" > /pause-image; \
    grep . /pause-image; \
    # The same files with the same times are the same layer: who had the image before keeps it.
    find . -exec touch -h -d @0 {} +

# pasta from upstream, built for the musl of Alpine. A fixed commit, so the hash
# checks what git fetches.
FROM ${BASE_IMAGE} AS passt
ARG PASST_COMMIT=6aa4f88bd9846411edff3ed70460475b538addca
RUN apk add --no-cache bash coreutils gcc git linux-headers make musl-dev
WORKDIR /src
RUN set -eux; \
    git clone --quiet https://passt.top/passt .; \
    git -c advice.detachedHead=false checkout --quiet "${PASST_COMMIT}"; \
    make; \
    mkdir -p /out/usr/local/bin; \
    # passt.avx2 and pasta.avx2 exist on x86_64 only; pasta is a link to passt
    for f in passt passt.avx2 pasta pasta.avx2; do if [ -e "$f" ]; then cp -d "$f" /out/usr/local/bin/; fi; done; \
    /out/usr/local/bin/pasta --version

# pause, kube-proxy, flannel, CoreDNS and kube-network-policies: every join needs
# them, and their downloads sometimes stall on Docker Desktop. The agent serves
# them to containerd from this OCI image layout (agent/imagemirror.go). The images come
# from the addon manifests of the control plane, so they always match:
#   docker build --build-context addons=k8s/tabernetes/addons --build-context backend=backend node
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS images
ARG TARGETARCH
ARG KUBERNETES_VERSION
ARG CRANE_VERSION=v0.22.1
RUN CGO_ENABLED=0 go install "github.com/google/go-containerregistry/cmd/crane@${CRANE_VERSION}"
COPY --from=addons *.yaml /addons/
COPY --from=download /pause-image /pause-image
# One crane call per image in a fixed order, so index.json is the same on every build.
RUN set -eux; \
    # only nodes in Docker need those of local-path-storage, and a node in a browser would download them too
    rm /addons/local-path-storage.yaml; \
    sed -n 's/^ *image: *//p' /addons/*.yaml | sed "s/KUBERNETES_VERSION/${KUBERNETES_VERSION}/" | cat /pause-image - | sort -u > /images; \
    out=/out/usr/share/tabernetes/images; \
    while read -r image; do \
      crane pull --platform "linux/${TARGETARCH}" --format oci --annotate-ref "${image}" "${out}"; \
    done < /images; \
    cat "${out}/index.json"; \
    # The large blobs become layers of their own: join --here starts the node
    # before it has them.
    for name in kube-proxy coredns flannel kube-network-policies; do \
      late="/late/${name}/usr/share/tabernetes/images/blobs/sha256"; \
      mkdir -p "${late}"; \
      grep "/${name}:" /images | xargs -n 1 crane manifest --platform "linux/${TARGETARCH}" | grep -o 'sha256:[0-9a-f]*' | cut -d: -f2 | while read -r blob; do \
        if [ -n "$(find "${out}/blobs/sha256/${blob}" -size +256k 2>/dev/null)" ]; then mv "${out}/blobs/sha256/${blob}" "${late}/"; fi; \
      done; \
    done; \
    find /out /late -type f -size +256k; \
    # as in the download stage
    find /out /late -exec touch -h -d @0 {} +

# The network plugin of flannel. A node in a browser calls it here (agent/cni.go), and the pod of flannel copies it
# to /opt/cni/bin (k8s/tabernetes/addons/flannel.yaml).
FROM ghcr.io/flannel-io/flannel-cni-plugin:v1.10.0-flannel1 AS flannel-plugin

FROM ${BASE_IMAGE}
# ghcr.io links the package to the repository of this label
LABEL org.opencontainers.image.source="https://github.com/jkroepke/tabernetes" \
      org.opencontainers.image.description="Tabernetes node: joins a Tabernetes cluster in a browser tab over WebRTC"
# crun starts the containers in a browser, and runc the ones in Docker (agent/main.go)
RUN apk add --no-cache bash ca-certificates-bundle crun iproute2-minimal iptables iptables-legacy mount umount
# several layers, because a browser unpacks them at the same time
COPY --from=download /out/kubelet/ /
COPY --from=download /out/containerd/ /
COPY --from=download /out/cni/ /
COPY --from=passt /out/ /
COPY --from=images /out/ /
COPY --from=flannel-plugin /flannel /usr/local/lib/tabernetes/cni/flannel
COPY --from=agent /tabernetes /usr/local/bin/tabernetes
# containerd calls runc through the agent when the node is not privileged
RUN ln -s tabernetes /usr/local/bin/tabernetes-runc
COPY crictl.yaml /etc/crictl.yaml
# The last layers, as many as the label says, in the order in which a node in a
# browser needs them: for Services and DNS, for the pods of other nodes, for
# NetworkPolicies, and for its user (crictl, and runc, which only a node in Docker uses).
LABEL io.tabernetes.late-layers="5"
COPY --from=images /late/kube-proxy/ /
COPY --from=images /late/coredns/ /
COPY --from=images /late/flannel/ /
COPY --from=images /late/kube-network-policies/ /
COPY --from=download /out/late/ /
# containerd needs a real file system for its overlayfs snapshots
VOLUME ["/var/lib/containerd"]
ENTRYPOINT ["/usr/local/bin/tabernetes"]
