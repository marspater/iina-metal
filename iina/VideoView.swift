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
  private var currentRefreshRate: Double = 0

  var isIdle = true

  private lazy var hdrSubsystem = Logger.makeSubsystem("hdr\(player.playerNumber)", ["circle.righthalf.filled"])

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

  /// Uninitialize this view.
  ///
  /// This method will stop drawing and tear down the mpv core. This is done before sending a quit command to mpv.
  /// - Important: Once mpv has been instructed to quit accessing the mpv core can result in a crash, therefore locks must be
  ///     used to coordinate uninitializing the view so that other threads do not attempt to use the mpv core while it is shutting down.
  func uninit() {
    $isUninited.withWriteLock() { isUninited in
      guard !isUninited else { return }
      isUninited = true

      stopDisplayLink()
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

  /// Retained for the callers that stop drawing. mpv paces its own frames, so there is nothing to stop.
  @objc func stopDisplayLink() {}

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
      log("No display refresh rate available, leaving the rate mpv paces from unset", level: .warning)
      player.mpv.setStringToDefault(MPVOption.Video.displayFpsOverride)
      currentRefreshRate = 0
      return
    }

    let rateChanged = rate != currentRefreshRate
    if rateChanged {
      currentRefreshRate = rate
      log("Display refresh rate is \(rate) Hz", level: .verbose)
      player.mpv.setDouble(MPVOption.Video.displayFpsOverride, rate)
    }

    if displayChanged || rateChanged {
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
      return
    }
    logHDR("Not using ICC profile due to user preference")
    player.mpv.setString(MPVOption.GPURendererOptions.iccProfile, "")
  }
}

// MARK: - HDR

