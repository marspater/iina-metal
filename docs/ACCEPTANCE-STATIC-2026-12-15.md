# Static acceptance matrix — 2026-12-15

The half of the §9 acceptance matrix that can be run without a player, recorded against `metal`
**6944e045** ("Prove each shader in the passes the renderer reports"), with the built bundle that commit
produced (`io.github.marspater.iina-metal.build.commit = 6944e045fa32…`, Debug, built 08:50Z).

> Note, 2026-12-15, added after the audit: everything below is as of `6944e045`. The gate's row count has
> changed since, and the deprecation log named below is outside the repository, so it cannot be
> reproduced from a checkout.

`scripts/verify.sh` exited **0** with **25 passed, 0 failed**. Rows that need a window, a player, the
panel or the battery are listed as WINDOW-NEEDED with the apparatus each one requires, so the remaining
acceptance work is a list of sessions rather than a guess.

Reproduce with:

```
scripts/verify.sh --build-log <xcodebuild log>        # gates .build/Build/Products/Debug/IINA Metal.app
scripts/verify.sh --source-only                       # the same without the bundle
```

The deprecation count is read from an xcodebuild log; the one used here is
`~/.capy/work/verify-overhaul/build.log` (`warning:.*deprecat` = 2 lines), and the source agrees
independently: `grep -rn 'NSUnarchiver\.' iina/` finds one call site, `LegacyMigration.swift:63`, whose
warning the compiler prints twice (the diagnostic and its note).

## Rows

