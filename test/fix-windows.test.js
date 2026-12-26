"use strict";

// Window, sidebar, Live Text, OSD, slider and Touch Bar fixes. The app's own code is lifted out of its files,
// compiled next to stand-ins for what it calls, and run.
//
//   node test/fix-windows.test.js
//   IINA_SOURCE_REF=0c5d2bb0 node test/fix-windows.test.js    (the sources before the fixes)

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (name) => {
  const text = src.read("iina/" + name);
  if (!text) ok("the sources still have iina/" + name, false);
  return text || "";
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), "fix-windows-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));

const hasCompiler = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status === 0;

/** A declaration, from the line holding `signature` to the closing brace at that line's indentation. */
function decl(file, signature, containing = "") {
  const text = read(file);
  for (let at = text.indexOf(signature); at >= 0; at = text.indexOf(signature, at + 1)) {
    const start = text.lastIndexOf("\n", at) + 1;
    const indent = text.slice(start).match(/^ */)[0];
    const end = text.indexOf("\n" + indent + "}\n", at);
    const found = text.slice(start, end + indent.length + 2);
    if (!found.includes(containing)) continue;
    // The stand-in class has no superclass, so the lifted member itself must not say it overrides.
    const [first, ...rest] = found.split("\n");
    return [first.replace(/@IBAction |@objc |\boverride (?=func )/g, ""), ...rest].join("\n");
  }
  ok("iina/" + file + " still has " + signature, false);
  return "";
}

/** Compiles the program and runs it. Each line it prints is `name|true` or `name|false`. */
function run(name, main, files = []) {
  if (!hasCompiler) return skip(name, "no swiftc");
  const dir = path.join(work, name.replace(/\W+/g, "-"));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "main.swift"), main);
  const inputs = files.map((file) => {
    fs.writeFileSync(path.join(dir, file), read(file));
    return path.join(dir, file);
  });
  const program = path.join(dir, "run");
  const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-swift-version", "5", "-o", program,
    path.join(dir, "main.swift"), ...inputs], { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 1200));
  if (built.status !== 0) return;
  const ran = spawnSync(program, [], { encoding: "utf8", timeout: 60000 });
  for (const line of (ran.stdout || "").split("\n")) {
    const [label, result] = line.split("|");
    if (result) ok(name + ": " + label, result === "true");
  }
  ok(name + ": runs to the end", ran.status === 0, (ran.stderr || String(ran.signal)).slice(0, 600));
}

const report = `func check(_ name: String, _ value: Bool) { print("\\(name)|\\(value)"); fflush(stdout) }`;

run("crop mode", `import Foundation
import CoreGraphics
${report}
extension Notification.Name { static let iinaVideoParamsChanged = Notification.Name("v") }
enum Color { case black, white }
struct Appearance { var isDark = true }
class Button { var isEnabled = false }
class Window { var backgroundColor = Color.white; let effectiveAppearance = Appearance() }
class Removable { func removeFromSuperview() {} }
class Box: Removable { var selectedRect = CGRect(x: 1, y: 2, width: 30, height: 40) }
class VideoView { var shadow: Any? }
class Label { var stringValue = "" }
class Segment { var selectedSegment = 0 }
class Info { var videoHeight: Int? = 100 }
class Player {
  let info = Info()
  var resumed = 0
  func resume() { resumed += 1 }
  func postNotification(_ n: Notification.Name) {}
}
class LiveText { var analyzed = 0; func requestAnalysis() { analyzed += 1 } }
class MainWindow {
  enum Edge { case top, bottom, leading, trailing }
  var window: Window? = Window()
  let player = Player()
  let videoView = VideoView()
  let liveText = LiveText()
  var standardWindowButtons = [Button()]
  var interactiveMode: Controller!
  func updateVideoViewConstraints(_ c: [Edge: CGFloat]) {}
}
class Controller {
  var mainWindow: MainWindow!
  var isActive = false
  var currentMode: Int?
  var isPausedPriorToInteractiveMode = false
  let cropBoxView = Box(), controlBar = Removable()
  let cropRectLabel = Label(), predefinedAspectSegment = Segment()
  var cropx = 0, cropy = 0, cropw = 0, croph = 0
  var readableCropString: String { "" }
${decl("InteractiveMode.swift", "func exit(")}
${decl("InteractiveMode.swift", "func selectedRectUpdated()")}
}
func make(paused: Bool) -> (MainWindow, Controller) {
  let w = MainWindow(), c = Controller()
  w.interactiveMode = c; c.mainWindow = w; c.isActive = true; c.isPausedPriorToInteractiveMode = paused
  return (w, c)
}
var (w, c) = make(paused: false)
c.exit()
check("leaving the mode resumes a video that was playing", w.player.resumed == 1 && !c.isActive)
(w, c) = make(paused: true)
c.exit()
check("and analyzes one that was paused", w.player.resumed == 0 && w.liveText.analyzed == 1)
(w, c) = make(paused: false)
var ran = false
c.exit { ran = true }
check("Done still runs its action", ran)
${read("InteractiveMode.swift").includes("func exit(resume:") ? `
for paused in [false, true] {
  (w, c) = make(paused: paused)
  c.exit(resume: false)
  check("a closing player is left alone, paused \\(paused)", w.player.resumed == 0 && w.liveText.analyzed == 0 && !c.isActive)
}` : `check("the mode can be left without resuming", false)`}
(w, c) = make(paused: false)
w.player.info.videoHeight = nil
c.selectedRectUpdated()
check("a box dragged while the next file loads does not trap", true)
`);

