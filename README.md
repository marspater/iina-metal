<p align="center">
<img height="256" src="docs/icon.png" alt="IINA Metal icon">
</p>

<h1 align="center">IINA METAL</h1>

<p align="center">IINA Metal is the <b>modern</b> video player for macOS.</p>

---

This is my fork of [IINA](https://github.com/iina/iina), the macOS video player. I replaced its
OpenGL video output with a Metal-only one: mpv renders through Vulkan on
[KosmicKrisp](https://docs.mesa3d.org/drivers/kosmickrisp.html), Mesa's Metal Vulkan driver, and
draws into a `CAMetalLayer` that the app owns. There is no OpenGL left in the app — `grep -rInE
'OpenGL|CGL|CVDisplayLink|CoreDisplay_' iina/` finds nothing — and no private display API.

Everything else is IINA, with all of the player, the interface, the plugin system and the settings
that come with it. This fork exists to find out whether the modern macOS graphics path is a better
one for a video player, and to keep a stable build I use daily while I do it.

## The stack

```mermaid
flowchart TD
    mpv["libmpv (mpv)\nvo=gpu-next, gpu-api=vulkan"] --> lp["libplacebo 420\nrender + tone mapping"]
    lp --> vk["libvulkan.1 (Khronos loader)"]
    vk --> kk["libvulkan_kosmickrisp.dylib\nMesa 26.3.3, Metal backend"]
    kk --> layer["CAMetalLayer (ViewLayer)\n3 drawables, bgr10a2Unorm"]
    layer --> display["Display\nvia Core Animation"]
```

The pieces that matter:

- **`vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=maclayer`** are set before mpv initialises and
  re-asserted after, so a `vo`, `gpu-api` or `gpu-context` in a user's `mpv.conf` cannot leave the
  app with nothing to draw into (`iina/MPVController.swift`).
- **`maclayer`** is a small mpv video-output context that presents into a `CAMetalLayer` the app
  hands it as `wid` (`iina/MPVController.swift`). The video output observes the layer's size and
  backing scale itself; the app writes neither `drawableSize` nor a display link.
- **KosmicKrisp** is bundled in the app. `AppDelegate` points the Vulkan loader at the app's own ICD
  manifest before the first `mpv_create` (`iina/AppDelegate.swift`), and
  `IINA_VK_DRIVER_FILES` overrides it, which is how I compare drivers in the same build.
- **The video layer** is a `CAMetalLayer` at `MTLPixelFormat.bgr10a2Unorm`
  (`iina/ViewLayer.swift`). The app draws nothing and paces nothing; what is left in the layer
  class is the surface format, the extended-range flag, and snapshots.

The app and the driver agree on a small interface: the layer pointer, `bounds` and `contentsScale`,
and the driver's own choice of surface format and colour space. I keep that written down in
[`docs/CONTRACTS.md`](docs/CONTRACTS.md) because changing any of it needs both sides to move.

For the details: [`docs/HDR.md`](docs/HDR.md) is the colour and HDR path,
[`docs/BUILD.md`](docs/BUILD.md) takes a clean checkout to a running app, [`docs/PLUGINS.md`](docs/PLUGINS.md)
covers the bundled plugins, [`docs/WINDOWS.md`](docs/WINDOWS.md) is full screen, PiP, the mini
player and displays, [`docs/FORK.md`](docs/FORK.md) is where this departs from upstream and what that
costs you, [`docs/UPSTREAM-SYNC.md`](docs/UPSTREAM-SYNC.md) is how to take upstream's changes without
losing the fork's own, and [`docs/FAQ.md`](docs/FAQ.md) answers the questions the code raises — why a `vo=` in
`mpv.conf` is ignored, where the logs are, why screenshots come from mpv, and so on.
[`docs/CI.md`](docs/CI.md) is what CI proves, [`docs/RELEASE.md`](docs/RELEASE.md) builds and installs a
Release copy, and [`docs/KNOWN-ISSUES.md`](docs/KNOWN-ISSUES.md) lists the open bugs.

## Requirements

- macOS 26 or later. The deployment target is 26.0 (`MACOSX_DEPLOYMENT_TARGET` in
  `Configs/Fork.xcconfig`), and KosmicKrisp needs 26 or later. The app builds for 26, but the macOS 26 CI job is skipped until
  `IINA_METAL_DEPS_URL` is set, and nobody has run the app on 26.
- An Apple silicon Mac. The fork builds `arm64` only (`Configs/Fork.xcconfig`).
- Xcode 27 to build, with the Metal toolchain it ships (`xcrun metal`, `xcrun metallib`). The code
  needs the macOS 27 SDK to compile; 27-only APIs are guarded with `#available`.
- No Homebrew Vulkan, no MoltenVK, no Mesa installation: the driver and loader are in the app.

## The dependency drop

The headers the Swift code compiles against are committed in `deps/include`. Everything binary —
the libraries, the driver and its manifest — is not in this repo: I build it separately and copy one
directory in. A build consumes exactly this layout under `./deps`:

```
deps/lib/*.dylib        55 libraries, arm64, install names fixed to @rpath, ad-hoc signed
deps/include/mpv/*.h    the libmpv headers the Swift code is written against (committed)
deps/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json
deps/executable/youtube-dl                (optional, for site downloads)
deps/plugins/*.iinaplgz                   (optional, bundled plugins)
```

What is in `deps/lib`: libmpv 2, libplacebo 420, the FFmpeg libraries (avcodec 63, avformat 63,
avutil 61, avfilter 12, swscale 10, swresample 7, avdevice 63), the Khronos loader
`libvulkan.1.dylib`, `libvulkan_kosmickrisp.dylib`, shaderc and glslang with SPIRV-Tools, dav1d,
libdovi, libass with freetype/harfbuzz/fontconfig, jxl (JPEG XL), luajit and mujs, rubberband, soxr
and the rest of mpv's usual dependencies.

The ICD manifest is three lines and points at the driver inside the app bundle, not at anything on
the system:

```json
{
    "ICD": {
        "api_version": "1.4.363",
        "library_path": "../../../Frameworks/libvulkan_kosmickrisp.dylib"
    },
    "file_format_version": "1.0.1"
}
```

Upstream's `other/download_libs.sh` fetches IINA's published dylibs, which have no KosmicKrisp
driver and no ICD manifest, so it does not produce a drop this fork can run on. `deps/lib`,
`deps/vulkan`, `deps/plugins` and `deps/executable/youtube-dl` are ignored by git, so a fresh clone
needs the drop before anything builds.

## Building

1. Put the drop in place: copy `lib`, `include` and `vulkan` from it into `deps/`. A plain clone,
   a `git worktree` and per-file symlinks are covered in [`docs/BUILD.md`](docs/BUILD.md), section 3.

2. Build. Debug for working on it, Release for a build to use:

   ```console
   xcodebuild -project iina.xcodeproj -scheme iina -configuration Debug -derivedDataPath .build build
   open ".build/Build/Products/Debug/IINA Metal.app"
   ```

   The product is **IINA Metal**, bundle identifier `io.github.marspater.iina-metal`
   (`Configs/Fork.xcconfig`), so it installs alongside IINA instead of over it. Signing is
   manual and ad-hoc with the hardened runtime on (`Configs/Fork.xcconfig`): no team, no
   provisioning profile, nothing to configure. If you copy a build to another Mac, clear
   `com.apple.quarantine` on it first or Gatekeeper will refuse it.

   You can also open `iina.xcodeproj` in Xcode and run the `iina` scheme. The build phases pack the
   plugins (`iina.xcodeproj/project.pbxproj`), copy them into `Contents/Resources/plugins`, and
   bundle `deps/vulkan` into `Contents/Resources/vulkan` while copying every
   `deps/lib/*.dylib` into `Contents/Frameworks` and ad-hoc signing each one. Nothing
   has to be dragged into the project by hand. A build with no `deps/vulkan`, or with a drop that
   carries no manifest, stops in that phase instead of producing an app that cannot draw — see the
   first troubleshooting entry.

3. Check that the driver is the one you think it is. With *Enable logging* on, the session log
   (`~/Library/Logs/io.github.marspater.iina-metal/<timestamp>_<code>/mpv.log`) contains:

   ```
   Driver name: KosmicKrisp
   Driver info: Mesa 26.3.3
   ```

   and mpv's property `current-gpu-context` reads `maclayer`.

4. Run the gate on that build:

   ```console
   scripts/verify.sh --build-log build.log
   ```

   It runs the repo suites, the source and linkage bans, the script self-checks and the bundle's
   layout — the ICD manifest and the driver it names, the plugin packages, and `codesign --verify
   --deep --strict` — and exits non-zero on any failure. `--source-only` gates a checkout with no
   build. Two more scripts are worth knowing: `scripts/guard-tests.sh` runs the two copy phases
   outside Xcode and proves they fail on a missing drop, and `scripts/lock-test.sh` checks the lock
   script in ten seconds. The HDR rows a person has to watch are `scripts/hdr-check.sh`.

## Troubleshooting

### The build stops in *Bundle Metal Deps*, with `error: …/deps/vulkan is missing`

The phase refuses to build an app that could not select a driver:

```
error: /Users/you/iina-metal/deps/vulkan is missing, so this bundle would carry no Vulkan ICD
manifest and the app would fall back to a driver outside itself. Build the deps drop and link it
as deps/vulkan.
```

Put `deps/vulkan` in place from the drop and build again. A `deps/vulkan` that exists but carries
no `*.json` manifest fails the same phase with a different message, which means the drop is
incomplete rather than missing. *Copy Default Plugins* behaves the same way for `deps/plugins`.

### The window opens but no video appears, and the log says `VK_ERROR_INCOMPATIBLE_DRIVER`

A bundle that was built correctly can still lose its manifest: one copied with
`Contents/Resources/vulkan` left behind, or an `IINA_VK_DRIVER_FILES` pointing at a manifest that
has since moved. The app then launches, the window comes up with its controls, audio may even play,
and no video is ever drawn. The log has:

```
[iina][w] No Vulkan ICD manifest at /Applications/IINA Metal.app/Contents/Resources/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json
```

followed, from mpv, by

```
Failed creating instance: VK_ERROR_INCOMPATIBLE_DRIVER
Failed initializing any suitable GPU context!
```

This is not a driver fault: the app found no ICD manifest to point the Vulkan loader at, so there
was no driver to load (`selectVulkanDriver` in `iina/AppDelegate.swift`). Unset `IINA_VK_DRIVER_FILES`, or point it
at a manifest that is really there, and confirm the manifest is inside the app bundle before
launching it again. A build cannot reach this state through a missing drop any more: it stops in
*Bundle Metal Deps* instead, as the entry above describes.

### Playback works but the CPU stays busy and `hwdec-current` reads `no`

The hardware decoder was asked for in a form this driver cannot accept. KosmicKrisp imports
`MTLHeap` objects, not `MTLTexture` objects, so a zero-copy decoder path has nothing to hand the
renderer. With `hwdec=videotoolbox` forced, mpv either declines and falls back to software — the mpv
log then has no `Using hardware decoding (videotoolbox-copy).` line
(`video/decode/vd_lavc.c` in mpv, not in this tree) — or the renderer cannot map the frame and
logs `Mapping hardware decoded surface failed.`
(`video/out/gpu_next/video.c` in mpv).

Set *Hardware decoder* to **Auto** or **Auto (Copy)** in Settings → Video. The two values that work
on this driver are `auto` and `videotoolbox-copy`, and the value to check afterwards is the mpv
property `hwdec-current`, which should read `videotoolbox-copy` while a file plays. Copy-back costs
one frame copy per frame; it is the price of the driver importing heaps only.

### The log says there is no EDR headroom

Two different lines, and only one of them is about your panel's capability:

```
EDR: Supported, max potential 2.0, max current 1.0
```

`max current` is the headroom available at the brightness you are at, and `max potential` is what
the panel can offer at full brightness. A panel reports `max current 1.0` below its top brightness
steps even when it is XDR-capable, so this line alone does not mean HDR is unavailable
(`formEDRMessage` in `iina/Extensions.swift`).

```
HDR video was found but the display does not support EDR mode
```

This one does (`requestEdrMode` in `iina/VideoView.swift`): the panel's *potential* headroom is 1.0 or less, so
the app takes the standard-range path, tone-maps the HDR file and moves on. It is the expected
message on an ordinary sRGB display.

A third line means something else again — `Live headroom is 1.0; dropping to the SDR target`
(`headroomAllowsHDR` in `iina/VideoView.swift`). That one is about the live value: the panel can do extended range, but
it is giving this window none right now, which happens at the top brightness steps and while the
window is covered. HDR is tried again on the next file load, preference change, window move or when
the window becomes visible again. See [`docs/HDR.md`](docs/HDR.md) for the
thresholds and what was measured.

## What this fork does not do

- **It does not run on Intel Macs, and it does not build universal.** `arm64` only.
- **It does not ship a self-updater.** Updates are a build you make yourself.
- **It does not offer a mailbox present mode.** KosmicKrisp supports FIFO and IMMEDIATE only, and
  the swapchain is three images whatever `swapchain-depth` says.
- **It does not use zero-copy hardware decoding** (see above).
- **It does not reach the display through OpenGL**, so anything that expected the old `VideoView`
  rendering path — third-party shader tooling that pokes the GL context, for example — has nothing
  to talk to.
- **HDR is measured on a non-XDR panel only.** On this MacBook Air it reproduces QuickTime Player
  within one to two code values of an 8-bit capture, but I have no XDR display, no QuickTime
  reference for real content, and no measurement of an extended-range panel. Read
  [`docs/HDR.md`](docs/HDR.md) for what is measured and what is untested.

## Known rough edges

- Entering full screen can drop frames for around a second. I have not confirmed the cause;
  drawable starvation is the first thing to check (`sample` during the stall), not a slow shader.
  Windowed playback has been clean in my runs.
- A window that is partly covered is throttled by macOS itself, so frame drops there are not a
  player fault.
- While you drag a window edge the last frame is stretched; it is redrawn at the new size when the
  drag ends.
- The driver sets the layer `opaque` to false for hardware drivers as a workaround for a present
  issue, which can keep video on the compositor path. I have not measured whether that costs
  anything at full screen.

## Licence

IINA is licensed under the GNU General Public License v3. See [LICENSE](LICENSE). This fork is under
the same licence, and the Mesa driver, the Vulkan loader, mpv, libplacebo and everything else in
`deps/lib` keep their own licences, which are compatible with it. See [CONTRIBUTING.md](CONTRIBUTING.md)
for changes to this fork. Upstream IINA's documentation, translations and issue tracker are theirs, not
mine: read the upstream
[contributing guide](https://github.com/iina/iina/blob/develop/CONTRIBUTING.md) before sending them
anything.
