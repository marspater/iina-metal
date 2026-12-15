# HDR

What IINA Metal asks mpv for, what the drivers do, and how each value here was measured. Every
figure comes from the built-in panel of the M5 MacBook Air this fork is developed on, macOS 27.3,
and standalone mpv 0.42.0 (Homebrew, libplacebo 7.387.0) unless a row says otherwise. The fork's
own path is measured in the same way once the Metal layer and the embedding context land.

Clipping and colour are checked against QuickTime Player, which is the reference for what "correct"
means on this machine. No HDR display is attached, so the external-display case is untested and the
numbers there will differ.

## What the app tells mpv

mpv detects nothing about the display on macOS: `target-colorspace-hint=auto` is implemented for
Wayland, D3D11 and Windows Vulkan only, and the macOS context implements neither `preferred_csp`
nor `preferred_ref_luma`. So the app sets the target explicitly whenever the file is HDR and the
display has headroom, and puts the four options back to their defaults otherwise.

| Content | `target-colorspace-hint` | `target-trc` | `target-prim` | `target-peak` | `hdr-compute-peak` |
|---|---|---|---|---|---|
| SDR, any transfer | `no` | default | default | default | default |
| HDR10 (PQ, BT.2020) | `yes` | `pq` | `bt.2020` | display peak, see below | `auto` |
| HDR10+ | `yes` | `pq` | `bt.2020` | display peak | `auto`; libdovi turns the dynamic metadata into a per-scene peak |
| HLG (any primaries, plain HLG) | `yes` | `hlg` | `bt.2020` | display peak | `auto` |
| Dolby Vision profile 5 and 8 | `yes` | `pq` | `bt.2020` | display peak | `auto` |

A HLG file keeps the HLG curve all the way to the layer. The system decoders hand HLG frames to the
compositor tagged `ITU_R_2100_HLG`: that is the transfer function attachment on the decoder's own
buffers for the iPhone clips used here, read before any colour conversion. A HLG-tagged layer is
then shown in that curve, so conforming the picture to PQ on the way out would add a second
transfer pair and move content QuickTime renders on the HLG curve onto the PQ one. `target-trc=hlg` asks the
driver for that layer colour space; row 24 of `scripts/hdr-check.sh` checks the tag and the EDR flag
it produces, and that row has not yet run against the app.

A HLG-base Dolby Vision profile 8.4 file does not reach that path as things stand: mpv reads such a
file through its Dolby Vision record, so the source presents as `bt.2020/pq` and the target is PQ
like any other PQ file — measured on both iPhone clips here, `src=bt.2020/pq target=bt.2020/pq`.
With the record stripped (`--vf=format:dolbyvision=no`) and an HLG target the same files report
`out=bt.2020/hlg target=bt.2020/hlg`, and the picture is about a third as bright, so the choice
between the two is a visual call against QuickTime that is still open. The iPhone clips carry
`dv_bl_signal_compatibility_id=4`.

`target-prim` follows the swapchain, never the file. The driver tags the layer from the swapchain,
and a PQ swapchain is BT.2020, so asking mpv for Display P3 output into a BT.2020-tagged layer
would make macOS shift the colours. `target-colorspace-hint-strict` stays at its default (on), so a
negotiated swapchain colour space wins over these overrides.

`hdr-reference-white` stays at `auto`, which means 203 nits for PQ. That reproduces QuickTime
within two code values on the test pattern; overriding it moves graphics white relative to the
panel's white and is only for a user who wants it.

Screenshots keep the file's own transfer function: `screenshot-tag-colorspace` and
`screenshot-high-bit-depth` on, and `screenshot-sw` on when the check is about the renderer's
signal rather than the display's output.

## Peak luminance

Peak = the display's extended-dynamic-range headroom times the luminance an EDR value of 1.0 stands
for, which is 500 nits on Apple's built-in panels. On this panel the potential headroom is a
constant 2.0, so the peak is 1000 nits.