run("closing the window", `import Foundation
import CoreGraphics
${report}
var calls: [String] = []
struct UserDefaults { static let standard = UserDefaults(); func set(_ v: Any?, forKey: String) {} }
enum MPVOption { enum Window { static let fullscreen = "fullscreen" } }
enum State { case idle, playing }
enum PIP { case inPIP, notInPIP }
enum FullScreen { case windowed, fullscreen(legacy: Bool, priorWindowedFrame: CGRect) }
enum Event { case windowWillClose }
class Mpv { func setFlag(_ n: String, _ v: Bool) {} }
class Events { func emit(_ e: Event) {} }
class Info { var state = State.playing }
class Player { let info = Info(), mpv = Mpv(), events = Events(); func stop() { calls.append("stop") } }
class TrackingView { var trackingAreas: [Int] = []; func removeTrackingArea(_ a: Int) {} }
class Window { var contentView: TrackingView? = TrackingView(); var frame = CGRect.zero }
class Hideable { var isHidden = false }
class Mode {
  func exit(resume: Bool = true) { calls.append("exit \\(resume)") }
}
class Controller {
  var shouldApplyInitialWindowSize = false, isWindowHidden = true, isShowingPersistentOSD = false
  var isPausedDueToInactive = true, isPausedDueToMiniaturization = true
  var pipStatus = PIP.notInPIP
  var fsState = FullScreen.fullscreen(legacy: true, priorWindowedFrame: .zero)
  let player = Player(), interactiveMode = Mode(), playSlider = TrackingView()
  let thumbnailPeekView = Hideable(), timePreviewView = Hideable()
  var window: Window? = Window()
  func releaseVideoAfterFullScreenAnimation() {}
  func exitPIP() {}
  func hideOSD() {}
  // Leaving legacy full screen leaves the mode as a user's toggle does.
  func legacyAnimateToWindowed(framePriorToBeingInFullscreen: CGRect) { interactiveMode.exit() }
${decl("MainWindowController.swift", "func windowWillClose(")}
}
let c = Controller()
c.windowWillClose(Notification(name: .init("close")))
check("crop mode is left first, without resuming", calls.first == "exit false")
check("and before the player stops", calls.firstIndex(of: "exit false").map { $0 < calls.firstIndex(of: "stop")! } ?? false)
check("a pause for inactivity is forgotten", !c.isPausedDueToInactive)
check("a pause for miniaturizing is forgotten", !c.isPausedDueToMiniaturization)
`);

run("open URL window", `import Foundation
${report}
var stops = 0, closes = 0, logged: [String] = []
struct Refused: Error {}
enum KeychainService { case httpAuth }
enum KeychainAccess {
  static func write(username: String, password: String, forService: KeychainService, server: String, port: Int?) throws { throw Refused() }
}
enum Logger {
  enum Level { case error }
  static func log(_ s: String, level: Level) { logged.append(s) }
}
enum Utility { static func showAlert(_ s: String) {} }
class Player { func stop() { stops += 1 }; func openURL(_ u: URL) {} }
enum PlayerCore { static func activeOrNewForMenuAction(isAlternative: Bool) -> Player { Player() } }
class Window { func close() { closes += 1 }; func makeFirstResponder(_ v: Any?) {} }
class Field { var stringValue = "secret-password" }
class CheckBox { enum State { case on, off }; var state = State.on }
class Overlay { var isHidden = true }
class Controller {
  var window: Window? = Window()
  var playerCore: Player?
  var isAlternativeAction = false
  let rememberPasswordCheckBox = CheckBox(), usernameField = Field(), passwordField = Field(), overlayView = Overlay()
  func getURL() -> (url: URL?, hasScheme: Bool) { (URL(string: "http://host/a"), true) }
${decl("OpenURLWindowController.swift", "func cancelOperation(")}
${decl("OpenURLWindowController.swift", "func cancelBtnAction(")}
${decl("OpenURLWindowController.swift", "func openBtnAction(")}
}
let c = Controller()
c.playerCore = Player()
c.cancelOperation(nil)
check("Esc stops the load before closing", stops == 1 && closes == 1)
c.cancelBtnAction(c)
check("so does Cancel", stops == 2 && closes == 2)
c.openBtnAction(c)
check("a password that cannot be saved is logged", logged.count == 1)
check("without the login", !logged.joined().contains("secret-password"))
`);

