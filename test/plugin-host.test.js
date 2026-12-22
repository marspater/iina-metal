"use strict";

// The JavaScript host. Nothing here can run a JSContext without a built app, so each check reads the
// source for the rule that fixed one defect and fails if that rule is gone.
//
//   node test/plugin-host.test.js

const { check, ok, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => src.read("iina/" + name) || "";
const api = read("JavascriptAPI.swift");
const file = read("JavascriptAPIFile.swift");
const http = read("JavascriptAPIHttp.swift");
const utils = read("JavascriptAPIUtils.swift");
const poly = read("JavascriptPolyfill.swift");
const ws = read("JavascriptAPIWebSocket.swift");
const server = read("WebSocketServer.swift");
const hub = read("JavascriptMessageHub.swift");
const menuItem = read("JavascriptPluginMenuItem.swift");

// P4: path containment
ok("@plugin is not a private folder", !/"@plugin\/"\)[^]*?root\), true\)/.test(api), "@plugin returns local=true");
ok("@plugin writes need the file system permission", /forWrite && !permitted\(to: \.accessFileSystem\)/.test(api));
ok("containment resolves symlinks and needs a slash after the root", /func isInsideFolder[^]*resolvedPath[^]*"\/"/.test(api));
ok("expandPath uses the containment helper", /isInsideFolder\(expanded, root: url\)/.test(api));
for (const op of ["write", "trash", "delete", "move", "handle"]) {
  const body = file.match(new RegExp("func " + op + "\\([^\\n]*\\{\\n[^]*?\\n  }\\n"));
  ok("file." + op + " parses its path for writing", !!body && /forWrite: /.test(body[0]));
}
ok("http.download parses its destination for writing", /parsePath\(dest, forWrite: true\)/.test(http));

// utils.open: only http(s) skips the permission; every file spelling, @plugin included, needs file-system
const openBody = (utils.match(/func open\(_ url: String\) -> Bool \{\n[^]*?\n  }\n/) || [""])[0];
ok("utils.open needs file-system for anything but http(s)", /"https"[^]*?return true[^]*?whenPermitted\(to: \.accessFileSystem\)/.test(openBody) && !/hasPrefix\("@plugin\/"\)|isLocal/.test(openBody));

