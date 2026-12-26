//
//  main.swift
//  iina-plugin
//
//  Created by Hechen Li on 5/12/23.
//  Copyright © 2023 lhc. All rights reserved.
//

import Foundation
import Mustache

func printPluginHelp() {
  print(
    """
    Usage: iina-plugin <command> [arguments]

    Commands:
        new <name> [--url=template_url]
            Create a new IINA plugin in the current directory with specified name.
    
            Options:
            --url=template_url:
                Use template_url as the plugin template. The default template is
                https://github.com/iina/iina-plugin-template/archive/refs/heads/master.zip.
    
        pack <dir>
            Compress a plugin folder into an .iinaplgz file.
    
        link <path>
            Create a symlink to the plugin folder at <path> so IINA can load it as
            a development package.
    
        unlink <path>
            Remove the plugin symlink from IINA's plugin folder.
    """)
}

let currentDirURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)

let processInfo = ProcessInfo.processInfo

var userArgs = Array(processInfo.arguments.dropFirst())

if userArgs.contains(where: { $0 == "--help" || $0 == "-h" }) {
  printPluginHelp()
  exit(0)
}

if !handlePluginCommand(userArgs) {
  printPluginHelp()
}


func handlePluginCommand(_ args: [String]) -> Bool {
  guard args.count > 1 else { return false }
  
  switch args.first {
  case "new":
    return createPlugin(args.dropFirst())
  case "pack":
    return packPlugin(args.dropFirst())
  case "link":
    return linkPlugin(args.dropFirst())
  case "unlink":
    return unlinkPlugin(args.dropFirst())
  default:
    return false
  }
}

// MARK: - Commands

func createPlugin(_ args: ArraySlice<String>) -> Bool {
  var args = Array(args)
  var userTemplateURL: String?
  var idxToBeDropped: [Int] = []
  for (idx, arg) in args.enumerated() {
    if arg.hasPrefix("--url=") {
      userTemplateURL = String(arg[arg.index(arg.startIndex, offsetBy: 6)..<arg.endIndex])
      idxToBeDropped.append(idx)
    }
  }
  for idx in idxToBeDropped.reversed() {
    args.remove(at: idx)
  }
  
  // plugin name
  let name: String
  if args.isEmpty {
    guard let name_ = readLine()?.trimmingCharacters(in: .whitespacesAndNewlines), !name_.isEmpty else {
      print("Please enter a name.")
      exit(EXIT_FAILURE)
    }
    name = name_
  } else {
    name = args.first!
  }
  
  // plugin directory
  
  var pluginDir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
  pluginDir.append(component: name)
  
  // Only what this run made is removed. The temp folder is its own, so an earlier template cannot mix in.
  var createdPluginDir = false
  let tmpURL = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
    .appendingPathComponent("iina-cli-\(UUID().uuidString)")

  func printErrorAndExit(_ message: String) -> Never {
    print(message)
    if createdPluginDir {
      try? FileManager.default.removeItem(at: pluginDir)
    }
    try? FileManager.default.removeItem(at: tmpURL)
    exit(EXIT_FAILURE)
  }
  
  if FileManager.default.fileExists(atPath: pluginDir.path) {
    print("Directory \(pluginDir.path) already exists.")
    exit(EXIT_FAILURE)
  }
  
  // options
  
  print("")
  
  let hasGlobal = promptYesOrNo("Include a global entry?")
  let hasOverlay = promptYesOrNo("Create template for video overlay?")
  let hasSidebar = promptYesOrNo("Create template for a side bar view?")
  let hasWindow = promptYesOrNo("Create template for a standalone window?")
  var framework = "None"
  if hasOverlay || hasSidebar || hasWindow {
    framework = prompt("Use a frontend framework to build the user interface?",
                       chooseFrom: ["None", "React", "Vue"])
  }
  var useBundler = true
  if framework == "None" {
    useBundler = promptYesOrNo("Use a bundler (Parcel)?", defaultValue: false)
  } else {
    print("The Parcel bundler will be used.")
  }
  
  let templateData: [String: Any] = [
    "name": name,
    "hasGlobal": hasGlobal,
    "hasOverlay": hasOverlay,
    "hasSidebar": hasSidebar,
    "hasWindow": hasWindow,
    "useBundler": useBundler,
    "useVue": framework == "Vue",
    "useReact": framework == "React",
    "hasUI": (hasOverlay || hasSidebar || hasWindow) && useBundler
  ]
  
  print("\n----------\n")
  
  // Download the template. We uploaded the file
  // https://github.com/iina/iina-plugin-template/archive/refs/heads/master.zip
  // to iina.io to avoid GitHub access issues in China.
  let defaultTemplateURL = "https://dl.iina.io/plugin-template/master.zip"
  let templateURL = userTemplateURL ?? defaultTemplateURL
  
  // Use shell commands here for simplicity
  do {
    try FileManager.default.createDirectory(at: tmpURL, withIntermediateDirectories: true)
  } catch {
    printErrorAndExit("Unable to create tmp directory. Error: \(error)")
  }
  print("Downloading to \(tmpURL.path)")
  
  // Redirects are followed, a stalled server ends the download, and no progress meter piles up in the output.
  let cmd = "curl -fsSL --connect-timeout 30 --speed-limit 1 --speed-time 60 -o template.zip \"$1\" && unzip -oq template.zip -d template"
  var (process, output) = Process.run(["/bin/bash", "-c", cmd, "bash", "\(templateURL)"], at: tmpURL)
  
  guard process.terminationStatus == 0 else {
    printErrorAndExit("Unable to download the plugin template.\n\(output)")
  }
  (process, output) = Process.run(["/bin/bash", "-c", "ls template"], at: tmpURL)
  guard process.terminationStatus == 0 else {
    printErrorAndExit("Unable to download the plugin template.\n\(output)")
  }
  
  // if the previous command succeeded, stdout should be the folder name inside template/
  let templateDir = tmpURL.appendingPathComponent("template")
    .appendingPathComponent(output.trimmingCharacters(in: .whitespacesAndNewlines))

  guard FileManager.default.fileExists(atPath: templateDir.path) else {
    printErrorAndExit("Unable to find the plugin template")
  }

  // create the plugin directory
  do {
    try FileManager.default.createDirectory(at: pluginDir, withIntermediateDirectories: false)
  } catch {
    printErrorAndExit("Unable to create the plugin folder at \(pluginDir.path).")
  }
  createdPluginDir = true
  
  let fileListPath = url(".file-list", in: templateDir).path
  guard FileManager.default.fileExists(atPath: fileListPath) else {
    printErrorAndExit("The .file-list file doesnt exist in plugin template dir")
  }
  guard let fileList = try? Template(path: fileListPath).render(templateData) else {
    printErrorAndExit("Failed to render .file-list")
  }
  for file in linesByRemovingEmptyLines(fileList) {
    do {
      let src = url("\(file).template", in: templateDir)
      let dst = url(file, in: pluginDir)
      try createParentDirectory(dst)
      let dstContent = try Template(path: src.path).render(templateData)
      // Mustache will leave undesired empty lines in the rendering result.
      // Therefore, we simply remove all empty lines after rendering.
      // In the template, we use a line containing only "//" to indicate an intended empty line.
      var result = linesByRemovingEmptyLines(dstContent)
        .map { $0 == "//" ? "" : $0 }
        .joined(separator: "\n")
      // We need to remove trailing commas in json files.
      // This can happen after rendering the template.
      if dst.pathExtension == "json" {
        result = result.replacingOccurrences(of: ",([\\n\\s]*)\\}", with: "$1}", options: .regularExpression)
      }
      try result.write(to: dst, atomically: true, encoding: .utf8)
      print("...Copied \(file)")
    } catch {
      printErrorAndExit("Failed to create \(file), error: \(error)")
    }
  }
  
  try? FileManager.default.removeItem(at: tmpURL)
  print("Plugin directory created.")
  if useBundler {
    print("\n----------\n")
    print("Please run the following commands to install npm packages:")
    print("\n  cd \(name) && npm install\n")
    print("Use the following command to build the project:")
    print("\n  npm run build\n")
    print("Please read the plugin documentation at https://docs.iina.io and inspect the generated package.json for more info.")
  } else {
    print("Please read the plugin documentation at https://docs.iina.io.")
  }
  return true
}


