//
//  VideoView.swift
//  iina
//
//  Created by lhc on 8/7/16.
//  Copyright © 2016 lhc. All rights reserved.
//

import Cocoa


class VideoView: NSView {

  weak var player: PlayerCore!

  lazy var videoLayer: ViewLayer = {
    let layer = ViewLayer(self)
    return layer
  }()

  @ReadWriteAtomic var isUninited = false

  var draggingTimer: Timer?

  // whether auto show playlist is triggered
  var playlistShown: Bool = false

  // variable for tracing mouse position when dragging in the view
  var lastMousePosition: NSPoint?

  var hasPlayableFiles: Bool = false

  // cached indicator to prevent unnecessary updates of the display rate
  var currentDisplay: CGDirectDisplayID?

  /// Refresh rate last written to mpv, in Hz.
  private var currentRefreshRate: Double?

  var isIdle = true

  private lazy var hdrSubsystem = Logger.makeSubsystem("hdr\(player.playerNumber)", ["circle.righthalf.filled"])

  // HDR decision state, kept per view so that each player window decides for itself.

  /// The screen-parameter and occlusion observers, removed in `uninit()`.
  private var hdrObservers: [NSObjectProtocol] = []
  /// When the HDR target was last engaged, or the window last came back into view.
  private var hdrEngagedAt: Date?
  /// Whether the live headroom took HDR away, so the next explicit trigger knows to try again.
  private var suspendedForHeadroom = false
  /// The peak luminance last handed to the renderer.
  private var lastDisplayPeak: Int?
  /// The target last handed to the renderer. Kept here because reading it back waits for mpv to finish with it.
  private var targetTransfer = "auto"
  private var targetPrimaries = "auto"

  lazy var subsystem = Logger.makeSubsystem("video\(player.playerNumber)", ["film"])

  static let SRGB = CGColorSpaceCreateDeviceRGB()

  // record the last mouse up event which lands on video view
  var lastEventId: Int?

  // MARK: - Attributes

  override var mouseDownCanMoveWindow: Bool {
    return true
  }

  override var isOpaque: Bool {
    return true
  }

  // MARK: - Init

  init(frame: CGRect, player: PlayerCore) {
    self.player = player
    super.init(frame: frame)

    // set up layer
    layer = videoLayer
    videoLayer.contentsScale = NSScreen.main!.backingScaleFactor
    wantsLayer = true

    // other settings
    autoresizingMask = [.width, .height]

    // dragging init
    registerForDraggedTypes([.nsFilenames, .nsURL, .string])
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// AppKit leaves the scale of a layer it did not create alone, so it has to follow the window here. That
  /// covers the windows of the mini player and picture in picture too.
  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    guard let scale = window?.backingScaleFactor, scale != videoLayer.contentsScale else { return }
    videoLayer.contentsScale = scale
  }

  /// Uninitialize this view.
  ///
  /// This method will stop drawing and tear down the mpv core. This is done before sending a quit command to mpv.
  /// - Important: Once mpv has been instructed to quit accessing the mpv core can result in a crash, therefore locks must be
  ///     used to coordinate uninitializing the view so that other threads do not attempt to use the mpv core while it is shutting down.
  func uninit() {
    $isUninited.withWriteLock() { isUninited in
      guard !isUninited else { return }
      isUninited = true

      // Stop the HDR observers first, so no notification reaches a view that is being torn down.
      hdrObservers.forEach { NotificationCenter.default.removeObserver($0) }
      hdrObservers.removeAll()

      player.mpv.mpvUninitRendering()
    }
  }

  deinit {
    uninit()
  }

