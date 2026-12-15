"use strict";

// C2's telling-mpv row as a decision table: what the app asks mpv for, per source description. The
// table is derived from the source rather than restated, so a change to the predicate or to the
// values moves the table with it.
//
// Two things make this a contract and not a preference:
//   - `target-prim` follows the swapchain, which is BT.2020, never the file's primaries. Asking for
//     Display P3 output into a BT.2020-tagged layer makes macOS shift the colours.
//   - a source mpv reports as `pq` or `hlg` over `bt.2020` or `display-p3` is HDR; `bt.709` is SDR.
//     Dolby Vision needs no row of its own: profiles 5, 8.1 and 8.4 reach this code as their base
//     layer's transfer and primaries, which is why no Dolby Vision field may appear in the decision.
//
// The decision lives on `wip/hdr`; on `metal` the checks are red and say so. To check the branch
// without checking it out:
//
//   HDR_SOURCE_REF=wip/hdr node test/hdr-targets.test.js
//
//   node test/hdr-targets.test.js

const { check, skip, finish } = require("./harness");
const sources = require("./sources");

// HDR_SOURCE_REF wins so this suite can follow one branch while the rest of the tree stays local.
const src = sources.at(process.env.HDR_SOURCE_REF || process.env.IINA_SOURCE_REF);
const video = src.read("iina/VideoView.swift");

const OWNER =
  "red on metal; the HDR target decision is on wip/hdr — run with HDR_SOURCE_REF=wip/hdr to check " +
  "that branch before it merges";

if (!video) {
  skip("the HDR target table", "iina/VideoView.swift is not readable at " + src.label);
  finish("HDR TARGET CHECKS");
}

// ---------------------------------------------------------------------------
// The predicate, read out of isHDRVideo()
// ---------------------------------------------------------------------------

const hdrTest = src.functionBody(video, "private func isHDRVideo()") || "";
const gammas = [...hdrTest.matchAll(/gamma == "(\w+)"/g)].map((m) => m[1]);
const primariesSwitch = hdrTest.slice(hdrTest.indexOf("switch primaries"), hdrTest.lastIndexOf("}"));
const primariesVerdicts = {};
for (const arm of primariesSwitch.matchAll(/case\s+([^:]+):\s*\n?\s*return (true|false)/g)) {
  for (const name of arm[1].matchAll(/"([\w.-]+)"/g)) primariesVerdicts[name[1]] = arm[2] === "true";
}

check("the HDR test keys on the transfer function", gammas, ["hlg", "pq"]);
check("the HDR test knows the primaries it accepts", Object.keys(primariesVerdicts).sort(), ["bt.2020", "bt.709", "display-p3"]);
check("BT.709 is SDR and BT.2020 is HDR", [primariesVerdicts["bt.709"], primariesVerdicts["bt.2020"]], [false, true]);

function isHDR(gamma, primaries) {
  return gammas.includes(gamma) && primariesVerdicts[primaries] === true;
}

// ---------------------------------------------------------------------------
// The values the two arms write, read out of the functions that write them
// ---------------------------------------------------------------------------

const hdrArm = src.functionBody(video, "func requestEdrMode()") || "";
const sdrArm = src.functionBody(video, "private func setToneMappingForSDR()") || "";

const hdrPrim = (hdrArm.match(/targetPrim,\s*"([^"]+)"/) || [])[1];
const hdrHint = /targetColorspaceHint,\s*true/.test(hdrArm);
// A HLG file keeps its own transfer: the system decoders hand HLG to the compositor, so converting it
// to PQ on the way to the layer changes the curve the display is calibrated for. The mapping may sit
// in the arm itself or in a helper it calls, so it is followed rather than assumed:
//   let transfer = mpv.getString(…Gamma) == "hlg" ? "hlg" : "pq"      (in the arm)
//   let transfer = hdrTransfer()                                     (in a helper)
const transferExpr = (hdrArm.match(/let transfer = ([^\n]+)/) || [])[1] || "";
const helperName = (transferExpr.match(/^([A-Za-z_]\w*)\(\)/) || [])[1];
const transferSource = helperName ? src.functionBody(video, "func " + helperName + "()") || "" : hdrArm;
const transferMap = (transferSource.match(/==\s*"(\w+)"\s*\?\s*"(\w+)"\s*:\s*"(\w+)"/) || []).slice(1);
const sdrPrim = (sdrArm.match(/targetPrim,\s*"([^"]+)"/) || [])[1];
const sdrTrc = (sdrArm.match(/targetTrc,\s*"([^"]+)"/) || [])[1];
const sdrHintOff = /targetColorspaceHint,\s*false/.test(sdrArm);

check("the HDR arm asks for the swapchain's primaries, not the file's", hdrPrim, "bt.2020", OWNER);
check("the HDR arm turns the colour-space hint on", hdrHint, true, OWNER);
check("the HDR arm maps the transfer it was given", transferMap, ["hlg", "hlg", "pq"], OWNER);
check(
  "the transfer comes from what the renderer receives, not only from the file",
  helperName ? /video-out-params\/gamma/.test(transferSource) : false,
  true,
  "the frames the renderer receives carry the transfer the swapchain will use; the file's is the fallback"
);
check("the SDR arm returns the target to auto", [sdrPrim, sdrTrc], ["auto", "auto"], OWNER);
check("the SDR arm turns the colour-space hint off", sdrHintOff, true, OWNER);

/** The transfer the HDR arm would ask for, applied to a reported gamma, from the map read above. */
function trcFor(gamma) {
  if (transferMap.length !== 3) return "";
  return gamma === transferMap[0] ? transferMap[1] : transferMap[2];
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

// `reported` is what mpv puts in video-params for the description; the Dolby Vision rows are their
// base layer, which is the point of them.
const rows = [
  { source: "SDR bt.709 (bt.1886)", gamma: "bt.1886", primaries: "bt.709", hdr: false },
  { source: "PQ bt.2020 (HDR10)", gamma: "pq", primaries: "bt.2020", hdr: true },
  { source: "HLG bt.2020", gamma: "hlg", primaries: "bt.2020", hdr: true },
  { source: "Dolby Vision profile 5, base PQ bt.2020", gamma: "pq", primaries: "bt.2020", hdr: true },
  { source: "Dolby Vision profile 8.1, base PQ bt.2020", gamma: "pq", primaries: "bt.2020", hdr: true },
  { source: "Dolby Vision profile 8.4, base HLG bt.2020", gamma: "hlg", primaries: "bt.2020", hdr: true },
  { source: "PQ display-p3", gamma: "pq", primaries: "display-p3", hdr: true },
];

for (const row of rows) {
  const hdr = isHDR(row.gamma, row.primaries);
  const asked = hdr
    ? [hdr, hdrPrim, trcFor(row.gamma), hdrHint]
    : [hdr, sdrPrim, sdrTrc, !sdrHintOff];
  check(
    "target pair and hint for " + row.source,
    asked,
    row.hdr ? [true, "bt.2020", row.gamma, true] : [false, "auto", "auto", false],
    OWNER
  );
}

// No row may depend on how the file was packaged: a Dolby Vision profile is not a transfer function.
const dovi = activeCode(video);
check(
  "the decision never reads a Dolby Vision field",
  /dovi|dv[_-]?profile|dolby/i.test(dovi),
  false,
  "a Dolby Vision profile would have to be decided from its base layer's gamma and primaries"
);

/** The file without its comments, so a note about Dolby Vision is not mistaken for a branch on it. */
function activeCode(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

finish("HDR TARGET CHECKS");
