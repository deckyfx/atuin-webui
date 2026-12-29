# syntax=docker/dockerfile:1

# Declared globally so a builder without BuildKit can be handed them with
# --build-arg; BuildKit fills both in automatically.
ARG BUILDPLATFORM
ARG BUN_VERSION=1.5.0

# ─── Build the dashboard ─────────────────────────────────────────────────────
# Runs on the *build* platform, never under QEMU emulation. When that is the
# target platform (the release builds each architecture on a runner of its
# own), the binary is compiled ahead of time (Bun AOT). Otherwise Bun
# cross-compiles a trimmed binary in seconds; AOT cannot cross-compile.
# REQUIRE_AOT=1 (set by the release) refuses that fallback.
#
# Pinned to the toolchain package.json declares: the build uses `bun check`
# and Bun.Archive, neither of which exists in older releases.
FROM --platform=${BUILDPLATFORM} oven/bun:${BUN_VERSION}-debian AS builder
ARG TARGETARCH
ARG REQUIRE_AOT=0
WORKDIR /build

# Dependencies first, so source edits do not invalidate the install layer.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
# Regenerates the embedded migration manifest, then compiles one binary for
# the target. Migrations are imported as text, so they travel inside it.
# TARGETARCH is empty on a builder without BuildKit; it then builds for the
# machine it is running on, which is the only platform such a builder targets.
RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) target=linux-x64 ;; \
      arm64) target=linux-arm64 ;; \
      *) echo "Unsupported TARGETARCH: $arch" >&2; exit 1 ;; \
    esac; \
    BUILD_REQUIRE_AOT="$REQUIRE_AOT" bun run build.ts --target="$target" --skip-web; \
    install -D -m 0755 "binaries/atuin-dashboard-$target" /out/atuin-dashboard; \
    # The state volume's mount point, pre-created so it is owned by the
    # runtime user: Docker seeds a new named volume from the image's
    # directory, ownership included. Distroless has no shell to mkdir/chown.
    mkdir -p /out/state

# ─── Runtime ─────────────────────────────────────────────────────────────────
# Distroless: glibc and CA certificates, no shell, no package manager. The
# dashboard binary is self-contained and spawns nothing but atuin, which it
# unpacks itself (Bun.Archive, not tar) and which is a static musl build.
FROM gcr.io/distroless/base-debian13 AS runtime

ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="atuin-webui" \
      org.opencontainers.image.description="Web dashboard for Atuin shell history and its self-hosted sync server" \
      org.opencontainers.image.source="https://github.com/deckyfx/atuin-webui" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

COPY --from=builder /out/atuin-dashboard /usr/local/bin/atuin-dashboard
COPY --from=builder --chown=1000:1000 /out/state /var/lib/atuin-dashboard

# The atuin client is NOT baked in. It is fetched at runtime from GitHub
# Releases (sha256-verified) into the state volume, so upgrading atuin is an
# ATUIN_VERSION change and a restart rather than an image rebuild. Egress to
# GitHub is needed on first boot; without it Doctor reports the failure.
# Alternatively bind-mount a MUSL atuin binary and set ATUIN_BIN to it -- the
# glibc build from atuin's installer will not start on an unrelated libc.
#
# Layout of the one state volume:
#   client/data/atuin    the client's history.db, records.db, meta.db and key
#   client/config/atuin  the client's config.toml
#   dashboard            the dashboard's own db, its API token, the atuin binary
# Losing it means a full re-sync, and losing the key means unreadable records,
# so it must persist.
#
# /config is left free on purpose: it is where atuin's server image keeps its
# own data (ATUIN_CONFIG_DIR=/config). Mount the server's volume at the same
# path here and its ATUIN_DB_URI (sqlite:///config/atuin.db) resolves
# unchanged -- see docker-compose.yml.
#
# HOST=0.0.0.0 because loopback inside a container is unreachable from the
# host. ALLOW_PUBLIC_BIND is deliberately NOT set: baking it in would answer
# "should this be reachable?" on every operator's behalf. docker-compose sets
# it beside a loopback-published port, where the decision is visible.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    HOME=/var/lib/atuin-dashboard \
    ATUIN_PROFILE=live \
    ATUIN_CLIENT_DATA_DIR=/var/lib/atuin-dashboard/client/data/atuin \
    ATUIN_CLIENT_CONFIG_DIR=/var/lib/atuin-dashboard/client/config/atuin \
    DASHBOARD_CONFIG_DIR=/var/lib/atuin-dashboard/dashboard \
    ATUIN_SERVER_CONFIG_DIR=/config \
    ATUIN_VERSION=18.25.1

VOLUME ["/var/lib/atuin-dashboard"]

# uid 1000 is the user atuin's own server image runs as. Matching it is what
# lets the dashboard open the server's SQLite database in a shared volume:
# WAL mode writes the -shm file even for a read.
USER 1000:1000
EXPOSE 3001

# The binary probes itself (GET /health), so the image needs no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/atuin-dashboard", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/atuin-dashboard"]