run("sidebar hidden while it opens", `import Foundation
${report}
var completions: [() -> Void] = []
struct CAMediaTimingFunction { enum Name { case easeIn }; init(name: Name) {} }
class NSAnimationContext {
  var duration = 0.0
  var timingFunction: CAMediaTimingFunction?
  static func runAnimationGroup(_ changes: (NSAnimationContext) -> Void, completionHandler: @escaping () -> Void) {
    changes(NSAnimationContext()); completions.append(completionHandler)
  }
}
func runCompletions() { let pending = completions; completions = []; pending.forEach { $0() } }
enum AccessibilityPreferences { static func adjustedDuration(_ d: Double) -> Double { d } }
let SideBarAnimationDuration = 0.24, sidebarMaxWidth: CGFloat = 400
enum ViewType { case hidden, video; var localizedName: String { "" } }
enum Side { case left }
enum AnimationState { case hidden, willShow, shown, willHide }
enum Edge { case all }
class Constraint { var constant: CGFloat = 0; func animator() -> Constraint { self } }
class Content { func padding(_ e: Edge) {} }
class Container {
  var alphaValue: CGFloat = 1, isHidden = true, subviews: [Int] = [], content: Content?
  func animator() -> Container { self }
  func setAccessibilityLabel(_ s: String?) {}
  func setContent(_ v: Content) { content = v }
}
class SideBar {
  var animationState = AnimationState.hidden, status = ViewType.hidden
  let side = Side.left, view = Container(), widthConstraint = Constraint(), edgeConstraint = Constraint()
  let visibleEdgeMargin: CGFloat = 0
}
class SidebarViewController { let view = Content(); let width: CGFloat = 300; var downShift: CGFloat = 0 }
class Window { func resetCursorRects() {} }
extension Comparable { func clamped(to r: ClosedRange<Self>) -> Self { min(max(self, r.lowerBound), r.upperBound) } }
class Mode { var isActive = false }
class MainWindow { let interactiveMode = Mode(); let window: Window? = Window(); func setWindowToolbar() {} }
class Controller {
  let mainWindow = MainWindow(), panel = SideBar()
  var useFadeForSidebar = false
  func sideBar(for side: Side) -> SideBar { panel }
  func side(for type: ViewType) -> Side { .left }
  func setTitlebarConstraint(for side: Side, _ constant: CGFloat, animated: Bool) {}
  func titlebarConstantWhenShown(width: CGFloat, margin: CGFloat, side: Side) -> CGFloat { 0 }
${decl("SidebarController.swift", "private func showSideBar(")}
${decl("SidebarController.swift", "func hideSideBar(side:")}
  func show() { showSideBar(viewController: SidebarViewController(), type: .video) }
}
let c = Controller()
c.show()
var after = false
c.hideSideBar(side: .left) { after = true }
runCompletions()
check("what waited for the hide runs", after)
check("the panel ends up hidden", c.panel.animationState == .hidden && c.panel.view.isHidden)
c.show(); c.show(); runCompletions()
check("a second show still finishes as shown", c.panel.animationState == .shown)
c.useFadeForSidebar = true
c.hideSideBar(side: .left)
c.panel.view.alphaValue = 0  // the fade has got this far
c.show()
check("a show during a fade is visible", c.panel.view.alphaValue == 1)
`);

