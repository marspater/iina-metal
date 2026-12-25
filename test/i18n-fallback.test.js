"use strict";

// UIHelper answers a missing translation with the development language's text, never with the key.
// That is a runtime property of a bundle, so this suite compiles the members under test into a small
// executable and runs it against a built bundle's own tables as a localization that lacks the keys:
//
//   IINA_APP="/path/to/IINA Metal.app" node test/i18n-fallback.test.js
//
// The members are lifted out of iina/UIHelper.swift verbatim rather than copied, so the check cannot
// drift from the code it tests. No build, no player and no window are involved: `swiftc` compiles a
// snippet and the snippet reads the bundle's tables, it never launches the app.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { check, match, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const helper = src.read("iina/UIHelper.swift");

if (!helper) {
  skip("translation fallback", "iina/UIHelper.swift is not readable at " + (src.label || "the working tree"));
  finish("TRANSLATION FALLBACK CHECKS");
}

// A key the app ships in English and that several localizations have not been sent yet, plus one
// that exists nowhere: the first must resolve to its English text, the second to itself.
const REAL_KEYS = [
  "settings.$PluginUpToDate",
  "panel.save_playlist",
  "panel.choose_path",
  "history_window.no_history",
  "sidebar.load_external_subtitle",
];
const ABSENT_KEY = "no.such.key.xyz";
// Translated in every table: it comes back in Polish, or the run was not a Polish one.
const TRANSLATED_KEY = "general.cancel";

// The members under test, from the scoped lookup to the development-language fallback it shares.
const FIRST = "  func localized(_ key: String";
const LOOKUP = "  private static func developmentLanguageString(forKey key: String, table: String?) -> String? {";

const start = helper.indexOf(FIRST);
const lookupStart = helper.indexOf(LOOKUP);
const lookupEnd = lookupStart < 0 ? -1 : helper.indexOf("\n  }\n", lookupStart);
ok("the members under test are in iina/UIHelper.swift", start >= 0 && lookupEnd > 0, "missing the scoped lookup or the fallback");

