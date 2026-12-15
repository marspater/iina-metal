"use strict";

// Bundled plugins are installed once, from packages that ship inside the app. Two states get confused
// when that "once" is remembered per machine instead of per plugin:
//
//   - a user who upgrades to a build that carries a new default plugin never gets it, silently;
//   - a plugin the user removed comes back the next time the install path runs.
//
// This suite separates the two, checks the parts that already work (the skip for an installed
// identifier, the move into the user's plugin directory, the enable flag), and fails on the two that
// need per-plugin state, so the fix has a target.
//
//   node test/plugin-install.test.js

const { check, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const appDelegate = src.read("iina/AppDelegate.swift");
const javascriptPlugin = src.read("iina/JavascriptPlugin.swift");
const pluginManager = src.read("iina/PluginManager.swift") || "";

if (!appDelegate || !javascriptPlugin) {
  skip("default plugin install", "the sources are not readable at " + src.label);
  finish("PLUGIN INSTALL CHECKS");
}

// The block that installs the packages shipped in the bundle, as its own piece of text.
const launch = src.functionBody(appDelegate, "func applicationWillFinishLaunching(") || appDelegate;
const start = launch.indexOf("// Install plugins");
const install = start < 0 ? "" : launch.slice(start, launch.indexOf("// handle arguments", start));

ok("the app installs the plugins shipped in its bundle", install.length > 0, "no install block found");

// ---------------------------------------------------------------------------
// What already works
// ---------------------------------------------------------------------------

// The packages are read from the bundle, one per default plugin.
check("the install block reads the bundle's plugins directory", /Bundle\.main\.resourcePath\?\.appending\("\/plugins"\)/.test(install), true);
check("the install block looks only at plugin packages", /hasSuffix\("\.iinaplgz"\)/.test(install), true);

// An identifier that is already installed is never installed twice: this is the half that must
// survive whatever replaces the once-per-machine marker.
check(
  "an already installed plugin is skipped",
  /JavascriptPlugin\.plugins\.contains\(where: \{ \$0\.identifier == plugin\.identifier \}\)/.test(install),
  true
);

// Installing means the package is moved into the user's plugin directory (that is what makes it
// survive a relaunch) and enabled, which writes its own preference key.
const normalize = src.functionBody(javascriptPlugin, "func normalizePath()") || "";
check("installing moves the package out of the bundle into the user's plugin directory", /moveItem\(at: self\.root, to: dest\)/.test(normalize), true);
check("the destination is the plugin directory the loader reads", /Utility\.pluginsURL/.test(normalize), true);
check("the install block normalises the path before the plugin joins the list", order(install, "normalizePath()", "JavascriptPlugin.plugins.append"), true);
check("the install block enables the plugin it installed", /plugin\.enabled = true/.test(install), true);
const enabledSetter = src.functionBody(javascriptPlugin, "var enabled: Bool") || "";
check("enabling a plugin writes its own preference key", /"PluginEnabled\." \+ identifier/.test(enabledSetter), true);

// A duplicate identifier is surfaced, not merged away: the loader alerts and gives the second copy a
// unique identifier, so two copies cannot silently shadow each other.
const load = src.functionBody(javascriptPlugin, "static private func loadPlugins()") || "";
check("a duplicated identifier is reported rather than dropped", /duplicated_plugin_id/.test(load), true);
check("the duplicate is kept under a unique identifier", /plugin\.identifier \+= /.test(load), true);

/** Whether `first` appears before `second` in `text`. */
function order(text, first, second) {
  const a = text.indexOf(first);
  const b = text.indexOf(second);
  return a >= 0 && b >= 0 && a < b;
}

// ---------------------------------------------------------------------------
// The two states that need per-plugin memory
// ---------------------------------------------------------------------------

// State 1: a default plugin that a later build adds. The block is gated on one marker file for the
// machine, so an existing user's second launch never looks at the bundle again.
check(
  "a default plugin added in a later build still installs for an existing user",
  /FirstRunManager\.[a-zA-Z]+\(for: \.init\([^)]*identifier/.test(install) ||
    /(?:UserDefaults\.standard|Preferences)\.[a-zA-Z]+\([^)]*identifier/.test(install),
  true,
  "red on metal: the gate is one marker for the machine, `installedDefaultPlugins`, so a new default " +
    "plugin never installs for an existing user. Owner: META-38"
);

// State 2: a plugin the user removed. Nothing records a removal, so the retry path (the marker is
// cleared when the bundle could not be read) re-adds every package whose identifier is missing.
const uninstall = src.functionBody(pluginManager, "func uninstall(") || "";
check(
  "removing a plugin records that the user removed it",
  /(?:removed|uninstalled|declined)[A-Za-z]*Plugin/i.test(uninstall) ||
    /UserDefaults\.standard\.set|Preferences\.set/.test(uninstall),
  true,
  "red on metal: uninstall only disables and deletes the package, so nothing remembers the user's " +
    "choice. Owner: META-38"
);
check(
  "a plugin the user removed is not installed again",
  /(?:removed|uninstalled|declined)[A-Za-z]*Plugin/i.test(install),
  true,
  "red on metal: the install block consults no removal record. Owner: META-38"
);

// ---------------------------------------------------------------------------
// The packaging half
// ---------------------------------------------------------------------------

// The packages come from the deps drop; the phase that copies them reports a missing drop and lets
// the build finish, which ships an app with no default plugins and no error about it.
const project = src.read("iina.xcodeproj/project.pbxproj") || "";
const phases = [...project.matchAll(/shellScript = "((?:[^"\\]|\\.)*)"/g)].map((m) =>
  m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"')
);
const pluginPhase = phases.find((script) => script.includes("iinaplgz")) || "";
ok("a build phase copies the default plugin packages", pluginPhase.length > 0, "no phase copies *.iinaplgz");
check(
  "the copy phase reads the default plugins from the deps drop",
  /SOURCE_DIR="\$\{SRCROOT\}\/deps\/plugins\/"/.test(pluginPhase),
  true
);
check(
  "the copy phase writes the bundle's plugins directory",
  /DEST_DIR="\$BUILT_PRODUCTS_DIR\/\$UNLOCALIZED_RESOURCES_FOLDER_PATH\/plugins"/.test(pluginPhase),
  true
);
check(
  "the copy phase fails the build when the default plugins are missing",
  sources.failsOnMissing(pluginPhase, 'if [ -d "$SOURCE_DIR" ]'),
  true,
  "red on metal: the phase prints \"Default plugins not found\" and carries on. Owner: E2, same class " +
    "as the ICD manifest copy"
);

finish("PLUGIN INSTALL CHECKS");
