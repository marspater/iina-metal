//
//  JavascriptAPIUtils.swift
//  iina
//
//  Created by Collider LI on 2/3/2019.
//  Copyright © 2019 lhc. All rights reserved.
//

import Foundation
import JavaScriptCore

fileprivate func searchBinary(_ file: String, in url: URL) -> URL? {
  let url = url.appendingPathComponent(file)
  return FileManager.default.fileExists(atPath: url.path) ? url : nil
}

fileprivate extension Process {
  var descriptionDict: [String: Any] {
    return [
      "status": terminationStatus
    ]
  }
}

@objc protocol JavascriptAPIUtilsExportable: JSExport {
  func fileInPath(_ file: String) -> Bool
  func resolvePath(_ path: String) -> String?
  func exec(_ file: String, _ args_: Any, _ cwd: JSValue?, _ stdoutHook_: JSValue?, _ stderrHook_: JSValue?) -> JSValue?
  func ask(_ title: String) -> Bool
  func prompt(_ title: String) -> String?
  func chooseFile(_ title: String, _ options: [String: Any]) -> Any
  func keychainWrite(_ service: String, _ name: String, _ password: String) -> Any
  func keychainRead(_ service: String, _ name: String) -> Any
  func open(_ url: String) -> Bool
  func preferredLocalizations() -> Any
}

class JavascriptAPIUtils: JavascriptAPI, JavascriptAPIUtilsExportable {
  func keychainWrite(_ service: String, _ name: String, _ password: String) -> Any {
    guard !service.isEmpty, let plugin = pluginInstance?.plugin else {
      return false
    }
    let serviceName = "\(plugin.identifier) - \(service)"
    do {
      try KeychainAccess.write(username: name, password: password, forService: .init(serviceName))
      return true
    } catch {
      return false
    }
  }
  
  func keychainRead(_ service: String, _ name: String) -> Any {
    guard !service.isEmpty, let plugin = pluginInstance?.plugin else {
      return false
    }
    let serviceName = "\(plugin.identifier) - \(service)"
    do {
      let (_, result) = try KeychainAccess.read(username: name, forService: .init(serviceName))
      return result
    } catch {
      return false
    }
  }
  
  override func extraSetup() {
    context.evaluateScript("""
    iina.utils.ERROR_BINARY_NOT_FOUND = -1;
    iina.utils.ERROR_RUNTIME = -2;
    """)
  }

  func fileInPath(_ file: String) -> Bool {
    guard permitted(to: .accessFileSystem) else {
      return false
    }
    if file.isEmpty {
      return false
    }
    if let _ = searchBinary(file, in: Utility.binariesURL) ?? searchBinary(file, in: Utility.exeDirURL) {
      return true
    }
    if let path = parsePath(file, forceLocalPath: false).path {
      return FileManager.default.fileExists(atPath: path)
    }
    return false
  }

  func resolvePath(_ path: String) -> String? {
    guard permitted(to: .accessFileSystem) else {
      return nil
    }
    return parsePath(path).path
  }

  func exec(_ file: String, _ args_: Any, _ cwd: JSValue?, _ stdoutHook_: JSValue?, _ stderrHook_: JSValue?) -> JSValue? {
    guard permitted(to: .accessFileSystem) else {
      return nil
    }
    
    guard let args = args_ as? [String] else {
      throwError(withMessage: "The exec args parameter must be a string array")
      return nil
    }

    return createPromise { [unowned self] resolve, reject in
      var path = ""
      var args = args
      if !file.contains("/") {
        if let url = searchBinary(file, in: Utility.binariesURL) ?? searchBinary(file, in: Utility.exeDirURL) {
          // a binary included in IINA's bundle?
          path = url.path(percentEncoded: false)
        } else {
          // assume it's a system command
          path = "/usr/bin/env"
          args.insert(file, at: 0)
        }
      } else {
        // it should be an existing file
        if file.first == "/" {
          // an absolute path?
          path = file
        } else {
          path = parsePath(file).path ?? ""
        }
        // make sure the file exists
        guard FileManager.default.fileExists(atPath: path) else {
          reject.call(withArguments: [-1, "Cannot find the binary \(file)"])
          return
        }
      }

      // If this binary belongs to the plugin but doesn't have exec permission, try fix it
      if !FileManager.default.isExecutableFile(atPath: path) && (
        isInsideFolder(URL(fileURLWithPath: path), root: self.pluginInstance.plugin.dataURL) ||
        isInsideFolder(URL(fileURLWithPath: path), root: self.pluginInstance.plugin.tmpURL)) {
        do {
          try FileManager.default.setAttributes([.posixPermissions: NSNumber(integerLiteral: 0o755)], ofItemAtPath: path)
        } catch {
          reject.call(withArguments: [-2, "The binary is not executable, and execute permission cannot be added"])
          return
        }
      }

      let (stdout, stderr) = (Pipe(), Pipe())
      let process = Process()
      process.environment = ["LC_ALL": "en_US.UTF-8"]
      process.launchPath = path
      process.arguments = args
      if let cwd, cwd.isString, let cwdPath = parsePath(cwd.toString()).path {
        process.currentDirectoryPath = cwdPath
      }
      process.standardOutput = stdout
      process.standardError = stderr

      var stdoutHook: JavascriptCallback?
      var stderrHook: JavascriptCallback?
      if let hookVal = stdoutHook_, hookVal.isObject {
        stdoutHook = JavascriptCallback(hookVal, pluginInstance)
      }
      if let hookVal = stderrHook_, hookVal.isObject {
        stderrHook = JavascriptCallback(hookVal, pluginInstance)
      }

      // Bytes are collected raw and decoded once at the end, so a character split across two reads
      // is not lost. An empty read means EOF; the handler is cleared there so it does not spin.
      // a semaphore, not a group: a group that is released with an open enter() crashes
      let eof = DispatchSemaphore(value: 0)
      let stdoutOutput = ExecOutput(), stderrOutput = ExecOutput()
      // The handler runs on a background queue, and the hooks are called on main. At EOF the last call is queued
      // before the signal, so the promise resolves after it.
      func watch(_ pipe: Pipe, _ output: ExecOutput, _ hook: JavascriptCallback?) {
        pipe.fileHandleForReading.readabilityHandler = { file in
          let data = file.availableData
          guard !data.isEmpty else {
            file.readabilityHandler = nil
            if let hook, let rest = output.finish() {
              DispatchQueue.main.async { hook.call(withArguments: [rest]) }
            }
            eof.signal()
            return
          }
          if let text = output.append(data, forHook: hook != nil) {
            DispatchQueue.main.async { hook?.call(withArguments: [text]) }
          }
        }
      }
      watch(stdout, stdoutOutput, stdoutHook)
      watch(stderr, stderrOutput, stderrHook)
      Logger.log("Executing \(path) \(args.joined(separator: " "))", subsystem: pluginInstance.subsystem)
      do {
        try process.run()
      } catch {
        reject.call(withArguments: ["Execution failed reporting: \(error.localizedDescription)"])
        return
      }

      self.pluginInstance.queue.async {
        process.waitUntilExit()
        // Wait for what is still in the pipes. A grandchild may hold a pipe open, so do not wait forever.
        let deadline = DispatchTime.now() + 1
        _ = eof.wait(timeout: deadline)
        _ = eof.wait(timeout: deadline)
        stderr.fileHandleForReading.readabilityHandler = nil
        stdout.fileHandleForReading.readabilityHandler = nil
        let (stdoutContent, stderrContent) = (stdoutOutput.text, stderrOutput.text)
        DispatchQueue.main.async {
          resolve.call(withArguments: [[
            "status": process.terminationStatus,
            "stdout": stdoutContent,
            "stderr": stderrContent
          ] as [String: Any]])
        }
      }
    }
  }

