"use strict";

// Plugin host fixes. The code under test is cut out of the sources, compiled next to stand-ins for what it
// calls, and run. IINA_SOURCE_REF=<rev> runs the same checks on an older revision.
//
//   node test/plugin-host-fixes.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => src.read("iina/" + name) || "";

/** A declaration with its braces, or "" where this revision has none. */
function whole(text, signature) {
  const start = text.indexOf(signature);
  const body = start < 0 ? null : src.functionBody(text, signature);
  return body ? text.slice(start, text.indexOf(body, start) + body.length) : "";
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-host-fixes-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const hasCompiler = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status === 0;

/** Compiles `main` with files of iina/ and checks every "name=true|false" line it prints. */
function run(title, main, files, expected) {
  if (!hasCompiler) return skip(title, "no swiftc");
  const dir = path.join(work, title.replace(/\W+/g, "-"));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "main.swift"), main);
  const inputs = (files || []).map((file) => {
    fs.writeFileSync(path.join(dir, file), read(file));
    return path.join(dir, file);
  });
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", path.join(dir, "run"), path.join(dir, "main.swift"), ...inputs], { encoding: "utf8" });
  ok(title + ": compiles", built.status === 0, (built.stderr || "").slice(0, 900));
  if (built.status !== 0) return;
  const said = spawnSync(path.join(dir, "run"), [dir], { encoding: "utf8", timeout: 30000 });
  ok(title + ": runs to its end", said.status === 0, (said.stderr || "").slice(0, 600));
  const got = Object.fromEntries(said.stdout.split("\n").filter(Boolean).map((line) => line.split("=")));
  for (const name of expected) check(title + ": " + name, got[name], "true");
}

const plugin = read("JavascriptPlugin.swift");
const manager = read("PluginManager.swift");
const page = read("SettingsPagePlugin.swift");

const LOGGER = `
struct Logger {
  enum Level { case debug, warning, error }
  static func log(_ message: String, level: Level = .debug) {}
}
`;

// ---------------------------------------------------------------------------
// B1, N3, uninstall record: PluginManager with the real remove() and checkNewVersion()
// ---------------------------------------------------------------------------

