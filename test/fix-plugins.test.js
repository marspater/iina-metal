"use strict";

// Plugin API, plugin store and iina-plugin defects: crashes on missing arguments, a child that fills a
// pipe, a panel that is never freed, and a command-line tool that deletes or keeps the wrong files.
// The production Swift is compiled against small stubs and run.
//
//   node test/fix-plugins.test.js
//   IINA_SOURCE_REF=HEAD node test/fix-plugins.test.js    (the same checks on another revision)

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { check, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => src.read(name) || "";
const work = fs.mkdtempSync(path.join(os.tmpdir(), "fix-plugins-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));

if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) {
  skip("plugin fixes", "no swiftc");
  finish("PLUGIN FIX CHECKS");
}

/** The declaration starting with `head`, through its closing brace at the same indentation. */
function whole(source, head) {
  const at = source.indexOf(head);
  if (at < 0) return "";
  const indent = source.slice(source.lastIndexOf("\n", at) + 1, at);
  const end = source.indexOf("\n" + indent + "}\n", at);
  return source.slice(at, end + indent.length + 2);
}

function swiftc(args) {
  return spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", ...args], { encoding: "utf8" });
}

/** Compiles `main` with `files` of the sources, runs it, and checks each `name=true` line it prints. */
function run(title, main, files, expected) {
  const dir = path.join(work, title.replace(/\W+/g, "-"));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "main.swift"), main);
  const inputs = files.map((file) => {
    const copy = path.join(dir, path.basename(file));
    // The app's bridging header imports AppKit for every file; a file may rely on it.
    fs.writeFileSync(copy, "import Cocoa\n" + read(file));
    return copy;
  });
  const built = swiftc(["-o", path.join(dir, "run"), path.join(dir, "main.swift"), ...inputs]);
  ok(title + ": compiles", built.status === 0, (built.stderr || "").slice(0, 900));
  if (built.status !== 0) return;
  const said = spawnSync(path.join(dir, "run"), [], { encoding: "utf8", timeout: 30000 });
  ok(title + ": runs to its end", said.status === 0, (said.stderr || "").slice(0, 600));
  const got = Object.fromEntries(said.stdout.split("\n").filter(Boolean).map((line) => line.split("=")));
  for (const name of expected) check(title + ": " + name, got[name], "true");
}

// ---------------------------------------------------------------------------
// The plugin API from JavaScript
// ---------------------------------------------------------------------------

const API_STUBS = `
import Cocoa
import JavaScriptCore

protocol EventCallable { func call(withArguments args: [Any]) }
class EventController {
  struct Name: Hashable {
    let raw: String
    init(_ raw: String) { self.raw = raw }
  }
  var listeners: [Name: [String: EventCallable]] = [:]
  func addListener(_ callback: EventCallable, for name: Name) -> String { listeners[name, default: [:]]["1"] = callback; return "1" }
  func removeListener(_ id: String, for name: Name) -> Bool { listeners[name]?.removeValue(forKey: id) != nil }
}
class MPV { func observeForPlugin(property: String) {} }
class PlayerCore {
  let events = EventController()
  let mpv = MPV()
}
class JavascriptPluginInstance { var menuItems: [JavascriptPluginMenuItem] = [] }
class JavascriptAPI: NSObject {
  var player: PlayerCore! = PlayerCore()
  var pluginInstance: JavascriptPluginInstance! = JavascriptPluginInstance()
  func throwError(withMessage message: String) {
    JSContext.current()!.exception = JSValue(newErrorFromMessage: message, in: JSContext.current()!)
  }
  func cleanUp(_ instance: JavascriptPluginInstance) {}
  func log(_ message: String, level: Logger.Level = .debug) {}
}
enum Logger {
  enum Level { case debug, warning, error }
  static func log(_ message: String, level: Level = .debug) {}
}
enum KeyCodeHelper { static func macOSKeyEquivalent(from: String) -> (String, NSEvent.ModifierFlags)? { nil } }
enum Utility { static func executeOnMainThread(_ block: () -> Void) { block() } }
class AppDelegate {
  class Menu { func updatePluginMenu() {} }
  static let shared = AppDelegate()
  var menuController: Menu?
}
extension Array { subscript(at index: Int) -> Element? { indices.contains(index) ? self[index] : nil } }
`;

