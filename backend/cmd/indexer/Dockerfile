# Frog Farm indexer image. The build context is the backend/ directory:
#   docker build -f cmd/indexer/Dockerfile -t frogfarm-indexer .
# Base images are pinned by multi-arch index digest. To update one, resolve the new tag's index digest and replace
# both the tag and the digest. Modules are pinned by go.sum and verified before the build.

FROM golang:1.27.4-trixie@sha256:0265811751813d84b20ece57dc7af6c2f9832595c5e8dc3d138f05aca9f9bf28 AS build
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-trimpath
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . .
RUN go build -ldflags='-s -w -buildid=' -o /out/indexer ./cmd/indexer && mkdir -p /out/data

# distroless static: no shell or package manager, runs as uid 65532.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/indexer /usr/local/bin/indexer
# Public testnet configs. Select one with INDEXER_CONFIG; there is no default chain.
COPY --from=build /src/config/hosted/ /etc/frogfarm/
# Mount persistent storage here. A new named volume inherits this directory's owner.
COPY --from=build --chown=65532:65532 /out/data /data
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/indexer"]