run(
  "plugin manager",
  `
import Foundation
import CoreGraphics
${LOGGER}
final class UserDefaults {
  static let standard = UserDefaults()
  var values: [String: Bool] = [:]
  func set(_ value: Bool, forKey key: String) { values[key] = value }
  func removeObject(forKey key: String) { values[key] = nil }
}
struct Response {
  var ok = true
  var json: Any? = ["ghVersion": 2, "version": "2.0"]
  var description = ""
  var text: String? = nil
}
enum Just {
  static func get(_ url: String, asyncCompletionHandler: (Response) -> Void) { asyncCompletionHandler(Response()) }
}

var sheets = 0
var errors = 0
class NSWindow {}
class NSScrollView {
  init(frame: CGRect) { self.frame = frame }
  var frame: CGRect
  var drawsBackground = true
  var documentView: Any?
}
var accepts = true
class NSAlert {
  enum Style { case warning, informational }
  enum Response { case alertFirstButtonReturn, other }
  var messageText = "", informativeText = "", alertStyle = Style.warning, accessoryView: Any?
  func addButton(withTitle: String) {}
  func layout() {}
  func beginSheetModal(for window: NSWindow) async -> Response { sheets += 1; return accepts ? .alertFirstButtonReturn : .other }
}
class PrefPluginPermissionListView {
  var translatesAutoresizingMaskIntoConstraints = false
  var frame = CGRect.zero
  func setPlugin(_ plugin: JavascriptPlugin, onlyShowAddedFrom previous: JavascriptPlugin?) {}
}
enum Utility {
  static let pluginsURL = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("plugins")
  static func quickConstraints(_ formats: [String], _ views: [String: Any]) {}
  static func showAlert(_ key: String, arguments: [CVarArg], sheetWindow: NSWindow) { errors += 1 }
  static func showAlert(_ key: String) { errors += 1 }
}
enum UIHelper { static func string(_ key: String) -> String { key } }
var asked = ""
/// Whether the sheet for the last question has a title and a message: a missing key is shown as it is.
func worded(_ language: String) -> Bool {
  let file = ${JSON.stringify(path.join(src.root, "iina"))} + "/" + language + ".lproj/Localizable.strings"
  let strings = NSDictionary(contentsOfFile: file) as? [String: String] ?? [:]
  return ["title", "message"].allSatisfy { strings["alert." + asked + "." + $0] != nil }
}
/// What happens while a question is open, such as Reload All Plugins.
var whileAsked: (() -> Void)?
struct Dialog { func show(in window: NSWindow) async -> Bool { whileAsked?(); whileAsked = nil; return true } }
enum Dialogs {
  static func ask(_ key: String, titleArgs: [CVarArg]? = nil, messageArgs: [CVarArg]? = nil) -> Dialog { asked = key; return Dialog() }
  static func alert(_ key: String, style: NSAlert.Style) -> Dialog { Dialog() }
}
enum PlayerCore { static func reloadPluginForAll(_ plugin: JavascriptPlugin, forced: Bool = false) {} }

class JavascriptPlugin: NSObject {
  ${whole(plugin, "enum PluginError: Error")}
  static var plugins: [JavascriptPlugin] = []
  static let removedDefaultPluginKey = "DefaultPluginRemoved."
  static var next: JavascriptPlugin!
  let identifier: String, root: URL, isExternal: Bool
  var name = "p", version = "1.0", enabled = false
  var permissions: Set<String> = [], domainList: [String] = []
  /// Subtitle providers as "identifier:name", added by loading and only removed by identifier.
  static var providers: Set<String> = []
  func registerSubProviders() { Self.providers.insert(identifier + ":" + name) }
  func removeSubProviders() { Self.providers = Self.providers.filter { !$0.hasPrefix(identifier + ":") } }
  let githubRepo: String? = "a/b", githubVersion: Int? = 1
  init(_ identifier: String, _ folder: URL, external: Bool = false) {
    self.identifier = identifier
    self.root = folder
    self.isExternal = external
    try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try! Data("work".utf8).write(to: folder.appendingPathComponent("uncommitted"))
  }
  var intact: Bool { FileManager.default.fileExists(atPath: root.appendingPathComponent("uncommitted").path) }
  static func create(fromPackageURL url: URL) throws -> JavascriptPlugin { next }
  static func create(fromGitURL url: String) throws -> JavascriptPlugin { next }
  func updated() throws -> JavascriptPlugin? { JavascriptPlugin.next }
  @discardableResult func normalizePath() -> Bool { true }
  /// The settings, and those in the file: a new version starts from the file.
  static var saved: [String: String] = [:]
  lazy var preferences: String? = Self.saved[identifier]
  func syncPreferences() { Self.saved[identifier] = preferences }
  func reloadGlobalInstance() {}
  func unloadGlobalInstance() {}
  ${whole(plugin, "var developmentLinks: [URL]")}
  ${plugin.includes("func deleteFiles()") ? whole(plugin, "func deleteFiles() -> Bool") : ""}
  @discardableResult
  ${whole(plugin, "func remove() -> Int?")}
  ${whole(plugin, "func checkNewVersion()")}
}

${manager}

let base = URL(fileURLWithPath: CommandLine.arguments[1])
let manager = PluginManager(window: NSWindow())
func fresh(_ id: String, _ folder: String, external: Bool = false) -> JavascriptPlugin {
  JavascriptPlugin(id, base.appendingPathComponent(folder), external: external)
}
func install(_ plugin: JavascriptPlugin) async -> PluginManager.Result? {
  var result: PluginManager.Result?
  JavascriptPlugin.next = plugin
  await manager.install(localPackageURL: base) { result = $0 }
  return result
}

var linked = fresh("dev.linked", "checkout", external: true)
JavascriptPlugin.plugins = [linked]
JavascriptPlugin.next = fresh("dev.linked", "downloaded")
_ = await manager.update(linked)
print("an update leaves a linked plugin's folder alone=\\(linked.intact && JavascriptPlugin.plugins == [linked])")

linked = fresh("dev.linked", "checkout2", external: true)
JavascriptPlugin.plugins = [linked]
let copy = fresh("dev.linked", "package")
let refused = await install(copy)
print("a reinstall over a linked plugin is refused=\\(refused == .cancelled && errors == 1 && JavascriptPlugin.plugins == [linked])")
print("the refused reinstall leaves the folder alone=\\(linked.intact)")
print("the refused copy is removed=\\(!copy.intact)")
linked.remove()
print("removing a linked plugin keeps its folder=\\(linked.intact)")

let ordinary = fresh("a.b", "ordinary")
JavascriptPlugin.plugins = [ordinary]
ordinary.remove()
print("removing an installed plugin still deletes it=\\(!ordinary.intact)")

let narrowed = fresh("a.d", "narrowed")
narrowed.domainList = ["a.example"]
JavascriptPlugin.plugins = [narrowed]
JavascriptPlugin.next = fresh("a.d", "narrowed-new")
sheets = 0
let (updated, _) = await manager.update(narrowed)
print("dropping every domain asks nothing=\\(sheets == 0 && updated == .installed)")

sheets = 0
JavascriptPlugin.plugins = []
UserDefaults.standard.values = ["DefaultPluginRemoved.a.c": true]
_ = await install(fresh("a.c", "bare"))
print("a plugin without permissions still shows the sheet=\\(sheets == 1)")
print("installing again clears the removal record=\\(UserDefaults.standard.values["DefaultPluginRemoved.a.c"] == nil)")
UserDefaults.standard.values = ["DefaultPluginRemoved.a.c": true]
let again = await install(fresh("a.c", "bare2"))
print("a reinstall clears it too=\\(again == .reinstalled && UserDefaults.standard.values["DefaultPluginRemoved.a.c"] == nil)")
_ = await manager.uninstall(JavascriptPlugin.plugins[0])
print("uninstall records the removal=\\(UserDefaults.standard.values["DefaultPluginRemoved.a.c"] == true)")

// What \`iina-plugin link\` makes: a .iinaplugin-dev symlink in the plugins folder, loaded from where it points.
let files = FileManager.default
try! files.createDirectory(at: Utility.pluginsURL, withIntermediateDirectories: true)
func link(_ name: String, to folder: URL) -> URL {
  let url = Utility.pluginsURL.appendingPathComponent(name + ".iinaplugin-dev")
  try! files.createSymbolicLink(at: url, withDestinationURL: folder)
  return url
}
func exists(_ url: URL) -> Bool { (try? files.attributesOfItem(atPath: url.path)) != nil }
let dev = fresh("dev.gone", "source", external: true)
let devLink = link("source", to: dev.root)
let other = link("other", to: fresh("dev.other", "other-source", external: true).root)
JavascriptPlugin.plugins = [dev]
_ = await manager.uninstall(dev)
print("uninstalling a linked plugin removes its link=\\(!exists(devLink))")
print("and keeps its source folder=\\(dev.intact)")
print("and leaves other links alone=\\(exists(other))")
print("the question does not promise a deletion=\\(asked == "plugin_uninstall_linked")")
print("the question has its text in Base=\\(worded("Base"))")
print("the question has its text in en=\\(worded("en"))")
print("unlinking records no removal=\\(UserDefaults.standard.values["DefaultPluginRemoved.dev.gone"] == nil)")

// An update whose old copy cannot be deleted still puts the new one in its place
let locked = fresh("a.e", "locked")
try! files.setAttributes([.posixPermissions: 0o500], ofItemAtPath: locked.root.path)
JavascriptPlugin.plugins = [locked]
let newer = fresh("a.e", "locked-new")
JavascriptPlugin.next = newer
_ = await manager.update(locked)
try! files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: locked.root.path)
print("an update replaces a plugin it cannot delete=\\(JavascriptPlugin.plugins == [newer])")

// Two links to one folder load two plugins, and both links go.
let twin = fresh("dev.twin", "twin-source", external: true)
let second = fresh("dev.twin-2", "twin-source", external: true)
let twinLinks = [link("twin", to: twin.root), link("twin-again", to: twin.root)]
twin.enabled = true
second.enabled = true
JavascriptPlugin.plugins = [twin, second]
_ = await manager.uninstall(twin)
print("unlinking takes every plugin of that folder=\\(JavascriptPlugin.plugins.isEmpty && !second.enabled && !twinLinks.contains(where: exists))")

// A link that cannot be deleted
let stuck = fresh("dev.stuck", "stuck-source", external: true)
let stuckLink = link("stuck", to: stuck.root)
stuck.enabled = true
JavascriptPlugin.plugins = [stuck]
try! files.setAttributes([.posixPermissions: 0o500], ofItemAtPath: Utility.pluginsURL.path)
errors = 0
let done = await manager.uninstall(stuck)
try! files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: Utility.pluginsURL.path)
print("a failed unlink is not an uninstall=\\(!done && errors == 1 && JavascriptPlugin.plugins == [stuck] && stuck.enabled && exists(stuckLink))")
// the links cannot even be listed: not an uninstall either
try! files.setAttributes([.posixPermissions: 0o300], ofItemAtPath: Utility.pluginsURL.path)
errors = 0
let blind = await manager.uninstall(stuck)
try! files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: Utility.pluginsURL.path)
print("links that cannot be listed are not an uninstall=\\(!blind && errors == 1 && JavascriptPlugin.plugins == [stuck] && stuck.enabled && exists(stuckLink))")

// A real folder carrying the development extension is the source itself.
let inPlace = fresh("dev.inplace", "plugins/inplace.iinaplugin-dev", external: true)
JavascriptPlugin.plugins = [inPlace]
_ = await manager.uninstall(inPlace)
print("a development folder that is not a link is kept=\\(inPlace.intact)")

// The list is replaced or reordered while a question is open
let kept = fresh("b.kept", "kept"), replaced = fresh("b.replaced", "replaced")
let update = fresh("b.replaced", "replacement")
JavascriptPlugin.plugins = [kept, replaced]
whileAsked = { JavascriptPlugin.plugins = [replaced, kept] }
var result = await install(update)
print("a reorder during the question replaces the right plugin=\\(result == .reinstalled && JavascriptPlugin.plugins == [update, kept] && kept.intact && !replaced.intact)")

let only = fresh("b.only", "only"), back = fresh("b.only", "only-again")
JavascriptPlugin.plugins = [only]
whileAsked = { JavascriptPlugin.plugins = [] }
result = await install(back)
print("a plugin gone during the question is installed=\\(result == .installed && JavascriptPlugin.plugins == [back])")

let stale = fresh("b.reload", "reload")
let loaded = fresh("b.reload", "reload")
loaded.enabled = true
JavascriptPlugin.plugins = [stale]
whileAsked = { JavascriptPlugin.plugins = [loaded] }
let removed = await manager.uninstall(stale)
print("uninstalling after a reload takes the loaded plugin=\\(removed && JavascriptPlugin.plugins.isEmpty && !loaded.enabled)")

// Subtitle providers follow the plugin that stays installed
func versions(of id: String) -> (old: JavascriptPlugin, new: JavascriptPlugin) {
  let old = fresh(id, id + "-old"), new = fresh(id, id + "-new")
  old.name = "old"
  new.name = "new"
  old.enabled = true
  new.enabled = true
  new.permissions = ["network-request"]
  JavascriptPlugin.plugins = [old]
  JavascriptPlugin.providers = []
  old.registerSubProviders()
  new.registerSubProviders()
  JavascriptPlugin.next = new
  return (old, new)
}
_ = await manager.update(versions(of: "c.updated").old)
print("an update drops the old version's providers=\\(JavascriptPlugin.providers == ["c.updated:new"])")
accepts = false
_ = await manager.update(versions(of: "c.declined").old)
print("a declined update keeps only the installed providers=\\(JavascriptPlugin.providers == ["c.declined:old"])")
_ = await install(versions(of: "c.refused").new)
print("so does a declined reinstall=\\(JavascriptPlugin.providers == ["c.refused:old"])")
accepts = true
let edited = versions(of: "d.updated")
edited.old.preferences = "changed"
_ = await manager.update(edited.old)
print("an update keeps settings not saved yet=\\(edited.new.preferences == "changed")")
let reinstalled = versions(of: "d.reinstalled")
reinstalled.old.preferences = "changed"
_ = await install(reinstalled.new)
print("so does a reinstall=\\(reinstalled.new.preferences == "changed")")
`,
  [],
  [
    "an update leaves a linked plugin's folder alone",
    "a reinstall over a linked plugin is refused",
    "the refused reinstall leaves the folder alone",
    "the refused copy is removed",
    "removing a linked plugin keeps its folder",
    "removing an installed plugin still deletes it",
    "dropping every domain asks nothing",
    "a plugin without permissions still shows the sheet",
    "installing again clears the removal record",
    "a reinstall clears it too",
    "uninstall records the removal",
    "uninstalling a linked plugin removes its link",
    "and keeps its source folder",
    "and leaves other links alone",
    "the question does not promise a deletion",
    "the question has its text in Base",
    "the question has its text in en",
    "unlinking records no removal",
    "an update replaces a plugin it cannot delete",
    "unlinking takes every plugin of that folder",
    "a failed unlink is not an uninstall",
    "links that cannot be listed are not an uninstall",
    "a development folder that is not a link is kept",
    "a reorder during the question replaces the right plugin",
    "a plugin gone during the question is installed",
    "uninstalling after a reload takes the loaded plugin",
    "an update drops the old version's providers",
    "a declined update keeps only the installed providers",
    "so does a declined reinstall",
    "an update keeps settings not saved yet",
    "so does a reinstall",
  ]
);

