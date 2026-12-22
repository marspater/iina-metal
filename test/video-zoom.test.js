"use strict";

// Pinch to zoom. The arithmetic is lifted out of iina/VideoZoom.swift as it is, compiled with a few lines that use
// it, and compared with mpv's own rule for where a video is drawn (src_dst_split_scaling in video/out/aspect.c):
//
//   left edge = (view - size) / 2 + pan * size, with size = video * 2^video-zoom
//
//   node test/video-zoom.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const source = src.read("iina/VideoZoom.swift") || "";
const placement = (source.match(/struct VideoPlacement[^]*?\n}\n/) || [])[0];
const sent = (source.match(/struct SentZooms[^]*?\n}\n/) || [""])[0];
const window = src.read("iina/MainWindowController.swift") || "";
const core = src.read("iina/PlayerCore.swift") || "";
const body = (text, signature) => src.functionBody(text, signature) || "";

const program = `import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif
${placement}
${sent}
func edges(_ p: VideoPlacement, _ v: CGSize, _ w: CGSize) -> (l: Double, r: Double, t: Double, b: Double) {
  let x = v.width * p.scale, y = v.height * p.scale
  let l = (w.width - x) / 2 + p.pan.x * x, t = (w.height - y) / 2 + p.pan.y * y
  return (l, l + x, t, t + y)
}
let view = CGSize(width: 1600, height: 1000)
var video = view
// The part of the video under a point of the view, that point counted from the top left corner.
func under(_ x: Double, _ y: Double, _ p: VideoPlacement) -> (Double, Double) {
  let e = edges(p, video, view)
  return ((x - e.l) / (e.r - e.l), (y - e.t) / (e.b - e.t))
}
func near(_ a: Double, _ b: Double) -> Bool { abs(a - b) < 1e-9 }
var p = VideoPlacement()
let before = under(1200, 600, p)
for _ in 0..<10 { p.zoom(by: 1.1, around: CGPoint(x: 400, y: 100), video: video, view: view) }
let after = under(1200, 600, p)
print("anchor", near(before.0, after.0) && near(before.1, after.1))
p.move(by: CGPoint(x: 30, y: -20), video: video, view: view)
let moved = under(1230, 580, p)
print("follows", near(after.0, moved.0) && near(after.1, moved.1))
video.height = 900  // from here on with bars above and below
p.move(by: CGPoint(x: 1e5, y: 1e5), video: video, view: view)
var e = edges(p, video, view)
print("topleft", near(e.l, 0) && near(e.t, 0))
p.move(by: CGPoint(x: -1e5, y: -1e5), video: video, view: view)
e = edges(p, video, view)
print("bottomright", near(e.r, 1600) && near(e.b, 1000))
p.zoom(by: 0.01, around: CGPoint(x: -700, y: 300), video: video, view: view)
print("out", p == VideoPlacement())
p.zoom(by: 1000, around: .zero, video: video, view: view)
print("limit", p.scale == 8)
p = VideoPlacement(); p.zoom(by: 1.05, around: CGPoint(x: 0, y: 400), video: video, view: view)
e = edges(p, video, view)
print("bars", near(e.t, 1000 - e.b))
p = VideoPlacement(scale: 0.5); p.zoom(by: 1.5, around: .zero, video: video, view: view, atLeast: 0.5)
let grown = near(p.scale, 0.75)
p.zoom(by: 0.8, around: .zero, video: video, view: view, atLeast: 0.5)
let shrunk = near(p.scale, 0.6)
p.zoom(by: 0.1, around: .zero, video: video, view: view, atLeast: 0.5)
print("small", grown && shrunk && near(p.scale, 0.5))
var sent = SentZooms()
[0, 0.4, 0, 0.7, 1.2].forEach { sent.append($0) }
// Some are never reported, and all come back as a float.
let own = sent.includes(0) && sent.includes(Double(Float(0.4))) && sent.includes(Double(Float(1.2)))
print("echo", own)
print("others", !sent.includes(0) && !sent.includes(1.3) && sent.includes(1.2))
sent.append(0)  // the reset sent again, behind a step mpv had not come to
var next = SentZooms()
[0, 1, 0].forEach { next.append($0) }
_ = next.includes(1); _ = next.includes(0)  // a pinch and its reset, both reported
if !next.includes(1) { next.restart(at: 1) }  // zoomed with the keys
next.append(1); next.append(1.5)  // the next pinch
print("next", next.includes(1.5) && !next.includes(0) && !next.includes(1))
print("late", sent.includes(1.2) && sent.includes(0) && !sent.includes(1.2))
`;

