# shellcheck shell=bash
# Shared by the upgrade simulation's steps: results go to $OUT/results.tsv (phase, check, PASS or FAIL, detail), and
# report prints them. A step that exits 3 failed checks but the run goes on; any other failure ends it.
export LC_ALL=C
RESULTS=${OUT:?}/results.tsv
touch "$RESULTS"
PHASE_NOW=${PHASE_NOW:-}

note() { printf '%s\n' "  $*" | tee -a "$OUT/notes.log" >&2; }
result() {  # result PASS|FAIL <check> [detail]
  printf '%s\t%s\t%s\t%s\n' "${PHASE_NOW:-run}" "$2" "$1" "$(printf '%s' "${3:-}" | tr '\n\t' '  ' | cut -c1-400)" \
    >>"$RESULTS"
  printf '  %s %s%s\n' "$1" "$2" "${3:+: $(printf '%s' "$3" | head -c 300)}" >&2
}
pass() { result PASS "$@"; }
failed() { result FAIL "$@"; }
check() {  # check <name> <command...>: PASS when the command succeeds, FAIL with its last output lines otherwise
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then pass "$name"; else failed "$name" "$(printf '%s' "$out" | tail -5)"; fi
}
fail_log() {  # fail_log <what> <log>: the step's failure with its log's tail, then stop
  failed "$1" "$(tail -20 "$2")"
  tail -40 "$2" >&2
  exit 1
}

phase() {  # phase <name> <command...>
  local name=$1 rc=0 t0
  shift
  t0=$(date +%s)
  printf '== %s\n' "$name" >&2
  PHASE_NOW=$name "$@" || rc=$?
  printf '%s\t%s\n' "$name" "$(($(date +%s) - t0))" >>"$OUT/timings.tsv"
  if [ "$rc" = 3 ]; then return 0; fi
  if [ "$rc" != 0 ]; then
    PHASE_NOW=$name failed "phase $name" "exit $rc"
    report
    exit 1
  fi
}
export -f note result pass failed check fail_log

report() {
  {
    echo "upgrade simulation: $(git -C "${CHECKOUT:?}" rev-parse --short HEAD 2>/dev/null) via ${VIA:-shell}"
    awk -F'\t' '{ printf "%-5s %-16s %s%s\n", $3, $1, $2, ($4 != "" ? ": " $4 : "") }' "$RESULTS" 2>/dev/null
    echo "timings (s):"
    awk -F'\t' '{ printf "  %-16s %s\n", $1, $2 }' "$OUT/timings.tsv" 2>/dev/null
    printf '%s passed, %s failed\n' "$(grep -c $'\tPASS\t' "$RESULTS" 2>/dev/null || true)" \
      "$(grep -c $'\tFAIL\t' "$RESULTS" 2>/dev/null || true)"
  } >"$OUT/report.txt"
  cat "$OUT/report.txt" >&2
  ! grep -q $'\tFAIL\t' "$RESULTS" 2>/dev/null
}

primary_ip() { ip -4 route get 1.1.1.1 | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }'; }

unhealthy() {  # the containers not running, or running but not healthy (yet); not those named in $EXPECTED_DOWN
  # shellcheck disable=SC2086  # one name per word
  docker ps -a --format '{{.Names}} {{.State}} {{.Status}}' | grep -vFf <(printf '%s \n' ${EXPECTED_DOWN:-} '/no container/') |
    awk '$2 != "running" || /\(health: starting\)|\(unhealthy\)/ { print $1 " " $2 " " $3 " " $4 " " $5 " " $6 }'
}
wait_healthy() {  # wait_healthy <seconds>: every container running and healthy
  local deadline=$(($(date +%s) + $1))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    [ -z "$(unhealthy)" ] && [ -n "$(docker ps -q)" ] && return 0
    sleep 5
  done
  unhealthy >&2
  return 1
}
export -f primary_ip unhealthy wait_healthy

sqlq() { sqlite3 -batch -noheader "$@"; }
export -f sqlq
