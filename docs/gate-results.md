# Gate: the checks a script cannot make

`scripts/verify.sh` gates what can be checked without a player, and `scripts/hdr-check.sh` runs the
HDR rows against a launched app. This page holds what is left: the rules for a valid player
measurement, the deprecation baseline, and the rows nobody has run to a verdict.

## Evidence rule

A row counts only when it proves the feature under test was active: the shader named in mpv's
`vo-passes`, the driver named in the log (`Driver name: KosmicKrisp`), the context read from
`current-gpu-context` (`maclayer`).

For shader rows:

- Append shaders one at a time with `change-list glsl-shaders append`. A comma-joined string is read
  as one file name and fails without changing the picture.
- Use one player launch per chain. In a reused player, `vo-passes` can describe the earlier chain.
- Check the output/source ratio: below a shader's own threshold it contributes no pass although the
  append succeeds.

## Deprecation baseline

`scripts/verify.sh --build-log build.log` counts

```console
grep -cE 'warning:.*deprecat' build.log
```

The baseline is **2 lines, 1 distinct site** (`iina/LegacyMigration.swift:63`, `NSUnarchiver`),
against a ceiling of 10.

## Rows without an accepted verdict

Each needs a window and a person. Time measurements under `scripts/lock.sh`.

| Area | Check |
|---|---|
| Decode | `hwdec-current` on 8-bit H.264 and 10-bit HEVC clips |
| HDR | per-scene peak detection in `vo-passes`; a screenshot against standalone mpv on the same frame (PSNR at least 40 dB); mean luminance with the upscaler on and off (within 2%) |
| HDR | full screen, Picture in Picture and mini player readings (`scripts/hdr-check.sh --ui`); 100% and then 50% display brightness during playback |
| Endurance | 20 minutes of 4K HDR on battery with no dropped or delayed frames (`HDR_CHECK_LAUNCH_ROOT="$PWD/.build" scripts/lock.sh bench scripts/hdr-check.sh --only endurance --endurance`) |
| Plugins | enable the upscaler and VR360, disable VR360, read `glsl-shaders` back |
| Lifecycle | a playlist of video, audio-only, video: no crash and no stale frame |
| Threads | 60 s of playback with continuous resizing under the Main Thread Checker |
| Displays | move a playing window between two displays |
| Accessibility | drive the interface with VoiceOver |
| Install | launch from `/Applications` after a restart ([`RELEASE.md`](RELEASE.md) section 10) |

What has been measured is in [`HDR.md`](HDR.md) and
[`UPSCALER-MEASUREMENTS.md`](UPSCALER-MEASUREMENTS.md).
