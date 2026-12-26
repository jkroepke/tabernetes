# The index service for layers in parts, see docs/Registry Mirrors.md.
ARG GO_IMAGE=mirror.gcr.io/library/golang:1.27-trixie

FROM ${GO_IMAGE} AS build
WORKDIR /src
COPY go.mod *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /indexer .
RUN mkdir /index

FROM scratch
COPY --from=build /indexer /indexer
COPY --from=build --chown=65532:65532 /index /index
USER 65532:65532
VOLUME /index
ENTRYPOINT ["/indexer", "-listen", ":5001", "-dir", "/index"]
