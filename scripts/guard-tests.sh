#!/bin/bash
# Exercises the two guarded copy phases from iina.xcodeproj/project.pbxproj outside Xcode.
#
# For each phase: decode the shellScript from the project file, then run it with the build settings
# Xcode would supply, against a throwaway SRCROOT tree and a throwaway products directory.
#
#   scripts/guard-tests.sh
#
# Exit 0 when every case behaves as the suites expect.

set -uo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

failures=0

pass() { printf 'PASS  %s\n' "$1"; }
fail() {
  failures=$((failures + 1))
  printf 'FAIL  %s\n' "$1"
  [[ -n "${2:-}" ]] && printf '      %s\n' "$2"
}

# Decode one phase's shellScript into $scratch/<name>.sh.
decode_phase() {
  local id="$1" name="$2"
  node -e '
    const fs = require("node:fs");
    const project = fs.readFileSync(process.argv[1], "utf8");
    const id = process.argv[2];
    const header = new RegExp("\\n\\t\\t" + id + " /\\* [^*]+ \\*/ = \\{\\n\\t\\t\\tisa = PBXShellScriptBuildPhase;");
    const found = header.exec(project);
    if (!found) throw new Error("no phase " + id);
    const end = project.indexOf("\n\t\t};", found.index);
    const block = project.slice(found.index, end);
    const at = block.indexOf("shellScript = \"");
    if (at < 0) throw new Error("no shellScript in phase " + id);
    let i = at + "shellScript = \"".length;
    let out = "";
    while (i < block.length) {
      const ch = block[i];
      if (ch === "\\") { out += block[i + 1] === "n" ? "\n" : block[i + 1]; i += 2; continue; }
      if (ch === "\"") break;
      out += ch;
      i += 1;
    }
    fs.writeFileSync(process.argv[3], out);
  ' "$repo_root/iina.xcodeproj/project.pbxproj" "$id" "$scratch/$name.sh"
}

decode_phase A5E71A002F1E4C0000A1B2C3 bundle-deps || exit 1
decode_phase E3E720A12CD7073D003470BF copy-plugins || exit 1

# SRCROOT, BUILT_PRODUCTS_DIR, TARGET_BUILD_DIR and the three folder names are everything the phases
# read, so a throwaway tree stands in for an Xcode build.
run_phase() {
  local phase="$1" srcroot="$2" products="$3"
  SRCROOT="$srcroot" \
    BUILT_PRODUCTS_DIR="$products" \
    TARGET_BUILD_DIR="$products" \
    FRAMEWORKS_FOLDER_PATH="IINA Metal.app/Contents/Frameworks" \
    EXECUTABLE_FOLDER_PATH="IINA Metal.app/Contents/MacOS" \
    UNLOCALIZED_RESOURCES_FOLDER_PATH="IINA Metal.app/Contents/Resources" \
    /bin/bash "$scratch/$phase.sh"
}

# --- the ICD manifest ------------------------------------------------------

mkdir -p "$scratch/root-a"
products="$scratch/products-a"
if run_phase bundle-deps "$scratch/root-a" "$products" > "$scratch/a.log" 2>&1; then
  fail "a build without deps/vulkan fails" "the phase exited 0"
elif grep -q 'deps/vulkan is missing' "$scratch/a.log"; then
  pass "a build without deps/vulkan fails: $(grep -m1 'error:' "$scratch/a.log")"
else
  fail "a build without deps/vulkan fails with the ICD message" "$(tail -2 "$scratch/a.log")"
fi

# deps/vulkan present but holding no manifest is the same defect one level down.
mkdir -p "$scratch/root-b/deps/vulkan/icd.d"
products="$scratch/products-b"
if run_phase bundle-deps "$scratch/root-b" "$products" > "$scratch/b.log" 2>&1; then
  fail "a build whose deps/vulkan holds no manifest fails" "the phase exited 0"
elif grep -q 'carries no ICD manifest' "$scratch/b.log"; then
  pass "a build whose deps/vulkan holds no manifest fails"
else
  fail "a build whose deps/vulkan holds no manifest fails with the manifest message" "$(tail -2 "$scratch/b.log")"
