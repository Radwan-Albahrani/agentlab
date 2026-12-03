#!/bin/bash
# Runs on the disposable machine as root (scripts/upgrade-sim.sh puts it there): installs agentlab at the Python
# release with the test cluster (cluster.toml), seeds people's data (seed.sh), snapshots it, runs
# `agentctl update --resume` to the bundle's target as the owner would, and checks the result (checks.sh).
# Usage: inside.sh --bundle <repo.bundle> --from <commit> [--via shell|host-agent] [--phases all|seed|upgrade]
set -euo pipefail
SIM=$(cd "$(dirname "$0")" && pwd)
BUNDLE="" FROM="" VIA=shell PHASES=all
while [ $# -gt 0 ]; do
  case $1 in
    --bundle) BUNDLE=$2; shift ;;
    --from) FROM=$2; shift ;;
    --via) VIA=$2; shift ;;
    --phases) PHASES=$2; shift ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
  shift
done
export SIM VIA
export ORIGIN=/srv/upgrade-sim/origin.git CHECKOUT=/opt/agentlab CONFIG=/etc/agentlab/cluster.toml DATA=/opt/homelab
export OUT=/var/tmp/upgrade-sim/out STATE=/var/tmp/upgrade-sim/state
mkdir -p "$OUT" "$STATE"
# shellcheck source=lib.sh
source "$SIM/lib.sh"

retarget() {  # origin's main moves to the bundle's one ref, the target
  local ref target
  read -r target ref < <(git bundle list-heads "$BUNDLE")
  git -C "$ORIGIN" fetch -q --force "$BUNDLE" "$ref:refs/heads/main"
  git -C "$ORIGIN" symbolic-ref HEAD refs/heads/main
  echo "$target" >"$STATE/target"
  note "origin/main at ${target:0:12}"
}

prepare() {  # the repo as origin (main = the target) and the checkout at the Python release, as the owner had it
  rm -rf "$ORIGIN" "$CHECKOUT"
  git init -q --bare "$ORIGIN"
  retarget
  target=$(cat "$STATE/target")
  git clone -q "$ORIGIN" "$CHECKOUT"
  git -C "$CHECKOUT" checkout -q -B main "$FROM"
  git -C "$CHECKOUT" branch -q -u origin/main main
  note "checkout at $(git -C "$CHECKOUT" rev-parse --short HEAD) (Python), origin/main at ${target:0:12}"
}

install_python() {  # the owner's install: init, the config, install, apply
  install -d -m 0755 /etc/agentlab
  sed -e "s|@ADDRESS@|$(primary_ip)|g" "$SIM/cluster.toml" >"$CONFIG"
  "$CHECKOUT/cli/agentctl" init >"$OUT/python-init.log" 2>&1 || fail_log "agentctl init (Python)" "$OUT/python-init.log"
  # the Python install gives an image build 10 min; on a busy machine the agent image can take longer, and a second
  # run goes on from Docker's cache, as an owner's would
  for try in 1 2 3; do
    "$CHECKOUT/cli/agentctl" install >"$OUT/python-install.log" 2>&1 && break
    [ "$try" = 3 ] && fail_log "agentctl install (Python)" "$OUT/python-install.log"
    note "agentctl install (Python) failed (try $try): $(tail -1 "$OUT/python-install.log")"
  done
  "$CHECKOUT/cli/agentctl" apply >"$OUT/python-apply.log" 2>&1 || fail_log "agentctl apply (Python)" "$OUT/python-apply.log"
  wait_healthy 600 || fail_log "the Python cluster is not healthy" "$OUT/python-apply.log"
  pass "Python cluster up" "$(docker ps --format '{{.Names}}' | sort | tr '\n' ' ')"
}

case $PHASES in
  all | seed | install)
    phase prepare prepare
    phase "install (Python)" install_python
    ;;
esac
case $PHASES in all | seed) phase seed bash "$SIM/seed.sh" ;; esac
case $PHASES in
  all | upgrade)
    [ "$PHASES" = upgrade ] && phase retarget retarget
    phase snapshot bash "$SIM/snapshot.sh" before
    phase update bash "$SIM/update.sh" first
    phase checks bash "$SIM/checks.sh" first
    phase "update again" bash "$SIM/update.sh" second
    phase "checks again" bash "$SIM/checks.sh" second
    ;;
esac
report