run("scroll view and its parent", `import Cocoa
${report}
class UIHelper { static let shared = UIHelper(); func localized(_ k: String) -> String { k } }
// Layout is not under test.
struct Side {
  static let vertical = Side(), leading = Side(), trailing = Side(), y = Side()
  static func trailing(_ v: Int) -> Side { Side() }
}
extension NSView {
  @discardableResult func size(width: Int) -> NSView { self }
  @discardableResult func padding(_ s: Side...) -> NSView { self }
  @discardableResult func center(_ s: Side) -> NSView { self }
  @discardableResult func spacing(_ s: Side, to view: NSView) -> NSView { self }
}
extension NSImage { static func sf(_ name: String) -> NSImage? { NSImage(systemSymbolName: name, accessibilityDescription: nil) } }
${decl("SidebarVideoPane.swift", "class HorizontalScrollViewWithIndicator")}
weak var parent: NSView?
weak var child: NSView?
autoreleasepool {
  let view = HorizontalScrollViewWithIndicator(frame: .zero)
  parent = view; child = view.scrollView
}
check("both are freed", parent == nil && child == nil)
`);

const subs = read("SidebarSubtitlesPane.swift");
const observed = "player.observe(.iinaTracklistChanged, block: block)";
const block = subs.slice(subs.indexOf("    let block = {"), subs.indexOf(observed) + observed.length);
run("subtitle pane", `import Foundation
${report}
extension Notification.Name {
  static let iinaSIDChanged = Notification.Name("s")
  static let iinaTracklistChanged = Notification.Name("t")
}
struct MPVTrack { enum TrackType { case sub, secondSub }; var isImageSub = false, isAssSub = false }
class Info { func currentTrack(_ t: MPVTrack.TrackType) -> MPVTrack? { nil } }
class PlayerCore {
  let info = Info()
  var blocks: [(Notification) -> Void] = []
  func observe(_ n: Notification.Name, block: @escaping (Notification) -> Void) { blocks.append(block) }
}
class Stack { enum Priority { case mustHold, notVisible }; func setVisibilityPriority(_ p: Priority, for v: Int) {} }
let stack = Stack(), textStyleView = 0, imageWarning = 1, assWarning = 2
func build(_ player: PlayerCore) {
${block}
}
weak var freed: PlayerCore?
autoreleasepool {
  let player = PlayerCore()
  freed = player
  build(player)
}
check("the player its observers belong to is freed", freed == nil)

var sent = 0
enum EventType { case leftMouseDown, leftMouseDragged, leftMouseUp, keyDown }
struct Event { let type: EventType }
struct App { var currentEvent: Event? }
var NSApp = App()
class Slider { var doubleValue = 1.0 }
class Delayed { func setSubDelay(_ v: Double, forPrimary: Bool) { sent += 1 } }
class Delay {
  let slider = Slider(), input = Slider(), player = Delayed(), isPrimary = true
  func updateIndicator() {}
${decl("SidebarSubtitlesPane.swift", "func sliderAction()", "setSubDelay")}
}
let delay = Delay()
delay.sliderAction()
check("a delay set with no event at hand is applied", sent == 1)
NSApp.currentEvent = Event(type: .leftMouseDragged)
delay.sliderAction()
check("a drag is not applied until it ends", sent == 1)
NSApp.currentEvent = Event(type: .leftMouseUp)
delay.sliderAction()
check("and is then", sent == 2)
`);

const tags = (read("SidebarAudioPane.swift").match(/^fileprivate let eq\w+Tag = .*$/gm) || []).join("\n");
run("equalizer menu", `import Cocoa
${report}
${tags}
extension NSMenu {
  func addItem(withTitle title: String, tag: Int) {
    let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    item.tag = tag
    addItem(item)
  }
}
enum EQProfile { static var userEQs: [String: Int] = ["X": 0] }
class Pane {
  let eqPopUpButton = NSPopUpButton()
${decl("SidebarAudioPane.swift", "func menuNeedsUpdate(")}
${decl("SidebarAudioPane.swift", "func findItem(")}
}
let pane = Pane()
let menu = pane.eqPopUpButton.menu!
menu.autoenablesItems = false
menu.addItem(withTitle: "manual", tag: eqCustomMenuItemTag)
menu.addItem(withTitle: "save", tag: eqSaveMenuItemTag)
menu.addItem(withTitle: "rename", tag: eqRenameMenuItemTag)
menu.addItem(withTitle: "delete", tag: eqDeleteMenuItemTag)
menu.addItem(withTitle: "X", tag: eqUserDefinedProfileMenuItemTag)
pane.eqPopUpButton.selectItem(withTitle: "X")
EQProfile.userEQs = [:]  // deleted in another window
pane.menuNeedsUpdate(menu)
check("the manual entry is selected", pane.eqPopUpButton.selectedTag() == eqCustomMenuItemTag)
check("nothing is offered for the deleted profile", menu.item(withTag: eqRenameMenuItemTag)!.isHidden && menu.item(withTag: eqDeleteMenuItemTag)!.isHidden)
pane.menuNeedsUpdate(menu)
pane.eqPopUpButton.select(nil)
pane.menuNeedsUpdate(menu)
check("a menu with nothing selected opens again", pane.eqPopUpButton.selectedTag() == eqCustomMenuItemTag)
`);

