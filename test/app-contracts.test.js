"use strict";

// The contracts the app has to keep after the OpenGL and private-display removals. Two of them are
// silent when broken, which is what these checks are for: a removed option that is still named
// somewhere does nothing but log a warning, and an app that writes the layer's colour space or EDR
// flag fights the driver that set them from the swapchain, so the picture is wrong with no error.
//
//   node test/app-contracts.test.js

const { check, match, skip, finish } = require("./harness");
const sources = require("./sources");

// IINA_SOURCE_REF=wip/hdr reads that branch instead of the working tree, so the C2 rows can be
// checked against the fix before it merges.
const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (src.read).bind(src);
const find = (regex, files) => src.find(regex, files);
const swift = src.swiftFiles();
const all = src.textFiles();

// ---------------------------------------------------------------------------
// C2: the layer's colour state belongs to the driver
// ---------------------------------------------------------------------------

// docs/CONTRACTS.md C2: the driver tags the layer from the swapchain, and `ViewLayer` re-derives the
// EDR flag from whatever colour space arrives, because the driver writes the two in either order.
// Nothing else in the app may write either, and the EDR metadata is the driver's alone.

const layerWrites = find(/\.(colorspace|wantsExtendedDynamicRangeContent)\s*=(?!=)/, swift);
check(
  "only ViewLayer writes the layer's colour space or EDR flag",
  layerWrites.map((hit) => hit.file + ":" + hit.line),
  layerWrites.filter((hit) => hit.file === "iina/ViewLayer.swift").map((hit) => hit.file + ":" + hit.line),
  "red on metal; the legacy writes are already removed on wip/hdr, so this goes green when that merges"
);

const metadataWrites = find(/(?<!let )(?<!var )\bedrMetadata\s*=(?!=)/, swift);
check("nothing writes the layer's EDR metadata", metadataWrites.map((hit) => hit.file + ":" + hit.line), []);

// User-supplied OSD text (file, track, chapter, filter and subtitle names, plugin messages) is never
// compiled as a Mustache template: `try!` on it crashes on a name like `a{{.mkv`.
const osdView = (src.read("iina/OSDView.swift") || "");
const osdMessage = (src.read("iina/OSDMessage.swift") || "");
match("OSD compiles a title only for the message that carries the app's template", osdView, /message\.titleIsTemplate \? try! Template\(string: osdString\)/);
match("OSD compiles a detail only for the messages that carry the app's template", osdView, /message\.detailIsTemplate \? try! Template\(string: text\)/);
check("no OSD template is compiled unconditionally", (osdView.match(/try! (\(try! )?Template/g) || []).length, 2);
match("only showTime has a templated title", osdMessage, /titleIsTemplate: Bool \{\s*if case \.showTime = self \{ return true \}\s*return false\s*\}/);
match("only messages without a name in their detail have a templated one", osdMessage, /detailIsTemplate: Bool \{\s*switch self \{\s*case \.pause, \.resume, \.abLoop, \.abLoopUpdate, \.chapter: return true\s*default: return false\s*\}\s*\}/);

if (!src.root) {
  skip("the app contracts", "the sources are not readable at " + src.label);
  finish("APP CONTRACT CHECKS");
}

const viewLayer = read("iina/ViewLayer.swift") || "";
const vwrites = [...viewLayer.matchAll(/^\s*(.*(?:colorspace|wantsExtendedDynamicRangeContent)\s*=(?!=).*)$/gm)].map((m) =>
  m[1].trim()
);
check(
  "ViewLayer only carries the colour state over or derives the flag from it",
  vwrites.filter(
    (line) =>
      !/^colorspace = previousLayer\.colorspace$/.test(line) &&
      !/^wantsExtendedDynamicRangeContent = previousLayer\.wantsExtendedDynamicRangeContent$/.test(line) &&
      !/^wantsExtendedDynamicRangeContent = wantsExtendedDynamicRange$/.test(line)
  ),
  []
);
match("ViewLayer derives the EDR flag wherever the colour space changes", viewLayer, /override var colorspace: CGColorSpace\? \{\s*didSet \{ deriveExtendedDynamicRangeContent\(\) \}/);
match("ViewLayer derives the EDR flag wherever the flag itself is set", viewLayer, /override var wantsExtendedDynamicRangeContent: Bool \{\s*didSet \{ deriveExtendedDynamicRangeContent\(\) \}/);
match("ViewLayer logs the layer state in one greppable line", viewLayer, /"layer-state: /);
match("the layer-state line carries the EDR flag", viewLayer, /edr-flag=/);

// C2's HDR rows are decided by these four mpv options; dropping one leaves the layer tagged for one
// range while mpv renders for another.
for (const option of ["target-colorspace-hint", "target-trc", "target-prim", "target-peak"]) {
  match("the app can still name " + option, read("iina/MPVOption.swift") || "", new RegExp('"' + option + '"'));
}

// ---------------------------------------------------------------------------
// D5: the OpenGL-era options and preferences are gone
// ---------------------------------------------------------------------------

// mpv rejects an unknown option, so a leftover name is not harmless: the player fails the whole
// command it travelled in. The preferences are worse, because a stale key reads as a default.
const REMOVED = [
  "gpu-hwdec-interop",
  "macos-force-dedicated-gpu",
  "cocoa-cb-sw-renderer",
  "cocoa-cb-10bit-context",
  "cocoa-cb-output-csp",
  "forceDedicatedGPU",
  "enableDisplayIdle",
];

for (const token of REMOVED) {
  const hits = find(new RegExp(token, "g"), all).map((hit) => hit.file + ":" + hit.line);
  check("nothing still names " + token, hits, []);
}

// The replacements have to be there, or the removal took the working path with it.
check("the display-rate option the Metal path writes is still named", (read("iina/MPVOption.swift") || "").includes('"display-fps-override"'), true);

// ---------------------------------------------------------------------------
// M3: no OpenGL-era or private display API
// ---------------------------------------------------------------------------

// The crew's grep rule, kept here so it runs on every checkout instead of on whoever remembers it.
// Extensions are filtered in the walker: one unchanged icon holds the bytes CGL by chance.
for (const api of ["OpenGL", "CGL", "CVDisplayLink", "CoreDisplay_"]) {
  const hits = find(new RegExp("\\b" + api, "g"), all).map((hit) => hit.file + ":" + hit.line);
  check("no source uses " + api, hits, []);
}

// The private Core Display peak-luminance call was replaced by public NSScreen values. Reading the
// headroom from AppKit is what C2's peak row depends on.
const display = read("iina/Display.swift") || "";
match("the display reads EDR headroom from AppKit", display, /maximumPotentialExtendedDynamicRangeColorComponentValue|maximumExtendedDynamicRangeColorComponentValue/);

// The framework is still linked in the project file while its unlink waits on the hardware check, so
// what is checked here is the part that matters today: no source calls into it.

finish("APP CONTRACT CHECKS");
