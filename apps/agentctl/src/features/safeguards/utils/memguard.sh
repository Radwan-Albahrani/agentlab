#!/bin/bash
# agentlab: ends a runaway job in an agent before it stalls the server. Written by agentctl apply (memguard.sh).
#
# A job is the processes of one container (or of the host agent) that share a session id: every command Claude or Codex
# runs starts a session of its own, and so does every nested container. A job over its share is ended when memory runs
# short (over a JOB_MEMORY of a fixed size: always); so is the biggest job of a container that stalls on memory, or of a
# big one while the whole host stalls.
#
# It also splits each agent's container into two cgroups, so the memory reclaimed for jobs is not T3's: agentlab-keep
# (reserved with memory.low) and agentlab-jobs, where every process niced 10 or more goes, with what it then starts.
#
# A build run (AGENTLAB_BUILD_JOB) is one job in a container of its own, sized by that container's limit: no share of it
# is a job's, and there is no T3 in it to keep apart.
#
# On WSL it also compacts memory when few 512 KiB blocks are left: every new connection from Windows needs one.
#
# It runs when memory is short, so it only uses bash builtins: nothing is forked per process or per check.
# Protected names come from a process's comm, which it can set itself: this guards against accidents, not against an
# agent that wants to escape it.

PROC=${PROC:-/proc}
SLICE=${SLICE:-/sys/fs/cgroup/agentlab.slice}
STATE=${RUNTIME_DIRECTORY:-/run/agentlab-memguard}
KILL_LOG=${KILL_LOG:-/var/log/agentlab-memguard.jsonl}
# bytes a job may use; auto: a third of its memory, at least 4 GiB, and more while memory is not short; 0: no cap
JOB_MEMORY=${JOB_MEMORY:-auto}
# the kernel's compact_memory file, set on WSL only; empty: never compact
COMPACT_FILE=${COMPACT_FILE:-}

# A session takes a few such blocks, so 64 (32 MiB) is room for about ten; a healthy host has hundreds.
BLOCKS_FLOOR=64
# A compaction takes about 0.5 s on 32 GiB: this bounds one that cannot help, and still fits 2 into the watchdog's 6 min.
COMPACT_EVERY=120

INTERVAL=5
SHORT=85       # percent of a memory limit in use that cannot be given back: above it memory is short
HOST_FREE=10   # percent of the host's memory available: below it memory is short
STRIKES=3      # bad checks in a row before acting
CG_FULL=40     # a container's memory.pressure "full avg10" above this is a stall
HOST_FULL=50   # the same for the whole host
COOLDOWN=30    # after a kill the pressure averages still show the old stall
TERM_WAIT=5
GIB=1073741824
LIFT=$((3 * GIB))
WORTH=$((GIB / 2)) # ending a smaller job for a stall gives nothing back
PAGE=${PAGE:-4096}
KEEP_MAX=$((4 * GIB)) # the most of an agent's memory reserved for its T3 and chats; else a quarter of its limit
SPLIT_TRIES=3
NEW_LOOKS=5       # a process is niced as it starts: its niceness is read on its first looks only
RECHECK_LOOKS=60  # and everyone's once a minute, for one niced later

shopt -s nullglob extglob
declare -A strikes=() split_tries=() looks=()
since_recheck=0
quiet_until=0
compact_after=0
compacting=

# waits without forking `sleep`
nap() {
  [[ -n $NAP ]] || exec {NAP}<> <(:)
  read -rt "$1" -u "$NAP"
}

# ---- reading /proc and cgroups (each answers in variables: no subshells)

