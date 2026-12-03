# The box scripts/upgrade-sim.sh runs the disposable VM in: QEMU on the host's KVM, so nothing but /dev/kvm is shared.
FROM ubuntu:24.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      qemu-system-x86 qemu-utils cloud-image-utils openssh-client curl ca-certificates nftables iproute2 >/dev/null \
  && rm -rf /var/lib/apt/lists/*
