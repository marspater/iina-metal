//
//  JavascriptPluginInstance.swift
//  iina
//
//  Created by Collider LI on 11/9/2018.
//  Copyright © 2018 lhc. All rights reserved.
//

import Foundation
import JavaScriptCore

class JavascriptPluginInstance {
  var apis: [String: JavascriptAPI]!
  private var polyfill: JavascriptPolyfill!

  lazy var js: JSContext = createJSContext()
  var logHandler: ((String, Logger.Level) -> Void)?

  weak var player: PlayerCore!
  weak var plugin: JavascriptPlugin!
  let isGlobal: Bool

  lazy var overlayView: PluginOverlayView = {
    let view = PluginOverlayView.create(pluginInstance: self)
    view.attachTo(windowController: player.mainWindow)
    return view
  }()
  var overlayViewLoaded = false

  lazy var standaloneWindow: PluginStandaloneWindow = {
    let window = PluginStandaloneWindow.create(pluginInstance: self)
    standaloneWindowCreated = true
    return window
  }()
  var standaloneWindowCreated = false

  lazy var sidebarTabView: PluginSidebarView = {
    let view = PluginSidebarView.create(pluginInstance: self)
    return view
  }()

  var menuItems: [JavascriptPluginMenuItem] = []
  
  let input = PluginInputManager()

  lazy var queue: DispatchQueue = {
    DispatchQueue(label: "com.colliderli.iina.plugin.\(plugin.identifier)", qos: .background, attributes: .concurrent)
  }()

  let subsystem: Logger.Subsystem

  /// Set by `unload()`. From then on no callback may enter the plugin's JavaScript.
  private(set) var isUnloaded = false

  var currentFile: URL? {
    currentFileStack.last
  }
  private var currentFileStack: [URL] = []

  init(player: PlayerCore?, plugin: JavascriptPlugin) {
    self.plugin = plugin
    subsystem = Logger.makeSubsystem("\(player.map { "player\($0.label!)" } ?? "global") - \(plugin.name)", ["puzzlepiece.extension"])

    if let player {
      // normal plugin instance
      self.player = player
      isGlobal = false
      evaluateFile(plugin.entryURL)
    } else {
      // if player is nil, the plugin instance is a global controller
      isGlobal = true
      evaluateFile(plugin.globalEntryURL!)
    }
  }

  deinit {
    if !isUnloaded { tearDown() }
  }

  /// Ends this instance. Call it before its replacement is created: the two share an identifier, and the hooks of a
  /// plugin are removed by identifier.
  func unload() {
    guard !isUnloaded else { return }
    isUnloaded = true
    // A player that has shut down has no mpv left for the plugin to clean up.
    if let player, ![.shuttingDown, .shutDown].contains(player.info.state) {
      (apis["event"] as? JavascriptAPIEvent)?.emit(.pluginWillUnload)
    }
    tearDown()
  }

  /// Sends a new instance the events its player has already sent, so that a plugin enabled or reloaded during
  /// playback can set itself up. Not exhaustive.
  func replayPastEvents() {
    guard let player, ![.shuttingDown, .shutDown].contains(player.info.state),
          let event = apis["event"] as? JavascriptAPIEvent else { return }
    if player.mainWindow.loaded {
      event.emit(.windowLoaded)
    }
    event.emit(.mpvInitialized)
    if player.info.state.loaded {
      let url = player.info.currentURL
      event.emit(.fileStarted)
      // The handler may have stopped playback or opened another file.
      guard player.info.state.loaded, player.info.currentURL == url else { return }
      event.emit(.fileLoaded, data: [url?.absoluteString ?? ""])
    }
  }

  private func tearDown() {
    Logger.log("Unload", level: .debug, subsystem: subsystem)
    polyfill.removeAllTimers()
    apis.values.forEach { $0.cleanUp(self) }
  }

  func canAccess(url: URL) -> Bool {
    guard let host = url.host else {
      return false
    }
    guard let plugin, plugin.domainList.contains(where: { domain -> Bool in
      if domain == "*" {
        return true
      } else if domain.hasPrefix("*.") {
        return host.hasSuffix(domain.dropFirst())
      } else {
        return domain == host
      }
    }) else {
      return false
    }
    return true
  }

