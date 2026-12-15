# HDR

What this fork does with high dynamic range video, what the drivers do underneath it, and how each
number here was measured. Every claim names the file and line it comes from — a bare path is in this
repository, and a citation naming Mesa is to its 26.3.2 source, which is not vendored here. Anything I
have not measured is marked **untested**.

The measurements come from the built-in panel of the M5 MacBook Air this fork is developed on (macOS
27.3), from macOS 27 standalone mpv 0.42.0 on KosmicKrisp 26.3.2 with MoltenVK 1.4.2 as a comparison
driver that is never bundled, and from `scripts/hdr-check.sh`, the acceptance harness whose rows cover
exactly the HDR behaviour described below. No HDR display is attached, so the XDR case is untested and
its numbers will differ.

## What counts as HDR

`VideoView.isHDRVideo()` reads mpv's `video-params/gamma` and
`video-params/primaries`:

| Transfer function | Primaries | Treated as |
|---|---|---|
| `pq` or `hlg` | `bt.2020` or `display-p3` | HDR |
| `pq` or `hlg` | `bt.709` | standard range |
| `pq` or `hlg` | anything else | standard range, `Unsupported color space: …` logged as a warning |
| anything else | anything | standard range |

`video-params/sig-peak` is read and logged in `isHDRVideo()` but does not change the decision.

Dolby Vision has no separate path. A profile 5 or 8 file presents as `bt.2020/pq` and is treated as
ordinary PQ video; profile 8.4 presents as PQ too, because mpv reads it through its Dolby Vision
record, so it does not reach the HLG path even though its base layer is HLG. With the record stripped
(`--vf=format:dolbyvision=no`) the same file reports `out=bt.2020/hlg` and is about a third as bright —
which of the two is right is a visual call against QuickTime that has not been made (**untested**).

## What I ask the video output for

`requestEdrMode()` sets these, and `setToneMappingForHDR()` sets the peak:

| Content | `target-colorspace-hint` | `target-trc` | `target-prim` | `target-peak` |
|---|---|---|---|---|
| SDR | off, with `target-trc`/`target-prim` back to `auto` (`setToneMappingForSDR()`) | `auto` | `auto` | `auto` |
| P3 or BT.2020 primaries in standard range, on a P3 display | on (`setToneMappingForSDR()`) | `srgb`, with `treat-srgb-as-power22=no` | `display-p3` | `auto` |
| HDR10 (PQ, BT.2020) | on | `pq` | `bt.2020` | display peak, below |
| HLG | on | `hlg` | `bt.2020` | display peak |
| Dolby Vision profile 5 / 8 | on | `pq` | `bt.2020` | display peak |

`target-colorspace-hint` is what makes the driver negotiate an extended-range swapchain; `auto` is not
used because mpv does not implement it on macOS.

**Why wide gamut video in standard range gets a Display P3 target.** With the hint off the swapchain is sRGB, so mpv squeezed a
P3 file into sRGB before macOS saw it. The layer is now tagged Display P3 and the squeeze is gone. The
`treat-srgb-as-power22=no` is what keeps the brightness: macOS decodes the layer with the piecewise sRGB
curve, and mpv's default encodes a pure 2.2 power. Measured off-screen on the shipped libraries, as
10-bit drawable values for the same grey patches:

| Target | 5/255 | 10/255 | 20/255 | 48/255 | 128/255 | 208/255 |
|---|---|---|---|---|---|---|
| sRGB, as before | 20 | 40 | 81 | 194 | 515 | 836 |
| Display P3, mpv's default curve | 44 | 65 | 104 | 208 | 512 | 832 |
| Display P3, `treat-srgb-as-power22=no` | 13 | 31 | 77 | 194 | 516 | 837 |

BT.709 files, and any file on a display that cannot show P3, keep the sRGB target. An HDR file shown in
standard range takes the P3 one: on the patch clip the greys from 100 to 1000 nits move by at most 6 of
1023. The comparison with QuickTime on the panel has not been made (**untested**).

