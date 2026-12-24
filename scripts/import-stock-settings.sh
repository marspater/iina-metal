#!/bin/bash
# Copies preferences and input configurations from an installed IINA into this app.
#
# A new bundle identifier means new, empty storage, so the settings that were accumulated in
# stock IINA would otherwise have to be set again by hand. Plugins, downloaded executables and
# watch-later positions stay behind. Whatever this app already holds is moved aside into a
# timestamped backup folder first.

set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
source_bundle_id="com.colliderli.iina"
target_bundle_id=""
dry_run=false

usage() {
  cat <<'EOF'
usage: scripts/import-stock-settings.sh [options]

  --source <bundle id>   app to read from (default: com.colliderli.iina)
  --target <bundle id>   app to write to (default: FORK_APP_BUNDLE_ID from Configs/Fork.xcconfig)
  --dry-run              print what would happen and change nothing
  -h, --help             this text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
  --source)
    source_bundle_id="$2"
    shift 2
    ;;
  --target)
    target_bundle_id="$2"
    shift 2
    ;;
  --dry-run)
    dry_run=true
    shift
    ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    echo "import-stock-settings: unknown argument $1" >&2
    usage >&2
    exit 64
    ;;
  esac
done

if [[ -z "$target_bundle_id" ]]; then
  target_bundle_id="$(sed -n 's/^FORK_APP_BUNDLE_ID[[:space:]]*=[[:space:]]*//p' "$repo_root/Configs/Fork.xcconfig")"
fi
target_bundle_id="${target_bundle_id//[[:space:]]/}"

if [[ -z "$target_bundle_id" ]]; then
  echo "import-stock-settings: no target bundle identifier" >&2
  exit 1
fi
if [[ "$source_bundle_id" == "$target_bundle_id" ]]; then
  echo "import-stock-settings: source and target are both $source_bundle_id" >&2
  exit 64
fi

support_root="$HOME/Library/Application Support"
source_support="$support_root/$source_bundle_id"
target_support="$support_root/$target_bundle_id"
backup_dir="$target_support/import-backup-$(date +%Y%m%d-%H%M%S)"
# Settings and records worth carrying across; plugins, bin and watch_later are not.
items=(input_conf history.plist)
# Updater state has no meaning in an app built without an updater.
updater_keys=(SUFeedURL SUPublicEDKey SUPublicDSAKeyFile SUEnableAutomaticChecks SUAutomaticallyUpdate
  SUHasLaunchedBefore SUSkippedVersion SUSkippedMajorVersion SULastCheckTime SUUpdateGroupIdentifier
  SUSendProfileInfo)

run() {
  if $dry_run; then
    echo "would run: $*"
  else
    "$@"
  fi
}

if [[ ! -d "$source_support" && ! -f "$HOME/Library/Preferences/$source_bundle_id.plist" ]]; then
  echo "import-stock-settings: $source_bundle_id has never run, nothing to import" >&2
  exit 1
fi

# A running app writes its own preferences and history over the imported ones when it quits.
if ! $dry_run && command -v lsappinfo >/dev/null &&
  [[ -n "$(lsappinfo find bundleID="$target_bundle_id")" ]]; then
  echo "import-stock-settings: $target_bundle_id is running; quit it first" >&2
  exit 1
fi

echo "import-stock-settings: $source_bundle_id -> $target_bundle_id"

run mkdir -p "$target_support"

for item in "${items[@]}"; do
  if [[ ! -e "$source_support/$item" ]]; then
    echo "import-stock-settings: no $item to copy"
    continue
  fi
  if [[ -e "$target_support/$item" ]]; then
    run mkdir -p "$backup_dir"
    run mv "$target_support/$item" "$backup_dir/$item"
  fi
  run ditto "$source_support/$item" "$target_support/$item"
  echo "import-stock-settings: copied $item"
done

scratch_dir="$(mktemp -d)"
trap 'rm -rf "$scratch_dir"' EXIT
exported_prefs="$scratch_dir/preferences.plist"

if defaults export "$source_bundle_id" "$exported_prefs" 2>/dev/null; then
  for key in "${updater_keys[@]}"; do
    /usr/libexec/PlistBuddy -c "Delete :$key" "$exported_prefs" >/dev/null 2>&1 || true
  done
  if defaults read "$target_bundle_id" >/dev/null 2>&1; then
    run mkdir -p "$backup_dir"
    run defaults export "$target_bundle_id" "$backup_dir/preferences.plist"
  fi
  run defaults import "$target_bundle_id" "$exported_prefs"
  echo "import-stock-settings: copied preferences"
else
  echo "import-stock-settings: no preferences for $source_bundle_id"
fi

if [[ -d "$backup_dir" ]]; then
  echo "import-stock-settings: previous settings kept in $backup_dir"
fi
