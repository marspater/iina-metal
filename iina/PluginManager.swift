//
//  SettingsPluginUIUtils.swift
//  iina
//
//  Created by Hechen Li on 2026-04-17.
//  Copyright © 2026 lhc. All rights reserved.
//

class PluginManager {
  enum Result {
    case installed, reinstalled, cancelled, noUpdate
  }

  private let window: NSWindow

  init(window: NSWindow) {
    self.window = window
  }

  @MainActor
  func showPermissionsSheet(forPlugin plugin: JavascriptPlugin, previousPlugin: JavascriptPlugin? = nil) async -> Bool {
    let alert = NSAlert()
    let permissionListView = PrefPluginPermissionListView()
    let scrollView = NSScrollView(frame: NSRect(x: 0, y: 0, width: 500, height: 300))
    permissionListView.translatesAutoresizingMaskIntoConstraints = false
    alert.messageText = NSLocalizedString("alert.title_warning", comment: "Warning")
    alert.informativeText = NSLocalizedString(previousPlugin == nil ? "alert.plugin_permission" : "alert.plugin_permission_added", comment: "")
    alert.alertStyle = .warning
    alert.accessoryView = scrollView
    scrollView.drawsBackground = false
    scrollView.documentView = permissionListView
    Utility.quickConstraints(["H:|-0-[v]-0-|", "V:|-0-[v]"], ["v": permissionListView])
    alert.addButton(withTitle: NSLocalizedString("plugin.install", comment: "Install"))
    alert.addButton(withTitle: NSLocalizedString("general.cancel", comment: "Cancel"))
    permissionListView.setPlugin(plugin, onlyShowAddedFrom: previousPlugin)
    alert.layout()
    let height = permissionListView.frame.height
    if height < 300 {
      scrollView.frame.size.height = height
      alert.layout()
    }
    return await alert.beginSheetModal(for: self.window) == .alertFirstButtonReturn
  }

  @MainActor
  func update(_ plugin: JavascriptPlugin) async -> (Result, JavascriptPlugin?) {
    do {
      // check if new update exists
      guard let version = try await plugin.checkNewVersion() else {
        await Dialogs.alert("plugin_no_update", style: .informational).show(in: window)
        return (.noUpdate, nil)
      }

      // ask if the user wants to install
      guard await Dialogs.ask("plugin_update_found",
                              titleArgs: [plugin.name],
                              messageArgs: [version, plugin.version]).show(in: window) else {
        return (.cancelled, nil)
      }

      // install update
      // Downloads, so not on the main thread.
      guard let newPlugin = try await Task.detached(operation: { try plugin.updated() }).value else {
        return (.cancelled, nil)
      }

      // Alert the user if the update adds permissions or changes the allowed domains. Dropping them all adds nothing.
      var permissionCleared = newPlugin.permissions.subtracting(plugin.permissions).isEmpty &&
        (newPlugin.domainList == plugin.domainList || newPlugin.domainList.isEmpty)
      if (!permissionCleared) {
        permissionCleared = await showPermissionsSheet(forPlugin: newPlugin, previousPlugin: plugin)
      }
      if !permissionCleared {
        newPlugin.remove()
        resetSubProviders(of: newPlugin)
      }
      if permissionCleared {
        // The user may have uninstalled it during the download. Removing the old object then could delete a copy
        // installed again since.
        guard JavascriptPlugin.plugins.contains(where: { $0 === plugin }) else {
          newPlugin.remove()
          resetSubProviders(of: newPlugin)
          return (.cancelled, nil)
        }
        plugin.syncPreferences()  // the new one reads them from the file
        if let pos = plugin.remove() {
          JavascriptPlugin.plugins.insert(newPlugin, at: pos)
        }
        newPlugin.normalizePath()
        resetSubProviders(of: newPlugin)
        newPlugin.reloadGlobalInstance()
        PlayerCore.reloadPluginForAll(newPlugin, forced: true)
        return (.installed, newPlugin)
      }
      return (.cancelled, nil)
    } catch let error {
      handleInstallationError(error)
      return (.cancelled, nil)
    }
  }

  /// Loading a package registers its subtitle providers before it is accepted, and registering only adds.
  /// Leaves those of the installed plugin with the same identifier.
  @MainActor
  private func resetSubProviders(of plugin: JavascriptPlugin) {
    plugin.removeSubProviders()
    JavascriptPlugin.plugins.first { $0.identifier == plugin.identifier && $0.enabled }?.registerSubProviders()
  }

  @MainActor
  func handleInstallationError(_ error: Error) {
    let message: String
    if let pluginError = error as? JavascriptPlugin.PluginError {
      switch pluginError {
      case .fileNotFound(let url):
        Logger.log("Plugin install error: file not found: \"\(url)\"", level: .error)
        message = NSLocalizedString("plugin.install_error.file_not_found", comment: "")
      case .invalidURL(let url):
        Logger.log("Plugin install error: URL is invalid: \"\(url)\"", level: .error)
        message = NSLocalizedString("plugin.install_error.invalid_url", comment: "")
      case .cannotDownload(let out, let err):
        Logger.log("Plugin install error: cannot download", level: .error)
        Logger.log("\nSTDOUT_BEGIN\(out)\nSTDOUT_END", level: .debug)
        Logger.log("\nSTDERR_BEGIN\(err)\nSTDERR_END", level: .error)
        let str = NSLocalizedString("plugin.install_error.cannot_download", comment: "")
        message = String(format: str, err)
      case .cannotUnpackage(_, let err):
        let str = NSLocalizedString("plugin.install_error.cannot_unpackage", comment: "")
        message = String(format: str, err)
      case .cannotLoadPlugin:
        message = NSLocalizedString("plugin.install_error.cannot_load", comment: "")
      case .linkedPlugin:
        message = UIHelper.string("plugin.install_error.linked")
      }
    } else {
      message = error.localizedDescription
    }
    if Thread.isMainThread {
      Utility.showAlert("plugin.install_error", arguments: [message], sheetWindow: window)
    } else {
      DispatchQueue.main.sync {
        Utility.showAlert("plugin.install_error", arguments: [message], sheetWindow: window)
      }
    }
  }