  override func draw(_ dirtyRect: NSRect) {
    // do nothing
  }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
    return Preference.bool(for: .videoViewAcceptsFirstMouse)
  }

  /// Workaround for issue #4183, Cursor remains visible after resuming playback with the touchpad using secondary click
  ///
  /// See `MainWindowController.workaroundCursorDefect` and the issue for details on this workaround.
  override func rightMouseDown(with event: NSEvent) {
    player.mainWindow.rightMouseDown(with: event)
    super.rightMouseDown(with: event)
  }

  /// Workaround for issue #3211, Legacy fullscreen is broken (11.0.1)
  ///
  /// Changes in Big Sur broke the legacy full screen feature. The `MainWindowController` method `legacyAnimateToWindowed`
  /// had to be changed to get this feature working again. Under Big Sur that method now calls the AppKit method
  /// `window.styleMask.insert(.titled)`. This is a part of restoring the window's style mask to the way it was before entering
  /// full screen mode. A side effect of restoring the window's title is that AppKit stops calling `MainWindowController.mouseUp`.
  /// This appears to be a defect in the Cocoa framework. See the issue for details. As a workaround the mouse up event is caught in
  /// the view which then calls the window controller's method.
  override func mouseUp(with event: NSEvent) {
    lastEventId = event.eventNumber
    // Only check for Big Sur or greater, not if the preference use legacy full screen is enabled as
    // that can be changed while running and once the window title has been removed and added back
    // AppKit malfunctions from then on. The check for running under Big Sur or later isn't really
    // needed as it would be fine to always call the controller. The check merely makes it clear
    // that this is only needed due to macOS changes starting with Big Sur.
    player.mainWindow.mouseUp(with: event)
  }

  // MARK: Drag and drop

  override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
    hasPlayableFiles = (player.acceptFromPasteboard(sender, isPlaylist: true) == .copy)
    return player.acceptFromPasteboard(sender)
  }

  @objc func showPlaylist() {
    player.mainWindow.menuShowPlaylistPanel(.dummy)
    playlistShown = true
  }

  private func createTimer() {
    draggingTimer = Timer.scheduledTimer(timeInterval: TimeInterval(0.3), target: self,
                                         selector: #selector(showPlaylist), userInfo: nil, repeats: false)
  }

  private func destroyTimer() {
    if let draggingTimer {
      draggingTimer.invalidate()
    }
    draggingTimer = nil
  }

  override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {

    guard !player.isInMiniPlayer && !playlistShown && hasPlayableFiles else { return super.draggingUpdated(sender) }

    func inTriggerArea(_ point: NSPoint?) -> Bool {
      guard let point, let frame = player.mainWindow.window?.frame else { return false }
      return point.x > (frame.maxX - frame.width * 0.2)
    }

    let position = NSEvent.mouseLocation

    if position != lastMousePosition {
      if inTriggerArea(lastMousePosition) {
        destroyTimer()
      }
      if inTriggerArea(position) {
        createTimer()
      }
      lastMousePosition = position
    }

    return super.draggingUpdated(sender)
  }

  override func draggingExited(_ sender: NSDraggingInfo?) {
    destroyTimer()
  }

  override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    return player.openFromPasteboard(sender)
  }

  override func draggingEnded(_ sender: NSDraggingInfo) {
    destroyTimer()
    if playlistShown {
      player.mainWindow.sidebars.hideAllSideBars()
    }
    playlistShown = false
    lastMousePosition = nil
  }

  // MARK: Display rate

  /// Hand the window's display refresh rate to mpv.
  ///
  /// mpv paces its own frames, so the app runs no display link and there is nothing to start. What
  /// mpv needs is the rate of the display the window is on.
  func startDisplayLink() {
    updateDisplayLink()
  }

  /// Write the refresh rate of the window's display to mpv's `display-fps-override`.
  ///
  /// The display mode is the source that carries fractional rates such as 59.94 Hz on an external
  /// display. It can report 0 for the built-in panel of an Apple silicon Mac, so the screen's maximum
  /// frames per second is the fallback. A rate of 0 or less is never written: mpv would then pace
  /// frames from nothing.
  func updateDisplayLink() {
    guard let window, let screen = window.screen else { return }

    let displayId = screen.displayId
    let displayChanged = currentDisplay != displayId
    currentDisplay = displayId

    var rate: Double = 0
    if let displayId, let mode = CGDisplayCopyDisplayMode(displayId) {
      rate = mode.refreshRate
    }
    if !(rate > 0) {
      rate = Double(screen.maximumFramesPerSecond)
    }
    guard rate > 0 else {
      guard currentRefreshRate != 0 else { return }
      log("No display refresh rate available, leaving the rate mpv paces from unset", level: .warning)
      player.mpv.setStringToDefaultAsync(MPVOption.Video.displayFpsOverride)
      currentRefreshRate = 0
      return
    }

    let rateChanged = rate != currentRefreshRate
    if rateChanged {
      currentRefreshRate = rate
      log("Display refresh rate is \(rate) Hz", level: .verbose)
      player.mpv.setStringAsync(MPVOption.Video.displayFpsOverride, String(rate))
    }

    if displayChanged || rateChanged {
      if displayChanged && hdrTargetEngaged() { waitForHeadroom() }
      refreshEdrMode()
    }
  }

  // MARK: - Reducing Energy Use

  /// Resume the display rate and HDR work that was suspended while idle.
  func displayActive() {
    isIdle = false
    startDisplayLink()
  }

  /// Mark this player as idle.
  ///
  /// IINA is idle when nothing is changing on screen, which is most of the time when playback is
  /// paused. With no frames to pace and no display link to run, being idle costs the app nothing; the
  /// flag is read by the window controller when it decides how the window may be resized.
  func displayIdle() {
    isIdle = true
  }

  private var iccProfileTakenAway = false

  /// Apply the user's preference for the ICC profile of the display.
  ///
  /// The video output tags the layer's colour space from the swapchain it negotiated and macOS colour
  /// manages the window from that tag, so handing the renderer the display profile as well would
  /// convert twice. Nothing here writes to the layer any more. The preference now only switches off
  /// mpv's own profile handling, as it did before, so a `icc-profile` the user sets in `mpv.conf`
  /// still applies unless the preference is off.
  private func setICCProfile() {
    guard !Preference.bool(for: .loadIccProfile) else {
      logHDR("Using the colour space the video output tags on the layer")
      // Only when it was taken away: a plugin may have set another one.
      if iccProfileTakenAway { player.mpv.setStringAsync(MPVOption.GPURendererOptions.iccProfile, player.mpv.userICCProfile) }
      iccProfileTakenAway = false
      return
    }
    logHDR("Not using ICC profile due to user preference")
    iccProfileTakenAway = true
    player.mpv.setStringAsync(MPVOption.GPURendererOptions.iccProfile, "")
  }

  /// Take the user's ICC profile away for an HDR target, which mpv would otherwise ignore in favour of the profile.
  private func clearICCProfileForHDR() {
    iccProfileTakenAway = true
    player.mpv.setStringAsync(MPVOption.GPURendererOptions.iccProfile, "")
  }
}

