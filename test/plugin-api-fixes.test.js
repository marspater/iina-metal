"use strict";

// What a plugin, or a web page, can do to the app through the plugin API. The Swift of iina/ is
// compiled against small stubs and run.
//
//   node test/plugin-api-fixes.test.js
//   IINA_SOURCE_REF=HEAD node test/plugin-api-fixes.test.js    (the same checks on another revision)

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { check, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const work = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-api-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));

if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) {
  skip("plugin API", "no swiftc");
  finish("PLUGIN API CHECKS");
}

/** Compiles `main` with files of iina/ and returns the lines it prints, or null with a failed check. */
function run(name, main, files) {
  const dir = path.join(work, name.replace(/\W+/g, "-"));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "main.swift"), main);
  const inputs = files.map((file) => {
    fs.writeFileSync(path.join(dir, file), src.read("iina/" + file));
    return path.join(dir, file);
  });
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", path.join(dir, "run"), path.join(dir, "main.swift"), ...inputs], { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 600));
  if (built.status !== 0) return null;
  const said = spawnSync(path.join(dir, "run"), [], { encoding: "utf8", timeout: 60000 });
  ok(name + ": runs to its end", said.status === 0, (said.stderr || "").slice(0, 600));
  return said.stdout.trim().split("\n");
}

const STUBS = `
import Cocoa
import JavaScriptCore

struct Logger {
  enum Level { case verbose, debug, warning, error }
  struct Subsystem {}
  static func makeSubsystem(_ name: String) -> Subsystem { Subsystem() }
  static func log(_ message: String, level: Level = .debug, subsystem: Subsystem? = nil) {}
}
class Plugin {
  var preferences: [String: Any] = [:]
  var defaultPreferences: [String: Any] = ["a": "default"]
  var root = URL(fileURLWithPath: "/tmp")
  var name = "check"
  func syncPreferences() {}
}
class JavascriptPluginInstance {
  var plugin: Plugin! = Plugin()
  var subsystem = Logger.Subsystem()
  var standaloneWindowCreated = true
  var standaloneWindow = StandaloneWindow()
}
class StandaloneWindow {
  class WebView {
    func loadHTMLString(_ string: String, baseURL: URL?) {}
    func loadFileURL(_ url: URL, allowingReadAccessTo: URL) {}
  }
  var frame = NSRect(x: 1, y: 2, width: 3, height: 4)
  var webView = WebView()
  var isVisible = true, isEnteringSimpleMode = false, titlebarAppearsTransparent = false, isMovableByWindowBackground = false
  var title = ""
  var titleVisibility = NSWindow.TitleVisibility.visible
  var styleMask: NSWindow.StyleMask = []
  func close() {}
  func makeKeyAndOrderFront(_ sender: Any?) {}
  func setSimpleModeStyle(_ style: String) {}
  func setSimpleModeContent(_ content: String) {}
  func setFrame(_ rect: NSRect, display: Bool) { frame = rect }
}
class JavascriptAPI: NSObject {
  var context: JSContext!
  var player: PlayerCore!
  var pluginInstance: JavascriptPluginInstance!
  init(context: JSContext) {
    self.context = context
    self.pluginInstance = JavascriptPluginInstance()
  }
  func extraSetup() {}
  func cleanUp(_ instance: JavascriptPluginInstance) {}
  func log(_ message: String, level: Logger.Level = .debug) {}
}
`;

const NO_PLAYER = "class PlayerCore {}\n";

// ---------------------------------------------------------------------------
// B6: preferences
// ---------------------------------------------------------------------------

{
  const said = run("preferences", STUBS + NO_PLAYER + `
let context = JSContext()!
let api = JavascriptAPIPreferences(context: context)
context.setObject(api, forKeyedSubscript: "preferences" as NSString)
context.evaluateScript("""
  preferences.set("a", "x"); preferences.set("a", null);
  preferences.set("b", 1); preferences.set("b", undefined);
  preferences.set("c", [1, null]); preferences.set("d", {e: null});
  preferences.set("f", {g: [true, "s", 2.5]});
  """)
let saved = api.pluginInstance.plugin.preferences
print(saved.keys.sorted().joined(separator: ","))
print((saved as NSDictionary).write(to: URL(fileURLWithPath: CommandLine.arguments[0] + ".plist"), atomically: true))
`, ["JavascriptAPIPreferences.swift"]);
  if (said) check("null removes a preference, and the rest can still be saved", said, ["f", "true"]);
}

