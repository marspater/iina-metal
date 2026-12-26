"use strict";

// Settings, key binding, menu and subtitle fixes. Functions are cut out of the sources and compiled with
// stand-ins for what they call.
//
//   node test/fix-settings.test.js
//   IINA_SOURCE_REF=HEAD node test/fix-settings.test.js   (the same checks against a revision)

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const reader = src.read("iina/StreamReader.swift") || "";
const mapping = src.read("iina/KeyMapping.swift") || "";
const page = src.read("iina/SettingsPageKeyBindings.swift") || "";
const settingsWindow = src.read("iina/SettingsWindow.swift") || "";
const menu = src.read("iina/MainMenuActions.swift") || "";
const shooter = src.read("iina/ShooterSubtitle.swift") || "";
const openSub = src.read("iina/OpenSubClient.swift") || "";
const work = fs.mkdtempSync(path.join(os.tmpdir(), "fix-settings-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const hasCompiler = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status === 0;

/** The declaration on the line that holds `start`, from `start` to its closing brace. */
function cut(text, start) {
  const from = text.indexOf(start);
  const signature = from < 0 ? start : text.slice(from, text.indexOf("{", from));
  const body = src.functionBody(text, signature);
  ok("the sources still have " + start, body !== null);
  return body === null ? "" : signature + body;
}

function run(name, main, args = []) {
  if (!hasCompiler) return skip(name, "no swiftc"), null;
  const file = path.join(work, name + ".swift");
  const binary = path.join(work, name);
  fs.writeFileSync(file, main);
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", binary, file], { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 600));
  if (built.status !== 0) return null;
  const said = spawnSync(binary, args, { encoding: "utf8", timeout: 30000 });
  ok(name + ": runs to its end", said.status === 0, (said.stderr || "").slice(0, 600));
  return said.status === 0 ? said.stdout.split("\n") : null;
}

const logger = `enum Logger {
  enum Level { case error, warning }
  static func log(_ s: String, level: Level = .error) {}
  static func fatal(_ s: String) -> Never { exit(3) }
}`;

// P3-1: one line that is not UTF-8 does not end the file
{
  const conf = path.join(work, "latin1.conf");
  fs.writeFileSync(conf, Buffer.from("a quit\n# caf\xe9\nb quit\nc show-text caf\xe9", "latin1"));
  const said = run("encoding", `${reader}
${logger}
let IINA_PREFIX_IN_FILE = "#@iina "
struct KeyMapping {
  let rawKey: String
  init(rawKey: String, rawAction: String, isIINACommand: Bool, comment: String?) { self.rawKey = rawKey }
  ${cut(mapping, "static func arguments(of command")}
  ${cut(mapping, "static func parseInputConf(at")}
}
print(KeyMapping.parseInputConf(at: CommandLine.arguments[1])!.map { $0.rawKey }.joined(separator: ","))
`, [conf]);
  if (said) check("P3-1: bindings after an undecodable line are kept, the last line too", said[0], "a,b,c");
}

// ST-1: a set that cannot be loaded is never the one shown or written
{
  const said = run("load", `import AppKit
enum Utility { static func showAlert(_ k: String, arguments: [String], sheetWindow: NSWindow?) {} }
enum Preference {
  enum Key { case currentInputConfigName }
  static var name = "IINA Default"
  static func string(for: Key) -> String? { name }
  static func set(_ v: String, for: Key) { name = v }
}
struct KeyMapping { static func parseInputConf(at p: String) -> [String]? { p == "unreadable" ? nil : [p] } }
var damaged = false
class Editor {
  var currentConfName: String!
  var currentConfFilePath: String!
  var isLoadingConfig = false
  let fallbackDefault = "IINA Default"
  let mappingController = NSArrayController()
  let view = NSView()
  var chooser = ""
  func getFilePath(forConfig c: String, showAlert: Bool) -> String? { ["IINA Default": damaged ? "unreadable" : "default", "X": "unreadable", "Y": "y"][c] }
  func populateChooser(select n: String? = nil) { chooser = n ?? "" }
  func changeButtonEnabledStatus() {}
  func setKeybindingsForPlayerCore() {}
  ${cut(page, "func loadConfigFile(")}
  func state() { print(chooser, currentConfName!, currentConfFilePath!, (mappingController.arrangedObjects as! [String]).joined(), Preference.name, separator: "|") }
}
func editor(_ preference: String) -> Editor {
  Preference.name = preference
  let e = Editor()
  e.loadConfigFile(preference, true)
  return e
}
var e = editor("IINA Default")
e.loadConfigFile("X"); e.state()
e.loadConfigFile("Gone"); e.state()
e.loadConfigFile("Y"); e.state()
e.loadConfigFile("X"); e.state()
editor("X").state()
editor("Gone").state()
e = editor("Y")
damaged = true
e.loadConfigFile("X"); e.state()
print(editor("IINA Default").currentConfName ?? "nothing loaded")
`);
  if (said) {
    const fallback = "IINA Default|IINA Default|default|default|IINA Default";
    check("ST-1: an unreadable set chosen over the default leaves the default", said[0], fallback);
    check("ST-1: a deleted set chosen over the default leaves the default", said[1], fallback);
    check("ST-1: a readable set is taken on", said[2], "Y|Y|y|y|Y");
    check("ST-1: an unreadable set chosen over another falls back to the default", said[3], fallback);
    check("ST-1: an unreadable stored set falls back at launch", said[4], fallback);
    check("ST-1: a missing stored set falls back at launch", said[5], fallback);
    check("ST-1: without a readable default, the set in use stays", said[6], "Y|Y|y|y|Y");
    check("ST-1: and with none in use, the fallback ends", said[7], "nothing loaded");
  }
}

// ST-5: a missing input_conf folder lists nothing
{
  const said = run("folder", `import Foundation
${logger}
enum Utility { static let userInputConfDirURL = URL(fileURLWithPath: CommandLine.arguments[1]) }
enum KC { ${cut(page, "static var userConfigs")} }
print(KC.userConfigs.count)
`, [path.join(work, "gone")]);
  if (said) check("ST-5: no user sets, and the app goes on", said[0], "0");
}

// ST-2: the trash button removes its own row, before the change is saved
{
  const said = run("remove", `import AppKit
extension Notification.Name { static let iinaKeyBindingChanged = Notification.Name("c") }
class KeyMapping: NSObject { let n: String; init(_ n: String) { self.n = n } }
class ButtonWithObject: NSObject { var object: KeyMapping? }
class Editor: NSObject {
  let mappingController = NSArrayController()
  func isCurrentConfigEditable() -> Bool { true }
  ${cut(page, "func removeKeyMappingAction(")}
}
for selected in [0, 1] {
  let editor = Editor()
  let rows = [KeyMapping("a"), KeyMapping("b")]
  editor.mappingController.add(contentsOf: rows)
  editor.mappingController.setSelectionIndexes([selected])
  let token = NotificationCenter.default.addObserver(forName: .iinaKeyBindingChanged, object: nil, queue: .main) { _ in
    print((editor.mappingController.arrangedObjects as! [KeyMapping]).map { $0.n }.joined())
  }
  let button = ButtonWithObject()
  button.object = rows[1]
  editor.removeKeyMappingAction(button)
  NotificationCenter.default.removeObserver(token)
}
`);
  if (said) {
    check("ST-2: the clicked row is gone when saving, another row selected", said[0], "a");
    check("ST-2: the clicked row is gone when saving, itself selected", said[1], "a");
  }
}

// ST-3, ST-4: the menu actions
{
  const said = run("menu", `import AppKit
${logger}
enum OSD { case foundSub(Int), downloadedSub(String) }
class Player {
  struct Info { var currentURL: URL?; var volume = 50.0 }
  var info = Info()
  var isSearchingOnlineSubtitle = false
  var loaded: [String] = []
  var messages = 0
  func loadExternalSubFile(_ u: URL) { loaded.append(u.lastPathComponent) }
  func sendOSD(_ m: OSD) { messages += 1 }
  func setVolume(_ v: Double) { info.volume = v }
}
enum OnlineSubtitle {
  static var done: (([URL]) -> Void)!
  static func search(forFile: URL, player: Player, providerID: String?, callback: @escaping ([URL]) -> Void) { done = callback }
}
class Handler: NSObject {
  let player = Player()
  ${cut(menu, "func menuChangeVolume(")}
  ${cut(menu, "func menuFindOnlineSub(")}
}
let h = Handler()
let item = NSMenuItem()
for step in [1.5, 5.0, -7.5] {
  item.representedObject = step
  h.menuChangeVolume(item)
  print(h.player.info.volume)
}
let subs = [URL(fileURLWithPath: "/s/a.srt")]
for next in ["a", "b"] {
  h.player.loaded = []; h.player.messages = 0
  h.player.info.currentURL = URL(fileURLWithPath: "/v/a")
  h.menuFindOnlineSub(item)
  h.player.info.currentURL = URL(fileURLWithPath: "/v/" + next)
  OnlineSubtitle.done(subs)
  print(h.player.loaded, h.player.messages, h.player.isSearchingOnlineSubtitle)
}
`);
  if (said) {
    check("ST-4: fractional and whole volume steps apply", said.slice(0, 3), ["51.5", "56.5", "49.0"]);
    check("ST-3: subtitles for the file still playing are loaded", said[3], '["a.srt"] 1 false');
    check("ST-3: subtitles for an earlier file are not", said[4], "[] 0 false");
  }
}

// ST-6: only the settings window's own scrolling is observed
{
  const found = settingsWindow.match(/NotificationCenter\.default\.addObserver\(self, selector: #selector\(scrolled\),[\s\S]*?object: \w+\)/);
  ok("the sources still observe scrolling", found !== null);
  const said = found && run("scroll", `import AppKit
class Window: NSObject {
  let contentView = NSClipView()
  var count = 0
  @objc func scrolled(_ n: Notification) { count += 1 }
  func observe() { ${found[0]} }
}
let w = Window()
w.observe()
NSClipView().setBoundsOrigin(NSPoint(x: 0, y: 10))
print(w.count)
w.contentView.setBoundsOrigin(NSPoint(x: 0, y: 10))
print(w.count)
`);
  if (said) check("ST-6: another view's scrolling is ignored, its own is seen", said.slice(0, 2), ["0", "1"]);
}

// UI2-3: the Shooter hash is unchanged, and a read that fails rejects instead of ending the app
{
  const sample = Buffer.from(Array.from({ length: 100000 }, (_, i) => (i * 7 + (i >> 8)) & 255));
  const file = path.join(work, "video.bin");
  fs.writeFileSync(file, sample);
  const small = path.join(work, "small.bin");
  fs.writeFileSync(small, sample.subarray(0, 100));
  const third = Math.floor(sample.length / 3);
  const offsets = [4096, third * 2, third, sample.length - 8192];
  const expected = offsets.map((o) => crypto.createHash("md5").update(sample.subarray(o, o + 4096)).digest("hex")).join(";");
  // A named pipe opens like a file, and seeking in it fails
  const unreadable = path.join(work, "pipe");
  spawnSync("/usr/bin/mkfifo", [unreadable]);

  const program = `import Foundation
import CryptoKit
extension Data { var md5: String { Insecure.MD5.hash(data: self).map { String(format: "%02x", $0) }.joined() } }
class Resolver<T> {
  var said = "nothing"
  func fulfill(_ v: T) { said = "\\(v)" }
  func reject(_ e: Swift.Error) { said = String("\\(e)".prefix { $0 != "(" }) }
}
struct Promise<T> { let resolver = Resolver<T>(); init(_ body: (Resolver<T>) -> Void) { body(resolver) } }
struct FileInfo: CustomStringConvertible { let hashValue: String; let path: String; var description: String { hashValue } }
enum Shooter {
  enum Error: Swift.Error { case cannotReadFile(Swift.Error), fileTooSmall(Int) }
  struct Fetcher {
    static let minimumFileSize = 12288
    let chunkSize = 4096
    ${cut(shooter, "func hash(_ url")}
  }
}
for path in CommandLine.arguments.dropFirst() {
  // A writer for a named pipe, so that opening it to read does not wait
  if path.hasSuffix("/pipe") { _ = open(path, O_RDWR) }
  print(Shooter.Fetcher().hash(URL(fileURLWithPath: path)).resolver.said)
}
`;
  const said = run("hash", program, [file, small]);
  if (said) check("UI2-3: hash and size limit are unchanged", said.slice(0, 2), [expected, "fileTooSmall"]);
  const failed = run("hashfail", program, [unreadable]);
  if (failed) check("UI2-3: an I/O error after the open rejects", failed[0], "cannotReadFile");
}

// UI4-4: a login reply that cannot be decoded is not logged
{
  const said = run("decode", `import Foundation
protocol Response: Decodable {}
struct LoginResponse: Response { let token: String; let status: Int; let user: String }
struct ErrorResponse: Response { let message: String }
struct HTTPResult {
  var headers: [String: String] = [:]
  var error: Swift.Error? = nil
  var ok = true
  var content: Data?
  var text: String?
  var statusCode: Int? = 200
  var reason = ""
}
struct Limiter { func processRateLimitHeaders(_ h: [String: String]) {} }
class Client {
  enum Error: Swift.Error { case callFailed(statusCode: Int?, message: String), errorResponse(response: ErrorResponse), contentMissing(statusCode: Int?) }
  enum Level { case error }
  let rateLimiter = Limiter()
  let decoder = JSONDecoder()
  var logged: [String] = []
  func log(_ s: String, level: Level = .error) { logged.append(s) }
  func formErrorIfHtmlResponse(_ r: HTTPResult) -> Swift.Error? { nil }
  func abandonUserSession() {}
  ${cut(openSub, "func decodeResponse<T>")}
}
let reply = #"{"token":"SECRET","status":200}"#
let client = Client()
do {
  _ = try client.decodeResponse(LoginResponse.self, from: HTTPResult(content: Data(reply.utf8), text: reply))
  print("decoded")
} catch { print("threw") }
print(client.logged.contains { $0.contains("LoginResponse") }, client.logged.contains { $0.contains("SECRET") })
`);
  if (said) check("UI4-4: the failure is logged without the token", said.slice(0, 2), ["threw", "true false"]);
}

finish("SETTINGS FIX");