// MARK: - HDR

extension VideoView {
  func refreshEdrMode() {
    applyEdrDecision(allowResumeAfterSuspend: true)
  }

  /// Decide the target colour space from the file and the display's headroom.
  ///
  /// The user's preference for HDR output is part of the decision: with it off, an HDR file takes the
  /// SDR path, which returns mpv's target to auto and clears the HDR target a previous file may have
  /// left behind.
  ///
  /// - Parameter allowResumeAfterSuspend: whether this trigger may bring HDR back after the live
  ///     headroom took it away. Reloading a file, changing a preference or moving the window all
  ///     pass true; the brightness notifications pass false, so a display that has lost its
  ///     headroom cannot oscillate.
  private func applyEdrDecision(allowResumeAfterSuspend: Bool) {
    guard player.mainWindow.loaded, player.info.state.loaded, let displayId = currentDisplay else { return }
    observeScreenParameters()
    let screen = self.window?.screen
    if allowResumeAfterSuspend { suspendedForHeadroom = false }
    NSScreen.logEDR("Refreshing HDR for \(player.subsystem.rawValue) on display\(displayId)",
                    screen, subsystem: hdrSubsystem)
    let hdrVideo = isHDRVideo()
    let edrEnabled: Bool?
    if hdrVideo, player.info.hdrEnabled, let screen,
       headroomAllowsHDR(on: screen) {
      edrEnabled = requestEdrMode()
      setToneMappingForHDR()
    } else {
      if hdrVideo {
        if player.info.hdrEnabled {
          logHDR("HDR video with no headroom left on this display; tone mapping to the SDR target")
        } else {
          logHDR("HDR video with the HDR preference off; tone mapping to the SDR target")
        }
      }
      edrEnabled = false
      setToneMappingForSDR(hdrVideo: hdrVideo)
    }
    // The sidebar's HDR switch reports whether this file could be shown in HDR here, not whether it
    // is right now: the switch has to stay reachable to turn HDR back on once it is off, and while
    // the panel is too bright for it.
    let edrAvailable = hdrVideo &&
      (screen?.maximumPotentialExtendedDynamicRangeColorComponentValue ?? 1.0) > 1.0
    if player.info.hdrAvailable != edrAvailable {
      player.info.hdrAvailable = edrAvailable
      player.postNotification(.iinaHDRChanged)
    }
    if edrEnabled == true {
      clearICCProfileForHDR()
    } else {
      setICCProfile()
    }
  }