extension VideoView {
  func refreshEdrMode() {
    guard player.mainWindow.loaded, player.info.state.loaded, let displayId = currentDisplay else { return }
    if let screen = self.window?.screen {
      NSScreen.logEDR("Refreshing HDR for \(player.subsystem.rawValue) on display\(displayId)",
                      screen, subsystem: hdrSubsystem)
    }
    let edrEnabled: Bool?
    if isHDRVideo() {
      edrEnabled = requestEdrMode()
      setToneMappingForHDR()
    } else {
      edrEnabled = false
      setToneMappingForSDR()
    }
    let edrAvailable = edrEnabled != false
    if player.info.hdrAvailable != edrAvailable {
      player.info.hdrAvailable = edrAvailable
      player.postNotification(.iinaHDRChanged)
    }
    if edrEnabled != true { setICCProfile() }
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

    guard let primaries = mpv.getString(MPVProperty.videoParamsPrimaries) else { return false }
    let name: CFString
    switch primaries {
    case "display-p3":
      name = CGColorSpace.displayP3_PQ

    case "bt.2020":
      name = CGColorSpace.itur_2100_PQ

    default:
      // Since isHDRVideo checked the primaries this should not occur.
      logHDR("Unsupported color space: primaries=\(primaries)", level: .error)
      return false
    }

    logHDR("Using HDR color space instead of ICC profile")

    videoLayer.wantsExtendedDynamicRangeContent = true
    videoLayer.colorspace = CGColorSpace(name: name)
#if USE_ICC_PROFILE_AUTO // See setICCProfile.
    mpv.setFlag(MPVOption.GPURendererOptions.iccProfileAuto, false)
#else
    mpv.setString(MPVOption.GPURendererOptions.iccProfile, "")
#endif
    mpv.setString(MPVOption.GPURendererOptions.targetPrim, primaries)
    // PQ videos will be display as it was, HLG videos will be converted to PQ
    mpv.setString(MPVOption.GPURendererOptions.targetTrc, "pq")
    return true
  }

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
      mpv.setStringToDefault(MPVOption.GPURendererOptions.targetPeak)
      mpv.setStringToDefault(MPVOption.GPURendererOptions.toneMapping)
      mpv.setStringToDefault(MPVOption.GPURendererOptions.toneMappingParam)
      return
    }
    var targetPeak = "auto"
    if Preference.bool(for: .enableToneMappingTargetPeakOverride) {
      targetPeak = String(Preference.integer(for: .toneMappingTargetPeakOverride))
    } else {
      // In auto mode mpv will use the target display's peak brightness, if available. Otherwise
      // mpv will apply an appropriate value based on the transfer characteristics of the display.
      // However, mpv is currently missing code for querying the display under macOS. So IINA
      // attempts to determine peak brightness of the display itself and only uses mpv auto mode
      // if unable to obtain the display's brightness.
      if let displayInfo = CoreDisplay_DisplayCreateInfoDictionary(currentDisplay!)?.takeRetainedValue()
          as? [String: AnyObject] {
        logHDR("Successfully obtained information about the display")
        // Apple Silicon Macs use the key NonReferencePeakHDRLuminance.
        if let hdrLuminance = displayInfo["NonReferencePeakHDRLuminance"] as? Int {
          logHDR("Found NonReferencePeakHDRLuminance: \(hdrLuminance)")
          targetPeak = String(hdrLuminance)
        } else if let hdrLuminance = displayInfo["DisplayBacklight"] as? Int {
          // Intel Macs use the key DisplayBacklight.
          logHDR("Found DisplayBacklight: \(hdrLuminance)")
          targetPeak = String(hdrLuminance)
        } else {
          logHDR("Didn't find NonReferencePeakHDRLuminance or DisplayBacklight, using mpv auto mode")
          logHDR("Display info dictionary:" + displayInfo.toStringForLog(), level: .verbose)
        }
      } else {
        logHDR("Unable to obtain display information, using mpv auto mode", level: .warning)
      }
    }
    let algorithm = String(describing: Preference.enum(for: .toneMappingAlgorithm) as
                           Preference.ToneMappingAlgorithmOption)
    let param = {
      guard Preference.bool(for: .enableToneMappingParamOverride) else { return "default" }
      return String(Preference.double(for: .toneMappingParamOverride))
    }()
    logHDR("Will enable tone mapping: target-peak=\(targetPeak) algorithm=\(algorithm) param=\(param)")
    mpv.setString(MPVOption.GPURendererOptions.targetPeak, targetPeak)
    mpv.setString(MPVOption.GPURendererOptions.toneMapping, algorithm)
    mpv.setString(MPVOption.GPURendererOptions.toneMappingParam, param)
  }

  /// Set the mpv tone mapping options appropriately for a SDR video.
  ///
  /// If tone mapping is enabled then this method will set the following mpv options back to their default value (`auto`):
  /// - [target-peak](https://mpv.io/manual/stable/#options-target-peak)
  /// - [tone-mapping](https://mpv.io/manual/stable/#options-tone-mapping)
  ///
  /// Otherwise these options will be set to their default values.
  private func setToneMappingForSDR() {
    guard let mpv = player.mpv else { return }
    guard Preference.bool(for: .enableToneMapping) else {
      // Reset options to their defaults.
      mpv.setStringToDefault(MPVOption.GPURendererOptions.targetPeak)
      mpv.setStringToDefault(MPVOption.GPURendererOptions.toneMapping)
      mpv.setStringToDefault(MPVOption.GPURendererOptions.toneMappingParam)
      return
    }
    logHDR("Will enable tone mapping: target-peak=auto algorithm=auto param=default")
    mpv.setString(MPVOption.GPURendererOptions.targetPeak, "auto")
    mpv.setString(MPVOption.GPURendererOptions.toneMapping, "auto")
    mpv.setString(MPVOption.GPURendererOptions.toneMappingParam, "default")
  }

  // MARK: - Utils

  func logHDR(_ message: @autoclosure () -> String, level: Logger.Level = .debug) {
    Logger.log(message, level: level, subsystem: hdrSubsystem)
  }

  func log(_ message: @autoclosure () -> String, level: Logger.Level = .debug) {
    Logger.log(message, level: level, subsystem: subsystem)
  }
}
