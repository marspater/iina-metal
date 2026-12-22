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
  /JavascriptPlugin\.plugins\.first\(where: \{ \$0\.identifier == identifier \}\)/.test(install),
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

// State 1: a default plugin that a later build adds has to reach an existing user, so whether it was
// offered is remembered per plugin (`DefaultPluginInstalled.<identifier>`), not once for the machine.
check(
  "a default plugin added in a later build still installs for an existing user",
  /installedDefaultPluginKey\s*\+\s*identifier/.test(install),
  true,
  "fixed on metal (1777b884); a tree that predates the merge gates the whole block on one marker, so " +
    "a new default plugin never reaches an existing user — IINA_SOURCE_REF=metal shows the merged state"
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

// ---------------------------------------------------------------------------
// Unpacking: the package path is an argument, and unzip stays quiet
// ---------------------------------------------------------------------------

const create = src.functionBody(javascriptPlugin, "static func create(fromPackageURL") || "";
check("the package path reaches the shell as an argument", /\["\/bin\/sh", "-c", cmd, "sh", url\.path\]/.test(create), true);
check("the script does not interpolate the package path", /url\.path/.test(create.split("let cmd")[1].split("].joined")[0]), false);
check("unzip prints nothing per file", /"unzip -q /.test(create), true);
const git = src.functionBody(javascriptPlugin, "static func create(fromGitURL") || "";
check("the download URL reaches the shell as an argument", /"sh", githubMasterURL\]/.test(git) && /unzip -q /.test(git), true);

// Execute the same script shape outside the app: a quote in the folder name, and 2,000 files.
{
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { spawnSync } = require("child_process");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "plgz-"));
  const dir = path.join(base, "a'b; touch pwned; '");
  fs.mkdirSync(path.join(dir, "pkg"), { recursive: true });
  for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(dir, "pkg", "file-" + "x".repeat(40) + i + ".js"), "");
  const zip = path.join(dir, "x.iinaplgz");
  spawnSync("/usr/bin/zip", ["-rq", zip, "."], { cwd: path.join(dir, "pkg") });
  const root = path.join(base, "plugins");
  fs.mkdirSync(root);
  const script = 'cp "$1" t.zip && mkdir t t1 && unzip -q t.zip -d t1 && mv t1/* t/';
  const r = spawnSync("/bin/sh", ["-c", script, "sh", zip], { cwd: root, timeout: 30000 });
  check("a package in a folder with quotes and shell characters installs", r.status, 0, String(r.stderr));
  check("2,000 files unpack", fs.existsSync(path.join(root, "t", "file-" + "x".repeat(40) + "1999.js")), true);
  check("the shell characters were not run", fs.existsSync(path.join(root, "pwned")) || fs.existsSync(path.join(dir, "pwned")), false);
  fs.rmSync(base, { recursive: true, force: true });
}

// The command-line tool packs with an argument array, so a space or quote in a path is harmless.
const cli = src.read("iina-plugin/main.swift") || "";
check("pack runs zip without a shell", /\["\/usr\/bin\/zip", "-ryq", packagePath/.test(cli), true);
check("--url reaches its shell as an argument", /"bash", "\\\(templateURL\)"\]/.test(cli), true);

// An external URL with a repeated query key must not trap.
check("a repeated query key is merged, not trapped on", /queries\.map \{[^}]*\}, uniquingKeysWith/.test(appDelegate), true);

// A fixed bundled plugin reaches an existing install.
check("the signature carries each package's size and date", /attributes\?\[\.size\][^]*?date\)/.test(install), true);
check("a package is unpacked only once the signature differs",
  (install.match(/info\(ofPackageAt:/g) || []).length === 1 && order(install, "defaultPluginsSignatureKey", "info(ofPackageAt:"), true);
check("an older installed copy is replaced, compared numerically", /compare\(version, options: \.numeric\) == \.orderedAscending/.test(appDelegate), true);
check("the old copy goes to the Trash", /trashItem\(at: installed\.root/.test(appDelegate), true);
check("a development symlink is never replaced", /guard !installed\.isExternal,/.test(appDelegate) && !/destinationOfSymbolicLink/.test(appDelegate), true);
check("a failed restore from the Trash clears the installed marker", /Cannot restore[\s\S]*removeObject\(forKey: JavascriptPlugin\.installedDefaultPluginKey/.test(appDelegate), true);
check("a failed move cleans up the temp folder", /guard plugin\.normalizePath\(\) else \{\s*plugin\.remove\(\)/.test(install), true);
check("cancelling an update removes the unpacked copy", /!permissionCleared \{\s*newPlugin\.remove\(\)/.test(pluginManager), true);
check("the plugin path test is the shared folder check", /isInsideFolder\(url, root: root\)/.test(javascriptPlugin), true);

finish("PLUGIN INSTALL CHECKS");
