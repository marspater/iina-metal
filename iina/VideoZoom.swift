//
//  VideoZoom.swift
//  iina
//

import Cocoa

/// Where a zoomed video is drawn, in the terms of mpv's `video-pan-x` and `video-pan-y`: fractions of the size the
/// video is drawn at, away from the centre of the view, `y` pointing down.
struct VideoPlacement: Equatable {
  var scale = 1.0
  var pan = CGPoint.zero

  /// - Parameters:
  ///   - anchor: The point that keeps its place, in points from the centre of the view, `y` pointing down.
  ///   - video: The size of the video in the view when it is not zoomed.
  ///   - smallest: The scale it does not go below.
  mutating func zoom(by factor: Double, around anchor: CGPoint, video: CGSize, view: CGSize, atLeast smallest: Double = 1) {
    let old = scale
    scale = min(max(scale * factor, smallest), 8)
    pan.x += anchor.x / video.width * (1 / scale - 1 / old)
    pan.y += anchor.y / video.height * (1 / scale - 1 / old)
    keepInView(video: video, view: view)
  }

  mutating func move(by points: CGPoint, video: CGSize, view: CGSize) {
    pan.x += points.x / (video.width * scale)
    pan.y += points.y / (video.height * scale)
    keepInView(video: video, view: view)
  }

  /// An edge of the video never comes further in than the edge of the view, or than it is without the zoom.
  mutating func keepInView(video: CGSize, view: CGSize) {
    let x = max(0, 1 - view.width / (video.width * scale)) / 2
    let y = max(0, 1 - view.height / (video.height * scale)) / 2
    pan.x = min(max(pan.x, -x), x)
    pan.y = min(max(pan.y, -y), y)
  }
}

/// Zooms the video with a pinch and moves it with two fingers, when "Pinch to" is set to that.
class VideoZoomController {
  private unowned let mainWindow: MainWindowController
  private var placement = VideoPlacement()
  private var lastMagnification: CGFloat = 0
  private var isPinching = false
  /// Whether the zoom comes from a pinch, so that it is taken back when the file ends.
  private var isOwn = false
  /// What the pinch started from, such as a `video-zoom` in the user's configuration.
  private var original = VideoPlacement()
  /// The options taken off mpv's list of what to save while the zoom is ours.
  private var unsavedOptions: [String] = []

  /// As mpv reports it: key bindings and plugins change the zoom too.
  private(set) var isZoomed = false

  init(mainWindow: MainWindowController) {
    self.mainWindow = mainWindow
  }

  func pinch(_ recognizer: NSMagnificationGestureRecognizer) {
    guard mainWindow.player.info.state.active else { return }
    let mpv = mainWindow.player.mpv!
    switch recognizer.state {
    case .began, .changed:
      if recognizer.state == .began {
        readPlacement()
        lastMagnification = 0
        isPinching = true
        if !isOwn {
          isOwn = true
          original = placement
          // mpv saves these with the playback position, also when it quits by itself.
          let saved = (mpv.getString(MPVOption.WatchLater.watchLaterOptions) ?? "").split(separator: ",").map(String.init)
          // Added to what is there: the last reset may still be on its way to putting them back.
          for option in [MPVOption.Video.videoZoom, MPVOption.Video.videoPanX, MPVOption.Video.videoPanY] {
            if saved.contains(option), !unsavedOptions.contains(option) { unsavedOptions.append(option) }
            mpv.asyncCommand(.changeList, args: [MPVOption.WatchLater.watchLaterOptions, "remove", option],
                             replyUserdata: 0, level: .verbose)
          }
        }
      }
      guard isPinching, let (video, view) = sizes() else { return }
      let videoView = mainWindow.videoView
      let location = recognizer.location(in: videoView)
      let anchor = CGPoint(x: location.x - videoView.bounds.midX, y: videoView.bounds.midY - location.y)
      let factor = max(1 + recognizer.magnification, 0.01) / max(1 + lastMagnification, 0.01)
      lastMagnification = recognizer.magnification
      // The user's own `video-zoom` can be negative.
      placement.zoom(by: factor, around: anchor, video: video, view: view, atLeast: min(original.scale, 1))
      apply()
    case .ended, .cancelled, .failed:
      // Too little to see, yet it would leave two fingers moving the video instead of seeking.
      if isPinching, placement.scale < 1.02 {
        placement = original.scale < 1.02 ? original : VideoPlacement()
        apply()
      }
      isPinching = false
    default:
      break
    }
  }

  func scroll(_ event: NSEvent) {
    guard let (video, view) = sizes() else { return }
    // Not for every event: mpv may not have come to the last one yet.
    if event.phase.contains(.began) || event.phase.isEmpty && event.momentumPhase.isEmpty { readPlacement() }
    placement.move(by: CGPoint(x: event.scrollingDeltaX, y: event.scrollingDeltaY), video: video, view: view)
    apply()
  }

  func viewResized() {
    guard isZoomed, isOwn, let (video, view) = sizes() else { return }
    readPlacement()
    let old = placement
    placement.keepInView(video: video, view: view)
    if placement != old { apply() }
  }

  func reset() {
    isPinching = false
    guard isOwn else { return }
    isOwn = false
    placement = original
    apply()
    // Behind the zoom, so that mpv never saves ours, but does save one the user sets from here on.
    for option in unsavedOptions {
      mainWindow.player.mpv.asyncCommand(.changeList, args: [MPVOption.WatchLater.watchLaterOptions, "append", option],
                                         replyUserdata: 0, level: .verbose)
    }
  }

  func zoomChanged(to zoom: Double) {
    guard isZoomed != (zoom > 0) else { return }
    isZoomed.toggle()
    if isZoomed {
      mainWindow.liveText.clearAnalysis()
    } else {
      mainWindow.liveText.requestAnalysis()
    }
  }

  private func readPlacement() {
    let mpv = mainWindow.player.mpv!
    placement = VideoPlacement(scale: exp2(mpv.getDouble(MPVOption.Video.videoZoom)),
                               pan: CGPoint(x: mpv.getDouble(MPVOption.Video.videoPanX),
                                            y: mpv.getDouble(MPVOption.Video.videoPanY)))
  }

  /// Only ever asynchronous: a synchronous call overtakes those still waiting, which would then undo it.
  private func apply() {
    let mpv = mainWindow.player.mpv!
    mpv.setStringAsync(MPVOption.Video.videoZoom, "\(log2(placement.scale))", level: .verbose)
    mpv.setStringAsync(MPVOption.Video.videoPanX, "\(placement.pan.x)", level: .verbose)
    mpv.setStringAsync(MPVOption.Video.videoPanY, "\(placement.pan.y)", level: .verbose)
  }

  private func sizes() -> (video: CGSize, view: CGSize)? {
    let view = mainWindow.videoView.bounds.size
    let (width, height) = mainWindow.player.videoSizeForDisplay
    guard view.width > 0, view.height > 0, width > 0, height > 0 else { return nil }
    let fit = min(view.width / CGFloat(width), view.height / CGFloat(height))
    return (CGSize(width: CGFloat(width) * fit, height: CGFloat(height) * fit), view)
  }
}
