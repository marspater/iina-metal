//
//  JavascriptPlugin.swift
//  iina
//
//  Created by Collider LI on 11/9/2018.
//  Copyright © 2018 lhc. All rights reserved.
//

import Foundation
import JavaScriptCore
import Just

// The repository name may hold dots, but "." and ".." would turn the URL into another one, and a clone
// URL's ".git" is not part of the name.
fileprivate let githubRepoRegex = Regex("^[\\w-]+/(?!\\.{1,2}$|[\\w.-]*\\.git$)[\\w.-]+$")
fileprivate let idRegex = Regex("^([\\w-_]+\\.)+[\\w-_]+$")

class JavascriptPlugin: NSObject {
  enum Permission: String {
    case networkRequest = "network-request"
    case showOSD = "show-osd"
    case showAlert = "show-alert"
    case displayVideoOverlay = "video-overlay"
    case accessFileSystem = "file-system"

    var isDangerous: Bool {
      switch self {
      case .networkRequest, .accessFileSystem:
        return true
      default:
        return false
      }
    }
  }

  enum PluginError: Error {
    case fileNotFound(String)
    case cannotUnpackage(String, String)
    case invalidURL(String)
    case cannotDownload(String, String)
    case cannotLoadPlugin
    case linkedPlugin
  }

  static var hasYTDL: Bool {
    return plugins.contains { $0.enabled && $0.identifier == "io.iina.ytdl" }
  }

  static var plugins = loadPlugins() {
    didSet {
      NotificationCenter.default.post(Notification(name: .iinaPluginChanged))
    }
  }

  var globalInstance: JavascriptPluginInstance?

  @objc var enabled: Bool {
    didSet {
      UserDefaults.standard.set(enabled, forKey: "PluginEnabled." + identifier)
      if enabled {
        registerSubProviders()
      } else {
        removeSubProviders()
      }
      reloadGlobalInstance()
      PlayerCore.reloadPluginForAll(self)
      NotificationCenter.default.post(Notification(name: .iinaPluginChanged))
    }
  }

  let name: String
  let authorName: String
  let authorEmail: String?
  let authorURL: String?
  var identifier: String
  let version: String
  let desc: String?
  /// The plugin is a symlink of an external folder, mainly by the CLI
  var isExternal: Bool = false

  var root: URL
  let entryPath: String
  let globalEntryPath: String?
  let preferencesPage: String?
  let helpPage: String?

  let githubRepo: String?
  let githubVersion: Int?

  let permissions: Set<Permission>
  let domainList: [String]

  var subProviders: [[String: String]]?
  let sidebarTabName: String?

  var entryURL: URL
  var globalEntryURL: URL?
  var preferencesPageURL: URL?
  var helpPageURL: URL?
  var githubURLString: String? {
    guard let githubRepo else { return nil }
    return "https://github.com/\(githubRepo)"
  }

  lazy var preferences: [String: Any] = {
    NSDictionary(contentsOfFile: preferencesFileURL.path) as? [String: Any] ?? [:]
  }()
  let defaultPreferences: [String: Any]

  static func recreateAllPlugins() {
    plugins.forEach { $0.unloadGlobalInstance() }
    plugins = loadPlugins()
  }

  static private func loadPlugins() -> [JavascriptPlugin] {
    guard IINA_ENABLE_PLUGIN_SYSTEM else { return [] }

    guard let contents = try?
      FileManager.default.contentsOfDirectory(at: Utility.pluginsURL,
                                              includingPropertiesForKeys: [.isDirectoryKey],
                                              options: [.skipsHiddenFiles, .skipsPackageDescendants])
    else {
      Logger.log("Unable to read plugin directory.")
      return []
    }

    let orderArray = UserDefaults.standard.array(forKey: "PluginOrder") as? [String] ?? []
    let order = Array(NSOrderedSet(array: orderArray)) as! [String]
    let orderDict = [String: Int](uniqueKeysWithValues: zip(order, 0...order.count))
    var identifiers = Set<String>()

    let result = contents
      .filter {
        ($0.pathExtension == "iinaplugin" && $0.isExistingDirectory) ||
          ($0.pathExtension == "iinaplugin-dev")
      }
      .compactMap { path_ -> JavascriptPlugin? in
        let isDev = path_.pathExtension == "iinaplugin-dev"
        let path = isDev ? path_.resolvingSymlinksInPath() : path_
        if let plugin = JavascriptPlugin(filename: path.lastPathComponent, externalURL: isDev ? path : nil) {
          if identifiers.contains(plugin.identifier) {
            Utility.showAlert("duplicated_plugin_id", comment: nil, arguments: [plugin.identifier])
            plugin.identifier += ".\(UUID().uuidString)"
          }
          identifiers.insert(plugin.identifier)
          return plugin
        }
        return nil
      }
      .sorted { orderDict[$0.identifier, default: Int.max] < orderDict[$1.identifier, default: Int.max] }

    savePluginOrder(result)
    return result
  }

