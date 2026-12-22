//
//  LiveTextSupport.swift
//  iina
//
//  Created by Yuze Jiang on 5/26/25.
//  Copyright © 2025 lhc. All rights reserved.
//

import Cocoa
import VisionKit

fileprivate let subsystem = Logger.makeSubsystem("livetext", ["text.viewfinder"])
fileprivate func liveTextLog(_ str: @autoclosure () -> String, level: Logger.Level = .debug) {
  Logger.log(str, level: level, subsystem: subsystem)
}


@preconcurrency
@MainActor
class LiveTextController: NSObject {
  private weak var mainWindow: MainWindowController!

  var overlayView: NSView?
  var analysisTask: Task<Void, Never>?
  /// Size of the frame the current analysis was made from.
  private var snapshotSize: NSSize = .zero

  var isSelected: Bool = false
  var isMenuOpen: Bool = false
  var isHighlighted: Bool = false
  var isActive: Bool {
    isSelected || isMenuOpen || isHighlighted
  }
  var isShown: Bool {
    overlayView != nil
  }
  var isAvailable: Bool {
    mainWindow.pipStatus == .notInPIP
      && !mainWindow.interactiveMode.isActive
      && !mainWindow.player.isInMiniPlayer
      && !mainWindow.videoZoom.isZoomed
  }
  private var wasUIHiddenByLiveText: Bool = false

  init(mainWindow: MainWindowController) {
    self.mainWindow = mainWindow
    super.init()

    UserDefaults.standard.addObserver(self, forKeyPath: PK.compactUI.rawValue, context: nil)
  }

  override func observeValue(forKeyPath keyPath: String?, of object: Any?, change: [NSKeyValueChangeKey : Any]?, context: UnsafeMutableRawPointer?) {
    guard let keyPath else { return }

    switch keyPath {
    case PK.compactUI.rawValue:
      updateOverlayInsets()
    default:
      return
    }
  }

  func updateOverlayInsets() {
    guard let view = overlayView as? ImageAnalysisOverlayView else { return }
    let isBottom = Preference.enum(for: .oscPosition) as Preference.OSCPosition == .bottom
    let isCompact = Preference.bool(for: .compactUI)
    let padding: CGFloat = isCompact ? 8 : 14
    let bottomPadding: CGFloat = isBottom ? (isCompact ? 50 : 64) : padding
    view.supplementaryInterfaceContentInsets = NSEdgeInsets(top: padding, left: padding, bottom: bottomPadding, right: padding)
  }

  func requestAnalysis() {
    guard Preference.isLiveTextEnabled, isAvailable else { return }
    requestAnalysisImpl()
  }

  func clearAnalysis() {
    guard analysisTask != nil || isShown else { return }
    clearAnalysisImpl()
  }

  func refreshUI() {
    if isActive {
      if !wasUIHiddenByLiveText {
        mainWindow.hideUI(force: true)
        wasUIHiddenByLiveText = true
      }
    } else if wasUIHiddenByLiveText {
      wasUIHiddenByLiveText = false
      if mainWindow.isMouseInWindow {
        mainWindow.showUI()
        mainWindow.updateTimer()
      }
    }
  }
}


extension LiveTextController: ImageAnalysisOverlayViewDelegate {
  @discardableResult
  func setupLiveTextOverlay() -> ImageAnalysisOverlayView {
    let view = ImageAnalysisOverlayView()
    view.preferredInteractionTypes = .automatic
    view.delegate = self
    view.translatesAutoresizingMaskIntoConstraints = false
    overlayView = view
    updateOverlayInsets()
    return view
  }

  /// Colour space the snapshot is tagged with, so a wrong tag shows up in the log.
  private func snapshotColorSpaceName(_ image: NSImage) -> String {
    guard let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
          let name = cgImage.colorSpace?.name else { return "none" }
    return name as String
  }

