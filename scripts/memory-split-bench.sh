#!/usr/bin/env bash
# What agentlab's limits cost T3 while jobs fill a container's memory and CPUs, before and after: a CPU quota against a
# cpuset of as many cores, and one cgroup against the memory guard's split (memguard.sh: keep and jobs). A stand-in for
# T3 (a small heap, a mapped file touched at random) is timed on a steady clock. Throwaway containers in a slice of their
# own, outside agentlab.slice; root, about a minute, under 1 GiB.
#   scripts/memory-split-bench.sh <agent image> [cpus, default 2] [seconds per run, default 15]
set -euo pipefail

if [[ "${1:-}" == inside ]]; then
  PATH=/opt/agentlab/bun:${PATH} # the image's own bun, without its shims
  cd /tmp
  head -c 112M /dev/urandom >t3.bin # with the runtime, about what keep reserves here (a quarter of 768 MiB)
  head -c 1G /dev/zero >job.bin
  cat >t3.ts <<'EOF'
const map = Bun.mmap('/tmp/t3.bin', { shared: false });
const heap: string[] = Array.from({ length: 200_000 }, (_, i) => `row ${i}`);
const faults = async () => Number((await Bun.file('/proc/self/stat').text()).split(') ')[1]!.split(' ')[9]);
let sum = 0;
for (let at = 0; at < map.length; at += 4096) sum += map[at]!;
await Bun.sleep(Number(process.argv[3]) * 1000);
const late: number[] = [];
const before = await faults();
const end = Bun.nanoseconds() + Number(process.argv[2]) * 1e9;
while (Bun.nanoseconds() < end) {
  const start = Bun.nanoseconds();
  await Bun.sleep(20);
  for (let i = 0; i < 64; i++) sum += map[(Math.random() * map.length) | 0]!;
  for (let i = 0; i < 200; i++) heap[(Math.random() * heap.length) | 0] = `row ${sum + i}`;
  late.push((Bun.nanoseconds() - start) / 1e6 - 20);
}
late.sort((a, b) => a - b);
const at = (q: number) => late[Math.min(late.length - 1, Math.floor(late.length * q))]!.toFixed(0);
console.log(`late: median ${at(0.5)} ms, 95th ${at(0.95)} ms, worst ${at(1)} ms; ${(await faults()) - before} major faults`);
EOF
  # memory a job holds and keeps using, beside page cache it streams through, and a busy loop per spare core
  cat >hog.ts <<'EOF'
const held = new Uint8Array(330 * 2 ** 20);
for (;;) {
  for (let at = 0; at < held.length; at += 4096) held[at] = (held[at]! + 1) & 255;
  await Bun.sleep(100);
}
EOF
  sleep 2 # a container is split within a second of its start; memory charged before that stays unprotected
  bun t3.ts "$2" 8 >late.log &
  probe=$!
  sleep 3 # the stand-in is resident before the jobs start
  nice -n 19 bun hog.ts &
  nice -n 19 bash -c 'while :; do cat job.bin >/dev/null; done' &
  for ((i = 0; i < 4; i++)); do nice -n 19 bash -c 'while :; do :; done' & done
  wait "${probe}"
  cat late.log
  awk '$1 == "nr_throttled" { print "frozen by its CPU limit in " $2 " periods" }' /sys/fs/cgroup/cpu.stat
  exit 0
fi

image=${1:?usage: memory-split-bench.sh <agent image> [cpus] [seconds]}
cpus=${2:-2}
seconds=${3:-15}
((EUID == 0)) || { echo "needs root: it splits the containers' cgroups" >&2 && exit 1; }
repo=$(cd "$(dirname "$0")/.." && pwd)
SLICE=/sys/fs/cgroup/agentlabbench.slice
guard=${repo}/apps/agentctl/src/features/safeguards/utils/memguard.sh

id=''
trap '[[ -z ${id} ]] || docker rm -f "${id}" >/dev/null' EXIT

run() { # <label> <split: 0 or 1> <docker's CPU option>...
  local label=$1 apart=$2
  shift 2
  id=$(docker run -d --network none --cgroup-parent=agentlabbench.slice --memory 768m --memory-swap 768m \
    --label agentlab.check=1 -e AGENT_ID=bench --entrypoint bash -v "${repo}:/repo:ro" "$@" \
    "${image}" /repo/scripts/memory-split-bench.sh inside "${seconds}")
  # shellcheck disable=SC1090 # the guard's own split and sort, over this bench's slice alone
  if ((apart)); then
    SLICE=${SLICE} bash -c 'source "$1"; while [[ -d $SLICE/docker-$2.scope ]]; do keep_apart; nap 1; done' \
      _ "${guard}" "${id}" &
  fi
  docker wait "${id}" >/dev/null
  echo "${label}: $(docker logs "${id}" 2>&1 | tr '\n' ' ')"
  docker rm "${id}" >/dev/null
  id=''
  wait
}

run "before (quota of ${cpus} CPUs, one cgroup)" 0 --cpus "${cpus}"
run "cpuset of ${cpus} CPUs, one cgroup" 0 --cpuset-cpus "0-$((cpus - 1))"
run "after (cpuset, keep and jobs split)" 1 --cpuset-cpus "0-$((cpus - 1))"
