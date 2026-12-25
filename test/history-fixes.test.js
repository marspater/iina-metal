"use strict";

// Playback history: an unreadable file, progress of files played since launch, and what the History window acts on
// and keeps collapsed. The app's own code is compiled and run next to stand-ins for what it calls.
//
//   node test/history-fixes.test.js
//   IINA_SOURCE_REF=95f5fdc2 node test/history-fixes.test.js    (the sources before a fix)

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => {
  const text = src.read("iina/" + name);
  if (!text) ok("the sources still have iina/" + name, false);
  return text || "";
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), "history-fixes-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));

const hasCompiler = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status === 0;

/** Compiles `main` with files of iina/ and returns the JSON it prints, or null with a failed check. */
function run(name, main, files) {
  if (!hasCompiler) {
    skip(name, "no swiftc");
    return null;
  }
  const dir = path.join(work, name.replace(/\W+/g, "-"));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "main.swift"), main);
  const inputs = files.map((file) => {
    fs.writeFileSync(path.join(dir, file), read(file));
    return path.join(dir, file);
  });
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", path.join(dir, "run"), path.join(dir, "main.swift"), ...inputs], { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 600));
  if (built.status !== 0) return null;
  const said = spawnSync(path.join(dir, "run"), [dir], { encoding: "utf8", timeout: 30000 });
  ok(name + ": runs to its end", said.status === 0, (said.stderr || said.signal || `exit ${said.status}`).slice(0, 600));
  return said.status === 0 ? JSON.parse(said.stdout) : null;
}

/** The declaration starting with `head`, up to the line that closes it. */
function block(file, head) {
  const text = read(file);
  const start = text.indexOf("  " + head);
  const end = text.indexOf("\n  }\n", start);
  ok(file + " still has " + head, start >= 0 && end >= 0);
  return text.slice(start, end + 4);
}

// ---------------------------------------------------------------------------
// HistoryController
// ---------------------------------------------------------------------------

const STUBS = `import Foundation
struct Logger {
  enum Level { case debug, verbose, error }
  struct Subsystem {}
  struct Sub {}
  static func makeSubsystem(_ name: String, _ more: [String]) -> Subsystem { Subsystem() }
  static func isEmitting(_ level: Level) -> Bool { false }
  static func log(_ message: () -> String, level: Level = .debug, subsystem: Subsystem = Subsystem()) {}
}
class Lock {
  let lock = NSLock()
  func withLock<R>(_ body: () throws -> R) rethrows -> R { lock.lock(); defer { lock.unlock() }; return try body() }
}
class VideoTime {
  let second: Double
  var stringRepresentation: String { String(second) }
  init(_ second: Double) { self.second = second }
}
struct Preference { enum Key { case recordPlaybackHistory }; static func bool(for: Key) -> Bool { true } }
class MemoryUsage { static let shared = MemoryUsage(); func logUsage(_ message: String) {} }
var watchLater: [String: Double] = [:]
struct Utility {
  static let folder = URL(fileURLWithPath: CommandLine.arguments[1])
  static let playbackHistoryURL = folder.appendingPathComponent("shared.plist")
  static func mpvWatchLaterMd5(_ url: URL, _ ignorePath: Bool) -> String { url.lastPathComponent }
  static func playbackProgressFromWatchLater(_ md5: String) -> VideoTime? { watchLater[md5].map { VideoTime($0) } }
}
extension Notification.Name {
  static let iinaHistoryUpdated = Notification.Name("updated")
  static let iinaHistoryTaskFinished = Notification.Name("finished")
}
/// Returns once everything asked of the controller so far is done. The empty removal goes last on its queue at a high
/// priority, which also hurries what is ahead of it: at background priority a busy machine can leave it for minutes.
func wait(_ controller: HistoryController) {
  controller.remove([])
  repeat { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) } while controller.tasksOutstanding != 0
}
func emit(_ value: [String: Any]) {
  print(String(data: try! JSONSerialization.data(withJSONObject: value), encoding: .utf8)!)
}
let movie = URL(fileURLWithPath: "/films/a.mkv")
`;
const CONTROLLER = ["HistoryController.swift", "PlaybackHistory.swift", "Atomic.swift"];

