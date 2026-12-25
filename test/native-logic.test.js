"use strict";

// Small pieces of the app that run without it. Each source file is compiled as it is, next to a few lines that use it
// and stand-ins for what it calls, so these checks run the code rather than read it. The keychain check works in a
// keychain file of its own, made and deleted here: it never opens the login keychain.
//
//   node test/native-logic.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => {
  const text = src.read("iina/" + name);
  // A moved file must not make the checks that look for something missing pass.
  if (!text) ok("the sources still have iina/" + name, false);
  return text || "";
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), "native-logic-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));

const hasCompiler = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status === 0;

/** Compiles `main` with files of iina/ and returns what it prints, or null with a failed check. */
function run(name, main, files, args) {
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
  const said = spawnSync(path.join(dir, "run"), args || [], { encoding: "utf8", timeout: 30000 });
  ok(name + ": runs to its end", said.status === 0, said.stderr.slice(0, 600));
  return said.stdout;
}

const LOGGER = `
struct Logger {
  enum Level { case debug, warning, error }
  struct Subsystem {}
  static func makeSubsystem(_ name: String) -> Subsystem { Subsystem() }
  static func log(_ message: String, level: Level = .debug, subsystem: Subsystem = Subsystem()) {}
}
`;

// ---------------------------------------------------------------------------
// input.conf
// ---------------------------------------------------------------------------

{
  // [line, action, comment, the line as saved]; null where the line is no binding
  const lines = [
    ['x show-text "#a"', 'show-text "#a"', null, 'x show-text "#a"'],
    ['x show-text "a  b" # note', 'show-text "a  b"', " note", 'x show-text "a  b"   # note'],
    ['x show-text "say \\"#1\\"" #c', 'show-text "say \\"#1\\""', "c", 'x show-text "say \\"#1\\""   #c'],
    ["x show-text '#  b' ; show-text `X#  cX` # d", "show-text '#  b' ; show-text `X#  cX`", " d", "x show-text '#  b' ; show-text `X#  cX`   # d"],
    ['x show-text it"s # not quoted"', 'show-text it"s', ' not quoted"', 'x show-text it"s   # not quoted"'],
    ['x show-text "open # end', 'show-text "open', " end", 'x show-text "open   # end'],
    ['" add volume  5#louder', "add volume  5", "louder", '" add volume 5   #louder'],
    ['#@iina x toggle-music-mode', "toggle-music-mode", null, "#@iina x toggle-music-mode"],
    ["#@iina#", null],
    ["#@iina# x y", null],
    ["  # only a comment", null],
    ["x #no command", null],
    ["x", null],
  ];
  const conf = path.join(work, "input.conf");
  fs.writeFileSync(conf, lines.map(([line]) => line + "\n").join(""));
  const said = run("input.conf", `import Foundation
${LOGGER}
struct NSColor { static let textColor = 0 }
extension NSAttributedString.Key { static let foregroundColor = NSAttributedString.Key("color") }
struct Preference { enum Key { case displayKeyBindingRawValues }; static func bool(for: Key) -> Bool { false } }
struct KeyCodeHelper {
  static func normalizeMpv(_ key: String) -> String { key }
  static func macOSKeyEquivalent(from: String, usePrintableKeyName: Bool) -> (String, Int)? { nil }
  static func readableString(fromKey: String, modifiers: Int) -> String { "" }
}
struct KeyBindingTranslator { static func readableCommand(fromAction: [String], isIINACommand: Bool) -> String { "" } }
extension Notification.Name { static let iinaKeyBindingChanged = Notification.Name("changed") }
let rows = KeyMapping.parseInputConf(at: CommandLine.arguments[1])!.map { [$0.rawAction, $0.comment as Any? ?? NSNull(), $0.confFileFormat] }
let typed = KeyMapping(rawKey: "x", rawAction: "")
typed.rawAction = "show-text \\"a  b\\"  1000 # why"
print(String(data: try! JSONSerialization.data(withJSONObject: ["rows": rows, "typed": typed.readableAction] as [String: Any]), encoding: .utf8)!)
`, ["KeyMapping.swift", "StreamReader.swift"], [conf]);
  if (said) {
    const parsed = JSON.parse(said);
    check("each line is read the way mpv reads it, and saved unchanged", parsed.rows, lines.filter((line) => line[1] !== null).map((line) => line.slice(1)));
    check("an action typed in the settings keeps its quoted spaces and its comment", parsed.typed, 'show-text "a  b" 1000 # why');
  }
}

// ---------------------------------------------------------------------------
// Keychain
// ---------------------------------------------------------------------------

