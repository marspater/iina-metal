"use strict";

/**
 * Pure shader-chain planner for Video Upscaler.
 *
 * Zero `iina` API usage so every mode, resolution tier, bit-depth / HDR rule,
 * overshoot check, VR guard, and playlist transition is unit-tested in plain Node.
 */

// `runsAbove` is the output/source ratio a shader's own `//!WHEN` line asks for: below it the file is in
// mpv's list and does nothing. Checked
// against mpv's vo-passes.
const SHADER_FILES = {
  "ravu-zoom-ar-r3": {
    file: "ravu-zoom-ar-r3.hook",
    shortName: "RAVU-Zoom",
    runsAbove: 1,
    scaleFactor: "window", // scales straight to OUTPUT.w x OUTPUT.h
  },
  "ravu-lite-ar-r4": {
    file: "ravu-lite-ar-r4.hook",
    shortName: "RAVU-Lite",
    runsAbove: 1.415,
    scaleFactor: 2,
  },
  "nnedi3-nns64": {
    file: "nnedi3-nns64-win8x4.hook",
    shortName: "NNEDI3-64",
    runsAbove: 1.415,
    scaleFactor: 2,
  },
  "FSRCNNX_x2_16": {
    file: "FSRCNNX_x2_16-0-4-1.glsl",
    shortName: "FSRCNNX-16",
    runsAbove: 1.1,
    scaleFactor: 2,
  },
  "CfL_Prediction": {
    file: "CfL_Prediction.glsl",
    shortName: "CfL Chroma",
    scaleFactor: 1,
  },
  "SSimDownscaler": {
    file: "SSimDownscaler.glsl",
    shortName: "SSimDownscaler",
    onlyShrinks: true,
    scaleFactor: 1,
  },
  "ArtCNN_C4F16": {
    file: "ArtCNN_C4F16.glsl",
    shortName: "ArtCNN",
    runsAbove: 1.3,
    scaleFactor: 2,
  },
  "Anime4K_Upscale_VL": {
    file: "Anime4K_Upscale_VL.glsl",
    shortName: "Anime4K-VL",
    scaleFactor: 2,
  },
  "Anime4K_Restore_VL": {
    file: "Anime4K_Restore_VL.glsl",
    shortName: "Anime4K-Restore",
    scaleFactor: 1,
  },
  "CAS-scaled": {
    file: "CAS-scaled.glsl",
    shortName: "CAS",
    scaleFactor: 2,
  },
  "KrigBilateral": {
    file: "KrigBilateral.glsl",
    shortName: "KrigBilateral",
    scaleFactor: 1,
  },
  "SSimSuperRes": {
    file: "SSimSuperRes.glsl",
    shortName: "SSimSuperRes",
    scaleFactor: 1,
  },
  "AdaptiveSharpen": {
    file: "AdaptiveSharpen.glsl",
    shortName: "AdaptiveSharpen",
    scaleFactor: 1,
  },
  "FSR": {
    file: "FSR.glsl",
    shortName: "FSR",
    scaleFactor: 2,
  },
};

// Single constant table of scaler choices per mode.
const MODE_SCALERS = {
  liveActionHd: "ravu-zoom-ar-r3",
  liveActionLowRes: "FSRCNNX_x2_16",
  animation: ["ArtCNN_C4F16"],
  text: ["CAS-scaled"],
  downscale: ["SSimDownscaler"],
};

// Measured on an M5 (docs/UPSCALER-MEASUREMENTS.md): FSRCNNX scored best everywhere, but dropped over
// half the frames of 1080p60 in a full-screen window, so HD keeps RAVU-Zoom and low-res takes FSRCNNX.

// RAVU-Zoom draws every output pixel, so its cost follows the window and the frame rate. It kept up with
// 3420x1924 at 60 fps (395 million a second); 5K at 60 fps is 885 million.
// shortcut: placed between those two, not measured on a 5K display; move it once somebody has.
const MAX_OUTPUT_PIXELS_PER_SECOND = 600e6;
// Until the frame rate is known, a scaler that could be too slow is left out.
const ASSUMED_FPS = 60;

// Shaders that failed the HDR luminance check are listed here and dropped for HDR sources only.
// CAS darkened light text on black by 12 to 20% (docs/UPSCALER-MEASUREMENTS.md). The other shaders are
// still to be checked against the 2% luminance target.
const HDR_EXCLUDED_SHADERS = ["CAS-scaled"];

