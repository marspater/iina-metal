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

// B8: a locked set is never written and shows no edit buttons
{
  const said = run("locked", `import Foundation
class Button { var isHidden = false }
class Editor { var editable = false; func isCurrentConfigEditable() -> Bool { editable } }
class Cell {
  let editor = Editor()
  let editButton = Button(), removeButton = Button(), lockHelpButton = Button()
  ${method(page, "selectionChanged")}
}
class KeyMapping { var rawKey = "a"
  static func generateInputConf(from: [KeyMapping]) -> String { "written" } }
enum KeyCodeHelper { static func escapeReservedMpvKeys(_ k: String) -> String { k } }
enum Utility { static func showAlert(_ k: String, sheetWindow: Int?) {} }
class Controller { var filterPredicate: NSPredicate?; var arrangedObjects: Any = [KeyMapping()]; var removed = 0
  func remove(_ o: Any) { removed += 1 } }
class ButtonWithObject { var object: KeyMapping? = KeyMapping() }
extension Notification.Name { static let iinaKeyBindingChanged = Notification.Name("c") }
class ConfigEditor {
  var editable = false
  let mappingController = Controller()
  var currentConfFilePath = CommandLine.arguments[1] + "/locked.conf"
  let view = (window: Int?.none, ())
  func isCurrentConfigEditable() -> Bool { editable }
  func setKeybindingsForPlayerCore() {}
  ${method(page, "saveToConfFile")}
  ${method(page, "removeKeyMappingAction")}
}
let cell = Cell()
cell.editor.editable = true
cell.selectionChanged(true)
cell.editor.editable = false
cell.selectionChanged(true)
print(cell.editButton.isHidden, cell.removeButton.isHidden, cell.lockHelpButton.isHidden)
let editor = ConfigEditor()
editor.saveToConfFile(Notification(name: .iinaKeyBindingChanged))
editor.removeKeyMappingAction(ButtonWithObject())
print(FileManager.default.fileExists(atPath: editor.currentConfFilePath), editor.mappingController.removed)
editor.editable = true
editor.saveToConfFile(Notification(name: .iinaKeyBindingChanged))
editor.removeKeyMappingAction(ButtonWithObject())
print(FileManager.default.fileExists(atPath: editor.currentConfFilePath), editor.mappingController.removed)
`);
  if (said !== null) {
    const lines = said.split("\n");
    check("B8: a reused cell hides edit and trash for a locked set", lines[0], "true true false");
    check("B8: a locked set is neither written nor changed", lines[1], "false 0");
    check("B8: an editable set still saves and removes", lines[2], "true 1");
  }
}

// B25: importing a set named like a built-in one asks for another name
{
  const said = run("import", `import Foundation
struct UI { func localized(_ k: String) -> String { k } }
let ui = UI()
enum Utility {
  static var userInputConfDirURL = URL(fileURLWithPath: CommandLine.arguments[1])
  static var picked = URL(fileURLWithPath: "/")
  static func quickOpenPanel(title: String, chooseDir: Bool, sheetWindow: Int?, allowedFileTypes: [String], callback: @escaping (URL) -> Void) { callback(picked) }
  static func quickPromptPanel(_ key: String, validator: ((String) -> Int)?, sheetWindow: Int?, callback: @escaping (String) -> Void) { callback("Renamed") }
  static func showAlert(_ k: String, arguments: [String], sheetWindow: Int?) { print("alert") }
}
enum KC { static let defaultConfigs = ["IINA Default": "p"] }
class ConfigEditor {
  let view = (window: Int?.none, ())
  let configNameValidator: (String) -> Int = { _ in 0 }
  func loadConfigFile(_ name: String) {
    print(name, FileManager.default.fileExists(atPath: Utility.userInputConfDirURL.appendingPathComponent(name + ".conf").path))
  }
  ${method(page, "importConfigAction")}
}
let source = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("source")
try! FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
for name in ["IINA Default", "Mine"] {
  Utility.picked = source.appendingPathComponent(name + ".conf")
  try! "q quit".write(to: Utility.picked, atomically: true, encoding: .utf8)
  ConfigEditor().importConfigAction(0)
}
`);
  if (said !== null) check("B25: a built-in name is replaced, others are kept", said.split("\n").slice(0, 2), ["Renamed true", "Mine true"]);
}

// N8: the config tables are declared once
check("N8: one declaration of the config tables",
  ["static let defaultConfigMap", "static var defaultConfigs", "static var userConfigs"].map((d) => page.split(d).length - 1),
  [1, 1, 1]);

finish("KEY BINDING CHECKS");
