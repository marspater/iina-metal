#!/bin/bash
# Usage: scripts/lock.sh [--prio 1|2|3|4] build|bench|play <command> [args...]
#
# build  the build lock only: compiles.
# bench  the bench lock, then the play lock: a timing, drop-count or thermal run.
# play   the play lock only: a playback that measures nothing.
#
# The order is always bench, then play, and is never taken any other way. Every
# acquisition is bounded and names the holder when it gives up; the command itself
# is not bounded, so a long rebuild is safe under the timeout.
#
# --prio 1 (M1 path, I1-I3), 2 (K), 3 (P), 4 (C, default). A waiter with a higher
# number yields to a queued marker with a lower one. Waiting runs publish a marker
# in scratch/locks/queue/<pid> and remove it on exit.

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
  build) locks=(build) ;;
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

yield_to_queued_priority() {
  local entry other
  for entry in "$queue"/*; do
    [[ -f "$entry" ]] || continue
    [[ "$entry" == "$self" ]] && continue
    read -r other _ < "$entry" || continue
    [[ "$other" =~ ^[0-9]+$ ]] || continue
    (( other < prio )) || continue
    echo "YIELD: pid $(basename "$entry") has priority $other" >&2
    exit 75
  done
}

printf '%s %s %s\n' "$prio" "$kind" "$*" > "$self"
trap 'rm -f "$self"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

yield_to_queued_priority

# A compile does not run while a measurement holds the bench lock. This only looks,
# so build never holds anything but the build lock.
if [[ "$kind" == build ]] && ! lockf -s -t 0 "$dir/bench.lock" true 2>/dev/null; then
  blocked bench
  exit 75
fi

fd=8
held=()
for name in "${locks[@]}"; do
  fd=$(( fd + 1 ))
  eval "exec $fd>>\"\$dir/\$name.lock\""
  if ! lockf -s -t "$timeout" "$fd"; then
    blocked "$name"
    exit 75
  fi
  printf '%s %s\n' "$$" "$*" > "$dir/$name.lock"
  held+=("$fd")
done

export "$marker_var=$$"

rc=0
"$@" || rc=$?

for (( i=${#held[@]} - 1; i >= 0; i-- )); do
  eval "exec ${held[i]}>&-"
done

exit "$rc"
