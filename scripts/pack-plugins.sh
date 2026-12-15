#!/bin/bash
# Packs each plugin under bundled-plugins/ into deps/plugins/<identifier>.iinaplgz.
#
# Every directory that holds an Info.json is one plugin. Its whole tree is archived, shaders
# included; directories without an Info.json, such as a shared shader collection, are skipped.
# The app installs the archives found in Contents/Resources/plugins on first run.

set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
source_root="${PLUGIN_SOURCE_DIR:-$repo_root/bundled-plugins}"
output_dir="${1:-$repo_root/deps/plugins}"

if [[ ! -d "$source_root" ]]; then
  echo "pack-plugins: no $source_root, nothing to pack"
  exit 0
fi

mkdir -p "$output_dir"
packed=0

for plugin_dir in "$source_root"/*/; do
  plugin_dir="${plugin_dir%/}"
  [[ -d "$plugin_dir" ]] || continue

  info="$plugin_dir/Info.json"

  # bundled-plugins/shaders is the shared shader store, not a plugin: each plugin carries its own copy
  # of the shaders it uses. An Info.json in there means the tree is wrong, so stop rather than pack it.
  if [[ "$(basename "$plugin_dir")" == "shaders" ]]; then
    if [[ -f "$info" ]]; then
      echo "pack-plugins: $plugin_dir holds an Info.json; bundled-plugins/shaders is the shared shader store and must not be packed" >&2
      exit 1
    fi
    echo "pack-plugins: skipping shaders, the shared shader store"
    continue
  fi

  if [[ ! -f "$info" ]]; then
    echo "pack-plugins: skipping $(basename "$plugin_dir"), no Info.json"
    continue
  fi

  if ! identifier="$(plutil -extract identifier raw -o - "$info")"; then
    echo "pack-plugins: $info has no identifier" >&2
    exit 1
  fi
  version="$(plutil -extract version raw -o - "$info" 2>/dev/null || true)"

  # The build runs this script on every build, so an archive whose contents have not changed is
  # left alone: same bytes, same timestamp, and the copy into Contents/Resources/plugins is skipped.
  # What goes into the archive is part of the fingerprint, so a change to the packing rules repacks a
  # plugin whose files did not change.
  archive="$output_dir/$identifier.iinaplgz"
  stamp="$output_dir/.$identifier.fingerprint"
  rules="$(shasum -a 256 "$0" | cut -d ' ' -f 1)"
  fingerprint="$rules-$(cd "$plugin_dir" && find . -type f ! -name '.DS_Store' -print0 | sort -z |
    xargs -0 shasum -a 256 | shasum -a 256 | cut -d ' ' -f 1)"
  if [[ -f "$archive" && -f "$stamp" && "$(cat "$stamp")" == "$fingerprint" ]]; then
    echo "pack-plugins: $identifier ${version:-unknown} unchanged"
    continue
  fi

  rm -f "$archive"
  # An archive is installed into the user's plugin library, so only what the plugin loads at runtime
  # goes in: Info.json, its entry and modules, its UI pages, its shaders and its licence. Its tests
  # and dev tooling stay in the repository.
  (cd "$plugin_dir" && zip -qr -X "$archive" . \
    -x '.DS_Store' -x '*/.*' -x 'test/*' -x 'tools/*' -x 'package.json' -x 'jsconfig.json')
  printf '%s\n' "$fingerprint" >"$stamp"
  echo "pack-plugins: $identifier ${version:-unknown} -> ${archive#"$repo_root"/}"
  packed=$((packed + 1))
done

echo "pack-plugins: packed $packed plugin(s) into ${output_dir#"$repo_root"/}"
