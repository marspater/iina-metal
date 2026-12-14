# VR360

An [IINA](https://iina.io) plugin that plays 3D VR video as a flat 2D picture you can look
around in — no headset, no stereo, just a normal window you pan and zoom.

Point it at a `..._180_180x180_3dh_LR.mp4` or a `..._MKX200.mp4` and it works out what the file is
and turns itself on. Ordinary videos are left completely alone.

## What it handles

| | |
|---|---|
| **Stereo layouts** | side-by-side, over-under, monoscopic, either eye first |
| **Projections** | 180° and 360° equirectangular, equi-angular cubemap, fisheye (180 / 190 / 200 / 220°) |
| **Detection** | file-name conventions, container stereo metadata, frame aspect ratio |

Projection runs in `mpv360.glsl` through mpv's `glsl-shaders`, so a pan step only changes a
uniform: there is no CPU copy of the frame, no filter chain to rebuild, and hardware decoding
is never touched.

Layout and projection are separate menu choices, but not every pair is one mpv360 can project.
Monoscopic fisheye, over-under 180° and side-by-side 360° have no shader value and are reported
as an unsupported layout instead of being approximated.

## Install

In IINA, open **Settings → Plugins → Install from GitHub** and enter the repository path, or
pack the folder and install the `.iinaplgz`:

```
iina-plugin pack .
```

## Development

The plugin's JavaScript is plain ES5-flavoured CommonJS. The pure modules — detection, view
maths, the preset mapping and the shader parameter string — are unit tested with plain node:

```
node test/run.js
```

The shader is vendored at `bundled-plugins/shaders/mpv360.glsl` and carried into the plugin as
`src/shader.js`, because a plugin cannot name a file inside its own bundle and mpv loads shaders
by path. After changing the shader, regenerate the copy:

```
node tools/embed-shader.js
```

The test suite fails if the two copies differ.

## Licence

MIT. `detect.js`, the overlay, the menu wiring and the view maths come from
[fetzu/iina-plugin-vr2d](https://github.com/fetzu/iina-plugin-vr2d); `mpv360.glsl` is
[Kacper Michajłow's](https://github.com/kasper93/mpv360), also MIT, and its licence sits beside it.
