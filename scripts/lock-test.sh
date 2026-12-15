#!/bin/bash
# Usage: scripts/lock-test.sh   Checks lock.sh in a throwaway lock folder (about 10 s).
set -uo pipefail

lock="$(cd "$(dirname "$0")" && pwd)/lock.sh"
export IINA_METAL_ROOT="$(mktemp -d)"
queue="$IINA_METAL_ROOT/scratch/locks/queue"
mkdir -p "$queue"
trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$IINA_METAL_ROOT"' EXIT
fails=0

# expect <name> <wanted exit> <timeout> <lock.sh args...>
expect() {
  local name="$1" want="$2" got=0
  IINA_LOCK_TIMEOUT="$3" "$lock" "${@:4}" 2>/dev/null || got=$?
  if [[ "$got" == "$want" ]]; then echo "ok   $name"; else echo "FAIL $name: exit $got, wanted $want"; fails=$((fails + 1)); fi
}

expect "command's exit code comes back" 7 0 play sh -c 'exit 7'
IINA_LOCK_HELD=1 expect "refuses to nest" 2 0 play true

echo "1 bench gone" > "$queue/999999"
expect "dead marker does not block" 0 0 build true
[[ ! -e "$queue/999999" ]] || { echo "FAIL dead marker was left behind"; fails=$((fails + 1)); }

sleep 30 & other=$!
echo "1 bench x" > "$queue/$other"
expect "build stands aside for a priority 1 bench" 75 1 build true
expect "play stands aside for a priority 1 bench" 75 1 play true
expect "an equal priority does not stand aside" 0 0 --prio 1 build true
echo "1 build x" > "$queue/$other"
expect "play ignores a build, they share no lock" 0 0 play true
echo "1 bench x" > "$queue/$other"
( sleep 2; kill "$other" ) &
expect "waits, then runs once the marker's run is gone" 0 10 build true

"$lock" bench sleep 3 2>/dev/null & sleep 1
expect "play is blocked by a running bench" 75 0 play true
expect "build is blocked by a running bench" 75 0 build true
expect "play runs once the bench ends" 0 10 play true

"$lock" build sleep 2 2>/dev/null & sleep 1
expect "play runs beside a build" 0 0 play true
wait

[[ -z "$(ls "$queue")" ]] || { echo "FAIL markers left: $(ls "$queue")"; fails=$((fails + 1)); }
exit "$fails"