{
  const said = run("unreadable history", STUBS + `
let file = Utility.folder.appendingPathComponent("history.plist")
try! Data("not an archive".utf8).write(to: file)
let controller = HistoryController(plistFileURL: file)
controller.add(movie, duration: 100, title: nil, false)
wait(controller)
let kept = try! FileManager.default.contentsOfDirectory(at: Utility.folder, includingPropertiesForKeys: nil)
  .contains { (try? String(contentsOf: $0, encoding: .utf8)) == "not an archive" }
emit(["kept": kept, "saved": HistoryController(plistFileURL: file).history.count])
`, CONTROLLER);
  if (said) check("B4: the unreadable file is kept and the new history is saved", [said.kept, said.saved], [true, 1]);
}

{
  // A file that cannot be read, such as for a moment on a failing disk, may still be whole
  const said = run("unread history", STUBS + `
let file = Utility.folder.appendingPathComponent("history.plist")
try! Data("older history".utf8).write(to: file)
try! FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: file.path)
let controller = HistoryController(plistFileURL: file)
controller.add(movie, duration: 100, title: nil, false)
wait(controller)
try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
emit(["there": (try? String(contentsOf: file, encoding: .utf8)) ?? "gone"])
`, CONTROLLER);
  if (said) check("a history file that could not be read stays where it was, unchanged", said.there, "older history");
}

{
  const said = run("progress", STUBS + `
let controller = HistoryController(plistFileURL: Utility.folder.appendingPathComponent("history.plist"))
func progress() -> Any { controller.history.first?.mpvProgress?.second ?? NSNull() }
watchLater["a.mkv"] = 30
controller.add(movie, duration: 100, title: nil, false)
wait(controller)
let first = progress()
watchLater = [:]  // mpv removes the file once it has resumed
controller.add(movie, duration: 100, title: nil, false)
wait(controller)
emit(["first": first, "replayed": progress(), "entries": controller.history.count])
`, CONTROLLER);
  if (said) check("B18: a played file has its progress, and a replay keeps it", [said.first, said.replayed, said.entries], [30, 30, 1]);
}

{
  const said = run("progress refresh", STUBS + `
let controller = HistoryController(plistFileURL: Utility.folder.appendingPathComponent("history.plist"))
controller.add(movie, duration: 100, title: nil, false)
wait(controller)
watchLater["a.mkv"] = 55
controller.refreshProgress(movie, false)
wait(controller)
emit(["progress": controller.history.first?.mpvProgress?.second ?? 0])
`, CONTROLLER);
  if (said) check("B18: progress is read again after the watch later file is written", said, { progress: 55 });
}

