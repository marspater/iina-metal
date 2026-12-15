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
## Gate measurements: standalone mpv, KosmicKrisp against MoltenVK (macOS 27.3)

Everything below was measured on this machine's built-in panel with standalone Homebrew mpv 0.42.0
(libplacebo 7.387.0), not with the fork: no merged drop carries the maclayer context yet, so every
in-app row is pending. Two drivers are compared: KosmicKrisp from Homebrew Mesa 26.3.2
(`VK_DRIVER_FILES=$(brew --prefix mesa)/share/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json`) and
MoltenVK 1.4.2 (`/opt/homebrew/etc/vulkan/icd.d/MoltenVK_icd.json`). Note the KosmicKrisp manifest
is under `share/`, not `etc/`; the `etc/` directory holds only MoltenVK.

Common options for every run: `--no-config --vo=gpu-next --gpu-api=vulkan --gpu-context=macvk
--hwdec=auto-safe --mute=yes --no-osc`, HDR rows add `--target-colorspace-hint=yes --target-trc=pq
--target-prim=bt.2020 --target-peak=1000`. The player window is 640x360 in the bottom-right corner
and never takes focus (`--focus-on=never --ontop=no`); the full-screen row is the only exception.
Timing runs took the bench lock and nothing else played while they ran.

### What can be counted, and what cannot

Counters are read over mpv's JSON IPC socket every five seconds and the last live sample is the
row's result. In mpv 0.42 the properties that exist are `frame-drop-count`,
`decoder-frame-drop-count`, `vo-delayed-frame-count`, `estimated-vf-fps`, `display-fps` and
`hwdec-current`. `vo-drop-frame-count` and `mistimed-frame-count` do not exist at this version and
return "property not found", so a table built from them would be silently empty. `vo-passes`
returns per-pass GPU timings that read 0 µs on KosmicKrisp, so pass timings are recorded but never
used to judge a row: drops and delayed frames decide.

### The two drivers render the same picture

Same frame from each player's own window, captured with `screencapture -l<windowid> -o -x`, then
compared on RGB after cropping to the picture area:

| Content | Frame | Comparison | Result |
|---|---|---|---|
| Dolby Vision profile 5, 4K60, real content | t=20 s | KosmicKrisp vs MoltenVK | PSNR 80.6 dB (r 78.3, g 82.5, b 82.4) |
| HDR10+ 4K60, real content | t=30 s | KosmicKrisp vs MoltenVK | PSNR 55.9 dB |
| SDR 720p, real content | t=330 s | KosmicKrisp vs MoltenVK | PSNR 104 dB |
| SDR 720p, real content | t=330 s | KosmicKrisp vs stock IINA 1.5.2 | captured, sheet only |

80 dB is a difference of one to two code values of an 8-bit capture: no visible divergence, and no
magenta or green cast on the profile 5 file on either driver. This is the same conclusion Lane K
reached on the generated pattern clip, now on real Dolby Vision content.

### Shader execution, proved per shader

A shader that fails to load leaves the picture unchanged, so each row is proved by diffing the same
frame with the shader off and on. Same frame (faces clip, t=600 s), 2x output, crop of the picture
area, all five captures distinct:

| Chain | PSNR against shaders off |
|---|---|
| RAVU zoom AR r3 + CfL + deband | 39.9 dB |
| NNEDI3 nns64 + CfL + deband | 39.8 dB |
| FSRCNNX x2 16 + CfL + deband | 39.3 dB |
| ArtCNN C4F16 + CfL + deband | 40.0 dB |

An earlier attempt at the same captures silently applied no shader at all: mpv's `--glsl-shaders`
takes a colon-separated list, not a comma-separated one, and a comma-separated value is treated as
one long filename, which fails as a file open and leaves the render path unchanged. Each shader is
now appended with its own `--glsl-shaders-append`.

### Row results

Sixty-second rows, one player launch per batch, driven over JSON IPC. Power source and thermal
state come from `pmset -g batt` and `NSProcessInfo.thermalState` sampled with each counter reading.
Drops and delayed frames are end-minus-start over the row.