// ---------------------------------------------------------------------------
// B9: subtitle providers
// ---------------------------------------------------------------------------

{
  const said = run("subtitle provider", STUBS + NO_PLAYER + `
let context = JSContext()!
let api = JavascriptAPISubtitle(context: context)
context.evaluateScript("var iina = { console: { log() {} } };")
context.objectForKeyedSubscript("iina").setObject(api, forKeyedSubscript: "subtitle" as NSString)
api.extraSetup()
context.evaluateScript("""
  const item = () => iina.subtitle.item({});
  const providers = {
    good: { search: async () => [item()], download: async () => ["a"] },
    throws: { search() { throw new Error("boom"); }, download() {} },
    noPromise: { search: () => 5, download() {} },
    badItem: { search: async () => [1], download() {} },
    noReason: { search: () => Promise.reject(), download() {} },
    badDescription: { search: async () => [item()], download() {}, description() { throw new Error("boom"); } },
    custom: { search: async () => iina.subtitle.CUSTOM_IMPLEMENTATION, download() {} },
    downloadThrows: { search: async () => [item()], download() { throw new Error("boom"); } },
    downloadNoPromise: { search: async () => [item()], download: () => 5 },
  };
  for (const id in providers) iina.subtitle.registerProvider(id, providers[id]);
  """)
for id in ["good", "throws", "noPromise", "badItem", "noReason", "badDescription", "custom", "downloadThrows", "downloadNoPromise"] {
  var answer = "never ends"
  var found: [JavascriptPluginSubtitleItem] = []
  let completed: @convention(block) (Any) -> Void = {
    found = $0 as? [JavascriptPluginSubtitleItem] ?? []
    answer = $0 is NSNull ? "custom" : "found"
  }
  api.invokeProvider(id: id, completed: unsafeBitCast(completed, to: (@convention(block) ([JavascriptPluginSubtitleItem]) -> Void).self),
                     failed: { _ in answer = "failed" })
  if id.hasPrefix("download"), let download = found.first?.download?.value {
    answer = "never ends"
    let got: @convention(block) (Any) -> Void = { _ in answer = "downloaded" }
    let lost: @convention(block) (String) -> Void = { _ in answer = "failed" }
    download.call(withArguments: [JSValue(object: got, in: context)!, JSValue(object: lost, in: context)!])
  }
  print(id, answer)
}
`, ["JavascriptAPISubtitle.swift", "JavascriptPluginSubtitleItem.swift"]);
  if (said) {
    check("a faulty subtitle provider ends its search or download with an error", said, [
      "good found", "throws failed", "noPromise failed", "badItem failed", "noReason failed",
      "badDescription failed", "custom custom", "downloadThrows failed", "downloadNoPromise failed",
    ]);
  }
}

// ---------------------------------------------------------------------------
// B12: playlist.add
// ---------------------------------------------------------------------------

{
  const said = run("playlist add", STUBS + `
@propertyWrapper struct Locked<T> {
  class Box {
    var value: T
    init(_ value: T) { self.value = value }
    func withLock<R>(_ body: (inout T) -> R) -> R { body(&value) }
  }
  let projectedValue: Box
  var wrappedValue: T { projectedValue.value }
  init(wrappedValue: T) { projectedValue = Box(wrappedValue) }
}
struct Entry { var filename = "", title: String? = nil, isPlaying = false, isCurrent = false }
class PlayerCore {
  enum State { case idle, loading }
  class Info { var state = State.loading; @Locked var playlist: [Entry] = [] }
  var info = Info()
  var added: [Int] = []
  var isOpening: Bool { false }
  func addToPlaylist(paths: [String], at: Int) { added.append(at) }
  func playlistRemove(_ index: Int) {}
  func playlistRemove(_ indices: IndexSet) {}
  func playlistMove(_ from: Int, to: Int) {}
  func playFileInPlaylist(_ index: Int) {}
  func navigateInPlaylist(nextMedia: Bool) {}
}
extension JavascriptAPI { func shouldOpenURL(_ url: String) -> String? { url } }
let context = JSContext()!
let api = JavascriptAPIPlaylist(context: context)
api.player = PlayerCore()
context.setObject(api, forKeyedSubscript: "playlist" as NSString)
func add(_ args: String) {
  api.player.added = []
  let result = context.evaluateScript("playlist.add('f'\\(args))")!.toBool()
  print(result, api.player.added.map(String.init).joined())
}
add("")
api.player.info.$playlist.withLock { $0 = [Entry(), Entry()] }
for args in ["", ", undefined", ", null", ", 0", ", 1", ", 2"] { add(args) }
`, ["JavascriptAPIPlaylist.swift"]);
  if (said) {
    check("an omitted index appends, also to an empty playlist", said.map((line) => line.trim()),
      ["true -1", "true -1", "true -1", "true -1", "true 0", "true 1", "false"]);
  }
}