  func ask(_ title: String) -> Bool {
    let panel = NSAlert()
    panel.messageText = title
    panel.addButton(withTitle: NSLocalizedString("general.ok", comment: "OK"))
    panel.addButton(withTitle: NSLocalizedString("general.cancel", comment: "Cancel"))
    return panel.runModal() == .alertFirstButtonReturn
  }

  func prompt(_ title: String) -> String? {
    let panel = NSAlert()
    panel.messageText = title
    let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 60))
    input.lineBreakMode = .byWordWrapping
    input.usesSingleLineMode = false
    panel.accessoryView = input
    panel.addButton(withTitle: NSLocalizedString("general.ok", comment: "OK"))
    panel.addButton(withTitle: NSLocalizedString("general.cancel", comment: "Cancel"))
    panel.window.initialFirstResponder = input
    if panel.runModal() == .alertFirstButtonReturn {
      return input.stringValue
    }
    return nil
  }

  func chooseFile(_ title: String, _ options: [String: Any]) -> Any {
    let chooseDir = options["chooseDir"] as? Bool ?? false
    let allowedFileTypes = options["allowedFileTypes"] as? [String]
    return createPromise { resolve, reject in
      Utility.quickOpenPanel(title: title, chooseDir: chooseDir, allowedFileTypes: allowedFileTypes) { result in
        resolve.call(withArguments: [result.path])
      }
    }
  }

  func open(_ url: String) -> Bool {
    // always open web links
    if let url = URL(string: url) {
      if url.scheme == "https" || url.scheme == "http" {
        NSWorkspace.shared.open(url)
        return true
      }
    }
    // might be a file path
    let (path, isLocal) = parsePath(url)
    guard let path else {
      log("utils.open: path cannot be found", level: .error)
      return false
    }
    let fileURL = URL(fileURLWithPath: path)
    // the plugin's own files may be opened without the permission
    if isLocal || url.hasPrefix("@plugin/") {
      NSWorkspace.shared.open(fileURL)
      return true
    }
    return whenPermitted(to: .accessFileSystem) {
      NSWorkspace.shared.open(fileURL)
      return true
    } ?? false
  }

  func preferredLocalizations() -> Any {
    return Bundle.main.preferredLocalizations
  }
}

/// The output of one pipe of `utils.exec`, filled on the pipe's reader thread and read after it ends.
private final class ExecOutput {
  private let lock = NSLock()
  private var all = Data()
  private var pending = Data()

  var text: String {
    lock.lock()
    defer { lock.unlock() }
    return String(decoding: all, as: UTF8.self)
  }

  /// Stores `data`. For a hook, returns the text that is complete so far; an incomplete trailing
  /// character is held back for the next chunk.
  func append(_ data: Data, forHook: Bool) -> String? {
    lock.lock()
    defer { lock.unlock() }
    all.append(data)
    guard forHook else { return nil }
    pending.append(data)
    var end = pending.count
    while end > 0, pending.count - end < 3, String(data: pending.prefix(end), encoding: .utf8) == nil {
      end -= 1
    }
    let ready = String(data: pending.prefix(end), encoding: .utf8) == nil ? pending.count : end
    defer { pending = Data(pending.dropFirst(ready)) }
    return ready == 0 ? nil : String(decoding: pending.prefix(ready), as: UTF8.self)
  }

  /// The held-back bytes at EOF.
  func finish() -> String? {
    lock.lock()
    defer { lock.unlock() }
    defer { pending = Data() }
    return pending.isEmpty ? nil : String(decoding: pending, as: UTF8.self)
  }
}
