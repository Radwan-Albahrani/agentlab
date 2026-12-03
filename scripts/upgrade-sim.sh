#!/bin/bash
# The upgrade from the last Python release to this checkout, run for real on a disposable machine: a VM (QEMU on this
# machine's KVM, inside a container that only gets /dev/kvm) boots Ubuntu 24.04, installs agentlab at the last Python
# commit with a test cluster and fake people's data, runs `agentctl update --resume` to the target, and checks that
# nothing was lost (scripts/upgrade-sim/inside.sh). The VM never sees this machine's Docker, files or networks.
#
# Usage: scripts/upgrade-sim.sh [options]
#   --to <ref>          what update goes to (default HEAD), as a ref name
#   --from <commit>     the Python release installed first (default the last one deployed, 9ea0337)
#   --via shell|host-agent   run the update from a root shell (default) or from inside the host agent's unit
#   --here              no VM: run on this machine itself (a disposable CI runner; root, systemd and Docker needed)
#   --dirty             update to this checkout as it is, uncommitted changes included
#   --keep              leave the VM running afterwards (scripts/upgrade-sim.sh --ssh opens a shell in it)
#   --ssh [command]     a shell (or the command) in the kept VM
#   --save-seeded / --use-seeded   development: keep the VM's disk once the Python cluster is seeded, or start the
#                       next run from it (straight to the update)
#   --clean             remove the VM, its box image and the cache volume (cloud image, provisioned disk)
# Env: SIM_MEMORY (MiB, default 10240), SIM_CPUS (default 4), SIM_OUT (where the report and logs go, default
# ./upgrade-sim-out), SIM_PHASES (development: install stops once the Python cluster is up).
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
SIM=$REPO/scripts/upgrade-sim
NAME=agentlab-upgrade-sim
BOX=agentlab-upgrade-sim-box
CACHE=agentlab-upgrade-sim-cache
IMAGE_URL=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
FROM=9ea0337ec10e157cb533fed911b873e06b6a0a25
TO=HEAD
VIA=shell
HERE="" KEEP="" SEEDED="" DIRTY=""
MEMORY=${SIM_MEMORY:-10240}
CPUS=${SIM_CPUS:-4}
OUT=${SIM_OUT:-$PWD/upgrade-sim-out}

say() { printf '%s\n' "upgrade-sim: $*" >&2; }
die() {
  say "$*"
  exit 1
}
box() { docker exec -i "$NAME" "$@"; }
vm() {  # vm <command...>: run in the VM over ssh, as the sim user (sudo inside for root)
  box ssh -q -i /cache/ssh/id -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ServerAliveInterval=30 -o ConnectTimeout=5 sim@127.0.0.1 "$@"
}
to_vm() {  # to_vm <local file> <vm path>
  docker cp -q "$1" "$NAME:/work/$(basename "$1")"
  box scp -q -i /cache/ssh/id -P 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "/work/$(basename "$1")" "sim@127.0.0.1:$2"
}

while [ $# -gt 0 ]; do
  case $1 in
    --to) TO=$2; shift ;;
    --from) FROM=$(git -C "$REPO" rev-parse "$2"); shift ;;
    --via) VIA=$2; shift ;;
    --here) HERE=1 ;;
    --keep) KEEP=1 ;;
    --dirty) DIRTY=1 ;;
    --save-seeded) SEEDED=save ;;
    --use-seeded) SEEDED=use ;;
    --ssh) shift; vm "${@:-bash}"; exit ;;
    --clean)
      docker rm -f "$NAME" >/dev/null 2>&1 || true
      docker volume rm "$CACHE" >/dev/null 2>&1 || true
      docker image rm "$BOX" >/dev/null 2>&1 || true
      say "removed the VM, its cache and its box image"
      exit 0
      ;;
    *) die "unknown option $1 (see the top of $0)" ;;
  esac
  shift
done
case $VIA in shell | host-agent) ;; *) die "--via is shell or host-agent" ;; esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ -n "$DIRTY" ]; then  # the checkout as it is: a commit object of its own, under a ref only this run uses
  GIT_INDEX_FILE=$work/index git -C "$REPO" read-tree HEAD
  GIT_INDEX_FILE=$work/index git -C "$REPO" add -A
  tree=$(GIT_INDEX_FILE=$work/index git -C "$REPO" write-tree)
  git -C "$REPO" update-ref refs/upgrade-sim/dirty \
    "$(git -C "$REPO" commit-tree --no-gpg-sign -p HEAD -m 'upgrade-sim: uncommitted changes' "$tree")"
  TO=refs/upgrade-sim/dirty
fi
# the repo as the VM's origin: the target as main, the Python release as an ancestor of it
git -C "$REPO" merge-base --is-ancestor "$FROM" "$TO" || die "$FROM is not an ancestor of $TO"
git -C "$REPO" bundle create -q "$work/repo.bundle" "$TO" 2>/dev/null
[ -n "$DIRTY" ] && git -C "$REPO" update-ref -d refs/upgrade-sim/dirty
tar -C "$SIM" -czf "$work/sim.tgz" .
mkdir -p "$OUT"

if [ -n "$HERE" ]; then
  [ "$(id -u)" = 0 ] || die "--here runs as root"
  rm -rf /var/tmp/upgrade-sim && mkdir -p /var/tmp/upgrade-sim/sim
  tar -C /var/tmp/upgrade-sim/sim -xzf "$work/sim.tgz"
  cp "$work/repo.bundle" /var/tmp/upgrade-sim/
  rc=0
  bash /var/tmp/upgrade-sim/sim/inside.sh --bundle /var/tmp/upgrade-sim/repo.bundle --from "$FROM" --via "$VIA" || rc=$?
  cp -r /var/tmp/upgrade-sim/out/. "$OUT/" 2>/dev/null || true
  exit "$rc"