const API_FILES = ["iina/JavascriptAPIEvent.swift", "iina/JavascriptAPIMenu.swift", "iina/JavascriptPluginMenuItem.swift"];

run(
  "event names",
  `${API_STUBS}
let context = JSContext()!
context.setObject(JavascriptAPIEvent(), forKeyedSubscript: "event" as NSString)
for name in ["", ".", "..", "mpv"] {
  let said = context.evaluateScript("try { event.on('\\(name)', function () {}); 'accepted' } catch (e) { e.message }")!.toString()!
  print("\\"\\(name)\\" is a syntax error=\\(said.hasPrefix("Incorrect event name syntax"))")
}
print("a full name is accepted=\\(context.evaluateScript("event.on('mpv.file-loaded', function () {})")!.toString() == "1")")
`,
  API_FILES,
  ['"" is a syntax error', '"." is a syntax error', '".." is a syntax error', '"mpv" is a syntax error', "a full name is accepted"]
);

run(
  "missing menu item",
  `${API_STUBS}
let context = JSContext()!
let menu = JavascriptAPIMenu()
context.setObject(menu, forKeyedSubscript: "menu" as NSString)
for argument in ["null", "undefined", ""] {
  let said = context.evaluateScript("try { menu.addItem(\\(argument)); 'accepted' } catch (e) { e.message }")!.toString()!
  print("addItem(\\(argument)) is an error=\\(said == "menu.addItem requires a menu item.")")
}
print("and adds nothing=\\(menu.pluginInstance.menuItems.isEmpty)")
context.evaluateScript("var parent = menu.item('a', null, {})")
let same = context.evaluateScript("parent.addSubMenuItem(null) === parent && parent.addSubMenuItem() === parent")!
print("addSubMenuItem without an item returns the item=\\(same.toBool() && context.exception == nil)")
context.evaluateScript("parent.addSubMenuItem(menu.separator()); menu.addItem(parent)")
let added = menu.pluginInstance.menuItems
print("real items are still added=\\(added.count == 1 && added.first?.items.count == 1)")
`,
  API_FILES,
  [
    "addItem(null) is an error",
    "addItem(undefined) is an error",
    "addItem() is an error",
    "and adds nothing",
    "addSubMenuItem without an item returns the item",
    "real items are still added",
  ]
);

// The virtual machine keeps a menu action alive until it is told otherwise.
run(
  "removing a menu item",
  `${API_STUBS}
final class Machine: JSVirtualMachine {
  var released: Set<ObjectIdentifier> = []
  override func removeManagedReference(_ object: Any!, withOwner owner: Any!) {
    released.insert(ObjectIdentifier(object as AnyObject))
    super.removeManagedReference(object, withOwner: owner)
  }
}
let machine = Machine()!
let context = JSContext(virtualMachine: machine)!
let menu = JavascriptAPIMenu()
context.setObject(menu, forKeyedSubscript: "menu" as NSString)
context.evaluateScript("""
  var leaf = menu.item('leaf', function () {}, {})
  var middle = menu.item('middle', function () {}, {}).addSubMenuItem(leaf)
  menu.addItem(menu.item('top', function () {}, {}).addSubMenuItem(middle))
  """)
let top = menu.pluginInstance.menuItems[0]
let actions = [top, top.items[0], top.items[0].items[0]].map { ObjectIdentifier($0.action!) }
print("the item is removed=\\(context.evaluateScript("menu.removeAt(0)")!.toBool() && menu.pluginInstance.menuItems.isEmpty)")
print("with the actions of its whole submenu=\\(actions.allSatisfy { machine.released.contains($0) })")
context.evaluateScript("""
  var shared = menu.item('shared', function () {}, {})
  menu.addItem(menu.item('one', function () {}, {}).addSubMenuItem(shared))
  menu.addItem(menu.item('two', function () {}, {}).addSubMenuItem(shared))
  """)
let action = ObjectIdentifier(menu.pluginInstance.menuItems[0].items[0].action!)
context.evaluateScript("menu.removeAt(0)")
print("an item also in another menu keeps its action=\\(!machine.released.contains(action))")
context.evaluateScript("menu.removeAllItems()")
print("until that one goes too=\\(machine.released.contains(action))")
`,
  API_FILES,
  ["the item is removed", "with the actions of its whole submenu", "an item also in another menu keeps its action", "until that one goes too"]
);

