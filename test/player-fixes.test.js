"use strict";

// Opening files, adding to the playlist and what goes with it. The functions are lifted out of the sources as they
// are and compiled next to stand-ins for what they call: the mpv here queues asynchronous commands and runs
// synchronous ones at once, which is the order the real one gives them.
//
//   node test/player-fixes.test.js
//   IINA_SOURCE_REF=95f5fdc2 node test/player-fixes.test.js   (the sources before a fix)

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => src.read("iina/" + name) || "";
const core = read("PlayerCore.swift");
const app = read("AppDelegate.swift");
const dragging = read("DraggingDetect.swift");
const zoom = read("VideoZoom.swift");
const main = read("MainWindowController.swift");
const playlistApi = read("JavascriptAPIPlaylist.swift");
const nowPlaying = read("NowPlayingInfoManager.swift");
const openURLWindow = read("OpenURLWindowController.swift");
const utility = read("Utility.swift");
const sleep = read("SleepPreventer.swift");
const history = read("PlaybackHistory.swift");
const extensions = read("Extensions.swift");

/** A declaration from its signature to its closing brace. Empty when it is not there, which fails to compile. */
function decl(text, signature) {
  const start = text.indexOf(signature);
  const body = start < 0 ? null : src.functionBody(text, signature);
  if (body) return text.slice(start, text.indexOf(body, start) + body.length);
  ok("the sources still have " + signature, false);
  return "";
}

/** The same, or `stub` for a revision that has no such declaration yet, so that its checks fail one by one. */
const optional = (text, signature, stub = "") => (text.includes(signature) ? decl(text, signature) : stub);

const scenarios = String.raw`
// a crop box does not stay for the file that replaces the one it was drawn on
p = PlayerCore()
Utility.slowVolume = false
p.openURL(a)
said["crop"] = p.mainWindow.interactiveMode.exits

// A file that waits for its volume while the one on screen ends, or finishes stopping, is still opened
let b = URL(fileURLWithPath: "/b.mkv")
func playingA() -> PlayerCore {
  Utility.slowVolume = false
  let p = PlayerCore()
  p.openURL(a)
  p.mpv.drain()
  p.info.state = .playing
  Utility.slowVolume = true
  return p
}
// the previous file plays to its end: the close that this queues is not the user's
p = playingA()
p.openURL(b)
p.idleActiveChanged()
spin()
Utility.answer()
p.mpv.drain()
said["endedWhileWaiting"] = [p.mainWindow.window!.closed] + names(p) as [Any]

// the window was closed while the background task ran, and the task ends after the next file was asked for
p = playingA()
p.backgroundTaskInUse = true
p.mainWindow.window!.close()
p.openURL(b)
p.backgroundTaskInUse = false
p.stop()  // what the task's completion does
Utility.answer()
p.idleActiveChanged()
p.mpv.drain()
said["lateTask"] = [p.mpv.stops] + names(p) as [Any]

// the user's own close still cancels a waiting file
p = playingA()
p.openURL(b)
p.stop()
p.idleActiveChanged()
Utility.answer()
p.mpv.drain()
said["userClosed"] = names(p)

// so does the user's close after the previous file ended, when stop() leaves the waiting one alone
p = playingA()
p.openURL(b)
p.idleActiveChanged()
p.cancelWaitingOpen()  // what the window's close button does
Utility.answer()
p.mpv.drain()
said["userClosedIdle"] = names(p)

// the next file is loading before the queued close comes to its turn
p = playingA()
Utility.slowVolume = false
p.idleActiveChanged()
p.openURL(b)
spin()
said["queuedClose"] = [p.mainWindow.window!.closed == 0, p.info.state == .loading]

// Quit while a file waits for the stop: nothing is sent to an mpv that is going away
p = playingA()
Utility.slowVolume = false
p.info.state = .stopping
p.openURL(b)
p.mpv.queued = []
AppDelegate.shared.isTerminating = true
p.idleActiveChanged()
said["quitPending"] = p.mpv.queued.count
AppDelegate.shared.isTerminating = false

// passwords stay out of the log, and go to mpv
PlayerCore.logged = []
let secret = URL(string: "http://u:secret@host/x.mkv")!
p = PlayerCore()
p.openURL(secret)
said["password"] = p.mpv.queued.first?.0.first ?? ""
p = playingA()
Utility.slowVolume = false
p.info.state = .stopping
p.openURL(secret)
p = playingA()
Utility.slowVolume = false
p.openURL(secret)
p.openURLString("http://u:secret@host:port/")
said["logged"] = [PlayerCore.logged.contains { $0.contains("host") }, PlayerCore.logged.filter { $0.contains("secret") }.count] as [Any]

// nor out of the Now Playing, history and external track lines
PlayerCore.logged = []
Logger.lines = []
p = PlayerCore()
let session = NowPlaying()
p.info.currentURL = secret
session.update(p, true)
p.info.currentURL = URL(string: "http://u:secret@host/y.mkv")!
session.update(p, false)
session.update(p, true)
p.loadExternalVideoFile(secret)
p.loadExternalAudioFile(secret)
p.loadExternalSubFile(secret)
spin()
let written = Logger.lines + PlayerCore.logged + [String(describing: HistoryEntry(secret))]
said["otherLogs"] = [written.filter { $0.contains("host/") }.count, written.filter { $0.contains("secret") }.count]

// a failure is shown in the Open URL window only by the player that window is loading for
for (key, own) in [("ownFailure", true), ("otherFailure", false)] {
  p = PlayerCore()
  p.info.state = .starting
  p.receivedEndFileWhileLoading = true
  let window = AppDelegate.shared.openURLWindow
  window.window!.isVisible = true
  window.playerCore = own ? p : PlayerCore()
  window.failed = 0
  Utility.alerts = []
  p.idleActiveChanged()
  spin()
  said[key] = [window.failed, Utility.alerts.count]
}
// a local file opened in the player that the window is about closes it, so that its Cancel cannot stop the file
said["staleDialog"] = [true, false].map { own -> Int in
  Utility.slowVolume = false
  p = PlayerCore()
  let window = AppDelegate.shared.openURLWindow
  window.playerCore = own ? p : PlayerCore()
  let before = window.window!.closed
  p.openURL(a)
  return window.window!.closed - before
}

// a stopped player lets go of its drawables, but not from under a video output or a file that was opened since
var idle: [PlayerCore] = []
// plain, with a video output still up, with a file waiting, with a window never loaded, reopened within the second
for (video, pending, loaded, reopened) in [(false, false, true, false), (true, false, true, false), (false, true, true, false),
                                           (false, false, false, false), (false, false, true, true)] {
  Utility.slowVolume = false
  p = PlayerCore()
  p.info.state = .stopping
  if pending { p.openURL(a) }
  p.mpv.videoConfigured = video
  p.mainWindow.loaded = loaded
  p.idleActiveChanged()
  if reopened { p.info.state = .loading }
  idle.append(p)
}
RunLoop.main.run(until: Date().addingTimeInterval(1.3))
let drawables = idle.map { Int($0.mainWindow.videoView.videoLayer.drawableSize.width) }
said["drawables"] = drawables
said["fullscreen"] = idle.map { $0.mpv.flags["fullscreen"] == false }
`;

