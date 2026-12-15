"use strict";

// UI state fixes G1-G10. Nothing here can be executed without the app, so each check reads the
// source for the line that carries the fix.
//
//   node test/ui-state.test.js

const { ok, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (p) => src.read(p) || "";

const sidebar = read("iina/SidebarController.swift");
ok("G1 a hidden sidebar panel forgets its content view", /panel\.view\.subviews\.removeAll\(\)\s*(\/\/[^\n]*\n\s*)?panel\.view\.content = nil/.test(sidebar));

const plugin = read("iina/PluginViewController.swift");
const update = sources.functionBody(plugin, "func updatePluginTabs()") || "";
ok("G2 updatePluginTabs re-resolves the selected tab", /switchToTab\(allTabs\.first \{ \$0\.name == currentTab\.name \} \?\? \.pluginPlaceholder\)/.test(update));

const settings = read("iina/SettingsWindow.swift");
ok("G3 section highlight casts to the NSButton the stack holds", !/as\? NSTextField/.test(settings.slice(settings.indexOf("sectionNameStackView.arrangedSubviews.forEach"), settings.indexOf("sectionNameStackView.arrangedSubviews.forEach") + 900)));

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

finish("ui-state checks");
