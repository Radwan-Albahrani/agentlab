#!/bin/bash
# The host's Valkey (/opt/agentlab/valkey): the binary agentlab-queue.service and the host agent run, built from source
# in Docker (host/valkey/Dockerfile) at the version the stacks' Valkey image names. Rebuilt only when that moves.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
dest=/opt/agentlab/valkey
version=$(sed -n "s/^export const VALKEY_IMAGE = 'valkey\/valkey:\([0-9.]*\)-.*';$/\1/p" \
  "${AGENTLAB_REPO}/packages/queue/src/server.ts")
[ -n "${version}" ] || { echo "no Valkey version in packages/queue/src/server.ts"; exit 1; }
if [ "$(cat "${dest}/VERSION" 2>/dev/null)" = "${version}" ] && [ -x "${dest}/valkey-server" ]; then
  ok "Valkey ${version}"
  exit 0
fi
image="agentlab/valkey:${version}"
docker image inspect "${image}" >/dev/null 2>&1 ||
  docker build -q -t "${image}" --build-arg "VALKEY_VERSION=${version}" "${AGENTLAB_REPO}/host/valkey" >/dev/null
tmp=$(mktemp -d)
trap 'rm -rf "${tmp}"' EXIT
id=$(docker create "${image}" /valkey-server)
docker cp -q "${id}:/valkey-server" "${tmp}/valkey-server"
docker cp -q "${id}:/valkey-cli" "${tmp}/valkey-cli"
docker rm "${id}" >/dev/null
"${tmp}/valkey-server" --version >/dev/null
install -d -m 755 "${dest}"
for f in valkey-server valkey-cli; do
  install -m 755 "${tmp}/${f}" "${dest}/${f}.new"
  mv -f "${dest}/${f}.new" "${dest}/${f}"
done
echo "${version}" >"${dest}/VERSION"
changed "Valkey ${version} in ${dest}"
# a running queue moves to the new binary
systemctl try-restart agentlab-queue.service 2>/dev/null || true
