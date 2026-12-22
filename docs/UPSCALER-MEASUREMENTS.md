# Upscaler measurements

**A dated snapshot.** Measured on 19 December 2026 on an Apple M5 (built-in Liquid Retina display, AC
power) with Homebrew mpv 0.42.0 (libplacebo 7.387.0), `--vo=gpu-next --gpu-api=vulkan
--gpu-context=macvk`, using the KosmicKrisp driver shipped inside IINA Metal 1.5.3
(`VK_DRIVER_FILES` pointed at the app's own ICD manifest). Every chain and every mpv option came from
the Upscaler plugin's `planner.js`, applied over mpv's JSON IPC the way `main.js` applies them. The
quality scores and GPU times used 3.0.8 plans with the changes below applied by hand; the frame-drop
test and the compressed-source scores ran the 3.0.9 planner itself. These numbers chose the defaults
in Upscaler 3.0.9.

Evidence rule, as in [`gate-results.md`](gate-results.md): a row counts only when each shader of its
chain shows its own pass in `vo-passes` in that same run. All rows below passed it.

## Frame drops

This decides. Paced playback (normal timing) of a generated test clip in a 3400×1912 window, 25
seconds per chain after a 3-second settle, counting `frame-drop-count`. No run had delayed frames or
decoder drops.

| Source | FSRCNNX-16 | RAVU-Zoom | NNEDI3 + RAVU |
|---|---|---|---|
| 1920×1080, 24 fps | 4 | 1 | 0 |
| 1920×1080, 60 fps | **856 of 1500** | 1 | 24 |
| 854×480, 24 fps | 0 | 0 | 1 |
| 854×480, 60 fps | 12 | 1 | 7 |

At 1080p FSRCNNX doubles to 3840×2160 and SSimDownscaler brings it back, which a 60 fps source cannot
afford, so HD keeps RAVU-Zoom. At 480p FSRCNNX works on a small frame and keeps up.

## Picture quality

Method: 8 photos from the Kodak test set (kodim01, 03, 05, 08, 13, 15, 19, 23; kodim19 rotated),
cropped to 768×504, shrunk with bicubic to 1.5×, 2×, 3× and 4× smaller, encoded losslessly as 4:2:0
H.264, and upscaled back to 768×504 by mpv. Each result is compared with mpv's own 1:1 rendering of
the full-size photo, so colour handling cancels out. Figures are the mean PSNR difference from mpv's
default scaler (spline36, no shaders), over the 8 photos.

| Chain (3.0.9 order) | 1.5× | 2× | 3× | 4× |
|---|---|---|---|---|
| FSRCNNX-16 | **+0.96** | **+1.61** | **+0.94** | **+0.75** |
| RAVU-Lite | −0.50 | +0.59 | +0.43 | +0.37 |
| RAVU-Zoom | +0.33 | +0.42 | +0.27 | +0.26 |
| NNEDI3 + RAVU | +0.33 | +0.06 | +0.21 | +0.18 |
| NNEDI3-64 | −1.20 | +0.06 | +0.18 | +0.14 |

FSRCNNX beat mpv's default on 7 of 8 photos at 1.5× and on all 8 at every other ratio.

The same photos encoded at x264 CRF 28 instead, closer to real low-resolution video, through the 3.0.9
low-res plans (in brackets: photos that beat mpv's default):

| Chain | 2× | 3× | 4× |
|---|---|---|---|
| FSRCNNX-16 | **+1.05** (8/8) | **+0.70** (8/8) | **+0.57** (8/8) |
| RAVU-Zoom | +0.37 (8/8) | +0.26 (8/8) | +0.24 (8/8) |
| NNEDI3 + RAVU | +0.16 (7/8) | +0.24 (7/8) | +0.20 (7/8) |
| NNEDI3-64 | +0.16 (7/8) | +0.22 (7/8) | +0.17 (7/8) |

FSRCNNX keeps its lead with compression artefacts in the source, so it is the low-res default.

### NNEDI3 sat half a pixel off at an exact 2×

At 2× NNEDI3-64 scored −1.97 dB, worse than no shader at all. Shifting its output against the
reference showed the best match at half an output pixel in both axes. The shader declares that offset
(`//!OFFSET -0.5`), but mpv applies it only in its final scaler, which `scaler-resizes-only=yes` (the
default) skips when nothing is left to resize. With `scaler-resizes-only=no` the same frames scored
+1.3 to +2.6 dB better (mean +1.9) on all four photos tried, and 2× rose to +0.06 dB. 3.0.9 sets it to
`no` only while NNEDI3 is in the chain. That fixes the exact-2× case only: at 1.5× NNEDI3 still scores
−1.2 dB, where its pass doubles past the window and the result is shrunk back.

### CfL Chroma first

Placed after a luma prescaler, CfL downscales the already enlarged luma again. Moving it to the
front of the chain was never slower and scored within −0.02 to +0.14 dB of the old order in
every chain and ratio. Live action chains now start with it.

### Does CfL Chroma help at all?

The same chains with and without CfL, PSNR of the colour channels (U / V) against the reference, mean
of 8 photos:

| Case | With CfL | Without |
|---|---|---|
| FSRCNNX-16, 2×, CRF 28 source | 42.87 / 42.51 | 42.52 / 42.29 |
| FSRCNNX-16, 3×, CRF 28 source | 41.24 / 40.64 | 40.60 / 40.13 |
| RAVU-Zoom, 3×, lossless source | 44.58 / 43.48 | 43.56 / 42.72 |
| No enlarging (1:1), against the original photo | 47.48 / 47.16 | 48.43 / 48.19 |

CfL gains 0.2 to 1.0 dB when the video is enlarged and loses about 1 dB at 1:1, so it belongs in the
upscaling chains and not in standby. Luma does not change.

### Deband

Turning deband off changed scores by at most 0.1 dB, so the current settings remove no detail from
clean photos. The test images have no banding, so this says nothing about how well deband removes it;
the settings stay as they were.

## GPU time

Method: a generated test clip played in a window of the stated size, rendered unpaced (`--untimed
--vulkan-swap-mode=immediate`) so the GPU stays at full clock. Paced 24 fps playback let the GPU clock
down and inflated the same chain's time more than tenfold. The figure is the sum of the `vo-passes` averages
(GPU milliseconds per frame), the median of 5 runs, with all chains of a case interleaved. These times
rank chains; the drop test above decides whether one keeps up.

| Source → output | RAVU-Zoom | NNEDI3-64 | FSRCNNX-16 |
|---|---|---|---|
| 854×480 → 2560×1440 | 6.4 ms | 9.5 ms | 1.4 ms |
| 854×480 → 3400×1912 | 9.2 ms | 11.9 ms | 2.5 ms |

CfL Chroma first, against after (medians of 5, ms):

| Case | Chain | After | First |
|---|---|---|---|
| 854×480 → 3400×1912 | RAVU-Zoom | 14.9 | 13.0 |
| 854×480 → 3400×1912 | NNEDI3-64 | 18.3 | 18.1 |
| 1280×720 → 2560×1440 | RAVU-Zoom | 11.3 | 10.7 |
| 1280×720 → 2560×1440 | FSRCNNX-16 | 11.2 | 8.7 |
| 1280×720 → 2560×1440 | RAVU-Lite | 6.2 | 4.9 |
| 1920×1080 → 3400×1912 | RAVU-Zoom | 16.5 | 16.2 |
| 1920×1080 → 3400×1912 | FSRCNNX-16 | 11.9 | 11.7 |
| 1920×1080 → 3400×1912 | RAVU-Lite | 8.7 | 7.9 |

Absolute times moved by up to a third between separate runs (the two tables came from different
runs), so compare figures within one table only.

### Not changed

- **Final resize after a 2× shader.** Replacing `ewa_lanczossharp` with `lanczos` or `spline36` gave no
  consistent saving; differences fell inside run-to-run noise.
- **A lighter NNEDI3 (nns32).** NNEDI3 is the weakest choice on quality at every ratio, which a smaller
  network cannot fix, so it was not added.

### Not covered

- HDR sources: no HDR clip went through the FSRCNNX low-res chain.
- Real video: the scores come from still photos, the drop test from a generated clip.

## Other render options, measured the same day

None of these changed a default. They are recorded so the next attempt starts from the numbers.

**Cheaper chroma while the plugin stands by.** When the window is not larger than the video, mpv
upscales 4:2:0 chroma to full size with Lanczos before it shrinks the picture.

| Case | Lanczos chroma | Bilinear chroma |
|---|---|---|
| GPU time, 3840×2160 HDR10 into 3420×2148 | 7.6 ms | 4.4 ms |
| GPU time, 3840×2160 HDR10 into 1920×1080 | 7.5 ms | 2.9 ms |
| Luma score at half size, against a Lanczos or area reference | 36.41 / 36.62 dB | 36.41 / 36.62 dB |
| Colour difference between the two renders, half size to 1:1 | | 54.3 to 56.4 dB |

The saving looks free, but standby promises to leave the player's settings alone (tests in
`planner.test.js` and `plugin.test.js` pin it), and nothing tied the saving to fewer dropped frames.

**4K60 HDR.** A generated 3840×2160 60 fps HDR10 clip, with the app's HDR options, in a 3420×2148
window, paced, 15 s per run: 0 dropped frames of 900 with the app's settings, and 0 to 19 with peak
detection or contrast recovery turned off. The Dolby Vision drops in [`HDR.md`](HDR.md) were not
reproduced: they came from Dolby Vision files in the app itself, not a generated clip in standalone mpv.
No run showed a peak-detection pass in `vo-passes`, so the option rows prove nothing about those
passes. Chroma upscaling took about 5.5 of the 8 ms.

**Motion interpolation.** On this 60 Hz panel, `video-sync=display-resample` with `interpolation`
engaged (video speed correction 1.001, `frame mixing (2 frames)` in 20% of `vo-passes` samples). With
the RAVU-Zoom chain on 1080p24 in a 3420×2148 window, though, it added 9 to 21 delayed frames per 18
seconds against none with the default sync: random hitches in place of a regular 3:2 cadence. At 4K24
HDR10 without shaders it added 0 to 2. It stays an advanced option. Standalone mpv, runs not
interleaved.

**Automatic downscaling in Live Action.** Downscale mode (CfL + SSimDownscaler) scored 2 to 3 dB better
than mpv's default against a Lanczos reference and up to 2.7 dB worse against an area reference. That
measures resemblance to the reference kernel, not quality. It also doubled GPU time (7.5 → 14.4 ms at
4K → 1080p), so Live Action keeps standing by. Dropping CfL from Downscale mode saves 3.9 ms with no
change in luma; its effect on colour was not scored.

**Shadows in standard-range video.** Grey patches 5, 10, 20, 48, 128 and 208 of 255 as 10-bit output:

| Path | 5 | 10 | 20 | 48 | 128 | 208 |
|---|---|---|---|---|---|---|
| BT.709 file today (hint off, `bt.1886` passed through) | 19 | 42 | 79 | 192 | 514 | 836 |
| Colour-managed sRGB target, BT.709 or P3 primaries | 12 | 33 | 75 | 192 | 515 | 837 |

`treat-srgb-as-power22` does not affect the passthrough path. BT.709 files therefore show deep shadows
brighter than wide-gamut files. Which one is right needs a frame rendered by the system player as a
reference, which [`HDR.md`](HDR.md) could not get either, so this stays open.

## What 3.0.9 changes

- FSRCNNX-16 is the low-res default and is now offered there. HD keeps RAVU-Zoom; FSRCNNX stays an HD
  option, marked as heavy at 60 fps.
- CfL Chroma runs first in every live action chain.
- mpv's final scaler stays on while NNEDI3 is in the chain, so its half-pixel offset is applied.

Saved choices are kept: the new default reaches only users who never picked a low-res scaler.

## CAS 1.0.2 against 1.2, 22 December 2026

This chose the CAS version and the HDR exclusion in Upscaler 3.0.12. CAS ran alone, offscreen, through
the libplacebo and KosmicKrisp shipped in IINA Metal 1.5.4 on the same M5. The picture is a generated
2560×1440 page of code-sized text and thin lines, shrunk in linear light and enlarged back. PSNR in dB against the
full-size render; "none" is libplacebo's Lanczos.

| Source, 2× | None | CAS 1.0.2 | CAS 1.2 |
|---|---|---|---|
| SDR, light on dark | 23.63 | 19.95 | 20.35 |
| SDR, dark on light | 21.27 | 19.08 | 19.25 |
| HDR 203 nits, light on dark | 25.63 | 23.08 | 21.40 |
| HDR 1000 nits, light on dark | 22.83 | 20.25 | 18.28 |

CAS 1.2 scored 0.04 to 0.6 dB higher in all 20 SDR cases (1.33× to 4×) and lower in every HDR case.
PSNR punishes sharpening, so the "none" column does not say that Text mode looks worse with CAS.

Mean light of the HDR text at 2×, against no shader:

| Source | CAS 1.0.2 | CAS 1.2 |
|---|---|---|
| 203 nits, light on dark | −23.4% | −12.1% |
| 1000 nits, light on dark | −32.4% | −20.1% |
| 203 nits, dark on light | −1.0% | −0.2% |
| 1000 nits, dark on light | −1.5% | −0.1% |

Both versions miss the 2% target, so CAS is skipped for HDR. Time per frame was the same within noise:
1.18 and 1.19 ms at 1280×720 → 2560×1440, 2.05 and 2.04 ms at 1920×1080 → 3420×1924.
Real screen recordings were not measured.