# $1 pid: comm, state, sid, niceness and start
read_stat() {
  local line=
  { IFS= read -r -d '' line <"$PROC/$1/stat"; } 2>/dev/null
  [[ -n $line ]] || return 1
  comm=${line#*\(} comm=${comm%\)*}
  # shellcheck disable=SC2206 # split on purpose: only numbers and a letter
  local fields=(${line##*\) })
  state=${fields[0]} sid=${fields[3]} niceness=${fields[16]} start=${fields[19]}
}

# $1 pid: whether it is still the process that started at $2, and not a zombie
same() { read_stat "$1" && [[ $start == "$2" && $state != Z ]]; }

# $1 a cgroup file holding one number; `max` reads as empty
read_value() {
  value=
  { read -r value <"$1"; } 2>/dev/null
  [[ $value == +([0-9]) ]] || value=
}

# $1 a memory.pressure file: the whole percent of its "full avg10"
read_full() {
  full=0
  local kind avg _
  while read -r kind avg _; do
    [[ $kind == full ]] && full=${avg#avg10=} full=${full%.*}
  done 2>/dev/null <"$1"
}

# $1 a cgroup: its anonymous memory, and with shared memory what it holds (memory.current counts file cache too, which
# the kernel can give back)
anon_of() {
  local key bytes
  anon=0 held=0
  while read -r key bytes; do
    [[ $key == anon ]] && anon=$bytes
    [[ $key == anon || $key == shmem ]] && ((held += bytes))
  done 2>/dev/null <"$1/memory.stat"
}

host_memory() {
  local key kb _
  available=
  while read -r key kb _; do
    [[ $key == MemTotal: ]] && ram=$((kb * 1024))
    [[ $key == MemAvailable: ]] && available=$((kb * 1024))
  done <"$PROC/meminfo"
}

# the free 512 KiB (order 7) blocks of the zones the kernel allocates from, larger ones counted as several, into `blocks`
free_blocks() {
  local row=() i
  blocks=0
  while read -ra row; do
    [[ ${row[3]} == DMA32 || ${row[3]} == Normal ]] || continue
    # "Node 0, zone <name>", then the free blocks of order 0, 1, ...
    for ((i = 11; i < ${#row[@]}; i++)); do ((blocks += row[i] << (i - 11))); done
  done 2>/dev/null <"$PROC/buddyinfo"
}

# compacts in the background, one at a time, so ending a runaway never waits for it
compact_if_fragmented() {
  [[ -n $COMPACT_FILE && -r $PROC/buddyinfo ]] || return 0
  ((SECONDS >= compact_after)) || return 0
  [[ -z $compacting || ! -d /proc/$compacting ]] || return 0
  free_blocks
  ((blocks < BLOCKS_FLOOR)) || return 0
  compact_after=$((SECONDS + COMPACT_EVERY))
  local before=$blocks
  {
    echo 1 >"$COMPACT_FILE" && free_blocks &&
      echo "compacted memory: $before -> $blocks free 512 KiB blocks (floor $BLOCKS_FLOOR)"
  } &
  compacting=$!
}

# $1 a cgroup: its processes, those of cgroups below it included, into `pids`
pids_of() {
  local pid sub
  while read -r pid; do pids+=("$pid"); done 2>/dev/null <"$1/cgroup.procs"
  for sub in "$1"/*/; do pids_of "${sub%/}"; done
}

# never ended: what runs the agent, agentlab's own programs and data stores
protected() {
  case $comm in
    init | systemd | supervisord | dockerd | containerd | containerd-shim* | rootlesskit | slirp4netns | tini) return 0 ;;
    docker-init | sshd | t3 | t3-* | claude | codex | ttyd | herdr | dbus-daemon | Xvfb) return 0 ;;
    agent-* | codebase-memory | docket-mcp | channels-mcp | browser-mcp* | browser-idle* | docker-on-deman*) return 0 ;;
    postgres | mysqld | mariadbd | mongod | redis-server | valkey-server | clickhouse* | beam.smp) return 0 ;;
  esac
  local argv=()
  { mapfile -d '' -n 2 -t argv <"$PROC/$1/cmdline"; } 2>/dev/null
  # Claude started by its versioned path has the version as its comm
  [[ ${argv[0]} == /opt/agentlab/* || ${argv[0]} == */claude/versions/* || ${argv[1]} == */teamclaude ]]
}

# ---- T3 apart from the jobs

# $1 pid, $2 a cgroup: moves the process there, unless it is gone
move() { echo "$1" >"$2/cgroup.procs"; } 2>/dev/null

# $1 a scope: whether cgroups for keep and jobs are on in it
is_split() {
  local on=
  { read -r on <"$1/cgroup.subtree_control"; } 2>/dev/null
  [[ " $on " == *" memory "* && -d $1/agentlab-jobs ]]
}

# $1 a cgroup: whether it is the container of a build run
is_build() {
  local pid pids=() pair
  pids_of "$1"
  for pid in "${pids[@]:0:3}"; do # runc's own processes come before the container's
    while IFS= read -r -d '' pair; do
      [[ $pair == AGENTLAB_BUILD_JOB=* ]] && return 0
    done 2>/dev/null <"$PROC/$pid/environ"
  done
  return 1
}

# $1 a scope: whether it is an agent's container, with when its first process started into `born`
agent_scope() {
  is_build "$1" && return 1
  local pid pair tries=0
  while read -r pid; do
    while IFS= read -r -d '' pair; do
      [[ $pair == AGENT_ID=* ]] && read_stat "$pid" && born=$start && return 0
    done 2>/dev/null <"$PROC/$pid/environ"
    ((++tries < 3)) || break # runc's own processes come before the container's
  done 2>/dev/null <"$1/cgroup.procs"
  return 1
}

enable_memory() { echo +memory >"$1/cgroup.subtree_control"; } 2>/dev/null

# $1 a scope: its processes into keep, so memory can be on for keep and jobs; left as it was when that fails.
# Only the memory controller: with cpu on too, niceness would no longer order T3 against the jobs.
split() {
  local controllers='' sub pid pids=() _
  { read -r controllers <"$1/cgroup.controllers"; } 2>/dev/null
  [[ " $controllers " == *" memory "* ]] || return 1
  for sub in "$1"/*/; do
    [[ $sub == */agentlab-@(keep|jobs)/ ]] || return 1 # something in the container manages its own cgroups
  done
  for sub in "$1/agentlab-keep" "$1/agentlab-jobs"; do
    [[ -d $sub ]] || mkdir "$sub" 2>/dev/null || return 1 # once per container start: the one fork
  done
  for _ in 1 2 3; do # a process forked meanwhile is still in the scope, which then refuses
    mapfile -t pids 2>/dev/null <"$1/cgroup.procs"
    for pid in "${pids[@]}"; do move "$pid" "$1/agentlab-keep"; done
    enable_memory "$1" && return 0
  done
  mapfile -t pids 2>/dev/null <"$1/agentlab-keep/cgroup.procs"
  for pid in "${pids[@]}"; do move "$pid" "$1"; done
  rmdir "$1/agentlab-keep" "$1/agentlab-jobs" 2>/dev/null
  return 1
}

# $1 a split scope: what keep is reserved, and both its cgroups under its own limit, which programs size themselves by
reserve_for() {
  local file low limit=
  memory_of "$1"
  low=$((memory / 4))
  ((low <= KEEP_MAX)) || low=$KEEP_MAX
  low=$((low / 1048576 * 1048576))
  # the scope's too: the slice's reclaim honours a child's only up to its parent's
  for file in "$1/memory.low" "$1/agentlab-keep/memory.low"; do
    read_value "$file"
    [[ $value == "$low" ]] || echo "$low" 2>/dev/null >"$file"
  done
  read_value "$1/memory.max"
  limit=${value:-max}
  for file in "$1"/agentlab-@(keep|jobs)/memory.max; do
    read_value "$file"
    [[ ${value:-max} == "$limit" ]] || echo "$limit" 2>/dev/null >"$file"
  done
}

# $1 a split scope: the niced processes in keep are jobs; what they start from then on is born in jobs
sort_jobs() {
  local pid pids=() argv
  mapfile -t pids 2>/dev/null <"$1/agentlab-keep/cgroup.procs"
  for pid in "${pids[@]}"; do
    ((${looks[$pid]:-0} < NEW_LOOKS)) || continue
    ((++looks[$pid]))
    read_stat "$pid" || continue
    ((niceness >= 10)) || continue
    case $comm in
      init | tini | docker-init | supervisord | claude | codex | t3 | t3-*) continue ;; # also from a terminal
    esac
    argv=()
    { mapfile -d '' -n 1 -t argv <"$PROC/$pid/cmdline"; } 2>/dev/null
    [[ ${argv[0]} == */claude/versions/* ]] && continue
    move "$pid" "$1/agentlab-jobs"
  done
}

# each agent's container split once it starts (again after a restart), and its new jobs moved
keep_apart() {
  local cg born key
  if ((++since_recheck >= RECHECK_LOOKS)); then
    since_recheck=0
    looks=() # also forgets the processes that are gone
  fi
  for cg in "$SLICE"/docker-*.scope; do
    if ! is_split "$cg"; then
      agent_scope "$cg" || continue
      key=$cg:$born
      ((${split_tries[$key]:-0} < SPLIT_TRIES)) || continue
      if ! split "$cg"; then
        ((++split_tries[$key] < SPLIT_TRIES)) ||
          echo "can't split ${cg##*/} into cgroups for T3 and jobs: its memory stays shared"
        continue
      fi
      echo "split ${cg##*/}: T3 and its chats apart from the jobs"
    fi
    reserve_for "$cg"
    sort_jobs "$cg"
  done
}

# $1 a cgroup: its jobs, by session id: job_bytes, job_members ("pid:start ...") and job_top (the biggest process)
scan() {
  unset job_bytes job_members job_top job_top_bytes
  declare -gA job_bytes=() job_members=() job_top=() job_top_bytes=()
  local pids=() pid resident shared bytes _
  pids_of "$1"
  for pid in "${pids[@]}"; do
    ((pid > 1 && pid != $$)) || continue
    read_stat "$pid" || continue
    protected "$pid" && continue
    resident=0 shared=0
    { read -r _ resident shared _ <"$PROC/$pid/statm"; } 2>/dev/null
    bytes=$(((resident - shared) * PAGE)) # RssAnon: memory that only ending it gives back
    job_members[$sid]+="$pid:$start "
    ((job_bytes[$sid] += bytes))
    if ((bytes >= ${job_top_bytes[$sid]:-0})); then
      job_top[$sid]=$pid job_top_bytes[$sid]=$bytes
    fi
  done
}

# the biggest job of the last scan, into `job` and `bytes`
biggest() {
  local s
  job='' bytes=0
  for s in "${!job_bytes[@]}"; do
    ((job_bytes[$s] > bytes)) && job=$s bytes=${job_bytes[$s]}
  done
  [[ -n $job ]]
}

# $1 a cgroup: the memory it may use (its own limit, else the slice's, else the host's)
memory_of() {
  host_memory
  read_value "$1/memory.max"
  [[ -n $value ]] || read_value "$SLICE/memory.max"
  memory=${value:-$ram}
}

# $1 a cgroup: what one job in it may use, into `cap` (0: no cap)
cap_of() {
  cap=$JOB_MEMORY
  [[ $cap == auto ]] || return 0
  memory_of "$1"
  cap=$((memory / 3))
  ((cap >= 4 * GIB)) || cap=$((4 * GIB))
  ((cap <= memory)) || cap=$memory
}

# $1 a cgroup: whether it, the slice above it or the host is running out of memory
short() {
  memory_of "$1"
  [[ -n $available ]] && ((available * 100 < ram * HOST_FREE)) && return 0
  anon_of "$1"
  ((held * 100 > memory * SHORT)) && return 0
  read_value "$SLICE/memory.max"
  [[ -n $value ]] || return 1
  anon_of "$SLICE"
  ((held * 100 > value * SHORT))
}

# ---- what is recorded

# $1 pid: its program and the script or task it runs, never other arguments (they may hold secrets)
command_of() {
  local argv=() arg last='' words=0
  { mapfile -d '' -t argv <"$PROC/$1/cmdline"; } 2>/dev/null
  command=${argv[0]%% *} command=${command##*/} command=${command//[^A-Za-z0-9._+-]/}
  for arg in "${argv[@]:1}"; do
    [[ $arg == -c || $arg == -e ]] && break # what follows is code
    if [[ $arg =~ ^[A-Za-z0-9._/@+-]+\.(ts|tsx|js|mjs|cjs|py|sh|rb)$ ]]; then
      command+=" ${arg##*/}"
      break
    elif [[ $arg =~ ^(run|test|build|check|install|lint|exec)$ ]]; then
      command+=" $arg"
      ((++words < 2)) || break
    elif [[ $last == run && $arg =~ ^[a-z][a-z0-9:_-]{0,40}$ ]]; then
      command+=" $arg"
      break
    fi
    last=$arg
  done
  [[ -n $command ]] || command=unknown
}

# $1 pid: the T3 chat its job was started from, when its environment says
thread_of() {
  local pair
  thread=
  while IFS= read -r -d '' pair; do
    # T3's ids, a helper's among them, run to a few hundred characters; none of these can break the record's line
    [[ $pair =~ ^T3CODE_THREAD_ID=([A-Za-z0-9][A-Za-z0-9:_%.-]*)$ && ${#BASH_REMATCH[1]} -le 600 ]] &&
      thread=${BASH_REMATCH[1]}
  done 2>/dev/null <"$PROC/$1/environ"
}

# ---- ending a job

# puts back the limits raised for a kill, also those a stopped or killed guard left raised: the child's first, and only
# where the value is still the raised one
restore_limit() {
  local lines=() i entry failed=0
  [[ -s $STATE/lift ]] || return 0
  mapfile -t lines <"$STATE/lift"
  for ((i = ${#lines[@]} - 1; i >= 0; i--)); do
    read -ra entry <<<"${lines[i]}" # file, old value, raised value
    read_value "${entry[0]}"
    [[ -n $value && $value == "${entry[2]}" ]] || continue
    if echo "${entry[1]}" >"${entry[0]}"; then
      echo "put ${entry[0]} back to ${entry[1]}"
    else
      failed=1
    fi
  done
  ((!failed)) || return 1 # the record stays whole, for the next try
  : >"$STATE/lift"
}

# $1 a cgroup: a process too deep in reclaim to die gets room to exit. Every limit in its way is raised, the slice's
# above it first (a `max` one is left as it is), after all the old values are written down.
lift_limit() {
  local file raised record='' _
  [[ ! -s $STATE/lift ]] || return 0 # one not yet put back: its old values must not be written over
  for file in "$SLICE/memory.max" "$SLICE/memory.high" "$1/memory.max" "$1/memory.high" "$1"/agentlab-*/memory.max; do
    read_value "$file"
    [[ -z $value ]] || record+="$file $value $((value + LIFT))"$'\n'
  done
  [[ -n $record ]] || return 0
  printf %s "$record" >"$STATE/lift" || return 0
  while read -r file _ raised; do
    echo "$raised" >"$file" && echo "raised $file for the kill to finish"
  done <"$STATE/lift"
}

# the processes of `members` that are still themselves, into `left`
survivors() {
  local member
  left=()
  for member in $members; do
    same "${member%:*}" "${member#*:}" && left+=("$member")
  done
}

# $1 a cgroup, $2 a job of its last scan, $3 why (cap, stall or host), $4 its cap or 0
end_job() {
  local cg=$1 job=$2 why=$3 cap=$4
  local members=${job_members[$job]} total=${job_bytes[$job]} top=${job_top[$job]} member left=()
  command_of "$top"
  thread_of "$top"
  [[ -n $thread ]] || thread_of "$job" # the session's leader, the tool's shell, when the process cleared its own
  echo "ending job $job ($command, $((total >> 20)) MB) in ${cg##*/}: $why"
  for member in $members; do
    same "${member%:*}" "${member#*:}" && kill -TERM "${member%:*}"
  done
  nap "$TERM_WAIT"
  survivors
  if ((${#left[@]})); then
    scan "$cg" # what it started meanwhile is the same job
    members=${job_members[$job]:-$members}
    survivors
    for member in "${left[@]}"; do kill -KILL "${member%:*}"; done
    nap 2
    survivors
    if ((${#left[@]})); then
      lift_limit "$cg"
      for _ in {1..10}; do
        survivors
        ((${#left[@]})) || break
        nap 1
      done
      restore_limit
    fi
  fi
  printf '{"at":%(%s)T,"cgroup":"%s","command":"%s","bytes":%s,"limit":%s,"why":"%s","thread":"%s"}\n' \
    -1 "${cg##*/}" "$command" "$total" "$cap" "$why" "$thread" >>"$KILL_LOG"
  quiet_until=$((SECONDS + COOLDOWN))
  strikes=()
}

# ---- one look

# $1 a key, $2 a pressure file, $3 the threshold: true once it was above it STRIKES times in a row
stalled() {
  read_full "$2"
  if ((full <= $3)); then
    strikes[$1]=0
    return 1
  fi
  ((++strikes[$1] >= STRIKES))
}

find_targets() { targets=("$SLICE"/docker-*.scope "$SLICE"/agentlab-host-agent.service); }

# ends the jobs over their share
end_over() {
  local cg targets
  find_targets
  for cg in "${targets[@]}"; do
    cap_of "$cg"
    anon_of "$cg"
    ((cap > 0 && anon > cap)) || continue # no job can be over what the whole cgroup is under
    is_build "$cg" && continue
    if [[ $JOB_MEMORY == auto ]]; then
      short "$cg" || continue
      scan "$cg"
      # one at a time: the next look sees whether memory is still short
      biggest && ((bytes > cap)) && end_job "$cg" "$job" cap "$cap"
      continue
    fi
    scan "$cg"
    local s over=()
    for s in "${!job_bytes[@]}"; do
      ((job_bytes[$s] > cap)) && over+=("$s")
    done
    for s in "${over[@]}"; do
      ((${job_bytes[$s]:-0} > cap)) || continue # gone since, with the one ended before it
      end_job "$cg" "$s" cap "$cap"
      scan "$cg"
    done
  done
}

# $1 why (stall or host), $2 bytes: ends the biggest job of the cgroups holding at least that much. A small one must not
# pay for a stall that is someone else's.
end_biggest() {
  local cg most=$((WORTH - 1)) pick='' picked=''
  for cg in "${targets[@]}"; do
    anon_of "$cg"
    ((anon >= $2)) || continue
    scan "$cg"
    if biggest && ((bytes > most)); then most=$bytes pick=$cg picked=$job; fi
  done
  [[ -n $pick ]] || return 0
  scan "$pick"
  [[ -n ${job_members[$picked]} ]] && end_job "$pick" "$picked" "$1" 0
}

tick() {
  local cg targets
  restore_limit
  end_over
  find_targets

  ((SECONDS >= quiet_until)) || return 0

  for cg in "${targets[@]}"; do
    [[ -r $cg/memory.pressure ]] || continue
    stalled "$cg" "$cg/memory.pressure" "$CG_FULL" || continue
    memory_of "$cg"
    anon_of "$cg"
    # one that holds little waits for memory the others filled
    ((anon < memory / 8)) || targets=("$cg")
    end_biggest stall $((memory / 8))
    return 0
  done

  stalled host "$PROC/pressure/memory" "$HOST_FULL" || return 0
  host_memory
  end_biggest host $((ram / 4))
}

main() {
  [[ $1 == --restore ]] && { restore_limit; return; }
  PAGE=$(getconf PAGESIZE)
  mkdir -p "$STATE" "${KILL_LOG%/*}"
  trap restore_limit EXIT
  trap 'exit 0' TERM INT
  restore_limit
  local i
  while true; do
    # a runaway can fill what is left within one interval, so shortness is looked at every second
    for ((i = 1; i < INTERVAL; i++)); do
      nap 1
      keep_apart
      [[ $JOB_MEMORY != auto ]] || end_over
    done
    nap 1
    keep_apart
    compact_if_fragmented
    tick
  done
}

[[ ${BASH_SOURCE[0]} != "$0" ]] || main "$@"
