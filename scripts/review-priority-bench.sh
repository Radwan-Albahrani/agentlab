#!/usr/bin/env bash
# What a review's job gets while other chats work: one review job and N other jobs at once in a throwaway container with
# a hard CPU and memory limit, each job's commands started as a chat's tool shell starts them (image/load-env.sh).
# Run it from a checkout: scripts/review-priority-bench.sh <agent image> [other jobs, default 6]
set -euo pipefail

if [[ "${1:-}" != inside ]]; then
  image=${1:?usage: review-priority-bench.sh <agent image> [other jobs]}
  repo=$(cd "$(dirname "$0")/.." && pwd)
  exec docker run --rm --cpus 2 --memory 2g --network none --entrypoint bash \
    -v "${repo}:/repo:ro" "${image}" /repo/scripts/review-priority-bench.sh inside "${2:-6}"
fi

others=$2
cd /tmp
export HOME=/tmp AGENT_TOOL_SHELL=1 AGENT_IN_REVIEW=/tmp/in-review
# shellcheck disable=SC2016  # $1 is the stand-in's
printf '#!/bin/sh\n[ "$1" = review ]\n' >in-review
chmod +x in-review

# one unit of work: 64 MB hashed
unit='head -c 67108864 /dev/zero | sha256sum >/dev/null'

# a chat's tool command: <thread> <command>. "before" is every chat at nice 19, as no chat was told apart.
tool() {
  # the image's own BASH_ENV would load its load-env.sh first
  # shellcheck disable=SC2016  # $0 is the inner bash's
  env -u AGENT_NICED -u BASH_ENV T3CODE_THREAD_ID="$1" bash -c '. /repo/image/load-env.sh; eval "$0"' "$2"
}

# two workers of 24 units each, as a build or test run with two processes; prints its wall time in seconds
review() {
  local start=${EPOCHREALTIME/./}
  tool "$1" "for w in 1 2; do (for i in \$(seq 24); do ${unit}; done) & done; wait"
  local tenths=$(((${EPOCHREALTIME/./} - start) / 100000))
  echo "$((tenths / 10)).$((tenths % 10))"
}

# other chats' work runs until stopped and counts its finished units
start_others() {
  : >done.log
  touch run
  for ((n = 0; n < others * 2; n++)); do
    tool "other${n}" "while [ -e run ]; do ${unit} && echo . >>done.log; done" &
  done
}
stop_others() { rm -f run; wait; }
units() { wc -l <done.log; }

measure() { # <label> <thread of the measured job>
  start_others
  sleep 3
  local before after secs
  before=$(units)
  secs=$(review "$2")
  after=$(units)
  echo "$1: review job ${secs} s, others $(rate $((after - before)) "${secs}") units a second meanwhile"
  stop_others
}
rate() { awk -v n="$1" -v s="$2" 'BEGIN { printf "%.1f", n / s }'; }

echo "${others} other jobs of 2 workers each on 2 CPUs; niceness: other $(tool plain nice), review $(tool review nice)"
echo "review job alone: $(review review) s"
start_others
sleep 3
n=$(units)
sleep 20
echo "no review, others alone: $(rate $(($(units) - n)) 20) units a second"
stop_others
measure "before (all at nice 19)" plain
measure "after (review at nice 14)" review