  /// Returns `true` if the video being played is a HDR video.
  /// - Returns: `true` if the video is known to be a HDR video, `false` if the video is SDR or the required information is not
  ///     available.
  private func isHDRVideo() -> Bool {
    guard let mpv = player.mpv else { return false }
    guard let primaries = mpv.getString(MPVProperty.videoParamsPrimaries), let gamma = mpv.getString(MPVProperty.videoParamsGamma) else {
      logHDR("Video gamma and primaries not available")
      return false
    }
    let peak = mpv.getDouble(MPVProperty.videoParamsSigPeak)
    logHDR("Video gamma=\(gamma), primaries=\(primaries), sig_peak=\(peak)")

    // HDR videos use a Hybrid Log Gamma (HLG) or a Perceptual Quantization (PQ) transfer function.
    guard gamma == "hlg" || gamma == "pq" else { return false }

    switch primaries {
    case "bt.2020", "display-p3":
      return true

    case "bt.709":
      return false // SDR

    default:
      logHDR("Unsupported color space: gamma=\(gamma) primaries=\(primaries)", level: .warning)
      return false
    }
  }

  func requestEdrMode() -> Bool? {
    guard let mpv = player.mpv else { return false }

    guard (window?.screen?.maximumPotentialExtendedDynamicRangeColorComponentValue ?? 1.0) > 1.0 else {
      logHDR("HDR video was found but the display does not support EDR mode")
      return false
    }

    guard player.info.hdrEnabled else { return nil }

    // The driver owns the layer's colour space and its extended dynamic range metadata: it tags
    // them from the swapchain, so the app only tells mpv what the display can show. A PQ swapchain
    // is BT.2020, which is why the target primaries follow the swapchain and not the file.
    // A HLG file keeps its own transfer: the system decoders hand HLG frames to the compositor, so
    // converting them to PQ on the way to the layer changes the curve the display is calibrated for.
    // PQ files go out as PQ.
    let transfer = hdrTransfer()
    if !hdrTargetEngaged() { waitForHeadroom() }
    logHDR("Asking mpv for a BT.2020 \(transfer.uppercased()) target")
    resetWideGamutTransfer()
    mpv.setStringAsync(MPVOption.GPURendererOptions.targetColorspaceHint, "yes")
    setTarget(primaries: "bt.2020", transfer: transfer)
    return true
  }

  /// A change of these options can hold mpv's core until the next frame, so nothing here waits for it.
  private func setTarget(primaries: String, transfer: String) {
    targetPrimaries = primaries
    targetTransfer = transfer
    player.mpv.setStringAsync(MPVOption.GPURendererOptions.targetPrim, primaries)
    player.mpv.setStringAsync(MPVOption.GPURendererOptions.targetTrc, transfer)
  }

  /// Give macOS time to grant headroom before a live reading of 1.0 counts, then decide.
  private func waitForHeadroom() {
    hdrEngagedAt = Date()
    DispatchQueue.main.asyncAfter(deadline: .now() + VideoView.headroomGrantDelay) { [weak self] in
      self?.screenParametersChanged()
    }
  }