run("copying playlist rows", `import Cocoa
${report}
extension NSPasteboard.PasteboardType {
  static let iinaPlaylistItem = NSPasteboard.PasteboardType("test.playlist-item")
  static let nsFilenames = NSPasteboard.PasteboardType("NSFilenamesPboardType")
}
extension Array { subscript(at i: Int) -> Element? { indices.contains(i) ? self[i] : nil } }
struct Item { let filename: String }
struct Locked { let value: [Item]; func withLock<T>(_ body: ([Item]) -> T) -> T { body(value) } }
class Info { var $playlist: Locked { Locked(value: [Item(filename: "/a")]) } }
`.replace("class Info { var $playlist: Locked { Locked(value: [Item(filename: \"/a\")]) } }", `@propertyWrapper struct Listed {
  var wrappedValue: [Item]
  var projectedValue: Locked { Locked(value: wrappedValue) }
}
class Info { @Listed var playlist = [Item(filename: "/a")] }`) + `class Player { let info = Info(); let subsystem = 0 }
enum Logger { enum Level { case error }; static func log(_ s: String, level: Level, subsystem: Int) {} }
class Pane {
  let player = Player()
${decl("SidebarPlaylistPane.swift", "func copyToPasteboard(")}
}
let board = NSPasteboard(name: .init("fix-windows-test-\\(getpid())"))
Pane().copyToPasteboard(NSTableView(), writeRowsWith: IndexSet([0, 5]), to: board)
check("rows that no longer exist are left out", board.propertyList(forType: .nsFilenames) as? [String] == ["/a"])
board.releaseGlobally()
`);

run("OSD and screenshot preview", `import Cocoa
${report}
class OSD {
  let stackView = NSStackView()
  private var accessoryView: NSView?
${decl("OSDView.swift", "func addAccessoryView(")}
${decl("OSDView.swift", "func removeAccessoryView()")}
}
let osd = OSD()
weak var freed: NSView?
autoreleasepool {
  let view = NSView()
  freed = view
  osd.addAccessoryView(view)
  osd.removeAccessoryView()
}
check("a hidden accessory view is freed", freed == nil)

var logged = 0
enum Logger { enum Level { case error }; static func log(_ s: String, level: Level) { logged += 1 } }
class PlayerCore { static let active = PlayerCore(); func hideOSD() {} }
class Preview {
  var fileURL: URL? = URL(fileURLWithPath: "/nonexistent/fix-windows/shot.png")
${decl("ScreenshotOSDView.swift", "func deleteBtnAction(")}
}
Preview().deleteBtnAction(0)
check("a screenshot that cannot be deleted is logged", logged == 1)
`);

run("moving history files to the Trash", `import Foundation
${report}
var trashed: [String] = [], alerts = 0
struct Refused: Error {}
struct FileManager {
  static let \`default\` = FileManager()
  func trashItem(at url: URL, resultingItemURL: Any?) throws { trashed.append(url.absoluteString); throw Refused() }
}
enum Response { case alertFirstButtonReturn }
enum Utility {
  static func quickAskPanel(_ k: String, sheetWindow: Any?, callback: (Response) -> Void) { callback(.alertFirstButtonReturn) }
  static func showAlert(_ k: String, arguments: [String]) { if k == "playlist.error_deleting" { alerts += 1 } }
}
struct PlaybackHistory { let url: URL }
class History {
  var window: Any?
  func reloadData() {}
${decl("HistoryWindowController.swift", "private func removeFileAfterConfirmation(")}
  func remove(_ e: [PlaybackHistory]) { removeFileAfterConfirmation(e) }
}
History().remove([PlaybackHistory(url: URL(fileURLWithPath: "/a")), PlaybackHistory(url: URL(string: "http://host/b")!)])
check("a failure is shown", alerts == 1)
check("a stream is not sent to the Trash", trashed == ["file:///a"])
`);

