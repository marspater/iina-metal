# CI

`.github/workflows/ci.yml` runs on every push and pull request against `metal`, the fork's default
branch. It runs the part of the fork's acceptance gate that needs neither the dependency drop nor a
window, and it skips the rest by name rather than reporting a green result for work it did not do.

## The four jobs

| Job | Runs on | What it proves |
| --- | --- | --- |
| `source gate` | `ubuntu-latest` | `scripts/verify.sh --source-only`: the OpenGL, CGL, CVDisplayLink and CoreDisplay bans in `iina/`, the absence of those frameworks in `project.pbxproj`, the two bundled plugin directories, the node suites (`node test/run.js`; the ones that compile Swift skip here) and the script rows of the gate (read the counts from the script output) |
| `Swift-backed suites (macOS)` | `xcode-27` | `node test/run.js` on a Mac, so the suites that need `swiftc` or the macOS tools run. Whatever still skips is listed in the job summary. It does not depend on the source gate, and a queue for a Mac runner does not hold that gate up |
| `run on macOS 26 (needs the dependency drop)` | `macos-26` | the app built by the previous job, unpacked on a macOS 26 arm64 runner (Xcode 26.x images, macOS SDK up to 26.5): every bundled Mach-O has `minos` 26.0 or lower (`vtool -show-build`), every `Contents/Frameworks` dylib loads with `dlopen`, `iina-cli --help` runs, and the app process stays up 8 seconds. It does not prove rendering |
| `build and bundle gate (needs the dependency drop)` | `xcode-27` | the `xcodebuild` Debug build of `IINA Metal.app`, the deprecation ceiling read from that build log, and the gate's bundle rows: linkage, `Contents/Frameworks` dependencies, the Vulkan ICD manifest and its `library_path`, the plugin packages, `codesign --verify --deep --strict` |

The deployment target is 26.0 (`Configs/Fork.xcconfig`), but the code needs the macOS 27 SDK to
compile and no hosted macOS 26 image carries Xcode 27, so the build runs on `xcode-27` and the
result is run on `macos-26`. `source gate` and the macOS suites run today. `build` and `run on macOS 26` are skipped unless a dependency drop is published
for it, because this fork links its own libmpv and FFmpeg built on KosmicKrisp and a stock runner
has no way to obtain that drop or build one ([BUILD.md](BUILD.md) §2). A skipped job is visible in
the checks list as skipped; it is not a pass.

## Turning on the build job

The drop is a directory of `lib/` and `vulkan/` produced by `package.sh` in the dependency repo
([BUILD.md](BUILD.md) §2). In that repo, after `package.sh`:

```console
./archive-drop.sh
```

It checks `drop/` against its `MANIFEST.txt`, packs it into
`output/iina-metal-drop-<build date>.tar.gz` with `drop/` at the root, prints the sha256, and prints
the three commands that publish it, filled in. It runs none of them:

```console
gh release create drop-<stamp> "<archive>" -R marspater/iina-metal-deps \
  --title "Dependency drop <stamp>" --notes "sha256 <sha256>"
gh variable set IINA_METAL_DEPS_URL -R marspater/iina-metal \
  --body "https://github.com/marspater/iina-metal-deps/releases/download/drop-<stamp>/iina-metal-drop-<stamp>.tar.gz"
gh variable set IINA_METAL_DEPS_SHA256 -R marspater/iina-metal --body "<sha256>"
```

The drop built from the pinned sources on 25 December 2026, not yet published, is
`iina-metal-drop-20261225-011412.tar.gz`, sha256
`33e8fd518342dc85305190cfa735b9eb40bf48453e567e656dda300fc3f6899d`. A rebuild gives another hash, so
take the archive and its sha256 from the same run.

The CI step also accepts a zip. The hash is checked when it is set, and the step warns in the job log
when it is not. Both repositories are public, so the runner fetches the release asset directly; an
asset of a private repository would need a token. Variables, not secrets: neither value is a
credential.

## What CI does not cover

- **The rows that need a window.** Everything in [gate-results.md](gate-results.md) and
  `scripts/hdr-check.sh` that needs a playing player, including frame drops, swapchain behaviour, HDR and the
  layer state. They need a driver, a display and a person, and the evidence rule applies to them:
  a green CI says nothing about them.
- **Rendering on macOS 26.** Hosted runners are virtual machines whose GPU may not offer Metal 4,
  so the macOS 26 job proves load and launch only, never a Vulkan device or a frame.
- **The driver itself.** A build proves the bundle carries `libvulkan_kosmickrisp.dylib` and an ICD
  manifest whose `library_path` resolves. It does not prove a Vulkan device is created or that
  KosmicKrisp picks the right one; that is the launch row of the gate.
- **A release.** There is no packaging step here. The DMG and notarization path is
  [RELEASE.md](RELEASE.md); the build job uploads the build log and, for the macOS 26 job, a one-day `app.zip`.
- **Spelling.** There is no spelling check: the inherited `spelling.yml` (develop only) and
  `issue-implemented.yml` were removed as dead in the fork. `.typos.toml` is left in the tree.

## Running the same gate by hand

```console
scripts/verify.sh --source-only                      # what the source gate runs
scripts/verify.sh --app "<path>/IINA Metal.app" --build-log build.log
```

The second form is what the build job runs after a successful build; the deprecation ceiling is
only checked when `--build-log` is passed, and the script says so when it is not.