  /// Whether the display has headroom for HDR right now.
  ///
  /// macOS lowers the live headroom as the panel's brightness rises and restores it when the
  /// brightness drops, so the decision has to follow the live value rather than the potential one.
  private func headroomAllowsHDR(on screen: NSScreen) -> Bool {
    // A display that cannot show extended range at all never gets the HDR target.
    guard screen.maximumPotentialExtendedDynamicRangeColorComponentValue > 1.0 else { return false }
    let live = screen.maximumExtendedDynamicRangeColorComponentValue
    let engaged = hdrTargetEngaged()
    if engaged {
      // macOS grants live headroom only once an extended range layer is on screen, so a reading of
      // 1.0 taken right after the HDR target was engaged says nothing yet. A re-check is scheduled
      // for the end of that delay.
      if live <= 1.0, let since = hdrEngagedAt,
         Date().timeIntervalSince(since) < VideoView.headroomGrantDelay {
        return true
      }
      // macOS gives no headroom to a window it is not showing, so a covered or hidden window reads
      // 1.0 whatever the panel can do. The decision waits until the window is visible again.
      if let window, !window.occlusionState.contains(.visible) {
        return true
      }
      let allowed = live > 1.0
      if !allowed {
        suspendedForHeadroom = true
        logHDR("Live headroom is 1.0; dropping to the SDR target")
      }
      return allowed
    }
    // macOS reports no headroom at all while nothing asks for extended range, so this panel cannot
    // tell HDR to come back on its own: a suspension ends only on the next explicit trigger, which
    // clears the flag before asking.
    return !suspendedForHeadroom
  }

  /// The HDR transfer the frames reaching the renderer carry.
  ///
  /// It is read after the filter chain, because `video-params` is the chain's input: a filter that
  /// changes the transfer, such as stripping Dolby Vision from a profile 8.4 file to leave its HLG
  /// base layer, shows only in `video-out-params`, which is set once the renderer is configured.
  private func hdrTransfer() -> String {
    let gamma = player.mpv.getString("video-out-params/gamma") ?? player.mpv.getString(MPVProperty.videoParamsGamma)
    return gamma == "hlg" ? "hlg" : "pq"
  }

  /// Whether mpv is rendering to an HDR transfer rather than the SDR one.
  private func hdrTargetEngaged() -> Bool {
    targetTransfer == "pq" || targetTransfer == "hlg"
  }

  /// How long macOS gets to grant headroom after the HDR target is engaged, or after the window
  /// comes back into view, before a live reading of 1.0 counts as no headroom.
  private static let headroomGrantDelay: TimeInterval = 1.5