run("play slider and its loop knobs", `import Cocoa
${report}
enum Preference {
  enum Key { case disablePlaySliderScrolling }
  static func bool(for k: Key) -> Bool { false }
}
extension Notification.Name { static let iinaPlaySliderLoopKnobChanged = Notification.Name("k") }
extension NSColor { static let mainSliderLoopKnob = NSColor.black }
class PlaySliderCell: NSSliderCell {
  var knobWidth: CGFloat = 3, knobHeight: CGFloat = 12, knobRadius: CGFloat = 1
  func drawKnob(_ r: NSRect, forceDark: Bool) {}
  override func knobRect(flipped: Bool) -> NSRect { NSRect(x: 0, y: 0, width: 3, height: 12) }
}
extension Comparable { func clamped(to r: ClosedRange<Self>) -> Self { min(max(self, r.lowerBound), r.upperBound) } }
weak var slider: PlaySlider?
weak var knob: PlaySliderLoopKnob?
autoreleasepool {
  let s = PlaySlider(frame: NSRect(x: 0, y: 0, width: 200, height: 20))
  slider = s; knob = s.abLoopA
}
check("they are freed together", slider == nil && knob == nil)
`, ["PlaySlider.swift", "PlaySliderLoopKnob.swift"]);

run("mini player volume popover", `import Foundation
${report}
enum PK { case osdAutoHideTimeout }
enum Preference { static func double(for k: PK) -> Double { 60 } }
class Controller {
  var hideVolumeControlTask: DispatchWorkItem?
  func showVolumePopover(animated: Bool) {}
  func hideVolumeControl() {}
${decl("MiniPlayerWindowController.swift", "func handleVolumePopover(")}
}
weak var freed: Controller?
autoreleasepool {
  let c = Controller()
  freed = c
  c.handleVolumePopover(false, false, true)
}
check("scrolling the volume does not keep the controller alive", freed == nil)
`);

const touchBarSource = read("TouchBarSupport.swift");
const timeCases = touchBarSource.slice(touchBarSource.indexOf("    case .time:"), touchBarSource.indexOf("    case .ahead15Sec,\n         .back15Sec"));

run("Touch Bar time labels", `import Cocoa
${report}
struct VideoTime { static let zero = VideoTime(stringRepresentation: "0:00"); var stringRepresentation: String }
class Info { var videoDuration: VideoTime? = VideoTime(stringRepresentation: "0:00") }
class Player { let info = Info() }
class DurationDisplayTextField: NSTextField { enum Mode { case current, remaining, duration }; var mode = Mode.current }
enum Preference { enum Key { case touchbarShowRemainingTime }; static func bool(for key: Key) -> Bool { false } }
extension NSTouchBarItem.Identifier { static let time = Self("time"), remainingTimeOrTotalDuration = Self("total") }
class Support {
  let player = Player()
  let sizingTouchBarTextField = NSTextField()
${(touchBarSource.match(/^ *(private )?(let posLabels|var touchBarPosLabels)\b.*$/gm) || []).join("\n")}
  func item(_ identifier: NSTouchBarItem.Identifier) -> NSTouchBarItem? {
    switch identifier {
${timeCases}
    default: return nil
    }
  }
  ${(read("TouchBarSupport.swift").match(/var touchBarPosLabelWidthLayouts?\b.*/) || [""])[0]}
${decl("TouchBarSupport.swift", "func setupTouchBarUI()")}
}
let s = Support()
func widths() -> [CGFloat] { s.touchBarPosLabels.flatMap { $0.constraints.filter { $0.firstAttribute == .width }.map(\\.constant) } }
autoreleasepool {
  for _ in 0..<3 { _ = s.item(.time); _ = s.item(.remainingTimeOrTotalDuration) }
  s.setupTouchBarUI()
}
check("labels of dropped items are not kept", s.touchBarPosLabels.isEmpty)
let items = [s.item(.time)!, s.item(.remainingTimeOrTotalDuration)!]
s.setupTouchBarUI()
let first = widths()
s.player.info.videoDuration = VideoTime(stringRepresentation: "100:00:00")
s.setupTouchBarUI()
let second = widths()
check("each label has one width", first.count == 2 && second.count == 2)
check("both follow the next file's duration", second.allSatisfy { $0 > first[0] })
withExtendedLifetime(items) {}
`);

