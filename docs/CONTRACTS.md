# Contracts

Interface contracts between the app, the driver bundle and the dependency build. A change to one needs the maintainer's agreement.

## Where each contract holds

A contract describes the design. This section says which branch carries it, so a reader never has to
check out a branch to know what the binary does. `metal` means integrated; anything else names the
branch and the commit that implements it. Every row below holds on the current `metal`; the commits
named are the ones that introduced the behaviour, not a claim that the tip is at that commit.

### C1: embedding

| Item | Value |
|---|---|
| Context name | `maclayer`, type `vulkan` |
| `wid` | `Int64` holding an unretained `CAMetalLayer*`. The app keeps the layer alive until `mpv_terminate_destroy` returns |
| Options the app sets | `vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=maclayer` before `mpv_initialize`; `wid=<ptr>` any time before the first file loads |
| Never used | The render API (`mpv_render_context_*`) |
| Size | The app sets the layer's `bounds` and `contentsScale`, nothing else. The driver writes `drawableSize` itself on every swapchain configure (verified in Mesa), so the app never writes it |
| Size hand-over | mpv's VO thread never reads layer geometry. Bounds and scale are observed on the main thread and handed to the VO thread as one atomic (width, height, scale) value, together with a wakeup that raises mpv's resize event. This is also what makes resize work while paused |
| HiDPI | The context answers the HiDPI-scale query from the handed-over scale, not from the layer |
| Display rate | The app sets `display-fps-override` whenever the window's screen or its refresh rate changes |
| ICC | **Not frozen.** Default: the app sets no ICC profile, because the driver tags the layer's colour space and macOS colour-manages from there; passing the display profile as well would convert twice. It is settled by measurement |
| Proof it is in use | mpv property `current-gpu-context` reads `maclayer`; the mpv log names KosmicKrisp as the Vulkan driver |

**Holds on:** `metal` — app side 6e76b2f1 (the Metal layer) and 4e2e1563 (no OpenGL, no private
display API); driver side the `maclayer` context patch in the deps repo, facc311.

Settled, and by the context rather than by the app: the `maclayer` context installs a KVO observer on the layer's `bounds` itself and packs size and backing scale into one atomic value that the VO thread reads (`patches/mpv/0001-vulkan-add-maclayer-context-for-embedding-in-a-CAMet.patch`: the observer installed on `bounds` and `contentsScale` at 302, the packed geometry stored at 193 and the wakeup at 197, the read on the VO thread at 256). No AppKit or Core Animation geometry is touched from the VO thread.

### C2: HDR