fi

# --- the dylibs ------------------------------------------------------------

mkdir -p "$scratch/root-c/deps/vulkan/icd.d" "$scratch/root-c/deps/lib"
printf '{"ICD":{"library_path":"../Frameworks/libdriver.dylib"}}\n' > "$scratch/root-c/deps/vulkan/icd.d/manifest.json"
printf 'driver-bytes\n' > "$scratch/root-c/deps/lib/libdriver.dylib"

products="$scratch/products-c"
if run_phase bundle-deps "$scratch/root-c" "$products" > "$scratch/c.log" 2>&1; then
  pass "a build with the drop bundles the manifest"
else
  fail "a build with the drop bundles the manifest" "$(tail -3 "$scratch/c.log")"
fi

resources="$products/IINA Metal.app/Contents/Resources"
frameworks="$products/IINA Metal.app/Contents/Frameworks"
if [[ -f "$resources/vulkan/icd.d/manifest.json" ]]; then
  pass "the manifest lands in Contents/Resources/vulkan"
else
  fail "the manifest lands in Contents/Resources/vulkan"
fi
if [[ -f "$frameworks/libdriver.dylib" ]]; then
  pass "the driver dylib lands in Contents/Frameworks"
else
  fail "the driver dylib lands in Contents/Frameworks"
fi

# A stale copy in the bundle has to be replaced: this is the defect cmp -s closes.
printf 'stale-bytes\n' > "$frameworks/libdriver.dylib"
if run_phase bundle-deps "$scratch/root-c" "$products" > "$scratch/d.log" 2>&1 &&
  cmp -s "$scratch/root-c/deps/lib/libdriver.dylib" "$frameworks/libdriver.dylib"; then
  pass "a stale bundled dylib is refreshed"
else
  fail "a stale bundled dylib is refreshed" "$(tail -2 "$scratch/d.log")"
fi

# An identical copy is left alone: same inode and mtime, and nothing is reported as bundled.
before="$(stat -f '%i %m' "$frameworks/libdriver.dylib")"
sleep 1
run_phase bundle-deps "$scratch/root-c" "$products" > "$scratch/e.log" 2>&1
after="$(stat -f '%i %m' "$frameworks/libdriver.dylib")"
if [[ "$before" == "$after" ]] && ! grep -q 'Bundled libdriver.dylib' "$scratch/e.log"; then
  pass "an identical bundled dylib is not copied again"
else
  fail "an identical bundled dylib is not copied again" "before $before, after $after"
fi

# A fresh worktree links deps instead of owning it, and find does not descend a symlinked starting
# point, so a count taken with a plain find reads zero on every lane's tree.
mkdir -p "$scratch/root-d"
ln -s "$scratch/root-c/deps" "$scratch/root-d/deps"
products="$scratch/products-d"
if run_phase bundle-deps "$scratch/root-d" "$products" > "$scratch/symlink.log" 2>&1 &&
  [[ -f "$products/IINA Metal.app/Contents/Resources/vulkan/icd.d/manifest.json" ]]; then
  pass "a deps tree reached through a symlink is bundled"
else
  fail "a deps tree reached through a symlink is bundled" "$(tail -2 "$scratch/symlink.log")"
fi

# --- the default plugins ---------------------------------------------------

mkdir -p "$scratch/root-f"
products="$scratch/products-f"
if run_phase copy-plugins "$scratch/root-f" "$products" > "$scratch/f.log" 2>&1; then
  fail "a build without deps/plugins fails" "the phase exited 0"
elif grep -q 'deps/plugins/ is missing' "$scratch/f.log"; then
  pass "a build without deps/plugins fails: $(grep -m1 'error:' "$scratch/f.log")"
else
  fail "a build without deps/plugins fails with the plugin message" "$(tail -2 "$scratch/f.log")"
fi

mkdir -p "$scratch/root-g/deps/plugins"
products="$scratch/products-g"
if run_phase copy-plugins "$scratch/root-g" "$products" > "$scratch/g.log" 2>&1; then
  fail "a build whose deps/plugins holds no package fails" "the phase exited 0"