const program = `import Foundation
#if canImport(JavaScriptCore)
import JavaScriptCore
#endif
#if canImport(CoreGraphics)
import CoreGraphics
#endif

${read("PlayerState.swift")}

struct Logger {
  enum Level { case verbose, debug, warning, error }
  enum Sub { static let nowPlaying = 0 }
  static var lines: [String] = []
  static func log(_ message: @autoclosure () -> String, level: Level = .debug, subsystem: Int = 0) { lines.append(message()) }
  static func log(_ message: () -> String, level: Level = .debug, subsystem: Int = 0) { lines.append(message()) }
}
final class MPVTrack { var id = 0; var externalFilename: String? }
@propertyWrapper final class Atomic<T> {
  var wrappedValue: T
  init(wrappedValue: T) { self.wrappedValue = wrappedValue }
  var projectedValue: Atomic<T> { self }
  func withLock<R>(_ body: (inout T) -> R) -> R { body(&wrappedValue) }
}
extension String { var lowercasedPathExtension: String { (self as NSString).pathExtension.lowercased() } }
extension URL {
  var isExistingDirectory: Bool { (try? resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true }
}
struct Preference {
  enum Key { case enableHdrSupport, autoRepeat, defaultRepeatMode, useMediaKeys }
  enum DefaultRepeatMode: Int { case playlist, file }
  static var mediaKeys = true
  static func bool(for key: Key) -> Bool { key == .useMediaKeys && mediaKeys }
  static func integer(for key: Key) -> Int { 0 }
}
struct Utility {
  static let playlistFileExt = ["m3u", "m3u8"]
  static let playableFileExt = ["mkv"]
  static let blacklistExt = ["txt"]
  static func isOnRemoteVolume(_ path: String) -> Bool { false }
  static func mpvWatchLaterMd5(_ url: URL, _ ignorePath: Bool) -> String { "" }
  static func resolveURLs(_ urls: [URL]) -> [URL] { urls }
  static var slowVolume = false
  static var waiting: [() -> Void] = []
  static func answer() { while !waiting.isEmpty { waiting.removeFirst()() } }
  static func whenVolumesRespond(to paths: [String], then body: @escaping () -> Void) {
    if slowVolume && !paths.isEmpty { waiting.append(body) } else { body() }
  }
  static func whenVolumesRespond(to urls: [URL], then body: @escaping () -> Void) {
    whenVolumesRespond(to: urls.filter(\\.isFileURL).map(\\.path), then: body)
  }
  static var alerts: [String] = []
  static func showAlert(_ key: String) { alerts.append(key) }
  static func showAlertOutsideMainQueue(_ key: String) { alerts.append(key) }
}
enum OpenURLWindowController {
${optional(openURLWindow, "static func separateLogin(")}
}
struct MPVOption {
  struct PlaybackControl { static let pause = "pause" }
  struct Window { static let forceWindow = "force-window", fullscreen = "fullscreen" }
  struct WatchLater { static let savePositionOnQuit = "save-position-on-quit" }
}
struct MPVProperty { static let voConfigured = "vo-configured";
  static let playlistPath = "playlist-path", path = "path", playlistPlayingPos = "playlist-playing-pos", playlistCount = "playlist-count"
}
struct MPVHook { static let onLoad = MPVHook() }
struct MPVHookValue {
  let block: (@escaping () -> Void) -> Void
  init(withBlock block: @escaping (@escaping () -> Void) -> Void) { self.block = block }
}
enum MPVCommand { case loadfile, stop, playlistClear, videoAdd, audioAdd, subAdd, subReload }
struct AppData { static let safeMPVOptions: Set<String> = ["start", "sub-font"] }

final class MPVController {
  struct UserData { static let playlistAppend: UInt64 = 1, stop: UInt64 = 2 }
  var hooks: [MPVHookValue] = []
  var playlistPath: String?
  var fileLocal: [String: String] = [:]
  var stops = 0
  func addHook(_ name: MPVHook, priority: Int32 = 0, hook: MPVHookValue) { hooks.append(hook) }
  func getString(_ name: String) -> String? {
    switch name {
    case MPVProperty.playlistPath: return playlistPath
    case MPVProperty.path: return currentPath
    case "term-playing-msg": return requestMessage
    default: return nil
    }
  }
  var added: [(path: String, options: String)] = []
  var requestMessage = "", currentPath: String?, entryIds: [Int] = [], position = 0
  func getInt(_ name: String) -> Int {
    if name == MPVProperty.playlistCount { return entryIds.count }
    if name == MPVProperty.playlistPlayingPos { return position }
    return entryIds[Int(name.split(separator: "/")[1])!]
  }
  private func name(_ path: String) -> String { path.hasPrefix("file://") ? String(path.dropFirst(7)) : path }
  private func run(path: String, list: String?) {
    currentPath = path
    playlistPath = list
    fileLocal = [:]
    hooks.forEach { $0.block({}) }
  }
  /// mpv opens the copy of a list that the given loadfile added, then puts two entries in its place.
  func expand(_ list: String, copy: Int? = nil) -> [Int] {
    let copies = added.filter { name($0.path) == list }
    let options = copies.isEmpty ? "" : copies[copy ?? copies.count - 1].options
    requestMessage = options.range(of: "iina-request-[^:]+:[0-9]+", options: .regularExpression).map { String(options[$0]) } ?? ""
    if entryIds.isEmpty { entryIds = [1] }
    position = 0
    run(path: list, list: nil)
    requestMessage = ""  // per-file options end with the file
    let first = entryIds.max()! + 1
    entryIds += [first, first + 1]
    return [first, first + 1]
  }
  /// What mpv does when it comes to an entry of a list: the hooks run, with nothing carried over from the list.
  func playChild(of list: String, id: Int) -> [String: String] {
    position = entryIds.firstIndex(of: id)!
    run(path: "/child.mkv", list: list)
    return fileLocal
  }
  func playEntry(of list: String?) -> [String: String] {
    guard let list else {
      run(path: "/plain.mkv", list: nil)
      return fileLocal
    }
    return playChild(of: list, id: expand(list)[0])
  }
  func asyncCommand(_ command: MPVCommand, replyUserdata: UInt64, level: Logger.Level = .debug) { stops += 1 }
  unowned var player: PlayerCore!
  var mpv: Int? = 1
  var queued: [([String], UInt64)] = []
  var playlist: [String] = []
  var options: [String: String] = [:]      // the options of each entry that has some
  var global: [String: String] = [:]       // options set on the player, which the next file gets too
  private func load(_ args: [String]) {
    let mode = args.count > 1 ? args[1] : "replace"
    if mode == "replace" { playlist = [] }
    if mode == "insert-at" { playlist.insert(args[0], at: min(Int(args[2])!, playlist.count)) } else { playlist.append(args[0]) }
    if mode != "insert-at", args.count > 3 { options[args[0]] = args[3] }
    added.append((args[0], args.count > 3 ? args[3] : ""))
  }
  // every external track is refused
  func command(_ command: MPVCommand, args: [String], checkError: Bool, level: Logger.Level = .debug, then: ((Int32) -> Void)? = nil) { then?(-1) }
  func command(_ command: MPVCommand, args: [String] = [], level: Logger.Level = .debug) {
    if command == .playlistClear { playlist = [] } else { load(args) }
  }
  @discardableResult
  func asyncCommand(_ command: MPVCommand, args: [String], replyUserdata: UInt64, level: Logger.Level = .debug) -> Bool {
    queued.append((args, replyUserdata))
    return true
  }
  func drain() {
    while !queued.isEmpty {
      let (args, reply) = queued.removeFirst()
      load(args)
      if reply == UserData.playlistAppend { player.playlistAppendFinished() }
    }
  }
  func playlistAppend(_ path: String) { load([path, "append"]) }
  func playlistInsert(_ path: String, index: Int) { load([path, "insert-at", "\\(index)"]) }
  func playlistAppendAsync(_ path: String) -> Bool {
    asyncCommand(.loadfile, args: [path, "append"], replyUserdata: UserData.playlistAppend)
  }
  var videoConfigured = false
  func getFlag(_ name: String) -> Bool { name == MPVProperty.voConfigured && videoConfigured }
  var flags: [String: Bool] = [:]
  func setFlag(_ name: String, _ value: Bool, level: Logger.Level = .debug) { flags[name] = value }
  func setString(_ name: String, _ value: String, level: Logger.Level = .debug) {
    if name.hasPrefix("file-local-options/") {
      fileLocal[String(name.dropFirst("file-local-options/".count))] = value
    } else if name != MPVOption.Window.forceWindow {
      global[name] = value
    }
  }
  func setStringAsync(_ name: String, _ value: String, level: Logger.Level = .debug) {}
}

final class Window {
  var isVisible = true
  var closed = 0
  var onClose: () -> Void = {}
  func close() { closed += 1; isVisible = false; onClose() }
}
final class InteractiveMode {
  var exits: [Bool] = []
  func exit(resume: Bool = true) { exits.append(resume) }
}
final class Controller {
  var window: Window? = Window()
  let interactiveMode = InteractiveMode()
  var pendingShow = false
  var loaded = true
  final class VideoView { final class Layer { var drawableSize = CGSize(width: 100, height: 100) }; let videoLayer = Layer() }
  let videoView = VideoView()
  func close() { window?.close() }
  func enterPIP() {}
  var playerCore: PlayerCore?
  var failed = 0
  func showLoadingScreen(playerCore: PlayerCore) { self.playerCore = playerCore }
  func failedToLoadURL() { failed += 1 }
}
final class PlaybackInfo {
  var state = PlayerState.idle
  @Atomic var playlist: [String] = []
  var shouldAutoLoadFiles = false, hdrEnabled = false, isNetworkResource = false, isRemoteFile = false
  var isShuffled = false, thumbnailsReady = false, justOpenedFile = false
  var currentURL: URL?
  var mpvMd5 = ""
  @Atomic var matchedSubs: [String] = []
  @Atomic var subTracks: [MPVTrack] = []
  var audioTracks: [Int] = [], chapters: [Int] = [], videoTracks: [Int] = [], thumbnails: [Int] = []
  var videoDuration: Double?, videoHeight: Int?, videoPosition: Double?, videoWidth: Int?
}
enum OSD { case addToPlaylist(Int) }

final class PlayerCore {
  static var lastActive = PlayerCore()
  static var activeOrNew: PlayerCore { lastActive }
  static var newPlayerCore: PlayerCore { PlayerCore() }
  let mpv = MPVController()
  let info = PlaybackInfo()
  let mainWindow = Controller(), miniPlayer = Controller(), initialWindow = Controller()
  var currentController: Controller { mainWindow }
  var currentWindow: Window? { mainWindow.window }
  let ignorePathInWatchLaterConfig = false
  var receivedEndFileWhileLoading = false
  var openRequest = 0
  var pendingUrl: URL?
  var pendingRest: [URL] = []
  var pendingAutoLoad = false
  var pendingAppends: ArraySlice<URL> = []
  var appendsInFlight = 0
  var editsAfterAppends: [() -> Void] = []
  var editsForPendingOpen: [() -> Void] = []
  var waitingRequest: Int?
  var playlistOptions: [String: [(String, String)]] = [:]
  var hasPlaylistOptionsHook = false
  var optionRequests: [[(String, String)]] = []
  let requestTag = "iina-request-T:"
  static let requestOption = "term-playing-msg"
  var playlistCopies: [String: [(after: Int, options: [(String, String)])]] = [:]
  var backgroundTaskInUse = false
  var isStopExecuted = false
  func stopBackgroundTask() {}
  func savePlaybackPosition() {}
  func refreshSyncUITimer() {}
  var isClearPending = false
  @Atomic var backgroundQueueTicket = 0
  static var playerCores: [PlayerCore] = []
  static func reusable(_ players: [PlayerCore]) -> Int? {
    playerCores = players
    return findIdlePlayerCore().flatMap { found in players.firstIndex { $0 === found } }
  }
  init() {
    mpv.player = self
    mainWindow.window!.onClose = { [unowned self] in stop() }
  }
  static var logged: [String] = []
  func log(_ message: String, level: Logger.Level = .debug) { PlayerCore.logged.append(message) }
  func postNotification(_ name: Notification.Name) {}
  func sendOSD(_ message: OSD) {}
  func setLoopMode(_ mode: Preference.DefaultRepeatMode) {}
  func addShufflePlaylistHook() {}

${[
  "private func open(_ url: URL?",
  "func stop() {",
  "func openURLs(_ urls: [URL], shouldAutoLoad",
  "private func ifStillWanted(",
  "func openURL(_ url: URL",
  "func openURLsWhenReady(",
  "func openURLString(",
  "private func openMainWindow(",
  "private func prepareWindow(",
  "func cancelWaitingOpen(",
  "func afterPendingAppends(",
  "private func sendPendingAppends(",
  "func playlistAppendFinished(",
  "func addToPlaylist(",
  "func appendToPlaylist(",
  "func clearPlaylist(",
  "func idleActiveChanged(",
  "func loadExternalVideoFile(",
  "func loadExternalAudioFile(",
  "func loadExternalSubFile(",
].map((signature) => decl(core, signature)).join("\n")}
${core.includes("var pendingOptions: [") ? "var pendingOptions: [(String, String)] = []" : "var pendingOptions: String?"}
${[
  "private func usesLoadingWindow(",
  "private var isOpenWaiting",
  "private func newOpenRequest(",
  "private func whenVolumesAnswer(",
  "private func releaseHeldEdits(",
  "private func afterPendingOpen(",
  "private static func fileOptions(",
  "private func keepOptions(",
  "private func loadOptions(",
  "private func applyPlaylistOptions(",
  "private var isQuitting",
  "static private func findIdlePlayerCore(",
].map((signature) => optional(core, signature)).join("\n")}
${optional(core, "var isOpening: Bool", "var isOpening: Bool { false }")}
${decl(dragging, "func getPlayableFiles(")}
${decl(dragging, "func isBDFolder(")}
}
extension Notification.Name {
  static let iinaPlaylistChanged = Notification.Name("playlist"), iinaPlayerStopped = Notification.Name("stopped")
}

${decl(app, "struct CommandLineStatus")}

struct SettingsWindow {
  static let \`default\` = SettingsWindow()
  func installPlugin(localPackageURL: URL) {}
}
final class AppDelegate {
  static let shared = AppDelegate()
  let openURLWindow = Controller()
  var isTerminating = false, isReady = true, shouldIgnoreOpenFile = false
  var pendingFilesForOpenFile: [String] = []
  var commandLineStatus = CommandLineStatus()
  func getReady() {}
  func deliver(_ files: [String]) { pendingFilesForOpenFile += files; handleOpenFile() }
${decl(app, "func handleOpenFile(")}
${decl(app, "private func parsePendingURL(")}
  func link(_ url: String) { parsePendingURL(url) }
${optional(app, "private func stopExpectingCommandLineFiles(", "func stopExpectingCommandLineFiles() {}")}
  func launched() { stopExpectingCommandLineFiles() }
}
extension PlayerCore {
  static var opened: [String] = []
  static func openURLs(_ urls: [URL]) -> Int? { opened += urls.map(\\.path); return urls.count }
}

#if canImport(JavaScriptCore)
final class PlaylistApi {
  var player: PlayerCore?
  init(_ player: PlayerCore) { self.player = player }
  func shouldOpenURL(_ path: String) -> String? { path }
  func log(_ message: String, level: Logger.Level = .debug) {}
${decl(playlistApi, "private func isPlaying(")}
${optional(playlistApi, "func add(_ url: JSValue, _ at: JSValue) -> Any {",
  "func add(_ url: JSValue, _ at: JSValue) -> Any { false }")}
}
#endif

struct RemoteCommandController {
  ${(app.match(/static var useSystemMediaControl[^\n]*/) || [""])[0]}
}

${decl(zoom, "struct VideoPlacement")}
${decl(zoom, "struct SentZooms")}
final class Mpv {
  var values: [String: Double] = [:]
  var sent: [String: String] = [:]
  func getDouble(_ name: String) -> Double { values[name] ?? 0 }
  func setStringAsync(_ name: String, _ value: String, level: Logger.Level = .debug) { sent[name] = value }
  var waiting: [() -> Void] = []
  func afterQueuedRequests(_ action: @escaping () -> Void) { waiting.append(action) }
}
extension MPVOption {
  struct Video { static let videoZoom = "video-zoom", videoPanX = "video-pan-x", videoPanY = "video-pan-y" }
}
final class Zoom {
  struct Player { let mpv: Mpv! = Mpv() }
  struct Main { let player = Player() }
  let mainWindow = Main()
  var sentZooms = SentZooms()
  var isPinching = false, isOwn = true
  var placement = VideoPlacement(scale: 2), original = VideoPlacement()
  var undone = false, released = false
  func apply() { undone = true }
  func release() { released = true }
${decl(zoom, "func reset()")}
}

extension URL {
${decl(extensions, "var mpvStr: String")}
}
// the session start and switch lines, and the helper that the other Now Playing lines go through
final class NowPlaying {
  private var url: URL?
  func discardArtwork(_ url: URL) {}
  func update(_ player: PlayerCore, _ withTitle: Bool) {
${nowPlaying.slice(nowPlaying.indexOf("guard let currentURL = player.info.currentURL"), nowPlaying.indexOf("// Obtain a copy of the nowPlayingInfo"))}
  }
  ${decl(nowPlaying, "private func log(_ message: @autoclosure")}
  ${decl(nowPlaying, "private func log(_ message: String, _ url: URL")}
}
final class HistoryEntry: NSObject {
  static let dateFormatter = DateFormatter()
  struct Time { let stringRepresentation = "0:01" }
  let addedDate = Date(), duration = Time(), mpvProgress: Time? = nil, title: String? = nil, mpvMd5 = "md5"
  let url: URL
  init(_ url: URL) { self.url = url }
  ${decl(history, "override var description: String").replace("PlaybackHistory.dateFormatter", "HistoryEntry.dateFormatter")}
}

func spin() { RunLoop.main.run(until: Date().addingTimeInterval(0.3)) }
var said: [String: Any] = [:]
let dir = CommandLine.arguments[1]
let a = URL(fileURLWithPath: dir + "/a.mkv")

// B12: added right after opening
var p = PlayerCore()
p.openURL(a)
p.addToPlaylist(paths: ["/b.mkv"])
p.appendToPlaylist("/c.mkv")
p.mpv.drain()
said["append"] = p.mpv.playlist.map { ($0 as NSString).lastPathComponent }

// B12 and B7: stopped, then opened, then added to
p = PlayerCore()
p.info.state = .stopping
p.openURL(a)
p.addToPlaylist(paths: ["/b.mkv"])
p.idleActiveChanged()
p.mpv.drain()
spin()
said["afterStop"] = p.mpv.playlist.map { ($0 as NSString).lastPathComponent }
said["closed"] = p.mainWindow.window!.closed

// B11: the options of a link
PlayerCore.lastActive = PlayerCore()
p = PlayerCore.lastActive
AppDelegate.shared.link("iina://open?url=\\(a.path)&mpv_start=300&mpv_sub-font=A,%20b")
p.mpv.drain()
said["global"] = p.mpv.global.count
said["fileOptions"] = p.mpv.options[a.path] ?? ""
// added to a playlist: the options stay with that entry, whatever new_window says
p.info.playlist = ["x"]
AppDelegate.shared.link("iina://open?url=/d.mkv&enqueue=1&new_window=1&mpv_start=5")
p.mpv.drain()
said["queuedOptions"] = p.mpv.options["/d.mkv"] ?? ""
said["queuedGlobal"] = p.mpv.global.count

// B20: a folder is listed away from the main thread
PlayerCore.lastActive = PlayerCore()
p = PlayerCore.lastActive
AppDelegate.shared.link("iina://open?url=\\(dir)/")
said["listedAtOnce"] = !p.mpv.queued.isEmpty
spin()
p.mpv.drain()
said["listed"] = p.mpv.playlist.map { ($0 as NSString).lastPathComponent }

// B10: the next file after a start from the command line, whether or not that start's own file arrives
for (name, delivers) in [("delivered", true), ("notDelivered", false)] {
  PlayerCore.opened = []
  AppDelegate.shared.shouldIgnoreOpenFile = true
  AppDelegate.shared.commandLineStatus.filenames = [dir + "/sub/../a.mkv"]
  if delivers { AppDelegate.shared.deliver([a.path]) }
  AppDelegate.shared.deliver(["/next.mkv"])
  said[name] = PlayerCore.opened
}

// stopped, then a network address: the player window makes way for the loading one, and the new file is not stopped
p = PlayerCore()
p.info.state = .stopping
p.openURL(URL(string: "https://example.com/v.mkv")!)
p.idleActiveChanged()
spin()
said["network"] = [p.mainWindow.window!.closed, p.mpv.queued.count, p.mpv.stops]
p = PlayerCore()
p.info.state = .stopping
p.openURL(a)
p.idleActiveChanged()
spin()
said["local"] = p.mainWindow.window!.closed

// B12: added while a folder is being listed, by an idle player's plugin and by a link
func names(_ p: PlayerCore) -> [String] { p.mpv.playlist.map { ($0 as NSString).lastPathComponent } }
PlayerCore.lastActive = PlayerCore()
p = PlayerCore.lastActive
p.openURL(URL(fileURLWithPath: dir + "/", isDirectory: true))
#if canImport(JavaScriptCore)
let js = JSContext()!
let taken = PlaylistApi(p).add(JSValue(object: "/b.mkv", in: js), JSValue(undefinedIn: js)!) as! Bool
#else
let taken = true  // no JavaScript here: the addition is made as the plugin API makes it
p.addToPlaylist(paths: ["/b.mkv"])
#endif
AppDelegate.shared.link("iina://open?url=/c.mkv&enqueue=1")
spin()
p.mpv.drain()
said["folder"] = [taken] + names(p) as [Any]

// the same for a file on a volume that is slow to answer
Utility.slowVolume = true
p = PlayerCore()
p.openURL(URL(fileURLWithPath: "/old.mkv"))
Utility.answer()
p.mpv.drain()
p.info.state = .playing
p.openURL(a)
p.addToPlaylist(paths: ["/b.mkv"])
p.appendToPlaylist("/c.mkv")
Utility.answer()
p.mpv.drain()
said["remote"] = names(p)

// an empty folder opens nothing: what was held goes to the playlist there is
let empty = URL(fileURLWithPath: dir + "-empty", isDirectory: true)
try! FileManager.default.createDirectory(at: empty, withIntermediateDirectories: true)
Utility.slowVolume = false
p = PlayerCore()
p.openURL(a)
p.mpv.drain()
p.info.state = .playing
p.openURL(empty)
p.addToPlaylist(paths: ["/b.mkv"])
spin()
p.mpv.drain()
said["emptyFolder"] = names(p)

// queued behind a file that never comes, on a player with nothing open: the queued link is opened, not only listed
Utility.slowVolume = false
PlayerCore.lastActive = PlayerCore()
p = PlayerCore.lastActive
p.openURL(empty)
AppDelegate.shared.link("iina://open?url=/c.mkv&enqueue=1")
p.addToPlaylist(paths: ["/d.mkv"])
spin()
p.mpv.drain()
said["behindNothing"] = [p.info.state == .loading] + names(p) as [Any]

// another file replaces the waiting one: what was added for the first does not follow the second
Utility.slowVolume = true
p = PlayerCore()
p.openURL(a)
p.addToPlaylist(paths: ["/b.mkv"])
p.openURL(URL(fileURLWithPath: "/z.mkv"))
Utility.answer()
p.mpv.drain()
said["replaced"] = names(p)

// a volume that never answers must not hold back edits for good
p = PlayerCore()
p.openURL(a)
Utility.answer()
p.mpv.drain()
p.info.state = .playing
p.openURL(URL(fileURLWithPath: "/never.mkv"))
p.addToPlaylist(paths: ["/b.mkv"])
RunLoop.main.run(until: Date().addingTimeInterval(11.5))
Utility.waiting = []
Utility.slowVolume = false
p.mpv.drain()
said["neverAnswered"] = names(p)

// Clear Playlist while a volume answers is for the list on screen, not for the files on their way
p = PlayerCore()
p.openURL(URL(fileURLWithPath: "/old.mkv"))
p.mpv.drain()
p.info.state = .playing
Utility.slowVolume = true
p.openURLsWhenReady(["a", "b", "c"].map { URL(fileURLWithPath: dir + "/\\($0).mkv") })
p.clearPlaylist()
let cleared = names(p)
Utility.answer()
p.mpv.drain()
said["clearWaiting"] = [cleared, names(p)]

// a second new window does not take the player that still waits for its file
p = PlayerCore()
Utility.slowVolume = true
p.openURLsWhenReady([URL(fileURLWithPath: dir + "/a.mkv")])
said["reused"] = [PlayerCore.reusable([p, PlayerCore()]) ?? -1]
Utility.waiting = []
Utility.slowVolume = false

// Quit while a volume answers: nothing is opened, neither the file nor what was added for it
p = PlayerCore()
Utility.slowVolume = true
p.openURLsWhenReady([URL(fileURLWithPath: dir + "/a.mkv")])
p.addToPlaylist(paths: ["/b.mkv"])
AppDelegate.shared.isTerminating = true
Utility.answer()
p.mpv.drain()
said["quit"] = [names(p).joined(separator: ","), "\\(p.info.state == .idle)"]
AppDelegate.shared.isTerminating = false
Utility.slowVolume = false

// Clear Playlist while a file waits for the stop is for the list that is going anyway
p = PlayerCore()
p.openURL(URL(fileURLWithPath: "/old.mkv"))
p.mpv.drain()
p.info.state = .stopping
p.openURLs(["a", "b"].map { URL(fileURLWithPath: dir + "/\\($0).mkv") })
p.clearPlaylist()
p.idleActiveChanged()
p.mpv.drain()
said["clearBehindStop"] = names(p)
Utility.slowVolume = true  // as the scenarios around these leave it

// stopped while a volume answers: what was added for that file does not follow the next one
p = PlayerCore()
p.openURL(a)
p.addToPlaylist(paths: ["/b.mkv"])
p.stop()
p.openURL(URL(fileURLWithPath: "/z.mkv"))
Utility.answer()
p.mpv.drain()
said["stoppedWaiting"] = names(p)

// the loading window takes over while another file waits for its volume: that file is still wanted
p = PlayerCore()
p.info.state = .stopping
p.openURL(URL(string: "https://example.com/v.mkv")!)
p.openURL(a)
p.idleActiveChanged()
Utility.answer()
p.mpv.drain()
said["waitingBehindNetwork"] = names(p)

// an index past the end of the list on screen is for the list on its way
p = PlayerCore()
p.openURL(a)
#if canImport(JavaScriptCore)
let placed = PlaylistApi(p).add(JSValue(object: "/b.mkv", in: js), JSValue(int32: 5, in: js)) as! Bool
#else
let placed = true
p.addToPlaylist(paths: ["/b.mkv"], at: 5)
#endif
Utility.answer()
p.mpv.drain()
said["index"] = [placed] + names(p) as [Any]

// a volume answers while the player is stopping, or has to make way for the loading window: what was added stays
for (key, file, state) in [("answeredStopping", a, PlayerState.stopping),
                           ("answeredPlaylist", URL(fileURLWithPath: "/l.m3u"), PlayerState.playing)] {
  p = PlayerCore()
  p.openURL(file)
  p.addToPlaylist(paths: ["/b.mkv"])
  p.info.state = state
  Utility.answer()
  p.idleActiveChanged()
  p.mpv.drain()
  said[key] = names(p)
}
Utility.slowVolume = false

// another file replaces one that waits for the stop: what was added for the first goes with it
p = PlayerCore()
p.info.state = .stopping
p.openURL(a)
p.addToPlaylist(paths: ["/b.mkv"])
p.openURL(URL(fileURLWithPath: "/z.mkv"))
p.idleActiveChanged()
p.mpv.drain()
said["replacedStopping"] = names(p)

// the options of a link reach the entries of the playlist it names, and only those
PlayerCore.lastActive = PlayerCore()
p = PlayerCore.lastActive
AppDelegate.shared.link("iina://open?url=/l.m3u&mpv_start=5&mpv_sub-font=A,%20b")
p.mpv.drain()
said["entry"] = p.mpv.playEntry(of: "/l.m3u")
said["otherEntry"] = p.mpv.playEntry(of: "/other.m3u")
said["notAnEntry"] = p.mpv.playEntry(of: nil)
p.info.playlist = ["x"]
AppDelegate.shared.link("iina://open?url=file:///m.m3u&enqueue=1&mpv_start=9")
said["queuedEntry"] = p.mpv.playEntry(of: "/m.m3u")
p.appendToPlaylist("file:///m.m3u")
p.mpv.drain()
said["queuedAgain"] = p.mpv.playEntry(of: "/m.m3u")
p.info.state = .playing
p.openURL(URL(fileURLWithPath: "/l.m3u"))
p.idleActiveChanged()
p.mpv.drain()
said["reopened"] = p.mpv.playEntry(of: "/l.m3u")

// a number that a resume file brings back is not one of this player's
p = PlayerCore()
p.info.state = .playing
p.appendToPlaylist("/two.m3u", options: [("start", "1")])
p.mpv.added.append(("/old.m3u", "term-playing-msg=iina-request-other:7"))
said["stale"] = p.mpv.playChild(of: "/old.m3u", id: p.mpv.expand("/old.m3u")[0])["start"] ?? "none"

// two copies of one list, and a third without options, each keep their own, also when an earlier one plays last
p = PlayerCore()
p.info.state = .playing
p.appendToPlaylist("/two.m3u", options: [("start", "1")])
p.appendToPlaylist("/two.m3u", options: [("start", "2")])
p.appendToPlaylist("/two.m3u")
let kids = (0..<3).map { p.mpv.expand("/two.m3u", copy: $0) }
said["copies"] = [kids[1][0], kids[2][0], kids[0][1]].map { p.mpv.playChild(of: "/two.m3u", id: $0)["start"] ?? "none" }

// B10: AppKit never delivered the command line's files, and much later the Finder opens one of them
PlayerCore.opened = []
AppDelegate.shared.shouldIgnoreOpenFile = true
AppDelegate.shared.commandLineStatus.filenames = [a.path]
AppDelegate.shared.launched()
RunLoop.main.run(until: Date().addingTimeInterval(1.3))
AppDelegate.shared.deliver([a.path])
said["later"] = PlayerCore.opened.map { ($0 as NSString).lastPathComponent }

// B19
var line = CommandLineStatus()
line.parseArguments(["--mpv-x=", "--mpv-y", "--mpv-z=1=2", "--"])
said["args"] = line.mpvArguments.map { [$0.0, $0.1] }

// N8
let before = RemoteCommandController.useSystemMediaControl
Preference.mediaKeys = false
said["media"] = [before, RemoteCommandController.useSystemMediaControl]

// B21: the new file has a zoom of its own, or still the one we sent
for (name, current) in [("savedZoom", 0.5), ("ownZoom", 1.0)] {
  let z = Zoom()
  z.sentZooms.append(0)
  z.sentZooms.append(1)
  // the pan is ours across, and saved for the new file down
  z.placement.pan = CGPoint(x: 0.2, y: 0.2)
  z.mainWindow.player.mpv.values = ["video-zoom": current, "video-pan-x": 0.2, "video-pan-y": -0.1]
  z.reset()
  said[name] = [z.undone, z.released]
  if name == "savedZoom" {
    said["savedPan"] = z.mainWindow.player.mpv.sent
    // a pinch write that was still queued lands now, over the zoom the file saved
    z.isOwn = false
    z.mainWindow.player.mpv.values["video-zoom"] = 1
    z.mainWindow.player.mpv.waiting.forEach { $0() }
    said["lateWrite"] = z.mainWindow.player.mpv.sent["video-zoom"] ?? "kept"
  }
}
${scenarios}print(String(data: try! JSONSerialization.data(withJSONObject: said), encoding: .utf8)!)
`;