{
  const said = run("keychain", `import Foundation
import Security
// These stand in front of the calls KeychainAccess makes, and send them to the keychain of this check.
var file: SecKeychain!
func own(_ query: CFDictionary, _ key: CFString, _ value: Any) -> CFDictionary {
  var query = query as! [String: Any]
  query[key as String] = value
  return query as CFDictionary
}
func SecItemAdd(_ query: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
  Security.SecItemAdd(own(query, kSecUseKeychain, file!), result)
}
func SecItemCopyMatching(_ query: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
  Security.SecItemCopyMatching(own(query, kSecMatchSearchList, [file!]), result)
}
func SecItemUpdate(_ query: CFDictionary, _ changes: CFDictionary) -> OSStatus {
  Security.SecItemUpdate(own(query, kSecMatchSearchList, [file!]), changes)
}
SecKeychainSetUserInteractionAllowed(false)
guard SecKeychainCreate(CommandLine.arguments[1], 4, "test", false, nil, &file) == errSecSuccess else { exit(2) }
func write(_ user: String, _ password: String, _ service: KeychainAccess.ServiceName, _ server: String? = nil, _ port: Int? = nil) {
  do { try KeychainAccess.write(username: user, password: password, forService: service, server: server, port: port) } catch { print("write failed:", error) }
}
func read(_ user: String?, _ service: KeychainAccess.ServiceName, _ server: String? = nil, _ port: Int? = nil) -> String {
  (try? KeychainAccess.read(username: user, forService: service, server: server, port: port))?.password ?? "none"
}
let web = KeychainAccess.ServiceName.httpAuth, plugin = KeychainAccess.ServiceName("plugin - service")
// an item as earlier versions wrote it
_ = SecItemAdd([kSecClass: kSecClassInternetPassword, kSecAttrService: web.rawValue, kSecAttrLabel: web.rawValue,
                kSecAttrAccount: "u", kSecAttrServer: "host", kSecValueData: "old"] as CFDictionary, nil)
print("saved before:", read(nil, web, "host"))
write("u", "p8080", web, "host", 8080)
write("u", "new", web, "host")
print("changed:", read(nil, web, "host", 0), read(nil, web, "host", 8080))
// another app's password for the same account
_ = SecItemAdd([kSecClass: kSecClassInternetPassword, kSecAttrLabel: "other app", kSecAttrProtocol: kSecAttrProtocolHTTPS,
                kSecAttrAccount: "o", kSecAttrServer: "host2", kSecValueData: Data("theirs".utf8)] as CFDictionary, nil)
write("o", "ours", web, "host2")
var theirs: CFTypeRef?
_ = SecItemCopyMatching([kSecClass: kSecClassInternetPassword, kSecAttrLabel: "other app", kSecReturnData: true] as CFDictionary, &theirs)
print("other app:", String(decoding: theirs as? Data ?? Data(), as: UTF8.self))
write("a", "p1", plugin); write("b", "p2", plugin); write("b", "p3", plugin)
print("accounts:", read("a", plugin), read("b", plugin))
SecKeychainDelete(file)
`, ["KeychainAccess.swift"], [path.join(work, "check.keychain")]);
  if (said !== null) {
    check("a saved password is found, replaced, and never mixed up with another port, app or account", said.trim().split("\n"),
      ["saved before: old", "changed: new p8080", "other app: theirs", "accounts: p1 p3"]);
  }
}

// ---------------------------------------------------------------------------
// The web socket server of the plugins
// ---------------------------------------------------------------------------

{
  const lan = Object.values(os.networkInterfaces()).flat().filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);
  const said = run("web socket server", `import Foundation
import Network
${LOGGER}
final class Delegate: WebSocketServerDelegate {
  func stateUpdated(_ state: NWListener.State) {
    if case .failed(let error) = state { print("failed", error); exit(1) }
    guard state == .ready else { return }
    let port = String(server.listener.port!.rawValue)
    DispatchQueue.global().async {
      for host in CommandLine.arguments.dropFirst() {
        let probe = Process()
        probe.launchPath = "/usr/bin/nc"
        // -G bounds the connect itself: to a VPN address -w alone leaves it waiting far longer.
        probe.arguments = ["-z", "-G", "2", "-w", "2", host, port]
        probe.standardError = FileHandle.nullDevice
        try! probe.run()
        probe.waitUntilExit()
        print(host, probe.terminationStatus == 0 ? "open" : "closed")
      }
      exit(0)
    }
  }
  func newConnection(_ conn: NWConnection, connID: String) {}
  func connection(_ conn: String, stateUpdated state: NWConnection.State) {}
  func connection(_ conn: String, receivedData data: Data, context: NWConnection.ContentContext) {}
}
let delegate = Delegate()
let server = WebSocketServer(port: 0, label: "check")!
server.delegate = delegate
server.start()
dispatchMain()
`, ["WebSocketServer.swift"], ["127.0.0.1", "localhost", ...lan]);
  if (said !== null) {
    check("only this Mac can connect", said.trim().split("\n"), ["127.0.0.1 open", "localhost open", ...lan.map((host) => host + " closed")]);
    if (!lan.length) skip("another device cannot connect", "this Mac has no address on a network");
  }
}