  static func loadGlobalInstances() {
    plugins.forEach { plugin in
      guard plugin.enabled else { return }
      if plugin.globalEntryPath != nil {
        plugin.globalInstance = .init(player: nil, plugin: plugin)
      }
    }
  }

  func reloadGlobalInstance(forced: Bool = false) {
    guard globalEntryPath != nil else { return }

    if globalInstance == nil {
      guard enabled else { return }
      globalInstance = .init(player: nil, plugin: self)
    } else {
      if enabled {
        // no need to reload, unless forced
        guard forced else { return }
        unloadGlobalInstance()
        globalInstance = .init(player: nil, plugin: self)
      } else {
        unloadGlobalInstance()
      }
    }
  }

  private func unloadGlobalInstance() {
    globalInstance?.unload()
    globalInstance = nil
  }

  static func savePluginOrder(_ values: [JavascriptPlugin]? = nil) {
    UserDefaults.standard.set((values ?? plugins).map({ $0.identifier }), forKey: "PluginOrder")
  }

  /// Defaults key prefix marking a bundled default plugin as installed once on this installation.
  static let installedDefaultPluginKey = "DefaultPluginInstalled."

  /// Defaults key prefix marking a bundled default plugin as removed by the user.
  ///
  /// The install step skips an identifier carrying this mark, so a plugin the user removed stays
  /// removed while a plugin that a later build starts bundling still installs.
  static let removedDefaultPluginKey = "DefaultPluginRemoved."