| # | Check | Verdict | Evidence / what it needs |
|---|---|---|---|
| 1 | No OpenGL linked | **PASS** | `no Mach-O image in the bundle links OpenGL or CoreDisplay`; `no bundled dylib links OpenGL or CoreDisplay`; `no OpenGL, CGL, CVDisplayLink or CoreDisplay call remains in iina/` (0 hits); `the project links neither CoreDisplay.framework nor OpenGL.framework` |
| 2 | Signature | **PASS** | `codesign --verify --deep --strict` returns 0 on the gated bundle |
| 3 | Driver names KosmicKrisp, no hand-set `VK_DRIVER_FILES` | **WINDOW-NEEDED** | needs the app launched with an mpv IPC socket and its `mpv.log` read. Static half stands: `test/driver-selection.test.js` green (one place sets the variable, override wins, bundled manifest is the fallback) and the bundle carries the ICD manifest with a `library_path` that resolves to `Frameworks/libvulkan_kosmickrisp.dylib` |
| 4 | Context is `maclayer` | **WINDOW-NEEDED** | `current-gpu-context` over the IPC socket after a file loads; needs one background launch (`open -g -n`) and no panel |
| 5 | Decode path | **WINDOW-NEEDED** | `hwdec-current` on an 8-bit H.264 and a 10-bit HEVC clip; expectation is `videotoolbox-copy` unless Lane C's zero-copy landed (then `videotoolbox`), and the row must name which |
| 6 | Smoothness | **WINDOW-NEEDED** | 60 s of each SDR clip under the bench lock; pass is `frame-drop-count` and `vo-delayed-frame-count` both 0, with media time advanced and load average printed beside them |
| 7 | Resize | **WINDOW-NEEDED** | screenshot dimensions after a resize, playing and paused, equal to the layer's pixel size; one window |
| 8 | Full-screen round trip | **WINDOW-NEEDED** | the same reading after enter and after exit; a full-screen transition is a window in front of the user, so it needs a granted screen block |
| 9 | Compute shaders | **WINDOW-NEEDED** | `vo-passes` with ArtCNN enabled plus an `--msg-level=all=v` log, checking no "compute unsupported" or skipped-hook warning. Static half: `test/shader-lists.test.js` green |
| 10 | HDR engages | **WINDOW-NEEDED** | `scripts/hdr-check.sh` on each HDR clip: `video-target-params/gamma` and `/primaries` plus the last `layer-state:` line |
| 11 | SDR stays SDR | **WINDOW-NEEDED** | `scripts/hdr-check.sh` on `sdr-1080p` |
| 12 | HDR transitions | **WINDOW-NEEDED** | `scripts/hdr-check.sh` playlist HDR → SDR → HDR → SDR |
| 13 | HDR maths | **WINDOW-NEEDED** | `scripts/hdr-check.sh` on `hdr10-patches`: 16-bit screenshot through `ffmpeg -pix_fmt rgb48le -f rawvideo`, each patch within 2% |
| 14 | Per-scene tone mapping | **WINDOW-NEEDED** | `vo-passes` on an HDR clip, looking for the peak-detection pass |
| 15 | HDR untouched by the app | **WINDOW-NEEDED** | a fork screenshot against standalone mpv on the same frame and options, PSNR ≥ 40 dB; needs both players and the panel |
| 16 | HDR with upscaler | **WINDOW-NEEDED** | mean luminance with the upscaler on and off, within 2% |
| 17 | HDR endurance | **WINDOW-NEEDED** | `hdr10-4k` for 20 minutes on battery under the bench lock; zero dropped, zero delayed |
| 18 | HDR through window modes | **WINDOW-NEEDED** | readings after full screen, Picture in Picture and the mini player |
| 19 | Plugin coexistence | **WINDOW-NEEDED** | the runtime half: enable the upscaler, enable VR, disable VR and read `glsl-shaders` back. Static half stands: `test/shader-lists.test.js` green (the app never writes `glsl-shaders`; each plugin appends and removes single entries), and the bundle carries both plugins |
| 20 | Fresh install | **WINDOW-NEEDED** | the first-launch half: an empty Application Support folder and one launch showing the bundled plugins installed and enabled. Static half stands: `test/plugin-install.test.js` green, `the bundle carries 5 default plugin packages`, `every plugin package is a readable archive whose Info.json carries an identifier`, `the plugin packages carry no test or dev files` |
| 21 | Lifecycle | **WINDOW-NEEDED** | a playlist of video, audio-only, video, checking for a crash and for a stale frame |
| 22 | No main-thread violations | **WINDOW-NEEDED** | 60 s of playback with continuous resize under the Main Thread Checker |
| 23 | HDR at full brightness | **WINDOW-NEEDED** | an HDR clip at 100% then 50% display brightness, with the brightness harness that saves and restores the pre-run value |
| 24 | Live-action mode is clean | **WINDOW-NEEDED** | the runtime half: read `glsl-shaders` and `sharpen` with the mode on, then a playlist of 8-bit SDR followed by 10-bit HDR. Static half stands: `test/shader-lists.test.js` green, so no Anime4K or sharpening shader is ever written by the app |
| 25 | No new legacy | **PASS** | deprecation warnings: **2 lines**, at or below the crew ceiling of 10 and equal to the fork baseline of 2 (one source file, `LegacyMigration.swift:63`, kept deliberately: `NSKeyedUnarchiver` cannot read non-keyed archives); `grep -rInE 'OpenGL\|CGL\|CVDisplayLink\|CoreDisplay_' iina/` → 0 hits |
| 26 | VR (bundled) | **WINDOW-NEEDED** | Lane F's PSNR through the app, ≥ 30 dB, with `hwdec-current` unchanged across toggling VR. Static half stands: `test/plugin-preferences.test.js` green, and `the bundle carries the upscaler and the VR plugin` |

**Rows proved without a player: 1, 2, 25.** Every other row has its static half recorded above; none is
blocked on code.

## Notes for whoever runs the remaining rows

- `scripts/hdr-check.sh` owns rows 10-18 and 23. It needs the launched app, an IPC socket and the panel,
  so it belongs in a granted screen block, not a background run.
- Two rows need hardware or a second machine that this session did not have: row 17 wants the battery
  and a 20-minute quiet window; rows 15 and 18 want a second player visible beside the first.
- Ground truth for brightness comparisons is QuickTime Player on the same panel; a standard `screencapture`
  clamps EDR highlights, so a capture is a sanity check and the panel state decides.
- **Gate a complete bundle.** Partway through this run the canonical
  `.build/Build/Products/Debug/IINA Metal.app` existed as an empty shell — no `Contents/Info.plist`, no
  `Frameworks/` — while a build was in progress. `scripts/verify.sh` then reported
  `node test/run.js: 11 suites, 164 passed, 4 failed` (all four in `vulkan-bundle.test.js`, all about the
  bundle carrying the ICD manifest and drivers) and refused the bundle checks. Two minutes later, with the
  product complete at the same commit, the same command reported **25 passed, 0 failed**. A red bundle row
  on this tree is worth re-checking against `PlistBuddy -c 'Print :CFBundleIdentifier'` on the product
  before it is believed.