// ---------------------------------------------------------------------------
// Text that comes from a server or an address
// ---------------------------------------------------------------------------

{
  const login = sources.functionBody(read("OpenURLWindowController.swift"), "static func separateLogin(from address: String) -> (address: String, login: (username: String, password: String)?)") || "{ fatalError() }";
  const header = (read("JustExtension.swift").match(/let unicodeStr = (.*)/) || [])[1];
  const said = run("text", `import Foundation
func separateLogin(from address: String) -> (address: String, login: (username: String, password: String)?) ${login}
for address in ["http://us%20er:p%40ss@host:81/a?b=c", "http://user@host/", "udp://@239.0.0.1:1234", "no address"] {
  let (rest, login) = separateLogin(from: address)
  print(rest, login?.username ?? "-", login?.password ?? "-")
}
func fileName(_ field: String) -> String { ${header} }
print(fileName("plain.srt"), fileName(String(data: Data("字幕.srt".utf8), encoding: .isoLatin1)!), fileName("字幕.srt"), fileName("caf\\u{e9}.srt"))
`, []);
  if (said !== null) {
    check("a password never stays in the address, and a server's file name never stops the app", said.trim().split("\n"), [
      "http://host:81/a?b=c us er p@ss", "http://user@host/ - -", "udp://@239.0.0.1:1234 - -", "no address - -",
      "plain.srt 字幕.srt 字幕.srt café.srt",
    ]);
  }
}

// ---------------------------------------------------------------------------
// Read, not run: these need the app's packages or its FFmpeg
// ---------------------------------------------------------------------------

const assrt = read("AssrtSubtitle.swift");
const shooter = read("ShooterSubtitle.swift");
const chooser = read("SubChooseViewController.swift");
for (const [name, text] of [["Assrt", assrt], ["Shooter", shooter]]) {
  ok(name + " answers on main", (text.match(/asyncCompletionHandler: /g) || []).length > 0 && !/asyncCompletionHandler: (?!onMain \{)/.test(text));
  ok(name + " takes nothing in a server's answer for granted", !/ as! |\]!|\)!/.test(text.replace(/AppData\.assrtRegisterLink\)!/, "")));
  ok(name + " rejects when a file cannot be saved", (text.match(/saveToFolder\(/g) || []).length === (text.match(/reject\(OnlineSubtitle\.CommonError\.fsError\)/g) || []).length);
}
ok("the subtitle chooser settles its promise when it is not shown or goes away",
  /player\.sendOSD\(\.foundSub[^]*?onDismiss: \{ \[self\] in[^]*?resolver\.reject\(OnlineSubtitle\.CommonError\.canceled\)/.test(chooser));
check("the chooser belongs to the player that searched",
  ["AssrtSubtitle", "OpenSubSubtitle", "JavascriptPluginSubtitle", "SubChooseViewController"].filter((name) => /PlayerCore\.active/.test(read(name + ".swift"))), []);
ok("a subtitle of which no listed file can be used is taken from its own address", /sub\.fileList = files\.isEmpty \? nil : files/.test(assrt));
const openURL = read("OpenURLWindowController.swift");
ok("a login is never left in the fields for another server",
  /passwordField\.stringValue = login\?\.password \?\? ""\s*loginServer = login == nil \? nil/.test(openURL) &&
  /if loginServer == Self\.server\(of: url\) \{ return \}\s*loginServer = nil/.test(openURL));
ok("a readable key binding is plain text", !/Template\(string: (?!"\{\{% CONTENT_TYPE:TEXT \}\}")/.test(read("KeyBindingTranslator.swift")));

const ffmpeg = read("FFmpegController.m");
ok("a thumbnail is scaled from the size and format of its own frame, which can change within a file",
  /sws_getCachedContext\(sws_ctx,\s*pFrame->width, pFrame->height, pFrame->format,[^]*?CHECK_NOTNULL\(sws_ctx[^]*?sws_scale\(sws_ctx,[^;]*?pFrame->height,/.test(ffmpeg) && !/[^+] sws_ctx = sws_getContext\(/.test(ffmpeg));
ok("a thumbnail keeps the fraction of its second", (ffmpeg.match(/realTime\s*:\(double\)second/g) || []).length === 2);

finish("NATIVE LOGIC CHECKS");
