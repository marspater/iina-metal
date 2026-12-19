"use strict";

/**
 * The VR state for one player window: the detected source, the user's
 * overrides, the current view, and the two mpv properties that realise them.
 *
 * Reprojection happens in mpv360's shader on the GPU, so turning VR on is one
 * entry in `glsl-shaders` and moving the view is one entry in
 * `glsl-shader-opts`. Both lists are plain mpv properties that survive the
 * filter-graph rebuilds which used to throw the view away, and a pan step costs
 * no more than changing a uniform.
 */

// All requires must happen while the module is being evaluated -- IINA's
// `require` polyfill traps if it is called later, from a callback.
var detect = require("./detect.js");
var diag = require("./diag.js");
var geometry = require("./geometry.js");
var params = require("./params.js");
var presets = require("./presets.js");
var shader = require("./shader.js");

var console = iina.console;
var file = iina.file;
var mpv = iina.mpv;
var utils = iina.utils;

var state = {
  enabled: false,
  attached: false,
  detected: null,
  overrides: { layout: "auto", projection: "auto", eye: "left" },
  view: { yaw: 0, pitch: 0, fov: 105 },
  // The render target's shape, which turns a horizontal field of view into a
  // vertical one. The shader stretches the image to the surface, so this is the
  // surface's aspect, not the video's.
  aspect: 16 / 9,
  sampling: "lanczos",
  plan: null,
};

var changeHandlers = [];
var errorHandlers = [];

// The absolute path mpv was given, and the exact parameter string last added.
var shaderPath = null;
var lastParams = null;

// ---------------------------------------------------------------------------
// Source resolution
// ---------------------------------------------------------------------------

/** Detection result with the user's menu overrides layered on top. */
function source(overrides) {
  overrides = overrides || state.overrides;
  if (!state.detected) return null;
  var s = {
    layout: state.detected.layout,
    swapEyes: state.detected.swapEyes,
    projection: state.detected.projection,
    inHFov: state.detected.inHFov,
    inVFov: state.detected.inVFov,
  };

  var layout = presets.byId(presets.LAYOUTS, overrides.layout);
  if (layout && layout.layout) {
    s.layout = layout.layout;
    s.swapEyes = layout.swapEyes;
  }

  var projection = presets.byId(presets.PROJECTIONS, overrides.projection);
  if (projection && projection.projection) {
    s.projection = projection.projection;
    s.inHFov = projection.hFov;
    s.inVFov = projection.vFov;
  }

  return s;
}

/** Whether the shader could show this video with one override changed. */
function canShow(key, value) {
  var overrides = Object.assign({}, state.overrides);
  overrides[key] = value;
  return presets.plan(source(overrides), overrides.eye).supported;
}

function describe() {
  var s = source();
  if (!s) return "no video";
  var text = detect.summarize(s.layout, s.projection, s.inHFov);
  if (s.layout !== "mono") {
    text += ", " + state.overrides.eye + " eye";
  }
  return text;
}

// ---------------------------------------------------------------------------
// The shader file
// ---------------------------------------------------------------------------

/**
 * mpv takes shader *paths*, and a plugin cannot see its own bundle, so the
 * vendored copy is carried in `shader.js` and written into the plugin's data
 * folder. That folder is inside the plugin sandbox, so it needs no extra
 * permission, and it is not a fixed user path: the plugin API resolves it.
 */