// ---------------------------------------------------------------------------
// A child that writes more than a pipe holds
// ---------------------------------------------------------------------------

run(
  "app Process.run",
  `
import Foundation
${whole(read("iina/Extensions.swift"), "extension Process {")}
let result = Process.run(["/bin/sh", "-c", "yes | head -c 200000 >&2; yes | head -c 300000; exit 3"])
print("returns with the status=\\(result.process.terminationStatus == 3)")
let size: (Any) -> Int = { ($0 as? Data)?.count ?? ($0 as! Pipe).fileHandleForReading.readDataToEndOfFile().count }
print("keeps all of stdout=\\(size(result.stdout) == 300000)")
print("keeps all of stderr=\\(size(result.stderr) == 200000)")
`,
  [],
  ["returns with the status", "keeps all of stdout", "keeps all of stderr"]
);

// ---------------------------------------------------------------------------
// Simple mode content is applied once
// ---------------------------------------------------------------------------

for (const file of ["PluginOverlayView.swift", "PluginStandaloneWindow.swift"]) {
  const view = read("iina/" + file);
  run(
    "simple mode " + file.replace(".swift", ""),
    `
struct WKWebView {}
struct WKNavigation {}
class PlayerWindowController {
  class Player { class Events { enum Name { case pluginOverlayLoaded }; func emit(_ name: Name) {} }; let events = Events() }
  let player = Player()
}
class Window { var windowController: AnyObject? }
final class View {
  var isEnteringSimpleMode = true
  var pendingStyle: String?, pendingContent: String?, sentInsets: String?
  var window: Window?
  var applied: [String] = []
  func updateInsets() {}
  func _simpleModeSetStyle(_ style: String) { applied.append(style) }
  func _simpleModeSetContent(_ content: String) { applied.append(content) }
  ${whole(view, "func setSimpleModeStyle(")}
  ${whole(view, "func setSimpleModeContent(")}
  ${whole(view, "func webView(_ webView: WKWebView, didFinish")}
}
let view = View()
view.setSimpleModeStyle("style")
view.setSimpleModeContent("content")
view.webView(WKWebView(), didFinish: nil as WKNavigation?)
print("what was set while loading is applied=\\(view.applied == ["style", "content"])")
view.applied = []
view.isEnteringSimpleMode = true
view.webView(WKWebView(), didFinish: nil as WKNavigation?)
print("the next simple mode page does not get it again=\\(view.applied.isEmpty)")
`.replace(/didFinish: nil as WKNavigation\?/g, "didFinish: WKNavigation()"),
    [],
    ["what was set while loading is applied", "the next simple mode page does not get it again"]
  );
}

// ---------------------------------------------------------------------------
// The Get Plugins panel is freed: the real panel, and the real button action that opens it
// ---------------------------------------------------------------------------

{
  const store = read("iina/PluginStorePanel.swift");
  const keys = [...new Set([...store.matchAll(/\.(text_\w+)/g)].map((m) => m[1]))];
  run(
    "plugin store panel",
    `
import AppKit
// Layout does not matter here.
extension CGFloat { ${[...new Set(store.match(/\.\w+(?:Margin|CornerRadius)\b/g))].map((n) => "static let " + n.slice(1) + ": CGFloat = 8").join("; ")} }
struct ALConstraint {
  static let bottom = ALConstraint()
  static func bottom(_ value: CGFloat) -> ALConstraint { .bottom }
  static func top(_ value: CGFloat) -> ALConstraint { .bottom }
  static func horizontal(_ value: CGFloat) -> ALConstraint { .bottom }
  static func trailing(_ value: CGFloat) -> ALConstraint { .bottom }
}
extension NSView {
  @discardableResult func padding(_ constraints: ALConstraint...) -> Self { self }
  @discardableResult func spacing(_ constraints: ALConstraint..., to view: NSView) -> Self { self }
}
struct SettingsUIHelper {
  enum Key { case ${keys.join(", ")} }
  static let sharedUI = SettingsUIHelper()
  func localized(_ key: Key) -> String { "\\(key)" }
}
class JavascriptPlugin {
  var identifier = ""
  static var plugins: [JavascriptPlugin] = []
}
// Holds its window, as the real one does.
class PluginManager {
  let window: NSWindow
  init(window: NSWindow) { self.window = window }
  func install(gitHubString: String) async {}
}
class SheetHost {
  var completion: ((Int) -> Void)?
  var panel: NSWindow?
  func beginSheet(_ panel: NSWindow, completionHandler: @escaping (Int) -> Void) { self.panel = panel; completion = completionHandler }
}
class Page {
  class List { func reload() {} }
  let listView = List()
}
@MainActor final class Opener {
  class View { var window: SheetHost? = SheetHost() }
  let view = View()
  let page = Page()
  ${whole(read("iina/SettingsPagePlugin.swift"), "@IBAction func installPluginFromGitHub").replace("@IBAction ", "")}
}

@MainActor func openAndDismiss(installing: Bool) async -> Bool {
  let button = Opener()
  weak var panel: NSWindow?
  autoreleasepool {
    button.installPluginFromGitHub(0)
    panel = button.view.window!.panel
  }
  if installing { await (panel as! PluginStorePanel).install("owner/repo") }
  // What AppKit does when the sheet ends: it calls the handler and lets go of the sheet.
  autoreleasepool {
    button.view.window!.completion!(1)
    button.view.window = nil
  }
  return panel == nil
}

let opened = await openAndDismiss(installing: false)
print("a dismissed panel is freed=\\(opened)")
let installed = await openAndDismiss(installing: true)
print("also after an install attempt=\\(installed)")
`,
    ["iina/PluginStorePanel.swift", "iina/Regex.swift"],
    ["a dismissed panel is freed", "also after an install attempt"]
  );
}