// ---------------------------------------------------------------------------
// The Uninstall menu item: the real menu and target/action, with the popup captured instead of shown
// ---------------------------------------------------------------------------

run(
  "uninstall menu",
  `
import AppKit

var shown: NSMenu!
final class NSMenu: AppKit.NSMenu {
  override class func popUpContextMenu(_ menu: AppKit.NSMenu, with event: NSEvent, for view: NSView) { shown = menu as? NSMenu }
}
extension AppKit.NSMenu {
  ${whole(read("Extensions.swift"), "func addItem(withTitle string: String").replace(/if let image \{[\s\S]*?\n    \}\n/, "")}
  ${whole(read("Extensions.swift"), "func popUp(at view: NSView)")}
}
struct App {
  let currentEvent = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: 0,
                                        windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0)
}
let NSApp = App()
struct UI {
  enum Key { case text_Uninstall, text_ShowInFinder }
  func localized(_ key: Key) -> String { "\\(key)" }
}
let ui = UI()

class JavascriptPlugin: NSObject {
  var name = "p", identifier = "a.b", enabled = true
  let isExternal: Bool, root: URL
  init(external: Bool, root: URL) { isExternal = external; self.root = root }
  ${whole(plugin, "var developmentLinks: [URL]")}
  func remove() {}
}
class Manager {
  var uninstalled: [JavascriptPlugin] = []
  @MainActor func uninstall(_ plugin: JavascriptPlugin) async -> Bool { uninstalled.append(plugin); return true }
}
class Page { let pluginManager = Manager() }
// Revisions that asked from the list itself.
enum Utility {
  static let pluginsURL = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("plugins")
  static func quickAskPanel(_ key: String, titleArgs: [CVarArg], sheetWindow: NSWindow, callback: (NSApplication.ModalResponse) -> Void) {
    callback(.alertFirstButtonReturn)
  }
}
class View { let window: NSWindow? = NSWindow() }
class Table { var reloads = 0; func reloadData() { reloads += 1 } }

class PluginListView: NSObject {
  class ItemView: NSObject {
    var plugin: JavascriptPlugin!
    var listView: PluginListView!
    ${whole(page, "@objc func actionsBtnAction(")}
  }
  static var pluginHasUpdate: [String: Bool] = [:]
  let page = Page(), tableView = Table(), view = View()
  func showUpdateCount() {}
  ${whole(page, "@objc func uninstallAction(")}
  @objc func showPluginInFinderAction(_ sender: NSMenuItem) {}
}
let files = FileManager.default
let source = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("source")
let inPlace = Utility.pluginsURL.appendingPathComponent("inplace.iinaplugin-dev")
for folder in [source, inPlace] { try! files.createDirectory(at: folder, withIntermediateDirectories: true) }
try! files.createSymbolicLink(at: Utility.pluginsURL.appendingPathComponent("source.iinaplugin-dev"), withDestinationURL: source)

@MainActor func choose(external: Bool, root: URL = source) async -> (enabled: Bool, managed: Bool, reloaded: Bool) {
  let item = PluginListView.ItemView()
  item.plugin = JavascriptPlugin(external: external, root: root.resolvingSymlinksInPath())
  item.listView = PluginListView()
  item.actionsBtnAction(NSButton())
  shown.update()
  let enabled = shown.items[0].isEnabled
  shown.performActionForItem(at: 0)
  for _ in 0..<50 where item.listView.tableView.reloads == 0 { try! await Task.sleep(nanoseconds: 10_000_000) }
  return (enabled, item.listView.page.pluginManager.uninstalled == [item.plugin], item.listView.tableView.reloads == 1)
}
let installed = await choose(external: false)
print("Uninstall goes through the manager=\\(installed.managed)")
print("the list is reloaded=\\(installed.reloaded)")
let linked = await choose(external: true)
print("a linked plugin can be uninstalled=\\(linked.enabled && linked.managed)")
let folder = await choose(external: true, root: inPlace)
print("a development folder that is not a link cannot be=\\(!folder.enabled && !folder.managed)")
`,
  [],
  ["Uninstall goes through the manager", "the list is reloaded", "a linked plugin can be uninstalled",
   "a development folder that is not a link cannot be"]
);

