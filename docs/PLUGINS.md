# Bundled plugins

Two plugins ship inside this fork. Both are mine, both live in `bundled-plugins/` as source, and both
end up as archives in `deps/plugins/` that the app installs on first launch. Upstream IINA's three
default plugins (Online Media, OpenSubtitles, User Scripts) are here as well and behave exactly as
they do upstream.

| Plugin | Identifier | Version | Entry |
|---|---|---|---|
| Upscaler | `io.github.marspater.upscaler` | 3.0.0 | `main.js` |
| VR360 | `io.github.marspater.vr360` | 1.0.0 | `src/index.js` |

## How they get into the app

1. `scripts/pack-plugins.sh` packs every directory under `bundled-plugins/` that contains an
   `Info.json` into `deps/plugins/<identifier>.iinaplgz`. A directory without one — the shared
   `bundled-plugins/shaders/` collection, for example — is skipped (`scripts/pack-plugins.sh:1-25`).
2. The Xcode build phase **Pack Plugins** runs that script
   (`iina.xcodeproj/project.pbxproj:2231-2252`), and a separate phase copies the archives into
   `Contents/Resources/plugins` (`iina.xcodeproj/project.pbxproj:2191-2209`). Both fail the build
   rather than warning when the plugin tree or its archive set is missing.
3. At every launch the app installs the packages it has not installed yet, keyed on the set of bundled
   packages and on a per-plugin record of whether it was installed or removed by the user
   (`iina/AppDelegate.swift:291-341`). That is what makes a plugin added to a later build install on the
   next launch, while a plugin you removed stays removed.

An installed copy takes precedence over the bundled one, and the bundled `.iinaplgz` is only read when
the identifier is not already present.

## Upscaler

Photographic and animation prescalers for the GPU renderer, with all their shaders vendored inside
the plugin and no network access. Permissions: `show-osd`, `file-system`.

**Modes** (Settings → Plugins → Upscaler, `bundled-plugins/upscaler/preferences.html:44-48`):

| Mode | Chain |
|---|---|
| Live Action | RAVU-Zoom-AR r3 for 720p–1080p, NNEDI3-64 below that, with CfL chroma protection |
| Animation | ArtCNN C4F16 (Anime4K restore on low-resolution sources) with CfL |
| Text / screen recording | CAS with CfL |
| Downscale | SSimDownscaler with CfL |
| Off | mpv's own scalers |

`Only run upscaler when source is smaller than window` is on by default
(`preferences.html:80`), which is what keeps a 4K file from being upscaled into a 1080p window.

**How it applies shaders.** It appends to mpv's `glsl-shaders` list with `change-list
glsl-shaders append` and removes only the entries it added itself
(`bundled-plugins/upscaler/main.js:269-275`), so a user shader or `mpv360.glsl` in the same list is
left alone. Shader files are resolved through the plugin path token `@plugin/shaders`
(`main.js:18`, `:64`).

**How to tell it is active.** Three independent readings, and the first one is the one I would trust:

```console
# the shader files the plugin appended, in the order mpv will run them
mpv property glsl-shaders
# the passes those shaders actually produced, with their GPU time
mpv property vo-passes
```

The pass names are the shaders' own (`RAVU-Zoom-AR`, `NNEDI3`, `feature map`, `ArtCNN`, `CAS`), and a
shader that is registered but absent from `vo-passes` means its size condition was false — RAVU needs
output/source above 1.0, FSRCNNX above 1.1, ArtCNN above 1.3, NNEDI3 above 1.414. The plugin also
announces itself on the OSD when the chain changes (`Upscaler: RAVU-Zoom-AR`, `Upscaler: Standby
(native / 4K)`, `Upscaler: Off (Default mpv Scalers)`, `bundled-plugins/upscaler/main.js:284-293`).

**Provisional, by the code's own admission.** The two live-action defaults are the candidates a
measurement was set up to compare — RAVU-Zoom-AR against FSRCNNX for HD, NNEDI3-64 against
RAVU-Zoom-AR for low resolution (`bundled-plugins/upscaler/planner.js:93-99`) — so the default can
change. No shader is currently excluded for HDR sources, and every mode still owes a check against
the luminance target (`planner.js:101-102`). **Untested by me:** the HDR luminance behaviour of every
mode, and how the chains look on anything but the clips I had.

## VR360

Plays 3D VR video as a flat 2D picture you can pan and zoom, with no headset involved. The
reprojection runs as an mpv shader (`mpv360.glsl`), so a pan only changes a uniform: there is no CPU
copy of the frame and the hardware decoder is untouched. Permissions: `show-osd`, `video-overlay`,
`file-system`.

**What it handles** (`bundled-plugins/vr360/README.md`):

| | |
|---|---|
| Stereo layouts | side-by-side, over-under, monoscopic, either eye first |
| Projections | 180° and 360° equirectangular, equi-angular cubemap, fisheye (180/190/200/220°) |
| Detection | file-name conventions, container stereo metadata, frame aspect ratio |

Auto-detection is on by default (`autoEnable` in its `Info.json`), and files it does not recognise
are left completely alone. Not every layout/projection pair is usable: monoscopic fisheye,
over-under 180° and side-by-side 360° have no shader value and are reported as unsupported rather
than approximated.

**How to tell it is active.** The OSD says so on the transition — `VR360 on — …`, `VR360 off`,
`VR360: nothing to flatten — no video loaded` (`bundled-plugins/vr360/src/index.js:180-212`) — and
`glsl-shaders` gains `mpv360.glsl` while it is on. The sidebar and overlay controls come from the
plugin's own HTML.

**They know about each other.** The Upscaler detects `mpv360.glsl` in the shader list and steps out
of the way with `Upscaler: VR bypass (mpv360 active)` (`bundled-plugins/upscaler/main.js:286`),
because upscaling a reprojected frame is not what its measurements were for.

**Untested by me:** the VR side on 360° sources. The 180° side-by-side path is the one that has been
measured, with a same-pixel comparison against a reference; everything listed as handled above that I
have not personally played is code I read, not behaviour I saw.