  /// Recompute when the display's parameters change, which includes brightness, and when this
  /// view's window comes back into view. Each view registers once and removes both observers in
  /// `uninit()`.
  ///
  /// The screen notification arrives at a high rate while a brightness ramp runs, so the handler
  /// only acts when the decision itself would flip.
  private func observeScreenParameters() {
    guard hdrObservers.isEmpty, !isUninited else { return }
    let center = NotificationCenter.default
    hdrObservers.append(center.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                           object: nil, queue: .main) { [weak self] _ in
      guard let self, !self.isUninited else { return }
      self.screenParametersChanged()
    })
    hdrObservers.append(center.addObserver(forName: NSWindow.didChangeOcclusionStateNotification,
                                           object: nil, queue: .main) { [weak self] notification in
      guard let self, !self.isUninited, let window = notification.object as? NSWindow,
            window === self.window, window.occlusionState.contains(.visible) else { return }
      self.windowBecameVisible()
    })
  }

  /// A window that comes back into view asks for HDR again: while it was covered or opened behind
  /// another window, macOS reported no headroom for it and the SDR target may have been chosen.
  private func windowBecameVisible() {
    guard player.mainWindow.loaded, player.info.state.loaded else { return }
    if isHDRVideo() && player.info.hdrEnabled && !hdrTargetEngaged() {
      applyEdrDecision(allowResumeAfterSuspend: true)
    } else if hdrTargetEngaged() {
      waitForHeadroom()
    }
  }

  private func screenParametersChanged() {
    guard !isUninited, player.mainWindow.loaded, player.info.state.loaded,
          let screen = window?.screen else { return }
    let wantsHDR = isHDRVideo() && player.info.hdrEnabled &&
      headroomAllowsHDR(on: screen)
    let hasHDR = hdrTargetEngaged()
    let transferStale = wantsHDR && hasHDR &&
      hdrTransfer() != targetTransfer
    if wantsHDR != hasHDR || transferStale {
      applyEdrDecision(allowResumeAfterSuspend: false)
    } else if wantsHDR && screen.maximumExtendedDynamicRangeColorComponentValue > 1.0 {
      // The headroom macOS grants moves with the panel's brightness, and the target peak follows it
      // once it has moved past the hysteresis.
      let previousPeak = lastDisplayPeak
      if displayPeakLuminance() != previousPeak { setToneMappingForHDR() }
    }
  }

  /// Return the peak luminance of the display the window is on, in nits.
  ///
  /// macOS reports the headroom of a display over its reference white but neither end of that
  /// scale in nits, and it reports it only for displays that can show extended dynamic range
  /// content at all. The reference white an extended dynamic range value of 1.0 stands for is
  /// 500 nits on Apple's built-in panels. On the built-in panel of an M5 MacBook Air the result
  /// is 1000 nits, which reproduces QuickTime Player's rendering of the same frame to within one
  /// code value of an 8-bit capture.
  private func displayPeakLuminance() -> Int? {
    guard let screen = window?.screen else { return nil }
    let potential = screen.maximumPotentialExtendedDynamicRangeColorComponentValue
    guard potential > 1.0 else { return nil }
    // The live headroom is what the panel is giving the window right now, and macOS hands out less of
    // it as the panel's brightness rises; the potential value only says what the panel could do. The
    // live value also wobbles while a brightness ramp runs, so a new peak is adopted only once it has
    // moved clear of the last one.
    let live = screen.maximumExtendedDynamicRangeColorComponentValue
    let headroom = live > 1.0 ? live : potential
    let peak = Int((headroom * VideoView.referenceWhiteLuminance).rounded())
    if let last = lastDisplayPeak, abs(peak - last) < VideoView.displayPeakHysteresis {
      return last
    }
    lastDisplayPeak = peak
    return peak
  }

  /// How far a new peak reading has to move before it replaces the one last handed to the renderer.
  private static let displayPeakHysteresis: Int = 100

  /// The luminance, in nits, that an extended dynamic range value of 1.0 stands for.
  private static let referenceWhiteLuminance: Double = 500

  /// Set the mpv tone mapping options appropriately for a HDR video.
  ///
  /// If tone mapping is enabled then this method will set the following mpv options based on IINA's tone mapping settings:
  /// - [target-peak](https://mpv.io/manual/stable/#options-target-peak)
  /// - [tone-mapping](https://mpv.io/manual/stable/#options-tone-mapping)
  ///
  /// Otherwise these options will be set to their default values.
  private func setToneMappingForHDR() {
    guard let mpv = player.mpv else { return }
    guard Preference.bool(for: .enableToneMapping) else {
      // Reset options to their defaults.
      mpv.setStringToDefaultAsync(MPVOption.GPURendererOptions.targetPeak)
      mpv.setStringToDefaultAsync(MPVOption.GPURendererOptions.toneMapping)
      mpv.setStringToDefaultAsync(MPVOption.GPURendererOptions.toneMappingParam)
      return
    }
    var targetPeak = "auto"
    if Preference.bool(for: .enableToneMappingTargetPeakOverride) {
      targetPeak = String(Preference.integer(for: .toneMappingTargetPeakOverride))
    } else if let peak = displayPeakLuminance() {
      logHDR("Display peak luminance: \(peak) nits")
      targetPeak = String(peak)
    } else {
      // mpv has no way of querying the display under macOS, so auto mode falls back to the peak
      // implied by the target transfer function.
      logHDR("Unable to determine the display peak luminance, using mpv auto mode", level: .warning)
    }
    let (algorithm, param) = toneMappingCurve()
    logHDR("Will enable tone mapping: target-peak=\(targetPeak) algorithm=\(algorithm) param=\(param)")
    mpv.setStringAsync(MPVOption.GPURendererOptions.targetPeak, targetPeak)
    mpv.setStringAsync(MPVOption.GPURendererOptions.toneMapping, algorithm)
    mpv.setStringAsync(MPVOption.GPURendererOptions.toneMappingParam, param)
  }

  /// Whether this file has colours outside sRGB that the window's display can show in standard range.
  ///
  /// mpv's automatic SDR target is sRGB, which squeezes such a file before macOS sees it. An HDR file
  /// shown in standard range is one too. On a display that is not P3 that is still the better result:
  /// mpv maps the gamut where macOS would clip it.
  private func wantsWideGamutTarget() -> Bool {
    guard window?.screen?.canRepresent(.p3) == true else { return false }
    // A photo's colours can come from its embedded profile, which only the renderer reads: a Display P3 JPEG or HEIC
    // is reported as bt.709. An sRGB one looks the same on either target.
    if player.mpv.getFlag("current-tracks/video/image") { return true }
    guard let primaries = player.mpv.getString(MPVProperty.videoParamsPrimaries) else { return false }
    return ["display-p3", "dci-p3", "bt.2020"].contains(primaries)
  }

  /// Hand the sRGB curve back to mpv after a wide gamut file, leaving a value the user set alone otherwise.
  private func resetWideGamutTransfer() {
    guard targetPrimaries == "display-p3" else { return }
    player.mpv.setStringToDefaultAsync(MPVOption.GPURendererOptions.treatSrgbAsPower22)
  }

  /// The tone mapping algorithm and its parameter the user chose in Settings.
  private func toneMappingCurve() -> (algorithm: String, param: String) {
    let algorithm = Preference.enum(for: .toneMappingAlgorithm) as Preference.ToneMappingAlgorithmOption
    let param = Preference.bool(for: .enableToneMappingParamOverride)
      ? String(Preference.double(for: .toneMappingParamOverride)) : "default"
    return (String(describing: algorithm), param)
  }

  /// Set the mpv tone mapping options appropriately for the SDR target.
  ///
  /// If tone mapping is enabled then this method will set the following mpv options back to their default value (`auto`):
  /// - [target-peak](https://mpv.io/manual/stable/#options-target-peak)
  /// - [tone-mapping](https://mpv.io/manual/stable/#options-tone-mapping)
  ///
  /// An HDR file ends here when HDR is off or the display has no headroom. It is the one that needs tone
  /// mapping most, so with `hdrVideo` set the user's fixed peak, algorithm and parameter are kept.
  /// With tone mapping disabled these options will be set to their default values.
  private func setToneMappingForSDR(hdrVideo: Bool) {
    guard let mpv = player.mpv else { return }
    let wideGamut = wantsWideGamutTarget()
    // The hint changes last on the way back to the defaults and first otherwise, so that no frame goes out in
    // the HDR curve on a layer already tagged as standard range.
    if wideGamut {
      logHDR("Asking mpv for a Display P3 target")
      // macOS decodes a Display P3 layer with the piecewise sRGB curve. Encoding it as a pure power
      // of 2.2, mpv's default, lifts the shadows.
      mpv.setStringAsync(MPVOption.GPURendererOptions.treatSrgbAsPower22, "no")
      mpv.setStringAsync(MPVOption.GPURendererOptions.targetColorspaceHint, "yes")
      setTarget(primaries: "display-p3", transfer: "srgb")
    } else {
      // Back to the defaults, so the driver negotiates the target on its own.
      resetWideGamutTransfer()
      setTarget(primaries: "auto", transfer: "auto")
      mpv.setStringAsync(MPVOption.GPURendererOptions.targetColorspaceHint, "no")
    }
    guard Preference.bool(for: .enableToneMapping) else {
      // Reset options to their defaults.
      mpv.setStringToDefaultAsync(MPVOption.GPURendererOptions.targetPeak)
      mpv.setStringToDefaultAsync(MPVOption.GPURendererOptions.toneMapping)
      mpv.setStringToDefaultAsync(MPVOption.GPURendererOptions.toneMappingParam)
      return
    }
    // The user's fixed peak holds on a display that cannot show extended range too.
    let targetPeak = hdrVideo && Preference.bool(for: .enableToneMappingTargetPeakOverride)
      ? String(Preference.integer(for: .toneMappingTargetPeakOverride)) : "auto"
    let (algorithm, param) = hdrVideo ? toneMappingCurve() : ("auto", "default")
    logHDR("Will enable tone mapping: target-peak=\(targetPeak) algorithm=\(algorithm) param=\(param)")
    mpv.setStringAsync(MPVOption.GPURendererOptions.targetPeak, targetPeak)
    mpv.setStringAsync(MPVOption.GPURendererOptions.toneMapping, algorithm)
    mpv.setStringAsync(MPVOption.GPURendererOptions.toneMappingParam, param)
  }

  // MARK: - Utils

  func logHDR(_ message: @autoclosure () -> String, level: Logger.Level = .debug) {
    Logger.log(message, level: level, subsystem: hdrSubsystem)
  }

  func log(_ message: @autoclosure () -> String, level: Logger.Level = .debug) {
    Logger.log(message, level: level, subsystem: subsystem)
  }
}