// ---------------------------------------------------------------------------
// One finished update leaves the others alone
// ---------------------------------------------------------------------------

run(
  "plugin updates",
  `
import Cocoa
class JavascriptPlugin {
  let identifier: String, version = "1"
  init(_ id: String) { identifier = id }
}
enum Result { case noUpdate, installed }
class Manager {
  var running: [String: CheckedContinuation<Void, Never>] = [:]
  @MainActor func update(_ plugin: JavascriptPlugin) async -> (Result, JavascriptPlugin?) {
    await withCheckedContinuation { running[plugin.identifier] = $0 }
    return (.noUpdate, nil)
  }
}
class Table { var rows: [PluginListView.ItemView] = []; func reloadData() { rows.forEach { $0.showUpdateState() } } }
class PluginListView {
  class ItemView: NSObject {
    var plugin: JavascriptPlugin!
    let versionLabel = NSTextField(labelWithString: ""), updateBtn = NSButton(), progressIndicator = NSProgressIndicator()
    let pluginManager = Manager()
    var listView: PluginListView!
    ${whole(page, "private func showUpdateState()").replace("private ", "")}
    ${whole(page, "@objc func updateBtnAction(")}
  }
  static var pluginHasUpdate = ["a": true, "b": true]
  static var updating: Set<String> = []
  let tableView = Table()
  func showUpdateCount() {}
}
let list = PluginListView()
let rows = ["a", "b"].map { id in
  let row = PluginListView.ItemView()
  row.plugin = JavascriptPlugin(id); row.listView = list
  return row
}
list.tableView.rows = rows
rows.forEach { $0.updateBtnAction($0.updateBtn) }
func wait(_ done: () -> Bool) async { for _ in 0..<500 where !done() { try! await Task.sleep(nanoseconds: 10_000_000) } }
await wait { rows.allSatisfy { !$0.pluginManager.running.isEmpty } }
rows[0].pluginManager.running["a"]!.resume()
await wait { !PluginListView.updating.contains("a") }
print("a finished update is shown as such=\\(rows[0].versionLabel.stringValue == "1" && rows[0].progressIndicator.isHidden && rows[0].updateBtn.isHidden)")
print("the other one stays busy=\\(rows[1].versionLabel.stringValue != "1" && !rows[1].progressIndicator.isHidden && rows[1].updateBtn.isHidden)")
`,
  [],
  ["a finished update is shown as such", "the other one stays busy"]
);