**Tone mapping detail.** The app sets `hdr-peak-percentile=99.995` and `hdr-contrast-recovery=0.30`, the HDR
half of mpv's `high-quality` profile, before the user's own options. The 100 to 1000 nit greys are unchanged
by it. The scaler half is left out: the upscaler plugin already sets `ewa_lanczossharp` when it enlarges a video, and Dolby Vision
4K60 at 3420x2148 already drops frames with the default scaler (71 to 297 of about 720 over four runs,
against 180 to 505 with it and 10 to 319 with the HDR half alone).

**Why `bt.2020` and not the file's primaries.** The driver tags the layer from the swapchain, and a PQ
swapchain is BT.2020, so asking mpv for Display P3 output into a BT.2020-tagged layer would make macOS
shift the colours. This is testable rather than theoretical: I rewrote the HEVC VUI of the patch clip
to Display P3 primaries with a PQ transfer, and the source reads `display-p3`/`pq` while the target
reads `bt.2020`/`pq` in both hint modes, because `target-colorspace-hint-strict` (on by default) makes
the negotiated swapchain win over the file.

**Why HLG keeps its own transfer.** The system decoders hand HLG frames to the compositor tagged
`ITU_R_2100_HLG` — that is the attachment on the decoder's own buffers for the iPhone clips used here,
read before any conversion — and a HLG-tagged layer is shown in that curve. Conforming it to PQ on the
way out would add a second transfer pair and move content QuickTime renders on the HLG curve onto the
PQ one. `hdrTransfer()` reads `video-out-params/gamma` for this rather than `video-params`, because a
filter can change the transfer and only the output parameters show it.

## Peak luminance

`displayPeakLuminance()` multiplies a headroom by 500 nits, the reference
white an extended range value of 1.0 stands for on Apple's built-in panels (`referenceWhiteLuminance`). It prefers the
**live** headroom while it is above 1.0 and falls back to the potential one, and it adopts a new peak
only when it moves more than 100 nits, so a brightness ramp does not make the tone-mapping target
wobble (`displayPeakHysteresis`). A `target-peak` set in Settings replaces the calculation
entirely.

That the peak is the panel's peak and not the headroom over graphics white was settled by measurement,
not by preference. The patch clip has patches at 100, 203, 400, 600 and 1000 nits, PQ, BT.2020; the
same frame captured from the screen and read back in linear light:

| Frame | 100 | 203 | 400 | 600 | 1000 |
|---|---|---|---|---|---|
| QuickTime Player | 0.305 | 0.490 | 0.691 | 0.819 | 0.999 |
| mpv, `target-peak=1000` | 0.296 | 0.479 | 0.680 | 0.807 | 0.982 |
| mpv, `target-peak=406` | 0.227 | 0.413 | 0.638 | 0.784 | 0.973 |
| mpv, `target-peak=203` | 0.191 | 0.361 | 0.597 | 0.761 | 0.973 |

At 1000 nits mpv tracks QuickTime to within 0.01 in linear light, one to two code values of an 8-bit
capture. At 406 nits — headroom times the BT.2408 graphics white of 203 — the picture is a fifth to a
quarter darker than QuickTime.

## Why the layer's tag comes from the swapchain

The app does not write the layer's colour space or its extended-range flag any more: `requestEdrMode()`
only tells mpv what the display can show, and the comment on `setICCProfile()`
says so explicitly. The driver tags the layer on every swapchain configure, mapping
the negotiated `VkColorSpaceKHR` to a `CGColorSpace` — HDR10 ST2084 to `kCGColorSpaceITUR_2100_PQ`,
HDR10 HLG to `kCGColorSpaceITUR_2100_HLG` (Mesa `src/vulkan/wsi/wsi_common_metal_layer.m:106`,
`:110`) — and writes it into the layer at `:176`. So the tag a presented frame carries describes the
swapchain the video output negotiated, and `target-colorspace-hint` is the app's only lever on it.

## The extended-range flag, and why the layer class overrides the driver

The driver sets `wantsExtendedDynamicRangeContent` as `wants_edr && vk_format_is_float(format)`
(`wsi_common_metal_layer.m:177`). The swapchain format on this path is `bgr10a2Unorm`
(`ViewLayer`), not a floating-point format, so the flag comes out **off** for a PQ or HLG
layer. Measured, on the same file and options, with MoltenVK alongside as the control:

