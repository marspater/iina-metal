"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const planner = require("../planner.js");

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const SHADERS_DIR = path.join(PLUGIN_ROOT, "shaders");

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

// 1. Every shader named in planner.SHADER_FILES exists on disk inside shaders/
test("all vendored shaders exist inside plugin bundle", () => {
  for (const [key, entry] of Object.entries(planner.SHADER_FILES)) {
    const full = path.join(SHADERS_DIR, entry.file);
    assert.ok(fs.existsSync(full), `Missing vendored shader for ${key}: ${full}`);
  }
});

// 2. Zero network URLs in main.js or planner.js, and no network-request in Info.json
test("offline bundle: zero URLs in main.js/planner.js and no network-request permission", () => {
  const mainSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "main.js"), "utf8");
  const plannerSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "planner.js"), "utf8");
  assert.equal(/https?:\/\//.test(mainSrc), false, "main.js must contain zero http(s) URLs");
  assert.equal(/https?:\/\//.test(plannerSrc), false, "planner.js must contain zero http(s) URLs");
  assert.equal(/\["glsl-shaders",\s*"(clr|set)"/.test(mainSrc), false, "main.js must never clr or set glsl-shaders");

  const info = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "Info.json"), "utf8"));
  assert.ok(!info.permissions.includes("network-request"), "Info.json must not request network-request");
  assert.equal(info.allowedDomains, undefined, "Info.json must omit allowedDomains");
});

// 3. Live-action low-res (240p, 360p, 480p, 576p) uses CfL + FSRCNNX-16, 8-bit SDR deband, zero sharpening
test("live-action low-res (240p-576p, 8-bit SDR)", () => {
  for (const [w, h] of [[426, 240], [640, 360], [854, 480], [1024, 576]]) {
    const plan = planner.planUpscaling({
      mode: "live-action",
      video: { width: w, height: h, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "videotoolbox", hwPixelFormat: "nv12", gamma: "bt.1886" },
    });
    assert.equal(plan.tier, "live-lowres");
    assert.deepEqual(plan.shaders, ["CfL_Prediction", "FSRCNNX_x2_16"]);
    assert.equal(plan.mpv.sharpen, 0);
    assert.equal(plan.mpv.deband, "yes");
  }
});

// 4. Live-action low-res with 2x overshoot appends SSimDownscaler
test("live-action low-res 576p overshooting 720p window appends SSimDownscaler", () => {
  const plan = planner.planUpscaling({
    mode: "live-action",
    video: { width: 1024, height: 576, viewportWidth: 1280, viewportHeight: 720, pixelFormat: "yuv420p" },
  });
  assert.equal(plan.tier, "live-lowres");
  assert.deepEqual(plan.shaders, ["CfL_Prediction", "FSRCNNX_x2_16", "SSimDownscaler"]);
  assert.equal(plan.mpv.dscale, "mitchell");
  assert.equal(plan.mpv["linear-downscaling"], "no");
  assert.equal(plan.mpv.sharpen, 0);
});