// ---------------------------------------------------------------------------
// B24: key listeners
// ---------------------------------------------------------------------------

run(
  "key listeners",
  `
import Foundation
import JavaScriptCore
class PlayerCore { var plugins: [Instance] = [] }
class Instance { let input = PluginInputManager() }
let context = JSContext()!
let input = PluginInputManager()
let owner = NSObject()
let add: @convention(block) (JSValue) -> Void = {
  input.addListener(forInput: "a", event: .keyDown, callback: $0, priority: 100, owner: owner)
}
context.setObject(add, forKeyedSubscript: "add" as NSString)
var listening: Bool { input.listener(forInput: "a", event: .keyDown) != nil }
func answer() -> String? { input.listener(forInput: "a", event: .keyDown)?.call(withArgs: [])?.toString() }

context.evaluateScript("add(function () { return 'one' })")
print("a function is registered=\\(answer() == "one")")
context.evaluateScript("add(function () { return 'two' })")
print("a second one replaces it=\\(answer() == "two")")
context.evaluateScript("add(null)")
print("null removes it=\\(!listening)")
context.evaluateScript("add(function () {}); add(undefined)")
print("undefined removes it=\\(!listening)")
`,
  ["PluginInputManager.swift"],
  ["a function is registered", "a second one replaces it", "null removes it", "undefined removes it"]
);

