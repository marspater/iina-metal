"use strict";

// The frame Live Text and image analysis get comes from mpv's `screenshot-raw`, so two things have to
// line up or the snapshot is silently dead: the format the app asks for has to be one this mpv
// accepts, and the bitmap the app builds from the reply has to describe those bytes. `rgb24` was
// asked for once and this mpv's table has never had it, so the command failed with `invalid
// parameter (-4)` on every clip and the image simply never arrived.
//
//   node test/screenshot-format.test.js

const fs = require("node:fs");
const path = require("node:path");
const { check, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const REPO = sources.REPO;
const ROOT = path.resolve(REPO, "..", "..", "..");

// The reply's byte layout, so the CGImage built from it can be checked against the format asked for.
// mpv's `screenshot-raw` formats at the pinned commit are `bgr0`, `bgra`, `rgba` and `rgba64`
// (`player/command.c`, the `screenshot-raw` entry). Anything else in this table is a format this mpv
// does not have, and the assertions below are what say so.
const LAYOUTS = {
  bgr0: { bitsPerPixel: 32, bitsPerComponent: 8, alpha: "noneSkipFirst", byteOrder32Little: true },
  bgra: { bitsPerPixel: 32, bitsPerComponent: 8, alpha: "noneSkipFirst", byteOrder32Little: true },
  rgba: { bitsPerPixel: 32, bitsPerComponent: 8, alpha: "noneSkipLast", byteOrder32Little: false },
  rgba64: { bitsPerPixel: 64, bitsPerComponent: 16, alpha: "noneSkipLast", byteOrder32Little: false },
  rgb24: { bitsPerPixel: 24, bitsPerComponent: 8, alpha: "none", byteOrder32Little: false },
};

// IINA_SOURCE_REF=wip/metal-layer reads that branch instead of the working tree, so the snapshot
// checks can be run against the fix before it merges.
const src = sources.at(process.env.IINA_SOURCE_REF);
const controller = src.read("iina/MPVController.swift") || "";
const call = controller.match(/\[MPVCommand\.screenshotRaw\.rawValue,\s*"([^"]+)"(?:,\s*"([^"]+)")?\]/);

// ---------------------------------------------------------------------------
// The formats this mpv accepts
// ---------------------------------------------------------------------------

/** mpv source trees that may be on disk, from the lanes that needed one. */
function mpvSources() {
  const candidates = [];
  if (process.env.MPV_SOURCE) candidates.push(process.env.MPV_SOURCE);
  for (const dir of ["metal-import", "maclayer", "verify-maclayer"]) {
    candidates.push(path.join(ROOT, "scratch", dir, "mpv"));
  }
  return candidates.filter((candidate) => fs.existsSync(path.join(candidate, "player", "command.c")));
}

/** The `format` choice list of the `screenshot-raw` command, read from mpv's own command table. */
function acceptedFromSource(source) {
  const text = fs.readFileSync(path.join(source, "player", "command.c"), "utf8");
  const entry = text.indexOf('"screenshot-raw"');
  if (entry < 0) return [];
  const block = text.slice(entry, text.indexOf('{ "', entry + 1) + 1);
  const format = block.indexOf('"format"');
  if (format < 0) return [];
  const choices = block.slice(format, block.indexOf("OPTDEF_INT", format));
  return [...choices.matchAll(/\{"(\w+)",\s*\d+\}/g)].map((m) => m[1]);
}

// The pinned list, so the check still runs on a machine with no mpv source. It is the command table
// at the commit the dependency build pins (mpv af4a2cd), not a guess: `node test/run.js` says which of the two
// the answer came from.
const PINNED_FORMATS = ["bgr0", "bgra", "rgba", "rgba64"];

const sourceTree = mpvSources()[0];
const accepted = sourceTree ? acceptedFromSource(sourceTree) : [];
const inspectingSource = accepted.length > 0;

if (!inspectingSource) {
  console.log(
    "note: no mpv source tree found (set MPV_SOURCE=/path/to/mpv); accepted formats come from the pinned list"
  );
}

