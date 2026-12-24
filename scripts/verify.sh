#!/bin/bash
# Acceptance gate for the fork that needs no player. It reads the sources, and it also runs
# test/run.js, whose suites compile and run parts of the app where swiftc exists.
#
# Everything in the plan's acceptance matrix that can be checked without a player: the repo-level
# suites, the source and linkage bans, and the bundle layout of a built app. The rows that need a
# window and an mpv IPC socket are scripts/hdr-check.sh; the player rows that need a person are in
# docs/gate-results.md.
#
#   scripts/verify.sh                       gate a built app from .build
#   scripts/verify.sh --app /path/to.app    gate that bundle
#   scripts/verify.sh --build-log build.log also check the build's deprecation count
#   scripts/verify.sh --source-only         skip the bundle checks (no build available)
#
# Exit status is 0 only when every check passes.

set -uo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
app=""
build_log=""
source_only=false
# The crew rule sets the hard ceiling at 10 deprecation lines; the fork measures 2 lines / 1 site
# (LegacyMigration.swift:63), which is the baseline this gate reports a rise against. Both are
# overridable so a deliberate move can be gated without editing the script.
deprecation_ceiling="${DEPRECATION_CEILING:-10}"
deprecation_baseline="${DEPRECATION_BASELINE:-2}"

usage() {
  cat <<'EOF'
usage: scripts/verify.sh [options]

  --app <path>        the .app to gate (default: .build/Build/Products/Debug/IINA Metal.app)
  --build-log <file>  count the deprecation warnings in this xcodebuild log
  --source-only       skip the checks that need a built bundle
  --check-pl <libmpv> <libplacebo>
                      print the _pl_* symbols libmpv imports that libplacebo does not export;
                      exit 1 if there are any
  -h, --help          this text
EOF
}

# The _pl_* symbols <image> imports that <libplacebo> does not export. libplacebo versions every
# entry point (_pl_log_create_418), so a libmpv built against another API version loads but
# crashes at the first call that is missing.
# Returns 2 when nm cannot read either image: an unreadable library has no imports to compare, and
# that must not read as "nothing unresolved".
unresolved_pl() {
  local imports exports
  imports="$(nm -u "$1" 2>&1)" || { printf 'nm failed on %s: %s\n' "$1" "$imports" >&2; return 2; }
  exports="$(nm -gU "$2" 2>&1)" || { printf 'nm failed on %s: %s\n' "$2" "$exports" >&2; return 2; }
  comm -23 <(awk '/^_pl_/{print $1}' <<<"$imports" | sort -u) \
    <(awk '$3 ~ /^_pl_/{print $3}' <<<"$exports" | sort -u)
}

while [[ $# -gt 0 ]]; do
  case "$1" in
  --app)
    app="$2"
    shift 2
    ;;
  --build-log)
    build_log="$2"
    shift 2
    ;;
  --source-only)
    source_only=true
    shift
    ;;
  --check-pl)
    missing_pl="$(unresolved_pl "$2" "$3")" || exit 2
    [[ -z "$missing_pl" ]] || printf '%s\n' "$missing_pl"
    [[ -z "$missing_pl" ]]
    exit
    ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    echo "verify: unknown argument $1" >&2
    usage >&2
    exit 2
    ;;
  esac
done

passed=0
failed=0

pass() {
  passed=$((passed + 1))
  printf 'PASS  %s\n' "$1"
}

fail() {
  failed=$((failed + 1))
  printf 'FAIL  %s\n' "$1"
  [[ -n "${2:-}" ]] && printf '      %s\n' "$2"
}

note() {
  printf 'NOTE  %s\n' "$1"
}

section() {
  printf '\n== %s\n' "$1"
}

# ---------------------------------------------------------------------------
# The source
# ---------------------------------------------------------------------------

section "source"