const VALID_MODES = ["live-action", "animation", "text", "downscale", "off"];
// "nnedi3-ravu" names a chain (NNEDI3 doubling, then RAVU-Zoom to the window), not a file, so it has
// no SHADER_FILES entry.
const VALID_HD_SCALERS = ["ravu-zoom-ar-r3", "FSRCNNX_x2_16", "ravu-lite-ar-r4", "nnedi3-ravu"];
const VALID_LOWRES_SCALERS = ["FSRCNNX_x2_16", "nnedi3-nns64", "ravu-zoom-ar-r3", "nnedi3-ravu"];

// Live-action modes must never append any sharpening or anime shader.
const FORBIDDEN_LIVE_ACTION_SHADERS = [
  "AdaptiveSharpen",
  "FSR",
  "CAS-scaled",
  "SSimSuperRes",
  "Anime4K_Upscale_VL",
  "Anime4K_Restore_VL",
  "ArtCNN_C4F16",
];

const HDR_GAMMAS = ["pq", "hlg", "st2084", "arib-std-b67"];
const WIDE_GAMUT_PRIMARIES = ["bt.2020", "bt.2100"];

function isHdrSource(video) {
  if (!video) return false;
  if (video.isHdr === true) return true;
  const gamma = String(video.gamma || "").toLowerCase();
  if (HDR_GAMMAS.includes(gamma)) return true;
  const primaries = String(video.primaries || "").toLowerCase();
  if (!WIDE_GAMUT_PRIMARIES.includes(primaries)) return false;
  // sig-peak is a luminance signal, and SDR content can carry a peak above 1.0 too, so it only
  // corroborates wide-gamut primaries; on its own it never makes a source HDR.
  const sigPeak = Number(video.sigPeak);
  return Number.isFinite(sigPeak) && sigPeak > 1.2;
}

function detectBitDepth(video) {
  if (!video) return 8;
  if (Number.isFinite(video.bitDepth) && video.bitDepth > 0) {
    return Math.round(video.bitDepth);
  }
  // Under macOS VideoToolbox, pixelFormat is "videotoolbox" while hwPixelFormat holds "nv12" (8-bit) or "p010" (10-bit).
  const fmt = String(video.hwPixelFormat || video.pixelFormat || "").toLowerCase();
  if (!fmt || fmt === "videotoolbox" || /^(nv12|nv21|nv16|nv24|yuvj?4[24][024]p|uyvy422|bgra|rgba|rgb24|bgr24|gray)$/.test(fmt)) {
    return 8;
  }
  if (/(p016|p216|p416|16le|16be|f16|float)/.test(fmt)) return 16;
  if (/(p012|p212|p412|12le|12be|12bit)/.test(fmt)) return 12;
  if (/(p010|p210|p410|10le|10be|10bit|x2rgb10|rgb10|gbrp10)/.test(fmt)) return 10;
  // Native-endian formats may carry no le/be suffix (yuv420p10), so read the trailing depth too.
  const depth = fmt.match(/(9|10|12|14|16)(le|be)?$/);
  return depth ? Number(depth[1]) : 8;
}

function is8BitSdr(video) {
  if (!video) return false;
  return detectBitDepth(video) <= 8 && !isHdrSource(video);
}

function hasMpv360(existingShaders) {
  if (!Array.isArray(existingShaders)) return false;
  return existingShaders.some((entry) => /(^|[\\/])mpv360\.glsl$/i.test(String(entry || "").trim()));
}

function overshootsWindow(videoWidth, videoHeight, viewportWidth, viewportHeight, scaleFactor) {
  if (scaleFactor !== 2) return false;
  return videoWidth * 2 > viewportWidth + 1 || videoHeight * 2 > viewportHeight + 1;
}

/** The shaders of a chain that their own size condition skips, as { shortName: why }. */
function idleShaders(shaders, ratio) {
  const idle = {};
  if (!(ratio > 0)) return idle;
  // The downscaler compares the window with the picture a 2x shader before it left.
  let remaining = ratio;
  for (const key of shaders) {
    const { shortName, scaleFactor, runsAbove, onlyShrinks } = SHADER_FILES[key];
    if (runsAbove && ratio <= runsAbove) idle[shortName] = `idle below ${runsAbove.toFixed(2)}×`;
    else if (onlyShrinks && remaining >= 1) idle[shortName] = "idle, nothing to shrink";
    else if (scaleFactor === 2) remaining /= 2;
  }
  return idle;
}

/** Names as shown to the user: a shader that is attached but skipped says so. */
function describeChain(names, meta) {
  const idle = (meta && meta.idle) || {};
  return names.map((name) => (idle[name] ? `${name} (${idle[name]})` : name)).join(" + ");
}

