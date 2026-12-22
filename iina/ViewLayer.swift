//
//  ViewLayer.swift
//  iina
//
//  Created by lhc on 27/1/2017.
//  Copyright © 2017 lhc. All rights reserved.
//

import Cocoa
import Metal
import Synchronization

/// Metal layer for `VideoView`.
///
/// mpv's video output draws into this `CAMetalLayer`: it takes a swapchain from the layer's `MTLDevice`
/// and presents into the drawables the system hands it. The app draws nothing and paces nothing, and
/// the video output observes the layer's geometry itself, so what is left here is the surface format,
/// the extended dynamic range flag the drawable needs, and snapshots.
class ViewLayer: CAMetalLayer {

  private weak var videoView: VideoView!

  private let subsystem: Logger.Subsystem

  /// Indicates whether the view is being rendered as part of a live resizing operation.
  ///
  /// While a live resize is in progress the last frame is stretched to fill the layer rather than
  /// redrawn at every intermediate window size.
  @Atomic var inLiveResize: Bool = false {
    didSet {
      contentsGravity = inLiveResize ? .resize : .resizeAspectFill
    }
  }

  /// Returns an initialized `ViewLayer` object.
  /// - Parameter videoView: The view this layer will be associated with.
  init(_ videoView: VideoView) {
    self.videoView = videoView
    subsystem = Logger.makeSubsystem("layer\(videoView.player.playerNumber)",
                                     ["square.2.layers.3d.bottom.filled"])
    super.init()
    guard let device = MTLCreateSystemDefaultDevice() else {
      fatalError("No Metal device is available; the video layer cannot be created without one")
    }
    self.device = device
    // The format the video output negotiates for both standard and extended range content, so the
    // layer and the swapchain agree from the start. The video output sets it again on every resize.
    pixelFormat = .bgr10a2Unorm
    autoresizingMask = [.layerWidthSizable, .layerHeightSizable]
    backgroundColor = NSColor.black.cgColor
    // When resized but the video output has not drawn a new frame, the old content's aspect ratio
    // should be preserved.
    contentsGravity = .resizeAspectFill
  }

  /// Returns an initialized shadow copy of the given layer with custom instance variables copied from `layer`.
  ///
  /// This initializer will be used when `VideoView.viewDidChangeBackingProperties` changes
  /// [contentsScale](https://developer.apple.com/documentation/quartzcore/calayer/1410746-contentsscale).
  /// To trigger this start IINA playing on an external monitor with a different scale factor with a MacBook in closed clamshell mode then
  /// unplug the external monitor.
  /// - Important: Only the Swift properties are copied. `CALayer` copies the rest itself, and a copied `CAMetalLayer` has no Metal
  ///     state: reading or writing `device`, `pixelFormat` or `colorspace` on it crashes (seen on macOS 27.3).
  /// - Parameter layer: The layer from which custom fields should be copied.
  override init(layer: Any) {
    let previousLayer = layer as! ViewLayer
    videoView = previousLayer.videoView
    subsystem = previousLayer.subsystem
    super.init(layer: layer)
    Logger.log("Created view layer shadow copy")
  }

  required init?(coder aDecoder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // MARK: - Snapshot

  /// Capture the frame the video output is showing as an `NSImage`.
  ///
  /// The video output owns the frames, so the image comes from mpv's `screenshot-raw` command rather
  /// than from a surface this layer drew. mpv keeps the last frame available for screenshots, so this
  /// works while playback is paused.
  func captureSnapshot() async -> NSImage? {
    snapshotImage()
  }

  private func snapshotImage() -> NSImage? {
    guard let raw = videoView?.player.mpv.rawScreenshot() else { return nil }
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let provider = CGDataProvider(data: Data(raw.pixels) as CFData) else { return nil }
    guard let cgImage = CGImage(
      width: raw.width,
      height: raw.height,
      bitsPerComponent: 8,
      bitsPerPixel: 32,
      bytesPerRow: raw.bytesPerRow,
      space: colorSpace,
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue)
        .union(.byteOrder32Little),
      provider: provider,
      decode: nil,
      shouldInterpolate: false,
      intent: .defaultIntent
    ) else { return nil }
    return NSImage(cgImage: cgImage, size: NSSize(width: raw.width, height: raw.height))
  }

  // MARK: - Colour

  /// Colour spaces whose content is extended dynamic range.
  private static let extendedDynamicRangeColorSpaces = [
    CGColorSpace.itur_2100_PQ as String,
    CGColorSpace.itur_2100_HLG as String,
    CGColorSpace.displayP3_PQ as String,
    CGColorSpace.displayP3_HLG as String
  ]

  private struct ColourState {
    /// Re-entrancy guard for `deriveExtendedDynamicRangeContent`.
    var isDeriving = false
    /// Holds the state last written to the log, so a repeated write of the same values stays quiet.
    var lastLogged: String?
  }

  /// The video output writes the two properties below from its render thread, so what their observers
  /// keep is locked. Never hold the lock while setting a layer property: the observer would take it again.
  private let colourState = Mutex(ColourState())

  /// Colour space of the drawable, tagged by the video output from the swapchain it negotiated.
  override var colorspace: CGColorSpace? {
    didSet { deriveExtendedDynamicRangeContent() }
  }

  /// Whether the drawable's samples are extended range content.
  override var wantsExtendedDynamicRangeContent: Bool {
    didSet { deriveExtendedDynamicRangeContent() }
  }

  /// Derive the extended dynamic range flag from the colour space.
  ///
  /// The video output writes both properties, and the order it writes them in is not fixed, so the
  /// flag is re-derived here whichever property changed. A PQ or HLG colour space needs the flag on:
  /// without it the system clamps the samples at the display's standard range instead of mapping them
  /// through its headroom.
  private func deriveExtendedDynamicRangeContent() {
    let entered = colourState.withLock { state in
      guard !state.isDeriving else { return false }
      state.isDeriving = true
      return true
    }
    guard entered else { return }
    defer { colourState.withLock { $0.isDeriving = false } }
    let wantsExtendedDynamicRange = colorspace.map { colorSpace in
      colorSpace.name.map { ViewLayer.extendedDynamicRangeColorSpaces.contains($0 as String) } ?? false
    } ?? false
    if wantsExtendedDynamicRangeContent != wantsExtendedDynamicRange {
      wantsExtendedDynamicRangeContent = wantsExtendedDynamicRange
    }
    layerStateChanged()
  }

  /// Log a new layer state in one line, so the colour path can be checked from a log, and show it at once.
  private func layerStateChanged() {
    let colorSpaceName = colorspace.flatMap { $0.name.map { $0 as String } } ?? "none"
    let edrMetadata = self.edrMetadata == nil ? "none" : "set"
    let state = "pixel-format=\(pixelFormat.rawValue) color-space=\(colorSpaceName)" +
                " edr-flag=\(wantsExtendedDynamicRangeContent) edr-metadata=\(edrMetadata)"
    let changed = colourState.withLock {
      defer { $0.lastLogged = state }
      return $0.lastLogged != state
    }
    guard changed else { return }
    Logger.log("layer-state: \(state)", subsystem: subsystem)
    // The render thread has no run loop to commit the change. mpv's own Metal layer does the same.
    if !Thread.isMainThread { CATransaction.flush() }
  }
}
