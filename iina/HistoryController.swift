//
//  HistoryController.swift
//  iina
//
//  Created by lhc on 25/4/2017.
//  Copyright © 2017 lhc. All rights reserved.
//

import Cocoa

class HistoryController: NSObject {

  static let shared = HistoryController(plistFileURL: Utility.playbackHistoryURL)

#if DEBUG
  /// As logging of all history entries can produce a huge number of log messages this feature is only included in debug builds and
  /// must be enabled by setting this property to `true` when you need investigate history file contents.
  private static let logAllHistoryEntries = false
#endif

  /// Cached copy of the playback history stored in the history file.
  ///
  /// This is accessed by both the main thread and a background thread and must be referenced under a lock.
  @Atomic var history: [PlaybackHistory] = []

  /// Number of tasks currently in the queue.
  @Atomic var tasksOutstanding = 0

  private let plistURL: URL
  private let queue = DispatchQueue(label: "IINAHistoryController", qos: .background)

  init(plistFileURL: URL) {
    self.plistURL = plistFileURL
    super.init()
    read()
  }

  private var isFileUnread = false

  private func read() {
    // Avoid logging a scary error if the file does not exist.
    guard FileManager.default.fileExists(atPath: plistURL.path) else { return }
    let data: Data
    do {
      MemoryUsage.shared.logUsage("before reading history")
      data = try Data(contentsOf: plistURL)
    } catch {
      // The file may be fine, so it stays where the next launch looks for it.
      log("Failed to read playback history file \(plistURL.path): \(error)", level: .error)
      isFileUnread = true
      return
    }
    do {
      let object = try NSKeyedUnarchiver.unarchivedObject(ofClasses: [NSArray.self, PlaybackHistory.self],
                                                          from: data)
      guard let history = object as? [PlaybackHistory] else {
        // Secure coding should ensure that this never occurs.
        log("Unable to convert object read from playback history file to [PlaybackHistory]", level: .error)
        moveUnreadableFileAside()
        return
      }
      self.history = history
      log("Read \(history.count) playback history entries")
      MemoryUsage.shared.logUsage("after reading history")

      // As logging of all history entries can produce a huge number of log messages this feature is
      // only included in debug builds.
#if DEBUG
      // IINA must be built with the property logAllHistoryEntries set to true when you want the
      // history file contents to be logged when it is read.
      guard HistoryController.logAllHistoryEntries, !history.isEmpty,
            Logger.isEmitting(.verbose) else { return }
      log("Playback history:", level: .verbose)
      var index = 0
      for entry in history {
        log("History[\(index)] \(String(describing: entry))", level: .verbose)
        index += 1
      }
#endif
    } catch {
      log("Failed to decode playback history file \(plistURL.path): \(error)", level: .error)
      moveUnreadableFileAside()
    }
  }

  /// The next save would replace a file that could not be read, so keep it under another name.
  private func moveUnreadableFileAside() {
    let backup = plistURL.appendingPathExtension("unreadable-\(UUID().uuidString)")
    do {
      try FileManager.default.moveItem(at: plistURL, to: backup)
      log("Moved unreadable playback history file to \(backup.path)", level: .error)
    } catch {
      log("Failed to move unreadable playback history file to \(backup.path): \(error)", level: .error)
    }
  }

  /// Runs `change`, then saves. All saves take this queue, or an older copy could be written last.
  private func saveInBackground(qos: DispatchQoS = .unspecified, after change: @escaping () -> Void) {
    $tasksOutstanding.withLock { $0 += 1 }
    queue.async(qos: qos) { [self] in
      change()
      save()
      $tasksOutstanding.withLock { tasksOutstanding in
        tasksOutstanding -= 1
        if tasksOutstanding != 0 {
          // The history controller must be able to finish saving playback history before IINA
          // terminates or history will be lost. If termination times out before saving of playback
          // history has finished then history will be lost. If that happens then the qos of the
          // history batch queue will need to be raised to allow the history controller to keep up
          // with requests to save history.
          log("History tasks outstanding: \(tasksOutstanding)")
        }
      }
      NotificationCenter.default.post(Notification(name: .iinaHistoryTaskFinished))
    }
  }

