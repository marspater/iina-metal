//
//  VideoPIPViewController.swift
//  iina
//
//  Created by low-batt on 3/29/23.
//  Copyright © 2023 lhc. All rights reserved.
//

import Cocoa

class VideoPIPViewController: PIPViewController, NSWindowDelegate {

  private var currentScreen: NSScreen?

  /// Any changes in this area must be tested on multiple macOS versions. Under 10.15, `presentAsPictureInPicture` behaves
  /// asynchronously.
  override func viewDidLayout() {
    super.viewDidLayout()
    guard let window = view.window else {
      // Internal error, should not occur.
      Logger.log("VideoPIPViewController.viewDidLayout window is nil", level: .error)
      return
    }
    window.delegate = self
  }

  /// PiP window has changed screens.
  ///
  /// When the PiP window moves to a new screen the configuration of the display link may need to be changed and the ability of the
  /// screen to support HDR needs to be re-evaluated.
  func windowDidChangeScreen(_ notification: Notification) {
    let screen = self.view.window?.screen
    guard currentScreen != screen else { return }
    currentScreen = screen
    NSScreen.log("PiP window moved to screen", screen)
    guard let controller = self.delegate as? PlayerWindowController else {
      // Internal error, should not occur.
      Logger.log("VideoPIPViewController.windowDidChangeScreen delegate", level: .error)
      return
    }
    controller.videoView.updateDisplayLink()
  }
}
