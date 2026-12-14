# Gate results

## S4: reference build

- Scheme `iina`, Debug, arm64, macOS 27.0 deployment target, Xcode 27.0 (27A266a), SDK 27.
- Clean build log: 0 errors, 42 unique warnings, of which **32 are deprecation warnings** (`deprecated` or `obsoleted`). This is the baseline; no change may raise it, and `ViewLayer.swift` and `VideoView.swift` must contribute none after they are rewritten.
- Count command, run on a clean build's log:
  `grep -E 'warning:.*(deprecated|obsoleted)' build.log | sort -u | wc -l`
- Build command:
  `xcodebuild -project iina.xcodeproj -scheme iina -configuration Debug -derivedDataPath <worktree>/.build clean build`
- Dependencies come from `other/download_libs.sh --arch arm64`. The script only runs from a directory named `iina`, so it is invoked through a symlink named `iina` that points at the checkout.

## S7: smoke checks (macOS 27.3, Xcode 27.0)

- `OpenGL.framework` is present on 27.3.
- Stock IINA 1.5.2 (build 184, `/Applications/IINA.app`) opened a generated 854x480 H.264 clip: the player window opened with the clip's title and the process stayed alive and playing. The visual baseline is intact.
- Standalone Homebrew mpv 0.42.0 started on KosmicKrisp with
  `VK_DRIVER_FILES=$(brew --prefix mesa)/share/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json mpv --no-config --vo=gpu-next --gpu-api=vulkan --gpu-context=macvk -v`.
  Its log reports:

  ```
  [vo/gpu-next/libplacebo] Initialized libplacebo v7.387.0 (API v387)
  GPU 0: Apple M5 v1.4.363 (integrated)
  Driver ID: VK_DRIVER_ID_MESA_KOSMICKRISP
  Driver name: KosmicKrisp
  Driver info: Mesa 26.3.2
  [vo/gpu-next/mac] Pixel Format: rgba16Float - Opaque: true
  [vo/gpu-next/mac] Colorspace: ExtendedLinearSRGB
  ```

  Homebrew's libplacebo is used only for this smoke check; the fork builds its own pinned one.
