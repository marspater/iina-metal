//
//  PluginOverlayView.swift
//  iina
//
//  Created by Collider LI on 21/1/2019.
//  Copyright © 2019 lhc. All rights reserved.
//

import Cocoa
@preconcurrency import WebKit

class PluginOverlayView: WKWebView, WKNavigationDelegate {
  weak private var pluginInstance: JavascriptPluginInstance!

  var isEnteringSimpleMode = false
  private var pendingStyle: String?
  private var pendingContent: String?

  var isClickable = false

  /// Set while the page has left a hit test unanswered: don't wait on it again.
  private var pageIsStuck = false

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard isClickable, !pageIsStuck else {
      return nil
    }

    var clickable = false
    var finished = false
    let x = point.x
    let y = self.frame.height - point.y
    
    evaluateJavaScript("window.iina._hitTest(\(x),\(y))") { (result, error) in
      if let result = result as? Bool {
        clickable = result
      }
      finished = true
      self.pageIsStuck = false
    }

    // A script stuck in a loop never answers; give up and let the click through to the video.
    let deadline = Date(timeIntervalSinceNow: 0.1)
    while !finished && deadline.timeIntervalSinceNow > 0 {
      RunLoop.current.run(mode: .default, before: deadline)
    }
    pageIsStuck = !finished
    if clickable {
      return super.hitTest(point)
    }
    return nil
  }

  deinit {
    configuration.userContentController.removeScriptMessageHandler(forName: "iina")
  }

  func attachTo(windowController: MainWindowController) {
    windowController.pluginOverlayViewContainer.addSubview(self)
    Utility.quickConstraints(["H:|[v]|", "V:|[v]|"], ["v": self])
    let sidebars = windowController.sidebars.sideBars.map(\.view)
    for view in [self, windowController.titleBarView!] + sidebars {
      NotificationCenter.default.addObserver(
        self, selector: #selector(updateInsets), name: NSView.frameDidChangeNotification, object: view)
    }
  }

  private var sentInsets: String?

  /// Tells the page how much of each edge the title bar and the sidebars cover, so it can keep a
  /// read-out where the player would put one: the CSS variables `--iina-inset-top`, `-left` and
  /// `-right`. The overlay itself always spans the window.
  @objc private func updateInsets() {
    guard let container = superview,
          let mainWindow = window?.windowController as? MainWindowController else { return }
    let bounds = container.bounds
    let titleBar = container.convert(mainWindow.titleBarView.bounds, from: mainWindow.titleBarView)
    var left: CGFloat = 0, right: CGFloat = 0
    // A hidden panel is parked past the window's edge, which leaves its side at zero.
    for panel in mainWindow.sidebars.sideBars {
      let frame = container.convert(panel.view.bounds, from: panel.view)
      if frame.midX < bounds.midX {
        left = max(left, frame.maxX)
      } else {
        right = max(right, bounds.maxX - frame.minX)
      }
    }
    let script = [("top", bounds.maxY - titleBar.minY), ("left", left), ("right", right)].map {
      "document.documentElement.style.setProperty('--iina-inset-\($0)', '\(max(0, $1))px')"
    }.joined(separator: ";")
    guard script != sentInsets else { return }
    sentInsets = script
    evaluateJavaScript(script)
  }

  static func create(pluginInstance: JavascriptPluginInstance) -> PluginOverlayView {
    Utility.executeOnMainThread {
      let config = WKWebViewConfiguration()
      config.userContentController.addUserScript(
        WKUserScript(source: JavascriptMessageHub.bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
      )
      config.userContentController.addUserScript(
        WKUserScript(source: hitTestScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
      )

      config.userContentController.add(pluginInstance.apis!["overlay"] as! WKScriptMessageHandler, name: "iina")

      let webView = PluginOverlayView(frame: .zero, configuration: config)
      webView.isInspectable = true
      webView.pluginInstance = pluginInstance
      webView.navigationDelegate = webView
      webView.translatesAutoresizingMaskIntoConstraints = false
      webView.setValue(false, forKey: "drawsBackground")
      webView.isHidden = true
      return webView
    }
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
    decisionHandler(pluginInstance?.canNavigate(to: navigationAction.request.url) == true ? .allow : .cancel)
  }

  // MARK: Simple mode

  func setSimpleModeStyle(_ style: String) {
    if isEnteringSimpleMode {
      pendingStyle = style
    } else {
      _simpleModeSetStyle(style)
    }
  }

  func setSimpleModeContent(_ content: String) {
    if isEnteringSimpleMode {
      pendingContent = content
    } else {
      _simpleModeSetContent(content)
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!){
    sentInsets = nil  // a new page has none of them
    updateInsets()
    if let wc = window?.windowController as? PlayerWindowController {
      wc.player.events.emit(.pluginOverlayLoaded)
    }

    guard isEnteringSimpleMode else { return }
    isEnteringSimpleMode = false

    if let style = pendingStyle {
      _simpleModeSetStyle(style)
    }
    if let content = pendingContent {
      _simpleModeSetContent(content)
    }
    // The next simple mode page must not get them again.
    pendingStyle = nil
    pendingContent = nil
  }

  private func _simpleModeSetStyle(_ style: String) {
    Utility.executeOnMainThread {
      evaluateJavaScript("window.iina._simpleModeSetStyle(\(JavascriptMessageHub.literal(style)))") { (_, error) in
        if let error, let pluginInstance = self.pluginInstance {
          Logger.log(error.localizedDescription, level: .error, subsystem: pluginInstance.subsystem)
        }
      }
    }
  }

  private func _simpleModeSetContent(_ content: String) {
    Utility.executeOnMainThread {
      evaluateJavaScript("window.iina._simpleModeSetContent(\(JavascriptMessageHub.literal(content)))") { (_, error) in
        if let error, let pluginInstance = self.pluginInstance {
          Logger.log(error.localizedDescription, level: .error, subsystem: pluginInstance.subsystem)
        }
      }
    }
  }
}


fileprivate let hitTestScript = """
window.iina._hitTest = function(x, y) {
  return !!document.elementFromPoint(x, y).dataset.hasOwnProperty("clickable")
}
"""
