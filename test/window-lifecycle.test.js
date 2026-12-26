"use strict";

// Window lifecycle guards: PiP, music mode, full-screen animation hold, background task count.
// Nothing here can run without the app, so these are source-shape checks.
//
//   node test/window-lifecycle.test.js

const { ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const win = src.read("iina/MainWindowController.swift");
const core = src.read("iina/PlayerCore.swift");
const info = src.read("iina/PlaybackInfo.swift");

if (!win || !core || !info) {
  skip("window lifecycle", "the sources are not readable at " + src.label);
  finish("WINDOW LIFECYCLE CHECKS");
}

const body = (text, sig) => {
  const found = src.functionBody(text, sig);
  // A renamed function must not make the checks that look for something missing pass.
  if (!found) ok("the sources still have " + sig, false);
  return found || "";
};
const enterPIP = body(win, "func enterPIP(");
const willClose = body(win, "func windowWillClose(");
const mini = body(core, "func switchToMiniPlayer(");

ok("enterPIP refuses .intermediate and the mini player", /guard pipStatus == \.notInPIP, !player\.isInMiniPlayer/.test(enterPIP));
ok("enterPIP releases a held video view before moving it", /releaseVideoAfterFullScreenAnimation\(\)/.test(enterPIP));
ok("switchToMiniPlayer refuses any PiP state", /guard mainWindow\.pipStatus == \.notInPIP/.test(mini));
ok("switchToMiniPlayer releases a held video view before moving it",
  mini.indexOf("releaseVideoAfterFullScreenAnimation()") > 0 &&
  mini.indexOf("releaseVideoAfterFullScreenAnimation()") < mini.indexOf("videoView.removeFromSuperview()"));
ok("windowWillClose clears isWindowHidden before exitPIP and releases the hold",
  willClose.indexOf("isWindowHidden = false") > 0 &&
  willClose.indexOf("isWindowHidden = false") < willClose.indexOf("exitPIP()") &&
  /releaseVideoAfterFullScreenAnimation\(\)/.test(willClose));
ok("windowWillClose leaves fsState alone", !/fsState\s*=/.test(willClose));
ok("toolbar highlight ignores another window's notification",
  (win.match(/guard notification\.object as\? MainWindowController === self else \{ return \}/g) || []).length === 2);
ok("full screen is posted with the sender", !/name: \.iinaFullscreenChanged, object: nil/.test(win));
ok("did-enter only calls mpv while the player is active",
  /if player\.info\.state\.active \{\s*updateWindowParametersForMPV\(\)/.test(win));
ok("background tasks are counted, not flagged",
  /backgroundTaskCount \+= 1/.test(core) && /backgroundTaskCount -= 1/.test(core) && !/backgroundTaskInUse = (true|false)/.test(core));
ok("cross-thread PlaybackInfo properties are atomic",
  ["currentURL", "videoDuration", "currentSubsInfo", "currentVideosInfo"].every((n) => new RegExp("@Atomic var " + n + "\\b").test(info)));
ok("thumbnail cache read is checked against the current file", /guard info\.currentURL == url, info\.mpvMd5 == cacheName, info\.state\.active/.test(core));
ok("late thumbnails are compared with the current file on the main thread",
  /func didGenerate\([^{]*\{\s*DispatchQueue\.main\.async \{ \[self\] in\s*guard let url = info\.currentURL, url\.path == filename/.test(core));
ok("no attribute is written to a file on a remote volume",
  /url\.isFileURL, !info\.isRemoteFile \{[\s\S]{0,700}setxattr/.test(core));

const mpvSource = src.read("iina/MPVController.swift") || "";
ok("every mpv accessor returns when the handle is gone",
  ["command(rawString", "setFlag(", "setInt(", "setDouble(", "setString(", "getInt(", "getDouble(", "getFlag(", "getString(", "getNode(", "setNode("]
    .every((name) => /^[^\n]*\n\s*guard mpv != nil else/.test(src.functionBody(mpvSource, "func " + name) || "")));

const subtitleSearch = src.functionBody(src.read("iina/AutoFileMatcher.swift") || "", "func getAllPossibleSubs()") || "";
ok("subtitles are not looked for on a remote volume, next to the video or in a search folder",
  /isOnRemoteVolume\(currentFolder\.path\) \? \[\] :/.test(subtitleSearch) &&
  /isOnRemoteVolume\(pathURL[^\n]*\{ continue \}[\s\S]*contentsOfDirectory/.test(subtitleSearch));

// Nearly every call that takes a path blocks while a volume does not respond, so each way to open a file asks the
// volume first, in the background.
const before = (file, func, call) => {
  const body = src.functionBody(src.read(file) || "", "func " + func) || "";
  const guard = body.search(/whenVolumes(Respond|Answer)\(/);
  return guard >= 0 && guard < body.indexOf(call);
};
ok("every way to open a file waits for its volume in the background", [
  ["iina/PlayerCore.swift", "openURLsWhenReady(", "openURLs("],
  ["iina/PlayerCore.swift", "openURLString(", "URL(fileURLWithPath"],
  ["iina/AppDelegate.swift", "applicationDidFinishLaunching(", "URL(fileURLWithPath"],
  ["iina/AppDelegate.swift", "handleOpenFile()", "URL(fileURLWithPath"],
  ["iina/AppDelegate.swift", "openFile(_ sender", "noteNewRecentDocumentURL"],
  ["iina/HistoryWindowController.swift", "playInNewWindowAction(", "openURLs("],
  ["iina/SidebarPlaylistPane.swift", "contextMenuPlayInNewWindow(", "openURLs("],
  ["iina/SidebarPlaylistPane.swift", "pasteFromPasteboard(", "getPlayableFiles("],
  ["iina/SidebarPlaylistPane.swift", "addFileAction(", "getPlayableFiles("],
  ["iina/Utility.swift", "revealInFinder(", "activateFileViewerSelecting("],
].every((entry) => before(...entry)) &&
  [["iina/PlayerCore.swift", "openURL(_ url"], ["iina/HistoryWindowController.swift", "playAction("]].every(([file, func]) => {
    const body = src.functionBody(src.read(file) || "", "func " + func) || "";
    return body.includes("openURLsWhenReady(") && !body.includes("openURLs(");
  }));
ok("a network address is not checked as a local path",
  /whenVolumesRespond\(to: urls\.filter\(\\\.isFileURL\)/.test(src.read("iina/Utility.swift") || "") &&
  /whenVolumesAnswer\(urls\.filter\(\\\.isFileURL\)\.map\(\\\.path\)\)/.test(src.functionBody(src.read("iina/PlayerCore.swift") || "", "func openURLsWhenReady(") || ""));
ok("the title of a remote file does not make AppKit read it",
  /isRemoteFile \{[\s\S]*?representedURL = nil/.test(src.functionBody(src.read("iina/MainWindowController.swift") || "", "override func updateTitle()") || "") &&
  /isRemoteFile \? url\.lastPathComponent/.test(src.functionBody(src.read("iina/Titlebar.swift") || "", "func updateTitle()") || ""));

const pathMenu = src.functionBody(src.read("iina/Titlebar.swift") || "", "func showPathMenu()") || "";
ok("the path menu of a remote file with \"..\" ends",
  /part != "\.\."/.test(pathMenu) && !/\.standardizedFileURL\b|standardizingPath/.test(pathMenu) && /parent\.path\.count < current\.path\.count/.test(pathMenu));

ok("opening a file does not undo force-window=immediate",
  !/forceWindow, "yes"/.test(core) && /forceWindow, "immediate"[^]*?asyncCommand\(\.loadfile/.test(core));
const openMain = body(core, "private func openMainWindow(");
ok("opening a file does not wait for the video output, and nothing sent for it can be overtaken",
  /setStringAsync\(MPVOption\.Window\.forceWindow, "immediate"[^]*?asyncCommand\(\.loadfile[^]*?pendingAppends = rest\[\.\.\.\]\s*sendPendingAppends\(\)/.test(openMain) &&
  !/forceWindow/.test(body(core, "func initVideo()")) &&
  /asyncCommand\(\.stop/.test(core) && !/\bcommand\(\.stop/.test(core));
const mpvSourceForAppends = src.read("iina/MPVController.swift") || "";
ok("a large folder is sent in parts, and what mpv refuses is kept",
  /while appendsInFlight < 500, let url = pendingAppends\.first,\s*mpv\.playlistAppendAsync\([^{]*\{\s*pendingAppends\.removeFirst\(\)\s*appendsInFlight \+= 1/.test(core) &&
  /appendsInFlight -= 1\s*sendPendingAppends\(\)/.test(body(core, "func playlistAppendFinished()")) &&
  /UserData\.playlistAppend \{\s*DispatchQueue\.main\.async \{ self\.player\.playlistAppendFinished\(\)/.test(mpvSourceForAppends) &&
  /pendingAppends = \[\]/.test(body(core, "func stop()")));
ok("files refused with no append in flight are tried again, but not after a stop or a shutdown",
  /guard appendsInFlight == 0, !pendingAppends\.isEmpty, mpv\.mpv != nil else \{ return \}\s*DispatchQueue\.main\.asyncAfter[^\n]*sendPendingAppends\(\)/
    .test(body(core, "private func sendPendingAppends()")));
ok("the mini player's clock is refreshed once the player is in music mode",
  /isInMiniPlayer = true\s*refreshSyncUITimer\(\)/.test(mini));
ok("a stop that arrives before mpv began to load still ends in idle",
  /UserData\.stop \{\s*DispatchQueue\.main\.async \{[^}]*self\.player\.stopFinished\(\)/.test(src.read("iina/MPVController.swift") || "") &&
  /\.stopping, mpv\.getFlag\(MPVProperty\.idleActive\),\s*mpv\.getString\(MPVProperty\.path\) == nil[^]*?idleActiveChanged\(\)/.test(body(core, "func stopFinished()")));
ok("the files opened with the first one survive a wait for the previous file to stop",
  (core.match(/pendingUrl = url\s*pendingRest = rest/g) || []).length === 2 && /followedBy: pendingRest/.test(core));
ok("a playlist entry that is not a URL does not end the app", !/currentURL!/.test(body(core, "func fileStarted(")));
ok("a crop chosen before the video size is known does not end the app", !/video(Width|Height)!/.test(body(core, "func setCrop(fromString")));
ok("the timer that updates the player stops while nobody can see it",
  /occlusionState\.contains\(\.visible\) != true \{[^]*?useTimer = false/.test(body(core, "func refreshSyncUITimer()")) &&
  /func windowDidChangeOcclusionState[^]*?refreshSyncUITimer\(\)/.test(win));
ok("a closed player keeps no thumbnails", /info\.thumbnails = \[\]/.test(body(core, "func idleActiveChanged()")));
const thumbnailWrite = body(src.read("iina/ThumbnailCache.swift") || "", "static func write(");
ok("the thumbnail cache is written in one step", /options: \.atomic/.test(thumbnailWrite) && !/createFile/.test(thumbnailWrite));
ok("the live resize flag is cleared before any early return",
  [win, src.read("iina/MiniPlayerWindowController.swift") || ""].every((text) =>
    /^[^\n]*\n\s*videoView\.videoLayer\.inLiveResize = false/.test(body(text, "func windowDidEndLiveResize("))));
ok("the Touch Bar support does not retain its player",
  /private unowned let player: PlayerCore/.test(src.read("iina/TouchBarSupport.swift") || ""));
ok("a plugin's player outlives its mpv shutdown, then leaves no core or observer behind",
  /if isManagedByPlugin \{\s*retainedForShutdown = self/.test(body(core, "func shutdown()")) &&
  /mpv\.mpvUninitRendering\(\)[^]*?retainedForShutdown = nil/.test(body(core, "func mpvHasShutdown()")) &&
  /deinit \{[^]*?TouchBarSettings\.shared\.removeObserver/.test(core));
const events = src.read("iina/MPVController.swift") || "";
ok("compiled shaders are kept between launches, unless the user's configuration says otherwise",
  /setOptionString\(MPVOption\.GPURendererOptions\.gpuShaderCacheDir,\s*Utility\.cacheURL[^]*?ProgramBehavior\.configDir/.test(events));
ok("a command mpv refuses does not end the app",
  !/chkErr/.test(body(events, "func command(_ command")) && !/chkErr/.test(body(events, "func asyncCommand(")));
ok("work for a playlist entry mpv has left is dropped",
  (events.match(/guard !isSuperseded\(\w+\) else \{ return \}/g) || []).length === 2 &&
  /backgroundQueueTicket\.withLock \{ \$0 \+= 1 \}\s*\/\/ Send load file command/.test(core));
ok("the current playlist entry is read from one snapshot",
  /getNode\("playlist"\)/.test(src.functionBody(events, "func isSuperseded(") || "") && !/playlist-current-pos/.test(src.functionBody(events, "func isSuperseded(") || ""));
ok("mpv flags are read as a C int", !/UnsafePointer<Bool>|to: Bool\.self/.test(events));
ok("a node that fails to convert is freed",
  ((src.read("iina/MPVNode.swift") || "").match(/catch \{\s*MPVNode\.free\(node\)\s*throw error/g) || []).length === 2);
ok("a plugin is downloaded off the main thread",
  ((src.read("iina/PluginManager.swift") || "").match(/Task\.detached/g) || []).length === 2);
ok("subtitle providers are registered on the main thread",
  /guard Thread\.isMainThread else[^]*?registerFromPlugin/.test(body(src.read("iina/JavascriptPlugin.swift") || "", "func registerSubProviders()")));
ok("an update is dropped when the plugin was uninstalled during its download",
  /guard JavascriptPlugin\.plugins\.contains\(where: \{ \$0 === plugin \}\) else \{\s*newPlugin\.remove\(\)[^]*?plugin\.remove\(\)/.test(src.read("iina/PluginManager.swift") || ""));

ok("closing the window in legacy full screen leaves a normal window for the next file",
  /fullscreen\(legacy: true, priorWindowedFrame: oldFrame\) = fsState \{[^]*?legacyAnimateToWindowed\([^]*?player\.stop\(\)/.test(willClose));
const app = src.read("iina/AppDelegate.swift") || "";
ok("nothing is opened once the app quits",
  ["func application(_ sender: NSApplication, openFile", "func handleOpenFile()", "func handleURLEvent("]
    .every((sig) => /^[^\n]*\n(\s*\/\/[^\n]*\n)?\s*guard !isTerminating else/.test(body(app, sig))) &&
  /if !isTerminating, let url/.test(body(app, "func droppedText(")));
ok("a bare -- on the command line does not end the app", /guard let first = splitted\.first else/.test(app) && !/splitted\[0\]/.test(app));
ok("a sender learns that its message is gone, however that happens",
  (body(core, "func sendOSD(").match(/return notShown\(\)/g) || []).length === 3 &&
  /else \{\s*onDismiss\?\(\)\s*return/.test(body(win, "func displayOSD(")) && /replacedOnDismiss\?\(\)/.test(body(win, "func displayOSD(")) &&
  /osdOnDismiss = nil\s*onDismiss\?\(\)/.test(body(win, "func hideOSD()")) && /if isShowingPersistentOSD \{ hideOSD\(\) \}\s*player\.stop\(\)/.test(willClose));
ok("edits by position wait for the files still being added, and end with them",
  /playlistInsert\(path, index: index \+ offset\)[^]*if index >= 0, !isOpening, info\.state != \.loading, !isClearPending \{ add\(\) \} else \{ afterPendingOpen\(add\) \}/.test(body(core, "func addToPlaylist(")) && /afterPendingAppends/.test(body(src.read("iina/SidebarPlaylistPane.swift") || "", "private func sort(by")) &&
  /guard appendsInFlight == 0, pendingAppends\.isEmpty else \{ return \}[^]*edits\.forEach/.test(body(core, "func playlistAppendFinished()")) &&
  /pendingAppends = \[\]\s*editsAfterAppends = \[\]\s*(\/\/[^\n]*\s*)?guard pendingUrl == nil else \{ return \}\s*isClearPending = true\s*afterPendingAppends \{[^]*isClearPending = false[^]*playlistClear/.test(body(core, "func clearPlaylist()")) &&
  /guard !silent[^]*?return\s*\}[^]*afterPendingOpen/.test(body(core, "func appendToPlaylist(")) && /else \{ afterPendingAppends\(add\) \}/.test(body(core, "private func afterPendingOpen(")) &&
  [body(core, "func stop()"), openMain].every((text) => /editsAfterAppends = \[\]\s*isClearPending = false/.test(text)));
ok("the media keys go to a player that still plays when the last active one is closed",
  /case \.idle:[^]*?updateInfo\(withTitle: PlayerCore\.replaceLastActive\(player\)\)/.test(info) &&
  /isVisible != true/.test(body(core, "static func replaceLastActive(")));

finish("WINDOW LIFECYCLE CHECKS");