const formats = inspectingSource ? accepted : PINNED_FORMATS;
check("the accepted-format list is not empty", formats.length > 0, true);

// ---------------------------------------------------------------------------
// What the app asks for
// ---------------------------------------------------------------------------

ok("MPVController asks screenshot-raw for a frame", call !== null, "no screenshot-raw call found in iina/MPVController.swift");

if (!call) {
  skip("the requested screenshot format is one this mpv accepts", "the call could not be parsed");
  skip("the requested flags are ones this mpv accepts", "the call could not be parsed");
  skip("the bitmap built from the reply matches the format", "the call could not be parsed");
} else {
  const flags = call[1];
  const format = call[2];

  check(
    "the requested screenshot flags are ones this mpv accepts",
    ["video", "scaled", "subtitles", "osd", "window"].includes(flags),
    true
  );
  // Red on `metal`: nothing to fix here. The fix is written and uncommitted in the
  // `wip/metal-layer` worktree (MPVController asks for `bgra`), so this check goes green when that
  // lands and no one needs to touch it.
  ok(
    "the requested screenshot format is one this mpv accepts" +
      (inspectingSource ? " (read from mpv's command table)" : " (pinned command table)"),
    formats.includes(format),
    "asked for " + JSON.stringify(format) + ", mpv accepts " + JSON.stringify(formats),
    "fixed on metal (7fa2d14c); a tree that predates the merge still asks for rgb24 — IINA_SOURCE_REF=metal shows the merged state"
  );

  const layout = LAYOUTS[format];
  const viewLayer = src.read("iina/ViewLayer.swift") || "";
  const image = viewLayer.match(/CGImage\(\s*width:[\s\S]*?intent:/);

  if (!layout || !image) {
    skip("the bitmap built from the reply matches the format", "no layout known for " + JSON.stringify(format));
  } else {
    const bitmap = image[0];
    const bitsPerPixel = (bitmap.match(/bitsPerPixel:\s*(\d+)/) || [])[1];
    const bitsPerComponent = (bitmap.match(/bitsPerComponent:\s*(\d+)/) || [])[1];
    const alpha = (bitmap.match(/CGImageAlphaInfo\.(\w+)/) || [])[1];

    // A stride and pixel size that disagree with the bytes mpv sends show up as skew or a truncated
    // image, never as an error, so the bitmap has to be checked against the format.
    check("the snapshot bitmap matches " + format + " bytes per pixel", [bitsPerComponent, bitsPerPixel], [
      String(layout.bitsPerComponent),
      String(layout.bitsPerPixel),
    ]);
    check("the snapshot bitmap reads " + format + " with the right alpha", alpha, layout.alpha);
    if (layout.byteOrder32Little) {
      check("the snapshot bitmap reads " + format + " in little-endian words", /byteOrder32Little/.test(bitmap), true);
    }

    // An untagged or device colour space is what makes a snapshot look washed out, because the
    // 8-bit RGB mpv produces is standard range and the tag is what says so.
    // Either bound into the CGImage call or into a guard above it: what matters is that the space
    // this file tags a snapshot with names itself and is not the device space.
    check(
      "the snapshot is tagged with a named RGB colour space",
      /CGColorSpaceCreateDeviceRGB\(\)/.test(viewLayer),
      false,
      "fixed on metal (7fa2d14c, 32-bit sRGB snapshot); a tree that predates the merge still builds 24-bit DeviceRGB — IINA_SOURCE_REF=metal shows the merged state"
    );
    check(
      "the snapshot colour space is sRGB",
      /CGColorSpace\(name:\s*CGColorSpace\.(?:sRGB|extendedSRGB|itur_709)\)/.test(viewLayer),
      true,
      "fixed on metal (7fa2d14c, 32-bit sRGB snapshot); a tree that predates the merge still builds 24-bit DeviceRGB — IINA_SOURCE_REF=metal shows the merged state"
    );
  }
}

finish("SCREENSHOT FORMAT CHECKS");
