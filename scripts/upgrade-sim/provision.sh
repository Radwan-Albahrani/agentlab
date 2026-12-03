#!/bin/bash
# Makes a bare Ubuntu 24.04 machine look like the homelab host before agentlab is installed: Docker from Docker's
# repository, git and python3 for the Python agentctl, and the tools its install step adds. Run as root.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl gnupg unzip git python3 jq sqlite3 nftables \
  e2fsprogs btrfs-progs rsync psmisc openssl >/dev/null
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "${VERSION_CODENAME}") stable" \
  >/etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin \
  docker-compose-plugin >/dev/null
systemctl enable --now docker >/dev/null
# the cloud image's own updaters would race the install's apt-get
systemctl disable -q --now unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
echo "provisioned: $(docker version --format '{{.Server.Version}}')"
