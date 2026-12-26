"use strict";

// UI state fixes G1-G10. Nothing here can be executed without the app, so each check reads the
// source for the line that carries the fix.
//
//   node test/ui-state.test.js

const { ok, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (p) => {
  const text = src.read(p);
  // A moved file must not make the checks that look for something missing pass.
  if (!text) ok("the sources still have " + p, false);
  return text || "";
};

const sidebar = read("iina/SidebarController.swift");
ok("G1 a hidden sidebar panel forgets its content view", /panel\.view\.subviews\.removeAll\(\)\s*(\/\/[^\n]*\n\s*)?panel\.view\.content = nil/.test(sidebar));

const plugin = read("iina/PluginViewController.swift");
const update = sources.functionBody(plugin, "func updatePluginTabs()") || "";
ok("G2 updatePluginTabs re-resolves the selected tab", /switchToTab\(allTabs\.first \{ \$0\.name == currentTab\.name \} \?\? \.pluginPlaceholder\)/.test(update));

const settings = read("iina/SettingsWindow.swift");
ok("G3 section highlight casts to the NSButton the stack holds", settings.includes("sectionNameStackView.arrangedSubviews.forEach") && !/as\? NSTextField/.test(settings.slice(settings.indexOf("sectionNameStackView.arrangedSubviews.forEach"), settings.indexOf("sectionNameStackView.arrangedSubviews.forEach") + 900)));

const glass = read("iina/TranslucentView.swift");
ok("G4 interactivity is a flag, not unconditional", /effectIsInteractive = isInteractive/.test(glass));
for (const f of ["AdditionalInfoView", "BufferIndicatorView", "TimePreviewView"]) {
  ok("G4 " + f + " is not interactive", /isInteractive: false\)/.test(read("iina/" + f + ".swift")));
}

const keys = read("iina/KeyRecordViewController.swift");
ok("G6 KeyRecordView recolours on appearance change", /override func viewDidChangeEffectiveAppearance/.test(keys) && !/override func updateLayer/.test(keys));

ok("G7 mini player volume border follows appearance", /class BorderedVisualEffectView[\s\S]*viewDidChangeEffectiveAppearance[\s\S]*borderColor = NSColor\.sidebarContainerBorder/.test(read("iina/MiniPlayerWindowController.swift")));
ok("G7 layout pane button border follows appearance", /viewDidChangeEffectiveAppearance[\s\S]{0,200}borderColor = NSColor\.sidebarContainerBorder/.test(read("iina/SidebarLayoutPane.swift")));

ok("G8 toolbar sheet tests the point in its own coordinates", /bounds\.contains\(convert\(windowPoint, from: nil\)\)/.test(read("iina/PrefOSCToolbarSettingsSheetController.swift")));