func packPlugin(_ args: ArraySlice<String>) -> Bool {
  guard let path = args.first else {
    print("Please enter the plugin path.")
    return false
  }

  let pluginDir = resolvePluginDir(from: path)
  
  let infoJsonURL = pluginDir.appendingPathComponent("Info.json")
  guard FileManager.default.fileExists(atPath: infoJsonURL.path) else {
    print("Plugin directory doesn't contain Info.json.")
    exit(EXIT_FAILURE)
  }
  
  guard
    let data = try? Data(contentsOf: infoJsonURL, options: .mappedIfSafe),
    let jsonResult = try? JSONSerialization.jsonObject(with: data, options: .mutableLeaves),
    let jsonDict = jsonResult as? [String: Any],
    let version = jsonDict["version"] as? String
    else {
    print("Cannot read plugin package content.")
    exit(EXIT_FAILURE)
  }

  let plgzFileName = pluginDir.lastPathComponent + "-" + version + ".iinaplgz"
  let packagePath = currentDirURL.appendingPathComponent(plgzFileName).path
  if FileManager.default.fileExists(atPath: packagePath) {
    if !promptYesOrNo("File \(packagePath) already exists. Overwrite?") {
      exit(EXIT_SUCCESS)
    }
  }
  
  // A new archive, as zip would update the old one and keep the files deleted since. It takes the old one's place once complete.
  let newPath = packagePath + ".\(UUID().uuidString).tmp"
  // zip takes the name as a pattern.
  let oldPackage = plgzFileName.replacingOccurrences(of: #"[\[\]*?\\]"#, with: #"\\$0"#, options: .regularExpression)
  let (process, output) = Process.run(
    ["/usr/bin/zip", "-ryq", newPath, ".", "-x", "node_modules/*", "-x", ".*", "-x", oldPackage], at: pluginDir)
  
  guard process.terminationStatus == 0 else {
    try? FileManager.default.removeItem(atPath: newPath)
    print("Unable to create the archive.\n\(output)")
    exit(EXIT_FAILURE)
  }
  guard rename(newPath, packagePath) == 0 else {
    let reason = String(cString: strerror(errno))
    try? FileManager.default.removeItem(atPath: newPath)
    print("Unable to replace the old archive: \(reason)")
    exit(EXIT_FAILURE)
  }
  
  print("Created archive \(packagePath)")
  return true
}


func linkPlugin(_ args: ArraySlice<String>) -> Bool {
  guard let path = args.first else {
    print("Please enter the plugin path.")
    return false
  }

  let pluginDir = resolvePluginDir(from: path)
  guard FileManager.default.fileExists(atPath: pluginDir.path) else {
    print("Plugin directory doesn't exist.")
    exit(EXIT_FAILURE)
  }

  let pluginDirName = pluginDir.lastPathComponent
  let dstName = "\(pluginDirName).iinaplugin-dev"
  do {
    try FileManager.default.createSymbolicLink(at: appSupportDir.appendingPathComponent(dstName),
                                               withDestinationURL: pluginDir)
  } catch {
    print("Unable to create the symlink, error: \(error)")
    exit(EXIT_FAILURE)
  }
  
  print("Created symlink \(dstName) under \(appSupportDir.path)")
  return true
}


func unlinkPlugin(_ args: ArraySlice<String>) -> Bool {
  guard let path = args.first else {
    print("Please enter the plugin path.")
    return false
  }

  let pluginDir = resolvePluginDir(from: path)
  let pluginPath = pluginDir.path

  do {
    let res = try FileManager.default.contentsOfDirectory(at: appSupportDir,
                                                           includingPropertiesForKeys: [.isSymbolicLinkKey])
    let links = try res.filter {
      try $0.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink ?? false
    }
    for link in links {
      if try FileManager.default.destinationOfSymbolicLink(atPath: link.path) == pluginPath {
        try FileManager.default.removeItem(at: link)
        print("Removed \(link.path)")
      }
    }
  } catch {
    print("Unable to remove the symlink, error: \(error)")
    exit(EXIT_FAILURE)
  }

  return true
}

// MARK: - Utilities

fileprivate nonisolated var appSupportDir: URL {
  let appSupportPath = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
  let bundleID = Bundle.main.bundleIdentifier ?? "com.colliderli.iina"
  let url = appSupportPath.first!.appendingPathComponent(bundleID).appendingPathComponent("plugins")
  do {
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  } catch {
    print("Failed to create plugin directory in app support directory: \(error.localizedDescription)")
  }
  return url
}

fileprivate func url(_ file: String, in dir: URL) -> URL {
  return dir.appendingPathComponent(file).standardized
}

fileprivate func createParentDirectory(_ path: URL) throws {
  let parent = path.deletingLastPathComponent()
  if FileManager.default.fileExists(atPath: parent.path) {
    return
  }
  try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
}

fileprivate func linesByRemovingEmptyLines(_ document: String) -> [String] {
  return document.split(separator: "\n")
    .map { $0.replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression) }
    .filter { !$0.isEmpty }
}

