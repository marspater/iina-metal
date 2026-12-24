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
class NSAlert {
  enum Style { case warning, informational }
  enum Response { case alertFirstButtonReturn, other }
  var messageText = "", informativeText = "", alertStyle = Style.warning, accessoryView: Any?
  func addButton(withTitle: String) {}
  func layout() {}
  func beginSheetModal(for window: NSWindow) async -> Response { sheets += 1; return .alertFirstButtonReturn }
}
class PrefPluginPermissionListView {
  var translatesAutoresizingMaskIntoConstraints = false
  var frame = CGRect.zero
  func setPlugin(_ plugin: JavascriptPlugin, onlyShowAddedFrom previous: JavascriptPlugin?) {}
}
enum Utility {
  static func quickConstraints(_ formats: [String], _ views: [String: Any]) {}
  static func showAlert(_ key: String, arguments: [CVarArg], sheetWindow: NSWindow) { errors += 1 }
}
enum UIHelper { static func string(_ key: String) -> String { key } }
struct Dialog { func show(in window: NSWindow) async -> Bool { true } }
enum Dialogs {
  static func ask(_ key: String, titleArgs: [CVarArg]? = nil, messageArgs: [CVarArg]? = nil) -> Dialog { Dialog() }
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
  func reloadGlobalInstance() {}
  func unloadGlobalInstance() {}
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
  ]
);

ok(
  "the Uninstall menu item goes through the path that records the removal",
  /pluginManager\.uninstall\(/.test(whole(page, "@objc func uninstallAction(")),
  whole(page, "@objc func uninstallAction(")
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
class Plugin { var preferences: [String: Any] = [:]; let name = "p" }
let plugin = Plugin()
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
`,
  [],
  ["a value is saved", "null removes the key", "a value a plist cannot hold is refused"]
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

const submit = whole(read("PluginStorePanel.swift"), "private func installFromURL(");
ok("Return in the URL field is refused like the button", /guard !inputURLInvalid, !isInstalling else \{ return \}/.test(submit), submit);
ok("a sidebar page load does not announce an overlay", !/pluginOverlayLoaded/.test(read("PluginSidebarView.swift")));

finish("PLUGIN HOST FIX CHECKS");
