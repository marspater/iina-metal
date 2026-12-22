# Where this fork departs from upstream, and why

Written for someone deciding whether to use it or take it over. Upstream is
[iina/iina](https://github.com/iina/iina). Everything below is a departure I made deliberately, the
reason, and what it costs you if you take the fork.

## 1. The video output is Metal, not OpenGL

Upstream draws with OpenGL. Here the video output is mpv's Vulkan renderer on KosmicKrisp, presenting
into a `CAMetalLayer` (`iina/ViewLayer.swift`). There is no OpenGL in the tree: `grep -rInE
'OpenGL|CGL|CVDisplayLink|CoreDisplay_' iina/` returns nothing, and the private `CoreDisplay` call the
HDR path used to make is gone (4e2e1563).

**Why.** The OpenGL path is the oldest thing in the app and the one that keeps needing private
frameworks to answer questions the public ones now answer — the HDR peak being the clearest case. Metal
is the only graphics API on macOS with a future, and Mesa's KosmicKrisp driver is a real Vulkan
implementation on top of it, which means mpv's own renderer can run unmodified above it.

**What it costs.** Anything that expected a GL context has nothing to talk to: GL-based shader tooling
that pokes the live context, and any third-party assumption that the video view is an
`NSOpenGLView`. The 10-bit surface format is negotiated: the app sets `bgr10a2Unorm` on the layer first
(`iina/ViewLayer.swift`) and the video output agrees on it. It is `bgr10a2Unorm` for standard range too, which is wasteful if you were counting bytes per pixel.

## 2. The `maclayer` Vulkan context, and no `mpv_render_context`

mpv has no built-in way to present into a Metal layer an app owns, so I wrote a small Vulkan context
for it: a patch in the dependency repo
(`patches/mpv/0001-vulkan-add-maclayer-context-for-embedding-in-a-CAMet.patch`) that adds
`gpu-context=maclayer`, takes the layer as `wid`, and leaves the layer's geometry with the app. The app
sets `bounds` and `contentsScale`; the driver writes `drawableSize` itself on every swapchain
configure. The full interface is in [`CONTRACTS.md`](CONTRACTS.md).

**Why not `mpv_render_context`.** IINA upstream renders mpv's output itself. Doing that here would mean
the app owning the frame loop, the pacing and the screenshot path, and re-implementing what mpv's video
output already does correctly. Putting the frame in mpv's own output keeps one owner for frames, and
the app's remaining job is a layer and a pointer.

**What it costs.** mpv is not a released mpv: the deps build applies that patch, so a future mpv version
can break the context and the fork has to carry the patch forward. It also means the app cannot be
built against upstream's prebuilt `libmpv`, which is why this fork needs its own dependency drop
([`BUILD.md`](BUILD.md)).

## 3. The Vulkan driver ships inside the app

`libvulkan.1.dylib` (the Khronos loader) and `libvulkan_kosmickrisp.dylib` (Mesa 26.3.3) are in the app
bundle, with an ICD manifest that points at the bundled driver. `AppDelegate` sets `VK_DRIVER_FILES` to
that manifest before the first `mpv_create` (`selectVulkanDriver` in `iina/AppDelegate.swift`), and
`IINA_VK_DRIVER_FILES` in the environment overrides it.

**Why.** A video player that depends on the system's Mesa is a video player whose rendering changes when
someone installs something. This way the driver version is a property of the app.

**What it costs.** A driver bug is my bug: there is no "update Mesa and try again" for a user. Mesa
26.3.3 is pinned in the drop, and moving it means rebuilding the dependency set. The driver and loader
add about 15 MB to the bundle (`libvulkan_kosmickrisp.dylib` is 14 MB of that), and it means every
dylib has to be signed as part of the bundle.

## 4. No self-updater

Sparkle is gone (664ca868). Updates are a build you make.

**Why.** An updater that replaces an ad-hoc signed bundle, which also carries a Vulkan driver and an ICD
manifest that must stay consistent with each other, is a class of failure I did not want while the
graphics path was still moving.

**What it costs.** You update by hand. If you want this for other people, this is the first thing you
would have to put back.

## 5. The glass surface is upstream's; the tint and the measurements are mine

The Liquid Glass layout — `NSGlassEffectView` behind the OSC, OSD and sidebar, chosen per surface in
Settings — is upstream IINA's (`iina/TranslucentView.swift`), not something this fork added. My change
is one legibility fix (1b66646b): glass sitting over video gets a tint of its own, dark or light with
the appearance, refreshed when the appearance changes (`iina/TranslucentView.swift`), plus
`effectIsInteractive` on macOS 27 (`#available(macOS 27.0, *)`), menu item images kept visible, and the settings window
keeping the macOS 26 layout instead of clipping its control rows.

**Why.** An untinted blur over a bright or saturated frame leaves labels unreadable, which is worse than
no glass at all.

Corner radii, sheet margins, sidebar spacing and switch sizes are also mine: one value per role, named in
`iina/LayoutValue.swift`, where upstream repeats numbers that had drifted apart between panels.

**What it costs.** The surfaces and the preferences are upstream's and merge forward cleanly. The tint
strength is a taste call and it is one constant per appearance. The measurements conflict whenever
upstream edits one of those lines; each is a one-word conflict, and `test/ui-state.test.js` names any
number that comes back.

## 6. Two bundled plugins

An upscaler (prescalers plus a downscaler, with their shaders vendored) and VR360 (VR reprojection as an
mpv shader). Both install on first run like upstream's own defaults. See [`PLUGINS.md`](PLUGINS.md) for
what they do and how to prove one is active.

**Why.** They are the two things I wanted that upstream would not take — a GPU scaler chain that
respects HDR luminance, and playing 180°/360° footage without a headset.

**What it costs.** Two more surfaces to keep working, and they are the parts most likely to break when
plugin APIs move.

## 7. Product identity and build settings

`IINA Metal`, `io.github.marspater.iina-metal`, `arm64` only, deployment target macOS 26.0, ad-hoc signed
with the hardened runtime (`Configs/Fork.xcconfig`). It installs beside IINA instead of replacing
it.

**Why.** A fork that overwrites the app its users already have is a fork that gets blamed for every
regression at once. The floor is macOS 26.0, which is what KosmicKrisp needs, and both 26 and 27 are
supported targets. The Metal path is developed and run on macOS 27 only; I have not run it on 26.

**What it costs.** No Intel Macs, no Rosetta, nothing earlier than macOS 26, no code signing team, so a build you hand to
someone else needs `com.apple.quarantine` cleared.

## What you give up, in one table

| Area | State |
|---|---|
| Intel / universal | not built, not tested |
| macOS 26 | supported target (deployment target 26.0), builds; its CI job is skipped until `IINA_METAL_DEPS_URL` is set; not yet run on hardware |
| earlier than macOS 26 | not supported |
| Zero-copy hardware decode | not available on this driver (it imports `MTLHeap`, not `MTLTexture`), so decode is copy-back |
| Open bugs | listed in [`KNOWN-ISSUES.md`](KNOWN-ISSUES.md) |
| HDR output to an XDR display | implemented but **untested**; read [`HDR.md`](HDR.md) before expecting it |
| Full-screen entry | drops frames for about a second, cause unconfirmed |
| Upstream merges | the video output files diverge from upstream, so every merge conflicts there |
| Upstream support | none: this is my bug, not theirs |
| Auto-update | removed |

## So should you take it

**Take it** if you are on Apple silicon with macOS 26 or later, you want mpv's renderer without OpenGL, and you
value a pinned driver and reproducible rendering more than auto-updates and Intel support.

**Do not take it** if you need it to run on other people's Macs without a signing setup, if you need HDR
on an XDR display today, or if you rely on zero-copy hardware decoding for high-bitrate 4K.

**Take it over** with your eyes open on the mpv patch: it is the piece with no upstream to fall back on,
and it is the piece that every mpv update has to be re-checked against.
