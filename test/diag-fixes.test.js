"use strict";

// F3: the Inspector's Diagnostics tab. The text is compiled as it is with stand-in mpv values, and the
// window controller runs with real AppKit controls, never shown, against a stand-in player and
// pasteboard.
//
//   node test/diag-fixes.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const inspector = src.read("iina/InspectorWindowController.swift") || "";
const start = inspector.indexOf("// MARK: - Diagnostics text");
const end = inspector.indexOf("// MARK: - Diagnostics tab");

ok("the Inspector has the diagnostics text", start >= 0 && end > start);

if (start >= 0 && end > start) {
  if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) {
    skip("diagnostics text", "no swiftc");
  } else {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "diag-fixes-"));
    process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
    const files = ["MPVProperty.swift", "MPVOption.swift"].map((name) => {
      fs.writeFileSync(path.join(work, name), src.read("iina/" + name));
      return path.join(work, name);
    });
    fs.writeFileSync(path.join(work, "text.swift"), "import Foundation\n" + inspector.slice(start, end));
    fs.writeFileSync(path.join(work, "main.swift"), `
let values = ["current-vo": "gpu-next", "hwdec-current": "videotoolbox", "video-target-params/gamma": "pq",
              "frame-drop-count": "3", "current-ao": ""]
print(playbackDiagnosticsText(read: { values[$0] }, shaders: ["/Users/someone/shaders/a.glsl", "~~/b.glsl"],
                              layer: "PQ, EDR on", headroom: (current: 2, potential: 16)))
print("----")
print(playbackDiagnosticsText(read: { _ in nil }, shaders: [], layer: nil, headroom: nil))
`);
    const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", path.join(work, "run"),
      path.join(work, "main.swift"), path.join(work, "text.swift"), ...files], { encoding: "utf8" });
    ok("diagnostics text: compiles", built.status === 0, (built.stderr || "").slice(0, 600));
    if (built.status === 0) {
      const [full, empty] = spawnSync(path.join(work, "run"), [], { encoding: "utf8" }).stdout.split("----\n");
      const lines = full.split("\n");
      for (const line of ["Video driver: gpu-next", "Audio driver: n/a", "Hardware decoder: videotoolbox",
        "HDR target: primaries n/a, gamma pq, sig-peak n/a", "Video layer: PQ, EDR on",
        "EDR headroom: 2.00 now, 16.00 potential", "Dropped frames (output): 3", "Shaders: a.glsl, b.glsl"]) {
        ok("diagnostics say " + line, lines.includes(line), full);
      }
      ok("diagnostics name no folder", !full.includes("/Users/"), full);
      check("missing values read n/a", ["EDR headroom: n/a", "Video layer: n/a", "Shaders: none"].every((l) => empty.includes(l)), true);
    }
  }
}

// The tab selector and the Copy Diagnostics button, clicked as a user would.
const cut = (from, to) => {
  const a = inspector.indexOf(from);
  const b = to ? inspector.indexOf(to, a) : inspector.length;
  return a >= 0 && b > a ? inspector.slice(a, b) : null;
};

