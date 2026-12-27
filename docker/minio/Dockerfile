# syntax=docker/dockerfile:1.7
# MinIO server built from the official archived source release.
#
# MinIO stopped distributing official community Docker images and prebuilt
# binaries (Docker Hub minio/minio -> 404, quay.io -> unavailable, dl.min.io ->
# 410 Gone). To keep the local stack reproducible without unofficial/legacy
# image mirrors, this image builds a pinned MinIO release from the official
# GitHub source archive with SHA-256 verification.

FROM golang:1.24.8-alpine AS build
ARG MINIO_RELEASE=RELEASE.2025-10-15T17-29-55Z
ARG MINIO_COMMIT=9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a
ARG MINIO_TARBALL_SHA256=45521908307306e925c98d629e1c17d78c8b72b6ee242b1bfb1409f7d8ee5841

RUN apk add --no-cache ca-certificates curl
WORKDIR /src

RUN curl -fsSL "https://github.com/minio/minio/archive/${MINIO_COMMIT}.tar.gz" -o /tmp/minio.tar.gz \
    && test "$(sha256sum /tmp/minio.tar.gz | awk '{print $1}')" = "${MINIO_TARBALL_SHA256}" \
    && tar -xzf /tmp/minio.tar.gz --strip-components=1 -C /src \
    && rm /tmp/minio.tar.gz

ENV CGO_ENABLED=0
RUN mkdir -p /out && go build -tags kqueue -trimpath -ldflags "-s -w" -o /out/minio .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates curl
COPY --from=build /out/minio /usr/bin/minio
COPY --chmod=755 ensure-bucket.sh /usr/local/bin/ensure-bucket.sh
RUN mkdir -p /data
EXPOSE 9000 9001
VOLUME ["/data"]
ENTRYPOINT ["minio"]
CMD ["server", "/data", "--console-address", ":9001"]