// ---------------------------------------------------------------------------
// B6: what a settings page may save
// ---------------------------------------------------------------------------

const received = src.functionBody(page, "didReceive message: WKScriptMessage)") || "";
const setBlock = received.slice(received.indexOf('if name == "set"'), received.indexOf('} else if name == "get"'));
run(
  "settings page preferences",
  `
import Foundation
${LOGGER}
class JavascriptPlugin { static var plugins: [JavascriptPlugin] = []; var preferences: [String: Any] = [:]; let name = "p", identifier = "p" }
let plugin = JavascriptPlugin()
${whole(page, "private var installedPlugin")}
func post(_ prefName: String, _ value: Any) {
  let name = "set"
  let data: [Any] = [prefName, value]
  ${setBlock}
  }
}
func writable() -> Bool { PropertyListSerialization.propertyList(plugin.preferences, isValidFor: .xml) }

post("a", "x")
print("a value is saved=\\(plugin.preferences["a"] as? String == "x")")
post("a", NSNull())
print("null removes the key=\\(plugin.preferences["a"] == nil && writable())")
post("b", 1)
post("b", [1, NSNull()] as [Any])
print("a value a plist cannot hold is refused=\\(plugin.preferences["b"] as? Int == 1 && writable())")
let updated = JavascriptPlugin()
JavascriptPlugin.plugins = [updated]
post("c", "y")
print("after an update the new version gets the value=\\(updated.preferences["c"] as? String == "y" && plugin.preferences["c"] == nil)")
`,
  [],
  ["a value is saved", "null removes the key", "a value a plist cannot hold is refused", "after an update the new version gets the value"]
);

