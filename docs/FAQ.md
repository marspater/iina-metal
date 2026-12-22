# FAQ

Questions this code base answers, with the file and function each answer comes from. Where an answer is
a guess or a measurement I have not made, it says so.

### Why does my `vo=` / `gpu-api=` / `gpu-context=` in `mpv.conf` do nothing?

Because the app needs all three to point at its own layer, it sets them before mpv initialises
(`iina/MPVController.swift`, where the options are set) and reads them back afterwards, correcting anything the user's
configuration changed and naming it in a warning that quotes the replaced value
(`iina/MPVController.swift`, after `mpv_initialize`). Change them and you get a working app plus one warning line,
not a black window.

### Where do the logs go, and how do I turn them on?

Turn on *Enable advanced settings* and *Enable logging* in Settings → Advanced; the session log
lives under `~/Library/Logs/io.github.marspater.iina-metal/<timestamp>_<code>/`
(`iina/Logger.swift`), with `iina.log` and mpv's own `mpv.log` beside each other
(`iina/MPVController.swift`). Settings → Advanced has a button that opens the folder
(`openLogFolderBtn` in `iina/SettingsPageAdvanced.swift`). The app's own `layer-state:` and `EDR:` lines are written at
debug level, so logging has to be on before they appear.

### How is the video drawn at all — is there a render loop in the app?

No. The video output draws into the layer and paces itself; the app hands it a `CAMetalLayer`
(`iina/ViewLayer.swift`) and nothing else. There is no render loop, no display link object and no
redraw call in the app: a resize or a scale change reaches the video output without its help.

One method still carries the old name. `VideoView.updateDisplayLink()` starts nothing and links
nothing: it writes the rate of the display the window is on into mpv's `display-fps-override`
(`updateDisplayLink` in `iina/VideoView.swift`), because mpv paces its own frames and only needs to be told the
rate. Three call sites use it when the window changes screen (`windowDidChangeScreen` in `iina/PlayerWindowController.swift`, the same handler in
`iina/MainWindowController.swift`, and `iina/VideoPIPViewController.swift`).

### Why does the last frame stay stretched in the right proportions while I drag a window edge?

`ViewLayer.inLiveResize` switches `contentsGravity` from `resizeAspectFill` to `resize`
(`iina/ViewLayer.swift`), so the old frame is stretched during the drag and redrawn at the new
size once the drag ends.

### How do screenshots work if the app does not own the frames?

They come from mpv: `screenshot-raw` through `MPVController.rawScreenshot()`
(`rawScreenshot` in `iina/MPVController.swift`), turned into a `CGImage` in `ViewLayer.snapshotImage()`
(`iina/ViewLayer.swift`). mpv keeps the last frame available, so this works while paused.
The image is 8 bits per component in sRGB, built with `byteOrder32Little` and `noneSkipFirst`, not
the 10-bit buffer that was presented (`snapshotImage`).

### Why is `swapchain-depth` useless here?

The driver creates exactly three swapchain images, minimum and maximum, so the option changes
nothing. Present modes are FIFO and IMMEDIATE only: there is no mailbox mode to reduce latency with.

### Why is my CPU usage high even though hardware decoding is on?

KosmicKrisp imports `MTLHeap` objects and not `MTLTexture` objects, so there is no zero-copy decode
path: the decoder has to write frames into memory the renderer can read, which is copy-back
(`videotoolbox-copy`). `hwdec-current` tells you which path is live. See the README's troubleshooting
entry for the log lines.

### Why does the app ignore my ICC profile?

Because the layer already carries a colour space, and passing a display profile on top of it converts
twice. With extended range content the profile is cleared on purpose (`clearICCProfileForHDR` in `iina/VideoView.swift`);
in standard range the preference only switches off mpv's own profile handling, so an `icc-profile`
you set in `mpv.conf` still applies (`setICCProfile`).

### Why does an HLG file keep the HLG curve instead of becoming PQ?

Because the system decoders hand HLG frames to the compositor tagged `ITU_R_2100_HLG`, and a HLG-tagged
layer is shown in that curve; converting to PQ on the way out would add a second transfer pair and move
content QuickTime renders on the HLG curve onto the PQ one. The transfer is read from
`video-out-params/gamma` after the filter chain rather than from `video-params`, because a filter that
changes the transfer shows only there (`hdrTransfer` in `iina/VideoView.swift`), and it is passed to mpv as
`target-trc` alongside `target-colorspace-hint=yes` (`hdrTransfer` and the hint and primaries set beside it).

### What happens when I drag the window to another display?

The display-rate override is updated for the new screen and, when the display or its rate changed,
that same call recomputes the HDR decision (`updateDisplayLink`), reached from
`windowDidChangeScreen` (`iina/PlayerWindowController.swift`). So the panel's headroom and
refresh rate follow the window rather than the launch screen.

### What happens when the panel's brightness changes while HDR is playing?

The app watches `didChangeScreenParametersNotification` and re-decides when the decision itself
would flip, and otherwise only re-applies the tone-mapping peak once it has moved past the hysteresis (`screenParametersChanged` in `iina/VideoView.swift`), because that notification arrives at a high rate while a
brightness ramps. The window controller filters the same notification to frame and display-id changes
for the same reason (`iina/MainWindowController.swift`). Measured on this panel, the captured
picture did not change between 100%, 95% and 50% brightness, while the tone-mapping peak did, because
it follows the live headroom.

### Can I run it against another Vulkan driver?

Yes, for comparison: set `IINA_VK_DRIVER_FILES` to another ICD manifest and the app uses that instead
of the bundled one (`selectVulkanDriver` in `iina/AppDelegate.swift`). It is how the MoltenVK comparison runs were
made. Check `Driver name:` in `mpv.log` afterwards, because a manifest that points at the wrong
library fails at instance creation instead.

### Why is the app signed ad hoc and what does that mean for me?

Because there is no team and no provisioning profile in my build settings
(`Configs/Fork.xcconfig`), every binary — the app and each bundled dylib — is signed with `-`
and the hardened runtime option. It runs fine locally; a copy on another Mac needs
`com.apple.quarantine` cleared first.