// ---------------------------------------------------------------------------
// B17: window values and the developer tool
// ---------------------------------------------------------------------------

{
  const said = run("standalone window frame", STUBS + NO_PLAYER + `
class Utility { static func executeOnMainThread<T>(block: () -> T) -> T { block() } }
class JavascriptMessageHub {
  init(reference: AnyObject) {}
  func clearListeners() {}
  func postMessage(to: Any, name: String, data: JSValue) {}
  func addListener(forEvent: String, callback: JSValue) {}
  func receiveMessageFromUserContentController(_ message: Any) {}
}
let context = JSContext()!
let api = JavascriptAPIStandaloneWindow(context: context)
context.setObject(api, forKeyedSubscript: "win" as NSString)
let window = api.pluginInstance.standaloneWindow
for call in ["setFrame(NaN, 10)", "setFrame(10, Infinity)", "setFrame(10, 10, NaN, 0)", "setFrame(-1, 10)", "setFrame(10, 10, 1e10, 0)", "setFrame(30, null, 5, null)"] {
  window.frame = NSRect(x: 1, y: 2, width: 3, height: 4)
  context.evaluateScript("win." + call)
  let f = window.frame
  print([f.origin.x, f.origin.y, f.width, f.height].map { "\\($0)" }.joined(separator: " "))
}
`, ["JavascriptAPIStandaloneWindow.swift"]);
  if (said) {
    check("a frame that is not finite and positive is ignored", said,
      ["1.0 2.0 3.0 4.0", "1.0 2.0 3.0 4.0", "1.0 2.0 3.0 4.0", "1.0 2.0 3.0 4.0", "1.0 2.0 3.0 4.0", "5.0 2.0 30.0 4.0"]);
  }
}

{
  const core = src.read("iina/JavascriptAPICore.swift");
  const said = run("player window", STUBS + `
class Window {
  var screen: NSScreen? = nil
  var frame = NSRect(x: 1, y: 2, width: 3, height: 4)
  var occlusionState: NSWindow.OcclusionState = []
  var isMiniaturized = false
  func setFrame(_ rect: NSRect, display: Bool) { frame = rect }
  func miniaturize(_ sender: Any?) {}
  func deminiaturize(_ sender: Any?) {}
}
class MainWindow {
  struct FullScreen { var isFullscreen = false }
  enum PIP { case inPIP, notInPIP }
  class Sidebars {
    struct Tab { var name = "" }
    class Settings { var currentTab = Tab() }
    enum Kind { case settings }
    var quickSettingView = Settings()
    func isShowing(_ kind: Kind) -> Bool { false }
    func show(tab: String, force: Bool, hideIfAlreadyShown: Bool) {}
    func hideAllSideBars() {}
  }
  var loaded = true, isOntop = false
  var window: Window! = Window()
  var fsState = FullScreen()
  var pipStatus = PIP.notInPIP
  var sidebars = Sidebars()
  func toggleWindowFullScreen() {}
  func enterPIP() {}
  func exitPIP() {}
  func setWindowFloatingOnTop(_ value: Bool) {}
}
class PlayerCore { var mainWindow: MainWindow! = MainWindow() }
protocol CoreSubAPIExportable {}
class WindowAPI: JavascriptAPI ` + sources.functionBody(core, "fileprivate class WindowAPI") + `
let api = WindowAPI(context: JSContext()!)
let player = PlayerCore()
api.player = player
let window = player.mainWindow.window!
api.__proxySet("frame", ["x": Double.nan, "y": 0, "width": 10, "height": 10])
api.__proxySet("frame", ["x": 0, "y": 0, "width": Double.infinity, "height": 10])
print(window.frame == NSRect(x: 1, y: 2, width: 3, height: 4))
let screens = api.__proxyGet("screens") as! [[String: Any]]
print(screens.allSatisfy { $0["current"] as? Bool == false })
`, []);
  if (said) check("an off-screen window lists its screens, and a non-finite frame is ignored", said, ["true", "true"]);
}

