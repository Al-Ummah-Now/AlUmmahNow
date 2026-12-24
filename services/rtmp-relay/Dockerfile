# Builds the relay and nothing else: no shell, no package manager, no root in the result.
FROM --platform=$BUILDPLATFORM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY *.go ./
ARG VERSION=dev
ARG TARGETARCH
RUN CGO_ENABLED=0 GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/rtmp-relay . && mkdir /out/certs

FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/rtmp-relay /rtmp-relay
# Docker gives a new volume the owner this directory has.
COPY --from=build --chown=65532:65532 /out/certs /certs
USER 65532:65532
EXPOSE 8443
ENTRYPOINT ["/rtmp-relay"]
