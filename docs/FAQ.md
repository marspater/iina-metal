# FAQ

Questions this code base answers, with the file and line each answer comes from. Where an answer is
a guess or a measurement I have not made, it says so.

### Why does my `vo=` / `gpu-api=` / `gpu-context=` in `mpv.conf` do nothing?

Because the app needs all three to point at its own layer, it sets them before mpv initialises
(`iina/MPVController.swift:645-647`) and reads them back afterwards, correcting anything the user's
configuration changed and naming it in a warning that quotes the replaced value
(`iina/MPVController.swift:678-691`). Change them and you get a working app plus one warning line,
not a black window.

### Where do the logs go, and how do I turn them on?

Turn on *Enable advanced settings* and *Enable logging* in Settings → Advanced; the session log
lives under `~/Library/Logs/io.github.marspater.iina-metal/<timestamp>_<code>/`
(`iina/Logger.swift:134-165`), with `iina.log` and mpv's own `mpv.log` beside each other
(`iina/MPVController.swift:331`). Settings → Advanced has a button that opens the folder
(`iina/SettingsPageAdvanced.swift:163`). The app's own `layer-state:` and `EDR:` lines are written at
debug level, so logging has to be on before they appear.

### How is the video drawn at all — is there a render loop in the app?

No. The video output draws into the layer and paces itself; the app hands it a `CAMetalLayer`
(`iina/ViewLayer.swift:47`) and nothing else. There is no render loop, no display link object and no
redraw call in the app: a resize or a scale change reaches the video output without its help.

One method still carries the old name. `VideoView.updateDisplayLink()` starts nothing and links
nothing: it writes the rate of the display the window is on into mpv's `display-fps-override`
(`iina/VideoView.swift:229-260`), because mpv paces its own frames and only needs to be told the
rate. Three call sites use it when the window changes screen (`iina/PlayerWindowController.swift:619`,
`iina/MainWindowController.swift:640`, `iina/VideoPIPViewController.swift:41`).

### Why does the last frame stay stretched in the right proportions while I drag a window edge?

`ViewLayer.inLiveResize` switches `contentsGravity` from `resizeAspectFill` to `resize`
(`iina/ViewLayer.swift:28-32`), so the old frame is stretched during the drag and redrawn at the new
size once the drag ends.

### How do screenshots work if the app does not own the frames?

They come from mpv: `screenshot-raw` through `MPVController.rawScreenshot()`
(`iina/MPVController.swift:719-724`), turned into a `CGImage` in `ViewLayer.snapshotImage()`
(`iina/ViewLayer.swift:96-110`). mpv keeps the last frame available, so this works while paused.
The image is 8 bits per component in sRGB, built with `byteOrder32Little` and `noneSkipFirst`, not
the 10-bit buffer that was presented (`iina/ViewLayer.swift:96-110`).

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
twice. With extended range content the profile is cleared on purpose (`iina/VideoView.swift:286-295`);
in standard range the preference only switches off mpv's own profile handling, so an `icc-profile`
you set in `mpv.conf` still applies (`iina/VideoView.swift:286-295`).

### Why does an HLG file keep the HLG curve instead of becoming PQ?

Because the system decoders hand HLG frames to the compositor tagged `ITU_R_2100_HLG`, and a HLG-tagged
layer is shown in that curve; converting to PQ on the way out would add a second transfer pair and move
content QuickTime renders on the HLG curve onto the PQ one. The transfer is read from
`video-out-params/gamma` after the filter chain rather than from `video-params`, because a filter that
changes the transfer shows only there (`iina/VideoView.swift:440-444`), and it is passed to mpv as
`target-trc` alongside `target-colorspace-hint=yes` (`:387-389`).

### What happens when I drag the window to another display?

The display-rate override is updated for the new screen and, when the display or its rate changed,
that same call recomputes the HDR decision (`iina/VideoView.swift:257-259`), reached from
`windowDidChangeScreen` (`iina/PlayerWindowController.swift:618-620`). So the panel's headroom and
refresh rate follow the window rather than the launch screen.

### What happens when the panel's brightness changes while HDR is playing?

The app watches `didChangeScreenParametersNotification` and re-decides only when the decision itself
would flip (`iina/VideoView.swift:495-508`), because that notification arrives at a high rate while a
brightness ramps. The window controller filters the same notification to frame and display-id changes
for the same reason (`iina/MainWindowController.swift:610-627`). Measured on this panel, the captured
picture did not change between 100%, 95% and 50% brightness, while the tone-mapping peak did, because
it follows the live headroom.

### Can I run it against another Vulkan driver?

Yes, for comparison: set `IINA_VK_DRIVER_FILES` to another ICD manifest and the app uses that instead
of the bundled one (`iina/AppDelegate.swift:195-206`). It is how the MoltenVK comparison runs were
made. Check `Driver name:` in `mpv.log` afterwards, because a manifest that points at the wrong
library fails at instance creation instead.

### Why is the app signed ad hoc and what does that mean for me?

Because there is no team and no provisioning profile in my build settings
(`Configs/Fork.xcconfig:12-15`), every binary — the app and each bundled dylib — is signed with `-`
and the hardened runtime option. It runs fine locally; a copy on another Mac needs
`com.apple.quarantine` cleared first.