banned='OpenGL|CGL|CVDisplayLink|CoreDisplay_'
hits="$(grep -rnIE "$banned" "$repo_root/iina" 2>/dev/null)"
if [[ -z "$hits" ]]; then
  pass "no OpenGL, CGL, CVDisplayLink or CoreDisplay call remains in iina/"
else
  fail "no OpenGL, CGL, CVDisplayLink or CoreDisplay call remains in iina/" "$(printf '%s\n' "$hits" | head -5)"
fi

linked="$(grep -nE 'CoreDisplay\.framework|OpenGL\.framework' "$repo_root/iina.xcodeproj/project.pbxproj" 2>/dev/null)"
if [[ -z "$linked" ]]; then
  pass "the project links neither CoreDisplay.framework nor OpenGL.framework"
else
  fail "the project links neither CoreDisplay.framework nor OpenGL.framework" "$(printf '%s\n' "$linked" | head -5)"
fi

for plugin in upscaler vr360; do
  if [[ -f "$repo_root/bundled-plugins/$plugin/Info.json" ]]; then
    identifier="$(plutil -extract identifier raw -o - "$repo_root/bundled-plugins/$plugin/Info.json" 2>/dev/null)"
    if [[ -n "$identifier" ]]; then
      pass "bundled-plugins/$plugin is a packable plugin ($identifier)"
    else
      fail "bundled-plugins/$plugin is a packable plugin" "Info.json carries no identifier"
    fi
  else
    fail "bundled-plugins/$plugin is a packable plugin" "no bundled-plugins/$plugin/Info.json"
  fi
done

section "suites"

suite_app="${app:-$repo_root/.build/Build/Products/Debug/IINA Metal.app}"
suite_log="/tmp/verify-suites.$$"
suite_ok=0
# The suites that inspect a built bundle read IINA_APP; without it they skip and the run looks clean
# while those checks never happened. The two cases are spelled out rather than passed through an
# array, because an empty "${array[@]}" aborts the command under `set -u` in the bash macOS ships.
if [[ -d "$suite_app" ]]; then
  (cd "$repo_root" && IINA_APP="$suite_app" node test/run.js > "$suite_log" 2>&1) || suite_ok=1
else
  (cd "$repo_root" && node test/run.js > "$suite_log" 2>&1) || suite_ok=1
fi

if [[ "$suite_ok" -eq 0 ]]; then
  pass "node test/run.js"
else
  fail "node test/run.js" "$(grep -E '^test/run.js:' "$suite_log" | tail -1)"
fi
tail -1 "$suite_log" | sed 's/^/      /'
rm -f "$suite_log"

if [[ -n "$build_log" ]]; then
  section "build log"

  if [[ ! -f "$build_log" ]]; then
    fail "the build log can be read" "no $build_log"
  else
    deprecations="$(grep -cE 'warning:.*deprecat' "$build_log")"
    sites="$(grep -oE '[A-Za-z]+\.[a-z]+:[0-9]+:.*warning:.*deprecat' "$build_log" | sed -E 's/:.*//' | sort -u | wc -l | tr -d ' ')"
    if [[ "$deprecations" -gt "$deprecation_ceiling" ]]; then
      fail "deprecation warnings: $deprecations lines, above the crew ceiling of $deprecation_ceiling" "grep -cE 'warning:.*deprecat' $build_log"
    else
      pass "deprecation warnings: $deprecations lines, at or below the crew ceiling of $deprecation_ceiling"
    fi
    if [[ "$deprecations" -gt "$deprecation_baseline" ]]; then
      note "$deprecations lines is above the fork baseline of $deprecation_baseline; $sites source files carry one"
    else
      note "$deprecations lines / $sites source files, the fork baseline"
    fi
  fi
else
  # A check that cannot run says so: a gate that skips a row in silence reads as a pass.
  note "the deprecation ceiling was not checked (pass --build-log <xcodebuild log>); it is $deprecation_ceiling lines"
fi

section "scripts"