function behaviour() {
  if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, program);
  if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) return skip("player behaviour", "no swiftc");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "player-fixes-"));
  process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
  const media = path.join(work, "media");
  fs.mkdirSync(path.join(media, "sub"), { recursive: true });
  fs.writeFileSync(path.join(media, "a.mkv"), "");
  fs.writeFileSync(path.join(work, "main.swift"), program);
  const built = spawnSync("/usr/bin/xcrun",
    ["swiftc", "-suppress-warnings", "-swift-version", "5", "-o", path.join(work, "run"), path.join(work, "main.swift")],
    { encoding: "utf8" });
  ok("the player functions compile", built.status === 0, (built.stderr || "").slice(0, 1500));
  if (built.status !== 0) return;
  const ran = spawnSync(path.join(work, "run"), [media], { encoding: "utf8", timeout: 30000 });
  ok("the player functions run to their end", ran.status === 0, (ran.stderr || "").slice(0, 600));
  if (ran.status !== 0) return;
  const said = JSON.parse(ran.stdout);
  const got = JSON.parse(ran.stdout.trim().split("\n").pop());
  check("a player that still waits for its file is not taken for a new window", got.reused, [1]);
  check("an open that completes during Quit does nothing", got.quit, ["", "true"]);
  check("Clear Playlist does not empty the playlist of the file that follows", got.clearBehindStop, ["a.mkv", "b.mkv"]);
  check("B12: what is added right after opening follows the file", said.append, ["a.mkv", "b.mkv", "c.mkv"]);
  check("B12: and so does what is added while the file waits for a stop", said.afterStop, ["a.mkv", "b.mkv"]);
  check("B7: the window is not closed when a file is waiting", said.closed, 0);
  check("R1: a player that goes idle shrinks the drawables its layer keeps", said.drawables, [1, 100, 100, 100, 100]);
  check("HUNT-5: closing in full screen does not open the next file in it, unless one is waiting", said.fullscreen, [true, true, false, false, true]);
  check("B11: a link sets no option on the player", [said.global, said.queuedGlobal], [0, 0]);
  check("B11: its options go with its file, each value with its length", said.fileOptions,
    "start=%3%300,sub-font=%4%A, b,term-playing-msg=%16%iina-request-T:0");
  check("B11: also when it is added to the playlist", said.queuedOptions, "start=%1%5,term-playing-msg=%16%iina-request-T:1");
  check("B20: a linked folder is not listed on the main thread", said.listedAtOnce, false);
  check("B20: and its files are opened once listed", said.listed, ["a.mkv"]);
  check("B10: the files of the command line are not opened again", said.delivered, ["/next.mkv"]);
  check("B10: and the next file is not swallowed when they never arrive", said.notDelivered, ["/next.mkv"]);
  check("B10: nor is one of the command line's own files, opened later", said.later, ["a.mkv"]);
  check("stop, then a network address: the player window goes, and the new file is loaded and not stopped", said.network, [1, 1, 0]);
  check("stop, then a local file: it opens in the window there is", said.local, 0);
  check("B12: what is added while a folder is listed follows its files", said.folder, [true, "a.mkv", "b.mkv", "c.mkv"]);
  check("B12: and what is added while a volume answers follows the file", said.remote, ["a.mkv", "b.mkv", "c.mkv"]);
  check("B12: an empty folder leaves what was added on the playlist there is", said.emptyFolder, ["a.mkv", "b.mkv"]);
  check("B12: a link queued behind a file that never comes is played by an idle player", said.behindNothing,
    [true, "c.mkv", "d.mkv"]);
  check("B11: a playlist added again without options has none", said.queuedAgain, {});
  check("B12: what was added for a replaced file goes with it", said.replaced, ["z.mkv"]);
  check("B12: a volume that never answers does not hold edits back for good", said.neverAnswered, ["a.mkv", "b.mkv"]);
  check("B12: Clear Playlist while a volume answers clears the list on screen, and the opened files stay",
    said.clearWaiting, [[], ["a.mkv", "b.mkv", "c.mkv"]]);
  check("B12: what was added for a file that was stopped while waiting goes with it", said.stoppedWaiting, ["z.mkv"]);
  check("stop, then a network address: a file still waiting for its volume is still opened",
    said.waitingBehindNetwork, ["a.mkv"]);
  check("B12: an index past the list on screen is taken for the list on its way", said.index, [true, "a.mkv", "b.mkv"]);
  check("B12: a volume answering while the player stops keeps what was added", said.answeredStopping, ["a.mkv", "b.mkv"]);
  check("B12: and so does a playlist that waits for the loading window", said.answeredPlaylist, ["l.m3u", "b.mkv"]);
  check("B12: what was added for a file replaced while waiting for the stop goes with it", said.replacedStopping, ["z.mkv"]);
  check("B11: a linked playlist's entries get its options", Object.entries(said.entry).sort(),
    [["start", "5"], ["sub-font", "A, b"]]);
  check("B11: and only its entries", [said.otherEntry, said.notAnEntry], [{}, {}]);
  check("B11: also a playlist that was added to the playlist", said.queuedEntry, { start: "9" });
  check("B11: opened again without them, it has none", said.reopened, {});
  check("B11: a number saved by another run is ignored", said.stale, "none");
  check("B11: each copy of a list keeps its own options", said.copies, ["2", "none", "1"]);
  check("B19: an empty value stays empty", said.args, [["x", ""], ["y", "yes"], ["z", "1=2"]]);
  check("N8: the media control setting is read when it is used", said.media, [true, false]);
  check("B21: a zoom saved for the new file is left alone", said.savedZoom, [false, true]);
  check("B21: a pinch write that lands late does not stay over the saved zoom", said.lateWrite, "0.5");
  check("B21: our own zoom is still taken back", said.ownZoom, [true, true]);
  check("B21: beside a saved zoom, the pan that is still ours goes back and a saved one stays", said.savedPan, { "video-pan-x": "0.0" });
  check("opening a file ends crop mode without resuming", said.crop, [false]);
  check("a file waiting for its volume is opened after the previous one ends", said.endedWhileWaiting, [1, "b.mkv"]);
  check("and after the closed one's background task ends late, which still stops it", said.lateTask, [1, "b.mkv"]);
  check("closing a playing window still cancels a waiting file", said.userClosed, ["a.mkv"]);
  check("even once that one has ended", said.userClosedIdle, ["a.mkv"]);
  ok("the close button and Close in the menu do that, in both windows",
    /cancelWaitingOpen\(\)/.test(decl(read("PlayerWindowController.swift"), "func windowShouldClose(")) &&
    /cancelWaitingOpen\(\)\s*close\(\)/.test(decl(read("MiniPlayerWindowController.swift"), "@objc func closeBtnAction(")) &&
    read("MiniPlayerWindowController.swift").includes("closeButton.action = #selector(closeBtnAction(_:))"));
  check("a queued close leaves a file that is already loading", said.queuedClose, [true, true]);
  check("a file waiting for the stop is not opened during Quit", said.quitPending, 0);
  check("mpv gets the address with its password", said.password, "http://u:secret@host/x.mkv");
  check("and the log gets it without", said.logged, [true, 0]);
  check("nor do the Now Playing, history and external track lines hold it", said.otherLogs, [7, 0]);
  check("a local file closes the Open URL window of its own player only", said.staleDialog, [1, 0]);
  ok("Stop from the menu, the media keys or a plugin cancels a waiting file too",
    [["MainMenuActions.swift", "player.stop()"], ["AppDelegate.swift", "PlayerCore.lastActive.stop()"], ["JavascriptAPICore.swift", "player!.stop()"]]
      .every(([file, stop]) => read(file).split(stop).slice(0, -1).every((before) => /cancelWaitingOpen\(\)\s*$/.test(before))));
  check("a failed load is shown in the Open URL window that waits for it", said.ownFailure, [1, 0]);
  check("and as an alert when that window is loading for another player", said.otherFailure, [0, 1]);
}
behaviour();