elif grep -q 'holds no plugin package' "$scratch/g.log"; then
  pass "a build whose deps/plugins holds no package fails"
else
  fail "a build whose deps/plugins holds no package fails" "$(tail -2 "$scratch/g.log")"
fi

printf 'package\n' > "$scratch/root-g/deps/plugins/io.example.plugin.iinaplgz"
if run_phase copy-plugins "$scratch/root-g" "$products" > "$scratch/h.log" 2>&1 &&
  [[ -f "$products/IINA Metal.app/Contents/Resources/plugins/io.example.plugin.iinaplgz" ]]; then
  pass "a build with the drop copies the packages into Contents/Resources/plugins"
else
  fail "a build with the drop copies the packages into Contents/Resources/plugins" "$(tail -3 "$scratch/h.log")"
fi

# --- the libplacebo symbol check -------------------------------------------

# verify.sh --check-pl compares the _pl_ imports of a libmpv with the exports of a libplacebo. Two
# stand-in libplacebos export the versioned entry point; the stand-in libmpv imports it as _400.
mkdir -p "$scratch/pl"
printf 'int pl_log_create_418(void) { return 0; }\n' > "$scratch/pl/placebo.c"
printf 'int pl_log_create_400(void);\nint f(void) { return pl_log_create_400(); }\n' > "$scratch/pl/old.c"
printf 'int pl_log_create_418(void);\nint f(void) { return pl_log_create_418(); }\n' > "$scratch/pl/new.c"
if clang -dynamiclib -undefined dynamic_lookup -o "$scratch/pl/libplacebo.dylib" "$scratch/pl/placebo.c" 2> "$scratch/pl/cc.log" &&
  clang -dynamiclib -undefined dynamic_lookup -o "$scratch/pl/old.dylib" "$scratch/pl/old.c" 2>> "$scratch/pl/cc.log" &&
  clang -dynamiclib -undefined dynamic_lookup -o "$scratch/pl/new.dylib" "$scratch/pl/new.c" 2>> "$scratch/pl/cc.log"; then
  if "$repo_root/scripts/verify.sh" --check-pl "$scratch/pl/old.dylib" "$scratch/pl/libplacebo.dylib" > "$scratch/pl/old.log" 2>&1; then
    fail "a libmpv importing _pl_log_create_400 fails the libplacebo check" "it passed"
  elif grep -q '^_pl_log_create_400$' "$scratch/pl/old.log"; then
    pass "a libmpv importing _pl_log_create_400 fails the libplacebo check"
  else
    fail "a libmpv importing _pl_log_create_400 fails the libplacebo check" "$(head -2 "$scratch/pl/old.log")"
  fi
  if "$repo_root/scripts/verify.sh" --check-pl "$scratch/pl/new.dylib" "$scratch/pl/libplacebo.dylib" > /dev/null 2>&1; then
    pass "a libmpv importing _pl_log_create_418 passes the libplacebo check"
  else
    fail "a libmpv importing _pl_log_create_418 passes the libplacebo check"
  fi
  # An image nm cannot read has no imports to compare; that is a failure, not a clean pass.
  printf 'not a library\n' > "$scratch/pl/garbage.dylib"
  if "$repo_root/scripts/verify.sh" --check-pl "$scratch/pl/garbage.dylib" "$scratch/pl/libplacebo.dylib" > /dev/null 2>&1; then
    fail "an unreadable libmpv fails the libplacebo check" "it passed"
  else
    pass "an unreadable libmpv fails the libplacebo check"
  fi
  if "$repo_root/scripts/verify.sh" --check-pl "$scratch/pl/new.dylib" "$scratch/pl/missing.dylib" > /dev/null 2>&1; then
    fail "a missing libplacebo fails the libplacebo check" "it passed"
  else
    pass "a missing libplacebo fails the libplacebo check"
  fi
else
  fail "the libplacebo check has stand-in libraries to run against" "$(head -2 "$scratch/pl/cc.log")"
fi

printf '\nguard-tests: %d failed\n' "$failures"
[[ "$failures" -eq 0 ]]