if (!placement) {
  ok("the arithmetic is in iina/VideoZoom.swift", false);
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "video-zoom-"));
  fs.writeFileSync(path.join(dir, "main.swift"), program);
  const built = spawnSync("swiftc", ["-o", path.join(dir, "run"), path.join(dir, "main.swift")], { encoding: "utf8" });
  if (built.error && built.error.code === "ENOENT") {
    skip("the arithmetic", "no swiftc");
  } else {
    const said = built.status === 0
      ? spawnSync(path.join(dir, "run"), { encoding: "utf8" }).stdout
      : String(built.error || built.stderr);
    const holds = (name) => said.includes(name + " true");
    ok("the point under the fingers stays there while zooming", holds("anchor"), said);
    ok("the video follows two fingers", holds("follows"), said);
    ok("the video stops at the top left of the view", holds("topleft"), said);
    ok("the video stops at the bottom right of the view", holds("bottomright"), said);
    ok("zooming all the way out puts the video back exactly", holds("out"), said);
    ok("zooming in ends at 8 times", holds("limit"), said);
    ok("a video that still has bars above and below stays centred", holds("bars"), said);
    ok("a video the user's options draw smaller does not jump to its full size", holds("small"), said);
    ok("a pinch is not taken for a change by somebody else", holds("echo"), said);
    ok("a reset or a step from the keyboard is noticed during and after a pinch", holds("others"), said);
    ok("a late step of the pinch does not undo a reset for good", holds("late"), said);
    ok("a pinch does not take a change by somebody else for one of an earlier pinch", holds("next"), said);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

ok("the numbers stored for the older pinch settings keep their meaning",
  /case windowSize = 0\s*case fullscreen\s*case zoom = 3\s*case none = 2/.test(src.read("iina/Preference.swift") || "") &&
  /defaultValue = PinchAction\.windowSize/.test(src.read("iina/Preference.swift") || ""));
ok("two fingers move the video only while it is zoomed in, and not over a slider",
  /if pinchAction == \.zoom, videoZoom\.isZoomed, event\.hasPreciseScrollingDeltas, !seekOverride, !volumeOverride,\s*!wasPlayingBeforeSeeking \{\s*videoZoom\.scroll\(event\)\s*return/
    .test(body(window, "override func scrollWheel(")));
const pinch = body(source, "func pinch(");
ok("mpv does not save the zoom of a pinch with the playback position, whichever way it quits",
  /\[MPVOption\.Video\.videoZoom, MPVOption\.Video\.videoPanX, MPVOption\.Video\.videoPanY\][^]*?\.changeList, args: \[MPVOption\.WatchLater\.watchLaterOptions, "remove", option\]/.test(pinch));
ok("mpv saves the user's own zoom again once the pinch is undone",
  /apply\(\)[^]*for option in unsavedOptions \{[^]*asyncCommand\(\.changeList, args: \[MPVOption\.WatchLater\.watchLaterOptions, "append", option\]/.test(body(source, "func reset()") + body(source, "private func release()")));
ok("a zoom from the keys ends the pinch, and one that undoes it is the user's from then on",
  /^[^\n]*\n(\s*\/\/[^\n]*\n)?\s*if !sentZooms\.includes\(zoom\)/.test(body(source, "func zoomChanged(")) &&
  /isPinching = false[^]*settle\(at: zoom\)[^]*releaseIfUndone\(at: zoom\)/.test(body(source, "private func zoomChangedByOthers(")) &&
  /apply\(\)\s*releaseIfUndone/.test(body(source, "private func settle(")) && /if isOwn, zoom <= 0 \{ release\(\) \}/.test(body(source, "private func releaseIfUndone(")));
ok("a zoom from the keys runs behind the steps of the pinch, not ahead of them",
  /isPinching = false[^]*afterQueuedRequests \{[^]*command\(\)[^]*settle\(at:/.test(body(source, "func yield(")) &&
  /videoZoom\.yield\(to:/.test(body(src.read("iina/PlayerWindowController.swift") || "", "func handleKeyBinding(")));
ok("an option the user took off mpv's list between two pinches stays off it", /if restoresUnderWay == 0 \{ unsavedOptions = \[\] \}/.test(pinch));
ok("the zoom is undone behind the pinches mpv has not come to yet, never past them",
  /placement = original\s*apply\(\)/.test(body(source, "func reset()")) && /original = placement/.test(body(source, "func pinch(")) &&
  !/mpv\.set(Double|String|Flag|Int)\(/.test(source) && (body(source, "private func apply()").match(/setStringAsync/g) || []).length === 3);
ok("a pinch that goes on after the zoom was undone changes nothing",
  /isPinching = false/.test(body(source, "func reset()")) && /guard isPinching, let/.test(pinch));
ok("the app knows of a zoom from the keys",
  /MPVOption\.Video\.videoZoom: MPV_FORMAT_DOUBLE/.test(src.read("iina/MPVController.swift") || "") &&
  /videoZoom\.zoomChanged\(to: zoom\)/.test(src.read("iina/MPVController.swift") || "") &&
  /isZoomed\.toggle\(\)/.test(body(source, "func zoomChanged(")) && /readPlacement\(\)/.test(body(source, "func scroll(")));
check("the zoom ends with the file, in music mode and in the crop tool",
  [body(core, "func fileStarted("), body(core, "func switchToMiniPlayer("),
    body(src.read("iina/InteractiveMode.swift") || "", "func enter(mode")].map((text) => text.includes("videoZoom.reset()")),
  [true, true, true]);
ok("no text is looked for in a zoomed video, whose overlay would not line up",
  /!mainWindow\.videoZoom\.isZoomed/.test(src.read("iina/LiveTextSupport.swift") || ""));
ok("the mpv key set zooms in without Shift too", /^Alt\+=\s+add video-zoom\s+0\.1/m.test(src.read("iina/config/input.conf") || ""));

finish("VIDEO ZOOM CHECKS");
