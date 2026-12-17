# syntax=docker/dockerfile:1.7
# Build context: workspace root (apps/api/Dockerfile referenced by docker-compose).

############################
# Debian archive fingerprint
############################
# The registry build cache keys a RUN by its command text and parent layer, not
# by the Debian archive that layer read. Without an archive-derived key the apt
# layers below are reused indefinitely and the image keeps shipping package
# versions the archive has already superseded — the defect proven on
# ansible-runner in PWA-44 (12 fixed HIGH/CRITICAL findings shipped). ADD
# re-checks a suite's Release file on every build, so this stage changes exactly
# when Debian publishes and the apt layers are invalidated with it. Nothing from
# this stage reaches any image.
FROM scratch AS debian-archive
ADD https://deb.debian.org/debian/dists/trixie/Release /archive/trixie.Release
ADD https://deb.debian.org/debian/dists/trixie-updates/Release /archive/trixie-updates.Release
ADD https://deb.debian.org/debian-security/dists/trixie-security/Release /archive/trixie-security.Release
ADD https://deb.debian.org/debian/dists/trixie-backports/Release /archive/trixie-backports.Release

FROM scratch AS build-inputs
COPY --chmod=0644 Cargo.toml Cargo.lock rust-toolchain.toml /workspace/
COPY --chmod=0644 apps/api/Cargo.toml /workspace/apps/api/Cargo.toml
COPY --chmod=0644 apps/ansible-runner/Cargo.toml /workspace/apps/ansible-runner/Cargo.toml
COPY --chmod=0644 crates/contracts/Cargo.toml /workspace/crates/contracts/Cargo.toml
COPY --chmod=0644 crates/inventory-domain/Cargo.toml /workspace/crates/inventory-domain/Cargo.toml
COPY --chmod=0644 crates/monitoring/Cargo.toml /workspace/crates/monitoring/Cargo.toml
COPY --chmod=0644 crates/sync/Cargo.toml /workspace/crates/sync/Cargo.toml
COPY --chmod=0644 scripts/ci-rust-release.sh /workspace/scripts/ci-rust-release.sh
COPY --chmod=0755 scripts/validate-license-public-key.sh /workspace/scripts/validate-license-public-key.sh
COPY --chmod=0644 docker/apt/debian.sources /etc/apt/sources.list.d/debian.sources
COPY --chmod=0644 docker/apt/80-https /etc/apt/apt.conf.d/80-https
COPY --chmod=0644 docker/apt/90-backports /etc/apt/preferences.d/90-backports

############################
# Builder
############################
FROM rust:1.100.0-trixie AS rust-base

FROM rust-base AS builder-deps

