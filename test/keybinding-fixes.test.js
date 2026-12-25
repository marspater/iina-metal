"use strict";

// Key binding fixes. Functions are cut out of the sources and compiled with stand-ins for what they call.
//
//   node test/keybinding-fixes.test.js
//   IINA_SOURCE_REF=HEAD node test/keybinding-fixes.test.js   (the same checks against a revision)

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const translator = src.read("iina/KeyBindingTranslator.swift") || "";
const page = src.read("iina/SettingsPageKeyBindings.swift") || "";
const work = fs.mkdtempSync(path.join(os.tmpdir(), "keybinding-fixes-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const hasCompiler = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status === 0;

/** A whole function, signature included. */
function func(text, signature) {
  const body = src.functionBody(text, signature);
  ok("the sources still have " + signature, body !== null);
  return body === null ? "" : signature + body;
}

/** Signature up to the opening brace, then the body. */
function method(text, name) {
  const found = text.match(new RegExp("func " + name + "\\([^\\n]*\\{"));
  return found ? func(text, found[0].slice(0, -1).trimEnd() + " ") : func(text, "func " + name);
}

function run(name, main) {
  if (!hasCompiler) return skip(name, "no swiftc"), null;
  const file = path.join(work, name + ".swift");
  const binary = path.join(work, name);
  fs.writeFileSync(file, main);
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", binary, file], { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 600));
  if (built.status !== 0) return null;
  const said = spawnSync(binary, [work], { encoding: "utf8", timeout: 30000 });
  ok(name + ": runs to its end", said.status === 0, (said.stderr || "").slice(0, 600));
  return said.stdout;
}

// B5: empty and bare commands
{
  const from = translator.indexOf("  static private let UnsupportedCmdPrefix");
  const to = translator.indexOf("  static func string(fromCriteria");
  const cases = [[], ["no-osd"], ["cycle-values"], ["cycle-values", "pause", "yes", "no"]];
  const said = run("translator", `import Foundation
struct Template { init(string: String) throws {}; func render(_ d: [String: String]) throws -> String { "set \\(d["property"] ?? "-") \\(d["values"] ?? "-")" } }
extension Array { subscript(at i: Int) -> Element? { indices.contains(i) ? self[i] : nil } }
class KeyBindingTranslator {
  static let l10nDic = ["read.cycle-values": "x"]
  static let mpvCmdFormat = ["cycle-values": "command property values..."]
${translator.slice(from, to)}}
let cases: [[String]] = ${JSON.stringify(cases)}
for c in cases { print(KeyBindingTranslator.readableCommand(fromAction: c)); fflush(stdout) }
`);
  if (said !== null) check("B5: empty and bare commands return text", said.split("\n").slice(0, 4), ["", "no-osd", "set - ", "set pause yes no"]);
}

// B8: the real table and its real cells. A locked set shows no edit buttons, even in a reused cell, and is never written.
{
  // The bindings and column the editor gives its table, cut out of its initializer
  const from = page.indexOf("kbTableView.bind(.content");
  const column = "kbTableView.addTableColumn(column)";
  const wiring = page.slice(from, page.indexOf(column) + column.length);
  ok("the sources still set up the table", from > 0 && wiring.endsWith(column));
  const said = run("locked", `import AppKit
class KeyMapping: NSObject {
  var rawKey = "a"
  var attributedKeyForDisplay: NSAttributedString { NSAttributedString(string: rawKey) }
  var actionForDisplay = "quit"
  static func generateInputConf(from: [KeyMapping]) -> String { "written" }
}
enum KeyCodeHelper { static func escapeReservedMpvKeys(_ k: String) -> String { k } }
enum Utility { static func showAlert(_ k: String, sheetWindow: NSWindow?) {} }
enum Preference { enum Key { case displayKeyBindingRawValues }; static func bool(for: Key) -> Bool { false } }
class UIHelper { static let shared = UIHelper(); func localized(_ k: String) -> String { k } }
extension Notification.Name { static let iinaKeyBindingChanged = Notification.Name("c") }
extension NSUserInterfaceItemIdentifier { static let columnID = NSUserInterfaceItemIdentifier("c") }
extension CGFloat { static let itemCornerRadius: CGFloat = 4 }
extension NSImage { static func sf(_ name: String) -> NSImage? { NSImage(size: NSSize(width: 8, height: 8)) } }
struct Edges { static let vertical = Edges(); static func horizontal(_ v: CGFloat) -> Edges { Edges() } }
enum Axis { case y }
extension NSView {
  func size(width: CGFloat? = nil, height: CGFloat? = nil) {}
  @discardableResult func padding(_ e: Edges...) -> NSView { self }
  @discardableResult func center(_ a: Axis, with: NSView?) -> NSView { self }
}
extension NSButton { func setIconLabel(_ s: String) { setAccessibilityLabel(s) } }
extension Array { subscript(at i: Int) -> Element? { indices.contains(i) ? self[i] : nil } }
class ConfigEditor: NSObject {
  var editable = true
  let mappingController = NSArrayController()
  let kbTableView = NSTableView()
  var currentConfFilePath = CommandLine.arguments[1] + "/locked.conf"
  let view = NSView()
  func isCurrentConfigEditable() -> Bool { editable }
  func setKeybindingsForPlayerCore() {}
  func setUp() {
    ${wiring}
  }
  ${method(page, "saveToConfFile")}
  @objc fileprivate ${method(page, "removeKeyMappingAction")}
  @objc func editKeyMappingAction(_ sender: AnyObject) {}
  @objc func showHelpForLockedSetAction(_ sender: AnyObject) {}
}
${func(page, "extension ConfigEditor: NSTableViewDelegate, NSMenuDelegate ")}
${func(page, "fileprivate class KeyMappingCell: NSTableCellView ")}
${func(page, "fileprivate class ButtonWithObject : NSButton ")}
${func(page, "class RowView: NSTableRowView ")}

let editor = ConfigEditor()
editor.setUp()
let table = editor.kbTableView
// Never ordered front: it only gives the table a place to make its rows in
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200), styleMask: [], backing: .buffered, defer: true)
let scroll = NSScrollView(frame: window.contentView!.bounds)
scroll.documentView = table
window.contentView!.addSubview(scroll)

fileprivate func selectedCell() -> KeyMappingCell {
  table.layoutSubtreeIfNeeded()
  _ = table.rowView(atRow: 0, makeIfNecessary: true)
  let cell = table.view(atColumn: 0, row: 0, makeIfNecessary: true) as! KeyMappingCell
  table.selectRowIndexes([0], byExtendingSelection: false)
  return cell
}
func shown(_ cell: Any) {
  let c = cell as! KeyMappingCell
  print(!c.editButton.isHidden, !c.removeButton.isHidden, !c.lockHelpButton.isHidden)
}
func clickTrash(_ cell: Any) {
  let button = (cell as! KeyMappingCell).removeButton!
  _ = button.sendAction(button.action, to: button.target)
}
func state() { print(FileManager.default.fileExists(atPath: editor.currentConfFilePath), (editor.mappingController.arrangedObjects as! [Any]).count) }

editor.mappingController.add(contentsOf: [KeyMapping()])
editor.mappingController.setSelectionIndexes(IndexSet())
fileprivate let first = selectedCell()
shown(first)
// The set changes to a locked one and the table asks for the row again, which hands back the cell it had
editor.editable = false
table.reloadData(forRowIndexes: [0], columnIndexes: [0])
table.layoutSubtreeIfNeeded()
fileprivate let second = table.view(atColumn: 0, row: 0, makeIfNecessary: true) as! KeyMappingCell
print(first === second)
shown(second)
editor.saveToConfFile(Notification(name: .iinaKeyBindingChanged))
clickTrash(second)
state()
editor.editable = true
editor.saveToConfFile(Notification(name: .iinaKeyBindingChanged))
clickTrash(second)
state()
`);
  if (said !== null) {
    const lines = said.split("\n");
    check("B8: an editable set shows edit and trash", lines[0], "true true false");
    check("B8: the table reuses the cell for the locked set", lines[1], "true");
    check("B8: a reused cell hides edit and trash for a locked set", lines[2], "false false true");
    check("B8: a locked set is neither written nor changed", lines[3], "false 1");
    check("B8: an editable set still saves and removes", lines[4], "true 0");
  }
}

// B25: the import menu item, through the open panel's callback. A set named like a built-in one asks for
// another name, and the prompt says why.
{
  const menu = func(page, "private func addConfBtnAction()")
    .replace(/(NSMenu\.popUpContextMenu\(|menu\.popUp\(at:)[^\n]*/, "shown = menu");
  const tables = ["Base", "en"].map((l) => path.join(src.root, "iina", l + ".lproj", "Localizable.strings"));
  const said = run("import", `import AppKit
struct UI {
  enum Key { case text_NewKeyBindingSet, text_CreateAnEmptySet, text_DuplicateCurrentSet, text_ImportAnExistingConfigFile, text_ShowTheConfigFileIn }
  func localized(_ k: Key) -> String { "\\(k)" }
  func localized(_ k: String) -> String { k }
}
let ui = UI()
var prompts: [String] = []
var panels: [(URL) -> Void] = []
var asked = ""
enum Utility {
  static var userInputConfDirURL = URL(fileURLWithPath: CommandLine.arguments[1])
  static func quickOpenPanel(title: String, chooseDir: Bool, sheetWindow: NSWindow?, allowedFileTypes: [String], callback: @escaping (URL) -> Void) {
    asked = "\\(chooseDir) \\(allowedFileTypes)"
    panels.append(callback)
  }
  static func quickPromptPanel(_ key: String, validator: ((String) -> Int)?, sheetWindow: NSWindow?, callback: @escaping (String) -> Void) { prompts.append(key); callback("Renamed") }
  static func showAlert(_ k: String, arguments: [String], sheetWindow: NSWindow?) { print("alert") }
}
enum KC { static let defaultConfigs = ["IINA Default": "p"] }
// The app's own shorthand (Extensions.swift)
extension NSMenu {
  func addItem(withTitle title: String, action: Selector?, target: AnyObject?) {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
    item.target = target
    addItem(item)
  }
}
class ConfigEditor: NSObject {
  let view = NSView()
  var shown: NSMenu!
  let configNameValidator: (String) -> Int = { _ in 0 }
  func loadConfigFile(_ name: String) {
    print(name, FileManager.default.fileExists(atPath: Utility.userInputConfDirURL.appendingPathComponent(name + ".conf").path))
  }
  @objc func newConfFileAction(_ sender: AnyObject) {}
  @objc func duplicateConfFileAction(_ sender: AnyObject) {}
  @objc func showConfFileAction(_ sender: AnyObject) {}
  @objc ${menu}
  @objc ${method(page, "importConfigAction")}
  func chooseImport(_ url: URL) {
    addConfBtnAction()
    shown.performActionForItem(at: shown.indexOfItem(withTitle: "text_ImportAnExistingConfigFile"))
    panels.removeLast()(url)
  }
}
let source = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("source")
try! FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
_ = NSApplication.shared
let editor = ConfigEditor()
for name in ["IINA Default", "Mine"] {
  let url = source.appendingPathComponent(name + ".conf")
  try! "q quit".write(to: url, atomically: true, encoding: .utf8)
  editor.chooseImport(url)
}
print(asked)
print(prompts.count)
for table in ${JSON.stringify(tables)} {
  let strings = NSDictionary(contentsOfFile: table) as! [String: String]
  let message = prompts.first.flatMap { strings["alert." + $0 + ".message"] } ?? ""
  let title = prompts.first.flatMap { strings["alert." + $0 + ".title"] } ?? ""
  print(!title.isEmpty && message.contains("built-in"))
}
`);
  if (said !== null) {
    const lines = said.split("\n");
    check("B25: a built-in name is replaced, others are kept", lines.slice(0, 2), ["Renamed true", "Mine true"]);
    check("B25: the panel asks for a .conf file, and only the clash prompts", lines.slice(2, 4), ['false ["conf"]', "1"]);
    check("B25: the prompt says the name clashes with a built-in set, in Base and en", lines.slice(4, 6), ["true", "true"]);
  }
}

// N8: the config tables are declared once
check("N8: one declaration of the config tables",
  ["static let defaultConfigMap", "static var defaultConfigs", "static var userConfigs"].map((d) => page.split(d).length - 1),
  [1, 1, 1]);

// A control operated through accessibility has no current event. It must still work, not trap.
{
  const extensions = src.read("iina/Extensions.swift") || "";
  const playlist = src.read("iina/SidebarPlaylistPane.swift") || "";
  const audio = src.read("iina/SidebarAudioPane.swift") || "";
  // Absent before the fix: the old actions call AppKit's popup themselves
  const helper = src.functionBody(extensions, "func popUp(at view: NSView)");
  const said = run("noevent", `import Foundation
import CoreGraphics
typealias NSPoint = CGPoint
class NSEvent { enum EventType { case leftMouseDown, leftMouseDragged, leftMouseUp, keyDown }; var type: EventType; init(_ t: EventType) { type = t } }
struct App { var currentEvent: NSEvent? = nil; static let shared = App() }
var NSApp = App()
typealias NSApplication = App
class NSView { var isFlipped = false; var bounds = CGRect(x: 0, y: 0, width: 10, height: 10) }
class NSButton: NSView {}
class NSMenuItem { static func sectionHeader(title: String) -> NSMenuItem { NSMenuItem() }; static func separator() -> NSMenuItem { NSMenuItem() } }
class NSMenu {
  func addItem(_ item: NSMenuItem) {}
  func addItem(withTitle: String, action: Any?, target: AnyObject?) {}
  func addItem(withTitle: String, image: [String], action: Any?, target: AnyObject?, obj: Any?) {}
  func addItem(withTitle: String, action: Any?, keyEquivalent: String) {}
  static func popUpContextMenu(_ m: NSMenu, with: NSEvent, for: NSView) { print("menu at the click") }
  func popUp(positioning: NSMenuItem?, at: NSPoint, in: NSView) { print("menu at the control") }
${helper === null ? "" : "  func popUp(at view: NSView)" + helper}
}
func NSLocalizedString(_ k: String, comment: String) -> String { k }
struct UI { func localized(_ k: Key) -> String { "" }; enum Key { case text_NewKeyBindingSet, text_CreateAnEmptySet, text_DuplicateCurrentSet, text_ImportAnExistingConfigFile, text_ShowTheConfigFileIn, text_Uninstall, text_ShowInFinder } }
class Page {
  let ui = UI(), addConfBtn = NSButton()
  struct Plugin { let isExternal = false; let developmentLinks: [String] = [] }
  let plugin = Plugin(), listView = NSButton()
  ${method(page, "addConfBtnAction").replace(/#selector\(\w+\)/g, "0")}
  ${method(src.read("iina/SettingsPagePlugin.swift") || "", "actionsBtnAction").replace(/#selector\(\w+\)/g, "0")}
  ${method(playlist, "sortBtnAction").replace(/#selector\(\w+\)/g, "0")}
}
struct Slider { var doubleValue = 0.0 }
class Player { func setAudioDelay(_ v: Double) { print("delay \\(v)") } }
class Pane { var slider = Slider(), input = Slider(); let player = Player(); func updateIndicator() {}
  ${method(audio, "sliderAction")}
}
func press() { let p = Page(); p.addConfBtnAction(); p.actionsBtnAction(NSButton()); p.sortBtnAction(NSButton()) }
press()
let pane = Pane(); pane.slider.doubleValue = 0.33; pane.sliderAction(); fflush(stdout)
NSApp.currentEvent = NSEvent(.leftMouseDragged); pane.sliderAction()
NSApp.currentEvent = NSEvent(.leftMouseUp); press(); pane.sliderAction()
`);
  if (said !== null) check("menus open and the delay applies with no current event, and as before with one", said.trim().split("\n"),
    ["menu at the control", "menu at the control", "menu at the control", "delay 0.33",
     "menu at the click", "menu at the click", "menu at the click", "delay 0.35"]);
}

finish("KEY BINDING CHECKS");