fi

[ -c /dev/kvm ] || die "no /dev/kvm here: run it on a machine with KVM, or with --here on a disposable one"
docker build -q -t "$BOX" -f "$SIM/vm.Dockerfile" "$SIM" >/dev/null
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --device /dev/kvm --cap-add NET_ADMIN -v "$CACHE:/cache" "$BOX" sleep infinity >/dev/null
[ -n "$KEEP" ] || trap 'rm -rf "$work"; docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
box mkdir -p /work

# Only the internet: never this machine, its containers' networks or the tailnet (DNS to its resolver excepted).
# shellcheck disable=SC2016  # awk's own $2
dns=$(box awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)
box nft -f - <<NFT
table inet sim {
  chain out {
    type filter hook output priority 0;
    ip daddr $dns meta l4proto { tcp, udp } th dport 53 accept
    ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } drop
  }
}
NFT

boot() {  # boot <disk>: start the VM on that disk and wait for ssh
  box rm -f /work/qemu.pid
  box qemu-system-x86_64 -enable-kvm -cpu host -m "$MEMORY" -smp "$CPUS" \
    -drive "file=$1,if=virtio,discard=unmap" -drive file=/cache/seed.iso,if=virtio,format=raw \
    -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:2222-:22 \
    -display none -serial file:/work/serial.log -daemonize -pidfile /work/qemu.pid
  for _ in $(seq 120); do
    vm true 2>/dev/null && return 0
    sleep 2
  done
  box tail -30 /work/serial.log >&2
  die "the VM did not come up"
}
halt() {  # shut the VM down cleanly, so its disk can be kept
  local pid
  pid=$(box cat /work/qemu.pid)
  vm sudo systemctl poweroff 2>/dev/null || true
  for _ in $(seq 60); do
    box test -e "/proc/$pid" || return 0
    sleep 2
  done
  box kill "$pid" || true
}

# The cache: Ubuntu's cloud image, the ssh key and cloud-init seed, and the disk with provision.sh run (made again when
# provision.sh changes).
box test -f /cache/noble.img || {
  say "downloading Ubuntu 24.04's cloud image"
  box curl -fsSL -o /cache/noble.img.tmp "$IMAGE_URL"
  box mv /cache/noble.img.tmp /cache/noble.img
}
box test -f /cache/seed.iso || {
  box mkdir -p /cache/ssh
  box ssh-keygen -q -t ed25519 -N '' -f /cache/ssh/id
  # shellcheck disable=SC2016  # the box's shell expands it
  box sh -c 'cat >/work/user-data <<EOF
#cloud-config
users:
  - name: sim
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys: ["$(cat /cache/ssh/id.pub)"]
growpart: {mode: auto, devices: ["/"]}
EOF
cloud-localds /cache/seed.iso /work/user-data'
}
provisioned=/cache/provisioned-$(sha256sum "$SIM/provision.sh" | cut -c1-12).qcow2
box test -f "$provisioned" || {
  say "provisioning the base disk (Docker, git, python3)"
  box qemu-img create -q -f qcow2 -F qcow2 -b /cache/noble.img /work/base.qcow2 80G
  boot /work/base.qcow2
  to_vm "$SIM/provision.sh" /tmp/provision.sh
  vm sudo bash /tmp/provision.sh
  vm sudo cloud-init clean --machine-id >/dev/null 2>&1 || true
  halt
  box mv /work/base.qcow2 "$provisioned"
}

seeded=/cache/seeded-${FROM:0:12}.qcow2
phases=${SIM_PHASES:-all}
if [ "$SEEDED" = use ]; then
  box test -f "$seeded" || die "no seeded disk for $FROM yet: run once with --save-seeded"
  box qemu-img create -q -f qcow2 -F qcow2 -b "$seeded" /work/run.qcow2
  phases=upgrade
else
  box qemu-img create -q -f qcow2 -F qcow2 -b "$provisioned" /work/run.qcow2
  [ "$SEEDED" = save ] && phases=seed
fi
say "booting the VM ($MEMORY MiB, $CPUS CPUs)"
boot /work/run.qcow2
vm mkdir -p /tmp/upgrade-sim/sim
to_vm "$work/sim.tgz" /tmp/upgrade-sim/sim.tgz
to_vm "$work/repo.bundle" /tmp/upgrade-sim/repo.bundle
vm tar -C /tmp/upgrade-sim/sim -xzf /tmp/upgrade-sim/sim.tgz
rc=0
vm sudo bash /tmp/upgrade-sim/sim/inside.sh --bundle /tmp/upgrade-sim/repo.bundle --from "$FROM" --via "$VIA" \
  --phases "$phases" || rc=$?
vm sudo tar -C /var/tmp/upgrade-sim/out -czf - . 2>/dev/null | tar -C "$OUT" -xzf - 2>/dev/null || true
if [ "$phases" = seed ] && [ "$rc" = 0 ]; then
  halt
  box sh -c "qemu-img convert -O qcow2 -B '$provisioned' -F qcow2 /work/run.qcow2 '$seeded.tmp' && mv '$seeded.tmp' '$seeded'"
  say "seeded disk kept: the next --use-seeded run starts at the update"
fi
say "report: $OUT/report.txt"
[ -n "$KEEP" ] && say "the VM keeps running: scripts/upgrade-sim.sh --ssh; docker rm -f $NAME when done"
exit "$rc"
