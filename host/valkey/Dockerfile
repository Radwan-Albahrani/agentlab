# Valkey for queues outside a Valkey container: the host's (agentlab-queue.service, the host agent) and the one in each
# agent container. Built on the oldest C library agentlab supports (Ubuntu 22.04's glibc), so one binary runs on every
# supported host and in the agent image. Not static: Valkey loads its Lua engine through dlopen, which a static build
# lacks. The version follows the stacks' Valkey image (packages/queue/src/server.ts), which the dependency upgrade moves.
FROM ubuntu:22.04 AS build
ARG VALKEY_VERSION
RUN test -n "${VALKEY_VERSION}" \
 && apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      build-essential pkg-config curl ca-certificates >/dev/null \
 && curl -fsSL "https://github.com/valkey-io/valkey/archive/refs/tags/${VALKEY_VERSION}.tar.gz" | tar -xz -C /tmp \
 && make -C "/tmp/valkey-${VALKEY_VERSION}" -j"$(nproc)" BUILD_TLS=no USE_SYSTEMD=no >/dev/null \
 && install -D -s -m 755 "/tmp/valkey-${VALKEY_VERSION}/src/valkey-server" /out/valkey-server \
 && install -D -s -m 755 "/tmp/valkey-${VALKEY_VERSION}/src/valkey-cli" /out/valkey-cli \
 && /out/valkey-server --port 0 --unixsocket /tmp/check.sock --daemonize yes \
 && sleep 1 && /out/valkey-cli -s /tmp/check.sock ping | grep -q PONG

FROM scratch
COPY --from=build /out/ /
