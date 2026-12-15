# Windows, full screen, PiP, mini player and displays

How this fork moves the window between its presentation modes, and what the video layer does in each
one. Everything here is read from the code with `file:line`; the one measured thing is the full-screen
transition cost, and I say where it was measured and what I could not explain.

## The modes

| Mode | Owner | Window |
|---|---|---|
| Main window, windowed | `MainWindowController` | resizable, OSC in it |
| Main window, full screen | `MainWindowController` + AppKit, or IINA's legacy animation | no title bar, no menu bar |
| Picture in Picture | `VideoPIPViewController` inside the main window's window | a floating system panel |
| Mini player | `MiniPlayerWindowController` | small, always-on-top-able |
| Music mode | `MiniPlayerWindowController` | mini player with a music layout |

A player is in exactly one of these as far as the presentation code is concerned, but the booleans are
tracked separately: `pipStatus` (`iina/MainWindowController.swift:99`), `isInMiniPlayer`
(`iina/PlayerCore.swift:239`) and the full-screen state below. Nothing enforces a single source of
truth across them, so both `toggleWindowFullScreen()` and `switchToMiniPlayer()` guard against
combinations themselves (`iina/MainWindowController.swift:1567`, `iina/PlayerCore.swift:779-783`).

## Full screen: a three-state machine

```mermaid
stateDiagram-v2
    windowed --> animating: toggleWindowFullScreen() asks AppKit or starts the legacy animation
    animating --> fullscreen: windowDidEnterFullScreen / legacy animation finished
    fullscreen --> animating: toggleWindowFullScreen() asks AppKit or starts the legacy animation
    animating --> windowed: windowDidExitFullScreen / legacy animation finished
    animating --> windowed: windowDidFailToEnterFullScreen
    animating --> fullscreen: windowDidFailToExitFullScreen
```

`FullScreenState` has exactly three cases — `windowed`, `animating(toFullscreen:legacy:priorWindowedFrame:)`
and `fullscreen(legacy:priorWindowedFrame:)` (`iina/MainWindowController.swift:158-161`), and it
carries the windowed frame with it, which is what makes the legacy path reversible without asking the
window where it was.

- `toggleWindowFullScreen()` switches on the state (`iina/MainWindowController.swift:1562`): from
  windowed it either starts the legacy animation or calls AppKit's `toggleFullScreen`; from full
  screen it does the reverse; while animating it refuses and logs which framework is already busy.
  It also refuses point blank while the player is in the mini player (`:1567`).
- The two implementations are selected by the `useLegacyFullScreen` preference. Native full screen is
  AppKit's, legacy is IINA's own frame animation, and both record the pre-full-screen frame in the
  state so the exit can restore it.
- `windowWillEnterFullScreen` (`iina/MainWindowController.swift:1288`) calls
  `fsState.startAnimatingToFullScreen(legacy:priorWindowedFrame:)` (`:1312`), and
  `windowWillExitFullScreen` (`:1422`) calls `fsState.startAnimatingToWindow()` (`:1437`).

### When AppKit fails

Two callbacks exist and both rebuild the state so that the animation-finished path lands in the state
the window is actually in:

- `windowDidFailToEnterFullScreen` (`iina/MainWindowController.swift:1377`) logs
  `AppKit failed to enter full screen mode! Restoring previous windowed state` at warning level,
  rewrites the state to `.animating(toFullscreen: false, …)`, finishes the animation, and restores the
  title bar, toolbar, UI visibility and always-on-top setting.
- `windowDidFailToExitFullScreen` (`:1530`) does the mirror image and rebuilds the full-screen state.

If either is called in a state that is not the matching animation, the code logs
`Unable to restore windowed state: <state>` at error level, because that combination means something
is wrong in IINA or AppKit rather than in the display.

**Untested:** I have never seen AppKit fail to enter or leave full screen on this machine, so neither
recovery path has been exercised. They are code I read, not behaviour I watched.

### What the video layer does during a transition

Nothing, and that is the design. The layer's `contentsGravity` is `.resize` while a live resize is in
progress and `.resizeAspectFill` otherwise (`iina/ViewLayer.swift:28-32`), so the old frame is
stretched into each intermediate size and the video output draws the next frame at the new size
itself. The window code makes no redraw call at any point: the forced-draw path that upstream has is
gone from this tree, and nothing observes the video view's frame. A geometry change
reaches the video output because the driver watches the layer's `bounds` and `contentsScale` itself. If
a report ever says the picture did not update after a window change, the thing to check is whether the
driver's swapchain configure ran — `sample` the process and look for `nextDrawable`, or read the
swapchain in a Metal trace — not a redraw call in the app.