/** Compiles one program and returns the object it prints last, or null with a failed check. */
function runSwift(name, code, args = []) {
  if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) return skip(name, "no swiftc"), null;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "player-fixes-"));
  process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
  fs.writeFileSync(path.join(work, "main.swift"), code);
  const built = spawnSync("/usr/bin/xcrun",
    ["swiftc", "-suppress-warnings", "-swift-version", "5", "-o", path.join(work, "run"), path.join(work, "main.swift")],
    { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 900));
  if (built.status !== 0) return null;
  const ran = spawnSync(path.join(work, "run"), [work, ...args], { encoding: "utf8", timeout: 30000 });
  ok(name + ": runs to its end", ran.status === 0, (ran.stderr || "").slice(0, 600));
  return ran.status === 0 ? JSON.parse(ran.stdout.trim().split("\n").pop()) : null;
}

// A screenshot that is only copied is deleted from the app's cache, and from nowhere else
{
  const got = runSwift("screenshot cleanup", `import Foundation
struct Preference {
  enum Key { case screenshotSaveToFile, screenshotCopyToClipboard, screenshotShowPreview }
  static var preview = false
  static func bool(for key: Key) -> Bool { key == .screenshotCopyToClipboard || (key == .screenshotShowPreview && preview) }
}
struct MPVOption { struct Screenshot { static let screenshotDir = "screenshot-dir" } }
struct Utility {
  static let screenshotCacheURL = URL(fileURLWithPath: CommandLine.arguments[1] + "/cache")
${decl(utility, "static func getLatestScreenshot(")}
}
extension URL {
${decl(extensions, "var creationDate: Date?")}
}
final class NSPasteboard {
  static let general = NSPasteboard()
  func clearContents() {}
  func writeObjects(_ objects: [Any]) {}
}
extension NSSize { func shrink(toSize: NSSize) -> NSSize { self } }
struct Image { var size = NSSize() }
final class ScreenshotOSDView {
  let view = 0
  func setImage(_ image: Image, size: NSSize, fileURL: URL?) {}
}
enum OSD { case screenshot }
final class MPVController {
  var folder = ""
  func getString(_ name: String) -> String? { folder }
}
final class PlayerCore {
  let mpv = MPVController()
  var readable = true
  func createImage(_ url: URL) -> Image? { readable ? Image() : nil }
  func log(_ message: String, level: Level = .verbose) {}
  func sendOSD(_ message: OSD, forcedTimeout: Double = 0, accessoryView: Int? = nil, context: Any? = nil) {}
${decl(core, "func screenshotCallback()")}
}
enum Level { case verbose }
var said: [String: Bool] = [:]
for (name, folder) in [("cache", Utility.screenshotCacheURL.path), ("own", CommandLine.arguments[1] + "/own")] {
  for (branch, readable, preview) in [("unreadable", false, false), ("plain", true, false), ("preview", true, true)] {
    try! FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    let file = folder + "/shot.png"
    FileManager.default.createFile(atPath: file, contents: nil)
    Preference.preview = preview
    let player = PlayerCore()
    player.mpv.folder = folder
    player.readable = readable
    player.screenshotCallback()
    RunLoop.main.run(until: Date().addingTimeInterval(0.1))
    said[name + " " + branch] = FileManager.default.fileExists(atPath: file)
  }
}
print(String(data: try! JSONSerialization.data(withJSONObject: said), encoding: .utf8)!)
`);
  if (got) {
    check("the cache copy of a screenshot is removed", [got["cache unreadable"], got["cache plain"], got["cache preview"]],
      [false, false, false]);
    check("a file in a folder set by the user's options stays", [got["own unreadable"], got["own plain"], got["own preview"]],
      [true, true, true]);
  }
}