  @MainActor
  private func install(_ plugin: JavascriptPlugin) async -> Result {
    // A linked development plugin is the user's own checkout: it is not replaced, and a copy beside it
    // would share its identifier.
    func discard() {
      plugin.remove()
      resetSubProviders(of: plugin)
    }
    func refusedAsLinked() -> Bool {
      guard JavascriptPlugin.plugins.contains(where: { $0.isExternal && $0.identifier == plugin.identifier }) else {
        return false
      }
      discard()
      handleInstallationError(JavascriptPlugin.PluginError.linkedPlugin)
      return true
    }
    guard !refusedAsLinked() else { return .cancelled }
    // Shown for every plugin: each can read the viewing history, permissions or not.
    guard await showPermissionsSheet(forPlugin: plugin) else {
      discard()
      return .cancelled
    }
    // check whether a duplicate plugin exists, if yes, replace
    if JavascriptPlugin.plugins.contains(where: { $0.identifier == plugin.identifier }) {
      guard await Dialogs.ask("plugin_reinstall", titleArgs: [plugin.name]).show(in: window) else {
        discard()
        return .cancelled
      }
      guard !refusedAsLinked() else { return .cancelled }
    }
    // Looked up after the questions: the list may have been reloaded while one was open.
    if let pos = JavascriptPlugin.plugins.firstIndex(where: { $0.identifier == plugin.identifier }) {
      // uninstall the old plugins
      let oldPlugin = JavascriptPlugin.plugins[pos]
      oldPlugin.enabled = false
      oldPlugin.syncPreferences()
      oldPlugin.remove()
      // install the new plugin
      plugin.normalizePath()
      JavascriptPlugin.plugins.insert(plugin, at: pos)
      plugin.enabled = true
      UserDefaults.standard.removeObject(forKey: JavascriptPlugin.removedDefaultPluginKey + plugin.identifier)
      return .reinstalled
    } else {
      plugin.normalizePath()
      JavascriptPlugin.plugins.append(plugin)
      plugin.enabled = true
      // Installed again by hand: a bundled plugin receives its upgrades again.
      UserDefaults.standard.removeObject(forKey: JavascriptPlugin.removedDefaultPluginKey + plugin.identifier)
      return .installed
    }
  }

  /// A download no longer blocks the window, so a second one must be refused while it runs.
  @MainActor private static var isDownloading = false

  @MainActor
  func install(gitHubString string: String? = nil, localPackageURL url: URL? = nil, handler: ((Result) -> Void)? = nil) async {
    do {
      let plugin: JavascriptPlugin
      if let string {
        guard !Self.isDownloading else {
          handler?(.cancelled)
          return
        }
        Self.isDownloading = true
        defer { Self.isDownloading = false }
        plugin = try await Task.detached { try JavascriptPlugin.create(fromGitURL: string) }.value
      } else if let url {
        plugin = try JavascriptPlugin.create(fromPackageURL: url)
      } else {
        fatalError("PluginManager.install: a source must be provided.")
      }
      let res = await install(plugin)
      handler?(res)
    } catch let error {
      handleInstallationError(error)
      handler?(.cancelled)
    }
  }

  @MainActor
  func uninstall(_ plugin: JavascriptPlugin) async -> Bool {
    // Uninstalling a linked plugin only removes its link, so the question says so.
    let question = plugin.isExternal ? "plugin_uninstall_linked" : "plugin_uninstall"
    guard await Dialogs.ask(question, titleArgs: [plugin.name]).show(in: window) else {
      return false
    }
    // Every copy that a link to the same folder loaded goes with the links. Looked up by folder after the question:
    // a reload while it was open replaced the objects.
    let folder = plugin.root.resolvingSymlinksInPath().path
    let loaded = JavascriptPlugin.plugins.filter {
      $0.isExternal == plugin.isExternal && $0.root.resolvingSymlinksInPath().path == folder
    }
    let copies = loaded.isEmpty ? [plugin] : loaded
    let enabled = copies.map(\.enabled)
    copies.forEach { $0.enabled = false }
    // Still on disk, so it stays in the list and can be tried again.
    guard copies.allSatisfy({ $0.deleteFiles() }) else {
      zip(copies, enabled).forEach { $0.enabled = $1 }
      return false
    }
    copies.forEach { $0.remove() }
    // Remember the choice, so the install step does not bring a bundled default plugin back. Unlinking a development
    // copy is not that choice.
    if !plugin.isExternal {
      UserDefaults.standard.set(true, forKey: JavascriptPlugin.removedDefaultPluginKey + plugin.identifier)
    }
    return true
  }
}