const members = start >= 0 && lookupEnd > 0 ? helper.slice(start, lookupEnd + 4) : "";
check(
  "both lookups recognise a missing key by the reply being the key",
  /if value != key \{/.test(members) && /return value == key \? nil : value/.test(members),
  true,
  "an empty reply is not how a missing key shows up: the lookup returns the key it was given"
);

// The call sites that read a new key directly used to skip the fallback entirely, which is the same
// defect one layer up: a locale without the key showed the identifier in a panel title.
const CALL_SITES = [
  ["iina/HistoryWindowController.swift", "history_window.no_history"],
  ["iina/MainMenuActions.swift", "panel.save_playlist"],
  ["iina/MainMenuActions.swift", "sidebar.load_external_subtitle"],
  ["iina/SettingsItem.swift", "panel.choose_path"],
  // These pass a key chosen at run time, so the site is named by the variable that holds it.
  ["iina/OSCView.swift", "the arrow button names", "UIHelper.string(key)"],
  ["iina/DurationDisplayTextField.swift", "the time label names", "UIHelper.string(labelKey)"],
  ["iina/PlayerWindowController.swift", "osc.play and osc.pause", 'UIHelper.string(paused ? "osc.play" : "osc.pause")'],
  ["iina/SidebarPlaylistPane.swift", "the loop button value", "UIHelper.string(stateKey)"],
];
for (const [file, key, call = 'UIHelper.shared.localized("' + key + '")'] of CALL_SITES) {
  const text = src.read(file) || "";
  const escaped = call.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  match(
    `${file} reads ${key} through the helper that falls back`,
    text,
    new RegExp(escaped),
    "a plain NSLocalizedString here returns the key itself when the locale has no translation"
  );
}

// ---------------------------------------------------------------------------
// The bundle under test
// ---------------------------------------------------------------------------

const app = process.env.IINA_APP || "";
const enTable = app ? path.join(app, "Contents", "Resources", "en.lproj", "Localizable.strings") : "";
const plTable = app ? path.join(app, "Contents", "Resources", "pl.lproj", "Localizable.strings") : "";

if (!app) {
  skip("translation fallback", "set IINA_APP to a built IINA Metal.app to run these checks");
  finish("TRANSLATION FALLBACK CHECKS");
}
if (!fs.existsSync(enTable) || !fs.existsSync(plTable)) {
  skip("translation fallback", "no en.lproj and pl.lproj tables under " + app);
  finish("TRANSLATION FALLBACK CHECKS");
}

/** The entries of a compiled `.strings` table, read through plutil because the file is a plist. */
function tableEntries(file) {
  const reply = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" });
  if (reply.status !== 0) return null;
  try {
    return JSON.parse(reply.stdout);
  } catch (e) {
    return null;
  }
}

const en = tableEntries(enTable);
const pl = tableEntries(plTable);
if (!en || !pl) {
  skip("translation fallback", "the bundle's string tables could not be read");
  finish("TRANSLATION FALLBACK CHECKS");
}

// Whatever this bundle's English table carries and its Polish table does not is a missing
// translation, so the check tests the keys the bundle actually ships rather than a pinned list: a
// bundle built before a key landed simply tests fewer keys, it is never red for the wrong reason.
const englishText = {};
const missingInPolish = [];
for (const key of REAL_KEYS) {
  if (en[key] && !pl[key]) {
    englishText[key] = en[key];
    missingInPolish.push(key);
  }
}
if (missingInPolish.length === 0) {
  skip(
    "translation fallback",
    "this bundle's Polish table carries every key the check knows, so it has no missing translation to test"
  );
  finish("TRANSLATION FALLBACK CHECKS");
}

// ---------------------------------------------------------------------------
// The snippet
// ---------------------------------------------------------------------------

const swiftc = spawnSync("/usr/bin/xcrun", ["-f", "swiftc"], { encoding: "utf8" });
if (swiftc.status !== 0) {
  skip("translation fallback", "no swiftc on this machine, so the snippet cannot be compiled");
  finish("TRANSLATION FALLBACK CHECKS");
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "iina-i18n-"));
for (const language of ["en", "pl"]) {
  fs.mkdirSync(path.join(work, language + ".lproj"), { recursive: true });
  fs.copyFileSync(
    path.join(app, "Contents", "Resources", language + ".lproj", "Localizable.strings"),
    path.join(work, language + ".lproj", "Localizable.strings")
  );
}
fs.writeFileSync(
  path.join(work, "Info.plist"),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>i18n-check</string>
  <key>CFBundleIdentifier</key><string>io.github.marspater.i18n-check</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleLocalizations</key><array><string>en</string><string>pl</string></array>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict>
</plist>
`
);

const keys = REAL_KEYS.concat([ABSENT_KEY, TRANSLATED_KEY]);
fs.writeFileSync(
  path.join(work, "check.swift"),
  `import Foundation

/// The members below are lifted verbatim out of iina/UIHelper.swift.
final class UIHelper {
  var table: String?
  var scope: String?

${members}
}

let keys = ${JSON.stringify(keys)}

for key in keys {
  let raw = Bundle.main.localizedString(forKey: key, value: "", table: nil)
  print("RAW\\t\\(key)\\t\\(raw == key ? "MISSING" : "PRESENT")")
  print("SCOPED\\t\\(key)\\t\\(UIHelper().localized(key))")
  print("STATIC\\t\\(key)\\t\\(UIHelper.string(key))")
}
`
);

// Through xcrun as a subcommand, so the toolchain supplies its own SDK and deployment target.
const compile = spawnSync("/usr/bin/xcrun", ["swiftc", "-O", path.join(work, "check.swift"), "-o", path.join(work, "i18n-check")], {
  encoding: "utf8",
});
ok("the snippet built from UIHelper compiles", compile.status === 0, (compile.stderr || "").trim().slice(0, 600));
if (compile.status !== 0) {
  finish("TRANSLATION FALLBACK CHECKS");
}

// Run as Polish, so the table the lookup starts in is the one that lacks the keys.
const run = spawnSync(path.join(work, "i18n-check"), ["-AppleLanguages", "(pl)"], { encoding: "utf8" });
ok("the snippet runs", run.status === 0, (run.stderr || "").trim().slice(0, 600));

const scoped = new Map();
const statical = new Map();
const rawState = new Map();
for (const line of (run.stdout || "").split("\n")) {
  const [kind, key, value] = line.split("\t");
  if (!key) continue;
  if (kind === "RAW") rawState.set(key, value);
  if (kind === "SCOPED") scoped.set(key, value);
  if (kind === "STATIC") statical.set(key, value);
}

check("a key present nowhere is missing from the table", rawState.get(ABSENT_KEY), "MISSING");
check("the checks ran as the Polish localization", [scoped.get(TRANSLATED_KEY), pl[TRANSLATED_KEY] !== en[TRANSLATED_KEY]], [pl[TRANSLATED_KEY], true]);

for (const key of missingInPolish) {
  check(`UIHelper().localized resolves a key missing from the Polish table: ${key}`, scoped.get(key), englishText[key]);
  check(`UIHelper.string resolves a key missing from the Polish table: ${key}`, statical.get(key), englishText[key]);
}

check("a key present nowhere comes back as the key", statical.get(ABSENT_KEY), ABSENT_KEY);
check("a key present nowhere comes back as the key, scoped", scoped.get(ABSENT_KEY), ABSENT_KEY);

fs.rmSync(work, { recursive: true, force: true });
finish("TRANSLATION FALLBACK CHECKS");
