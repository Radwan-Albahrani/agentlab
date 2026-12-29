#!/usr/bin/env bash
# What keeping jobs off one core gives and costs: the same batch of jobs in a throwaway container with a hard CPU and
# memory limit, before (nice 19 alone) and after (image/agent-job-cores too), beside a stand-in for T3 that does a little
# work ten times a second. Prints how late the stand-in answers, the periods the limit froze the container, and how long
# the batch took. Run it from a checkout: scripts/job-cores-bench.sh <agent image> [cpus, default 2] [jobs, default 6]
set -euo pipefail

if [[ "${1:-}" != inside ]]; then
  image=${1:?usage: job-cores-bench.sh <agent image> [cpus] [jobs]}
  repo=$(cd "$(dirname "$0")/.." && pwd)
  exec docker run --rm --cpus "${2:-2}" --memory 1g --network none --entrypoint bash \
    -v "${repo}:/repo:ro" "${image}" /repo/scripts/job-cores-bench.sh inside "${3:-6}"
fi

jobs=$2
cd /tmp

# about 5 ms of work, ten times a second; one line per answer: how many ms late it was
probe() {
  local before after i nap
  exec {nap}<> <(:)
  while [[ -e run ]]; do
    before=${EPOCHREALTIME/./}
    read -r -t 0.1 -u "${nap}" || true
    for ((i = 0; i < 2000; i++)); do :; done
    after=${EPOCHREALTIME/./}
    echo $(((after - before - 100000) / 1000))
  done
}

# a job of two workers, each hashing 1 GB
job() {
  for _ in 1 2; do head -c 1073741824 /dev/zero | sha256sum >/dev/null & done
  wait
}
export -f job

throttled() { awk '$1 == "nr_throttled" { print $2 }' /sys/fs/cgroup/cpu.stat; }

measure() { # <label> <what starts a job>...
  local label=$1 before start tenths late n
  shift
  touch run
  probe >late.log &
  before=$(throttled)
  start=${EPOCHREALTIME/./}
  local pids=()
  for ((n = 0; n < jobs; n++)); do
    "$@" bash -c job &
    pids+=($!)
  done
  wait "${pids[@]}"
  tenths=$(((${EPOCHREALTIME/./} - start) / 100000))
  rm run
  wait
  late=$(sort -n late.log | awk '{ a[NR] = $1 } END { printf "median %d ms, 95th %d ms, worst %d ms", a[int(NR/2)], a[int(NR*0.95)], a[NR] }')
  echo "${label}: batch $((tenths / 10)).$((tenths % 10)) s; probe late ${late}; frozen in $(($(throttled) - before)) periods"
}

echo "${jobs} jobs of 2 workers, limit $(cat /sys/fs/cgroup/cpu.max), job cores: $(bash /repo/image/agent-job-cores --count)"
measure "before (nice 19)" nice -n 19
measure "after (job cores)" bash /repo/image/agent-job-cores nice -n 19