// The player and History together: what a replay that ends without a new watch later file leaves in the list.
{
  const core = read("PlayerCore.swift");
  /** A declaration of PlayerCore, or nothing for a revision without it, so that the check fails and not the build. */
  const member = (head) => {
    const start = core.indexOf("  " + head);
    if (start < 0) return "";
    return core.slice(start, core.indexOf("\n  }\n", start) + 4);
  };
  const added = core.match(/\n {6}HistoryController\.shared\.add\(url,[^\n]*\n[^\n]*\n( {6}historyURL = url\n)?/);
  ok("the sources still add a loaded file to History", !!added);
  const said = run("replay to the end", STUBS + `
enum State { case playing, loading, starting }
struct Info { var state = State.playing; var shouldAutoLoadFiles = false }
final class PlayerCore {
  var info = Info()
  var receivedEndFileWhileLoading = false
  let ignorePathInWatchLaterConfig = false
${core.includes("  private var historyURL") ? "  var historyURL: URL?" : ""}
${member("func fileEnded(").replace("HistoryController.shared", "controller")}
  func loaded(_ url: URL) {
    let duration = VideoTime(100), titleToUse: String? = nil
${added ? added[0].replace("HistoryController.shared", "controller") : ""}
  }
}
let controller = HistoryController(plistFileURL: Utility.folder.appendingPathComponent("history.plist"))
func progress() -> Any { controller.history.first?.mpvProgress?.second ?? NSNull() }
watchLater["a.mkv"] = 30
let player = PlayerCore()
player.loaded(movie)
wait(controller)
watchLater = [:]  // mpv removes the file once it has resumed, and writes none at the end
player.loaded(movie)
wait(controller)
let during = progress()
player.fileEnded(false)
wait(controller)
emit(["during": during, "ended": progress()])
`, CONTROLLER);
  if (said) check("a replay keeps its progress while it plays, and ends with what is on disk", [said.during, said.ended], [30, null]);
}

// ---------------------------------------------------------------------------
// HistoryWindowController
// ---------------------------------------------------------------------------

{
  const said = run("selected rows", `import Foundation
struct PlaybackHistory { let row: Int }
class Outline {
  var selectedRowIndexes = IndexSet()
  var clickedRow = -1
  func item(atRow row: Int) -> Any? { row >= 0 ? PlaybackHistory(row: row) : nil }
}
class Window {
  let outlineView = Outline()
${block("HistoryWindowController.swift", "private var selectedEntries")}
  func rows(_ selected: [Int], clicked: Int) -> [Int] {
    outlineView.selectedRowIndexes = IndexSet(selected)
    outlineView.clickedRow = clicked
    return selectedEntries.map { $0.row }
  }
}
let window = Window()
let said = ["outside": window.rows([1], clicked: 3), "inside": window.rows([1, 3], clicked: 3),
            "keyboard": window.rows([1, 3], clicked: -1), "nothing": window.rows([], clicked: -1)]
print(String(data: try! JSONSerialization.data(withJSONObject: said), encoding: .utf8)!)
`, []);
  if (said) {
    check("B2: a right click outside the selection acts on the clicked row only", said.outside, [3]);
    check("B2: a right click inside the selection acts on the selection", said.inside, [1, 3]);
    check("B3: without a clicked row the selection is used", [said.keyboard, said.nothing], [[1, 3], []]);
  }
}

{
  const text = read("HistoryWindowController.swift");
  const state = text.split("\n").filter((line) => /^ {2}private var (collapsedGroups|isShowingSearch)\b/.test(line)).join("\n");
  const said = run("collapsed groups", `import Foundation
struct PlaybackHistory { let name: String; let url = URL(fileURLWithPath: "/a") }
class HistoryController {
  static let shared = HistoryController()
  class Box { func withLock<R>(_ body: ([PlaybackHistory]) -> R) -> R { body([PlaybackHistory(name: "x")]) } }
  let historyBox = Box()
}
class Outline {
  var keys: () -> [String] = { [] }
  var collapsed: Set<String> = []
  var numberOfRows = 1
  func reloadData() {}
  func expandItem(_ item: Any?, expandChildren: Bool) { collapsed = [] }
  func collapseItem(_ item: Any?) { collapsed.insert(item as! String) }
  func numberOfChildren(ofItem item: Any?) -> Int { keys().count }
  func child(_ index: Int, ofItem item: Any?) -> Any { keys()[index] }
  func isItemExpanded(_ item: Any?) -> Bool { !collapsed.contains(item as! String) }
}
class Field { var stringValue = "" }
class Item { let searchField = Field() }
class Label { var stringValue = ""; var isHidden = false }
struct UIHelper { static let shared = UIHelper(); func localized(_ key: String) -> String { key } }
class Window {
  enum SearchOption { case filename, fullPath }
  let outlineView = Outline()
  var searchToolbarItem: Item? = Item()
  var searchOption = SearchOption.filename
  var historyDataKeys: [String] = []
  let emptyHistoryLabel = Label()
${state}
  func prepareData(fromHistory list: [PlaybackHistory]? = nil) { historyDataKeys = ["today", "yesterday"] }
  func adjustTimeColumnMinWidth() {}
  func updateExpandCollapseSegmentState() {}
${block("HistoryWindowController.swift", "func reloadData()").replace("HistoryController.shared.$history.withLock", "HistoryController.shared.historyBox.withLock")}
}
let window = Window()
window.outlineView.keys = { window.historyDataKeys }
window.reloadData()
window.outlineView.collapsed = ["yesterday"]
window.reloadData()
let updated = window.outlineView.collapsed.sorted()
window.searchToolbarItem!.searchField.stringValue = "x"
window.reloadData()
let searching = window.outlineView.collapsed.sorted()
window.reloadData()
window.searchToolbarItem!.searchField.stringValue = ""
window.reloadData()
let said = ["updated": updated, "searching": searching, "after": window.outlineView.collapsed.sorted()]
print(String(data: try! JSONSerialization.data(withJSONObject: said), encoding: .utf8)!)
`, []);
  if (said) check("N8: a collapsed group stays collapsed over updates and a search", [said.updated, said.searching, said.after], [["yesterday"], [], ["yesterday"]]);
}

finish("playback history checks");