macOS exposes the headroom over the reference white but neither end of that scale in nits, and
there is no public API for the panel's luminance. What the platform gives:

| Reading | Value on this panel |
|---|---|
| `NSScreen.maximumPotentialExtendedDynamicRangeColorComponentValue` | 2.0, at every brightness |
| `NSScreen.maximumExtendedDynamicRangeColorComponentValue` | 1.6667 at 100% brightness with a QuickTime HDR window on screen, 2.0 at 50%, between 1.0 and 1.2 with no EDR content on screen |
| `NSScreen.maximumReferenceExtendedDynamicRangeColorComponentValue` | 0.0 (not a reference display) |
| `CoreDisplay_DisplayCreateInfoDictionary` → `NonReferencePeakHDRLuminance` | absent |
| same dictionary → `DisplayBacklight` | absent |

Two consequences. The private CoreDisplay call IINA makes today yields nothing on this panel, so
the old code always fell back to mpv's `auto`; the private call is gone from the HDR extension and
the public headroom value replaces it. And the framework itself moved: on macOS 27
CoreDisplay.framework is at `/System/Library/Frameworks/`, not
`/System/Library/PrivateFrameworks/` as the project's link path assumed.

Calibration against QuickTime Player, `hdr10-patches` (patches at 100, 203, 400, 600 and 1000 nits,
PQ, BT.2020), the same frame captured from the screen and read back in linear light:

| Frame | 100 | 203 | 400 | 600 | 1000 |
|---|---|---|---|---|---|
| QuickTime Player | 0.305 | 0.490 | 0.691 | 0.819 | 0.999 |
| mpv, `target-peak=1000` | 0.296 | 0.479 | 0.680 | 0.807 | 0.982 |
| mpv, `target-peak=406` | 0.227 | 0.413 | 0.638 | 0.784 | 0.973 |
| mpv, `target-peak=203` | 0.191 | 0.361 | 0.597 | 0.761 | 0.973 |

At 1000 nits mpv tracks QuickTime to within 0.01 in linear light, which is one to two code values
of an 8-bit capture. At 406 nits — headroom times 203, the BT.2408 graphics white — the picture is
a fifth to a quarter darker than QuickTime. That settles it: `target-peak` is the panel's peak, not
the headroom over graphics white.

## Driver findings

Measured with the same file, options and window on both drivers. MoltenVK is the comparison driver
only; it is never bundled.

| | KosmicKrisp (26.3.2) | MoltenVK (1.4.2) |
|---|---|---|
| Device name in the mpv log | KosmicKrisp | MoltenVK |
| Swapchain format for a PQ layer | `bgr10a2Unorm` (`VK_FORMAT_A2R10G10B10_UNORM_PACK32`) | the same |
| Layer colour space, HDR file | `ITUR_2100_PQ` | `ITUR_2100_PQ` |
| EDR flag, HDR file | **off** | on |
| EDR flag, SDR file | off | off |
| `video-target-params` | `bt.2020`/`pq` | `bt.2020`/`pq` |
| `hwdec-current` | `no` | `no` |

The signalled colour space is right on both drivers; only the EDR flag differs, and the two
drivers' layer code says why:

- KosmicKrisp, Mesa 26.3.2 (`src/vulkan/wsi/wsi_common_metal_layer.m`,
  `wsi_metal_layer_configure`): sets the colour space from the swapchain colour space, then sets
  `metal_layer.wantsExtendedDynamicRangeContent = wants_edr && vk_format_is_float(format)`. HDR10
  ST2084 maps to `kCGColorSpaceITUR_2100_PQ` with `wants_edr` true, but the float-format condition
  fails for the 10-bit swapchain, so the flag stays off.
