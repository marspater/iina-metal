# HDR

How this fork handles high dynamic range video: what it looks for in the file, what it asks the
video output for, why the layer ends up tagged the way it does, what the standard-range fallback is
and when it fires, and what I have and have not verified.

Every claim below names the file and line it comes from. A bare path is in this repository
(`iina/…`, `Configs/…`); a citation naming Mesa or mpv is to their upstream source — Mesa 26.3.2 and
the mpv tree that matches the `libmpv` in `deps/lib` — neither of which is vendored here. Anything I
have not measured is marked **untested** rather than described as working.

## What counts as HDR

`VideoView.isHDRVideo()` (`iina/VideoView.swift:309`) asks mpv for `video-params/gamma` and
`video-params/primaries` and decides:

| Transfer function | Primaries | Treated as |
|---|---|---|
| `pq` or `hlg` | `bt.2020` or `display-p3` | HDR (`iina/VideoView.swift:319-323`) |
| `pq` or `hlg` | `bt.709` | standard range (`iina/VideoView.swift:325-326`) |
| `pq` or `hlg` | anything else | standard range, with `Unsupported color space: gamma=… primaries=…` logged as a warning (`iina/VideoView.swift:328-330`) |
| anything else | anything | standard range |

`video-params/sig-peak` is read and logged (`iina/VideoView.swift:315-316`) but does not change the
decision. There is no per-scene peak detection in the app; mpv's `hdr-compute-peak` is left at its
default, which is `auto`, so libplacebo does the per-scene analysis when the content needs it.

Dolby Vision is not identified as its own thing anywhere in this path. A profile 8.4 file decodes
through libplacebo's reshaping and arrives as ordinary PQ or HLG video, which is why the table above
covers it.

## What I ask the video output for

With HDR found, the display capable and HDR switched on for the window, `requestEdrMode()`
(`iina/VideoView.swift:334`) sets:

| Option | Value | Why |
|---|---|---|
| `target-prim` | the file's own primaries, `bt.2020` or `display-p3` (`iina/VideoView.swift:368`) | the renderer produces in the primaries the file declares |
| `target-trc` | `pq` for both PQ and HLG files (`iina/VideoView.swift:370`) | HLG content is converted to PQ on output, so the display gets one transfer function |
| layer `colorspace` | `CGColorSpace.itur_2100_PQ` for `bt.2020`, `CGColorSpace.displayP3_PQ` for `display-p3` (`iina/VideoView.swift:346-362`) | a tag to match the output |
| layer `wantsExtendedDynamicRangeContent` | `true` (`iina/VideoView.swift:361`) | see below: the driver will not set this for the format in use |

The tone-mapping peak comes from `setToneMappingForHDR()` (`iina/VideoView.swift:397`): the panel's
potential EDR headroom multiplied by a reference white of 500 nits (`iina/VideoView.swift:380-388`),
or a `target-peak` the user fixed in Settings (`iina/VideoView.swift:407-408`), or mpv's `auto` when
neither is available (`iina/VideoView.swift:413-416`). The tone-mapping algorithm and its parameter
are the user's settings, passed through unchanged.

## Why the layer's tag comes from the swapchain, not from the app

The app writes a colour space, and then the driver writes it again. Every swapchain configure
assigns the layer's `colorspace` and `wantsExtendedDynamicRangeContent` itself, on the calling
thread: Mesa's `src/vulkan/wsi/wsi_common_metal_layer.m:176-177`. The
value written there is the colour space of the swapchain that libplacebo negotiated with the
driver, mapped through the table in the same file — HDR10 ST2084 to `kCGColorSpaceITUR_2100_PQ`
(`wsi_common_metal_layer.m:106`), HDR10 HLG to `kCGColorSpaceITUR_2100_HLG` (`:110`), sRGB
non-linear to `kCGColorSpaceSRGB`, and so on.

That write comes after the app's, so the tag a presented frame actually carries describes the
swapchain the video output negotiated, and the app's own write is an early hint the next configure
replaces. This is why the tag is derived rather than declared: the app cannot promise a colour
space the swapchain does not have, and a tag that disagrees with the samples underneath it is worse
than no tag at all.

Whether mpv asks for an extended-range swapchain at all is a separate decision, and on this branch
it does not. mpv passes a colour-space hint to the swapchain only when a target hint is requested
(`video/out/vo_gpu_next.c:82-86` in mpv), and with no hint libplacebo negotiates
a standard-range swapchain. The option that would ask for the hint, `target-colorspace-hint`, exists
in this repo only as an option name (`iina/MPVOption.swift:1483`) and is never set by the app.
So the tag an HDR file ends up with is the swapchain's *standard-range* colour space, not the PQ tag
the app asked for, unless the driver's configure happens to land before the app's write for that
file. Which of the two goes last after a file load is **untested**: I have not read `layer-state:`
back after a full HDR playback on this branch. The section "Reading the layer state" below is how
to check it before quoting either answer as observed behaviour.

### The extended-range flag is mine to derive, because the driver gets it wrong

The driver computes the flag as `wants_edr && vk_format_is_float(format)`
(`wsi_common_metal_layer.m:177`). The surface format on this path is a 10-bit unsigned normalized
integer, `MTLPixelFormat.bgr10a2Unorm` (`iina/ViewLayer.swift:47`), which is not a floating-point
format, so the driver turns the flag **off** even when the swapchain is PQ or HLG. Without the flag
macOS clamps the samples at the display's standard range instead of mapping them through its
headroom, which is exactly the "HDR looks dim" symptom.