for script in pack-plugins import-stock-settings hdr-check lock; do
  if [[ -x "$repo_root/scripts/$script.sh" ]] && bash -n "$repo_root/scripts/$script.sh"; then
    pass "scripts/$script.sh is executable and parses"
  else
    fail "scripts/$script.sh is executable and parses"
  fi
done

# The stock-settings import, exercised the way it is meant to be used: its target comes from
# Configs/Fork.xcconfig, and it refuses a source domain that never ran rather than half-copying one.
if "$repo_root/scripts/import-stock-settings.sh" --help > /dev/null 2>&1; then
  pass "import-stock-settings.sh prints its usage"
else
  fail "import-stock-settings.sh prints its usage"
fi

target_bundle_id="$(sed -n 's/^FORK_APP_BUNDLE_ID[[:space:]]*=[[:space:]]*//p' "$repo_root/Configs/Fork.xcconfig")"
target_bundle_id="${target_bundle_id//[[:space:]]/}"
# The script refuses a stock IINA that never ran, so the row brings its own: HOME points at a
# throwaway folder holding an empty stock support directory. --dry-run writes nothing.
fixture_home="$(mktemp -d)"
mkdir -p "$fixture_home/Library/Application Support/com.colliderli.iina"
plan="$(HOME="$fixture_home" "$repo_root/scripts/import-stock-settings.sh" --dry-run 2>&1)"
rm -rf "$fixture_home"
if [[ -n "$target_bundle_id" ]] && grep -q " -> $target_bundle_id" <<<"$plan"; then
  pass "import-stock-settings.sh imports into $target_bundle_id from Configs/Fork.xcconfig"
else
  fail "import-stock-settings.sh imports into $target_bundle_id from Configs/Fork.xcconfig" "$(head -2 <<<"$plan")"
fi

if output="$("$repo_root/scripts/import-stock-settings.sh" --source io.github.marspater.iina-metal.gate \
  --dry-run 2>&1)"; then
  fail "import-stock-settings.sh refuses a source domain that never ran" "it reported success"
elif grep -q 'nothing to import' <<<"$output"; then
  pass "import-stock-settings.sh refuses a source domain that never ran"
else
  fail "import-stock-settings.sh refuses a source domain that never ran" "$output"
fi

# pack-plugins.sh into a throwaway directory: every plugin directory carrying an Info.json has to
# come out as one package, and the shared shader store must stay out of the drop.
packed_dir="$(mktemp -d)"
expected_plugins="$(find "$repo_root/bundled-plugins" -mindepth 2 -maxdepth 2 -name Info.json | wc -l | tr -d ' ')"
if "$repo_root/scripts/pack-plugins.sh" "$packed_dir" > /dev/null 2>&1; then
  packed_plugins="$(find "$packed_dir" -name '*.iinaplgz' | wc -l | tr -d ' ')"
  if [[ "$packed_plugins" -eq "$expected_plugins" && "$packed_plugins" -ge 2 ]]; then
    pass "pack-plugins.sh packs $packed_plugins plugins, one per plugin directory"
  else
    fail "pack-plugins.sh packs $packed_plugins plugins, one per plugin directory" "$expected_plugins plugin directories"
  fi
else
  fail "pack-plugins.sh runs" "$("$repo_root/scripts/pack-plugins.sh" "$packed_dir" 2>&1 | tail -2)"
fi
rm -rf "$packed_dir"

# ---------------------------------------------------------------------------
# The bundle
# ---------------------------------------------------------------------------

if [[ "$source_only" == true ]]; then
  note "the bundle checks did not run (--source-only)"