run("Live Text preference observer", `import Foundation
${report}
var observers = 0
class UserDefaults {
  static let standard = UserDefaults()
  func addObserver(_ o: NSObject, forKeyPath: String, options: NSKeyValueObservingOptions = [], context: UnsafeMutableRawPointer?) { observers += 1 }
  func removeObserver(_ o: NSObject, forKeyPath: String) { observers -= 1 }
}
enum Preference {
  enum Key: String { case compactUI }
${decl("Preference.swift", "class Observer: NSObject")}
}
let PK = Preference.Key.self
class MainWindowController {}
class LiveTextController: NSObject {
  weak var mainWindow: MainWindowController!
  ${(read("LiveTextSupport.swift").match(/private let prefObserver.*/) || [""])[0]}
  func updateOverlayInsets() {}
${decl("LiveTextSupport.swift", "init(mainWindow:")}
}
autoreleasepool {
  let c = LiveTextController(mainWindow: MainWindowController())
  check("it observes while alive", observers == 1)
  _ = c
}
check("and not after it is freed", observers == 0)
`);

run("Live Text overlay", `import Cocoa
${report}
enum Level { case debug, warning }
func liveTextLog(_ s: String, level: Level = .debug) {}
enum Preference { static let isLiveTextEnabled = true }
enum State { case paused }
struct ImageAnalyzer {
  struct Configuration { enum Kind { case text }; init(_ k: [Kind]) {} }
  struct Analysis { func hasResults(for k: Configuration.Kind) -> Bool { true } }
  enum Orientation { case up }
  func analyze(_ i: NSImage, orientation: Orientation, configuration: Configuration) async throws -> Analysis { Analysis() }
}
class ImageAnalysisOverlayView: NSView { var analysis: ImageAnalyzer.Analysis? }
struct Insets { static func all(_ v: CGFloat) -> Insets { Insets() } }
extension NSView { func padding(_ i: Insets) {} }
@MainActor class Layer { func captureSnapshot() async -> NSImage? { NSImage(size: NSSize(width: 1, height: 1)) } }
@MainActor class VideoView { let videoLayer = Layer() }
@MainActor class Info { let state = State.paused }
@MainActor class Player { let info = Info() }
@MainActor class MainWindow { let videoView = VideoView(); let videoViewContainer: NSView! = NSView(); let player = Player() }
@MainActor class Controller {
  let mainWindow = MainWindow()
  var analysisTask: Task<Void, Never>?
  var overlayView: NSView?
  var snapshotSize = NSSize.zero
  var isAvailable: Bool { true }
  func setupLiveTextOverlay() -> ImageAnalysisOverlayView { let v = ImageAnalysisOverlayView(); overlayView = v; return v }
  func snapshotColorSpaceName(_ i: NSImage) -> String { "" }
  func refreshUI() {}
${decl("LiveTextSupport.swift", "func requestAnalysisImpl()")}
}
let c = Controller()
for _ in 0..<2 {
  c.requestAnalysisImpl()
  await c.analysisTask?.value
}
check("a later analysis replaces the overlay", c.mainWindow.videoViewContainer.subviews.count == 1)
`);

run("arrow buttons at speed", `import Foundation
${report}
class NSButton { var intValue: Int32; init(_ value: Int32 = 0) { intValue = value } }
enum AppData { static let availableSpeedValues: [Double] = [0.25, 0.5, 1, 2, 4] }
class Controller {
  enum ArrowButtonAction { case speed, playlist, seek }
  var arrowBtnFunction = ArrowButtonAction.speed
  var maxPressure: Int32 = 0
  var oldIndex = 2
  var lastClick = Date()
  var speedValueIndex = 2
  var minimumPressDuration: TimeInterval = 60
  var speed = 1.0
  func arrowButtonAction(left: Bool) { speed = AppData.availableSpeedValues[speedValueIndex] }
${decl("MainWindowController.swift", "func leftButtonAction(")}
${decl("MainWindowController.swift", "func rightButtonAction(")}
}
let c = Controller()
// Accessibility sends the action once, with no press before it.
c.leftButtonAction(NSButton()); check("one press on Slower is one step down", c.speed == 0.5)
c.leftButtonAction(NSButton()); c.leftButtonAction(NSButton()); check("and stops at the slowest speed", c.speed == 0.25)
c.speedValueIndex = 2
c.rightButtonAction(NSButton()); check("one press on Faster is one step up", c.speed == 2)
c.rightButtonAction(NSButton()); c.rightButtonAction(NSButton()); check("and stops at the fastest speed", c.speed == 4)
c.leftButtonAction(NSButton()); check("Slower from a fast speed goes below normal", c.speed == 0.5)
// A mouse sends the press (1) and then the release (0).
c.speedValueIndex = 2
c.rightButtonAction(NSButton(1)); c.rightButtonAction(NSButton()); check("a click still keeps one step", c.speed == 2)
c.speedValueIndex = 2
c.minimumPressDuration = 0
c.leftButtonAction(NSButton(1)); c.leftButtonAction(NSButton()); check("a long press still goes back to 1x", c.speed == 1)
`);

