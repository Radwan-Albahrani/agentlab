# shellcheck shell=bash disable=SC2123  # setting PATH is this file's job
# Sourced by every bash (keep it plain shell): Homebrew, throttle shims first on PATH, then the owner's env vars. The
# agents' own tool shells (AGENT_TOOL_SHELL=1, set for Claude Code's Bash tool and Codex's shell tool only) also get the
# RTK wrappers (image/rtk-shims) ahead of everything.
case ":${PATH}:" in
  *:/home/linuxbrew/.linuxbrew/bin:*) ;;
  *) PATH="/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:${PATH}" ;;
esac
_rtk=${AGENT_RTK_SHIMS:-/usr/local/lib/agent-rtk}
_rest='' _ifs=${IFS}
IFS=:
for _dir in ${PATH}; do
  [ "${_dir}" = /usr/local/lib/agent-shims ] || [ "${_dir}" = "${_rtk}" ] || _rest="${_rest}${_rest:+:}${_dir}"
done
IFS=${_ifs}
PATH="/usr/local/lib/agent-shims${_rest:+:${_rest}}"
[ "${AGENT_TOOL_SHELL:-}" = 1 ] && PATH="${_rtk}:${PATH}"
unset _rest _ifs _dir _rtk
export PATH
# what a chat's commands start gives way to T3 (nice 0), and other chats' give way to a review's (the chat of a review
# and the ones it starts): nice 14 against 19 is three times the CPU when both want it, all of it when one does not.
# Jobs also run on the job cores (agent-job-cores), which leaves one core of the container's to T3.
# Once per process tree, both are inherited; AGENT_REVIEW and AGENT_JOB_NICE tell the throttle and Chrome.
if [ "${AGENT_TOOL_SHELL:-}" = 1 ] && [ "${AGENT_NICED:-}" != 1 ]; then
  unset AGENT_REVIEW
  export AGENT_JOB_NICE=19
  if [ -n "${T3CODE_THREAD_ID:-}" ] && "${AGENT_IN_REVIEW:-/usr/local/bin/agent-in-review}" "${T3CODE_THREAD_ID}" >/dev/null 2>&1; then
    export AGENT_REVIEW=1 AGENT_JOB_NICE=14
  fi
  renice -n "${AGENT_JOB_NICE}" -p $$ >/dev/null 2>&1 && export AGENT_NICED=1
  # shellcheck source=agent-job-cores
  [ -r "${AGENT_JOB_CORES:=/usr/local/bin/agent-job-cores}" ] && . "${AGENT_JOB_CORES}" && job_cores
fi
# shellcheck source=/dev/null  # the owner's variables, written by the Accounts page
[ -r "${HOME}/.config/agent/env" ] && { set -a; . "${HOME}/.config/agent/env"; set +a; }
true