- MoltenVK 1.4.2 (`MoltenVK/MoltenVK/GPUObjects/MVKSwapchain.mm`): chooses the layer's colour space
  and the flag from the swapchain colour space alone, `kCGColorSpaceITUR_2100_PQ` with
  `wantsExtendedDynamicRangeContentMVK = YES` for `VK_COLOR_SPACE_HDR10_ST2084_EXT` and for
  `HDR10_HLG_EXT`, with no format condition.

Same format, same colour space, one driver applies an extra condition the other does not. mpv's
mac layer only mirrors what the driver wrote into the `CAMetalLayer`, which is why its log agrees.

Two things follow, and both are why `ViewLayer` re-derives the flag in its own setters rather than
trusting the driver. KosmicKrisp rewrites the pixel format, the colour space and the flag on every
resize, so a flag set once does not survive a window resize. And after an HDR file is followed by an
SDR one, the driver leaves extended dynamic range metadata of 0 nits on the layer: the layer-state
line should then read an SDR colour space, the flag off and that zero-nit metadata, and an SDR file
must not inherit the previous file's peak. The checks read the flag and the colour space, and the
metadata is logged so this case is visible rather than silent.

What that costs is smaller than the plan feared, on this panel at least. The same paused frame,
captured from the screen on each driver and read back in linear light, gives 0.296 / 0.479 / 0.680 /
0.807 / 0.982 for the five patches on KosmicKrisp and 0.301 / 0.485 / 0.680 / 0.815 / 0.982 on
MoltenVK: the same picture to within a code value. macOS appears to honour a PQ-tagged layer
whether or not the flag is set, so the missing flag shows up as a contract deviation rather than as
a visible fault here. A screen capture cannot settle the absolute brightness of the two cases,
because extended-range highlights are clipped into SDR when the capture is written, so the flag
stays set in the fork as C2 requires and the difference is re-measured through the `layer-state:`
line and at the human checkpoint.

`ViewLayer` therefore derives the flag from the colour space in both of its setters, as contract C2
requires, rather than trusting the driver. If that proves fragile the one-line Mesa patch in
`patches/mesa/` is the fallback.

Other things worth knowing:

- KosmicKrisp's surface advertises the full colour-space set on five formats, HDR10 ST2084 and HLG
  included, so the available formats are not a limit on either driver.
- `hwdec-current` reads `no` for a 10-bit HEVC file when mpv is given no `--hwdec` option or
  `--hwdec=videotoolbox`; with `auto-safe` or `videotoolbox-copy` it reads `videotoolbox-copy` (see
  the decode findings in the plan). None of the measurements here depend on which, but the
  endurance run does, so it must name its setting.
- The first `vkCreateDevice` on KosmicKrisp took 17 seconds, every later one under a second: it is
  the shader cache being built, not steady-state behaviour.
- A cold start drops frames: the embedding spike measured 10 to 15 dropped frames while shaders and
  pipelines compile. Every drop-count number here and in the acceptance checks therefore has to come
  from a run under the bench lock, and has to say whether it was the first run after a shader cache
  change (cold) or a repeat (warm).
- The EDR flag lands after the first frame, sometimes a second or two later (one HLG run on
  MoltenVK still read `inactive` five seconds in and read `active` on a repeat). Anything that
  reads the layer state has to wait for it rather than sample once.
- `vo-passes` lists a `peak detection` pass for HDR10 and not for HLG, which reads backwards until
  you follow libplacebo's gate (`hdr_update_peak` in `src/renderer.c`). The pass runs only when the
  source's peak exceeds the target's. For PQ the source peak is the transfer's nominal 10000 nits,
  always above a 1000 nit target, so HDR10 gets the pass. For HLG libplacebo uses the metadata's
  `max_luma` instead, and the HLG clip carries no `max-cll`, so its peak reads as zero and the pass
  is skipped. An HLG file with `max-cll` set would show it. The acceptance check therefore requires
  the pass on the HDR10 clips and requires its absence on this HLG clip.