run("small fixes", `import Foundation
${report}
enum Logger { enum Level { case warning }; static func log(_ message: String, level: Level) {} }
extension Array { subscript(at index: Int) -> Element? { indices.contains(index) ? self[index] : nil } }
struct Time { let stringRepresentation: String }
struct Chapter { let time: Time }
func padded(_ times: [String]) -> [String] {
  let chapters = times.map { Chapter(time: Time(stringRepresentation: $0)) }
${read("MenuController.swift").match(/ {4}let padder = [^]*?\n {4}\}\n/)?.[0] ?? ""}
  return times.map(padder)
}
check("chapter times are padded to the last one", padded(["0:05", "1:00:00"]) == ["0:00:05", "1:00:00"])
check("a chapter list out of order does not trap", padded(["1:00:00", "05:00"]) == ["1:00:00", "05:00"])

class MPVFilter {
  enum FilterType: String { case crop }
  static let formats: [FilterType: String] = [.crop: "w:h:x:y"]
  var type: FilterType?, name: String, label: String?, params: [String: String]?
${decl("MPVFilter.swift", "init(name: String, label: String?, params:")}
}
check("a filter parameter without a name is kept", MPVFilter(name: "crop", label: nil, params: ["@0": "9", "@4": "1"]).params == ["w": "9", "@4": "1"])

enum JustXMLRPC {
  static let iso8601DateFormatter = DateFormatter()
${decl("JustXMLRPC.swift", "static func toValueElement(")}
  static func xml(_ value: Any) -> String { toValueElement(value).xmlString }
}
check("a JavaScript 1 is sent as a number", JustXMLRPC.xml(NSNumber(value: 1)) == "<value><int>1</int></value>")
check("and true as a boolean", JustXMLRPC.xml(NSNumber(value: true)) == "<value><boolean>1</boolean></value>" && JustXMLRPC.xml(true) == JustXMLRPC.xml(NSNumber(value: true)))
`);

run("control names", `import AppKit
${report}
extension NSView {
${decl("Extensions.swift", "func nameControls(")}
}
struct LayoutValue { func use(_ block: (CGFloat) -> Void) { block(8) } }
${decl("UIHelper.swift", "func hStack(align: NSLayoutConstraint.Attribute = .centerY, spacing: LayoutValue, _ views: [NSView])")}
let toggle = NSSwitch(), picker = NSPopUpButton(), slider = NSSlider(), field = NSTextField(), named = NSSwitch(), reset = NSButton(title: "Reset", target: nil, action: nil)
named.setAccessibilityLabel("Own name")
_ = hStack(spacing: LayoutValue(), [NSTextField(labelWithString: "Size"), toggle, NSTextField(labelWithString: "Border"), NSStackView(views: [picker, slider, field]), named, reset])
check("a switch is named after the label before it", toggle.accessibilityLabel() == "Size")
check("so are the controls nested in a row", [picker, slider, field].allSatisfy { $0.accessibilityLabel() == "Border" })
check("a name already set stays", named.accessibilityLabel() == "Own name")
check("a button keeps its title", reset.accessibilityLabel() != "Border")
`);
ok("the toolbar buttons work while another window is key", /button\.target = mainWindow\n/.test(decl("OSCView.swift", "func setupOSCToolbarButtons()")));
ok("settings rows name their controls", /\$0\.nameControls\(label\.stringValue\)/.test(read("SettingsItem.swift")));
ok("the arrow of a settings row opens it for VoiceOver", /toggleExpandable\(\)/.test(decl("SettingsItem.swift", "func disclosureButtonAction(")) &&
  /disclosureButton\.action = #selector\(disclosureButtonAction\)/.test(read("SettingsItem.swift")));

// Crop mode ends wherever its video goes away (UI5-1), and the shuffle flag is read on two threads (PB-5).
ok("a new file and music mode leave crop mode", [["func fileStarted(", "resume: false"], ["func switchToMiniPlayer(", ""]].every(([f, how]) =>
  (src.functionBody(read("PlayerCore.swift"), f) || "").includes(`interactiveMode.exit(${how})`)));
ok("the shuffle flag is atomic", /@Atomic var isShuffled/.test(read("PlaybackInfo.swift")));

finish("WINDOW FIX CHECKS");