// ---------------------------------------------------------------------------
// iina-plugin, built as the Swift 6 tool it is, with a Mustache stand-in that copies the template
// ---------------------------------------------------------------------------

function buildTool() {
  const dir = path.join(work, "tool");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "Mustache.swift"), `
import Foundation
public struct Template {
  let text: String
  public init(path: String) throws { text = try String(contentsOfFile: path, encoding: .utf8) }
  public func render(_ data: [String: Any]) throws -> String { text }
}
`);
  fs.writeFileSync(path.join(dir, "main.swift"), read("iina-plugin/main.swift"));
  const module = spawnSync("/usr/bin/xcrun", ["swiftc", "-emit-library", "-static", "-emit-module", "-parse-as-library",
    "-module-name", "Mustache", "Mustache.swift", "-o", "libMustache.a"], { cwd: dir, encoding: "utf8" });
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-swift-version", "6", "-I", ".", "-L", ".", "-lMustache",
    "main.swift", "-o", "iina-plugin"], { cwd: dir, encoding: "utf8" });
  ok("iina-plugin: compiles", module.status === 0 && built.status === 0, ((module.stderr || "") + (built.stderr || "")).slice(0, 900));
  return built.status === 0 ? path.join(dir, "iina-plugin") : null;
}

/** A template archive whose one top folder is `top`. */
function template(top) {
  const dir = path.join(work, "template-" + top);
  fs.mkdirSync(path.join(dir, top), { recursive: true });
  fs.writeFileSync(path.join(dir, top, ".file-list"), "Info.json\n");
  fs.writeFileSync(path.join(dir, top, "Info.json.template"), `{ "from": "${top}" }\n`);
  const zip = path.join(dir, top + ".zip");
  spawnSync("/usr/bin/zip", ["-rq", zip, top], { cwd: dir });
  return zip;
}