const guide = read("iina/GuideWindowController.swift");
ok("G9 Continue is a native default button", /ui\.button\("continue"/.test(guide) && /keyEquivalent = "\\r"/.test(guide) && !/GuideWindowButtonCell/.test(guide));
const load = sources.functionBody(guide, "func loadHighlightsPage()") || "";
ok("G10 reopening the guide resets the web view and failure state", /highlightsWebView\?\.removeFromSuperview\(\)/.test(load) && /highlightsLoadingFailedBox\.isHidden = true/.test(load));

// Work that finishes late, or on another thread, must not overwrite newer state.
const about = read("iina/AboutWindowController.swift");
ok("S1 the contributor list changes on main, in step with its view", /@MainActor\s*private func loadContributors[^]*?contributors \+= new\s*contributorsCollectionView\.insertItems/.test(about) && !/Just|main\.sync/.test(about));
ok("S1 a recycled avatar ignores an earlier picture", /guard self\.avatarURL == url else \{ return \}/.test(read("iina/AboutWindowContributorAvatarItem.swift")));

const openSub = read("iina/OpenSubClient.swift");
ok("S2 every OpenSubtitles response is handled on main", (openSub.match(/asyncCompletionHandler: onMain \{/g) || []).length === 6 && !/asyncCompletionHandler: \{/.test(openSub));
ok("S2 the login is reported after the session is stored, on every path", /defer \{ resolver\.fulfill\(response\) \}[^]*?token = response\.token/.test(openSub));

const cache = read("iina/CacheManager.swift");
ok("S3 the thumbnail cache is measured and cleaned under one lock, and cleaned only while still too big",
  (cache.match(/lock\.withLock \{/g) || []).length === 2 && /clearOldCache[^]*?> maxCacheSize else \{ return \}/.test(cache));

const logger = read("iina/Logger.swift");
ok("S4 the log buffer is bounded", /\$0\.count > maxBufferedLogs \{ \$0\.removeFirst/.test(logger));
ok("S4 the preferred level is atomic", /Synchronization\.Atomic<Int>/.test(logger));
ok("S4 a fatal error shows its alert on main", /if Thread\.isMainThread \{\s*Utility\.showAlert\("fatal_error"[^]*?DispatchQueue\.main\.async \{[^}]*Utility\.showAlert\("fatal_error"/.test(logger));

const storeLoad = read("iina/PluginStorePanel.swift").match(/private func load\(\) async \{[^]*?\n  \}/);
ok("S5 a cancelled store request changes nothing", !!storeLoad && (storeLoad[0].match(/guard !Task\.isCancelled else \{ return \}/g) || []).length === 4);

const nowPlaying = read("iina/NowPlayingInfoManager.swift");
ok("S6 the artwork retry is counted on main", /if mayTryQuickLook \{ artworkQLGenerationRetries \+= 1 \}\s*artworkQueue\.async/.test(nowPlaying) && (nowPlaying.match(/artworkQLGenerationRetries \+= 1/g) || []).length === 1);

const playlist = read("iina/SidebarPlaylistPane.swift");
ok("S7 a reused playlist row ignores lookups for its earlier file", (playlist.match(/guard self\.representedFile == item\.filename else \{ return \}/g) || []).length === 2);
ok("S7 a total from before a playlist change is dropped", /guard version == self\.playlistVersion else \{ return \}/.test(playlist));

const history = read("iina/HistoryController.swift");
ok("S8 history is changed and written on its queue, from a copy", /let snapshot = history/.test(history) && (history.match(/^ +save\(\)$/gm) || []).length === 1 && (history.match(/saveInBackground(\(qos: \.userInitiated\))? \{/g) || []).length === 3);

ok("S9 a volume control shown again stays", /\}\) \{[^}]*guard !self\.isShowingVolumeControl else \{ return \}/.test(read("iina/MiniPlayerWindowController.swift")));
ok("S10 the plugin list keeps no plugin in a static", !/currentPlugin: JavascriptPlugin\?/.test(read("iina/SettingsPagePlugin.swift")));

const app = read("iina/AppDelegate.swift");
ok("S11 quitting checks once more after its observers exist, and replies once", /DispatchQueue\.main\.async \{\s*if !self\.timedOut \{ proceedWithTermination\(\) \}/.test(app) && /guard !hasReplied else \{ return \}/.test(app));
ok("S12 disabling the media keys cancels a pending restart", /func disable\(\) \{\s*restart\?\.cancel\(\)\s*guard isEnabled/.test(app));

// What the window shows must be what is true now, and a control must change what it names.
const chooser = read("iina/SettingsItem.swift").split("class FileChooserView")[1] || "";
ok("D1 a folder button stores the folder in its own setting", /Preference\.set\(url\.path, for: key\)/.test(chooser) && !/for: \.screenshotFolder\)/.test(chooser));
const settingsUI = read("iina/SettingsPageUI.swift");
ok("D2 the X offset is measured from the left or right", /popupButtonXPos[^]*?\.text_left, 0\), \(\.text_right, 1/.test(settingsUI) && /popupButtonYPos[^]*?\.text_top, 0\), \(\.text_bottom, 1/.test(settingsUI));
const historyReload = sources.functionBody(read("iina/HistoryWindowController.swift"), "func reloadData()") || "";
ok("D3 reloading the history keeps the search", /searchField\.stringValue/.test(historyReload) && /prepareData\(fromHistory:/.test(historyReload));
const mainWindow = read("iina/MainWindowController.swift");
ok("D4 the OSD remembers its message, so its clock keeps running", /osdLastMessage = message/.test(sources.functionBody(mainWindow, "func displayOSD(") || ""));
ok("D5 leaving full screen updates the controls even when the video is closing", /iinaFullscreenChanged, object: self, userInfo: \["enable": false\]\)[^]{0,250}guard player\.info\.state\.active/.test(mainWindow));
ok("D6 the inspector reads HDR from the layer", /isHdr = layer\.wantsExtendedDynamicRangeContent/.test(read("iina/InspectorWindowController.swift")));

// One value per role: a radius written as a number is a panel about to look different.
const layout = read("iina/LayoutValue.swift");
const value = (name) => Number((layout.match(new RegExp("static let " + name + "[^=]*= (?:LayoutValue\\()?(\\d+)")) || [])[1]);
const ownRadius = /^iina\/(MiniPlayerWindowController|OSC\w+View|TimePreviewView|GuideWindowController|AboutWindowContributorAvatarItem|SideBar|SidebarTrackSelector)\.swift$/;
const strays = require("node:fs").readdirSync(src.root + "/iina").map((f) => "iina/" + f).filter((f) => f.endsWith(".swift") && !ownRadius.test(f) && /[cC]ornerRadius(:| =) [1-9]/.test(read(f)));
ok("D7 corner radii come from the shared values" + (strays.length ? ": " + strays.join(", ") : ""), strays.length === 0);
ok("D7 sidebar switches are one size", !["Layout", "Video", "Audio", "Subtitles"].some((n) => /size: \.mini\)|^ {6}controlSize = \.mini/m.test(read("iina/Sidebar" + n + "Pane.swift"))));
const panel = read("bundled-plugins/upscaler/sidebar.html");
const px = (css, selector, property) => Number(((css.split(selector + " {")[1] || "").split("}")[0].match(new RegExp(property + ": (?:\\S+ )?(\\d+)px;")) || [])[1]);
ok("D8 the upscaler panel uses the sidebar's card, control and margin",
  px(panel, "#scaler-status, button", "border-radius") === value("cardCornerRadius") &&
  px(panel, ".seg2 button", "border-radius") === value("controlCornerRadius") &&
  px(panel, "body", "padding") === value("sidebarMargin"));
const readout = read("bundled-plugins/vr360/ui/overlay.html");
ok("D8 the VR360 read-out looks like the player's messages", px(readout, "#hud", "border-radius") === value("messageCornerRadius") && /#hud \{[^}]*padding: 8px 16px;/.test(readout) && /padding: \(16, 8\)/.test(read("iina/OSDView.swift")));
const overlay = read("iina/PluginOverlayView.swift");
ok("D9 the player sends overlays the edges that the read-out uses", ["top", "left", "right"].every((side) => overlay.includes('("' + side + '",') && readout.includes("--iina-inset-" + side)));

// A file on a slow drive opens late: not while the app quits, and not over something newer.
const volumes = sources.functionBody(read("iina/Utility.swift"), "static func whenVolumesRespond(to paths:") || "";
ok("D10 a late answer is ignored while the app quits", /DispatchQueue\.main\.async \{[^}]*guard !AppDelegate\.shared\.isTerminating else \{ return \}\s*if responds/.test(volumes));
ok("D10 the alert names a file that did not answer", /unanswered\.withLock \{ \$0\.first \}/.test(volumes));
const core = read("iina/PlayerCore.swift");
ok("D11 every way to open a file counts as the newest request", (core.match(/(?<!func )newOpenRequest\(\)/g) || []).length === 2 && /func newOpenRequest\(\) \{[^]{0,200}openRequest \+= 1/.test(core) && /guard request == openRequest/.test(core) && (core.match(/(?<!func )whenVolumesAnswer\(/g) || []).length === 2 && /let answered = ifStillWanted\(body\)/.test(core) && /let openListed = ifStillWanted/.test(core));
const inspector = read("iina/InspectorWindowController.swift");
ok("D12 the watch list stays reachable with no video open", /isHidden = !info\.state\.active && !\(selectedTabVC is StatusVC\)/.test(inspector) && /selectedTabViewItemIndex = sender\.selectedSegment\s*hideStaleValues\(\)/.test(inspector));
ok("D13 a failed or running plugin check is not shown as a count", /guard case \.foundUpdate = page\.updateView\.status else \{ return \}/.test(read("iina/SettingsPagePlugin.swift")));

const network = sources.functionBody(read("iina/SettingsPageNetwork.swift"), "override func pageLoaded()") || "";
ok("D14 enabling the yt-dlp section leaves the switch in charge of its detail rows", /setControlsEnabled\(in: view, enabled: enabled[^]*switchChanged\(nil\)/.test(network));
ok("D15 closing a player drops a file still waiting for its volume", /func stop\(\) \{\s*guard info\.state != \.shutDown else \{ return \}\s*(?:\/\/[^\n]*\s*)*if info\.state\.active \{\s*openRequest \+= 1/.test(read("iina/PlayerCore.swift")));
ok("D16 the subtitle delay slider moves without a mouse event", !/NSApp\.currentEvent!/.test(read("iina/SidebarSubtitlesPane.swift")));

// Rows and names that no longer, or never did, stand for anything.
ok("E1 an unknown sidebar tab name is ignored", /guard let owner = views\.first[^]*?return\s*\}/.test(sources.functionBody(sidebar, "func show(sidebar") || "") && !/\}!/.test(sources.functionBody(sidebar, "func show(sidebar") || "!}!"));
ok("E2 a stale track row selects nothing", /\[at: tableView\.selectedRow - 1\]\?\.id/.test(read("iina/SidebarTrackSelector.swift")));
ok("E3 a stale playlist selection has no length", /playlist\[at: \$0\]/.test(sources.functionBody(read("iina/PlaybackInfo.swift"), "func calculateTotalDuration(_ indexes") || ""));
const menuActions = playlist.slice(playlist.indexOf("func menuNeedsUpdate("));
ok("E4 the playlist menu acts on the files it was opened for", playlist.includes("func menuNeedsUpdate(") && !/playlist\[(i|index|\$0)\]/.test(menuActions) &&
  /rowNumbers = menuItems\.map\(\\\.row\)/.test(menuActions) && /filename == \$0\.item\.filename/.test(playlist) && /isNetworkResource \? URL\(string: \$0\.filename\)/.test(menuActions));
ok("E5 a filter that cannot be read is reported", !/MPVFilter\(rawString:[^\n]*\)!/.test(read("iina/FilterPresets.swift")) && /guard let filter = preset\.transformer\(instance\) else \{\s*Utility\.showAlert/.test(read("iina/FilterWindowController.swift")));
ok("E6 the filter table never reads past what is known to be saved", !/filterIsSaved\[row\]/.test(read("iina/FilterWindowController.swift")));

finish("ui-state checks");