| Item | Owner | Value | Holds on |
|---|---|---|---|
| Is this video HDR | App | Existing `isHDRVideo()`: transfer `pq` or `hlg` with `bt.2020` or `display-p3` primaries | `metal` |
| Can this display do HDR | App | `NSScreen.maximumPotentialExtendedDynamicRangeColorComponentValue > 1` for the window's screen | `metal` |
| Is there headroom right now | App | Live `maximumExtendedDynamicRangeColorComponentValue`. While HDR is engaged, a live value of 1.0 drops to the SDR target; it returns only on an explicit trigger (file load, preference change, window move, window visible again), which clears the suspension and engages HDR at whatever headroom is live, so it cannot flap. A display whose potential headroom is 1.0 never engages HDR. A 1.0 reading taken within 1.5 s of engaging, or while the window is not visible, is not counted: macOS grants headroom only once an extended range layer is on screen, and gives none to a window it is not showing | `metal` b34dbf6d |
| Telling mpv | App | For HDR video with HDR enabled and headroom: `target-colorspace-hint=yes`, `target-prim=bt.2020`, `target-trc=pq` (`target-trc=hlg` for HLG content, read from `video-out-params/gamma` after the filter chain), `target-peak=<nits>`. For video with P3 or BT.2020 primaries shown in standard range on a P3 display: `target-colorspace-hint=yes`, `target-prim=display-p3`, `target-trc=srgb`, `treat-srgb-as-power22=no`. Otherwise: `target-colorspace-hint=off` and `target-trc`/`target-prim` back to `auto`. `auto` is not used: mpv does not implement it on macOS. An HDR file with HDR switched off takes the same SDR path, so it clears the HDR target a previous file left. On the SDR path an HDR file keeps the user's `target-peak` override when one is set, and every other file gets `auto` | `metal` b34dbf6d |
| Why `bt.2020` and not the video's primaries | App | The driver tags the layer from the swapchain, and a PQ swapchain is BT.2020. Asking mpv for Display P3 output into a BT.2020-tagged layer would make macOS shift the colours. `target-prim` follows the swapchain, never the file. `target-colorspace-hint-strict` stays at its default (on), which makes mpv honour the negotiated swapchain. Check: a P3-primaries PQ clip reads `display-p3`/`pq` at the source and `bt.2020`/`pq` at the target | `metal` b34dbf6d |
| Peak value | App | From public `NSScreen` values: the live EDR headroom while it is above 1, else the potential one, times the SDR reference white of 500 nits, or the user's override preference. A new peak is adopted only when it moves more than 100 nits, so a brightness ramp does not make the target wobble. IINA's private CoreDisplay call is removed | `metal` b34dbf6d |
| When to recompute | App | File loaded, video parameters changed, window moved to another screen, screen parameters changed (this includes brightness), HDR toggled, and the window becoming visible again. The screen notification re-runs the decision when it would flip, and while HDR is engaged with live headroom above 1.0 it re-applies the tone mapping once the peak has moved more than 100 nits | `metal` b34dbf6d |
| Layer colour space, EDR metadata | Driver | Set by KosmicKrisp's window layer from the swapchain. The app never writes them | `metal` (driver behaviour, the same on any branch)|
| EDR flag | Layer class | The flag must be on whenever the layer's colour space is PQ or HLG, because the driver sets it only for floating-point surface formats (verified in Mesa). `ViewLayer` re-derives it in both property setters, `colorspace` and `wantsExtendedDynamicRangeContent`, so the result does not depend on the order the driver writes them. Mesa today writes the colour space first; that is not a promise. If the override proves fragile, the fallback stays an open option rather than something in the tree: the deps repo carries patches for mpv and rubberband only, and there is no Mesa patch on any branch. The Metal-texture import patch is a **libplacebo** patch, `patches/libplacebo/0001-vulkan-import-Metal-textures-via-VK_EXT_external_memory_metal.patch`, and the `wip/metal-import` branch that carried it is deleted: the import was found impossible, and the deps repo has only `metal` | `metal` |
| Layer state log | Layer class | `ViewLayer` logs pixel format, colour space name, EDR flag and EDR metadata on every change, in one greppable line prefixed `layer-state:`. This is what makes HDR machine-checkable | `metal` |
| Per-scene tone mapping | mpv | `hdr-compute-peak` left at its default (`auto`), which turns it on when compute shaders exist. They do on this path | `metal` (mpv default, untouched)|

### C3: driver bundling

| Item | Value |
|---|---|
| Loader | `Contents/Frameworks/libvulkan.1.dylib` |
| Driver | `Contents/Frameworks/libvulkan_kosmickrisp.dylib` |
| Manifest | `Contents/Resources/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json`, with `library_path` relative to the manifest |
| Selection | The app sets the environment variable `VK_DRIVER_FILES` to the manifest's absolute path before the first `mpv_create`, and unsets `VK_ICD_FILENAMES` |
| Signing | Every dylib, the driver included, is ad-hoc signed like the app. Hardened runtime stays on |
| Dev override | If `IINA_VK_DRIVER_FILES` is set in the environment, the app uses it instead. This is the MoltenVK comparison switch |

**Holds on:** `metal` — 664ca868 (bundle the driver and its manifest, drop the updater).

### C4: deps drop

`package.sh` in the deps repo writes one directory, and the app repo consumes exactly this:

```
drop/lib/*.dylib            install names fixed to @rpath, arm64, signed ad hoc
drop/include/mpv/*.h
drop/vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json
drop/MANIFEST.txt           component, version or commit, patch hashes, sha256 per file
```

The app repo copies `drop/lib` to `deps/lib`, `drop/include` to `deps/include`, and `drop/vulkan` to `deps/vulkan`.

**Holds on:** `metal` — 664ca868 (the drop is consumed and bundled by a build phase) and 67afa9c1
(libplacebo 418; c48a0e5d moved it to 420).

### C5: shaders and plugins

| Item | Value |
|---|---|
| VR shader | mpv360's `mpv360.glsl` with its licence. One change: it draws at the window's size (`WIDTH`/`HEIGHT OUTPUT`) instead of the source's. Parameter names as upstream |
| Shader list etiquette | Each plugin adds and removes only its own entries in `glsl-shaders`, with `change-list ... append` and `remove`. Neither ever uses `set` or `clr` |
| How the upscaler knows VR is on | It checks whether `glsl-shaders` contains `mpv360.glsl`. No other channel |
| Shader location | Inside the plugin that uses it. Resolved with the plugin API's own path handling, never a hard-coded user path, never a download |
| Plugin identifiers | `io.github.marspater.upscaler`, `io.github.marspater.vr360`. New identifiers, so they never collide with the installed originals |
