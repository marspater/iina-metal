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

const { check, ok, skip, finish } = require("./harness");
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
const sdrArm = src.functionBody(video, "private func setToneMappingForSDR(") || "";

const hdrPrim = (hdrArm.match(/setTarget\(primaries: "([^"]+)", transfer: transfer\)/) || [])[1];
const hdrHint = /targetColorspaceHint,\s*"yes"/.test(hdrArm);
// A HLG file keeps its own transfer: the system decoders hand HLG to the compositor, so converting it
// to PQ on the way to the layer changes the curve the display is calibrated for. The mapping may sit
// in the arm itself or in a helper it calls, so it is followed rather than assumed:
//   let transfer = mpv.getString(…Gamma) == "hlg" ? "hlg" : "pq"      (in the arm)
//   let transfer = hdrTransfer()                                     (in a helper)
const transferExpr = (hdrArm.match(/let transfer = ([^\n]+)/) || [])[1] || "";
const helperName = (transferExpr.match(/^([A-Za-z_]\w*)\(\)/) || [])[1];
const transferSource = helperName ? src.functionBody(video, "func " + helperName + "()") || "" : hdrArm;
const transferMap = (transferSource.match(/==\s*"(\w+)"\s*\?\s*"(\w+)"\s*:\s*"(\w+)"/) || []).slice(1);
// The SDR arm writes one of two targets: [wide gamut, everything else].
const sdrTargets = [...sdrArm.matchAll(/setTarget\(primaries: "([^"]+)", transfer: "([^"]+)"\)/g)];
const sdrPrims = sdrTargets.map((m) => m[1]);
const sdrTrcs = sdrTargets.map((m) => m[2]);
const [sdrPrim, sdrTrc] = [sdrPrims[1], sdrTrcs[1]];
// The hint goes off after the target is back on auto, or a frame leaves in the HDR curve on an SDR layer.
const sdrHintOff = /setTarget\(primaries: "auto", transfer: "auto"\)\s*mpv\.setStringAsync\([^)]*targetColorspaceHint, "no"\)/.test(sdrArm);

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