async function checkTool() {
  const tool = buildTool();
  if (!tool) return;
  const project = path.join(work, "project");
  fs.mkdirSync(project);
  const env = { ...process.env, no_proxy: "127.0.0.1", NO_PROXY: "127.0.0.1", PROJECT: project };
  const cli = (args, options = {}) =>
    spawnSync(tool, args, { cwd: project, env, encoding: "utf8", input: "", timeout: 30000, ...options });
  const exists = (...parts) => fs.existsSync(path.join(project, ...parts));

  // Stands in for curl: another process makes the folder while the download runs, which then fails.
  const fakeCurl = (name, script) => {
    const bin = path.join(work, name);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "curl"), "#!/bin/sh\n" + script, { mode: 0o755 });
    return { ...env, PATH: bin + ":" + env.PATH };
  };
  cli(["new", "taken", "--url=file:///unused.zip"], {
    env: fakeCurl("fake-mkdir", 'mkdir "$PROJECT/taken" && echo keep > "$PROJECT/taken/keep.txt"\nexit 22\n'),
  });
  check("new: a failure keeps a folder it did not create", exists("taken", "keep.txt"), true);

  const noisy = cli(["new", "noisy", "--url=file:///unused.zip"], {
    env: fakeCurl("fake-noise", "yes | head -c 200000 >&2\nexit 22\n"),
  });
  check("new: a download that fills a pipe still ends", noisy.status, 1, String(noisy.error || ""));

  const first = cli(["new", "a", "--url=file://" + template("one")]);
  const second = cli(["new", "b", "--url=file://" + template("two")]);
  check("new: two templates one after the other both work", [first.status, second.status], [0, 0], second.stdout);
  check("new: each plugin comes from its own template",
    exists("b", "Info.json") && fs.readFileSync(path.join(project, "b", "Info.json"), "utf8").includes('"two"'), true);

  const zip = fs.readFileSync(template("moved"));
  const server = http.createServer((request, response) => {
    if (request.url === "/template.zip") response.writeHead(302, { Location: "/moved.zip" }).end();
    else response.writeHead(200).end(zip);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/template.zip`;
  const status = await new Promise((resolve) => {
    const child = spawn(tool, ["new", "redirected", "--url=" + url], { cwd: project, env, stdio: "ignore", timeout: 30000 });
    child.on("close", resolve);
  });
  server.close();
  check("new: --url follows a redirect", status, 0);

  fs.mkdirSync(path.join(project, "plug"));
  fs.writeFileSync(path.join(project, "plug", "Info.json"), '{ "version": "1.0" }');
  fs.writeFileSync(path.join(project, "plug", "old.js"), "");
  const packed = cli(["pack", "plug"]);
  fs.rmSync(path.join(project, "plug", "old.js"));
  const again = cli(["pack", "plug"], { input: "y\n" });
  const listed = spawnSync("/usr/bin/unzip", ["-Z1", path.join(project, "plug-1.0.iinaplgz")], { encoding: "utf8" }).stdout;
  // zip cannot read this one
  fs.writeFileSync(path.join(project, "plug", "locked.js"), "", { mode: 0 });
  const before = fs.readFileSync(path.join(project, "plug-1.0.iinaplgz"));
  check("pack: a failure is reported", cli(["pack", "plug"], { input: "y\n" }).status, 1);
  check("pack: a failure keeps the old package and leaves nothing behind",
    [fs.readFileSync(path.join(project, "plug-1.0.iinaplgz")).equals(before), fs.readdirSync(project).filter((n) => n.startsWith("plug-1.0"))],
    [true, ["plug-1.0.iinaplgz"]]);
  fs.rmSync(path.join(project, "plug", "locked.js"));
  const inside = { cwd: path.join(project, "plug"), input: "y\n" };
  cli(["pack", "."], inside);
  cli(["pack", "."], inside);
  check("pack: a package made inside the plugin folder does not hold the previous one",
    spawnSync("/usr/bin/unzip", ["-Z1", path.join(project, "plug", "plug-1.0.iinaplgz")], { encoding: "utf8" }).stdout.trim().split("\n"), ["Info.json"]);
  const odd = path.join(project, "p[1] a*b?");
  fs.mkdirSync(odd);
  fs.writeFileSync(path.join(odd, "Info.json"), '{ "version": "1.0" }');
  cli(["pack", "."], { cwd: odd, input: "y\n" });
  cli(["pack", "."], { cwd: odd, input: "y\n" });
  const oddCopy = path.join(project, "odd.zip");
  fs.copyFileSync(path.join(odd, "p[1] a*b?-1.0.iinaplgz"), oddCopy);
  check("pack: nor with pattern characters in the folder's name",
    spawnSync("/usr/bin/unzip", ["-Z1", oddCopy], { encoding: "utf8" }).stdout.trim().split("\n"), ["Info.json"]);
  fs.mkdirSync(path.join(project, "c# plug"));
  fs.writeFileSync(path.join(project, "c# plug", "Info.json"), '{ "version": "1.0" }');
  check("pack: an absolute path with special characters works", cli(["pack", path.join(project, "c# plug")]).status, 0);
  check("pack: both runs succeed", [packed.status, again.status], [0, 0], again.stdout);
  check("pack: overwriting drops a file deleted since", listed.trim().split("\n"), ["Info.json"]);
}

checkTool().then(() => finish("PLUGIN FIX CHECKS"));