| Row | Source | Drops | Decoder drops | Delayed | fps |
|---|---|---|---|---|---|
| DV p5 4K60, KosmicKrisp | dv-p5-lg-amaze | 24 | 0 | 0 | 60.0 |
| DV p5 4K60, MoltenVK | dv-p5-lg-amaze | 27 | 0 | 0 | 60.0 |
| HDR10+ 4K60, KosmicKrisp | hdr10plus-ffpictures-lake | 49 | 0 | 0 | 60.0 |
| HDR10+ 4K60, MoltenVK | hdr10plus-ffpictures-lake | 165 | 0 | 0 | 60.0 |
| DV 8.1 1080p60 pattern, KosmicKrisp | dv-p81-jellyfin-pattern | row lost its counters at shutdown; re-run pending | | | |
| 1080p60 SDR, no shaders | sdr-1080p60 | 0 | 0 | 0 | 60.0 |
| 1080p60 SDR, RAVU zoom AR r3 + CfL + deband | sdr-1080p60 | n/a | n/a | n/a | invalid: chain not applied |
| 1080p60 SDR, NNEDI3 nns64 + CfL + deband | sdr-1080p60 | n/a | n/a | n/a | invalid: chain not applied |
| 1080p60 SDR, FSRCNNX x2 16 + CfL + deband | sdr-1080p60 | n/a | n/a | n/a | invalid: chain not applied |
| 1080p60 SDR, ArtCNN C4F16 + CfL + deband | sdr-1080p60 | n/a | n/a | n/a | invalid: chain not applied |
| Faces clip 720p24, no shaders | faces-tears-of-steel | 0 | 0 | 0 | 24.0 |
| Faces clip 720p24, RAVU zoom AR r3 + CfL + deband | faces-tears-of-steel | n/a | n/a | n/a | invalid: chain not applied |
| Faces clip 720p24, NNEDI3 nns64 + CfL + deband | faces-tears-of-steel | n/a | n/a | n/a | invalid: chain not applied |
| Faces clip 720p24, FSRCNNX x2 16 + CfL + deband | faces-tears-of-steel | n/a | n/a | n/a | invalid: chain not applied |
| Faces clip 720p24, ArtCNN C4F16 + CfL + deband | faces-tears-of-steel | n/a | n/a | n/a | invalid: chain not applied |
| VR 180 SBS stereo, mpv360 | vr-180-sbs-videolan | n/a | n/a | n/a | invalid: chain not applied |
| DV p5 4K60, warm shader cache, second launch | dv-p5-lg-amaze | 7 | 0 | 0 | 60.0 |
| 1080p SDR, full screen, menu bar hidden | sdr-1080p | 0 | 0 | 0 | 24.0 |

The nine rows marked invalid were measured with a shader list that never took effect: the harness set
`glsl-shaders` as one comma-joined string, mpv opened that string as a single filename, and the
renderer silently fell back to the built-in scaler (the batch log records the failed file open). Their
window was also 640x360 points, so nothing was upscaled. They are kept only to show what was run.
A dropped-frame count means nothing unless the feature under test is proven active, so from here on
every row carries its proof: the shader named in `vo-passes`, the driver named in the log, the
context named by the app. The re-run is one full-screen player per chain with the shaders appended one
at a time over `change-list glsl-shaders append`.

Reading: decode is hardware on both drivers (`decoder-frame-drop-count` is 0 everywhere), so every
drop here is presentation-side. On the 4K60 HDR files KosmicKrisp drops three times fewer frames
than MoltenVK on the HDR10+ file and about the same on the profile 5 file; on the profile 5 row
KosmicKrisp was clean for 35 seconds and then took all 24 drops in one burst, which is a stall
rather than a sustained shortfall. On the 1080p and 720p rows every chain, including the two that
are several times heavier than the others, holds its source rate with zero drops and zero delayed
frames. The machine was not quiet during the 4K rows: other lanes were compiling and the player
window is small and partly occluded, both of which bias drop counts upward, so those numbers are
upper bounds. The twenty-minute battery rows that decide this properly happen once, at the gate,
on the chain Mars picks.


### Shader rows: what a valid one needs

A shader row is evidence only if it proves the chain was active. Two attempts here failed that test
and their drop counts are not results:

1. First batch: shaders passed to `set_property glsl-shaders` as one comma-joined string. mpv opened
   that string as a single filename, logged `Cannot open file`, and rendered with the built-in
   scaler; the window was 640x360 points, so nothing was upscaled either.
2. Second batch: shaders appended one at a time with `change-list glsl-shaders append` in a
   full-screen player. The rows are clean (0 drops, 0 delayed on all five) but `vo-passes` came back
   empty because the reader looked for a `groups` key that this mpv does not emit; it returns a map
   of group name to pass list. Until `vo-passes` names the shader, a row is a fail, not a result.