fileprivate func resolvePluginDir(from path: String) -> URL {
  URL(fileURLWithPath: path, relativeTo: currentDirURL).standardizedFileURL
}

fileprivate extension Process {
  @discardableResult
  /// `output` holds stdout and stderr together.
  static func run(_ cmd: [String], at currentDir: URL? = nil) -> (process: Process, output: String) {
    guard cmd.count > 0 else {
      fatalError("Process.launch: the command should not be empty")
    }

    let pipe = Pipe()
    let process = Process()
    process.executableURL = URL(fileURLWithPath: cmd[0])
    process.currentDirectoryURL = currentDir
    process.arguments = [String](cmd.dropFirst())
    process.standardOutput = pipe
    process.standardError = pipe
    process.launch()
    // Read before waiting: a child that fills the pipe blocks and never exits.
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()

    return (process, String(decoding: data, as: UTF8.self))
  }
}

// MARK: - Command line helpers

func promptYesOrNo(_ message: String, defaultValue: Bool = false) -> Bool {
  print("\(message) (y/n, default: \(defaultValue ? "y" : "n")) ", terminator: "")
  guard let answer = readLine() else { return defaultValue }
  let trimmedAnswer = answer.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  if ["y", "yes"].contains(trimmedAnswer) {
    return true
  }
  if ["n", "no"].contains(trimmedAnswer) {
    return false
  }
  return defaultValue
}


func prompt(_ message: String, chooseFrom choices: [String]) -> String {
  assert(!choices.isEmpty)
  print(message)
  while true {
    for (i, choice) in choices.enumerated() {
      print("  \(i + 1): \(choice)")
    }
    print("Input a number (default: 1): ", terminator: "")
    if let answer = readLine(), !answer.isEmpty {
      if let idx = Int(answer), idx > 0, choices.count >= idx {
        return choices[idx - 1]
      }
    } else {
      return choices[0]
    }
  }
}