| | KosmicKrisp 26.3.2 | MoltenVK 1.4.2 |
|---|---|---|
| Swapchain format for a PQ layer | `bgr10a2Unorm` | the same |
| Layer colour space, HDR file | `ITUR_2100_PQ` | `ITUR_2100_PQ` |
| EDR flag, HDR file | **off** | on |
| EDR flag, SDR file | off | off |

Same format, same colour space, one driver applies an extra condition the other does not. `ViewLayer`
therefore derives the flag from the colour space in both of its setters
(`ViewLayer`'s `colorspace` and `wantsExtendedDynamicRangeContent` setters) rather than trusting the driver, and the events that forced the
decision were measured ones: the driver rewrites the format, colour space and flag on every resize, so
a flag set once does not survive one; and after an HDR file is followed by an SDR one the driver leaves
zero-nit extended-range metadata on the layer, so an SDR file must not inherit the previous file's peak.
The colour spaces that count as extended range are `itur_2100_PQ`, `itur_2100_HLG`, `displayP3_PQ` and
`displayP3_HLG` (`extendedDynamicRangeColorSpaces`), with a reentrancy guard so the result does not depend on the order the
driver writes them.

What the missing flag costs on this panel is less than the plan feared: the same paused frame captured
from the screen on each driver gives 0.296 / 0.479 / 0.680 / 0.807 / 0.982 on KosmicKrisp against
0.301 / 0.485 / 0.680 / 0.815 / 0.982 on MoltenVK. macOS appears to honour a PQ-tagged layer whether or
not the flag is set. A screen capture cannot settle the absolute brightness of either case, because
extended-range highlights are folded into SDR when the capture is written, so the difference is left to
the `layer-state:` line and the human check.

## Reading the layer state

Every colour change writes one line, only when the values differ (`ViewLayer`):

```
layer-state: pixel-format=94 color-space=kCGColorSpaceITUR_2100_PQ edr-flag=true edr-metadata=set
```

`pixel-format=94` is `BGR10A2Unorm`. Turn on *Advanced settings* and *Enable logging* in Settings →
Advanced to get the session log at `~/Library/Logs/io.github.marspater.iina-metal/<timestamp>_<code>/`,
with mpv's own `mpv.log` beside `iina.log`. `scripts/hdr-check.sh` reads exactly this line for the
rows it runs against the app, and mpv's own layer log for the standalone rows.

Two practical traps, both measured: the flag lands after the first frame, sometimes a second or two
later, so anything reading the layer state has to wait rather than sample once — the code allows 1.5 s
for the headroom grant (`headroomGrantDelay`); and macOS gives no headroom to a window it is not
showing, so a covered or hidden window reads live headroom 1.0 whatever the panel can do (`headroomAllowsHDR()`).

## The standard-range fallback, and when it fires

Three things can end on the SDR target, and the second one is the live headroom:

1. **Potential headroom.** `maximumPotentialExtendedDynamicRangeColorComponentValue` at or below 1.0
   means the panel cannot do EDR at all; `requestEdrMode()` returns `false` and logs
   `HDR video was found but the display does not support EDR mode` (`requestEdrMode()`).
2. **Live headroom.** `headroomAllowsHDR()` reads
   `maximumExtendedDynamicRangeColorComponentValue`. While HDR is engaged, a live value of 1.0 means no
   headroom right now: the decision drops to the SDR target with `Live headroom is 1.0; dropping to the
   SDR target` and remembers that it was suspended. It comes back only on an explicit trigger — a file
   load, a preference change, a window move or the window becoming visible — which clears the
   suspension and engages HDR at whatever headroom is live; if the live value is still 1.0 the check
   1.5 s later drops it again. There is no resume threshold: live headroom reads 1.0 while nothing
   asks for extended range, so no value could be waited for.
3. **The user switched HDR off** for the window. The decision takes the SDR path, which returns the
   target to `auto` and clears the HDR target a previous file left. The sidebar switch still reports
   HDR as available, because it is computed from the file and the potential headroom alone.

The outcomes differ in tone mapping:

| Outcome | Tone mapping | Layer tag | `hdrAvailable` |
|---|---|---|---|
| HDR file, HDR on, headroom | `setToneMappingForHDR()` (`applyEdrDecision()`) | PQ or HLG | true |
| HDR file, HDR switched off | `setToneMappingForSDR()` | Display P3 for P3 or BT.2020 primaries on a P3 display, else sRGB; the ICC path runs | true |
| HDR file, panel can show EDR but has no live headroom | `setToneMappingForSDR()` (`applyEdrDecision()`) | as above | true |
| HDR file, panel without EDR | `setToneMappingForSDR()` (`applyEdrDecision()`) | as above | false |
| Not a HDR file | `setToneMappingForSDR()` (`applyEdrDecision()`) | as above | false |

Without a P3 target, `setToneMappingForSDR()` turns `target-colorspace-hint` off and returns `target-trc` and
`target-prim` to `auto`. Either way it returns
`target-peak`, `tone-mapping` and `tone-mapping-param` to `auto`/`default`, or to mpv's defaults when
tone mapping is off. An HDR file that ends here keeps the target peak, algorithm and parameter the user
set; an SDR file gets `auto`.

### What the fallback costs on this panel

On this panel the fallback did not fire with content on screen, and that is a measurement rather than an
assumption:

| Display brightness | Potential headroom | Live headroom | Captured patches (linear) |
|---|---|---|---|
| 100% | 2.0 | 1.667 | 0.296 / 0.479 / 0.680 / 0.807 / 0.982 |
| 95% | 2.0 | 1.667 | the same |
| 50% | 2.0 | 2.000 | the same |

Live headroom stayed above 1.0 in every reading — 1.667 at 100% and 95% brightness, 2.0 at 50% — the
renderer's readings did not change with brightness, and the captured patches were identical at the
three levels. A screen
capture cannot show whether the panel is clipping there — highlights are folded into SDR when the
capture is written — so whether the picture is crushed at 100% brightness is a question for the human
check, not for this measurement.

One consequence worth knowing: the same reading drives `target-peak`, so the tone-mapping peak follows
the live headroom and is 1000 nits at 50% brightness and about 834 nits at 100% on this panel. While
HDR is engaged, a screen notification re-applies the peak once it has moved more than 100 nits.

## What a user can expect

**A panel that cannot do extended range at all** (potential headroom 1.0): no EDR. HDR files are
tone-mapped into standard range with `target-peak=auto` unless the user fixed a peak, the layer is
tagged with the swapchain's standard-range colour space, and the app logs
`HDR video was found but the display does not support EDR mode`.

**A panel that reports potential headroom above 1.0 but is not an XDR panel** — the M5 MacBook Air,
potential 2.0: HDR engages and stays engaged, the layer is tagged `ITUR_2100_PQ` and the film is
tone-mapped to the panel's peak. On the patch clip that reproduces QuickTime Player within one to two
code values of an 8-bit capture.

**A true XDR panel**: **untested**. I have no such display on this machine.

Two other things worth expecting: a cold start drops frames while shaders and pipelines compile (10 to
15 frames measured), and the first `vkCreateDevice` on KosmicKrisp took 17 seconds while the shader
cache was built, with every later one under a second. Any drop count therefore has to say whether it
was the first run after a shader cache change.

## What I have not verified

- HDR on an XDR display, including whether the peak calculation is right there.
- HLG appearance against QuickTime for real content. The reference frames for the three user test files
  do not exist yet: QuickTime refuses to render a document in a background instance on this machine
  (`open -g -n` gives a placeholder window that never loads the file), so only the generated patch clip
  has a QuickTime reference.
- The HLG-base Dolby Vision 8.4 choice described above.
- The full-screen, Picture-in-Picture and mini-player HDR legs of `scripts/hdr-check.sh`: they need
  `--ui` and Accessibility permission and have not been run.
- The 20-minute endurance row (`--endurance`).
- Whether the flag derivation is still needed on a driver that sets the flag itself; MoltenVK does, and
  the override is harmless there.
- Any behaviour on a second display.