const wideGamut = src.functionBody(video, "private func wantsWideGamutTarget()") || "";
check("a wide gamut file on the SDR target gets Display P3", [sdrPrims[0], sdrTrcs[0]], ["display-p3", "srgb"], OWNER);
check(
  "only wide gamut primaries on a P3 display take it, HDR files shown in standard range included",
  [
    (wideGamut.match(/\[([^\]]+)\]\.contains\(primaries\)/) || [])[1],
    /canRepresent\(\.p3\)/.test(wideGamut),
    /let wideGamut = wantsWideGamutTarget\(\)/.test(sdrArm),
  ],
  ['"display-p3", "dci-p3", "bt.2020"', true, true],
  "bt.709 keeps the target it had; on an sRGB display mpv's gamut mapping beats macOS clipping"
);
const mpvInit = src.functionBody(src.read("iina/MPVController.swift") || "", "func mpvInit()") || "";
const userConf = mpvInit.indexOf("MPVOption.ProgramBehavior.configDir");
const hdrDetail = ['hdrPeakPercentile, "99.995"', 'hdrContrastRecovery, "0.30"'].map((o) => mpvInit.indexOf(o));
check(
  "the HDR detail options go in before the user's own configuration",
  hdrDetail.map((at) => at > 0 && at < userConf),
  [true, true],
  "an option set after the user's would override it"
);
check(
  "the P3 target uses the piecewise sRGB curve and both arms hand it back",
  [
    /if wideGamut \{[^}]*treatSrgbAsPower22,\s*"no"/.test(sdrArm),
    /resetWideGamutTransfer\(\)/.test(sdrArm),
    /resetWideGamutTransfer\(\)[\s\S]*setTarget\(/.test(hdrArm),
  ],
  [true, true, true],
  "mpv's power 2.2 default lifts the shadows; the reset looks at the last primaries, so it runs before those are replaced"
);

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

// ---------------------------------------------------------------------------
// The user's HDR preference: its gate on the HDR arm, and the observation that feeds it
// ---------------------------------------------------------------------------

// The preference is cached in `player.info.hdrEnabled` and the decision reads the cache. Two things
// have to hold, and neither is visible in the target table above:
//
//   - the arm that asks mpv for an HDR target is reachable only with HDR on. `requestEdrMode()`
//     answers nil with the preference off, and an arm entered anyway leaves target-colorspace-hint,
//     target-trc and target-prim on whatever the previous HDR file engaged;
//   - the cache follows the key. Only the window controller's observed preferences do that, so a
//     key missing from `observedPrefKeys` holds the value the last opened file copied into it.

const controller = src.read("iina/PlayerWindowController.swift") || "";
const sidebar = src.read("iina/SidebarVideoPane.swift") || "";
const decision = src.functionBody(video, "private func applyEdrDecision(allowResumeAfterSuspend: Bool)") || "";

/** The condition of the branch that runs `call`, from its `if` to the following brace. */
function gateAround(text, call) {
  const at = text.indexOf(call);
  if (at < 0) return "";
  const start = text.lastIndexOf("if ", at);
  const end = text.indexOf("{", at);
  return start < 0 || end < 0 ? "" : text.slice(start, end);
}

const hdrArmGate = gateAround(decision, "setToneMappingForHDR()");

check(
  "the HDR arm is gated on the HDR preference",
  [/player\.info\.hdrEnabled/.test(hdrArmGate), /!\s*player\.info\.hdrEnabled/.test(hdrArmGate)],
  [true, false],
  "with the preference off, requestEdrMode() answers nil: entering the arm anyway leaves the target on the previous file's HDR values"
);
check(
  "HDR off takes the SDR arm, the one that resets the target",
  /setToneMappingForSDR\(/.test(decision),
  true,
  "the reset of target-colorspace-hint, target-trc and target-prim lives in setToneMappingForSDR()"
);

// `observedPrefKeys` is a list literal, so it is read from its opening bracket to its closing one
// rather than by functionBody(), which stops at the first brace. The declaration is annotated with
// `[Preference.Key]`, so the search starts at the assignment, not at the name.
const listStart = controller.indexOf("= [", controller.indexOf("observedPrefKeys"));
const listEnd = listStart < 0 ? -1 : controller.indexOf("]", listStart);
const prefList = listStart < 0 || listEnd < 0 ? "" : controller.slice(listStart, listEnd);
const caseStart = controller.indexOf("case PK.enableHdrSupport.rawValue:");
const handler = caseStart < 0 ? "" : controller.slice(caseStart, caseStart + 400);

check(
  "the player window observes the HDR preference",
  /\.enableHdrSupport/.test(prefList),
  true,
  "a cached preference that is not observed keeps the value of the last opened file"
);
check(
  "changing the preference updates the value the decision reads",
  /player\.info\.hdrEnabled\s*=/.test(handler),
  true,
  "player.info.hdrEnabled is the cache applyEdrDecision gates on"
);
check(
  "changing the preference re-runs the decision",
  /refreshEdrMode\(\)/.test(handler),
  true,
  "the decision is otherwise only re-run by a file load, a brightness change or a preference in the same group"
);

// The sidebar switch showed and set the same state from memory alone, so it and the Settings
// checkbox could disagree. One preference, written by the switch and mirrored by the observation.
const hdrAction = src.functionBody(sidebar, "@objc private func hdrAction(") || "";
check(
  "the sidebar switch writes the preference",
  [/Preference\.set\([^)]*\.enableHdrSupport/.test(hdrAction), /info\.hdrEnabled\s*=/.test(hdrAction)],
  [true, false],
  "writing only the in-memory flag leaves the two controls holding different values"
);
check(
  "the sidebar switch reads the preference back",
  /Preference\.bool\(for:\s*\.enableHdrSupport\)/.test(sidebar),
  true,
  "the switch state has to come from the key the observation runs on, or it shows the cache"
);

// Source-text checks: nothing here can be executed without the app.
const mpvCtl = src.read("iina/MPVController.swift") || "";
const layer = src.read("iina/ViewLayer.swift") || "";
const headroom = src.functionBody(video, "private func headroomAllowsHDR(on screen: NSScreen)") || "";
const paramsChanged = src.functionBody(video, "private func screenParametersChanged()") || "";
const propertyChange = src.functionBody(mpvCtl, "private func handlePropertyChange(") || "";
const asyncAt = propertyChange.lastIndexOf("DispatchQueue.main.async");

check(
  "glsl-shaders is observed with MPV_FORMAT_NONE",
  /MPVOption\.GPURendererOptions\.glslShaders:\s*MPV_FORMAT_NONE/.test(mpvCtl),
  true,
  "a string list observed as a double never changes, so the upscaler is not told about shader changes"
);
check(
  "the property value is read before the hop to the main queue",
  asyncAt > 0 && !/property\.data/.test(propertyChange.slice(asyncAt)),
  true,
  "mpv frees the event data when the next event is read"
);
check(
  "the Live Text snapshot holds the mpv handle gate",
  /func rawScreenshot\(\) -> RawScreenshot\? \{\s*handleGate\.use/.test(mpvCtl) && /rawScreenshot\(\)/.test(layer),
  true,
  "it runs off the main thread, which destroys the mpv handle"
);
check(
  "mpv is destroyed after its callback is removed and the other threads have left",
  /mpv_set_wakeup_callback\(mpv, nil, nil\)\s*handleGate\.close\(\)\s*mpv_destroy\(mpv\)\s*mpv = nil/.test(mpvCtl),
  true,
  "a late event would otherwise read a freed handle"
);
check(
  "a layer copy sets no Metal property",
  /override init\(layer: Any\) \{(?:(?!\n  \})[\s\S])*?\b(device|pixelFormat|colorspace|wantsExtendedDynamicRangeContent) = /.test(layer),
  false,
  "Core Animation copies the layer when its scale changes, and the copy has no Metal state"
);
check(
  "a display without EDR never takes the HDR arm",
  /maximumPotentialExtendedDynamicRangeColorComponentValue\s*>\s*1\.0\s*else\s*\{\s*return false/.test(headroom),
  true,
  "otherwise the decision re-runs and rewrites the options on every screen notification"
);
check(
  "the SDR arm keeps the user's target peak, algorithm and parameter for an HDR file only",
  [
    /hdrVideo\s*&&\s*Preference\.bool\(for: \.enableToneMappingTargetPeakOverride\)/.test(sdrArm),
    /=\s*hdrVideo\s*\?\s*toneMappingCurve\(\)\s*:\s*\("auto", "default"\)/.test(sdrArm),
  ],
  [true, true],
  "HDR.md promises the user's tone mapping on the SDR target; an SDR file gets auto, as before"
);
check(
  "a peak move re-applies the HDR tone mapping",
  /displayPeakLuminance\(\)/.test(paramsChanged) && /setToneMappingForHDR\(\)/.test(paramsChanged),
  true,
  "C2 'Peak value': target-peak follows the live headroom"
);
check(
  "no dead resume threshold remains",
  /headroomResumeThreshold/.test(video),
  false,
  "the 1.05 branch was unreachable and C2 no longer describes it"
);

const hdrExtension = activeCode(video.slice(video.indexOf("extension VideoView")));
check(
  "the HDR decision never waits for mpv to apply an option, nor reads one back",
  [/mpv\.(setString|setFlag|setDouble|setStringToDefault)\(/.test(hdrExtension), /getString\(MPVOption/.test(hdrExtension)],
  [false, false],
  "each synchronous write took 55 ms on average and up to 690 ms on the main thread"
);
check(
  "moving to another display restarts the wait for headroom",
  /if displayChanged && hdrTargetEngaged\(\) \{ waitForHeadroom\(\) \}\s*refreshEdrMode\(\)/.test(video),
  true,
  "the new display reports a headroom of 1.0 until macOS has granted it"
);
check(
  "the layer scale follows whichever window holds the video view",
  /override func viewDidChangeBackingProperties\(\)[^]*?videoLayer\.contentsScale = scale/.test(video),
  true,
  "AppKit does not set the scale of a hosted layer; the mini player and PiP have windows of their own"
);

ok("an HDR target takes the user's ICC profile away, and a standard range one brings it back",
  /edrEnabled == true \{\s*clearICCProfileForHDR\(\)\s*\} else \{\s*setICCProfile\(\)/.test(video) && /iccProfileTakenAway = true/.test(src.functionBody(video, "private func clearICCProfileForHDR()") || "") &&
  /if iccProfileTakenAway \{ player\.mpv\.setStringAsync\(MPVOption\.GPURendererOptions\.iccProfile, player\.mpv\.userICCProfile\)/.test(src.functionBody(video, "private func setICCProfile()") || "") &&
  /mpv_initialize\(mpv\)\)[^]*?userICCProfile = getString/.test(src.read("iina/MPVController.swift") || ""));
ok("a photo gets the wide target, since its embedded profile is not in the reported primaries",
  /getFlag\("current-tracks\/video\/image"\) \{ return true \}/.test(src.functionBody(video, "private func wantsWideGamutTarget()") || ""));

finish("HDR TARGET CHECKS");