// Sleep prevention follows all the players that play, and music mode
{
  const got = runSwift("sleep prevention", `import Foundation
struct Logger {
  enum Level { case verbose }
  static func log(_ message: String, level: Level) {}
}
struct Preference {
  enum Key { case preventScreenSaver, allowScreenSaverForAudio }
  static func bool(for key: Key) -> Bool { true }
}
var activity = "none"
final class ProcessInfo {
  enum ActivityOptions { case idleSystemSleepDisabled, idleDisplaySleepDisabled }
  static let processInfo = ProcessInfo()
  func beginActivity(options: ActivityOptions, reason: String) -> NSObjectProtocol {
    activity = options == .idleDisplaySleepDisabled ? "display" : "system"
    return NSObject()
  }
  func endActivity(_ token: NSObjectProtocol) { activity = "none" }
}
enum PlayerState { case playing, paused }
enum IsAudio { case isAudio, notAudio }
final class PlayerCore {
  static var nonIdle: [PlayerCore] = []
  final class Info { var state = PlayerState.playing; var isAudio = IsAudio.notAudio }
  let info = Info()
${core.includes("var isInMiniPlayer = false {") ? decl(core, "var isInMiniPlayer = false") : "  var isInMiniPlayer = false"}
}
enum JavascriptAPIGlobalController { static var nonIdle: [PlayerCore] = [] }
${sleep}
var said: [String] = []
let music = PlayerCore(), video = PlayerCore()
music.info.isAudio = .isAudio
PlayerCore.nonIdle = [music]
SleepPreventer.updateSleepPrevention()
said.append(activity)
PlayerCore.nonIdle = [music, video]
SleepPreventer.updateSleepPrevention()
said.append(activity)
video.isInMiniPlayer = true
said.append(activity)
video.isInMiniPlayer = false
said.append(activity)
music.info.state = .paused
video.info.state = .paused
SleepPreventer.updateSleepPrevention()
said.append(activity)
print(String(data: try! JSONSerialization.data(withJSONObject: ["said": said]), encoding: .utf8)!)
`);
  if (got) check("audio, then a video, then music mode and back, then paused", got.said,
    ["system", "display", "system", "display", "none"]);
}