/**
 * Compute the exact shader list and mpv properties for the current frame & mode.
 *
 * @param {object} input
 * @param {string} input.mode               "live-action" | "animation" | "text" | "downscale" | "off"
 * @param {boolean} [input.bypassCompare]   Instant A/B original comparison
 * @param {boolean} [input.autoOnlyWhenNeeded=true]
 * @param {string} [input.hdScaler]         Override for 720p-1080p live-action luma scaler
 * @param {string} [input.lowResScaler]     Override for small (short side <=576, long side <=1024) live-action luma scaler
 * @param {string[]} [input.existingShaders] Current mpv glsl-shaders list
 * @param {object|null} input.video         { width, height, viewportWidth, viewportHeight, pixelFormat, hwPixelFormat, bitDepth, gamma, primaries, sigPeak, isHdr, fps }
 */
function planUpscaling(input) {
  const mode = VALID_MODES.includes(input.mode) ? input.mode : "live-action";
  const autoOnlyWhenNeeded = input.autoOnlyWhenNeeded !== false;
  const video = input.video || null;

  const baseMpv = {
    scale: "spline36",
    cscale: "spline36",
    "scale-antiring": 0.0,
    "cscale-antiring": 0.0,
    dscale: "hermite",
    "dscale-antiring": 0.0,
    "correct-downscaling": "yes",
    "linear-downscaling": "yes",
    "sigmoid-upscaling": "yes",
    dither: "fruit",
    "dither-depth": "auto",
    "temporal-dither": "yes",
    sharpen: 0,
    deband: "no",
    "scaler-resizes-only": "yes",
  };

  // VR guard: when mpv360.glsl is present in glsl-shaders, append no prescaler and nothing else.
  if (hasMpv360(input.existingShaders)) {
    return {
      tier: "vr-bypass",
      mode,
      shaders: [],
      shaderFiles: [],
      shortNames: [],
      mpv: null,
      meta: { isHdr: isHdrSource(video), bitDepth: detectBitDepth(video), is8BitSdr: is8BitSdr(video), scale: null },
    };
  }

  if (mode === "off") {
    return {
      tier: "off",
      mode,
      shaders: [],
      shaderFiles: [],
      shortNames: [],
      mpv: null,
      meta: { isHdr: isHdrSource(video), bitDepth: detectBitDepth(video), is8BitSdr: is8BitSdr(video), scale: null },
    };
  }

  // After VR and Off: with no chain of ours there is nothing to compare.
  if (input.bypassCompare) {
    return {
      tier: "compare",
      mode,
      shaders: [],
      shaderFiles: [],
      shortNames: [],
      mpv: null,
      meta: { isHdr: isHdrSource(video), bitDepth: detectBitDepth(video), is8BitSdr: is8BitSdr(video), scale: null },
    };
  }

  const vw = video ? Number(video.width) || 0 : 0;
  const vh = video ? Number(video.height) || 0 : 0;
  const ow = video ? Number(video.viewportWidth) || 0 : 0;
  const oh = video ? Number(video.viewportHeight) || 0 : 0;
  const hasDims = vw > 0 && vh > 0 && ow > 0 && oh > 0;
  const scale = hasDims ? Math.round(Math.min(ow / vw, oh / vh) * 100) / 100 : null;
  const needsUpscale = hasDims ? Math.min(ow / vw, oh / vh) > 1.03 : !autoOnlyWhenNeeded;
  const isLowRes = hasDims ? Math.min(vw, vh) <= 576 && Math.max(vw, vh) <= 1024 : false;
  const isHdr = isHdrSource(video);
  const bitDepth = detectBitDepth(video);
  const allowDeband = is8BitSdr(video);

  const shaders = [];
  const mpvOpts = Object.assign({}, baseMpv);
  let tier = "standby";

  if (mode === "downscale") {
    tier = "downscale";
    shaders.push("CfL_Prediction", ...MODE_SCALERS.downscale);
    mpvOpts.dscale = "mitchell";
    mpvOpts["dscale-antiring"] = 0.6;
    mpvOpts["linear-downscaling"] = "no";
  } else if (mode === "live-action") {
    if (!hasDims || (autoOnlyWhenNeeded && !needsUpscale)) {
      tier = "standby";
    } else {
      tier = isLowRes ? "live-lowres" : "live-hd";
      const hdKey = VALID_HD_SCALERS.includes(input.hdScaler)
        ? input.hdScaler
        : MODE_SCALERS.liveActionHd;
      const lowKey = VALID_LOWRES_SCALERS.includes(input.lowResScaler)
        ? input.lowResScaler
        : MODE_SCALERS.liveActionLowRes;
      const lumaKey = isLowRes ? lowKey : hdKey;
      // CfL first: after a luma prescaler it would shrink the enlarged luma back down, which cost up
      // to a fifth of the frame time and scored no better.
      shaders.push("CfL_Prediction");
      if (lumaKey === "nnedi3-ravu") {
        const doubles = !overshootsWindow(vw, vh, ow, oh, 2);
        if (doubles) shaders.push("nnedi3-nns64");
        if (!doubles || scale / 2 > 1.03) shaders.push("ravu-zoom-ar-r3");
      } else {
        const lumaInfo = SHADER_FILES[lumaKey];
        const fit = Math.min(ow / vw, oh / vh);
        const outputRate = vw * vh * fit * fit * (Number(video.fps) || ASSUMED_FPS);

        // Only the default gives way: a scaler the user chose stays.
        const isDefault = !isLowRes && lumaKey === MODE_SCALERS.liveActionHd;
        if (!isDefault || outputRate <= MAX_OUTPUT_PIXELS_PER_SECOND) shaders.push(lumaKey);

        // If a 2x prescaler overshoots the window (e.g. 1080p -> 2160p on a 2560x1440 Retina screen),
        // append SSimDownscaler with mitchell dscale to cleanly bring it back down to exact window pixels.
        if (hasDims && overshootsWindow(vw, vh, ow, oh, lumaInfo.scaleFactor)) {
          shaders.push("SSimDownscaler");
          mpvOpts.dscale = "mitchell";
          mpvOpts["dscale-antiring"] = 0.6;
          mpvOpts["linear-downscaling"] = "no";
        }
      }

      // NNEDI3's output sits half a pixel off and says so; mpv applies that only in the final
      // scaler, which it skips at an exact 2x unless told not to.
      if (shaders.includes("nnedi3-nns64")) mpvOpts["scaler-resizes-only"] = "no";

      mpvOpts.scale = "ewa_lanczossharp";
      mpvOpts.cscale = "ewa_lanczossharp";
      mpvOpts["scale-antiring"] = 0.65;
      mpvOpts["cscale-antiring"] = 0.7;
      mpvOpts.sharpen = 0;

      if (allowDeband) {
        mpvOpts.deband = "yes";
        mpvOpts["deband-iterations"] = 1;
        mpvOpts["deband-threshold"] = isLowRes ? 32 : 24;
        mpvOpts["deband-range"] = 16;
        mpvOpts["deband-grain"] = isLowRes ? 12 : 8;
      }
    }
  } else if (mode === "animation") {
    if (autoOnlyWhenNeeded && hasDims && !needsUpscale) {
      tier = "standby";
    } else {
      tier = "animation";
      shaders.push("CfL_Prediction", ...MODE_SCALERS.animation);
      if (hasDims && overshootsWindow(vw, vh, ow, oh, 2)) {
        shaders.push("SSimDownscaler");
        mpvOpts.dscale = "mitchell";
        mpvOpts["linear-downscaling"] = "no";
      }
      mpvOpts.scale = "ewa_lanczossharp";
      mpvOpts.cscale = "ewa_lanczossharp";
      if (allowDeband) {
        mpvOpts.deband = "yes";
        mpvOpts["deband-iterations"] = 1;
        mpvOpts["deband-threshold"] = 32;
        mpvOpts["deband-range"] = 16;
        mpvOpts["deband-grain"] = 8;
      }
    }
  } else if (mode === "text") {
    if (autoOnlyWhenNeeded && hasDims && !needsUpscale) {
      tier = "standby";
    } else {
      tier = "text";
      shaders.push("CfL_Prediction", ...MODE_SCALERS.text);
      mpvOpts.scale = "ewa_lanczossharp";
      mpvOpts.cscale = "ewa_lanczossharp";
    }
  }

  if (isHdr) {
    for (let i = shaders.length - 1; i >= 0; i--) {
      if (HDR_EXCLUDED_SHADERS.includes(shaders[i])) shaders.splice(i, 1);
    }
  }

  return {
    tier,
    mode,
    shaders,
    shaderFiles: shaders.map((k) => SHADER_FILES[k].file),
    shortNames: shaders.map((k) => SHADER_FILES[k].shortName),
    mpv: tier === "standby" ? null : mpvOpts,
    meta: {
      isHdr,
      bitDepth,
      is8BitSdr: allowDeband,
      isLowRes,
      needsUpscale,
      scale,
      idle: idleShaders(shaders, hasDims ? Math.min(ow / vw, oh / vh) : 0),
    },
  };
}

module.exports = {
  SHADER_FILES,
  MODE_SCALERS,
  HDR_EXCLUDED_SHADERS,
  VALID_MODES,
  VALID_HD_SCALERS,
  VALID_LOWRES_SCALERS,
  FORBIDDEN_LIVE_ACTION_SHADERS,
  isHdrSource,
  detectBitDepth,
  is8BitSdr,
  hasMpv360,
  describeChain,
  planUpscaling,
};