COPY --from=build-inputs /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list.d/debian.sources
COPY --from=build-inputs /etc/apt/apt.conf.d/80-https /etc/apt/apt.conf.d/80-https
COPY --from=build-inputs /etc/apt/preferences.d/90-backports /etc/apt/preferences.d/90-backports
# The bind mount is the cache key, not an input: the Release files change
# exactly when a suite publishes, which is when this layer has to run again.
RUN --mount=type=bind,from=debian-archive,source=/archive,target=/tmp/debian-archive \
    echo "debian archive fingerprint:" \
    && cksum /tmp/debian-archive/*.Release \
    && apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends pkg-config libssl-dev ca-certificates clang openssl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /var/cache/ldconfig/aux-cache \
        /var/log/apt /var/log/alternatives.log /var/log/dpkg.log

# Key the Rust builder on the freshly installed filesystem, not on the
# publication that caused apt to run. Keep dpkg state and the linker cache;
# logs and disposable caches above would change even for identical packages.
FROM scratch AS builder
COPY --from=builder-deps / /

ENV CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CARGO_TARGET_DIR=/app/target-docker-trixie \
    CARGO_BUILD_JOBS=1 \
    CARGO_INCREMENTAL=0 \
    CARGO_NET_GIT_FETCH_WITH_CLI=true

WORKDIR /app

# BuildKit cache mounts do not survive a fresh CI worker. Keep compiled
# dependencies in a layer the registry cache can export before copying source.
COPY --from=build-inputs /workspace/ ./

# License JWT verification public key, baked into the binary at compile time.
# Release builds fail to compile unless this is provided (fail-closed): the only
# way to ship an image is to bake a key. An empty arg must NOT set the env (the
# release const treats Some("") as "provided"), so it is exported only when
# non-empty.
ARG PIPING_LICENSE_BAKED_PUBLIC_KEY_PEM
ARG PIPING_LICENSE_BAKED_PUBLIC_KEY_PEM_B64

# The wrapper still validates the public license key, so a key change busts
# this layer. Real crate build scripts and version stamping run after COPY.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    mkdir -p apps/api/src/bin apps/api/tests apps/ansible-runner/src \
        crates/contracts/src crates/inventory-domain/src crates/monitoring/src crates/sync/src \
 && : > apps/api/src/lib.rs \
 && printf 'fn main() {}\n' > apps/api/src/main.rs \
 && printf 'fn main() {}\n' > apps/api/src/bin/dump_openapi.rs \
 && printf 'fn main() {}\n' > apps/api/src/bin/inventory_transfer.rs \
 && printf 'fn main() {}\n' > apps/api/src/bin/convert_fhrp_auth_keys.rs \
 && : > apps/api/tests/integration_netbox_stock_site.rs \
 && printf 'fn main() {}\n' > apps/ansible-runner/src/main.rs \
 && : > crates/contracts/src/lib.rs \
 && : > crates/inventory-domain/src/lib.rs \
 && : > crates/monitoring/src/lib.rs \
 && : > crates/sync/src/lib.rs \
 && bash scripts/ci-rust-release.sh build --release --no-default-features \
        -p piping-backend --bin piping-backend --bin inventory-transfer \
        --bin convert-fhrp-auth-keys

# BuildKit preserves source mtimes. Clean workspace packages before rebuilding
# so an older checkout cannot make Cargo reuse a stub artifact.
#
# The manifests and release scripts are already present from build-inputs; this
# layer adds exactly the paths the three binaries and the runtime files below
# read. Web, desktop, documentation and the root test tree are not build
# inputs, so a change there cannot reach the image. The frontend Dockerfile
# scopes its COPY the same way.
#
# VERSION and PIPING_GIT_REVISION stay compile-time inputs by contract:
# inventory-domain/build.rs bakes PIPING_PRODUCT_VERSION and error reporting
# reads option_env!("PIPING_GIT_REVISION"). A new release identity therefore
# still recompiles the binaries; this list only fixes which source changes can.
COPY LICENSE ./
COPY .sqlx/ .sqlx/
COPY apps/api/ apps/api/
COPY apps/ansible-runner/ apps/ansible-runner/
COPY crates/contracts/ crates/contracts/
COPY crates/inventory-domain/ crates/inventory-domain/
COPY crates/monitoring/ crates/monitoring/
COPY crates/sync/ crates/sync/
COPY ansible/playbooks/ ansible/playbooks/

ARG CACHEBUST=0
ARG VERSION
ENV VERSION="${VERSION}"
ARG PIPING_GIT_REVISION
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    echo "Cache bust: ${CACHEBUST}" \
   && cargo clean --release -p piping-backend -p piping-contracts \
        -p piping-inventory-domain -p piping-monitoring -p piping-sync -p piping-ansible-runner \
   && bash scripts/ci-rust-release.sh build --release --no-default-features -p piping-backend \
        --bin piping-backend --bin inventory-transfer --bin convert-fhrp-auth-keys \
 && mkdir -p /out \
  && cp "${CARGO_TARGET_DIR}/release/piping-backend" /out/piping-backend \
   && cp "${CARGO_TARGET_DIR}/release/inventory-transfer" /out/inventory-transfer \
   && cp "${CARGO_TARGET_DIR}/release/convert-fhrp-auth-keys" /out/convert-fhrp-auth-keys

############################
# guacd builder
############################
FROM debian:trixie-slim AS guacd-builder

ARG GUACAMOLE_SERVER_VERSION=1.6.0

WORKDIR /tmp/guacd-src

# FreeRDP 3.x on Debian 13 treats deprecated APIs as errors; Guacamole 1.6.0
# still references them — see GUACAMOLE-2146.
ENV CPPFLAGS="-Wno-error=deprecated-declarations"

COPY --from=rust-base /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build-inputs /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list.d/debian.sources
COPY --from=build-inputs /etc/apt/apt.conf.d/80-https /etc/apt/apt.conf.d/80-https
COPY --from=build-inputs /etc/apt/preferences.d/90-backports /etc/apt/preferences.d/90-backports
RUN --mount=type=bind,from=debian-archive,source=/archive,target=/tmp/debian-archive \
    echo "debian archive fingerprint:" \
    && cksum /tmp/debian-archive/*.Release \
    && apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends \
      build-essential autoconf automake libtool pkg-config \
      ca-certificates curl \
      libcairo2-dev libjpeg62-turbo-dev libpng-dev libossp-uuid-dev uuid-dev \
      libavcodec-dev libavformat-dev libavutil-dev libswscale-dev libswresample-dev \
      libpango1.0-dev \
      libssl-dev libpulse-dev libvorbis-dev libwebp-dev \
      freerdp3-dev libvncserver-dev libgcrypt20-dev \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL -o guacamole-server.tar.gz \
      "https://downloads.apache.org/guacamole/${GUACAMOLE_SERVER_VERSION}/source/guacamole-server-${GUACAMOLE_SERVER_VERSION}.tar.gz" \
    || curl -fsSL -o guacamole-server.tar.gz \
      "https://archive.apache.org/dist/guacamole/${GUACAMOLE_SERVER_VERSION}/source/guacamole-server-${GUACAMOLE_SERVER_VERSION}.tar.gz"

COPY docker/guacamole/post-connect-gdi.patch /tmp/post-connect-gdi.patch
COPY docker/guacamole/rdp-joined-drive.patch /tmp/rdp-joined-drive.patch
RUN tar -xzf guacamole-server.tar.gz --strip-components=1 \
    && patch --batch --fuzz=0 -p1 < /tmp/post-connect-gdi.patch \
    && patch --batch --fuzz=0 -p1 < /tmp/rdp-joined-drive.patch

RUN ./configure --with-rdp --with-vnc \
    && make -j"$(nproc)" \
    && make install \
    && test -e /usr/local/lib/libguac-client-vnc.so \
    && ldconfig

############################
# Runtime
############################
FROM debian:trixie-slim AS runtime-base

ARG VERSION

LABEL org.opencontainers.image.title="piping-backend" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.source="https://github.com/mlimarenko/piping"

WORKDIR /app

COPY --from=rust-base /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build-inputs /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list.d/debian.sources
COPY --from=build-inputs /etc/apt/apt.conf.d/80-https /etc/apt/apt.conf.d/80-https
COPY --from=build-inputs /etc/apt/preferences.d/90-backports /etc/apt/preferences.d/90-backports
RUN --mount=type=bind,from=debian-archive,source=/archive,target=/tmp/debian-archive \
    echo "debian archive fingerprint:" \
    && cksum /tmp/debian-archive/*.Release \
    && apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends \
      ca-certificates curl git iputils-ping openssh-client libssl3t64 \
      ffmpeg \
      libfreerdp-client3-3 libfreerdp3-3 libwinpr3-3 libvncclient1 \
      libcairo2 libjpeg62-turbo libpng16-16t64 libossp-uuid16 \
      libpango-1.0-0 libpulse0 libvorbis0a libwebp7 libwebpdemux2 libwebpmux3 \
      libavcodec61 libavformat61 libavutil59 libswscale8 libswresample5 \
    && rm -rf /var/lib/apt/lists/*

# Named boundary: `docker build --target runtime-base` builds the operating-system
# layer alone, where the Trivy debian findings live, without the Rust and guacd
# builder stages.
FROM runtime-base AS runtime

COPY --from=guacd-builder /usr/local/sbin/guacd /usr/local/sbin/guacd
COPY --from=guacd-builder /usr/local/lib/ /usr/local/lib/
COPY --from=guacd-builder /usr/lib/x86_64-linux-gnu/freerdp3/ /usr/lib/x86_64-linux-gnu/freerdp3/
COPY --from=builder /out/piping-backend /usr/local/bin/piping-backend
COPY --from=builder /out/inventory-transfer /usr/local/bin/inventory-transfer
COPY --from=builder /out/convert-fhrp-auth-keys /usr/local/bin/convert-fhrp-auth-keys
COPY --from=builder /app/apps/api/scripts/netbox_snapshot_export.py /usr/local/share/piping/inventory-transfer/scripts/netbox_snapshot_export.py
COPY --from=builder /app/apps/api/contracts/netbox-4.7.1-source.json /usr/local/share/piping/inventory-transfer/contracts/netbox-4.7.1-source.json
# Keep source-tree overrides out of the runtime image.
COPY --from=builder /app/apps/api/config/default.toml ./config/default.toml
COPY --from=builder /app/apps/api/migrations ./migrations
COPY --from=builder /app/ansible/playbooks ./ansible/playbooks
COPY --from=builder /app/apps/api/entrypoint.sh /usr/local/bin/entrypoint.sh

RUN ldconfig \
    && chmod 0755 /usr/local/bin/entrypoint.sh \
    && groupadd --system piping \
    && useradd --system --gid piping --create-home --home-dir /home/piping piping \
    && chown -R piping:piping /app

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --retries=6 \
  CMD port="${PIPING_SERVER__BIND##*:}"; [ "$port" = "$PIPING_SERVER__BIND" ] && port=8080; curl -fsS "http://localhost:${port:-8080}/health" || exit 1

USER piping

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