// Sorting keeps each entry, and with it the options it was added with
{
  const source = `
final class Item: Hashable {
  let filename: String, options: String
  var isPlaying = false
  init(_ name: String, _ options: String = "") { filename = name; self.options = options }
  static func == (a: Item, b: Item) -> Bool { a === b }
  func hash(into h: inout Hasher) { h.combine(ObjectIdentifier(self)) }
}
typealias MPVPlaylistItem = Item
enum MPVCommand { case playlistClear }
final class MPV {
  var list: [Item] = []
  func command(_ c: MPVCommand) { list = list.filter { $0.isPlaying } }
  func playlistAppend(_ path: String) { list.append(Item(path)) }
  func playlistInsert(_ path: String, index: Int) { list.insert(Item(path), at: index) }
  // mpv's playlist-move: the entry takes the place of the one at the second index
  func playlistMove(_ from: Int, to: Int) {
    let moved = list.remove(at: from)
    list.insert(moved, at: from < to ? to - 1 : to)
  }
}
final class Info { var playlist: [Item] = []; var isShuffled = true }
extension Notification.Name { static let iinaPlaylistChanged = Notification.Name("p") }
final class Player {
  let mpv = MPV(), info = Info()
  func postNotification(_ n: Notification.Name) {}
${decl(core, "func playlistReorder(")}
}
import Foundation
let items = [Item("a"), Item("b", "start=5"), Item("c"), Item("d", "sub-font=x")]
items[2].isPlaying = true
let p = Player()
p.mpv.list = items
p.info.playlist = items
p.playlistReorder(newPlaylist: [items[3], items[2], items[0], items[1]])
print(p.mpv.list.map { $0.filename + ":" + $0.options }.joined(separator: " "))
`;
  if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) skip("playlist sort", "no swiftc");
  else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "playlist-sort-"));
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "main.swift"), source);
    const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-swift-version", "5", "-o",
      path.join(dir, "run"), path.join(dir, "main.swift")], { encoding: "utf8" });
    ok("playlist sort compiles", built.status === 0, (built.stderr || "").slice(0, 600));
    if (built.status === 0) check("a sorted playlist keeps the options of its entries",
      spawnSync(path.join(dir, "run"), [], { encoding: "utf8" }).stdout.trim(), "d:sub-font=x c: a: b:start=5");
  }
}