  func requestAnalysisImpl() {
    guard mainWindow.player.info.state == .paused, Preference.isLiveTextEnabled else { return }
    liveTextLog("Image analysis requested")
    analysisTask?.cancel()

    let videoView = mainWindow.videoView
    let videoViewContainer = mainWindow.videoViewContainer!
    analysisTask = Task { [weak self] in
      guard let self else { return }
      do {
        // The next seek cancels this task, so a run of them takes one screenshot.
        try await Task.sleep(for: .milliseconds(200))
        guard let image = await videoView.videoLayer.captureSnapshot() else {
          liveTextLog("Failed to capture frame for image analysis", level: .warning)
          return
        }
        try Task.checkCancellation()
        liveTextLog("Snapshot for image analysis: \(Int(image.size.width))x\(Int(image.size.height))" +
                    " color-space=\(snapshotColorSpaceName(image))")
        self.snapshotSize = image.size
        let analysis = try await ImageAnalyzer().analyze(image, orientation: .up, configuration: .init([.text]))
        try Task.checkCancellation()
        liveTextLog("Image analysis results acquired: text=\(analysis.hasResults(for: .text))")
        await MainActor.run {
          guard self.isAvailable, self.mainWindow.player.info.state == .paused else {
            liveTextLog("Image analysis results discarded due to change of player state")
            return
          }
          let overlay = self.setupLiveTextOverlay()
          overlay.analysis = analysis
          overlay.frame = videoViewContainer.bounds
          videoViewContainer.addSubview(overlay)
          overlay.padding(.all(0))
          liveTextLog("Image analysis overlay view inserted to video view")
          self.refreshUI()
        }
      } catch is CancellationError {
        liveTextLog("Image analysis cancelled")
      } catch {
        liveTextLog("Image analysis failed: \(error)", level: .warning)
      }
    }
  }

  func clearAnalysisImpl() {
    analysisTask?.cancel()
    analysisTask = nil
    (overlayView as? ImageAnalysisOverlayView)?.analysis = nil
    overlayView?.removeFromSuperview()
    overlayView = nil
    isSelected = false
    isMenuOpen = false
    isHighlighted = false
    liveTextLog("Image analysis invalidated and overlay view removed from video view")
    refreshUI()
  }

  /// The snapshot is the bare video frame while the overlay covers the whole container, where mpv
  /// letterboxes the picture, so the frame is mapped to the aspect-fitted area as a unit rect.
  func contentsRect(for overlayView: ImageAnalysisOverlayView) -> CGRect {
    let bounds = overlayView.bounds.size
    guard snapshotSize.width > 0, snapshotSize.height > 0, bounds.width > 0, bounds.height > 0 else {
      return CGRect(x: 0, y: 0, width: 1, height: 1)
    }
    let scale = min(bounds.width / snapshotSize.width, bounds.height / snapshotSize.height)
    let w = snapshotSize.width * scale / bounds.width
    let h = snapshotSize.height * scale / bounds.height
    return CGRect(x: (1 - w) / 2, y: (1 - h) / 2, width: w, height: h)
  }

  func overlayView(_ overlayView: ImageAnalysisOverlayView,
                   shouldBeginAt point: CGPoint,
                   forAnalysisType analysisType: ImageAnalysisOverlayView.InteractionTypes) -> Bool {
    return true
  }

  func overlayView(_ overlayView: ImageAnalysisOverlayView, willOpen menu: NSMenu) {
    isMenuOpen = true
    refreshUI()
  }

  func overlayView(_ overlayView: ImageAnalysisOverlayView, didClose menu: NSMenu) {
    isMenuOpen = false
    refreshUI()
  }

  func textSelectionDidChange(_ overlayView: ImageAnalysisOverlayView) {
    isSelected = overlayView.hasActiveTextSelection
    refreshUI()
  }

  func overlayView(_ overlayView: ImageAnalysisOverlayView, highlightSelectedItemsDidChange highlightSelectedItems: Bool) {
    isHighlighted = highlightSelectedItems
    refreshUI()
  }
}
