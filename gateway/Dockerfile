# The gateway of the pods to the internet, see "docs/Internet for Pods.md".
ARG GO_IMAGE=mirror.gcr.io/library/golang:1.27-trixie

FROM ${GO_IMAGE} AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /gateway .

FROM scratch
COPY --from=build /gateway /gateway
USER 65532:65532
ENTRYPOINT ["/gateway", "-listen", ":8090"]