/** Compiles one program and returns what it prints, or null with a failed check. */
function run(name, source) {
  if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) return skip(name, "no swiftc"), null;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "player-fixes-"));
  process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
  // The name is also the defaults domain of a program that writes settings.
  const binary = path.join(work, "iina-test-" + path.basename(work));
  fs.writeFileSync(path.join(work, "main.swift"), source);
  const built = spawnSync("/usr/bin/xcrun",
    ["swiftc", "-suppress-warnings", "-swift-version", "5", "-o", binary, path.join(work, "main.swift")],
    { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 1500));
  if (built.status !== 0) return null;
  const ran = spawnSync(binary, [], { encoding: "utf8", timeout: 30000 });
  ok(name + ": runs to its end", ran.status === 0, (ran.stderr || "").slice(0, 600));
  return ran.status === 0 ? JSON.parse(ran.stdout) : null;
}

/** From `from` up to `to`, both of which must be there. */
function between(text, from, to) {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  ok("the sources still have " + from.trim(), start >= 0 && end >= 0);
  return text.slice(start, end);
}

const EMIT = `print(String(data: try! JSONSerialization.data(withJSONObject: said), encoding: .utf8)!)`;

// B15: the window's mode decides, not the setting. Neither windows nor screens are real here.
{
  const said = run("legacy full screen", `import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif
struct Preference {
  enum Key { case useLegacyFullScreen, blackOutMonitor }
  static var legacy = false
  static var black = false
  static func bool(for key: Key) -> Bool { key == .useLegacyFullScreen ? legacy : black }
}
struct Logger {
  enum Level { case verbose }
  static func log(_ message: String, level: Level, subsystem: Int) {}
}
final class NSScreen {
  static var main: NSScreen? = NSScreen()
  static func logAll(subsystem: Int) {}
  static func log(_ message: String, _ screen: NSScreen?, details: Bool, subsystem: Int) {}
  let frame = NSRect(x: 0, y: 0, width: 100, height: 100)
  struct Insets { var top = CGFloat(10) }
  let safeAreaInsets = Insets()
}
final class NSWindow {
  static var up: Set<ObjectIdentifier> = []
  enum Level { case mainMenu }
  enum Backing { case buffered }
  struct StyleMask: OptionSet { let rawValue: Int; static let titled = StyleMask(rawValue: 1) }
  struct Color { static let black = Color() }
  enum ButtonType { case documentIconButton }
  var styleMask = StyleMask.titled
  var backgroundColor = Color()
  var level = Level.mainMenu
  var screen: NSScreen?
  var title = "", representedURL: URL?, representedFile: String?
  init(contentRect: NSRect = .zero, styleMask: StyleMask = [], backing: Backing = .buffered, defer: Bool = false,
       screen: NSScreen? = nil) {}
  func setFrame(_ frame: NSRect, display: Bool, animate: Bool = false) {}
  func orderFront(_ sender: Any?) { NSWindow.up.insert(ObjectIdentifier(self)) }
  func orderOut(_ sender: Any?) { NSWindow.up.remove(ObjectIdentifier(self)) }
  func setTitleWithRepresentedFilename(_ path: String) { representedFile = path }
  func standardWindowButton(_ type: ButtonType) -> Int? { nil }
}
enum FullScreenState: Equatable {
  case windowed
  case fullscreen(legacy: Bool, priorWindowedFrame: NSRect)
  var isFullscreen: Bool { if case .fullscreen = self { return true }; return false }
}
let native = FullScreenState.fullscreen(legacy: false, priorWindowedFrame: .zero)
let borderless = FullScreenState.fullscreen(legacy: true, priorWindowedFrame: .zero)

final class Info {
  var isNetworkResource = false, isRemoteFile = false
  var currentURL: URL? = URL(fileURLWithPath: "/a.mkv")
}
final class Player { let info = Info(); func getMediaTitle() -> String { "" } }
final class Buttons { func add(_ button: Int, _ state: () -> Visibility) {} }
enum Visibility { case auto, alwaysShown }
final class TitleBar { func updateTitle() {} }
struct DisplayController { static let shared = DisplayController(); func addNewDisplays() {} }

final class Main {
  let window: NSWindow? = NSWindow()
  var cameraHousingWindow: NSWindow?
  var fsState = FullScreenState.windowed
  let player = Player(), fadeableViews = Buttons(), subsystem = 0
  let titleBarView: TitleBar? = TitleBar()
  var framed = 0
  var cachedScreens: [Int] = []
  let screens: [Int] = []
  func log(_ message: String) {}
  func removeBlackWindow() {}
  var framedBeforeBlackOut = -1
  func blackOutOtherMonitors() { framedBeforeBlackOut = framed }
${decl(main, "override func updateTitle()").replace("override ", "")}
${decl(main, "private func setWindowFrameForLegacyFullScreen(").replace("private func setWindowFrameForLegacyFullScreen", "func housing")}
  func setWindowFrameForLegacyFullScreen() { framed += 1 }
  func screensChanged() {
    let window = self.window!
${between(main, "      guard screensChanged else { return }", "\n    }\n").replace("guard screensChanged else { return }", "")}
  }
}

final class Switching {
  struct Window { var fsState: FullScreenState; var toggled = 0; mutating func toggleWindowFullScreen() { toggled += 1 } }
  var mainWindow: Window
  init(_ state: FullScreenState) { mainWindow = Window(fsState: state) }
  func leave() {
${between(core, "    // The call to orderOut handles being in full screen", "    mainWindow.videoZoom.reset()\n    // The video view is about to move")}
  }
}

var said: [String: Any] = [:]
// the setting says one thing and the window is in the other
said["toMiniPlayer"] = [(true, native), (false, borderless)].map { setting, state -> Int in
  Preference.legacy = setting
  let s = Switching(state)
  s.leave()
  return s.mainWindow.toggled
}
do {
  Preference.black = true
  let m = Main()
  m.fsState = borderless
  m.screensChanged()
  said["blackOut"] = m.framedBeforeBlackOut
  Preference.black = false
}
said["screenChange"] = [(true, native), (false, borderless)].map { setting, state -> Int in
  Preference.legacy = setting
  let m = Main()
  m.fsState = state
  m.screensChanged()
  return m.framed
}
said["title"] = [(true, NSWindow.StyleMask.titled), (false, [])].map { setting, mask -> [String] in
  Preference.legacy = setting
  let m = Main()
  m.window!.styleMask = mask
  m.updateTitle()
  return [m.window!.representedFile ?? "-", m.window!.title]
}
let m = Main()
m.housing()
m.housing()
said["strips"] = NSWindow.up.count
${EMIT}
`);
  if (said) {
    check("B15: music mode leaves legacy full screen by the window's state", said.toMiniPlayer, [0, 1]);
    check("B15: a screen change moves only a window that is in legacy full screen", said.screenChange, [0, 1]);
    check("UI5-3: the other screens are blacked out once the window has moved", said.blackOut, 1);
    check("B15: the title follows the window's style mask, not the setting", said.title, [["/a.mkv", ""], ["-", "a.mkv"]]);
    check("B15: the strip over the camera housing is replaced, not piled up", said.strips, 1);
  }
}

