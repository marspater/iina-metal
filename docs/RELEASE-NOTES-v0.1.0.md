# IINA Metal v0.1.0

> Note, 2026-12-15, added after the audit. These notes are a record of v0.1.0 and keep their results.
> The tag v0.1.0 is `e0ba439f`; `2a52af52` below is an earlier commit on `metal` that the figures were
> measured at. The counts (25 gate checks, 187 suite checks) are as of that commit: `scripts/verify.sh
> --source-only` now prints a different number of rows, and the macOS 27 floor below has been lowered
> to 26.0 for the next release (it builds; its CI job is skipped until `IINA_METAL_DEPS_URL` is set; not yet run on 26). The install step moved an old copy to a dated
> backup then; it no longer keeps one (see docs/RELEASE.md). Run the gate and the suites for
> today's figures.

**15 December 2026** · app `marspater/iina-metal` at `2a52af52` · dependency build
`marspater/iina-metal-deps` at `2a31757` · IINA 1.5.3, bundle version 185 · ad-hoc signed, arm64,
macOS 27.

## What this is

IINA with its OpenGL video output replaced by mpv's Vulkan renderer on Mesa's KosmicKrisp driver,
presenting into a `CAMetalLayer` that the app owns. The app is not a new player: the whole of IINA —
windows, playlist, subtitles, the plugin system, the settings — is upstream's, with the video path and
a handful of surfaces rebuilt around Metal.

Included in this build:

- **Playback:** mpv 0.42.0 with `vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=maclayer`. The
  `maclayer` context is a patch in the dependency build; it presents into the app's layer and writes
  the layer geometry itself. libplacebo 7.418.0 does the rendering and tone mapping.
- **The driver ships inside the app:** `libvulkan.1.dylib` (Khronos loader) and
  `libvulkan_kosmickrisp.dylib` (Mesa 26.3.2), with an ICD manifest that points at the bundled copy, so
  rendering does not change when someone installs something else.
- **HDR:** PQ and HLG content is detected, the layer is tagged, the tone-mapping target follows the
  panel's live extended-range headroom, and per-scene tone mapping is on.
- **Two bundled plugins:** an upscaler (RAVU, NNEDI3, FSRCNNX, ArtCNN, CAS, CfL chroma protection,
  SSimDownscaler, all shaders vendored offline) and VR360 (180°/360° footage flattened with mpv360's
  reprojection shader). Both install enabled on first launch.
- **Liquid Glass:** upstream's glass surfaces, with a legibility tint over video.
- **Accessibility:** controls that had no name in the accessibility tree now have one, and the audit
  that found them is recorded in the gate results. The VoiceOver screen-time pass over the whole
  interface has not been done — see below.
- **The app icon:** the layered-glass document compiled by actool.
- **No self-updater.** Sparkle was removed; updates are a build you make.

Dependencies for the numbers below: FFmpeg 9.0.2, dav1d 1.5.4, Mesa 26.3.2, mpv 0.42.0, libplacebo
7.418.0, shaderc 2026.5.

## What is measured and proven

Each row names where the evidence is, so a reader can check it rather than trust it.

