"use strict";

// A plugin preference that the settings page no longer offers, or an input whose key the code never
// reads, fails silently in both directions: the value falls back to its default with no message, and
// the player looks like it ignores the setting. The plugin identifiers are checked here too, because
// two plugins sharing one would overwrite each other's preferences on disk instead of theirs.
//
//   node test/plugin-preferences.test.js

const fs = require("node:fs");
const path = require("node:path");
const { check, ok, finish } = require("./harness");
const sources = require("./sources");

const PLUGINS = path.join(sources.REPO, "bundled-plugins");

function ids(html) {
  return [...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]);
}

// ---------------------------------------------------------------------------
// Upscaler
// ---------------------------------------------------------------------------

const upscalerMain = fs.readFileSync(path.join(PLUGINS, "upscaler", "main.js"), "utf8");
const upscalerPage = fs.readFileSync(path.join(PLUGINS, "upscaler", "preferences.html"), "utf8");
const upscalerKeys = new Set(
  [...upscalerMain.matchAll(/(?:readPref|savePref)\(\s*"(\w+)"/g)].map((m) => m[1])
);
const upscalerIds = new Set(ids(upscalerPage));

ok("the upscaler reads its preferences by key", upscalerKeys.size > 0, upscalerKeys.size);
check(
  "every preference the upscaler reads is on its settings page",
  [...upscalerKeys].filter((key) => !upscalerIds.has(key)),
  []
);
check(
  "every control on the upscaler's settings page is read by the plugin",
  [...upscalerIds].filter((id) => !upscalerKeys.has(id)),
  []
);

// ---------------------------------------------------------------------------
// vr360
// ---------------------------------------------------------------------------

const vrSource = fs.readFileSync(path.join(PLUGINS, "vr360", "src", "index.js"), "utf8");
const vrPage = fs.readFileSync(path.join(PLUGINS, "vr360", "ui", "preferences.html"), "utf8");

/** The keys of the DEFAULTS object, which is the list of preferences the plugin knows about. */
function vrDefaults(source) {
  const block = source.match(/var DEFAULTS = \{([\s\S]*?)\n\};/) || source.match(/const DEFAULTS = \{([\s\S]*?)\n\};/);
  if (!block) return [];
  return [...block[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
}

const vrKeys = vrDefaults(vrSource);
const vrIds = new Set(ids(vrPage));

ok("vr360 lists the preferences it knows in one place", vrKeys.length > 0, vrKeys.length);
check(
  "every preference vr360 knows about is on its settings page",
  vrKeys.filter((key) => !vrIds.has(key)),
  []
);
check(
  "every control on vr360's settings page is a preference the plugin knows",
  [...vrIds].filter((id) => !vrKeys.includes(id)),
  []
);

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

const identifiers = ["upscaler", "vr360"].map((name) => {
  const info = JSON.parse(fs.readFileSync(path.join(PLUGINS, name, "Info.json"), "utf8"));
  return [name, info.identifier];
});

check(
  "each plugin keeps its own identifier",
  identifiers.map(([, identifier]) => identifier),
  ["io.github.marspater.upscaler", "io.github.marspater.vr360"]
);

finish("PLUGIN PREFERENCE CHECKS");