// 5. Live-action HD (720p-1080p) uses ravu-zoom-ar-r3 + CfL (scales straight to window, no overshoot)
test("live-action HD (1080p 8-bit SDR) uses ravu-zoom-ar-r3 + CfL, no overshoot", () => {
  const plan = planner.planUpscaling({
    mode: "live-action",
    hdScaler: "ravu-zoom-ar-r3",
    video: { width: 1920, height: 1080, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.equal(plan.tier, "live-hd");
  assert.deepEqual(plan.shaders, ["CfL_Prediction", "ravu-zoom-ar-r3"]);
  assert.equal(plan.mpv.deband, "yes");
  assert.equal(plan.mpv.sharpen, 0);
});

// 6. Live-action HD with FSRCNNX_x2_16 overshooting 2560x1440 appends SSimDownscaler
test("live-action HD with 2x FSRCNNX_x2_16 overshooting appends SSimDownscaler", () => {
  const plan = planner.planUpscaling({
    mode: "live-action",
    hdScaler: "FSRCNNX_x2_16",
    video: { width: 1920, height: 1080, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.deepEqual(plan.shaders, ["CfL_Prediction", "FSRCNNX_x2_16", "SSimDownscaler"]);
  assert.equal(plan.mpv.dscale, "mitchell");
  assert.equal(plan.mpv.sharpen, 0);
});

// 7. Strict Step 3 invariant: live-action NEVER appends forbidden sharpening/anime shaders & always sets sharpen=0
test("live-action never appends AdaptiveSharpen, FSR, CAS, SSimSuperRes, or Anime4K and keeps sharpen=0", () => {
  const cases = [
    { w: 426, h: 240, lowResScaler: "nnedi3-nns64" },
    { w: 640, h: 360, lowResScaler: "ravu-zoom-ar-r3" },
    { w: 854, h: 480, lowResScaler: "nnedi3-nns64" },
    { w: 1280, h: 720, hdScaler: "ravu-zoom-ar-r3" },
    { w: 1920, h: 1080, hdScaler: "FSRCNNX_x2_16" },
    { w: 1920, h: 1080, hdScaler: "ravu-lite-ar-r4" },
  ];
  for (const c of cases) {
    const plan = planner.planUpscaling({
      mode: "live-action",
      hdScaler: c.hdScaler,
      lowResScaler: c.lowResScaler,
      video: { width: c.w, height: c.h, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
    });
    assert.equal(plan.mpv.sharpen, 0, `sharpen must be 0 for ${c.w}x${c.h}`);
    for (const forbidden of planner.FORBIDDEN_LIVE_ACTION_SHADERS) {
      assert.ok(!plan.shaders.includes(forbidden), `Live-action must never append ${forbidden}`);
    }
  }
});

// 8. Step 4 playlist transition: 8-bit SDR clip followed by 10-bit HDR clip ends with deband=no
test("playlist transition: 8-bit SDR -> 10-bit HDR turns deband off", () => {
  const clip1 = planner.planUpscaling({
    mode: "live-action",
    video: {
      width: 1280,
      height: 720,
      viewportWidth: 2560,
      viewportHeight: 1440,
      pixelFormat: "videotoolbox",
      hwPixelFormat: "nv12",
      gamma: "bt.1886",
      sigPeak: 1.0,
    },
  });
  assert.equal(clip1.mpv.deband, "yes");

  const clip2 = planner.planUpscaling({
    mode: "live-action",
    video: {
      width: 1920,
      height: 1080,
      viewportWidth: 2560,
      viewportHeight: 1440,
      pixelFormat: "videotoolbox",
      hwPixelFormat: "p010",
      gamma: "pq",
      sigPeak: 10.0,
    },
  });
  assert.equal(clip2.meta.bitDepth, 10);
  assert.equal(clip2.meta.isHdr, true);
  assert.equal(clip2.mpv.deband, "no", "10-bit HDR clip must NOT carry deband=yes across");

  // Also check 10-bit SDR (not HDR, just 10-bit) -> deband=no
  const clip3 = planner.planUpscaling({
    mode: "live-action",
    video: { width: 1280, height: 720, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p10le", gamma: "bt.1886" },
  });
  assert.equal(clip3.meta.bitDepth, 10);
  assert.equal(clip3.mpv.deband, "no");
});

test("bit depth is read from formats with no endian suffix", () => {
  const depth = (pixelFormat) => planner.planUpscaling({
    mode: "live-action",
    video: { width: 1280, height: 720, viewportWidth: 2560, viewportHeight: 1440, pixelFormat, gamma: "bt.1886" },
  }).meta.bitDepth;
  assert.deepEqual(["yuv420p10", "yuv422p10", "yuv420p12", "yuv420p16", "nv12", "yuv420p", "nv16"].map(depth), [10, 10, 12, 16, 8, 8, 8]);
});

const chain = (w, h, ow, oh, key) => planner.planUpscaling({
  mode: "live-action",
  hdScaler: key,
  lowResScaler: key,
  video: { width: w, height: h, viewportWidth: ow, viewportHeight: oh, pixelFormat: "yuv420p", gamma: "bt.1886" },
});

test("nnedi3-ravu: CfL, NNEDI3 doubles, then RAVU-Zoom finishes to the window", () => {
  assert.deepEqual(chain(854, 480, 3420, 1924, "nnedi3-ravu").shaders, ["CfL_Prediction", "nnedi3-nns64", "ravu-zoom-ar-r3"]);
  assert.deepEqual(chain(1280, 720, 3420, 1924, "nnedi3-ravu").shaders, ["CfL_Prediction", "nnedi3-nns64", "ravu-zoom-ar-r3"]);
  assert.deepEqual(chain(1280, 720, 2560, 1440, "nnedi3-ravu").shaders, ["CfL_Prediction", "nnedi3-nns64"]);
  assert.deepEqual(chain(1920, 1080, 3420, 1924, "nnedi3-ravu").shaders, ["CfL_Prediction", "ravu-zoom-ar-r3"]);
  assert.equal(chain(1920, 1080, 3420, 1924, "nnedi3-ravu").mpv.sharpen, 0);
});

test("nnedi3-ravu is selectable for both tiers; FSRCNNX is the low-res default, RAVU-Zoom the HD one", () => {
  assert.ok(planner.VALID_HD_SCALERS.includes("nnedi3-ravu") && planner.VALID_LOWRES_SCALERS.includes("nnedi3-ravu"));
  assert.deepEqual(chain(854, 480, 3420, 1924).shaders, ["CfL_Prediction", "FSRCNNX_x2_16"]);
  assert.deepEqual(chain(1920, 1080, 3420, 1924).shaders, ["CfL_Prediction", "ravu-zoom-ar-r3"]);
  assert.equal(chain(854, 480, 3420, 1924, "nnedi3-ravu").shortNames[1], "NNEDI3-64");
});

test("NNEDI3 chains keep mpv's final scaler on so its half-pixel offset is applied", () => {
  assert.equal(chain(640, 360, 1280, 720, "nnedi3-nns64").mpv["scaler-resizes-only"], "no");
  assert.equal(chain(854, 480, 3420, 1924, "nnedi3-ravu").mpv["scaler-resizes-only"], "no");
  // Overshooting 1080p drops NNEDI3 from nnedi3-ravu, and other chains leave mpv's default alone.
  assert.equal(chain(1920, 1080, 3420, 1924, "nnedi3-ravu").mpv["scaler-resizes-only"], "yes");
  assert.equal(chain(640, 360, 1280, 720, "FSRCNNX_x2_16").mpv["scaler-resizes-only"], "yes");
});

test("a cropped 720p film takes the HD chain; small and portrait sizes stay low-res", () => {
  assert.equal(chain(1280, 534, 2560, 1440).tier, "live-hd");
  for (const [w, h] of [[854, 480], [720, 576], [1024, 576], [480, 854], [576, 720], [576, 1024]]) {
    assert.equal(chain(w, h, 2560, 1440).tier, "live-lowres", `${w}x${h}`);
  }
});

// 9. VR tier guard: when mpv360.glsl is present in glsl-shaders, no prescaler and nothing else
test("VR bypass: mpv360.glsl in glsl-shaders suppresses all prescalers", () => {
  const plan = planner.planUpscaling({
    mode: "live-action",
    existingShaders: ["/Users/test/.config/mpv/shaders/mpv360.glsl"],
    video: { width: 640, height: 360, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.equal(plan.tier, "vr-bypass");
  assert.deepEqual(plan.shaders, []);
  assert.equal(plan.mpv, null, "VR bypass leaves every mpv option to the player");
});

// 10. Animation, Text, Downscale, Off modes
test("manual modes: animation, text, downscale, off", () => {
  const anim = planner.planUpscaling({
    mode: "animation",
    video: { width: 1280, height: 720, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.deepEqual(anim.shaders, ["CfL_Prediction", "ArtCNN_C4F16"]);

  const animLow = planner.planUpscaling({
    mode: "animation",
    video: { width: 640, height: 360, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.deepEqual(animLow.shaders, ["CfL_Prediction", "ArtCNN_C4F16"]);

  const text = planner.planUpscaling({
    mode: "text",
    video: { width: 1280, height: 720, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.deepEqual(text.shaders, ["CfL_Prediction", "CAS-scaled"]);

  const down = planner.planUpscaling({
    mode: "downscale",
    video: { width: 3840, height: 2160, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.deepEqual(down.shaders, ["CfL_Prediction", "SSimDownscaler"]);
  assert.equal(down.mpv.dscale, "mitchell");

  const off = planner.planUpscaling({
    mode: "off",
    video: { width: 640, height: 360, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.deepEqual(off.shaders, []);
  assert.equal(off.mpv, null, "off hands every mpv option back to the player");
});

// 11. HDR comes from the transfer function and primaries; a luminance peak alone does not prove it
test("SDR gamma with a signal peak above 1.2 is still classified SDR", () => {
  const sdr = planner.planUpscaling({
    mode: "live-action",
    video: {
      width: 1280,
      height: 720,
      viewportWidth: 2560,
      viewportHeight: 1440,
      pixelFormat: "yuv420p",
      gamma: "bt.1886",
      primaries: "bt.709",
      sigPeak: 1.5,
    },
  });
  assert.equal(sdr.meta.isHdr, false, "bt.1886 SDR content can carry a sig-peak above 1.0");
  assert.equal(planner.isHdrSource({ gamma: "bt.1886", sigPeak: 1.5 }), false);
  assert.equal(sdr.mpv.deband, "yes", "an 8-bit SDR source still gets deband");

  // The same peak on HDR transfer function or wide-gamut primaries does classify as HDR.
  assert.equal(planner.isHdrSource({ gamma: "bt.1886", primaries: "bt.2020", sigPeak: 1.5 }), true);
  assert.equal(planner.isHdrSource({ gamma: "pq", primaries: "bt.709", sigPeak: 1.0 }), true);
  assert.equal(planner.isHdrSource({ gamma: "bt.1886", primaries: "bt.2020", sigPeak: 1.0 }), false);
});

// 12. Step 5 groundwork: nothing listed as failing the HDR check is applied to HDR sources
test("no shader excluded for HDR reaches an HDR plan", () => {
  assert.ok(planner.HDR_EXCLUDED_SHADERS.includes("CAS-scaled"), "CAS darkens light text on HDR sources");
  for (const mode of planner.VALID_MODES) {
    const plan = planner.planUpscaling({
      mode,
      video: { width: 1920, height: 1080, viewportWidth: 2560, viewportHeight: 1440, hwPixelFormat: "p010", gamma: "pq", sigPeak: 10 },
    });
    assert.equal(plan.meta.isHdr, true);
    assert.equal(plan.meta.is8BitSdr, false);
    for (const excluded of planner.HDR_EXCLUDED_SHADERS) {
      assert.ok(!plan.shaders.includes(excluded), `${excluded} must not be applied to HDR in ${mode}`);
    }
    if (plan.mpv) assert.equal(plan.mpv.deband, "no", `HDR must not deband in ${mode}`);
  }
});

// 13. Nothing runs, and the player's own settings stay untouched, when the source already fills the window
test("standby on a source that fills the window leaves mpv options alone", () => {
  const plan = planner.planUpscaling({
    mode: "live-action",
    video: { width: 3840, height: 2160, viewportWidth: 2560, viewportHeight: 1440, pixelFormat: "yuv420p" },
  });
  assert.equal(plan.tier, "standby");
  assert.deepEqual(plan.shaders, []);
  assert.equal(plan.mpv, null);
});

// 14. Each expectation below was read from mpv's vo-passes on a 1280x720 clip in a 1600x960 window
test("shaders their own size condition skips are reported idle", () => {
  const idle = (video, options) =>
    Object.keys(planner.planUpscaling(Object.assign({ mode: "live-action", video }, options)).meta.idle);
  const video = { width: 1280, height: 720, viewportWidth: 1600, viewportHeight: 960 };
  assert.deepEqual(idle(video, {}), []);
  assert.deepEqual(idle(video, { hdScaler: "ravu-lite-ar-r4" }), ["RAVU-Lite", "SSimDownscaler"]);
  assert.deepEqual(idle(video, { hdScaler: "FSRCNNX_x2_16" }), []);
});

// 15. RAVU-Zoom's cost follows the output size and the frame rate
test("the default HD scaler is left out above the output pixel budget", () => {
  const shaders = (width, height, viewportWidth, viewportHeight, fps, hdScaler) => planner.planUpscaling({
    mode: "live-action", hdScaler, video: { width, height, viewportWidth, viewportHeight, fps },
  }).shaders;
  const full = ["CfL_Prediction", "ravu-zoom-ar-r3"];
  assert.deepEqual(shaders(1920, 1080, 5120, 2880, 24), full);
  assert.deepEqual(shaders(1920, 1080, 5120, 2880, 60), ["CfL_Prediction"]);
  assert.deepEqual(shaders(3840, 2160, 5120, 2880, 59.94), ["CfL_Prediction"]);
  assert.deepEqual(shaders(1920, 1080, 3420, 2224, 60), full, "the built-in panel, measured without drops");
  assert.deepEqual(shaders(1920, 1080, 5120, 2880, 0), ["CfL_Prediction"], "an unknown frame rate counts as 60");
  assert.deepEqual(shaders(1920, 1080, 3420, 2224, 0), full, "an unknown frame rate on the built-in panel");
  assert.deepEqual(shaders(1920, 1080, 5120, 2880, 60, "ravu-lite-ar-r4"), ["CfL_Prediction", "ravu-lite-ar-r4"]);
});

console.log(`\nALL ${passed} PLANNER TESTS PASSED!`);