  private func save() {
    // It would replace the history that could not be read.
    guard !isFileUnread else { return }
    do {
      // A copy, so nobody waits for the disk to read the history. Only the progress of an entry changes, and it is not saved.
      let snapshot = history
      log("Saving \(snapshot.count) playback history entries")
      let data = try NSKeyedArchiver.archivedData(withRootObject: snapshot, requiringSecureCoding: true)
      try data.write(to: plistURL, options: [.atomic])
      log("Saved \(snapshot.count) playback history entries")
    } catch {
      log("Failed to save playback history to file \(plistURL.path): \(error)", level: .error)
    }
  }

  /// Add an entry to playback history.
  /// - Note: The entry is added asynchronously by a background thread.
  /// - Parameters:
  ///   - url: URL of the media being played.
  ///   - duration: Total duration of the media.
  ///   - title: Title of the media (if available).
  ///   - ignorePath: When `true`, only the URL's filename will be used for the sum if the URL does not contain a scheme.
  func add(_ url: URL, duration: Double, title: String?, _ ignorePath: Bool) {
    guard Preference.bool(for: .recordPlaybackHistory) else { return }
    saveInBackground { [self] in
      let mpvMd5 = Utility.mpvWatchLaterMd5(url, ignorePath)
      $history.withLock { history in
        let entry = PlaybackHistory(url: url, duration: duration, title: title, mpvMd5: mpvMd5)
        // mpv deletes the watch later file when it resumes, so fall back to what was known before.
        entry.mpvProgress = Utility.playbackProgressFromWatchLater(mpvMd5)
        if let index = history.firstIndex(where: { $0.mpvMd5 == mpvMd5 }) {
          entry.mpvProgress = entry.mpvProgress ?? history[index].mpvProgress
          history.remove(at: index)
        }
        history.insert(entry, at: 0)
        log("Adding to history: \(String(describing: entry))", level: .verbose)
      }
      NotificationCenter.default.post(Notification(name: .iinaHistoryUpdated))
    }
  }

  /// Reads the progress again after mpv has written the watch later file.
  func refreshProgress(_ url: URL, _ ignorePath: Bool) {
    queue.async { [self] in
      let mpvMd5 = Utility.mpvWatchLaterMd5(url, ignorePath)
      let progress = Utility.playbackProgressFromWatchLater(mpvMd5)
      // The entry is changed on the main thread, where the history window reads it.
      DispatchQueue.main.async { [self] in
        let found = $history.withLock { history in
          guard let entry = history.first(where: { $0.mpvMd5 == mpvMd5 }) else { return false }
          entry.mpvProgress = progress
          return true
        }
        if found {
          NotificationCenter.default.post(Notification(name: .iinaHistoryUpdated))
        }
      }
    }
  }

  /// - Note: Like `add`, on the queue: an entry still waiting there to be added would otherwise come back.
  func remove(_ entries: [PlaybackHistory]) {
    saveInBackground(qos: .userInitiated) { [self] in
      $history.withLock { history in
        log("Removing \(entries.count) playback history entries")
        history = history.filter { !entries.contains($0) }
      }
      NotificationCenter.default.post(Notification(name: .iinaHistoryUpdated))
    }
  }

  func removeAll() {
    saveInBackground(qos: .userInitiated) { [self] in
      $history.withLock { history in
        log("Removing all playback history entries")
        history = []
      }
      NotificationCenter.default.post(Notification(name: .iinaHistoryUpdated))
    }
  }

  private func log(_ message: @autoclosure () -> String, level: Logger.Level = .debug) {
    Logger.log(message, level: level, subsystem: Logger.Sub.history)
  }
}

extension Logger.Sub {
  static let history = Logger.makeSubsystem("history", ["clock"])
}
