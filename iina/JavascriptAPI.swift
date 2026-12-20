//
//  JavascriptAPI.swift
//  iina
//
//  Created by Collider LI on 11/9/2018.
//  Copyright © 2018 lhc. All rights reserved.
//

import Foundation
import JavaScriptCore

/// A JavaScript function that native code calls later. The call is dropped once the plugin has been unloaded.
final class JavascriptCallback {
  private let function: JSValue
  private weak var pluginInstance: JavascriptPluginInstance?

  init(_ function: JSValue, _ pluginInstance: JavascriptPluginInstance?) {
    self.function = function
    self.pluginInstance = pluginInstance
  }

  /// Must be called on main, like every other entry into a plugin's JavaScript.
  func call(withArguments args: [Any]) {
    guard let pluginInstance, !pluginInstance.isUnloaded else { return }
    function.call(withArguments: args)
  }
}

class JavascriptAPI: NSObject {
  weak var context: JSContext!
  weak var player: PlayerCore?

  weak var pluginInstance: JavascriptPluginInstance!

  init(context: JSContext, pluginInstance: JavascriptPluginInstance) {
    self.context = context
    self.player = pluginInstance.player
    self.pluginInstance = pluginInstance
  }

  func throwError(withMessage message: String) {
    context.exception = JSValue(newErrorFromMessage: message, in: context)
  }

  func log(_ message: String, level: Logger.Level = .debug) {
    guard pluginInstance != nil else { return }
    Logger.log(message, level: level, subsystem: pluginInstance.subsystem)
    pluginInstance.logHandler?(message, level)
  }

  func whenPermitted<T>(to permission: JavascriptPlugin.Permission, block: () -> T?) -> T? {
    guard permitted(to: permission) else {
      throwError(withMessage: "To call this API, the plugin must declare permission \"\(permission.rawValue)\" in its Info.json.")
      return nil
    }
    return block()
  }

  func permitted(to permission: JavascriptPlugin.Permission) -> Bool {
    return pluginInstance?.plugin?.permissions.contains(permission) ?? false
  }

  /// Checks whether the plugin is permitted to open the URL and returns the normalized URL string.
  func shouldOpenURL(_ urlString: String) -> String? {
    log("Attempting to open URL: \(urlString)")
    let url = URL(string: urlString)
    let scheme = url?.scheme?.lowercased()

    switch scheme {
    case "data", "memory":
      // security-wise, these are equivalent to reading/writing in the sandboxed directories
      return urlString

    case "http", "https", "smb":
      // for simple network requests, require network permission
      return whenPermitted(to: .networkRequest) {
        guard pluginInstance.canAccess(url: url!) else {
          throwError(withMessage: "URL \(urlString) is not allowed.")
          return nil
        }
        return urlString
      }

    case nil, "file":
      // no protocol -> treat as file path
      return parsePath(urlString, forceLocalPath: false).path

    default:
      // for any other protocols, require file system permission
      return whenPermitted(to: .accessFileSystem) { urlString }
    }
  }

  func extraSetup() { }
  func cleanUp(_ instance: JavascriptPluginInstance) { }

  func createPromise(_ block: @escaping (JavascriptCallback, JavascriptCallback) -> Void) -> JSValue {
    let executor: @convention(block) (JSValue, JSValue) -> Void = { [weak pluginInstance] resolve, reject in
      block(JavascriptCallback(resolve, pluginInstance), JavascriptCallback(reject, pluginInstance))
    }
    return context.objectForKeyedSubscript("Promise")!.construct(withArguments: [JSValue(object: executor, in: context)!])
  }

