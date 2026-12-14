#!/bin/bash
# Usage: scripts/lock.sh build|bench <command> [args...]
# Runs a command while holding the build or bench lock. Two commands of the same kind
# queue behind each other. A bench command refuses to start while a build holds its lock,
# and a build refuses while a bench holds its lock (exit status 75).
set -euo pipefail

root="${IINA_METAL_ROOT:-$HOME/Projects/iina-metal}"
dir="$root/scratch/locks"

if [[ $# -lt 2 ]]; then
  echo "usage: $0 build|bench <command> [args...]" >&2
  exit 64
fi

kind="$1"
shift
case "$kind" in
  build) other=bench ;;
  bench) other=build ;;
  *)
    echo "unknown lock '$kind' (expected build or bench)" >&2
    exit 64
    ;;
esac

mkdir -p "$dir"
touch "$dir/$other.lock"

exec lockf -k "$dir/$kind.lock" bash -c '
  if ! lockf -s -t 0 "$1" true; then
    echo "lock.sh: the $2 lock is held; refusing to start" >&2
    exit 75
  fi
  shift 2
  exec "$@"
' lock-wrapper "$dir/$other.lock" "$other" "$@"