  /// The identifier a plugin package declares, read without unpacking the package.
  ///
  /// - Parameter url: The `.iinaplgz` package to read.
  /// - Returns: The identifier and version from the package's `Info.json`, or `nil` if they cannot be read.
  static func info(ofPackageAt url: URL) -> (identifier: String, version: String)? {
    let listing = Process.run(["/usr/bin/unzip", "-Z1", url.path])
    guard listing.process.terminationStatus == 0 else { return nil }
    let entries = (String(data: listing.stdout.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "")
      .split(separator: "\n")
    guard let infoEntry = entries.filter({ $0.hasSuffix("Info.json") }).min(by: { $0.count < $1.count }) else {
      return nil
    }
    let contents = Process.run(["/usr/bin/unzip", "-p", url.path, String(infoEntry)])
    guard contents.process.terminationStatus == 0 else { return nil }
    let data = contents.stdout.fileHandleForReading.readDataToEndOfFile()
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    guard let identifier = json["identifier"] as? String, let version = json["version"] as? String else { return nil }
    return (identifier, version)
  }

  @discardableResult
  static func create(fromPackageURL url: URL) throws -> JavascriptPlugin {
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw PluginError.fileNotFound(url.path)
    }

    Logger.log("Installing plugin from file: \(url.path)", level: .debug)

    let pluginsRoot = Utility.pluginsURL
    let tempFolder = ".temp.\(UUID().uuidString)"
    let tempZipFile = "\(tempFolder).zip"
    let tempDecompressDir = "\(tempFolder)-1"

    defer {
      [tempZipFile, tempDecompressDir].forEach { item in
        try? FileManager.default.removeItem(at: pluginsRoot.appendingPathComponent(item))
      }
    }

    func removeTempPluginFolder() {
      try? FileManager.default.removeItem(at: pluginsRoot.appendingPathComponent(tempFolder))
    }

    let cmd = [
      "cp \"$1\" '\(tempZipFile)'",
      "mkdir '\(tempFolder)' '\(tempDecompressDir)'",
      "unzip -q '\(tempZipFile)' -d '\(tempDecompressDir)'",
      "mv '\(tempDecompressDir)'/* '\(tempFolder)'/"
    ].joined(separator: " && ")
    // The path is an argument, never part of the script: a file name must not run as shell code.
    let (process, stdout, stderr) = Process.run(["/bin/sh", "-c", cmd, "sh", url.path], at: pluginsRoot)

    guard process.terminationStatus == 0 else {
      let outText = String(data: stdout.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "None"
      let errText = String(data: stderr.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "None"
      removeTempPluginFolder()
      throw PluginError.cannotUnpackage(outText, errText)
    }

    guard let plugin = JavascriptPlugin(filename: tempFolder) else {
      removeTempPluginFolder()
      throw PluginError.cannotLoadPlugin
    }
    return plugin
  }

  @discardableResult
  static func standardizeGithubURL(_ urlString: String) throws -> URL {
    var formatted: String
    if githubRepoRegex.matches(urlString) {
      formatted = "https://github.com/\(urlString)"
    } else {
      guard Regex.githubURL.matches(urlString) else {
        throw PluginError.invalidURL(urlString)
      }
      formatted = urlString
    }

    guard let url = NSURL(string: formatted)?.standardized else {
      throw PluginError.invalidURL(formatted)
    }
    return url
  }

  @discardableResult
  static func create(fromGitURL urlString: String) throws -> JavascriptPlugin {
    let url = try standardizeGithubURL(urlString)

    Logger.log("Installing plugin from GitHub URL: \(url)", level: .debug)

    let pluginsRoot = Utility.pluginsURL
    let tempFolder = ".temp.\(UUID().uuidString)"
    let tempZipFile = "\(tempFolder).zip"
    let tempDecompressDir = "\(tempFolder)-1"
    let githubMasterURL = url.appendingPathComponent("archive/main.zip").absoluteString

    defer {
      [tempZipFile, tempDecompressDir].forEach { item in
        try? FileManager.default.removeItem(at: pluginsRoot.appendingPathComponent(item))
      }
    }
    
    // If there is a iinaplgz file inside the latest release, use the plgz file
    
    let response = Just.get("https://api.github.com/repos\(url.path)/releases/latest")

    if response.ok,
       let json = response.json as? [String: Any],
       let assets = json["assets"] as? [[String: Any]],
       let plgzItem = assets.first(where: { ($0["name"] as? String)?.hasSuffix(".iinaplgz") ?? false }),
       let dlURL = plgzItem["browser_download_url"] as? String
    {
      do {
        let plgzName = plgzItem["name"] as! String
        // An install and an update may run at once: a directory of their own keeps the packages apart.
        let downloadDir = Utility.tempDirURL.appendingPathComponent(tempFolder, isDirectory: true)
        try FileManager.default.createDirectory(at: downloadDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: downloadDir) }
        let destURL = downloadDir.appendingPathComponent(plgzName)
        let downloadResponse = Just.get(dlURL)
        try downloadResponse.content?.write(to: destURL)
        return try create(fromPackageURL: destURL)
      } catch {
        Logger.log("Cannot find an iinaplgz file in the latest release", level: .debug)
      }
    }
    
    // Otherwise, install from source
    Logger.log("Installing from source", level: .debug)

    func removeTempPluginFolder() {
      try? FileManager.default.removeItem(at: pluginsRoot.appendingPathComponent(tempFolder))
    }

    let cmd = [
      "curl -fsSL \"$1\" > '\(tempZipFile)'",
      "mkdir '\(tempFolder)' '\(tempDecompressDir)'",
      "unzip -q '\(tempZipFile)' -d '\(tempDecompressDir)'",
      "mv '\(tempDecompressDir)'/*/* '\(tempFolder)'/"
    ].joined(separator: " && ")
    let (process, stdout, stderr) = Process.run(["/bin/sh", "-c", cmd, "sh", githubMasterURL], at: pluginsRoot)

    guard process.terminationStatus == 0 else {
      let outText = String(data: stdout.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "None"
      let errText = String(data: stderr.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "None"
      removeTempPluginFolder()
      throw PluginError.cannotDownload(outText, errText)
    }

    guard let plugin = JavascriptPlugin(filename: tempFolder) else {
      removeTempPluginFolder()
      throw PluginError.cannotLoadPlugin
    }

    if plugin.githubVersion == nil || plugin.githubURLString == nil {
      Logger.log("The plugin \(plugin.name) doesn't contain a ghVersion field or its ghRepo doesn't match the current requested URL \(url.absoluteString).", level: .warning)
    }
    return plugin
  }

  init?(filename: String, externalURL: URL? = nil) {
    // find package
    let url = externalURL ?? Utility.pluginsURL.appendingPathComponent(filename)
    Logger.log("Loading JS plugin from \(url.path)")
    guard url.isFileURL && url.isExistingDirectory else {
      Logger.log("The plugin package doesn't exist.")
      return nil
    }

    // read package
    guard
      let data = try? Data(contentsOf: url.appendingPathComponent("Info.json"), options: .mappedIfSafe),
      let jsonResult = try? JSONSerialization.jsonObject(with: data, options: .mutableLeaves),
      let jsonDict = jsonResult as? [String: Any]
      else {
      Logger.log("Cannot read plugin package content.", level: .error)
      return nil
    }

    // read json
    guard
      let name = jsonDict["name"] as? String,
      let author = jsonDict["author"] as? [String: String],
      let authorName = author["name"],
      let identifier = jsonDict["identifier"] as? String,
      let version = jsonDict["version"] as? String,
      let entry = jsonDict["entry"] as? String
      else {
      Logger.log("Info.json must contain these keys: name, author, identifier, version and entry.", level: .error)
      return nil
    }

    guard idRegex.matches(identifier) else {
      Logger.log("Plugin ID \"\(identifier)\"should comply with the Reverse domain name notation", level: .error)
      return nil
    }

    self.root = url

    // e.g. "localized": { "fr": { "name": ..., "description": ..., "sidebarTab": { "name": ... } } }
    let l10nDict = jsonDict["localized"] as? [String: [String: Any]] ?? [:]
    // Also search for "en" (we assume Info.json is in English; won't cause big problem if it's not).
    let preferredLang = Bundle.preferredLocalizations(from: ["en"] + Array(l10nDict.keys)).first
    let preferredL10n: [String: Any]? = preferredLang.flatMap { l10nDict[$0] }

    func l10n(_ key: String, fallback: String?) -> String? {
      if let preferredL10n, let value = preferredL10n[key] as? String {
        return value
      }
      return fallback
    }

    func l10nNested(_ key: String, _ subKey: String, fallback: String?) -> String? {
      if let preferredL10n, let value = (preferredL10n[key] as? [String: Any])?[subKey] as? String {
        return value
      }
      return fallback
    }

    self.name = l10n("name", fallback: name) ?? name
    self.version = version
    self.entryPath = entry
    self.globalEntryPath = jsonDict["globalEntry"] as? String
    self.authorName = authorName
    self.authorURL = author["url"]
    self.authorEmail = author["email"]
    self.identifier = identifier
    self.desc = l10n("description", fallback: jsonDict["description"] as? String)
    self.preferencesPage = jsonDict["preferencesPage"] as? String
    self.helpPage = jsonDict["helpPage"] as? String
    self.domainList = (jsonDict["allowedDomains"] as? [String]) ?? []
    self.subProviders = jsonDict["subtitleProviders"] as? [[String: String]]

    if externalURL != nil {
      self.isExternal = true
    }

    if let sidebarTabDef = jsonDict["sidebarTab"] as? [String: String] {
      self.sidebarTabName = l10nNested("sidebarTab", "name", fallback: sidebarTabDef["name"])
    } else {
      self.sidebarTabName = nil
    }

    self.enabled = UserDefaults.standard.bool(forKey: "PluginEnabled." + identifier)

    if let ghRepo = jsonDict["ghRepo"] as? String {
      if githubRepoRegex.matches(ghRepo) {
        self.githubRepo = ghRepo
      } else {
        Logger.log("Invalid ghRepo format", level: .error)
        return nil
      }
    } else {
      self.githubRepo = nil
    }
    self.githubVersion = jsonDict["ghVersion"] as? Int

    var permissions = Set<Permission>()
    if let permList = jsonDict["permissions"] as? [String] {
      permList.forEach {
        if let p = Permission(rawValue: $0) {
          permissions.insert(p)
        } else {
          Logger.log("Unknown permission: \($0)", level: .warning)
        }
      }
    }
    self.permissions = permissions

    guard let entryURL = resolvePath(entryPath, root: root) else {
      Logger.log("The entry file \(entryPath) doesn't exist", level: .error)
      return nil
    }
    self.entryURL = entryURL
    
    if let globalEntryPath {
      guard let globalEntryURL = resolvePath(globalEntryPath, root: root) else {
        Logger.log("The entry file \(globalEntryPath) doesn't exist", level: .error)
        return nil
      }
      self.globalEntryURL = globalEntryURL
    }
    
    self.preferencesPageURL = resolvePath(preferencesPage, root: root)
    self.helpPageURL = resolvePath(helpPage, root: root, allowNetwork: true)

    if let defaultPreferences = jsonDict["preferenceDefaults"] as? [String: Any] {
      self.defaultPreferences = defaultPreferences
    } else {
      Logger.log("Unable to read preferenceDefaults", level: .warning)
      self.defaultPreferences = [:]
    }

    super.init()

    if (enabled) {
      registerSubProviders()
    }
    Logger.log("Loaded JS plugin: \(name) \(version)\(enabled ? "" : " (disabled)")")
  }

  func registerSubProviders() {
    // A downloaded plugin is loaded off the main thread, and the provider list is not thread safe.
    guard Thread.isMainThread else {
      DispatchQueue.main.async { [self] in
        // It may have been disabled or uninstalled in the meantime.
        if UserDefaults.standard.bool(forKey: "PluginEnabled." + identifier) { registerSubProviders() }
      }
      return
    }
    guard let subProviders else { return }
    for provider in subProviders {
      guard let spID = provider["id"], let spName = provider["name"] else {
        Logger.log("A subtitle provider declaration should have an id and a name.", level: .error)
        continue
      }
      OnlineSubtitle.Providers.registerFromPlugin(identifier, name, id: spID, name: spName)
    }
  }

  func removeSubProviders() {
    OnlineSubtitle.Providers.removeAllFromPlugin(identifier)
  }

  @discardableResult
  func normalizePath() -> Bool {
    let pluginsURL = Utility.pluginsURL
    let fileManager = FileManager.default

    var dest = pluginsURL.appendingPathComponent("\(identifier).iinaplugin")
    if fileManager.fileExists(atPath: dest.path) {
      for i in 2..<Int.max {
        dest = pluginsURL.appendingPathComponent("\(identifier)-\(i).iinaplugin")
        if !fileManager.fileExists(atPath: dest.path) { break }
      }
    }

    do {
      try fileManager.moveItem(at: self.root, to: dest)
      self.root = dest
      self.entryURL = resolvePath(entryPath, root: root)!
      if let globalEntryPath {
        self.globalEntryURL = resolvePath(globalEntryPath, root: root)!
      }
      self.preferencesPageURL = resolvePath(preferencesPage, root: root)
      self.helpPageURL = resolvePath(helpPage, root: root, allowNetwork: true)
      return true
    } catch let error {
      Utility.showAlert(error.localizedDescription)
      return false
    }
  }

  /// The links in the plugins folder that load a development plugin.
  var developmentLinks: [URL] {
    get throws {
      guard isExternal else { return [] }
      let fileManager = FileManager.default
      return try fileManager.contentsOfDirectory(at: Utility.pluginsURL, includingPropertiesForKeys: nil).filter {
        $0.pathExtension == "iinaplugin-dev" &&
          (try? fileManager.destinationOfSymbolicLink(atPath: $0.path)) != nil &&
          $0.resolvingSymlinksInPath().path == root.resolvingSymlinksInPath().path
      }
    }
  }

  /// Deletes what loads the plugin at launch. False, after saying so, when some of it stays on disk.
  func deleteFiles() -> Bool {
    // A linked development plugin's root is the user's own source folder: only the link to it goes.
    do {
      for url in isExternal ? try developmentLinks : [root] {
        do {
          try FileManager.default.removeItem(at: url)
        } catch CocoaError.fileNoSuchFile {}
      }
    } catch CocoaError.fileReadNoSuchFile {
      // No plugins folder, so no link in it.
    } catch {
      Logger.log("Cannot delete the plugin at \(root.path): \(error)", level: .error)
      Utility.showAlert("error_deleting_file")
      return false
    }
    return true
  }

  @discardableResult
  func remove() -> Int? {
    unloadGlobalInstance()
    let pos = JavascriptPlugin.plugins.firstIndex(of: self)
    if let pos {
      JavascriptPlugin.plugins.remove(at: pos)
    }
    _ = deleteFiles()
    return pos
  }

  func checkNewVersion() async throws -> String? {
    try await withCheckedThrowingContinuation { continuation in
      // A linked development plugin is never updated.
      guard !isExternal, let ghVersion = githubVersion, let ghRepo = githubRepo else {
        continuation.resume(returning: nil)
        return
      }
      Just.get("https://raw.githubusercontent.com/\(ghRepo)/main/Info.json", asyncCompletionHandler:  { result in
        if result.ok,
           let json = result.json as? [String: Any],
           let newGHVersion = json["ghVersion"] as? Int,
           let newVersion = json["version"] as? String {
          if newGHVersion > ghVersion {
            continuation.resume(returning: newVersion)
          } else {
            continuation.resume(returning: nil)
          }
        } else {
          continuation.resume(throwing: PluginError.cannotDownload(result.description, result.text ?? ""))
        }
      })
    }
  }

  func updated() throws -> JavascriptPlugin? {
    if let ghURL = githubURLString {
      let plugin = try JavascriptPlugin.create(fromGitURL: ghURL)
      guard plugin.identifier == identifier else {
        Logger.log("The updated plugin has an identifier \(plugin.identifier), which doesn't match the current one (\(identifier))", level: .error)
        throw PluginError.cannotLoadPlugin
      }
      return plugin
    }
    return nil
  }

  func syncPreferences() {
    let url = preferencesFileURL
    Utility.createFileIfNotExist(url: url)
    do {
      try (preferences as NSDictionary).write(to: url)
    } catch let e {
      Logger.log("Unable to write preferences file: \(e.localizedDescription)", level: .error)
    }
  }

  private var preferencesFileURL: URL {
    let url = Utility.pluginsURL
      .appendingPathComponent(".preferences", isDirectory: true)
    Utility.createDirIfNotExist(url: url)
    return url.appendingPathComponent("\(identifier).plist", isDirectory: false)
  }

  lazy var dataURL: URL = {
    let url = Utility.pluginsURL.appendingPathComponent(".data", isDirectory: true)
      .appendingPathComponent(identifier, isDirectory: true)
    Utility.createDirIfNotExist(url: url)
    return url
  }()

  lazy var tmpURL: URL = {
    let url = Utility.tempDirURL.appendingPathComponent("iina-\(identifier)", isDirectory: true)
    Utility.createDirIfNotExist(url: url)
    return url
  }()

  func localizedPermissions(_ permissions: Set<Permission>? = nil, newLine: String = "\n") -> [(name: String, desc: String, isDangerous: Bool)] {
    let permissions = permissions ?? self.permissions

    let sorted = permissions.sorted { (a, b) in
      let da = a.isDangerous, db = b.isDangerous
      if da == db { return a.rawValue < b.rawValue }
      return da
    }

    return sorted.map { permission in
      func localize(_ key: String) -> String {
        return NSLocalizedString("permissions.\(permission.rawValue).\(key)", comment: "")
      }
      var desc = localize("desc")
      if case .networkRequest = permission {
        if domainList.contains("*") {
          desc += "\(newLine)- \(localize("any_site"))"
        } else {
          desc += "\(newLine)- "
          desc += domainList.joined(separator: "\(newLine)- ")
        }
      }

      return (name: localize("name"), desc: desc, isDangerous: permission.isDangerous)
    }
  }

  /// Web views load the listed sites without the network permission, which is where the list is shown otherwise.
  func localizedWebPagesDisclosure() -> (name: String, desc: String, isDangerous: Bool)? {
    guard !domainList.isEmpty, !permissions.contains(.networkRequest) else { return nil }
    let sites = domainList.contains("*") ? [UIHelper.string("permissions.network-request.any_site")] : domainList
    let desc = UIHelper.string("permissions.web-pages.desc") + "\n- " + sites.joined(separator: "\n- ")
    return (name: UIHelper.string("permissions.web-pages.name"), desc: desc, isDangerous: false)
  }

  /// Every plugin can read the playback history and the recent files.
  static func localizedHistoryDisclosure() -> (name: String, desc: String, isDangerous: Bool) {
    return (name: UIHelper.string("permissions.viewing-history.name"),
            desc: UIHelper.string("permissions.viewing-history.desc"),
            isDangerous: false)
  }
}


fileprivate func resolvePath(_ path: String?, root: URL, allowNetwork: Bool = false) -> URL? {
  guard let path else { return nil }
  if path.hasPrefix("http://") || path.hasPrefix("https://") {
    if allowNetwork { return URL(string: path) }
    else { return nil }
  } else {
    let url = root.appendingPathComponent(path).standardized
    if isInsideFolder(url, root: root) {
      guard FileManager.default.fileExists(atPath: url.path) else {
        Logger.log("The file \(path) doesn't exist", level: .error)
        return nil
      }
      return url
    } else {
      Logger.log("The file path \(path) is invalid", level: .error)
      return nil
    }
  }
}