  /// Expand the magic strings such as `@tmp`, `@data` and `@plugin` in the path.
  /// - Parameters:
  ///   - path: the path to be expanded
  ///   - forceLocalPath: whether the path must be a file system path
  /// - Returns: `local`: whether the path is inside the plugin's private folder
  func parsePath(_ path: String, forceLocalPath: Bool = true, forWrite: Bool = false) -> (path: String?, local: Bool) {
    guard let plugin = pluginInstance?.plugin else { return (nil, false) }
    if path.hasPrefix("@tmp/") {
      return (expandPath(path, byReplacing: "tmp", with: plugin.tmpURL), true)
    } else if path.hasPrefix("@data/") {
      return (expandPath(path, byReplacing: "data", with: plugin.dataURL), true)
    } else if path.hasPrefix("@plugin/") {
      // The plugin's own files are readable by anyone, but changing them needs the file system permission.
      if forWrite && !permitted(to: .accessFileSystem) {
        throwError(withMessage: "Writing to @plugin requires the permission \"\(JavascriptPlugin.Permission.accessFileSystem.rawValue)\" in its Info.json.")
        return (nil, false)
      }
      return (expandPath(path, byReplacing: "plugin", with: plugin.root), false)
    }

    let trackType: MPVTrack.TrackType? =
      path.hasPrefix("@video/") ? .video :
      path.hasPrefix("@audio/") ? .audio :
      path.hasPrefix("@sub") ? .sub : nil
    if player != nil, let trackType {
      // A track is one of the user's own media files: readable by anyone, but changing it needs the permission.
      if forWrite && !permitted(to: .accessFileSystem) {
        throwError(withMessage: "Writing to a track file requires the permission \"\(JavascriptPlugin.Permission.accessFileSystem.rawValue)\" in its Info.json.")
        return (nil, false)
      }
      if let path = trackPath(path, type: trackType) {
        return (path, false)
      } else {
        return (nil, false)
      }
    }

    return whenPermitted(to: .accessFileSystem) {
      var absPath = path
      if let player, path.hasPrefix("@current/") {
        guard let currentURL = player.info.currentURL else {
          log("@current is unavailable when no file playing", level: .error)
          return (nil, false)
        }
        absPath = expandPath(path, byReplacing: "current", with: currentURL.deletingLastPathComponent(), validate: false)!
      }
      if path.hasPrefix("~/") {
        absPath = NSString(string: path).expandingTildeInPath
      }
      guard !forceLocalPath || absPath.hasPrefix("/") else {
        throwError(withMessage: "The path should be an absolute path: \(path)")
        return (nil, false)
      }
      return (
        absPath,
        isInsideFolder(URL(fileURLWithPath: absPath), root: plugin.dataURL) ||
        isInsideFolder(URL(fileURLWithPath: absPath), root: plugin.tmpURL)
      )
    } ?? (nil, false)
  }

  private func trackPath(_ path: String, type: MPVTrack.TrackType) -> String? {
    guard let player else { return nil }

    guard let strId = path.split(separator: "/", maxSplits: 2).last, let id = Int(strId) else {
      throwError(withMessage: "The path \(path) is invalid")
      return nil
    }

    let tracks = player.info.trackList(type)
    if let track = tracks.first(where: { $0.id == id }), let fname = track.externalFilename {
      return fname
    }
    throwError(withMessage: "Cannot find the file path of track \(path). Perhaps it's an internal stream?")
    return nil
  }

  private func expandPath(_ path: String, byReplacing symbol: String, with url: URL, validate: Bool = true) -> String? {
    let remaining = String(path.suffix(from: path.index(path.startIndex, offsetBy: symbol.count + 2)))
    let expanded = url.appendingPathComponent(remaining).standardized
    if validate {
      guard isInsideFolder(expanded, root: url) else {
        throwError(withMessage: "The path does not locate inside the @\(symbol) directory: \"\(path)\"")
        return nil
      }
    }
    return expanded.path
  }
}


/// Resolves symlinks in `url`. A path that does not exist yet is resolved through its nearest existing parent.
private func resolvedPath(_ url: URL) -> String {
  var existing = url.standardized
  var rest: [String] = []
  // attributesOfItem does not follow symlinks, so a dangling link counts as existing and is resolved.
  while existing.path != "/", (try? FileManager.default.attributesOfItem(atPath: existing.path)) == nil {
    rest.insert(existing.lastPathComponent, at: 0)
    existing.deleteLastPathComponent()
  }
  return rest.reduce(existing.resolvingSymlinksInPath()) { $0.appendingPathComponent($1) }.path
}

/// Whether `url` is `root` or lies inside it, after resolving symlinks on both sides.
func isInsideFolder(_ url: URL, root: URL) -> Bool {
  let base = resolvedPath(root)
  let path = resolvedPath(url)
  return path == base || path.hasPrefix(base.hasSuffix("/") ? base : base + "/")
}

func createUInt8Array(fromData data: Data) -> JSValue? {
  let context = JSContext.current()!
  let length = data.count

  let rawPtr = UnsafeMutableBufferPointer<UInt8>.allocate(capacity: length)
  _ = data.withUnsafeBytes { (dataPtr: UnsafeRawBufferPointer) in
    rawPtr.initialize(from: dataPtr)
  }
  let deallocator: JSTypedArrayBytesDeallocator = { ptr, _ in
    ptr?.deallocate()
  }
  let arrayBufferRef = JSObjectMakeTypedArrayWithBytesNoCopy(context.jsGlobalContextRef,
                                                             kJSTypedArrayTypeUint8Array,
                                                             rawPtr.baseAddress,
                                                             length,
                                                             deallocator,
                                                             nil,
                                                             nil)
  return JSValue(jsValueRef: arrayBufferRef, in: context)
}