  /// Whether a web view of this plugin may load the URL: the plugin's own files, the blank page that simple mode
  /// loads its HTML into, and the sites in the plugin's domain list.
  func canNavigate(to url: URL?) -> Bool {
    guard let url, let plugin else { return false }
    switch url.scheme?.lowercased() {
    case "about": return true
    case "file": return isInsideFolder(url, root: plugin.root)
    case "http", "https": return canAccess(url: url)
    default: return false
    }
  }

  @objc func menuItemAction(_ sender: NSMenuItem) {
    guard let item = sender.representedObject as? JavascriptPluginMenuItem else { return }
    if !item.callAction() {
      Logger.log("Action of the menu item \"\(item.title)\" is not a function", level: .error, subsystem: subsystem)
    }
  }

  @objc func playlistMenuItemAction(_ sender: NSMenuItem) {
    guard let item = sender.representedObject as? JavascriptPluginMenuItem else { return }
    if !item.callAction() {
      Logger.log("Action of the menu item \"\(item.title)\" is not a function", level: .error, subsystem: subsystem)
    }
  }

  @discardableResult
  func evaluateFile(_ url: URL, asModule: Bool = false) -> JSValue! {
    currentFileStack.append(url)
    defer { currentFileStack.removeLast() }
    guard let content = try? String(contentsOf: url, encoding: .utf8) else {
      Logger.log("Cannot read script \(url.path)", level: .error, subsystem: subsystem)
      return JSValue(nullIn: js)
    }
    let script: String
    if asModule {
      script =
      """
      (function() {
      const module = {};
      \(content)
      return module.exports;
      })();
      """
    } else {
      script =
      """
      \(content)
      """
    }
    return js.evaluateScript(script, withSourceURL: url)
  }

  private func createJSContext() -> JSContext {
    let ctx = JSContext()!
    ctx.name = "\(isGlobal ? "Global" : "Main") — \(plugin.name)"
    ctx.exceptionHandler = { [weak self] context, exception in
      guard let self else { return }
      let message = exception?.toString() ?? "Unknown exception"
      let stack = exception?.objectForKeyedSubscript("stack")?.toString() ?? "???"
      Logger.log(
        "\(message)\n---Stack Trace---\n\(stack)\n-----------------",
        level: .error,
        subsystem: self.subsystem
      )
    }

    apis = [
      "menu": JavascriptAPIMenu(context: ctx, pluginInstance: self),
      "standaloneWindow": JavascriptAPIStandaloneWindow(context: ctx, pluginInstance: self),
      "utils": JavascriptAPIUtils(context: ctx, pluginInstance: self),
      "file": JavascriptAPIFile(context: ctx, pluginInstance: self),
      "preferences": JavascriptAPIPreferences(context: ctx, pluginInstance: self),
      "console": JavascriptAPIConsole(context: ctx, pluginInstance: self),
      "http": JavascriptAPIHttp(context: ctx, pluginInstance: self)
    ]

    if !isGlobal {
      apis["core"] = JavascriptAPICore(context: ctx, pluginInstance: self)
      apis["mpv"] = JavascriptAPIMpv(context: ctx, pluginInstance: self)
      apis["event"] = JavascriptAPIEvent(context: ctx, pluginInstance: self)
      apis["overlay"] = JavascriptAPIOverlay(context: ctx, pluginInstance: self)
      apis["sidebar"] = JavascriptAPISidebarView(context: ctx, pluginInstance: self)
      apis["playlist"] = JavascriptAPIPlaylist(context: ctx, pluginInstance: self)
      apis["subtitle"] = JavascriptAPISubtitle(context: ctx, pluginInstance: self)
      apis["input"] = JavascriptAPIInput(context: ctx, pluginInstance: self)
    }
    apis["ws"] = JavascriptAPIWebSocketController(context: ctx, pluginInstance: self)

    if player == nil {
      // it's a global instance
      apis["global"] = JavascriptAPIGlobalController(context: ctx, pluginInstance: self)
    } else if plugin.globalEntryPath != nil {
      // it's a normal instance.
      let childAPI = JavascriptAPIGlobalChild(context: ctx, pluginInstance: self)
      childAPI.parentAPI = plugin.globalInstance?.apis["global"] as? JavascriptAPIGlobalController
      apis["global"] = childAPI
    }

    ctx.setObject(apis, forKeyedSubscript: "iina" as NSString)
    apis.values.forEach { $0.extraSetup() }

    polyfill = JavascriptPolyfill(pluginInstance: self)
    polyfill.register(inContext: ctx)

    return ctx
  }
}
