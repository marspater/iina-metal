# CI

`.github/workflows/ci.yml` runs on every push and pull request against `metal`, the fork's default
branch. It runs the part of the fork's acceptance gate that needs neither the dependency drop nor a
window, and it skips the rest by name rather than reporting a green result for work it did not do.

## The three jobs

| Job | Runs on | What it proves |
| --- | --- | --- |
| `static gate` | `ubuntu-latest` | `scripts/verify.sh --source-only`: the OpenGL, CGL, CVDisplayLink and CoreDisplay bans in `iina/`, the absence of those frameworks in `project.pbxproj`, the two bundled plugin directories, the node suites (`node test/run.js`, 14 listed today), and the script rows of the gate (13 rows in `--source-only` today; the count moves whenever a row is added, so read it from the script output) |
| `run on macOS 26 (needs the dependency drop)` | `macos-26` | the app built by the previous job, unpacked on a macOS 26 arm64 runner (Xcode 26.x images, macOS SDK up to 26.5): every bundled Mach-O has `minos` 26.0 or lower (`vtool -show-build`), every `Contents/Frameworks` dylib loads with `dlopen`, `iina-cli --help` runs, and the app process stays up 8 seconds. It does not prove rendering |
| `build and bundle gate (needs the dependency drop)` | `xcode-27` | the `xcodebuild` Debug build of `IINA Metal.app`, the deprecation ceiling read from that build log, and the gate's bundle rows: linkage, `Contents/Frameworks` dependencies, the Vulkan ICD manifest and its `library_path`, the plugin packages, `codesign --verify --deep --strict` |

The deployment target is 26.0 (`Configs/Fork.xcconfig`), but the code needs the macOS 27 SDK to
compile and no hosted macOS 26 image carries Xcode 27, so the build runs on `xcode-27` and the
result is run on `macos-26`. `static gate` is the job that runs today. `build` and `run on macOS 26` are skipped unless a dependency drop is published
for it, because this fork links its own libmpv and FFmpeg built on KosmicKrisp and a stock runner
has no way to obtain that drop or build one ([BUILD.md](BUILD.md) §2). A skipped job is visible in
the checks list as skipped; it is not a pass.

## Turning on the build job

The drop is a directory of `lib/` and `vulkan/` produced by `package.sh` in the dependency repo
([BUILD.md](BUILD.md) §2). Publish it as one archive (a tar or a zip — the step unpacks either) whose
root holds a `drop/` directory containing `lib/` and `vulkan/`, then set two repository variables:

```console
gh variable set IINA_METAL_DEPS_URL --body "<https URL of the archive>"
gh variable set IINA_METAL_DEPS_SHA256 --body "<sha256 of the archive>"
```

The hash is checked when it is set, and the step warns in the job log when it is not. Release
assets of a private repository are not reachable with `GITHUB_TOKEN` from a workflow without a
token that can read them, so the URL has to be something the runner can fetch directly. Variables,
not secrets: neither value is a credential.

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
scripts/verify.sh --source-only                      # what the static job runs
scripts/verify.sh --app "<path>/IINA Metal.app" --build-log build.log
```

The second form is what the build job runs after a successful build; the deprecation ceiling is
only checked when `--build-log` is passed, and the script says so when it is not.