### What it costs

On this machine, windowed playback of a 1080p clip held 0 dropped frames over 60 s. Entering full
screen dropped about 27 frames in standard range on `4e2e1563` (41 on `2609e114`, before the Metal
layer was rewritten). **The cause is not confirmed.** A plausible reading
is drawable starvation — KosmicKrisp's `nextDrawable` can hold the video-output thread for up to a
second while the display mode changes — and the thing that would settle it is `sample` on the process
during a transition. Until then, treat the number as real and the explanation as a guess.

## Picture in Picture

`PIPStatus` has three cases — `notInPIP`, `inPIP` and `intermediate`
(`iina/MainWindowController.swift:245-249`). `intermediate` is set in `prepareForPIPClosure` (`:2914`)
as the system panel is about to close, so an exit request that arrives during the teardown is ignored
rather than repeated: `exitPIP()` runs only from `inPIP` (`:2885-2886`), while `enterPIP()` refuses only
while the status is already `inPIP` (`:2846-2847`).

- `enterPIP()` (`iina/MainWindowController.swift:2846`) moves the live `videoView` into a
  `NSViewController` and presents it with `presentAsPicture(inPicture:)`, so PiP renders the same
  layer rather than a copy; then it applies the window behaviour preference: do nothing, hide the
  window, or minimize it (`:2864-2877`). Pausing on PiP entry is optional (`pauseWhenPip`).
- `exitPIP()` (`:2885`) prepares the PiP controller for dismissal, then restores the layer and the
  window.
- Minimizing the window can enter PiP instead of minimizing, controlled by
  `togglePipByMinimizingWindow` and, optionally, only for video
  (`iina/MainWindowController.swift:1826-1845`).
- The UI does not auto-hide while in PiP (`iina/MainWindowController.swift:1853-1859`).

**Untested:** PiP with HDR content and PiP across a display change. I have not run either.

## Mini player and music mode

`switchToMiniPlayer(automatically:)` (`iina/PlayerCore.swift:761`) hides the main window and moves
playback presentation to `MiniPlayerWindowController`. It handles the interaction with full screen
explicitly: with legacy full screen it toggles out of it first, because AppKit's `orderOut` does that
for the native path and IINA's does not (`iina/PlayerCore.swift:778-782`).

- A manual switch flips `overrideAutoSwitchToMusicMode` (`:770-774`), so choosing the mini player by
  hand also stops the automatic switch into music mode for that window.
- Music mode is a layout of the mini player, not a fourth window: video size is computed by
  `videoSizeForDisplayInMusicMode()` (`iina/MiniPlayerWindowController.swift:541`) and the automatic
  switch happens when the file turns out to be audio, guarded by that override
  (`iina/PlayerCore.swift:2555-2556`).
- `switchBackFromMiniPlayer(automatically:)` (`iina/PlayerCore.swift:859`) is the inverse and also
  flips the override when called by hand.

## Displays

Two separate things happen when the window lands on another display, and they go through different
paths:

1. **The frame rate.** `windowDidChangeScreen` calls `videoView.updateDisplayLink()`
   (`iina/PlayerWindowController.swift:618-620`). Despite the name there is no display link any more:
   it writes the display's refresh rate into mpv's `display-fps-override`
   (`iina/VideoView.swift:229-260`), taking the rate from the display mode because that is what carries
   fractional rates like 59.94 Hz, falling back to the screen's `maximumFramesPerSecond`, and never
   writing 0 (`:228-237`).
2. **The HDR decision.** It is recomputed for the new screen
   inside `updateDisplayLink()` itself, when the display or its rate changed
   (`iina/VideoView.swift:257-259`), reached from `windowDidChangeScreen`
   (`iina/PlayerWindowController.swift:618-620`). The display id it compares against is cached on the
   view (`iina/VideoView.swift:34`).

Screen-parameter notifications are filtered before any of that work runs: the app compares the window
list it cached against the new one and returns early unless a frame or display id changed
(`iina/MainWindowController.swift:610-627`). The reason is in the comment there and it is a real one —
extended range content makes `maximumExtendedDynamicRangeColorComponentValue` change at a high rate,
and processing every notification was slow enough to show up in Instruments.

**Untested:** moving a window between displays mid-playback with a measurement attached, and the
PiP-plus-display-change combination. The rows I know about were run on one display.

## What is not covered here

- The OSC, sidebar and settings layouts: they follow `Preference` and are unchanged from upstream
  apart from the glass tint described in [`FORK.md`](FORK.md).
- Legacy full screen's animation maths: it is upstream's and untouched by this fork.
- Any mode on a second display: I have one.