| What | Result | Evidence |
|---|---|---|
| First frame in the fork | mpv's `current-gpu-context` reads `maclayer`, the log names `Driver name: KosmicKrisp` / `Driver info: Mesa 26.3.2`, 58.92 s of media in a 60 s run at 98% of realtime, `frame-drop-count` and `vo-delayed-frame-count` both 0 | Milestone M2, panel run on `2609e114` |
| No OpenGL, no private display API | `otool -L` on every Mach-O in the bundle lists neither `OpenGL.framework` nor `CoreDisplay.framework`; `grep -rnIE 'OpenGL\|CGL\|CVDisplayLink\|CoreDisplay_' iina/` prints nothing | `scripts/verify.sh` (rows "no Mach-O image…", "no bundled dylib…", "no OpenGL, CGL…"), milestone M3 |
| The gate | 25 checks, 0 failed, against the Release product, including `codesign --verify --deep --strict` | `scripts/verify.sh --app …/Release/IINA Metal.app` |
| The suites | 11 suites, 187 checks, 0 failed, 0 skipped | `node test/run.js` with a built bundle |
| Deprecation ceiling | 2 lines, 1 distinct site (`LegacyMigration.swift:63`), against a ceiling of 10 | the build log the gate is given, or `docs/gate-results.md` § *Deprecation baseline* |
| HDR engages and leaves | PQ and HLG files reach a PQ/HLG layer with EDR on, including after cover/uncover and when the window opens behind another app; SDR files stay on the SDR transfer with EDR off; a playlist of HDR → SDR → HDR → SDR follows every file | rows 10, 11, 12 and 18 of `scripts/hdr-check.sh`; the run of 15 December on `b34dbf6d` |
| HDR maths | the 16-bit patch clip reads each patch within 2% of its nominal luminance | row 13 |
| HLG keeps its transfer | an HLG file reaches an HLG layer rather than being converted to PQ | row 24, in the same batch |
| A fresh install installs the bundled plugins | with the app's Application Support folder and preferences removed, one launch installs all five packages into `plugins/` as `io.github.marspater.{upscaler,vr360}.iinaplugin`, `io.iina.{opensub,user-script,ytdl}.iinaplugin`, records all five as installed and sets all five `PluginEnabled.*` | milestone M4, 15 December; the M4 procedure is in the hand-off note |
| The install step | an existing installation is moved to a dated backup, the new copy is verified before it takes the real name, a broken seal and a running copy are both refused, and a second run changes nothing | `scripts/install-release.sh`, rehearsed into a throwaway destination |
| A refused mpv command leaves the plugins honest | a shader removal mpv refuses is no longer appended a second time, values captured before a reload are read again instead of reused, and a non-finite number arriving in an overlay message is clamped before it reaches the shader | the plugins' own test suite (`bundled-plugins/*/test`, run by `scripts/verify.sh`) |

## What is not proven

This is the list to read before trusting the build with anything that matters. None of it is a defect
that was hidden; each is a check that has not been completed.

- **The brightness-change row has no reading.** The app is built to fall back to the SDR target when
  the panel's live extended-range headroom drops to 1.0 and to return above 1.05, and rows 10/11/12
  pass — but the row that changes display brightness *during* playback and reads the target back has
  not been run. What the code does at 100%, 95% and 50% is read, not measured.
- **Determinism is under-sampled.** Three runs of the transition row exist; the requirement is five.
  Two of the five would have to come from a quieter machine state than the ones available.
- **Amendment A's corrected comparison has not been run.** The earlier attempt was voided (the two
  players were at different media times, and a saved watch-later file had stripped Dolby Vision from
  one clip), and the corrected four-minute re-run was built but never executed. So: HLG passthrough
  versus a PQ conversion has no accepted side-by-side against QuickTime.
- **The display-move row cannot be run here.** Moving a playing window between displays needs two
  displays; this is a one-display machine. The code path (`windowDidChangeScreen` → display rate →
  HDR re-decision) is read and unit-covered, not observed.
- **The 20-minute endurance run is outstanding.** Zero drops have been seen over 60 s runs and across
  the HDR batch, but the battery-powered 20-minute 4K run that row 17 specifies has not happened.
- **HDR on an XDR display is untested.** Every HDR number here comes from the built-in panel of an M5
  MacBook Air. A 1,600-nit panel is not something I have.
- **The face judgement is Mars's, not the instruments'.** Which upscaler mode keeps skin looking like
  skin is a visual call made by the person who will watch it (HC1); the measurements constrain
  luminance and sharpening, not taste.
- **Zero-copy hardware decode is closed as impossible on this driver, not deferred.** KosmicKrisp
  imports `MTLHeap` objects and not `MTLTexture` objects, so a VideoToolbox surface has nothing the
  renderer can take directly; decode is copy-back (`videotoolbox-copy`) and costs one frame copy per
  frame. The measurement is in `docs/HDR.md` and the driver's import path.