// ---------------------------------------------------------------------------
// N3 and N8: the permission sheet and the About page
// ---------------------------------------------------------------------------

run(
  "disclosure and escaping",
  `
import Foundation
enum UIHelper { static func string(_ key: String) -> String { key } }
struct UI {
  enum Key { case text_Identifier, text_Author, text_Website, text_Source }
  func localized(_ key: Key) -> String { "label" }
}
let ui = UI()

class JavascriptPlugin {
  ${whole(plugin, "enum Permission: String")}
  let identifier = "<i>id", name = "</title><script>n</script>", version = "1"
  let authorName = "<img src=x>", authorURL: String? = "x' onclick='steal()"
  let githubURLString: String? = nil
  let subProviders: [[String: String]]? = [["name": "<s>sub"]]
  var permissions: Set<Permission> = []
  var domainList: [String] = []
  ${whole(plugin, "func localizedPermissions(")}
  ${whole(plugin, "func localizedWebPagesDisclosure(")}
  ${whole(plugin, "static func localizedHistoryDisclosure(")}
}

struct PrefPluginPermissionView {
  let view: String
  init(name: String, desc: String, isDangerous: Bool) { view = name + "|" + desc }
}
enum Utility { static func quickConstraints(_ formats: [String], _ views: [String: Any]) {} }
class List {
  enum Gravity { case top }
  var views: [String] = []
  func removeView(_ view: String) { views.removeAll { $0 == view } }
  func addView(_ view: String, in gravity: Gravity) { views.append(view) }
  ${whole(read("PrefPluginPermissionListView.swift"), "func setPlugin(")}
}

class WebView { var html = ""; func loadHTMLString(_ html: String, baseURL: URL?) { self.html = html } }
class Details {
  let plugin: JavascriptPlugin
  let webView = WebView()
  init(_ plugin: JavascriptPlugin) { self.plugin = plugin }
  ${whole(page, "private func escapeHTML(")}
  ${whole(page, "private func generateAboutPage(")}
  ${whole(page, "private func generateHTML(")}
  func about() -> String { generateAboutPage(); return webView.html }
}

let list = List()
func rows(_ plugin: JavascriptPlugin, from previous: JavascriptPlugin? = nil) -> String {
  list.setPlugin(plugin, onlyShowAddedFrom: previous)
  return list.views.joined(separator: ";")
}

let bare = JavascriptPlugin()
print("viewing history is disclosed=\\(rows(bare).contains("permissions.viewing-history.desc"))")
let web = JavascriptPlugin()
web.domainList = ["a.example"]
let installed = rows(web)
print("domains are disclosed without the network permission=\\(installed.contains("permissions.web-pages.desc\\n- a.example"))")
let update = rows(web, from: bare)
print("an update shows new web page domains=\\(update.contains("a.example") && !update.contains("viewing-history"))")
print("an update does not claim a permission the plugin lacks=\\(!update.contains("network-request"))")
web.permissions = [.networkRequest]
let network = rows(web)
print("with the network permission the domains are listed once=\\(network.components(separatedBy: "a.example").count == 2)")

web.permissions = []
web.domainList = ["<d>.example"]
let html = Details(web).about()
for (name, raw) in [("the identifier", "<i>id"), ("the author", "<img"), ("the URL", "' onclick"),
                    ("a provider name", "<s>sub"), ("a domain", "<d>"), ("the title", "<script>")] {
  print("\\(name) is escaped=\\(!html.contains(raw))")
}
print("the About page discloses history and domains=\\(html.contains("viewing-history") && html.contains("&lt;d&gt;.example"))")
`,
  [],
  [
    "viewing history is disclosed",
    "domains are disclosed without the network permission",
    "an update shows new web page domains",
    "an update does not claim a permission the plugin lacks",
    "with the network permission the domains are listed once",
    "the identifier is escaped",
    "the author is escaped",
    "the URL is escaped",
    "a provider name is escaped",
    "a domain is escaped",
    "the title is escaped",
    "the About page discloses history and domains",
  ]
);

