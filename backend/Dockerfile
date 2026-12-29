# The backend of a page: mirror, index, files of GitHub, relay, gateway and TURN server, see docs/Backend.md.
ARG GO_IMAGE=mirror.gcr.io/library/golang:1.27-trixie

FROM ${GO_IMAGE} AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /backend .
RUN mkdir /index

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /backend /backend
COPY --from=build --chown=65532:65532 /index /index
USER 65532:65532
VOLUME /index
ENTRYPOINT ["/backend", "-listen", ":8090", "-index-dir", "/index"]