const STAND_INS = `
// Shadows AppKit's class, so the copy button leaves the clipboard alone. In memory, as under load the real service
// now and then returns nothing.
final class NSPasteboard {
  static let general = NSPasteboard()
  private var text: String?
  func clearContents() { text = nil }
  func setString(_ string: String, forType type: AppKit.NSPasteboard.PasteboardType) { text = string }
  func string(forType type: AppKit.NSPasteboard.PasteboardType) -> String? { text }
}
enum Preference {
  enum Key: String { case compactUI }
  static func bool(for key: Key) -> Bool { false }
}
struct UIHelper {
  init(scope: String) {}
  func localized(_ key: String) -> String { key }
}
enum Logger {
  enum Level { case verbose }
  static func makeSubsystem(_ name: String, _ more: [String] = []) -> String { name }
  static func log(_ text: String, level: Level, subsystem: String) {}
}
struct MemoryUsage { static let shared = MemoryUsage(); func logUsage(_ when: String) {} }
extension Notification.Name {
  static let iinaFileLoaded = Notification.Name("a"), iinaMainWindowChanged = Notification.Name("b")
  static let iinaVIDChanged = Notification.Name("c"), iinaAIDChanged = Notification.Name("d")
  static let iinaTracklistChanged = Notification.Name("e")
}
struct PlaybackInfo {
  struct State { let active = true }
  let state = State()
  let videoTracks: [String] = [], audioTracks: [String] = [], subTracks: [String] = []
}
final class MPVController {
  func getString(_ name: String) -> String? { name == "current-vo" ? "gpu-next" : nil }
  func getNode(_ name: String) -> Any? { nil }
}
final class VideoLayer { var colorspace: CGColorSpace?; var wantsExtendedDynamicRangeContent = false }
final class VideoView { let videoLayer = VideoLayer() }
final class MainWindow: NSWindowController { let loaded = false; let videoView = VideoView() }
final class PlayerCore {
  static let lastActive = PlayerCore()
  let info = PlaybackInfo()
  let mpv: MPVController! = MPVController()
  let mainWindow = MainWindow(window: nil)
}
extension Double { var groupedStringUpTo6Decimals: String { "\\(self)" } }
class OtherTab: NSViewController, InspectorTabUpdating {
  override func loadView() { view = NSView() }
  func updateInfo(dynamic: Bool) {}
}
final class GeneralVC: OtherTab {}
final class TracksVC: OtherTab {}
final class FileVC: OtherTab {}
final class StatusVC: OtherTab {}
`;

// Never names DiagnosticsVC, so a revision without the tab still compiles and fails on what it does.
const DRIVER = `
import Cocoa
_ = NSApplication.shared
NSApp.setActivationPolicy(.prohibited)
let controller = InspectorWindowController()
let toolbar = controller.window!.toolbar!
let identifier = controller.toolbarDefaultItemIdentifiers(toolbar)[0]
let tabs = controller.toolbar(toolbar, itemForItemIdentifier: identifier, willBeInsertedIntoToolbar: true)!.view as! NSSegmentedControl
print("segments", tabs.segmentCount)
tabs.selectedSegment = tabs.segmentCount - 1
NSApp.sendAction(tabs.action!, to: tabs.target, from: tabs)
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.2))
let content = controller.window!.contentViewController as! NSTabViewController
let shown = content.tabViewItems[content.selectedTabViewItemIndex].viewController!
print("selected", String(describing: type(of: shown)))
let board = NSPasteboard.general
if let button = shown.view.subviews.compactMap({ $0 as? NSButton }).first {
  print("button", button.title)
  NSApp.sendAction(button.action!, to: button.target, from: button)
}
let copied = board.string(forType: .string) ?? ""
print("copied", copied.split(separator: "\\n").first.map(String.init) ?? "nothing")
`;

const window = cut("fileprivate let topPadding", "extension NSGridView");
const field = cut("class CommonField: NSTextField", "class TrackPropertyField");
ok("the Inspector window and its tab controller can be cut out", window !== null && field !== null);
if (process.platform !== "darwin") {
  skip("diagnostics tab and copy button", "AppKit is macOS only");
} else if (window !== null && field !== null) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "diag-tab-"));
  process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
  const write = (name, text) => {
    fs.writeFileSync(path.join(work, name), "import Cocoa\n" + text);
    return path.join(work, name);
  };
  const files = [
    write("inspector.swift", [STAND_INS, window, field, cut("// MARK: - Diagnostics text") || ""].join("\n")),
    ...["ConstraintsSugar.swift", "LayoutValue.swift", "MPVProperty.swift", "MPVOption.swift"]
      .map((name) => write(name, src.read("iina/" + name))),
    write("main.swift", DRIVER),
  ];
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", path.join(work, "run"), ...files],
    { encoding: "utf8" });
  ok("diagnostics tab: compiles", built.status === 0, (built.stderr || "").slice(0, 900));
  if (built.status === 0) {
    const r = spawnSync(path.join(work, "run"), [], { encoding: "utf8", timeout: 30000 });
    const out = r.stdout.split("\n");
    ok("the tab selector has a fifth tab", out.includes("segments 5"), r.stdout + r.stderr);
    ok("the fifth tab selects the diagnostics view", out.includes("selected DiagnosticsVC"), r.stdout);
    ok("Copy Diagnostics puts the shown report on the pasteboard",
      out.includes("button copy_diagnostics") && out.includes("copied Video driver: gpu-next"), r.stdout);
  }
}

finish("DIAGNOSTICS CHECKS");
