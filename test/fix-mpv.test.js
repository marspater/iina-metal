"use strict";

// MPVController, AppDelegate and VideoView without the app or mpv: the declarations are cut out of the sources,
// compiled with stand-ins for what they call, and run.
//
//   node test/fix-mpv.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => src.read("iina/" + name) || "";
const controller = read("MPVController.swift");
const app = read("AppDelegate.swift");
const video = read("VideoView.swift");

function between(text, from, to) {
  const start = text.indexOf(from);
  const end = start < 0 ? -1 : text.indexOf(to, start + from.length);
  if (end < 0) {
    ok("the sources still have " + from, false);
    return "";
  }
  return text.slice(start, end);
}

/** A declaration from its signature to its closing brace. Empty when it is not there. */
function decl(text, signature) {
  const start = text.indexOf(signature);
  const body = start < 0 ? null : src.functionBody(text, signature);
  return body ? text.slice(start, text.indexOf(body, start) + body.length) : "";
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "fix-mpv-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const hasCompiler = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status === 0;

/** Compiles and runs `program`, and returns the JSON on its last line, or null with a failed check. */
function run(name, program) {
  if (!hasCompiler) return skip(name, "no swiftc"), null;
  const file = path.join(work, name.replace(/\W+/g, "-") + ".swift");
  fs.writeFileSync(file, program);
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-swift-version", "5", "-o", file + ".bin", file], { encoding: "utf8" });
  if (built.status !== 0) return ok(name + " compiles", false, built.stderr.slice(0, 2000)), null;
  const ran = spawnSync(file + ".bin", [], { encoding: "utf8", timeout: 60000 });
  if (ran.status !== 0) return ok(name + " runs", false, (ran.stderr || String(ran.signal)).slice(0, 2000)), null;
  return JSON.parse(ran.stdout.trim().split("\n").pop());
}

const EMIT = `print(String(data: try! JSONSerialization.data(withJSONObject: said, options: [.sortedKeys, .fragmentsAllowed]), encoding: .utf8)!)`;
const spin = `func spin() { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }`;

// PB-2: a START_FILE whose main block runs after a stop.
{
  const said = run("start file", `import Foundation
${read("PlayerState.swift")}
struct mpv_event_start_file { var playlist_entry_id: Int64 }
struct Event { var data: UnsafeMutableRawPointer }
enum MPVProperty { static let path = "path" }
enum OSD { case fileStart(String) }
final class Player {
  final class Info { var state = PlayerState.idle; var currentURL: URL?; var isNetworkResource = false }
  let info = Info()
  var started = 0
  func fileStarted(path: String) { started += 1 }
  func sendOSD(_ osd: OSD) {}
  var isStopExecuted = false
  var waiting = false
  func idleActiveChanged() { info.state = waiting ? .loading : .idle }
  var windows = 0
  func prepareWindowForExternalFile() { windows += 1 }
}
final class Controller {
  let player = Player()
  var startedEntryID: Int64 = 0
  func getString(_ name: String) -> String? { "/a.mkv" }
  func isSuperseded(_ id: Int64) -> Bool { false }
  func handle(_ event: UnsafeMutablePointer<Event>) {
    switch 0 {
    ${between(controller, "case MPV_EVENT_START_FILE:", "case MPV_EVENT_FILE_LOADED:").replace("case MPV_EVENT_START_FILE:", "case 0:")}
    default: break
    }
  }
}
${spin}
var entry = mpv_event_start_file(playlist_entry_id: 1)
var said: [String: [String]] = [:]
withUnsafeMutableBytes(of: &entry) { bytes in
  var event = Event(data: bytes.baseAddress!)
  for state in [PlayerState.stopping, .shuttingDown, .shutDown, .idle, .loading] {
    let c = Controller()
    c.handle(&event)
    c.player.info.state = state
    spin()
    said["\\(state)"] = ["\\(c.player.info.state)", "\\(c.player.started)", "\\(c.player.windows)"]
  }
  for waiting in [false, true] {
    let c = Controller()
    c.handle(&event)
    c.player.info.state = .stopping
    c.player.isStopExecuted = true
    c.player.waiting = waiting
    spin()
    said[waiting ? "newFileWithOneWaiting" : "newFile"] = ["\\(c.player.info.state)", "\\(c.player.started)", "\\(c.player.windows)"]
  }
}
${EMIT}
`);
  if (said) check("PB-2: a late start of file leaves a stopping player alone", said, {
    idle: ["starting", "1", "1"], loading: ["starting", "1", "0"],
    // the last number: a file that IINA did not open gets a window
    // mpv went from the stopped file straight to one loaded through IPC
    newFile: ["starting", "1", "1"], newFileWithOneWaiting: ["loading", "0", "0"],
    shutDown: ["shutDown", "0", "0"], shuttingDown: ["shuttingDown", "0", "0"], stopping: ["stopping", "0", "0"],
  });
  ok("each stop waits for its own reply", /info\.state = \.stopping\s*isStopExecuted = false/.test(decl(read("PlayerCore.swift"), "func stop()")) &&
    /UserData\.stop \{\s*DispatchQueue\.main\.async \{\s*self\.player\.isStopExecuted = true/.test(controller));
}

// Delete Current File takes away the entry it deleted, wherever the playlist has moved it meanwhile.
{
  const said = run("delete current", `import Foundation
enum MPVProperty { static let playlist = "playlist" }
enum Utility { static func showAlert(_ key: String, arguments: [CVarArg]) {} }
final class Player {
  struct Info { var currentURL: URL? = URL(fileURLWithPath: "/b.mkv"); var isNetworkResource = false }
  final class MPV {
    var ids: [Int64] = [1, 2, 3], current: Int64 = 2
    func getNode(_ name: String) -> Any? { ids.map { $0 == current ? ["id": $0, "current": true] : ["id": $0] as [String: Any] } }
  }
  let info = Info(), mpv = MPV()
  func playlistRemove(_ index: Int) { mpv.ids.remove(at: index) }
}
let player = Player()
${decl(read("MainMenuActions.swift"), "private func deleteCurrentFile(")}
struct Failed: Error {}
var said: [[Int64]] = []
deleteCurrentFile { _ in throw Failed() }
said.append(player.mpv.ids)
deleteCurrentFile { _ in player.mpv.ids = [3, 1, 2]; player.mpv.current = 3 }
said.append(player.mpv.ids)
player.mpv.current = 1
deleteCurrentFile { _ in player.mpv.ids = [3] }
said.append(player.mpv.ids)
${EMIT}
`);
  if (said) check("deleting the current file removes its own entry, or none", said, [[1, 2, 3], [3, 1], [3]]);
}

// mpv quits on its own while alerts wait to be closed: the main queue keeps running and the application still quits.
if (process.platform !== "darwin") {
  skip("quit under alerts", "needs AppKit");
} else {
  const quitUnderAlerts = (name, steps) => run(name, `import Cocoa
${read("PlayerState.swift")}
var said: [String: [String]] = ["shown": [], "queue": []]
func finish(_ how: String) -> Never { said["end"] = [how]; ${EMIT}; exit(0) }
enum Utility {
  static func showAlert(_ key: String, arguments: [CVarArg]? = nil) {
    said["shown"]!.append(key)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 9, height: 9), styleMask: .titled, backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.alphaValue = 0
    NSApp.runModal(for: window)
    window.close()
  }
  ${decl(read("Utility.swift"), "static func showAlertOutsideMainQueue(")}
}
final class PlayerCore {
  final class Info { var state = PlayerState.idle }
  static let playerCores = [PlayerCore()]
  let info = Info()
  lazy var mpv = Controller(self)
  let backgroundTaskInUse = false, isManagedByPlugin = false
  var retainedForShutdown: PlayerCore?
  enum Note { case iinaPlayerShutdown }
  func log(_ message: String) {}
  func stopBackgroundTask() {}
  func savePlayerState() {}
  func uninitVideo() {}
  func postNotification(_ note: Note) {}
  ${decl(read("PlayerCore.swift"), "func mpvHasShutdown()")}
}
final class Controller {
  unowned let player: PlayerCore
  let quitRequested = false
  init(_ player: PlayerCore) { self.player = player }
  func removeObservers() {}
  func mpvUninitRendering() {}
  var loadingHookID: UInt64? = 1
  var stopped = false
  func getFlag(_ name: String) -> Bool { stopped }
  ${decl(controller, "func closeDialogs()")}
  ${decl(controller, "func closeDialogsIfLoadingStops(")}
  func handleShutdown() {
    switch 0 {
    ${between(controller, "case MPV_EVENT_SHUTDOWN:", "case MPV_EVENT_LOG_MESSAGE:").replace("case MPV_EVENT_SHUTDOWN:", "case 0:")}
    default: break
    }
  }
}
enum MPVProperty { static let playbackAbort = "playback-abort" }
final class AppDelegate: NSObject, NSApplicationDelegate {
  static let shared = AppDelegate()
  var isTerminating = false
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { finish("quit") }
}
if CGSessionCopyCurrentDictionary() == nil { finish("no window server") }
NSApplication.shared.setActivationPolicy(.prohibited)
NSApp.delegate = AppDelegate.shared
${steps}
DispatchQueue.global().asyncAfter(deadline: .now() + 12) { finish("still running") }
NSApp.run()
`);
  const said = quitUnderAlerts("quit under alerts", `DispatchQueue.main.async {
  Utility.showAlertOutsideMainQueue("first")
  Utility.showAlertOutsideMainQueue("second")
}
DispatchQueue.global().asyncAfter(deadline: .now() + 1) {
  DispatchQueue.main.async {
    said["queue"]!.append("ran under " + (said["shown"]!.last ?? "nothing"))
    Utility.showAlert("in the queue")  // one that does hold up the queue, such as a question of a plugin
  }
}
DispatchQueue.global().asyncAfter(deadline: .now() + 2) { PlayerCore.playerCores[0].mpv.handleShutdown() }`);
  const late = quitUnderAlerts("quit with an alert on its way", `DispatchQueue.main.async {
  Utility.showAlertOutsideMainQueue("late")
  PlayerCore.playerCores[0].mpvHasShutdown()
}`);
  // mpv sends no event for a quit while it waits for a hook, and the question keeps the hook from finishing.
  const hook = quitUnderAlerts("quit during a hook", `let mpv = PlayerCore.playerCores[0].mpv
mpv.closeDialogsIfLoadingStops(1)
DispatchQueue.main.async {
  Utility.showAlert("question")
  Utility.showAlert("and another")
  finish("hook finished")
}
DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
  RunLoop.main.perform(inModes: [.common]) {
    said["queue"]!.append(NSApp.modalWindow == nil ? "closed too early" : "open")
    mpv.stopped = true
  }
  CFRunLoopWakeUp(CFRunLoopGetMain())
}`);
  if (hook && hook.end[0] !== "no window server") {
    check("a question stays open while the file loads, and closes when mpv is told to quit", [hook.shown, hook.queue, hook.end],
      [["question", "and another"], ["open"], ["hook finished"]]);
  }
  ok("each hook that runs while a file loads is watched for a quit",
    /loadingHooks = Set\(\[MPVHook\.onLoad, \.onLoadFail, \.onPreLoaded\]/.test(controller) &&
    /closeDialogsIfLoadingStops\(hookID\)/.test(between(controller, "case MPV_EVENT_HOOK:", "case MPV_EVENT_PROPERTY_CHANGE:")));
  const headless = [said, late].some((s) => s && s.end[0] === "no window server");
  if (headless) skip("quit under alerts", "no window server");
  if (late && !headless) check("an alert on its way does not stop the application from quitting", [late.shown, late.end], [[], ["quit"]]);
  if (said && !headless) {
    check("an alert leaves the main queue running", said.queue, ["ran under first"]);
    check("a quit of mpv closes the alerts and quits the application", said.end, ["quit"]);
  }
  ok("the alert about a file that cannot be opened is shown outside the main queue",
    /Utility\.showAlertOutsideMainQueue\("error_open"\)/.test(decl(read("PlayerCore.swift"), "func idleActiveChanged()")));
  const queued = /DispatchQueue\.main\.async(After\([^\n]*\))? \{\s*Utility\.showAlert\("(?!fatal_error)/;
  ok("no alert is shown straight from a block of the main queue",
    !["PlayerCore.swift", "MPVController.swift", "AppDelegate.swift", "Utility.swift"].some((name) => queued.test(read(name))));
}

// PB-3: a plugin hook that is an async function.
if (process.platform !== "darwin") {
  skip("async hook", "needs JavaScriptCore");
} else {
  const said = run("async hook", `import Foundation
import JavaScriptCore
final class JavascriptAPIMpv {}
${decl(controller, "struct MPVHookValue")}
let context = JSContext()!
var thrown: [String] = []
context.exceptionHandler = { _, value in thrown.append(value!.toString()) }
let owner = JavascriptAPIMpv()
var said: [String: Int] = [:]
var later: JSValue?
for (name, source) in [
  ("throws", "(async function (next) { throw new Error('boom') })"),
  ("waits", "(async function (next) { globalThis.kept = next })"),
  ("callsThenThrows", "(async function (next) { next(); throw new Error('late') })"),
  ("syncReturns", "(function (next) {})"),
] {
  let block = context.evaluateScript(source)!
  let hook = MPVHookValue(withIdentifier: "p", jsContext: context, jsBlock: block, owner: owner)
  var calls = 0
  hook.call { calls += 1 }
  context.evaluateScript("0")
  said[name] = calls
}
said["reported"] = thrown.count
${EMIT}
`);
  // HookContinuation, not this call, makes a second \`next\` harmless.
  if (said) check("PB-3: an async hook that throws lets mpv continue", said,
    { callsThenThrows: 2, reported: 2, syncReturns: 1, throws: 1, waits: 0 });
}

// PB-4 and PB-6: what mpv refuses, and what goes to the log.
{
  const said = run("setters and log", `import Foundation
enum Logger {
  enum Level { case verbose, debug, error }
  ${decl(read("Logger.swift"), "static func redacted(")}
}
var lines: [String] = [], errors: [String] = []
var refuse = false
let MPV_FORMAT_FLAG = 1, MPV_FORMAT_INT64 = 2, MPV_FORMAT_DOUBLE = 3, MPV_FORMAT_NODE = 4, MPV_FORMAT_NODE_ARRAY = 5, MPV_FORMAT_STRING = 6
let MPV_ERROR_UNINITIALIZED = (rawValue: Int32(-3), 0)
func status() -> Int32 { refuse ? -8 : 0 }
struct mpv_node { struct U { var list: UnsafeMutablePointer<mpv_node_list>? }; var format = 0; var u = U() }
struct mpv_node_list { var num: Int32 = 0; var values: UnsafeMutablePointer<mpv_node>! = nil }
let oldValues = UnsafeMutablePointer<mpv_node>.allocate(capacity: 1)
oldValues.initialize(to: mpv_node())
let oldList = UnsafeMutablePointer<mpv_node_list>.allocate(capacity: 1)
oldList.initialize(to: mpv_node_list(num: 1, values: oldValues))
func mpv_get_property(_ mpv: Int?, _ name: String, _ format: Int, _ data: UnsafeMutableRawPointer) -> Int32 {
  data.assumingMemoryBound(to: mpv_node.self).pointee.u.list = oldList
  return 0
}
func mpv_free_node_contents(_ node: inout mpv_node) {}
func mpv_set_property(_ mpv: Int?, _ name: String, _ format: Int, _ data: UnsafeMutableRawPointer) -> Int32 { status() }
func mpv_set_property_string(_ mpv: Int?, _ name: String, _ value: String) -> Int32 { status() }
func mpv_set_property_async(_ mpv: Int?, _ id: Int, _ name: String, _ format: Int, _ data: UnsafeMutableRawPointer) -> Int32 { status() }
func mpv_set_option_string(_ mpv: Int?, _ name: String, _ value: String) -> Int32 { status() }
func mpv_command_string(_ mpv: Int?, _ string: String) -> Int32 { status() }
func mpv_error_string(_ status: Int32) -> UnsafePointer<CChar> { UnsafePointer(strdup("refused")) }
enum MPVNode { static func create(_ value: Any) throws -> mpv_node { mpv_node() }; static func free(_ node: mpv_node) {} }
enum MPVProperty { static let vf = "vf", af = "af" }
final class MPVOptionDefaults { static let shared = MPVOptionDefaults(); func getString(_ name: String) -> String? { nil } }
final class Controller {
  var mpv: Int? = 1
  func log(_ message: @autoclosure () -> String, level: Logger.Level = .debug) {
    if level == .error { errors.append(message()) } else { lines.append(Logger.redacted(message())) }
  }
  ${["private static func loggable(", "private func logSetError(", "func command(rawString", "func setFlag(", "func setInt(",
     "func setDouble(", "func setString(", "func setStringAsync(", "func setNode(", "func removeFilter(",
     "private func setOptionString("].map((s) => decl(controller, s)).join("\n")}
  func option(_ name: String, _ value: String) { _ = setOptionString(name, value) }
  static func clean(_ text: String) -> String { Logger.redacted(loggable(text)) }
}
extension Logger { static func ensure(_ condition: Bool, _ message: String) {} }
let c = Controller()
var said: [String: Any] = [:]
said["removed"] = c.removeFilter("vf", 0)
refuse = true
said["refused"] = c.removeFilter("vf", 0)
errors = []
c.setFlag("a", true); c.setInt("b", 1); c.setDouble("c", 1); c.setNode("d", 1)
said["errors"] = errors.count
lines = []
c.setString("http-proxy", "u:secret@host:1")
c.setStringAsync("file-local-options/http-header-fields", "Cookie: secret")
c.option("ytdl-raw-options", "password=secret")
c.option("http-proxy", "u:secret@host:1")
_ = c.command(rawString: "loadfile \\"http://u:secret@host/x\\"")
_ = c.command(rawString: "set http-proxy u:secret@host:1")
c.setString("path", "http://me@host.com:secret@host/x")
said["leaks"] = lines.filter { $0.contains("secret") }
said["logged"] = lines.count
said["clean"] = Controller.clean("Failed to open http://u:secret@host/a@b, then ftp://host/c")
${EMIT}
`);
  if (said) {
    check("PB-4: a filter mpv keeps is not reported as removed", [said.removed, said.refused], [true, false]);
    check("PB-4: every refused value is logged", said.errors, 4);
    check("PB-6: no password reaches the log through a value or a command", [said.leaks, said.logged], [[], 7]);
    check("PB-6: only the login of an address is left out", said.clean, "Failed to open http://host/a@b, then ftp://host/c");
  }
}

// PB-6: every line of both logs goes through one filter.
{
  const logger = read("Logger.swift");
  const said = run("log filter", `import Foundation
${read("Lock.swift")}
${read("Atomic.swift")}
let logDirectory = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
enum Logger {
  ${["static func redacted(", "static func makeMPVLogPipe("].map((s) => decl(logger, s)).join("\n")}
  ${between(logger, "private static let mpvLogReaders", "\n")}
  ${between(logger, "@Atomic private static var mpvLogFile", "\n\n")}
  static func drain() -> Bool { ${(logger.match(/_ = (mpvLogReaders\.wait\(.*\))\n/) || [, "missing"])[1]} == .success }
}
var said: [String: Any] = [:]
said["lines"] = [
  "Track 2: external-filename=http://u:secret@host/a.srt?lang=en&sig=secret",
  "Attempting to open URL: https://host/x#access_token=secret",
  "'a.mkv?token=secret' (hevc)",
  "Open https://host?token=abc@secret and http://u:sec?ret@host/",
  "Parsing iina://open?url=http%3A%2F%2Fu%3Asecret%40host",
  "Set property: http-header-fields=\\"Cookie: secret\\" -> 1",
  "Executing yt-dlp --no-playlist --password secret -- http://host/",
  "Seek 1 = 2? yes & no: file:///a@b/c.mkv",
].map(Logger.redacted)

// two cores, each with a line that comes in two parts; the second ends without a line break
let pipes = [Logger.makeMPVLogPipe(), Logger.makeMPVLogPipe()]
let files = pipes.map { fopen("/dev/fd/\\($0.fileHandleForWriting.fileDescriptor)", "wb")! }
pipes.forEach { try! $0.fileHandleForWriting.close() }
fputs("one http://u:sec", files[0]); fflush(files[0]); usleep(50_000)
fputs("ret@host/\\n", files[0]); fclose(files[0]); usleep(50_000)
fputs("two é?t=secret", files[1]); fclose(files[1])
let log = logDirectory.appendingPathComponent("mpv.log")
said["drained"] = Logger.drain()
said["file"] = (try? String(contentsOf: log, encoding: .utf8)) ?? ""
${EMIT}
`);
  if (said) {
    check("PB-6: the log filter hides logins, query values and option values", said.lines, [
      "Track 2: external-filename=http://host/a.srt?lang=<hidden>&sig=<hidden>",
      "Attempting to open URL: https://host/x#access_token=<hidden>",
      "'a.mkv?token=<hidden>' (hevc)",
      "Open https://host?token=<hidden> and http://host/",
      "Parsing iina://open?url=<hidden>",
      "Set property: http-header-fields <hidden>",
      "Executing yt-dlp --no-playlist --password <hidden>",
      "Seek 1 = 2? yes & no: file:///a@b/c.mkv",
    ]);
    check("PB-6: mpv.log gets every line of every core through it, before the log is closed", [said.file, said.drained],
      ["one http://host/\ntwo é?t=<hidden>", true]);
  }
  ok("PB-6: nothing is logged around the filter", /let message = redacted\(message\(\)\)/.test(logger)
    && /logPipe[^]*?\/dev\/fd\/[^]*?MPVOption\.ProgramBehavior\.logFile, path/.test(controller));
}

// PB-6: the command line, in AppDelegate.
{
  const said = run("command line log", `import Foundation
var lines: [String] = []
enum Logger { static func log(_ message: String) { lines.append(message) } }
final class PlayerCore {
  struct Mpv { func setString(_ name: String, _ value: String) {} }
  let mpv = Mpv()
  func addShufflePlaylistHook() {}
}
${decl(app, "struct CommandLineStatus")}
var status = CommandLineStatus()
status.parseArguments(["--mpv-http-proxy=u:secret@host:1"])
status.applyMPVArguments(to: PlayerCore())
let said = lines
${EMIT}
`);
  if (said) check("PB-6: the values of mpv arguments are not logged", said.filter((line) => line.includes("secret")), []);
}

// PB-16: the controller's observers of the settings.
if (process.platform !== "darwin") {
  skip("option observers", "needs key-value observing");
} else {
  const transformer = between(controller, "    setUserOption(PK.screenshotFormat,", "    setUserOption(PK.screenshotTemplate,");
  const said = run("option observers", `import Foundation
${sources.memoryDefaults}
enum ObjcUtils { static func silenced(_ body: () -> Void) { body() } }
let yes_str = "yes"
enum MPVOption { enum Screenshot { static let screenshotFormat = "f", screenshotSw = "s" } }
enum PK { static let screenshotFormat = "fixMpvFormat" }
enum Preference {
  enum ScreenshotFormat { case png, avif, jxl }
  static func \`enum\`(for key: String) -> ScreenshotFormat { .png }
}
var changes = 0
final class Controller: NSObject {
  var optionObservers: [String: [Int]] = [:]
  var stored: ((String) -> String?)?
  enum Kind { case other }
  func setUserOption(_ key: String, type: Kind, forName name: String, verboseIfDefault: Bool,
                     transformer: @escaping (String) -> String?) { stored = transformer }
  func chkErr(_ status: Int32) {}
  func setOptionFlag(_ name: String, _ flag: Bool, verboseIfDefault: Bool) -> Int32 { 0 }
  func observe(_ key: String) {
    UserDefaults.standard.addObserver(self, forKeyPath: key, options: [.new, .old], context: nil)
    optionObservers[key, default: []].append(0)
  }
  override func observeValue(forKeyPath keyPath: String?, of object: Any?, change: [NSKeyValueChangeKey : Any]?, context: UnsafeMutableRawPointer?) { changes += 1 }
  ${decl(controller, "private func removeOptionObservers(")}
  func setUp() {
${transformer}
    _ = stored?("x")
    observe("fixMpvTwice"); observe("fixMpvTwice")
  }
  func tearDown() { removeOptionObservers() }
}
weak var gone: Controller?
var said: [String: Any] = [:]
autoreleasepool {
  let c = Controller()
  gone = c
  c.setUp()
  c.tearDown()
  c.tearDown()
  UserDefaults.standard.set("v", forKey: "fixMpvTwice")
  said["afterRemoval"] = changes
}
said["freed"] = gone == nil
${EMIT}
`);
  if (said) check("PB-16: a closed controller is freed and observes nothing", said, { afterRemoval: 0, freed: true });
}

// R3a: the cache setting leaves what gets a cache to mpv, which gives one to network streams and volumes only.
{
  const transformer = between(controller, "    setUserOption(PK.enableCache,", "    setUserOption(PK.cachePauseInitial,");
  const said = run("cache option", `import Foundation
enum MPVOption { enum Cache { static let cache = "cache" } }
enum PK { static let enableCache = "enableCache" }
enum Preference {
  static var on = false
  static func bool(for key: String) -> Bool { on }
}
var said: [String] = []
enum Kind { case other }
func setUserOption(_ key: String, type: Kind, forName name: String, verboseIfDefault: Bool,
                   transformer: (String) -> String?) {
  for on in [true, false] {
    Preference.on = on
    said.append(name + "=" + (transformer(key) ?? "unset"))
  }
}
${transformer}
${EMIT}
`);
  if (said) check("R3a: the setting on is cache=auto, off is cache=no", said, ["cache=auto", "cache=no"]);
}

// HUNT-2: the last window closes while a file is on its way.
{
  const said = run("quit after last window", `import Foundation
struct NSApplication {}
enum Preference { enum Key { case quitWhenNoOpenedWindow }; static func bool(for key: Key) -> Bool { true } }
final class PlayerCore {
  struct Info { struct State { var active = false }; var state = State() }
  struct Window { var loaded = true, isWindowHidden = false }
  var info = Info(), mainWindow = Window(), initialWindow = Window()
  var isOpening = false
  static var active = PlayerCore()
  static var playerCores = [active]
}
final class Delegate {
  ${decl(app, "func applicationShouldTerminateAfterLastWindowClosed(")}
}
var said = [Delegate().applicationShouldTerminateAfterLastWindowClosed(NSApplication())]
let other = PlayerCore()
other.isOpening = true
PlayerCore.playerCores.append(other)
said.append(Delegate().applicationShouldTerminateAfterLastWindowClosed(NSApplication()))
${EMIT}
`);
  if (said) check("HUNT-2: the app does not quit while a file is on its way", said, [true, false]);
}

// P3-2: a change of the sleep settings during playback.
if (process.platform !== "darwin") {
  skip("sleep settings", "needs key-value observing");
} else {
  const said = run("sleep settings", `import Foundation
${sources.memoryDefaults}
struct Preference { enum Key: String { case logLevel, thumbnailWidth, useMediaKeys, preventScreenSaver, allowScreenSaverForAudio } }
struct Logger { enum Level: Int { case debug; static var preferred = Level.debug } }
struct ThumbnailCache { static func clearThumbnailCache() {} }
struct NowPlayingInfoManager { static let shared = NowPlayingInfoManager(); func updateInfo(withTitle: Bool) {} }
var updates = 0
struct SleepPreventer { static func updateSleepPrevention() { updates += 1 } }
extension Comparable { func clamped(to range: ClosedRange<Self>) -> Self { min(max(self, range.lowerBound), range.upperBound) } }
final class Delegate: NSObject {
${between(app, "  private let observedPrefKeys", "\n")}
${decl(app, "override func observeValue(")}
  func observe() {
${decl(app, "observedPrefKeys.forEach {")}
  }
}
${spin}
let delegate = Delegate()
delegate.observe()
var said: [Int] = []
for key in ["preventScreenSaver", "allowScreenSaverForAudio"] {
  UserDefaults.standard.set(true, forKey: key)
  spin()
  said.append(updates)
}
${EMIT}
`);
  if (said) check("P3-2: each sleep setting is applied when it changes", said, [1, 2]);
}

// PB-13: a login that answers while the app waits for its players.
{
  const said = run("logout at quit", `import Foundation
var lines: [String] = []
enum Logger { enum Level { case warning }; static func log(_ message: String, level: Level = .warning) {} }
struct MemoryUsage { static let shared = MemoryUsage(); func logUsage(_ text: String) {} }
struct RemoteCommandController { static let shared = RemoteCommandController(); func disable() {} }
struct NSApplication { enum TerminateReply { case terminateNow, terminateLater } }
struct App { struct Window { func close() {} }; var windows: [Window] = []; func reply(toApplicationShouldTerminate: Bool) { replies += 1 } }
var replies = 0
let NSApp = App()
enum ObjcUtils { static func silenced(_ body: () -> Void) { body() } }
struct HistoryController { static let shared = HistoryController(); let tasksOutstanding = 0 }
var logouts: [Double] = []
enum OnlineSubtitle {
  static var loggedIn = false
  static func logout(timeout: TimeInterval? = nil) { logouts.append(timeout ?? 0) }
}
extension Notification.Name {
  static let iinaPlayerStopped = Notification.Name("a"), iinaPlayerShutdown = Notification.Name("b"),
    iinaLogoutCompleted = Notification.Name("c"), iinaHistoryTaskFinished = Notification.Name("d")
}
final class PlayerCore {
  enum State { case idle, stopping, shuttingDown, shutDown }
  struct Info { var state = State.stopping }
  var info = Info(), label: String? = nil
  func shutdown() {}
  static var playerCores = [PlayerCore()]
}
struct Menu { func disableAllMenus() {} }
final class Delegate {
  var isTerminating = false, allPlayersHaveShutdown = false, timedOut = false
  let terminationTimeout: TimeInterval = 10
  let menuController = Menu()
  let dockMenu = 0
  func removeAllMenuItems(_ menu: Int) {}
  ${decl(app, "func applicationShouldTerminate(_")}
}
${spin}
let delegate = Delegate()
_ = delegate.applicationShouldTerminate(NSApplication())
spin()
OnlineSubtitle.loggedIn = true
PlayerCore.playerCores[0].info.state = .shutDown
for _ in 0..<2 {
  NotificationCenter.default.post(name: .iinaPlayerShutdown, object: nil)
  spin()
}
var said: [String: Any] = ["logouts": logouts.count, "inTime": logouts.allSatisfy { $0 >= 1 && $0 < 10 }, "early": replies]
OnlineSubtitle.loggedIn = false
NotificationCenter.default.post(name: .iinaLogoutCompleted, object: nil)
spin()
said["replies"] = replies
${EMIT}
`);
  if (said) check("PB-13: the login is logged out once, then the app quits", said, { early: 0, inTime: true, logouts: 1, replies: 1 });
}

// PB-15: a drop before the playlist opened by itself.
{
  const said = run("drop before the timer", `import Foundation
typealias NSDraggingInfo = Int
class Base: NSObject { func draggingEnded(_ sender: NSDraggingInfo) {} }
final class View: Base {
  struct Player { struct Main { struct Sidebars { func hideAllSideBars() {} }; let sidebars = Sidebars() }; let mainWindow = Main() }
  let player = Player()
  var draggingTimer: Timer?
  var playlistShown = false
  var lastMousePosition: NSPoint?
  @objc func showPlaylist() {}
  ${decl(video, "private func createTimer(")}
  ${decl(video, "private func destroyTimer(")}
  ${decl(video, "override func draggingEnded(")}
  func drop() -> Bool {
    createTimer()
    let timer = draggingTimer!
    draggingEnded(0)
    return timer.isValid
  }
}
let said = [View().drop()]
${EMIT}
`);
  if (said) check("PB-15: a drop cancels the timer that opens the playlist", said, [false]);
}

finish("MPV CONTROLLER AND APP DELEGATE CHECKS");
