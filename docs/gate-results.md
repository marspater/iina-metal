# Gate results

## S4: reference build

- Scheme `iina`, Debug, arm64, macOS 27.0 deployment target, Xcode 27.0 (27A266a), SDK 27.
- Clean build log: 0 errors, 42 unique warnings, of which **32 are deprecation warnings** (`deprecated` or `obsoleted`). This is the baseline; no change may raise it, and `ViewLayer.swift` and `VideoView.swift` must contribute none after they are rewritten.
- Count command, run on a clean build's log:
  `grep -E 'warning:.*(deprecated|obsoleted)' build.log | sort -u | wc -l`
- Build command:
  `xcodebuild -project iina.xcodeproj -scheme iina -configuration Debug -derivedDataPath <worktree>/.build clean build`
- Dependencies come from `other/download_libs.sh --arch arm64`. The script only runs from a directory named `iina`, so it is invoked through a symlink named `iina` that points at the checkout.
