"use strict";

// Opening files, adding to the playlist and what goes with it. The functions are lifted out of the sources as they
// are and compiled next to stand-ins for what they call: the mpv here queues asynchronous commands and runs
// synchronous ones at once, which is the order the real one gives them.
//
//   node test/player-fixes.test.js
//   IINA_SOURCE_REF=HEAD node test/player-fixes.test.js   (the sources before the fixes)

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

/** A declaration from its signature to its closing brace. Empty when it is not there, which fails to compile. */
function decl(text, signature) {
  const start = text.indexOf(signature);
  const body = start < 0 ? null : src.functionBody(text, signature);
  if (body) return text.slice(start, text.indexOf(body, start) + body.length);
  ok("the sources still have " + signature, false);
  return "";
}

const program = `import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

${read("PlayerState.swift")}

struct Logger {
  enum Level { case verbose, debug, warning, error }
  static func log(_ message: String, level: Level = .debug) {}
}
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
  static func whenVolumesRespond(to paths: [String], then body: @escaping () -> Void) { body() }
  static func whenVolumesRespond(to urls: [URL], then body: @escaping () -> Void) { body() }
  static func showAlert(_ key: String) {}
}
struct MPVOption {
  struct PlaybackControl { static let pause = "pause" }
  struct Window { static let forceWindow = "force-window", fullscreen = "fullscreen" }
}
enum MPVCommand { case loadfile }
struct AppData { static let safeMPVOptions: Set<String> = ["start", "sub-font"] }

final class MPVController {
  struct UserData { static let playlistAppend: UInt64 = 1 }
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
  }
  func command(_ command: MPVCommand, args: [String], level: Logger.Level = .debug) { load(args) }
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
  func getFlag(_ name: String) -> Bool { false }
  func setFlag(_ name: String, _ value: Bool, level: Logger.Level = .debug) {}
  func setString(_ name: String, _ value: String, level: Logger.Level = .debug) {
    if name != MPVOption.Window.forceWindow { global[name] = value }
  }
  func setStringAsync(_ name: String, _ value: String, level: Logger.Level = .debug) {}
}

final class Window {
  var isVisible = true
  var closed = 0
  func close() { closed += 1 }
}
final class Controller {
  var window: Window? = Window()
  var pendingShow = false
  func close() { window?.close() }
  func enterPIP() {}
  func showLoadingScreen(playerCore: PlayerCore) {}
  func failedToLoadURL() {}
}
final class PlaybackInfo {
  var state = PlayerState.idle
  @Atomic var playlist: [String] = []
  var shouldAutoLoadFiles = false, hdrEnabled = false, isNetworkResource = false, isRemoteFile = false
  var isShuffled = false, thumbnailsReady = false, justOpenedFile = false
  var currentURL: URL?
  var mpvMd5 = ""
  var audioTracks: [Int] = [], chapters: [Int] = [], subTracks: [Int] = [], videoTracks: [Int] = [], thumbnails: [Int] = []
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
  var pendingOptions: String?
  var pendingAppends: ArraySlice<URL> = []
  var appendsInFlight = 0
  var editsAfterAppends: [() -> Void] = []
  var editsForPendingOpen: [() -> Void] = []
  var isClearPending = false
  @Atomic var backgroundQueueTicket = 0
  init() { mpv.player = self }
  func log(_ message: String, level: Logger.Level = .debug) {}
  func postNotification(_ name: Notification.Name) {}
  func sendOSD(_ message: OSD) {}
  func setLoopMode(_ mode: Preference.DefaultRepeatMode) {}
  func addShufflePlaylistHook() {}

${[
  "private func open(_ url: URL?",
  "func openURLs(_ urls: [URL], shouldAutoLoad",
  "private func ifStillWanted(",
  "func openURL(_ url: URL",
  "func openURLsWhenReady(",
  "func openURLString(",
  "private func openMainWindow(",
  "func afterPendingAppends(",
  "private func sendPendingAppends(",
  "func playlistAppendFinished(",
  "func addToPlaylist(",
  "func appendToPlaylist(",
  "func idleActiveChanged(",
].map((signature) => decl(core, signature)).join("\n")}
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
}
extension PlayerCore {
  static var opened: [String] = []
  static func openURLs(_ urls: [URL]) -> Int? { opened += urls.map(\\.path); return urls.count }
}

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
  if name == "savedZoom" { said["savedPan"] = z.mainWindow.player.mpv.sent }
}
print(String(data: try! JSONSerialization.data(withJSONObject: said), encoding: .utf8)!)
`;

function behaviour() {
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
  check("B12: what is added right after opening follows the file", said.append, ["a.mkv", "b.mkv", "c.mkv"]);
  check("B12: and so does what is added while the file waits for a stop", said.afterStop, ["a.mkv", "b.mkv"]);
  check("B7: the window is not closed when a file is waiting", said.closed, 0);
  check("B11: a link sets no option on the player", [said.global, said.queuedGlobal], [0, 0]);
  check("B11: its options go with its file, each value with its length", said.fileOptions, "start=%3%300,sub-font=%4%A, b");
  check("B11: also when it is added to the playlist", said.queuedOptions, "start=%1%5");
  check("B20: a linked folder is not listed on the main thread", said.listedAtOnce, false);
  check("B20: and its files are opened once listed", said.listed, ["a.mkv"]);
  check("B10: the files of the command line are not opened again", said.delivered, ["/next.mkv"]);
  check("B10: and the next file is not swallowed when they never arrive", said.notDelivered, ["/next.mkv"]);
  check("B19: an empty value stays empty", said.args, [["x", ""], ["y", "yes"], ["z", "1=2"]]);
  check("N8: the media control setting is read when it is used", said.media, [true, false]);
  check("B21: a zoom saved for the new file is left alone", said.savedZoom, [false, true]);
  check("B21: our own zoom is still taken back", said.ownZoom, [true, true]);
  check("B21: beside a saved zoom, the pan that is still ours goes back and a saved one stays", said.savedPan, { "video-pan-x": "0.0" });
}
behaviour();

// What needs AppKit is read in the sources.
const body = (text, signature) => src.functionBody(text, signature) || "";
ok("B15: music mode leaves legacy full screen by the window's state",
  /case \.fullscreen\(legacy: true, _\) = mainWindow\.fsState/.test(body(core, "func switchToMiniPlayer(")));
ok("B15: a screen change moves only a window that is in legacy full screen",
  /guard case \.fullscreen\(legacy: true, _\) = fsState else \{ return \}/.test(main));
ok("B15: the title follows the window's style mask, not the setting",
  /styleMask\.contains\(\.titled\) == false \{\s*window\?\.title =/.test(main));
ok("B15: the strip over the camera housing is replaced, not piled up",
  /cameraHousingWindow\?\.orderOut\(self\)[^]*if unusable > 0/.test(body(main, "private func setWindowFrameForLegacyFullScreen(")));
ok("N8: a change of the setting starts or ends the Now Playing session",
  /observedPrefKeys[^\n]*\.useMediaKeys/.test(app) &&
  /case Preference\.Key\.useMediaKeys\.rawValue:\s*NowPlayingInfoManager\.shared\.updateInfo\(withTitle: true\)/.test(app) &&
  /guard RemoteCommandController\.useSystemMediaControl, player\.info\.state\.active else \{\s*if isActive/
    .test(read("NowPlayingInfoManager.swift")));
ok("B18: saving the position refreshes the History progress",
  /refreshProgress\(url, ignorePathInWatchLaterConfig\)/.test(body(core, "func savePlaybackPosition(")));

finish("PLAYER FIX CHECKS");