function ensureShaderFile() {
  if (shaderPath !== null) return shaderPath;

  var candidates = ["@data/mpv360.glsl", "@tmp/mpv360.glsl"];
  var lastError = null;
  for (var i = 0; i < candidates.length; i++) {
    try {
      var path = utils.resolvePath(candidates[i]);
      var current = null;
      try {
        current = file.read(path);
      } catch (e) {
        current = null;
      }
      if (current !== shader.text) file.write(path, shader.text);
      shaderPath = path;
      diag.log("shader", path);
      return shaderPath;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("no writable location");
}

// ---------------------------------------------------------------------------
// mpv plumbing
// ---------------------------------------------------------------------------

function isAttached() {
  try {
    var list = mpv.getNative("glsl-shaders");
    return String(list == null ? "" : list).indexOf("mpv360.glsl") >= 0;
  } catch (e) {
    // Property unreadable; fall back to assuming it worked.
    return true;
  }
}

function attach() {
  var path;
  try {
    path = ensureShaderFile();
  } catch (e) {
    console.error("VR360: cannot write the shader: " + e);
    return false;
  }
  if (isAttached()) {
    state.attached = true;
    return true;
  }
  mpv.command("change-list", ["glsl-shaders", "append", path]);
  state.attached = isAttached();
  if (!state.attached) console.error("VR360: mpv did not accept the shader at " + path);
  return state.attached;
}

function detach() {
  if (!state.attached) return;
  try {
    mpv.command("change-list", ["glsl-shaders", "remove", ensureShaderFile()]);
  } catch (e) {
    console.error("VR360: cannot detach the shader: " + e);
  }
  state.attached = isAttached();
  if (!state.attached) lastParams = null;
}

/** The full parameter string for the current view and plan. */
function currentParams() {
  return params.build(state.view, state.plan, presets.SAMPLING[state.sampling]);
}

/**
 * Hand the current view to the shader.
 *
 * mpv re-reads the whole `glsl-shader-opts` list when it rebuilds its passes,
 * which it does on this change, and the values are absolute rather than
 * incremental -- so the last entry wins and nothing has to be re-applied after
 * a seek or a format change.
 */
function push() {
  if (!state.attached || !state.plan || !state.plan.supported) return;
  var value = currentParams();
  if (value === lastParams) return;
  try {
    mpv.command("change-list", ["glsl-shader-opts", "add", value]);
  } catch (e) {
    console.error("VR360: cannot set the shader parameters: " + e);
    return;
  }
  lastParams = value;
}

function notify() {
  for (var i = 0; i < changeHandlers.length; i++) {
    try {
      changeHandlers[i](state);
    } catch (e) {
      console.error("VR360 change handler failed: " + e);
    }
  }
}

function fail(message) {
  for (var i = 0; i < errorHandlers.length; i++) {
    try {
      errorHandlers[i](message);
    } catch (e) {
      console.error("VR360 error handler failed: " + e);
    }
  }
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

function onChange(handler) {
  changeHandlers.push(handler);
}

function onError(handler) {
  errorHandlers.push(handler);
}

function setDetected(detected) {
  state.detected = detected;
  state.overrides.layout = "auto";
  state.overrides.projection = "auto";
}

function setSampling(name) {
  if (!presets.SAMPLING.hasOwnProperty(name) || state.sampling === name) return;
  state.sampling = name;
  push();
}

function setAspect(aspect) {
  if (!(aspect > 0) || Math.abs(aspect - state.aspect) < 0.001) return;
  state.aspect = aspect;
  var src = source();
  if (src && state.enabled) {
    state.view = geometry.clampView(state.view, src, state.aspect);
    push();
  }
}

function setOverride(key, value) {
  if (state.overrides[key] === value) return;
  state.overrides[key] = value;
  var src = source();
  state.plan = src ? presets.plan(src, state.overrides.eye) : null;

  // A layout mpv360 cannot project has no picture to show, so say so rather
  // than leave whatever the shader last rendered on screen.
  if (state.plan && !state.plan.supported) {
    if (state.enabled) {
      disable();
      fail("VR360: " + state.plan.reason);
    }
    notify();
    return;
  }

  if (src) state.view = geometry.clampView(state.view, src, state.aspect);
  if (state.enabled) push();
  notify();
}

/** Move the view. `next` is a full `{yaw, pitch, fov}`; it gets clamped here. */
function setView(next) {
  var src = source();
  if (!src) return;
  var clamped = geometry.clampView(next, src, state.aspect);
  if (
    clamped.yaw === state.view.yaw &&
    clamped.pitch === state.view.pitch &&
    clamped.fov === state.view.fov
  ) {
    return;
  }
  state.view = clamped;
  push();
  notify();
}

function resetView(defaultFov) {
  setView({ yaw: 0, pitch: 0, fov: defaultFov || 105 });
}

function enable(defaultFov) {
  var src = source();
  if (state.enabled || !src) return false;

  state.plan = presets.plan(src, state.overrides.eye);
  if (!state.plan.supported) {
    fail("VR360: " + state.plan.reason);
    return false;
  }
  state.view = geometry.clampView(
    { yaw: 0, pitch: 0, fov: defaultFov || 105 },
    src,
    state.aspect
  );
  state.enabled = true;
  if (!attach()) {
    state.enabled = false;
    return false;
  }
  push();
  notify();
  return true;
}

function disable() {
  if (!state.enabled) return false;
  state.enabled = false;
  detach();
  notify();
  return true;
}

/** Drop the shader without touching `enabled`, e.g. when a file unloads. */
function teardown() {
  detach();
  state.enabled = false;
  state.detected = null;
  state.plan = null;
}

module.exports = {
  state: state,
  source: source,
  canShow: canShow,
  describe: describe,
  onChange: onChange,
  onError: onError,
  setDetected: setDetected,
  setOverride: setOverride,
  setAspect: setAspect,
  setSampling: setSampling,
  setView: setView,
  resetView: resetView,
  enable: enable,
  disable: disable,
  teardown: teardown,
  push: push,
};