- **10-bit HEVC is not hardware-decoded** on either driver here; it plays, on the CPU.
- **The install has not been followed by a reboot.** The step is scripted and rehearsed, and the
  release notes' own `docs/RELEASE.md` §10 lists what to check afterwards, but the launch-from-
  `/Applications`-after-a-restart check is a person's to do.
- **Lenient VR support** — see the waiver below.
- **Two of the plugin fixes have no test.** The VR session used to report a successful detach while
  still attached, and it remembered parameters the player had refused; both were rewritten against a
  live session and neither has a unit test. The plugin's own test notes say so, and they are listed
  here for the same reason.
- **The full-screen animation hold is not a frame-drop result.** The video view is now held across the
  animation instead of taking a new size on every frame, and the layer keeps the last drawable
  stretched. Each animation frame is *still* a swapchain rebuild, so no drop-count improvement is
  claimed: the full-screen rows have not been re-run since.
- **VoiceOver has not been driven through the interface.** The names are in place and were audited
  control by control; nobody has listened to the app read back to them for the lengths a screen-reader
  pass needs.
- **Several matrix rows have no accepted verdict at all.** Row 14 (the peak-detection pass appearing in
  `vo-passes`), row 15 (PSNR against a standalone mpv on the same frame), row 16 (mean luminance with
  the upscaler on and off), row 19 (plugin coexistence), row 21 (playlist lifecycle) and row 22 (the
  Main Thread Checker under continuous resizing) were each attempted or designed, and none has a run I
  can quote. Row 16 is worse than unrun: the attempt joined the shaders with a comma and never read
  `vo-passes`, so under this project's evidence rule it counts as a fail rather than a result, and the
  harness fix came after it. Treat all six as unverified.
- **The brightness row's 100% leg is the only leg read.** At 100% brightness the app was seen to keep
  headroom 1.0 and fall back to the SDR target after the grant delay; the tone-mapped-at-50% half has
  no reading.

## Waiver: VR, sbs-180

The acceptance matrix asks for ≥ 30 dB PSNR against a reference for the VR path. The side-by-side
180° case measures **28.7 dB** against the raw RGB reference and **37.7 dB** on a same-pixel
comparison, because the raw reference is not the same picture geometry: the reprojection resamples the
frame, and the raw-RGB comparison therefore measures resampling as error.

Accepted under §14 of the plan's acceptance matrix on the same-pixel figure, with the raw-RGB number
recorded here rather than rounded away. Monoscopic 360° was dropped rather than waived: there is no
ground-truth fixture for it. Side-by-side 360° is reported unsupported by the plugin rather than
approximated.

## Requirements and installing

Apple silicon, macOS 27 or later, `arm64` only. The bundle is ad-hoc signed and carries the hardened
runtime with an entitlement that disables library validation, which is what lets it load the driver it
ships.

```console
scripts/install-release.sh
```

It refuses a bundle whose seal does not hold and a destination with a running copy, and moves any
existing installation to a dated backup instead of overwriting it. A copy that came from another Mac
needs `xattr -dr com.apple.quarantine "/Applications/IINA Metal.app"` once. The first launch after an
install, and what the app's plugin records do and do not reset, are in
[`docs/RELEASE.md`](RELEASE.md) §9.

## Known limits

- No Intel Macs, no Rosetta, no macOS 26: the Metal path is developed and tested on 27 only.
- No self-updater; no notarisation, so another Mac's Gatekeeper needs the quarantine flag cleared.
- The driver cannot present in mailbox mode; the swapchain is three images whatever `swapchain-depth`
  says.
- Entering full screen can drop frames for about a second. The cause is not confirmed; two runs
  measured 27 and 41 frames on different commits, and the reading is drawable starvation rather than a
  slow shader. A hold added before this release keeps the last drawable stretched through the
  animation, but nothing has measured whether the dropped-frame count moves.
- A window that is partly covered is throttled by macOS itself, so drops there are not the player's.