{
  const tool = src.read("iina/JavascriptDevTool.swift");
  const said = run("developer tool result", STUBS + NO_PLAYER + `
enum Result { case number(NSNumber), string(String), boolean(Bool), null, undefined, array(String, [(String, String)]), object(String, [(String, String)]), opaqueObject(String) }
struct Events { func addResult(_ result: Result) {}; func postChange() {} }
let events = Events()
let context = JSContext()!
for source in ["Symbol()", "Symbol('a')", "1"] {
  let result = context.evaluateScript(source)
  var jsResult = Result.null
  if let result ` + sources.functionBody(tool, "if let result {") + `
  print("shown")
}
`, []);
  if (said) check("the developer tool shows a symbol instead of crashing", said, ["shown", "shown", "shown"]);
}

// ---------------------------------------------------------------------------
// B24 and N4: the web socket server
// ---------------------------------------------------------------------------

{
  const said = run("web socket server", STUBS + NO_PLAYER + `
import Network

final class Delegate: WebSocketServerDelegate {
  var received: [Int] = []
  func stateUpdated(_ state: NWListener.State) {
    guard state == .ready else { return }
    DispatchQueue.global().async { probe(server.listener.port!.rawValue) }
  }
  func newConnection(_ conn: NWConnection, connID: String) {}
  func connection(_ conn: String, stateUpdated state: NWConnection.State) {}
  func connection(_ conn: String, receivedData data: Data, context: NWConnection.ContentContext) { received.append(data.count) }
}

func connect(_ port: UInt16, origin: String?) -> URLSessionWebSocketTask {
  var request = URLRequest(url: URL(string: "ws://127.0.0.1:\\(port)/")!)
  if let origin { request.setValue(origin, forHTTPHeaderField: "Origin") }
  let task = URLSession(configuration: .ephemeral).webSocketTask(with: request)
  task.resume()
  return task
}

func send(_ task: URLSessionWebSocketTask, _ message: URLSessionWebSocketTask.Message) -> Bool {
  let done = DispatchSemaphore(value: 0)
  var sent = false
  task.send(message) { sent = $0 == nil; done.signal() }
  return done.wait(timeout: .now() + 5) == .success && sent
}

func isOpen(_ task: URLSessionWebSocketTask) -> Bool {
  let done = DispatchSemaphore(value: 0)
  var open = false
  task.sendPing { open = $0 == nil; done.signal() }
  return done.wait(timeout: .now() + 5) == .success && open
}

func probe(_ port: UInt16) {
  for origin in [nil, "chrome-extension://abc", "http://example.com", "https://example.com", "http://localhost:8000", "null"] {
    let task = connect(port, origin: origin)
    print(origin ?? "none", isOpen(task) ? "accepted" : "refused")
    task.cancel(with: .normalClosure, reason: nil)
  }
  Thread.sleep(forTimeInterval: 1)
  DispatchQueue.main.sync { print("left", server.connections.count) }
  let task = connect(port, origin: nil)
  for message in [URLSessionWebSocketTask.Message.data(Data()), .string("")] { _ = send(task, message) }
  task.sendPing { _ in }
  task.send(.string("after")) { _ in }
  Thread.sleep(forTimeInterval: 1)
  DispatchQueue.main.sync { print("received", delegate.received.map(String.init).joined(separator: ",")) }
  exit(0)
}

let delegate = Delegate()
let server = WebSocketServer(port: 0, label: "check")!
server.delegate = delegate
server.start()
dispatchMain()
`, ["WebSocketServer.swift"]);
  if (said) {
    check("web pages are refused, programs and extensions connect", said.slice(0, -2), [
      "none accepted", "chrome-extension://abc accepted", "http://example.com refused",
      "https://example.com refused", "http://localhost:8000 refused", "null refused",
    ]);
    check("UI-7: closed and refused connections are dropped", said[said.length - 2], "left 0");
    check("an empty message is delivered and does not silence the connection", said[said.length - 1], "received 0,0,5");
  }
}

finish("PLUGIN API CHECKS");