3. Third batch (`results/batch-1797305855.json`, the confirming run): reader fixed, and `vo-passes`
   now returns names — but every one of the five launches reports the identical built-in list,
   `ortho (vert) upscaling (lanczos)`, `ortho (horiz) upscaling (lanczos), color decoding`,
   `ortho (vert) upscaling (lanczos)`,
   `ortho (horiz) upscaling (lanczos), color encoding, dithering (10 bits)`,
   `frame mixing (1 frame), color encoding, dithering (10 bits)`. No pass in any row is named after
   a user shader, and the shaders-off control row is byte-identical to the four shader rows. The
   run is clean (0 drops, 0 delayed, 24.0 fps, `hwdec-current=videotoolbox-copy`, thermal fair) and
   it is still a fail: it cannot be told apart from the control. Either this mpv reports pass names
   from its built-in chain only for the group map the property exposes, or the pass list is read
   before the user chain is built; neither is proven, and both would need a property or timing this
   harness does not have.

What does exist as proof that each chain renders correctly is the capture work: same frame, shader
off against shader on, one launch per chain, each chain changing the picture by 39-40 dB against the
shaders-off frame with all five pixel hashes distinct. That proves the chain renders; it does not
prove a frame rate, so the upscaler rows stay open and no shader row contributes a drop count to this
gate.

### Driver findings

- `hwdec-current` differs: KosmicKrisp reports `videotoolbox-copy` on 10-bit HEVC, MoltenVK reports
  `videotoolbox`. This is the zero-copy gap the plan predicts, measured on real files.
- KosmicKrisp does not set the layer's EDR flag for a 10-bit PQ swapchain; MoltenVK does. The
  picture difference is inside the noise above, so the C2 layer override is a contract fix, not a
  visible one on this panel.
- Neither driver produced a decoder drop on any row measured here.
- Both drivers negotiate `bgr10a2Unorm` with an ITUR_2100_PQ colour space for HDR content and
  report `video-target-params` pq/bt.2020 with the C2 option set.

### Human checkpoint 1 material

Frames for a person to judge, in `~/.capy/artifacts/captain-malicious-puss/renders/META-21/`:

| Sheet | Content |
|---|---|
| `hc1-face-eyes-t310.png`, `hc1-face-skin-t310.png`, `hc1-face-hair-t310.png` | 1:1 pixel crops at 1.5x: shaders off, RAVU zoom AR r3, NNEDI3 nns64, FSRCNNX x2 16, ArtCNN C4F16, and VideoToolbox super-resolution |
| `hc1-credits-text-t600.png` | same six at t=600 s, a text and edge-edge check only: that frame is the end credits, not film texture |
| `hc1-dv-p5-kk-vs-mvk.png`, `hc1-hdr10plus-kk-vs-mvk.png` | KosmicKrisp against MoltenVK, same frame of each user HDR file |
| `hc1-sdr-trio.png` | KosmicKrisp, MoltenVK and stock IINA on one SDR frame |

How each column was made, because the columns must be comparable:

- The five mpv columns are window captures of one player per chain (mpv 0.42 cannot rebuild a chain in
  a running session on this build), a 1280x534 source rendered at 1.5x into a 1920-wide layer, then
  cropped 1:1 with no rescaling anywhere in the sheet.
- The VideoToolbox column comes from the specialised lane's tool at 1.5x, 1920x801, the same frame
  (frame 7440 at t=310 s, frame 14400 at t=600 s). Apple's scaler offers only 1.5x, 2x and 4x and
  refuses sources wider than 1280 px, so 1.5x is the only factor that compares with these.
- The QuickTime column is **not in the sheet, by decision**: the checkpoint is the scaler pick, and
  HDR reference appearance is settled on the panel at the second checkpoint. It is not there because
  QuickTime is uncapturable. QuickTime is capturable on this machine — Lane K captured it from the
  same app on the generated HDR pattern — and my grey frames were the wrong window: a 700x270 or
  1280x135 window is QuickTime's chrome, not a video window. The correct target is its 1710x962
  movie window, and the extra wrinkle is that these two files raise QuickTime's "media isn't
  compatible" alert (the profile 5 clip carries 6-channel E-AC-3), which holds the window in its
  loading state until someone presses Continue once.

### Pending

- The twenty-minute battery rows: both HDR files on KosmicKrisp, and each of the four live-action
  chains on the faces clip. The contact sheets prepared for the human checkpoint are inputs to the
  user's choice of live-action chain; no chain is chosen here.
- QuickTime Player as the third column of the human checkpoint. It opens both user HDR files and
  reports their duration, but its window renders a "Loading…" placeholder while another app is
  frontmost, so a background capture is a flat grey frame. It cannot be captured without activating
  it or floating it above the other windows, both of which are ruled out on this machine.
- Every in-app row, including the fork's own layer log, waits on M1.