- macOS maps a PQ layer into the headroom with a knee rather than clipping: the 203-nit patch
  lands at 0.49 in linear light on a screen capture and 1000 nits just under 1.0, while the
  patches below them keep their spacing. That curve is the window server's, and matching QuickTime
  means feeding it the same absolute luminances QuickTime feeds it.

## Brightness

Measured on a static frame, brightness set through DisplayServices and restored afterwards:

| Display brightness | Potential headroom | Live headroom | Captured patches (linear) |
|---|---|---|---|
| 100% | 2.0 | 1.667 | 0.296 / 0.479 / 0.680 / 0.807 / 0.982 |
| 95% | 2.0 | 1.667 | the same |
| 50% | 2.0 | 2.000 | the same |

What that says is what the readings say and no more: the live headroom stays at or above 1.38 with
EDR content on screen, the renderer's readings do not change with brightness, and the captured
patches are identical at the three levels. A screen capture cannot show whether the panel is
clipping — extended-range highlights are folded into SDR when the capture is written — so whether
the picture is crushed or clipped at 100% brightness is a question for the human checkpoint, not for
this measurement. The reported failure mode (an active EDR layer crushing the picture at zero
headroom) was not reached: live headroom never fell to 1.0 while HDR content was on screen.

The fallback in C2 is implemented in the HDR extension rather than left to a document: `HDR`
output drops to the SDR target when the live headroom reaches 1.0 and comes back at 1.05, so a
display that sits on the threshold does not flap. The observer that recomputes it on a
`didChangeScreenParametersNotification` runs on every notification but only acts when the decision
would flip, because that notification arrives at a high rate during a brightness ramp.

The fallback in C2 (switch to the SDR target when live headroom is 1.0) therefore stays as a guard
for a state this panel does not reach, with hysteresis, rather than as a routine path. Both
`NSScreen` values change at a high rate once EDR engages, so the observer that recomputes them is
debounced; IINA already avoids reacting to every screen-parameters notification for this reason.

## The user's files

Read over IPC with the C2 option set, standalone mpv on MoltenVK:

| File | Content | Source | Target | Target peak |
|---|---|---|---|---|
| `dv-p5-lg-amaze` | Dolby Vision profile 5, 60 fps | bt.2020/pq, sig-peak 19.70 | bt.2020/pq | 3999.7 nits |
| `dv-p81-jellyfin-pattern` | Dolby Vision profile 8.1 pattern | bt.2020/pq, max-cll 244 | bt.2020/pq | 1000.6 nits |
| `hdr10plus-ffpictures-lake` | HDR10+ | bt.2020/pq, max-cll 1000 | bt.2020/pq | 1000.0 nits |

The profile 5 file reaches a 3999.7 nit target from its Dolby Vision metadata alone: it carries no
`max-cll`, so the peak comes from the RPU through libplacebo's reshaping. With the display's own
peak given explicitly (1000 nits here) that content is tone-mapped into the panel instead, which is
what the app does.

`target-colorspace-hint-mode` does not change any of these readings. To make the primaries rule
testable I rewrote the HEVC VUI of `hdr10-patches` to Display P3 primaries with a PQ transfer: the
source reads `display-p3`/`pq`, and the target reads `bt.2020`/`pq` in both modes, because
`target-colorspace-hint-strict` (on by default) makes the negotiated swapchain win over the file.
The mode therefore stays at its default, `target`.

## Pending

- The QuickTime reference frames for the three user files (W1 step 3). QuickTime refuses to render
  a document in a background instance here: `open -g -n` gives a 700x270 placeholder window that
  never loads the file. The reference that did work is the generated patch clip, captured from
  QuickTime and compared with mpv in the calibration table above; the real-content comparison
  belongs at human checkpoint 2.
- The values above are standalone mpv's. The fork's own readings, including the `layer-state:`
  lines the checks read, arrive with W2 once the Metal layer and the embedding context exist.