// ---------------------------------------------------------------------------
// N8: repository names with a dot, Return in the URL field, the sidebar's load
// ---------------------------------------------------------------------------

run(
  "repository names",
  `
import Foundation
${(plugin.match(/^fileprivate let githubRepoRegex.*$/m) || [""])[0]}
enum PluginError: Error { case invalidURL(String) }
${whole(plugin, "static func standardizeGithubURL(").replace("static func", "func")}
func accepts(_ text: String) -> Bool { (try? standardizeGithubURL(text)) != nil }

print("owner/repo.name is accepted=\\(accepts("owner/repo.name"))")
print("its URL is accepted=\\(accepts("https://github.com/owner/repo.name/"))")
print("the store accepts that URL=\\(Regex.githubURL.matches("https://github.com/owner/repo.name"))")
print("an ordinary name still is=\\(accepts("owner/plugin-x") && accepts("https://github.com/owner/plugin-x"))")
let bad = ["owner/repo.git", "https://github.com/owner/repo.git", "owner/.", "owner/..", "https://github.com/owner/..", "https://github.com/owner/./", "own.er/x", "owner/a/b"]
print("dot segments and clone URLs are refused=\\(!bad.contains(where: accepts))")
`,
  ["Regex.swift"],
  ["owner/repo.name is accepted", "its URL is accepted", "the store accepts that URL", "an ordinary name still is", "dot segments and clone URLs are refused"]
);

// The URL field's submit handler. SwiftUI's @State becomes plain properties.
const store = read("PluginStorePanel.swift");
run(
  "store URL field",
  `
import Foundation
class JavascriptPlugin { static var plugins: [JavascriptPlugin] = [] }
class Panel {
  var installs: [String] = []
  @MainActor func install(_ string: String) async { installs.append(string) }
  func cancelOperation(_ sender: Any?) {}
}
@MainActor final class Store {
  let panel = Panel()
  var inputURL = ""
  var isInstalling = false
  ${whole(store, "var inputURLInvalid: Bool")}
  ${whole(store, "private func installFromURL(").replace("private func", "func")}
}

@MainActor func submit(_ text: String, installing: Bool = false) async -> [String] {
  let store = Store()
  store.inputURL = text
  store.isInstalling = installing
  store.installFromURL(text)
  try! await Task.sleep(nanoseconds: 50_000_000)
  return store.panel.installs
}
let good = await submit("owner/repo")
print("Return installs a repository=\\(good == ["owner/repo"])")
let bad = await submit("not a repository")
print("Return on an invalid URL does nothing=\\(bad.isEmpty)")
let busy = await submit("owner/repo", installing: true)
print("Return during an install does nothing=\\(busy.isEmpty)")
`,
  ["Regex.swift"],
  ["Return installs a repository", "Return on an invalid URL does nothing", "Return during an install does nothing"]
);

// A real web view, in no window, loads a page under the view's own navigation delegate.
run(
  "sidebar load",
  `
import AppKit
import WebKit

var emitted: [String] = []
var finished = false
enum Event { case pluginOverlayLoaded }
struct Events { func emit(_ event: Event) { emitted.append("\\(event)") } }
class PlayerCore { let events = Events() }
class PlayerWindowController: NSWindowController { let player = PlayerCore() }
class JavascriptPluginInstance {
  var apis: [String: Any]? = [:]
  func canNavigate(to url: URL?) -> Bool { true }
}
enum JavascriptMessageHub { static let bridgeScript = "" }

class Observer: NSObject, WKScriptMessageHandler {
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {}
}

let instance = JavascriptPluginInstance()
instance.apis = ["sidebar": Observer()]
let view = PluginSidebarView.create(pluginInstance: instance)
// Never ordered in. Revisions that announced found the player through the view's window.
let window = NSWindow()
let controller = PlayerWindowController(window: window)
window.windowController = controller
window.contentView!.addSubview(view)
view.loadHTMLString("<title>sidebar</title>", baseURL: nil)
let deadline = Date().addingTimeInterval(20)
while (view.title != "sidebar" || view.isLoading) && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
// didFinish can be delivered after loading ends.
RunLoop.main.run(until: Date().addingTimeInterval(0.5))
print("the page finished loading=\\(view.title == "sidebar")")
print("a sidebar page load does not announce an overlay=\\(emitted.isEmpty)")
`,
  ["PluginSidebarView.swift"],
  ["the page finished loading", "a sidebar page load does not announce an overlay"]
);

finish("PLUGIN HOST FIX CHECKS");