else
  section "bundle"

  if [[ -z "$app" ]]; then
    app="$repo_root/.build/Build/Products/Debug/IINA Metal.app"
  fi

  if [[ ! -d "$app" ]]; then
    fail "the bundle can be read" "no $app; build one or pass --app"
  else
    executable="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist" 2>/dev/null)"
    binary="$app/Contents/MacOS/$executable"
    if [[ ! -f "$binary" ]]; then
      fail "the bundle has an executable" "no $binary"
    else
      # A Debug build keeps the code in a companion dylib and a Release build in the executable
      # itself, so the ban covers every Mach-O the bundle runs, not only the launcher.
      offenders=""
      for image in "$app/Contents/MacOS/"*; do
        [[ -f "$image" ]] || continue
        file -b "$image" | grep -q 'Mach-O' || continue
        if otool -L "$image" | grep -qE '/OpenGL\.framework|/CoreDisplay\.framework'; then
          offenders="$offenders $(basename "$image")"
        fi
      done
      if [[ -z "$offenders" ]]; then
        pass "no Mach-O image in the bundle links OpenGL or CoreDisplay"
      else
        fail "no Mach-O image in the bundle links OpenGL or CoreDisplay" "linked in:$offenders"
      fi
    fi

    # A gate over an empty directory would pass with nothing to look at, which reads as a clean
    # bundle rather than as a bundle that carries no libraries at all.
    dylibs=0
    for dylib in "$app/Contents/Frameworks/"*.dylib; do
      [[ -e "$dylib" ]] || continue
      dylibs=$((dylibs + 1))
    done
    if [[ "$dylibs" -eq 0 ]]; then
      fail "the bundle carries the dependency libraries" "no *.dylib in Contents/Frameworks"
    fi

    offenders=""
    for dylib in "$app/Contents/Frameworks/"*.dylib; do
      [[ -e "$dylib" ]] || continue
      if otool -L "$dylib" | grep -qE '/OpenGL\.framework|/CoreDisplay\.framework'; then
        offenders="$offenders $(basename "$dylib")"
      fi
    done
    if [[ -z "$offenders" ]]; then
      pass "no bundled dylib links OpenGL or CoreDisplay"
    else
      fail "no bundled dylib links OpenGL or CoreDisplay" "linked in:$offenders"
    fi

    bundled_mpv="$app/Contents/Frameworks/libmpv.2.dylib"
    # The one libmpv links, not just any: an old one can be left beside it.
    linked_placebo="$(otool -L "$bundled_mpv" 2>/dev/null | sed -n 's|^[[:space:]]*@rpath/\(libplacebo\.[0-9]*\.dylib\) .*|\1|p' | head -1)"
    bundled_placebo="$app/Contents/Frameworks/$linked_placebo"
    [[ -n "$linked_placebo" && -f "$bundled_placebo" ]] || bundled_placebo=""
    placebo_count="$(ls "$app/Contents/Frameworks/"libplacebo.*.dylib 2>/dev/null | wc -l | tr -d ' ')"
    if [[ "$placebo_count" != "1" ]]; then
      fail "the bundle carries one libplacebo" "it has $placebo_count: $(cd "$app/Contents/Frameworks" && ls libplacebo.*.dylib 2>/dev/null | tr '\n' ' ')"
    fi
    if [[ -f "$bundled_mpv" && -n "$bundled_placebo" ]]; then
      if ! missing_pl="$(unresolved_pl "$bundled_mpv" "$bundled_placebo" 2>&1)"; then
        fail "every _pl_ symbol the bundled libmpv imports is exported by $(basename "$bundled_placebo")" "$missing_pl"
      elif [[ -z "$missing_pl" ]]; then
        pass "every _pl_ symbol the bundled libmpv imports is exported by $(basename "$bundled_placebo")"
      else
        fail "every _pl_ symbol the bundled libmpv imports is exported by $(basename "$bundled_placebo")" "unresolved: $(printf '%s\n' "$missing_pl" | head -3 | tr '\n' ' ')($(printf '%s\n' "$missing_pl" | wc -l | tr -d ' ') in all)"
      fi
    else
      fail "every _pl_ symbol the bundled libmpv imports is exported by the bundled libplacebo" "libmpv.2.dylib or libplacebo.*.dylib is missing from Contents/Frameworks"
    fi

    manifest="$app/Contents/Resources/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json"
    if [[ -f "$manifest" ]]; then
      pass "the bundle carries the Vulkan ICD manifest"
      library_path="$(plutil -extract ICD.library_path raw -o - "$manifest" 2>/dev/null)"
      driver="$app/Contents/Resources/vulkan/icd.d/$library_path"
      if [[ -n "$library_path" && -f "$driver" ]]; then
        pass "the manifest's library_path resolves inside the bundle ($library_path)"
      else
        fail "the manifest's library_path resolves inside the bundle" "library_path=${library_path:-unset}"
      fi
    else
      fail "the bundle carries the Vulkan ICD manifest" "no Contents/Resources/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json"
    fi

    for dylib in libvulkan.1.dylib libvulkan_kosmickrisp.dylib; do
      if [[ -f "$app/Contents/Frameworks/$dylib" ]]; then
        pass "the bundle carries $dylib"
      else
        fail "the bundle carries $dylib" "no Contents/Frameworks/$dylib"
      fi
    done

    packages=0
    for package in "$app/Contents/Resources/plugins/"*.iinaplgz; do
      [[ -e "$package" ]] || continue
      packages=$((packages + 1))
    done
    if [[ "$packages" -ge 2 ]]; then
      pass "the bundle carries $packages default plugin packages"
    else
      fail "the bundle carries the default plugin packages" "$packages found, expected at least the upscaler and vr360"
    fi

    # The first launch unpacks these from the bundle, so a package that is not a readable archive, or
    # whose Info.json carries no identifier, is a failure that no launch would report as a packaging
    # fault. Package file names are not part of the contract: upstream names them after the release.
    broken=""
    info_dir="$(mktemp -d)"
    for package in "$app/Contents/Resources/plugins/"*.iinaplgz; do
      [[ -e "$package" ]] || continue
      if unzip -p "$package" Info.json > "$info_dir/Info.json" 2>/dev/null; then
        identifier="$(plutil -extract identifier raw -o - "$info_dir/Info.json" 2>/dev/null)"
        [[ -n "$identifier" ]] || broken="$broken $(basename "$package")"
      else
        broken="$broken $(basename "$package")"
      fi
    done
    rm -rf "$info_dir"
    if [[ -z "$broken" ]]; then
      pass "every plugin package is a readable archive whose Info.json carries an identifier"
    else
      fail "every plugin package is a readable archive whose Info.json carries an identifier" "broken:$broken"
    fi

    bundled=""
    for identifier in io.github.marspater.upscaler io.github.marspater.vr360; do
      [[ -f "$app/Contents/Resources/plugins/$identifier.iinaplgz" ]] || bundled="$bundled $identifier"
    done
    if [[ -z "$bundled" ]]; then
      pass "the bundle carries the upscaler and the VR plugin"
    else
      fail "the bundle carries the upscaler and the VR plugin" "missing:$bundled"
    fi

    # A plugin archive is installed into the user's library, so its tests and dev tooling belong in the
    # repository rather than in the package the app hands the user.
    stray=""
    for package in "$app/Contents/Resources/plugins/io.github.marspater."*.iinaplgz; do
      [[ -e "$package" ]] || continue
      if unzip -l "$package" 2>/dev/null | grep -qE ' (test|tools)/| (package|jsconfig)\.json$'; then
        stray="$stray $(basename "$package")"
      fi
    done
    if [[ -z "$stray" ]]; then
      pass "the plugin packages carry no test or dev files"
    else
      fail "the plugin packages carry no test or dev files" "stray files in:$stray"
    fi

    if codesign --verify --deep --strict "$app" 2>/dev/null; then
      pass "codesign --verify --deep --strict"
    else
      fail "codesign --verify --deep --strict" "$(codesign --verify --deep --strict "$app" 2>&1 | head -2)"
    fi
  fi
fi

# ---------------------------------------------------------------------------

printf '\nverify: %d passed, %d failed\n' "$passed" "$failed"
[[ "$failed" -eq 0 ]]