// B18: saving the position tells History to read it again.
{
  const said = run("saved position", `import Foundation
struct Logger { enum Level { case verbose } }
struct MPVOption { struct WatchLater { static let savePositionOnQuit = "save" } }
enum MPVCommand { case writeWatchLaterConfig }
var events: [String] = []
struct Mpv {
  func getFlag(_ name: String) -> Bool { true }
  func command(_ command: MPVCommand, level: Logger.Level) { events.append("written") }
}
struct State { var active = true }
struct Seconds { let second: Double }
final class Info {
  var state = State()
  var currentURL: URL? = URL(fileURLWithPath: "/films/a.mkv")
  var videoDuration: Seconds?, videoPosition: Seconds?
  func setCachedVideoDurationAndProgress(_ path: String, _ value: (duration: Double?, progress: Double?)) {}
}
final class HistoryController {
  static let shared = HistoryController()
  func refreshProgress(_ url: URL, _ ignorePath: Bool) { events.append("read " + url.lastPathComponent) }
}
final class Player {
  let mpv = Mpv(), info = Info(), ignorePathInWatchLaterConfig = false
  func log(_ message: String) {}
  func syncPositionIfNeeded() {}
${decl(core, "func savePlaybackPosition(")}
}
Player().savePlaybackPosition()
let said = events
${EMIT}
`);
  if (said) check("B18: History reads the progress after mpv has written it", said, ["written", "read a.mkv"]);
}

// N8: the app observes the media control setting, through defaults kept in memory.
if (process.platform !== "darwin") {
  skip("media control setting", "needs key-value observing");
} else {
  const observed = between(app, "  private let observedPrefKeys", "\n");
  const said = run("media control setting", `import Foundation
${sources.memoryDefaults}
struct SleepPreventer { static func updateSleepPrevention() {} }
struct Preference {
  enum Key: String { case logLevel, thumbnailWidth, useMediaKeys, preventScreenSaver, allowScreenSaverForAudio }
  static func bool(for key: Key) -> Bool { UserDefaults.standard.bool(forKey: key.rawValue) }
}
struct Logger { enum Level: Int { case debug; static var preferred = Level.debug } }
struct ThumbnailCache { static func clearThumbnailCache() {} }
extension Comparable { func clamped(to range: ClosedRange<Self>) -> Self { min(max(self, range.lowerBound), range.upperBound) } }
final class RemoteCommandController {
  static let shared = RemoteCommandController()
  ${(app.match(/static var useSystemMediaControl[^\n]*/) || [""])[0]}
  func disable() {}
}
struct MPNowPlayingInfoCenter {
  enum State { case stopped }
  final class Center { var nowPlayingInfo: [String: Any]?; var playbackState = State.stopped }
  static let center = Center()
  static func \`default\`() -> Center { center }
}
struct Active { var active = true }
final class PlayerCore { static let lastActive = PlayerCore(); struct Info { let state = Active() }; let info = Info() }
final class NowPlayingInfoManager {
  static let shared = NowPlayingInfoManager()
  var isActive = false
  var url: URL?
  func discardArtwork(_ url: URL) {}
  func log(_ message: String) {}
${between(nowPlaying, "  func updateInfo(withTitle", "    guard let currentURL = player.info.currentURL")}
    isActive = true
  }
}
final class Delegate: NSObject {
${observed}
${decl(app, "override func observeValue(")}
  func observe() {
${decl(app, "observedPrefKeys.forEach {")}
  }
}
let delegate = Delegate()
delegate.observe()
var said: [Bool] = []
for on in [true, false, true] {
  UserDefaults.standard.set(on, forKey: "useMediaKeys")
  RunLoop.main.run(until: Date().addingTimeInterval(0.1))
  said.append(NowPlayingInfoManager.shared.isActive)
}
${EMIT}
`);
  if (said) check("N8: a change of the media control setting starts and ends the session at once", said, [true, false, true]);
}

finish("PLAYER FIX CHECKS");
