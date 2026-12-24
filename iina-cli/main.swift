//
//  main.swift
//  iina-cli
//
//  Created by Collider LI on 6/12/2017.
//  Copyright © 2017 lhc. All rights reserved.
//

import Foundation

guard var execURL = Bundle.main.executableURL else {
  print("Cannot get executable path.")
  exit(1)
}

let currentDirURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)

execURL.resolveSymlinksInPath()

let processInfo = ProcessInfo.processInfo

// The fork's executable is "IINA Metal" (PRODUCT_NAME); upstream's is "IINA".
let execDir = execURL.deletingLastPathComponent()
let iinaPath = ["IINA Metal", "IINA"].map { execDir.appendingPathComponent($0).path }
  .first { FileManager.default.fileExists(atPath: $0) } ?? execDir.appendingPathComponent("IINA").path

guard FileManager.default.fileExists(atPath: iinaPath) else {
  print("Cannot find IINA Metal binary. This command line tool only works in IINA Metal.app bundle.")
  exit(1)
}

let task = Process()
task.launchPath = iinaPath

var keepRunning = false

// Check arguments

var userArgs = Array(processInfo.arguments.dropFirst())

if userArgs.contains(where: { $0 == "--help" || $0 == "-h" }) {
  print(
    """
    Usage: iina-cli [arguments] [files] [-- mpv_option [...]]

    Arguments:
    --mpv-*:
            All mpv options are supported here, except those starting with "--no-".
            Example: --mpv-volume=20 --mpv-resume-playback=no
    --separate-windows | -w:
            Open all files in separate windows.
    --stdin, --no-stdin:
            You may also pipe to stdin directly. Sometimes iina-cli can detect whether
            stdin has file, but sometimes not. Therefore it's recommended to always
            supply --stdin when piping to iina, and --no-stdin when you are not intend
            to use stdin.
    --keep-running:
            Normally iina-cli launches IINA and quits immediately. Supply this option
            if you would like to keep it running until the main application exits.
    --music-mode:
            Enter music mode after opening the media.
    --pip:
            Enter Picture-in-Picture after opening the media. Music mode does not
            support Picture-in-Picture.
    --help | -h:
            Print this message.

    mpv Option:
    Raw mpv options without --mpv- prefix. All mpv options are supported here.
    Example: --volume=20 --no-resume-playback
    """)
  exit(0)
}

if userArgs.contains("--music-mode"), userArgs.contains("--pip") {
  // Music mode does not support Picture-in-Picture. Combining these options is not permitted.
  print("Cannot specify both --music-mode and --pip")
  // Command line usage error.
  exit(EX_USAGE)
}

var isStdin = false
var userSpecifiedStdin = false

for arg in userArgs {
  if arg == "--stdin" {
    isStdin = true
    userSpecifiedStdin = true
  } else if arg == "--no-stdin" {
    isStdin = false
    userSpecifiedStdin = true
  } else if arg == "--" {
    break
  }
}

if (!userSpecifiedStdin) {
  guard let stdin = InputStream(fileAtPath: "/dev/stdin") else {
    print("Cannot open stdin.")
    exit(1)
  }
  stdin.open()
  isStdin = stdin.hasBytesAvailable
}

if let dashIndex = userArgs.firstIndex(of: "--") {
  userArgs.remove(at: dashIndex)
  for i in dashIndex..<userArgs.count {
    let arg = userArgs[i]
    if arg.hasPrefix("--") {
      if arg.hasPrefix("--no-") {
        userArgs[i] = "--mpv-\(arg.dropFirst(5))=no"
      } else {
        userArgs[i] = "--mpv-\(arg.dropFirst(2))"
      }
    }
  }
}

// The app skips the argument after a single-dash option (`-AppleLanguages "(pl)"`), so that is no file.
var isOptionValue = false
var openCount = 0
var missingCount = 0

userArgs = userArgs.compactMap { arg -> String? in
  let wasValue = isOptionValue
  isOptionValue = arg.count > 1 && arg.hasPrefix("-") && !arg.hasPrefix("--") && arg != "-w"
  if !wasValue, !arg.hasPrefix("-") {
    // An existing file wins over the URL pattern: a relative name may contain a colon.
    let fileURL = URL(fileURLWithPath: arg, relativeTo: currentDirURL)
    if FileManager.default.fileExists(atPath: fileURL.path) {
      openCount += 1
      return fileURL.path
    }
    guard Regex.url.matches(arg) else {
      missingCount += 1
      FileHandle.standardError.write(Data("iina-cli: no such file: \(arg)\n".utf8))
      return nil
    }
    openCount += 1
  } else if arg == "-w" {
    return "--separate-windows"
  }
  if arg == "--keep-running" {
    keepRunning = true
  }
  return arg
}

if missingCount > 0, openCount == 0, !isStdin {
  exit(EX_NOINPUT)
}

// Handle stdin

if isStdin {
  task.standardInput = FileHandle.standardInput
  task.standardOutput = FileHandle.standardOutput
  if !userSpecifiedStdin {
    userArgs.insert("--stdin", at: 0)
  }
} else {
  task.standardOutput = nil
  task.standardError = nil
}

task.arguments = userArgs

func terminateTaskIfRunning() {
  if task.isRunning {
    task.terminate()
  }
}

atexit {
  if isStdin || keepRunning {
    terminateTaskIfRunning()
  }
}

task.launch()

// A signal handler may only call async-signal-safe functions, which `terminate` and `exit` are not, so
// the signals arrive on a queue instead. Not the main queue: `waitUntilExit` blocks it. They are
// ignored only after the launch, because a child inherits ignored signals.
let signalSources = [SIGTERM, SIGINT].map { sig in
  signal(sig, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
  // `@Sendable` keeps the closure off the main actor, which it would otherwise trap on. `_exit` skips the
  // `atexit` closure for the same reason.
  source.setEventHandler { @Sendable [task] in
    if task.isRunning {
      task.terminate()
    }
    _exit(1)
  }
  source.resume()
  return source
}

if isStdin || keepRunning {
  task.waitUntilExit()
  // The player's own status; a signal is reported the way a shell does.
  exit(task.terminationReason == .uncaughtSignal ? 128 + task.terminationStatus : task.terminationStatus)
}
