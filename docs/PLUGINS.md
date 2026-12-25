# Bundled plugins

Two plugins ship inside this fork. Both are mine, both live in `bundled-plugins/` as source, and both
end up as archives in `deps/plugins/` that the app installs on first launch. Upstream IINA's three
default plugins (Online Media, OpenSubtitles, User Scripts) are bundled too when their archives are
in `deps/plugins/`; download them from the releases of `iina/plugin-online-media`, `iina/plugin-opensub` and
`iina/plugin-userscript`. Their source is not in this repo.

| Plugin | Identifier | Version | Entry |
|---|---|---|---|
| Upscaler | `io.github.marspater.upscaler` | 3.0.12 | `main.js` |
| VR360 | `io.github.marspater.vr360` | 1.0.5 | `src/index.js` |

## File access

A plugin reads its own `@tmp/` and `@data/` folders freely and needs the `file-system` permission for
any other path. `@plugin/` (its own files) and `@sub`, `@audio/` and `@video/` (the files behind the
playing file's tracks) can be read without it, but writing to them needs `file-system`: a track is one
of the user's own media files (`parsePath` in `iina/JavascriptAPI.swift`).

`utils.open` opens `http` and `https` URLs freely. Anything else, `@plugin/` files and `file:` spellings
included, needs `file-system`, as `utils.exec` does, because opening a file can launch it. Only absolute
paths and the `@` prefixes are accepted. Upscaler and VR360 do not call it on a local file.

`utils.ask` and `utils.prompt` need `show-alert`. Without it they throw, and no alert is shown.

`ws.createServer` needs `network-request`, and the server listens on 127.0.0.1 only: a program on this Mac can
connect, another device cannot. Web pages are refused by their `Origin` header (`http:`, `https:` and `null`, which
`file:` pages and sandboxed frames send); programs, which send none, and browser extensions can connect. This includes
the plugin's own overlay, sidebar and window pages, which use `postMessage` instead. Upstream asks for no permission,
listens on every interface and checks no origin.

OSD text a plugin shows (`core.osd`) is literal: `{{` is never a template, so `{{position}}` shows as typed.

## Viewing history and web pages

Two things need no permission, so the app discloses them on the install sheet and the plugin's About page. Every plugin
can read the playback history and the recent files. A plugin's web views can load the sites in its `allowedDomains`
without `network-request`. The sheet is shown for every plugin installed by hand, with or without permissions. This is
disclosure only: nothing is newly refused.

## Plugin behaviour

- `preferences.set(key, null)` or `undefined` removes the key, so the default applies again. A value a property list
  cannot hold is refused with a log message.
- `input.onKeyDown`, `onKeyUp` and the mouse listeners replace the previous listener for the same key and event.
  Passing `null` instead of a function removes it.
- A linked development plugin (`.iinaplugin-dev`) is never updated or reinstalled over, and the app never deletes its
  source folder. Uninstall removes only the link in the plugins folder, and is unavailable for a development folder placed
  there itself.
- A sidebar page that finishes loading does not send `iina.plugin-overlay-loaded`.

## How they get into the app

1. `scripts/pack-plugins.sh` packs every directory under `bundled-plugins/` that contains an
   `Info.json` into `deps/plugins/<identifier>.iinaplgz`. A directory without one — the shared
   `bundled-plugins/shaders/` collection, for example — is skipped (`scripts/pack-plugins.sh`).
2. The Xcode build phase **Pack Plugins** runs that script
   (`iina.xcodeproj/project.pbxproj`), and a separate phase copies the archives into
   `Contents/Resources/plugins` (`iina.xcodeproj/project.pbxproj`). Both fail the build
   rather than warning when the plugin tree or its archive set is missing.
3. At every launch the app installs the packages it has not installed yet, keyed on the set of bundled
   packages and on a per-plugin record of whether it was installed or removed by the user
   (`iina/AppDelegate.swift`). That is what makes a plugin added to a later build install on the
   next launch, while a plugin you removed stays removed.

A bundled plugin with a newer version than the installed copy replaces it (`upgradeDefaultPlugin` in
`iina/AppDelegate.swift`, versions compared numerically). The new copy is unpacked and loaded first, then the old
one goes to the Trash; if the final move fails the old copy is moved back, and if that fails too the record
is cleared so the next launch installs the bundled copy. An installed copy
that is the same or newer, a symlinked development copy, and a plugin you removed are all left alone,
and the plugin's enabled state, preferences and data are kept. Only the bundled identifiers are
upgraded: an upstream default plugin is installed once and never replaced. Installing a package whose
identifier is already present is refused before anything is unpacked.

A plugin that changes mpv can listen to `iina.plugin-will-unload`, an event this fork adds. It reaches only that
plugin, right before the plugin is disabled, reloaded or updated, and mpv can still be called from it. It is not sent
when the app quits.

Web views of a plugin (overlay, sidebar, standalone window) load the plugin's own files, `about:` pages and the sites in
its `allowedDomains`. Everything else is cancelled, frames included, and so are `data:` and `blob:` frames.

An overlay spans the whole window. The player sets `--iina-inset-top`, `--iina-inset-left` and `--iina-inset-right` on
its page: how much the title bar and the sidebars cover, updated as they move. Give them a fallback, for other players.

## Upscaler

Photographic and animation prescalers for the GPU renderer, with all their shaders vendored inside
the plugin and no network access. Permissions: `show-osd`, `file-system`.

**Modes** (Settings → Plugins → Upscaler, `bundled-plugins/upscaler/preferences.html`):

| Mode | Chain |
|---|---|
| Live Action | CfL chroma protection, then FSRCNNX-16 up to 1024×576 and RAVU-Zoom (AR r3) for anything larger, which is left out above 600 million output pixels a second (5K at 60 fps) |
| Animation | CfL, then ArtCNN C4F16 |
| Text / screen recording | CfL, then CAS; on HDR sources CfL only |
| Downscale | SSimDownscaler with CfL |
| Off | mpv's own scalers |

A source counts as low-resolution when its short side is 576 or less and its long side is 1024 or
less, so a cropped 720p film such as 1280x534 takes the HD chain. Both prescaler menus also offer
**NNEDI3 + RAVU-Zoom (higher GPU load)**, an opt-in choice that runs NNEDI3 first where a 2x step does
not overshoot the window and finishes with RAVU-Zoom. It is not the default; its scores and frame
drops are in [`UPSCALER-MEASUREMENTS.md`](UPSCALER-MEASUREMENTS.md).

`Only Upscale When Needed` is on by default
(`preferences.html`), which is what keeps a 4K file from being upscaled into a 1080p window.

**How it applies shaders.** It appends to mpv's `glsl-shaders` list with `change-list
glsl-shaders append` and removes only the entries it added itself, deciding by whether a path is in `glsl-shaders` rather than by whether mpv accepted the command
(`bundled-plugins/upscaler/main.js`, the change-list append and `removeOwnedShaders`), so a user shader or `mpv360.glsl` in the same list is
left alone. Shader files are resolved through the plugin path token `@plugin/shaders`
(`main.js`).

**How to tell it is active.** Three independent readings, and the first one is the one I would trust:

```console
# the shader files the plugin appended, in the order mpv will run them
mpv property glsl-shaders
# the passes those shaders actually produced, with their GPU time
mpv property vo-passes
```

The pass names are the shaders' own (`RAVU-Zoom-AR`, `NNEDI3`, `feature map`, `ArtCNN`, `CAS`), and a
shader that is registered but absent from `vo-passes` means its size condition was false — RAVU needs
output/source above 1.0, FSRCNNX above 1.1, ArtCNN above 1.3, NNEDI3 and RAVU-Lite above 1.414. The
sidebar marks such a shader as idle. A choice made in the sidebar is also announced on the OSD
(`Upscaler: CfL Chroma + RAVU-Zoom`, `Upscaler: Standby (window not larger than video)`,
`bundled-plugins/upscaler/main.js`); changes the plugin makes by itself, on a resize or a new file, are
shown in the sidebar only.

**Measured defaults.** The live-action defaults come from the scores and frame-drop tests in
[`UPSCALER-MEASUREMENTS.md`](UPSCALER-MEASUREMENTS.md): FSRCNNX scored best at every ratio but drops
frames on 1080p60 in a large window, so it is the low-res default and RAVU-Zoom stays the HD one. CAS is left out for HDR sources because it darkens light text
on black; the other shaders still owe a check against the luminance target (`planner.js`). **Untested by me:** the HDR luminance behaviour of every
mode but Text, and how the chains look on anything but the clips I had.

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
`VR360: nothing to flatten — no video loaded` (`bundled-plugins/vr360/src/index.js`) — and
`glsl-shaders` gains `mpv360.glsl` while it is on. The read-out and drag surface over the
video come from the plugin's own HTML.

**They know about each other.** The Upscaler detects `mpv360.glsl` in the shader list and steps out
of the way, and its sidebar says `Paused while VR360 is on` (`bundled-plugins/upscaler/main.js`),
because upscaling a reprojected frame is not what its measurements were for.

**Untested by me:** the VR side on 360° sources. The 180° side-by-side path is the one that has been
measured, with a same-pixel comparison against a reference; everything listed as handled above that I
have not personally played is code I read, not behaviour I saw.