ok("an alert needs show-alert", (utils.match(/func (?:ask|prompt)\(_ title: String\) -> (?:Bool|String\?) \{\s*return whenPermitted\(to: \.showAlert\)/g) || []).length === 2);
ok("a web socket server needs network-request, checked before one is made",
  /whenPermitted\(to: \.networkRequest, block: \{ true \}\) \?\? false else \{ return \}[^]*?WebSocketServer\(port/.test(src.functionBody(ws, "func createServer(") || ""));

// P8
ok("require checks containment with the helper and uses the global entry for a global instance", /isInsideFolder\(requiredURL/.test(poly) && /isGlobal \? instance\.plugin\.globalEntryURL/.test(poly));
ok("menu item reference is weak", /weak var nsMenuItem/.test(menuItem));
ok("require falls back to the entry file", /currentFile \?\? \(instance\.isGlobal/.test(poly));
ok("polyfill blocks do not capture self unowned", !/unowned self/.test(poly));
ok("timers register at once on main and one-shots are dropped", /Thread\.isMainThread/.test(poly) && /!repeats[^]*removeValue/.test(poly));
ok("ws server delegate is weak", /weak var delegate/.test(server) && /protocol WebSocketServerDelegate: AnyObject/.test(server));
ok("ws controller stops its server on clean up", /override func cleanUp[^]*server\?\.stop\(\)/.test(ws));
ok("ws setHandler replaces the previous handler", /if let previous = self\[keyPath: field\][^]*removeManagedReference\(previous/.test(ws));

// P9
ok("exec of a bare command goes through env", /path = "\/usr\/bin\/env"/.test(utils));
ok("exec collects raw bytes and waits for the pipes", /DispatchSemaphore\(value: 0\)/.test(utils) && /eof\.wait/.test(utils) && !/DispatchGroup/.test(utils) && !/String\(data: data, encoding: \.utf8\) else \{ return \}/.test(utils));
ok("http.download writes off main and rejects when the file cannot be written", /global\(qos[^]*?content\?\.write[^]*?failure =[^]*?main\.async[^]*?reject\.call\(withArguments: \[failure\]/.test(http));
ok("http completions go back to main", (http.match(/DispatchQueue\.main\.async/g) || []).length >= 2);
ok("message hub escapes names and payloads", /JSONEncoder\(\)\.encode\(string\)/.test(hub) && !/_emit\(`/.test(hub));

// Web views: WebKit only calls this method when its handler type matches the SDK's
for (const name of ["PluginOverlayView", "PluginSidebarView", "PluginStandaloneWindow", "GuideWindowController", "SettingsPagePlugin"]) {
  ok(name + " declares the navigation policy with the SDK's handler type",
    /decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable \(WKNavigationActionPolicy\) -> Void\)/.test(read(name + ".swift")));
}
const instance = read("JavascriptPluginInstance.swift");
for (const name of ["PluginOverlayView", "PluginSidebarView", "PluginStandaloneWindow"]) {
  ok(name + " allows only what canNavigate accepts", /canNavigate\(to: navigationAction\.request\.url\) == true \? \.allow : \.cancel/.test(read(name + ".swift")));
}
ok("canNavigate allows the plugin's files, blank pages and listed sites, and nothing else",
  /func canNavigate[^]*?case "about": return true\s*case "file": return isInsideFolder\(url, root: plugin\.root\)\s*case "http", "https": return canAccess\(url: url\)\s*default: return false/.test(instance));

// Values that cross between the app, the plugin and its pages
const js = require("vm");
const polyfill = (poly.match(/let requirePolyfill = """\n([^]*?)\n"""/) || [])[1] || "";
{
  const loads = [];
  const scope = js.createContext({
    __require__: (file, resolveOnly) => {
      if (file === "../../out.js") return undefined;
      const path = "/root/" + file.replace("./", "");
      if (resolveOnly) return path;
      loads.push(path);
      return { "/root/no.js": false, "/root/zero.js": 0, "/root/empty.js": "", "/root/broken.js": undefined, "/root/a.js": { path } }[path];
    },
  });
  js.runInContext(polyfill, scope);
  ok("require loads a file once, however its path is spelled",
    js.runInContext(`require("a.js") === require("./a.js") && require("../../out.js") === undefined`, scope) && loads.length === 1);
  loads.length = 0;
  ok("a module that exports false, 0 or an empty string is loaded once too",
    js.runInContext(`[["no.js", false], ["zero.js", 0], ["empty.js", ""]].every(([f, v]) => require(f) === v && require(f) === v)`, scope) && loads.length === 3);
  loads.length = 0;
  ok("a module that failed to load is tried again",
    js.runInContext(`require("broken.js") === undefined && require("broken.js") === undefined`, scope) && loads.length === 2);
}
ok("a property set on iina.core does not throw in strict mode", /set\(obj, prop, value\) \{[^}]*return true \}/.test(read("JavascriptAPICore.swift")));
ok("setUIVisibility(false) hides the interface", /disableUI = !visible/.test(read("JavascriptAPICore.swift")));
ok("a file handle never calls a method that raises",
  !/readData\(ofLength|readDataToEndOfFile|seekToEndOfFile|seek\(toFileOffset|closeFile|offsetInFile|handle\.write\((?!contentsOf)/.test(file));
ok("messages from a page are parsed as JSON", /options: \.fragmentsAllowed/.test(hub) && !/dropFirst/.test(hub));
ok("simple mode content is passed as a string literal",
  ["PluginOverlayView", "PluginStandaloneWindow"].every((name) => !/_simpleModeSet\w+\(`/.test(read(name + ".swift"))));
ok("one long exec does not hold back the others", /plugin\.identifier\)", qos: \.background, attributes: \.concurrent/.test(read("JavascriptPluginInstance.swift")));
const controller = read("MPVController.swift");
ok("a property is observed for plugins in its own format, once",
  /mpv_unobserve_property\(mpv, id\)[^]*?mpv_observe_property\(mpv, id, property, MPV_FORMAT_NODE\)/.test(controller) &&
  /case MPV_FORMAT_NODE:\s*data = /.test(controller));
ok("a property the app watches without its value still reaches plugins with it, and only once",
  /observeProperties\[property\] == nil else \{ return \}/.test(controller) &&
  /withoutValue = observeProperties\[name\] == MPV_FORMAT_NONE\s*player\.events\.emit\(eventName, data: withoutValue \? getNode\(name\) \?\? NSNull\(\) : data\)/.test(controller) &&
  (controller.match(/events\.emit\(eventName, data:/g) || []).length === 1);
ok("the plugins' observers are removed on both ways out", (controller.match(/^    unobserveProperties\(\)/gm) || []).length === 2);

ok("a preference is checked before it is encoded, NaN included",
  /isValidJSONObject\(\[value\]\),\s*let json = try\? String\(data: JSONSerialization\.data\(withJSONObject: value, options: \.fragmentsAllowed/.test(read("SettingsPagePlugin.swift")));

const pluginPage = read("SettingsPagePlugin.swift");
const received = src.functionBody(pluginPage, "didReceive message: WKScriptMessage)") || "";
ok("a settings page cannot crash the app with a short message",
  /\["set": 2, "get": 2, "error": 5\][^]*?data\.count >= minimumCount\[name\] \?\? 1,\s*let prefName = data\[0\]/.test(received));
ok("only the settings page itself is listened to",
  /message\.frameInfo\.request\.url[^]*?starts\(with: prefURL\.absoluteString\) else \{ return \}[^]*?message\.body/.test(received));
ok("a plugin that cannot be checked for updates does not stop the others",
  /for plugin in [^\n]*\{\s*do \{\s*dict\[plugin\.identifier\] = try await plugin\.checkNewVersion\(\) != nil\s*\} catch/.test(src.functionBody(pluginPage, "func checkForAllPluginUpdates()") || ""));

// Unload
const core = read("PlayerCore.swift");
const plugin = read("JavascriptPlugin.swift");
ok("each release package downloads into a directory of its own",
  /tempDirURL\.appendingPathComponent\(tempFolder[^]*?downloadDir\.appendingPathComponent\(plgzName\)/.test(plugin));
const event = read("JavascriptAPIEvent.swift");
const global = read("JavascriptAPIGlobal.swift");
ok("unload runs once and tells the plugin before it tears down",
  /func unload\(\) \{\s*guard !isUnloaded else \{ return \}\s*isUnloaded = true[^]*?emit\(\.pluginWillUnload\)[^]*?tearDown\(\)\s*\}/.test(instance));
ok("the unload event reaches only the plugin's own listeners", /for \(id, name\) in addedListeners where name == event/.test(event));
ok("a reload unloads the old instance before it creates the new one",
  /func reloadPlugin\(_[^]*?instance\.unload\(\)[^]*?JavascriptPluginInstance\(player: self, plugin: plugin\)/.test(core) &&
  /unloadGlobalInstance\(\)\s*globalInstance = \.init/.test(plugin));
ok("clearing, removing and recreating plugins unload them",
  /func clearPlugins\(\)[^]*?forEach \{ \$0\.unload\(\) \}/.test(core) && /func remove\(\) -> Int\? \{\s*unloadGlobalInstance\(\)/.test(plugin) &&
  /func recreateAllPlugins\(\) \{\s*plugins\.forEach \{ \$0\.unloadGlobalInstance\(\) \}/.test(plugin));
ok("players created by a plugin reload too, and drop their plugins before they shut down",
  /for player in JavascriptAPIGlobalController\.playerCores where player\.loadsAllPlugins/.test(core) && /\$0\.clearPlugins\(\)\s*\$0\.mainWindow\.close\(\)\s*\$0\.shutdown\(\)/.test(global));

ok("a track file needs the file system permission to be changed",
  /if player != nil, let trackType \{[^}]*?forWrite && !permitted\(to: \.accessFileSystem\)[^]*?trackPath\(path/.test(api));
ok("a new instance gets the past events on its own listeners",
  /created\?\.replayPastEvents\(\)/.test(core) &&
  /func replayPastEvents\(\)[^]*?emit\(\.windowLoaded\)[^]*?emit\(\.mpvInitialized\)[^]*?emit\(\.fileStarted\)[^]*?guard player\.info\.state\.loaded, player\.info\.currentURL == url[^]*?emit\(\.fileLoaded/.test(instance) &&
  !/events\.emit\(\.(windowLoaded|mpvInitialized|fileLoaded|fileStarted)/.test(read("AppDelegate.swift")));

// After an unload
ok("a permission check fails closed without a plugin", /pluginInstance\?\.plugin\?\.permissions\.contains\(permission\) \?\? false/.test(api));
ok("a late callback is dropped once the plugin is unloaded", /guard let pluginInstance, !pluginInstance\.isUnloaded else \{ return \}\s*function\.call/.test(api));
ok("no API file unwraps the plugin of its instance unchecked",
  ["JavascriptAPI", "JavascriptAPIPreferences", "JavascriptAPIUtils", "JavascriptAPISidebarView", "JavascriptAPIStandaloneWindow", "JavascriptAPIWebSocket"]
    .every((name) => !/pluginInstance\.plugin\.(?!dataURL|tmpURL)/.test(read(name + ".swift"))));

// Threads: JavaScript is entered on main only
ok("exec hooks run on main, the last one queued before EOF is signalled",
  /output\.finish\(\) \{\s*DispatchQueue\.main\.async \{ hook\.call[^]*?\}\s*\}\s*eof\.signal\(\)/.test(utils) &&
  /forHook: hook != nil\) \{\s*DispatchQueue\.main\.async \{ hook\?\.call/.test(utils));
ok("the xmlrpc result returns to main", /xmlrpc\.call\(method, args\) \{ response in\s*DispatchQueue\.main\.async/.test(http));
ok("the web socket send result returns to main", /callback: \{ error in\s*DispatchQueue\.main\.async/.test(ws));
ok("every web socket callback forwards to main",
  (server.match(/(newConnectionHandler|stateUpdateHandler) = \{ \[weak self\] \w+ in\s*DispatchQueue\.main\.async/g) || []).length === 3 &&
  /DispatchQueue\.main\.async \{\s*self\?\.delegate\?\.connection\(connID, receivedData/.test(server));

const devTool = read("JavascriptDevTool.swift");
ok("the developer tool forgets its window and context on close", /window\.onClose = [^]*?exceptionHandler = previousHandler[^]*?logHandler = nil\s*windows\[ctx\] = nil/.test(devTool));
ok("the developer tool never waits for main from inside JavaScript", !/executeOnMainThread|main\.sync/.test(devTool));
ok("a collected listener is skipped", !/listeners\[name\] else|callback\.value\.call/.test(hub) && !/callback\?\.value\.call/.test(read("PluginInputManager.swift")));

const playlistAPI = src.read("iina/JavascriptAPIPlaylist.swift") || "";
check("a plugin's playlist calls run in the order it makes them",
  [(playlistAPI.match(/inOrder \{ \$0\./g) || []).length, /player!\.(playlist(Remove|Move)|playFileInPlaylist|navigateInPlaylist)/.test(playlistAPI)], [6, false]);

finish("PLUGIN HOST CHECKS");
