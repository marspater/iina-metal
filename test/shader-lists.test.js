"use strict";

// C5: the shader list is shared property. The app, the upscaler and vr360 all read and write
// `glsl-shaders`, and mpv's value for it is a comma-separated list in its option syntax but a
// colon-separated one when it is read back as a string, because a path may contain a comma and may
// not contain the separator. Both mistakes are silent: a list written as one joined string wipes the
// other plugin's entry or splits a path in half, and the only symptom is a shader that stopped
// working.
//
//   node test/shader-lists.test.js

const fs = require("node:fs");
const path = require("node:path");
const { check, ok, finish } = require("./harness");
const sources = require("./sources");

const REPO = sources.REPO;
const PLUGINS = path.join(REPO, "bundled-plugins");
const planner = require(path.join(PLUGINS, "upscaler", "planner.js"));

// ---------------------------------------------------------------------------
// Who may write the list, and how
// ---------------------------------------------------------------------------

// The app hands the whole list to no one: it has the option name for completeness and every write in
// this fork is the plugin's, entry by entry.
const appSources = sources.at(process.env.IINA_SOURCE_REF);
const appWriters = appSources
  // Outside MPVOption the only allowed mentions are reads: the observe-table entry (MPV_FORMAT_NONE) and a
  // `getNode` of the list, which the diagnostics view shows.
  .find(/(?<!\bgetNode\(MPVOption\.GPURendererOptions\.)\bglslShaders\b(?!\s*:\s*MPV_FORMAT_NONE)/g, appSources.swiftFiles())
  .filter((hit) => !hit.file.endsWith("iina/MPVOption.swift"))
  .map((hit) => hit.file + ":" + hit.line);
check("the app never writes glsl-shaders itself", appWriters, []);

/** The plugin sources that speak to mpv about the list. */
function pluginSources() {
  const files = [];
  for (const name of ["upscaler", "vr360"]) {
    for (const dir of [name, path.join(name, "src")]) {
      const full = path.join(PLUGINS, dir);
      if (!fs.existsSync(full)) continue;
      for (const entry of fs.readdirSync(full)) {
        if (/\.(js|html)$/.test(entry)) files.push(path.join(full, entry));
      }
    }
  }
  return files;
}

const files = pluginSources();
ok("both plugins were found", files.some((f) => f.includes("upscaler")) && files.some((f) => f.includes("vr360")), files.length);

for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  const name = path.relative(REPO, file);
  if (!text.includes("glsl-shaders") && !text.includes("glsl-shader-opts")) continue;

  // `set` or `clr` on the list throws away whatever another plugin or the user put there.
  const joined = [...text.matchAll(/(?:mpv\.set\w*|set_property|setString|set)\s*\(\s*["']glsl-shaders["']/g)].map(
    (m) => name + ": " + m[0]
  );
  check(name + " never sets glsl-shaders outright", joined, []);

  const cleared = [...text.matchAll(/"glsl-shaders",\s*"clr"/g)].map((m) => name + ": " + m[0]);
  check(name + " never clears glsl-shaders", cleared, []);

  // A comma is the option-syntax separator, so a comma inside a path belongs to the entry. Splitting
  // a read-back value on it hands back half a path.
  const commaSplit = [...text.matchAll(/glsl-shaders[^\n]*?\.split\(\s*["'],["']\s*\)/g)].map((m) => name + ": " + m[0]);
  check(name + " never splits a shader list on a comma", commaSplit, []);
}

// The single place that reads the list as a string has to use mpv's own separator for path lists,
// which is `:` everywhere but Windows (mpv's m_option.c sets OPTION_PATH_SEPARATOR to ':' and prints
// OPT_PATHLIST values with it). Splitting on anything else splits paths that contain that character.
const upscalerMain = fs.readFileSync(path.join(PLUGINS, "upscaler", "main.js"), "utf8");
check(
  "the upscaler's string fallback splits on mpv's path-list separator",
  /raw\.split\(\s*":"\s*\)/.test(upscalerMain),
  true
);
check("the upscaler prefers the typed list over the string", /mpv\.getNative\(\s*["']glsl-shaders["']\s*\)/.test(upscalerMain), true);

// ---------------------------------------------------------------------------
// A path with a comma in it stays one entry
// ---------------------------------------------------------------------------

// Taken from the brief's own failure mode: a joined value would cut this entry in half and the VR
// guard would miss it, so the upscaler's prescalers would be appended on top of mpv360's shader.
const commaPath = "/Users/test/Shaders, v2/mpv360.glsl";
check("a shader path with a comma in it is still recognised", planner.hasMpv360([commaPath]), true);
check("the same path behind another entry is recognised", planner.hasMpv360(["/Users/test/a.glsl", commaPath]), true);
check("the same path in front of another entry is recognised", planner.hasMpv360([commaPath, "/Users/test/a.glsl"]), true);
check("an unrelated shader is not mistaken for the VR one", planner.hasMpv360(["/Users/test/mpv360.glsl.bak"]), false);
check("an empty list is not the VR one", planner.hasMpv360([]), false);

// The consequence, planned rather than assumed: with the VR shader in the list the upscaler appends
// nothing, so the effect does not depend on the order the plugins loaded in.
const plan = planner.planUpscaling({
  mode: "live-action",
  existingShaders: ["/Users/test/shaders/CfL_Prediction.glsl", commaPath],
  video: { width: 640, height: 360, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
});
check("a comma in the VR shader path still suppresses the prescalers", [plan.tier, plan.shaders, plan.mpv], [
  "vr-bypass",
  [],
  null,
]);

// ---------------------------------------------------------------------------
// Both plugins keep their own entries
// ---------------------------------------------------------------------------

// Each plugin removes exactly what it appended and nothing else, which is what keeps `change-list`
// usable in both directions.
const vrSession = fs.readFileSync(path.join(PLUGINS, "vr360", "src", "session.js"), "utf8");
const appended = [...vrSession.matchAll(/change-list",?\s*\[?\s*["']glsl-shaders["'],\s*["'](\w+)["']/g)].map((m) => m[1]);
check("vr360 only appends and removes single entries", appended.filter((action) => action !== "append" && action !== "remove"), []);

const upscalerAppends = [...upscalerMain.matchAll(/safeMpvCommand\(\s*"change-list",\s*\["glsl-shaders",\s*"(\w+)"/g)].map((m) => m[1]);
check("the upscaler only appends and removes single entries", upscalerAppends.filter((a) => a !== "append" && a !== "remove"), []);

// Every shader a plan can append has to be a file in the plugin's own bundle, and the path has to be
// resolved through the plugin's directory rather than a user path: a shader mpv cannot open is
// skipped without an error, so the only evidence is a missing pass in the log.
const shaderDir = path.join(PLUGINS, "upscaler", "shaders");
const emitted = new Set();
for (const mode of planner.VALID_MODES) {
  for (const [width, height] of [[640, 360], [1920, 1080]]) {
    const plan = planner.planUpscaling({
      mode,
      video: { width, height, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
    });
    (plan.shaderFiles || []).forEach((file) => emitted.add(path.basename(file)));
  }
}
ok("plans name shaders to append", emitted.size > 0, emitted.size);
check(
  "every shader a plan can append is vendored in the plugin",
  [...emitted].filter((file) => !fs.existsSync(path.join(shaderDir, file))),
  []
);
check("the upscaler resolves shaders from its own bundle", /@plugin\/shaders/.test(upscalerMain), true);
check("the upscaler has no hard-coded shader directory", /["'`]~\/[^"'`]*shaders/.test(upscalerMain), false);

const vrSessionText = fs.readFileSync(path.join(PLUGINS, "vr360", "src", "session.js"), "utf8");
check("vr360 resolves its shader from the plugin's own directories", /@(data|tmp)\//.test(vrSessionText), true);
check("vr360 has no hard-coded shader directory", /["'`]~\/[^"'`]*shaders/.test(vrSessionText), false);

finish("SHADER LIST CHECKS");
