#!/bin/bash
# Usage: scripts/lock.sh [--prio 1|2|3|4] build|bench|play <command> [args...]
#
# build  the bench lock: compiles, and waits for a running measurement.
# bench  the bench lock, then the play lock: a timing, drop-count or thermal run.
# play   the play lock only: a playback that measures nothing.
#
# A run waits, holding nothing, until every lock it needs is free at once, so no
# two runs can wait on each other. The whole wait is bounded by IINA_LOCK_TIMEOUT
# (seconds, default 900) and names what it waited on when it gives up (exit 75);
# the command itself is not bounded, so a long rebuild is safe under the timeout.
#
# --prio names what the run is worth against everything else waiting: 1 what the next
# human checkpoint waits on, 2 other open release work, 3 re-runs and cleanup, 4
# non-blocking work (the default). Every run publishes a
# marker in scratch/locks/queue/<pid> until it exits. A waiter stands aside for a
# marker with a lower number that needs a lock it needs too. A marker whose pid
# is gone is deleted.

set -euo pipefail

root="${IINA_METAL_ROOT:-$HOME/Projects/iina-metal}"
dir="$root/scratch/locks"
queue="$dir/queue"
timeout="${IINA_LOCK_TIMEOUT:-900}"
marker_var="IINA_LOCK_HELD"

usage() {
  echo "usage: $0 [--prio 1|2|3|4] build|bench|play <command> [args...]" >&2
  exit 64
}

prio=4
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prio) [[ $# -ge 2 ]] || usage; prio="$2"; shift 2 ;;
    --prio=*) prio="${1#*=}"; shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done

[[ "$prio" =~ ^[1-4]$ ]] || { echo "lock.sh: --prio takes 1, 2, 3 or 4" >&2; exit 64; }
[[ $# -ge 2 ]] || usage
kind="$1"
shift

case "$kind" in
  build) locks=(bench) ;;
  bench) locks=(bench play) ;;
  play) locks=(play) ;;
  *) echo "lock.sh: unknown lock '$kind' (expected build, bench or play)" >&2; exit 64 ;;
esac

if [[ -n "${!marker_var:-}" ]]; then
  echo "lock.sh: refusing to nest, $marker_var is already set by pid ${!marker_var}; run the command without lock.sh" >&2
  exit 2
fi

[[ "$timeout" =~ ^[0-9]+$ ]] || { echo "lock.sh: IINA_LOCK_TIMEOUT takes seconds" >&2; exit 64; }

mkdir -p "$queue"
self="$queue/$$"

holder_pid() {
  local file="$1" recorded
  recorded="$(sed -n '1s/ .*//p' "$file" 2>/dev/null || true)"
  if [[ "$recorded" =~ ^[0-9]+$ ]] && lsof -t "$file" 2>/dev/null | grep -qx "$recorded"; then
    echo "$recorded"
    return
  fi
  lsof -t "$file" 2>/dev/null | head -n 1
}

blocked() {
  local name="$1" pid command
  pid="$(holder_pid "$dir/$name.lock")"
  command="$(ps -o command= -p "${pid:-0}" 2>/dev/null | sed 's/^ *//' || true)"
  echo "BLOCKED: $name held by pid ${pid:-unknown} ${command}" >&2
}

# Sets $ahead and returns 0 when a live marker with a lower number needs a lock
# this run needs. Only build and play share no lock.
outranked() {
  local entry pid other other_kind
  for entry in "$queue"/*; do
    [[ -f "$entry" && "$entry" != "$self" ]] || continue
    pid="${entry##*/}"
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$entry"
      continue
    fi
    read -r other other_kind _ < "$entry" || continue
    [[ "$other" =~ ^[0-9]+$ ]] || continue
    (( other < prio )) || continue
    [[ "$kind $other_kind" == "build play" || "$kind $other_kind" == "play build" ]] && continue
    ahead="pid $pid ($other_kind, priority $other)"
    return 0
  done
  return 1
}

# Takes every lock without waiting, or none. Sets $busy to the one that was held.
try_locks() {
  local name fd=8
  held=()
  for name in "${locks[@]}"; do
    fd=$(( fd + 1 ))
    eval "exec $fd>>\"\$dir/\$name.lock\""
    held+=("$fd")
    if ! lockf -s -t 0 "$fd"; then
      busy="$name"
      for fd in "${held[@]}"; do eval "exec $fd>&-"; done
      return 1
    fi
  done
  for name in "${locks[@]}"; do
    printf '%s %s\n' "$$" "$*" > "$dir/$name.lock"
  done
}

printf '%s %s %s\n' "$prio" "$kind" "$*" > "$self"
trap 'rm -f "$self"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ahead=""
busy=""
told=""
while :; do
  if outranked; then
    why="YIELD: behind $ahead"
  elif try_locks "$@"; then
    break
  else
    why=""
  fi
  if (( SECONDS >= timeout )); then
    if [[ -n "$why" ]]; then echo "$why" >&2; else blocked "$busy"; fi
    exit 75
  fi
  if [[ -z "$told" ]]; then
    echo "lock.sh: waiting up to ${timeout}s, ${why:-$busy lock is held}" >&2
    told=1
  fi
  sleep 1
done

export "$marker_var=$$"

rc=0
"$@" || rc=$?
exit "$rc"
