#!/bin/bash
# repowise for the host agent's code index, the way the agent image installs it (image/Dockerfile): uv pinned by
# version and checksum, repowise pinned by version into a folder of its own with its own Python, its dependencies held
# to the 7-day rule. Usage: repowise.sh DEST, with UV_VERSION, UV_SHA256 and REPOWISE_VERSION set (agentctl,
# hostagent.ts). A failed install leaves no DEST behind. Runs as root.
set -euo pipefail
dest=$1
: "${UV_VERSION:?}" "${UV_SHA256:?}" "${REPOWISE_VERSION:?}"
tmp=$(mktemp -d)
done=""
trap 'rm -rf "${tmp}"; [ -n "${done}" ] || rm -rf "${dest}"' EXIT
curl -fsSL -o "${tmp}/uv.tar.gz" \
  "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz"
echo "${UV_SHA256}  ${tmp}/uv.tar.gz" | sha256sum -c --quiet -
tar -xzf "${tmp}/uv.tar.gz" -C "${tmp}"
rm -rf "${dest}"
# its own Python, never the host's (an apt upgrade of python3 must not break it)
UV_TOOL_DIR="${dest}/tools" UV_TOOL_BIN_DIR="${dest}/bin" UV_PYTHON_INSTALL_DIR="${dest}/python" \
  UV_PYTHON_PREFERENCE=only-managed UV_CACHE_DIR="${tmp}/cache" \
  "${tmp}/uv-x86_64-unknown-linux-gnu/uv" tool install --quiet "repowise==${REPOWISE_VERSION}" --python 3.12 \
  --exclude-newer "$(date -u -d '7 days ago' +%FT%TZ)"
"${dest}/bin/repowise" --version
done=1
