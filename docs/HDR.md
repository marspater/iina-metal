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
| HLG (any primaries) | `yes` | `pq` | `bt.2020` | display peak | `auto`; the driver's HLG expansion happens before the target transform |
| Dolby Vision profile 5 and 8 | `yes` | `pq` | `bt.2020` | display peak | `auto` |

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
| Swapchain format for a PQ layer | `bgr10a2Unorm` | `bgr10a2Unorm` |
| Layer colour space, HDR file | `ITUR_2100_PQ` | `ITUR_2100_PQ` |
| EDR flag, HDR file | **off** | on |
| EDR flag, SDR file | off | off |
| `video-target-params` | `bt.2020`/`pq` | `bt.2020`/`pq` |
| `hwdec-current` | `no` | `no` |

The signalled colour space is right on both drivers; only the EDR flag differs. KosmicKrisp sets
the flag only for floating-point surface formats, and the swapchain it hands libplacebo for HDR is
10-bit integer, so a PQ layer is tagged PQ and left without the flag.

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
- Both drivers leave `hwdec-current` at `no` for a 10-bit HEVC file on this path, so the decode is
  in software until the Metal-import patch lands. Not an HDR problem, but it changes what the
  endurance run measures.
- The first `vkCreateDevice` on KosmicKrisp took 17 seconds, every later one under a second: it is
  the shader cache being built, not steady-state behaviour.
- The EDR flag lands after the first frame, sometimes a second or two later (one HLG run on
  MoltenVK still read `inactive` five seconds in and read `active` on a repeat). Anything that
  reads the layer state has to wait for it rather than sample once.
- `vo-passes` lists a `peak detection` pass for HDR10 and not for HLG. With `hdr-compute-peak=auto`
  mpv only computes a histogram when the content's peak is unknown; HDR10 carries `max-cll`, and
  the HLG clip does not, so HLG is the case the pass can be checked on. The acceptance check
  therefore looks for the pass on the HDR10 clips.
- macOS maps a PQ layer into the headroom with a knee rather than clipping: the 203-nit patch
  lands at 0.49 in linear light on a screen capture and 1000 nits just under 1.0, while the
  patches below them keep their spacing. That curve is the window server's, and matching QuickTime
  means feeding it the same absolute luminances QuickTime feeds it.

## Brightness

Measured on a static frame, brightness set through DisplayServices and restored afterwards. The
captured picture is identical at 100%, 95% and 50% brightness (0.296 / 0.479 / 0.680 / 0.807 /
0.982 linear for the five patches at every level), so the picture does not move as brightness
changes and nothing is crushed towards black. The reported failure mode — an active EDR layer
crushing the picture when live headroom reaches 1.0 — does not reproduce here: with EDR content on
screen the live headroom measured 1.67 at 100% brightness, 2.0 at 50% and never below 1.38.

The fallback in C2 (switch to the SDR target when live headroom is 1.0) therefore stays as a guard
for a state this panel does not reach, with hysteresis, rather than as a routine path. Both
`NSScreen` values change at a high rate once EDR engages, so the observer that recomputes them is
debounced; IINA already avoids reacting to every screen-parameters notification for this reason.

## Pending

- The user's two HDR files are not in `scratch/media/user/` yet, so the QuickTime reference for real
  content (W1 step 3) and the Display P3 and Dolby Vision primaries check (W1 step 7) have not run.
  The generated clips used above are BT.2020 PQ and BT.2020 HLG only.
- `target-colorspace-hint-mode` (`target` or `source`) cannot be settled on these clips: for
  BT.2020 PQ content both modes produce the same target. The test needs the Display P3 or Dolby
  Vision file.
- The values above are standalone mpv's. The fork's own readings, including the `layer-state:`
  lines the checks read, arrive with W2 once the Metal layer and the embedding context exist.