`ViewLayer` therefore re-derives the flag from the colour space in both of its property setters —
`colorspace` and `wantsExtendedDynamicRangeContent` (`iina/ViewLayer.swift:133-159`) — with a
reentrancy guard so the result does not depend on the order in which the driver writes the two
properties (`iina/ViewLayer.swift:149`). A colour space counts as extended range when it is one of
`itur_2100_PQ`, `itur_2100_HLG`, `displayP3_PQ`, `displayP3_HLG`
(`iina/ViewLayer.swift:118-123`).

The driver also sets HDR10-style `CAEDRMetadata` unconditionally, with an output scale of 1, whatever
the colour space is (`wsi_common_metal_layer.m:263-266`), so `edr-metadata=set` on an sRGB layer is
expected and does not mean the content is HDR.

## Reading the layer state

Every colour change writes one line, only when the values differ from the last write
(`iina/ViewLayer.swift:165-173`):

```
layer-state: pixel-format=94 color-space=kCGColorSpaceITUR_2100_PQ edr-flag=true edr-metadata=set
```

`pixel-format=94` is `BGR10A2Unorm`. To see the line, turn on *Advanced settings* and *Enable
logging* in Settings → Advanced; the session log is
`~/Library/Logs/io.github.marspater.iina-metal/<timestamp>_<code>/iina.log`, with mpv's own log
beside it as `mpv.log`. mpv's surface negotiation is logged in the same place:

```
[v] Picked surface configuration 36: VK_FORMAT_A2R10G10B10_UNORM_PACK32 + VK_COLOR_SPACE_SRGB_NONLINEAR_KHR
```

## The standard-range fallback, and when it fires

Three paths end on the SDR target:

1. **The panel reports no headroom.** `maximumPotentialExtendedDynamicRangeColorComponentValue` is
   1.0 or less (`iina/VideoView.swift:337-340`), and the app logs
   `HDR video was found but the display does not support EDR mode`.
2. **The user switched HDR off** for the window (`iina/VideoView.swift:342`), which returns `nil`
   rather than `false`. The three-valued return is deliberate: the window is told HDR is *available*
   but not in use (`edrEnabled != false` at `iina/VideoView.swift:298-301`), whereas only `false`
   reports it unavailable.
3. **The file is not HDR** by the test at the top of this page (`iina/VideoView.swift:294-297`).

They do not do the same thing. The decision branches on whether the file is HDR
(`iina/VideoView.swift:290-297`), not on the EDR outcome:

| Path | Layer tag | Tone mapping |
|---|---|---|
| no headroom (1) | not set, `requestEdrMode()` returns `false` | `setToneMappingForHDR()` (`:293`) |
| HDR off (2) | not set, returns `nil` | `setToneMappingForHDR()` (`:293`) |
| file is not HDR (3) | not set | `setToneMappingForSDR()` (`:296`, function at `:436`) |

So only the third path returns `target-peak`, `tone-mapping` and `tone-mapping-param` to
`auto`/`default` (or to mpv's own defaults when tone mapping is off, `:438-449`). The first two keep the
HDR tone-mapping options, including the display peak, and only skip the layer tag and use the
ICC-profile path instead (`iina/VideoView.swift:271-278`).

### What the fallback does not do

It does not consult **live** headroom. The decision uses the panel's *potential* headroom only
(`iina/VideoView.swift:337`). The live value,
`maximumExtendedDynamicRangeColorComponentValue`, is read once, for logging, in
`NSScreen.formEDRMessage` (`iina/Extensions.swift:909-915`), reached from `NSScreen.logEDR`
(`iina/Extensions.swift:895`):

```
EDR: Supported, max potential 2.0, max current 1.0
```

So a panel at a brightness where the live headroom is 1.0 still takes the HDR path. There is no
hysteresis and no re-decision when the live value changes. **Untested:** I have no measurement of
what an HDR file looks like on this branch when the live and potential values differ, which is the
normal state of an XDR panel below full brightness.

## What a user can expect

**A panel that cannot do extended range at all** (potential headroom 1.0, i.e. an ordinary sRGB
display): no EDR. HDR files are tone-mapped into standard range with `target-peak=auto` unless the
user fixed a peak, and the layer is tagged sRGB. This is the well-behaved case.

**A panel that reports potential headroom above 1.0 but is not an XDR panel** — like the M5 MacBook
Air I develop on, which reports potential 2.0 and live 1.0: the app takes the HDR path and sets its
options, but the swapchain is what the layer ends up tagged with (above), so a PQ tag is not
guaranteed to survive. What that does to the picture — tone mapping into a standard-range swapchain
against an EDR-capable display — is **untested**; the two things to watch are `layer-state:` after
playback has settled and the appearance of a known frame next to QuickTime Player's rendering of the
same file.

**A true XDR panel**: untested. I have no such display on this machine, and I will not describe the
result as working on hardware I have not run this on.

## What I have not verified

- HDR output actually reaching an XDR panel with the PQ tag intact.
- Behaviour when the live EDR headroom changes during playback (the code does not react to it).
- HLG appearance after conversion to PQ on a PQ swapchain.
- Per-scene tone mapping (`hdr-compute-peak=auto`) on this path.
- Dolby Vision profile 8.4 end-to-end appearance, as opposed to decoding without an error.
- Whether the driver's `colorspace` write always lands after the app's for every file switch; the
  order is not a documented promise of the driver.
