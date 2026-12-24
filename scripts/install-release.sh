#!/bin/bash
# Installs a built IINA Metal bundle into /Applications, safely and repeatably.
#
#   scripts/install-release.sh                       install the Release build from this checkout
#   scripts/install-release.sh --app /path/to.app    install that bundle
#   scripts/install-release.sh --destination <dir>   install somewhere else (a rehearsal)
#   scripts/install-release.sh --force               install a build that is not a Release build, or has no youtube-dl
#
# It refuses to install a bundle whose seal does not hold, and refuses to touch a copy that is
# running. An existing installation is set aside only while the new copy goes in; once the new copy
# is in place and its seal verifies, the old one is unregistered from Launch Services and put in the
# Trash (never deleted), so no old copy stays in /Applications or in a backup folder. If the install
# fails, the old copy is put back. If the Trash move fails, the script says where the old copy is and
# still exits 0. A second run with the same bundle changes nothing.
#
# Exit status: 0 installed or already installed, 1 refused, 2 usage.

set -uo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
app=""
destination="/Applications"
force=0
name="IINA Metal.app"

usage() {
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
  --app)
    [[ $# -ge 2 ]] || usage
    app="$2"
    shift 2
    ;;
  --destination)
    [[ $# -ge 2 ]] || usage
    destination="$2"
    shift 2
    ;;
  --force)
    force=1
    shift
    ;;
  -h | --help) usage ;;
  *)
    echo "install-release: unknown argument $1" >&2
    usage
    ;;
  esac
done

say() { printf '%s\n' "$*"; }
refuse() {
  printf 'install-release: %s\n' "$*" >&2
  exit 1
}

if [[ -z "$app" ]]; then
  # The two derived-data locations this repository's own instructions use: .build from the README's
  # build step, build/DD from docs/RELEASE.md.
  for candidate in "$repo_root/.build" "$repo_root/build/DD"; do
    if [[ -d "$candidate/Build/Products/Release/$name" ]]; then
      app="$candidate/Build/Products/Release/$name"
      break
    fi
  done
  app="${app:-$repo_root/.build/Build/Products/Release/$name}"
fi

[[ -d "$app" ]] || refuse "no bundle at $app (build one, or pass --app)"
[[ -f "$app/Contents/Info.plist" ]] || refuse "$app is not an app bundle"

bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist" 2>/dev/null)"
[[ "$bundle_id" == "io.github.marspater.iina-metal" ]] ||
  refuse "$app is $bundle_id, not io.github.marspater.iina-metal"

configuration="$(/usr/libexec/PlistBuddy -c "Print :$bundle_id.build.configuration" "$app/Contents/Info.plist" 2>/dev/null)"
if [[ -n "$configuration" && "$configuration" != "Release" && "$force" != "1" ]]; then
  refuse "$app is a $configuration build; pass --force to install it anyway"
fi

if [[ ! -x "$app/Contents/MacOS/youtube-dl" && "$force" != "1" ]]; then
  refuse "$app carries no youtube-dl, so it cannot play from video sites; pass --force to install it anyway"
fi

# The seal is the point of the step: an ad-hoc bundle whose signature does not verify is one that
# Gatekeeper will argue with, and installing it hides the argument until launch.
if ! seal="$(codesign --verify --deep --strict "$app" 2>&1)"; then
  refuse "$app does not verify: ${seal:-codesign failed with no output}"
fi
say "seal:   verified (codesign --verify --deep --strict)"

target="$destination/$name"

# A running copy holds the old bundle open; replacing it underneath is how you get a broken install
# that looks fine until the next launch.
refuse_if_running() {
  local running
  running="$(ps -axww -o pid=,command= | grep -F "$target/Contents/MacOS/" | grep -v grep | head -3)"
  if [[ -n "$running" ]]; then
    say "install-release: this copy is running:" >&2
    say "$running" >&2
    refuse "quit it before installing over it"
  fi
}
refuse_if_running
say "running: none"

mkdir -p "$destination" || refuse "cannot create $destination"

# Identical bundle already in place: nothing to do, and no backup to make.
if [[ -d "$target" ]]; then
  if diff -rq "$app" "$target" > /dev/null 2>&1; then
    say "install: already installed at $target, nothing changed"
    printf '\nidentity:\n'
    codesign -dvvv "$target" 2>&1 | sed -n '1,6p'
    exit 0
  fi
fi

# Copy under a temporary name and check it before the installed copy is touched, so whatever stops this
# script in the long part leaves the old app in place.
staging="$destination/.$name.installing.$$"
trap 'rm -rf "$staging"' EXIT
trap 'exit 1' INT TERM HUP
rm -rf "$staging"
ditto "$app" "$staging" || refuse "copying $app into $destination failed"
codesign --verify --deep --strict "$staging" 2>/dev/null ||
  refuse "the copy at $staging does not verify; nothing was installed"
refuse_if_running  # it may have been opened during the copy

if [[ -d "$target" ]]; then
  # A hidden name beside the target keeps the move on one volume; it only lives until the install ends.
  backup="$destination/.$name.previous.$$"
  say "aside:  moving the installed copy to $backup while the new one goes in"
  # Nothing may stop the script between the two moves.
  trap '' INT TERM HUP
  mv "$target" "$backup" || refuse "could not move the installed copy aside"
else
  say "aside:  no installed copy to move"
fi
if ! mv "$staging" "$target"; then
  if [[ -d "${backup:-}" ]]; then
    mv "$backup" "$target" || say "install-release: could not put $backup back; it is on disk" >&2
  fi
  refuse "could not move the copy into place"
fi

say "install: $app -> $target"

# The new copy is in place; the old one is no longer needed. Verify the seal of what was installed
# before letting the old copy go.
if [[ -d "${backup:-}" ]]; then
  if ! codesign --verify --deep --strict "$target" 2>/dev/null; then
    rm -rf "$target"
    mv "$backup" "$target" || say "install-release: could not put $backup back; it is on disk" >&2
    refuse "the installed copy does not verify; the previous install was put back"
  fi
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$backup" > /dev/null 2>&1 || true
  if /usr/bin/trash "$backup" > /dev/null 2>&1; then
    say "old:    the previous copy is in the Trash"
  else
    say "old:    could not move the previous copy to the Trash; it is at $backup"
  fi
fi
printf '\nidentity:\n'
codesign -dvvv "$target" 2>&1 | sed -n '1,6p'
printf '\nnext: quit any copy, then launch %s\n' "$target"
exit 0
