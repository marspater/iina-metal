"use strict";

/**
 * The `glsl-shader-opts` value that points mpv360's shader at a view.
 *
 * One string holds every parameter, so a view change is a single property
 * change rather than a run of commands that can half-apply. Angles go in as
 * radians, which is what the shader's `//!PARAM` blocks declare, and the
 * parameters are namespaced with the shader's own name so any other shader's
 * options in the same list are left alone.
 *
 * Pure string building, no `iina` API use, unit tested with plain node.
 */

var SCOPE = "mpv360";

var RAD = Math.PI / 180;

function rad(degrees) {
  return degrees * RAD;
}

function fixed(radians) {
  return radians.toFixed(6);
}

/**
 * @param {object} view `{yaw, pitch, fov}` in degrees, fov horizontal
 * @param {object} plan `{input_projection, eye, fisheye_fov}` from `presets.plan`
 * @param {number} sampling the shader's integer for the sampling mode
 */
function build(view, plan, sampling) {
  return [
    SCOPE + "/fov=" + fixed(rad(view.fov)),
    SCOPE + "/yaw=" + fixed(rad(view.yaw)),
    SCOPE + "/pitch=" + fixed(rad(view.pitch)),
    SCOPE + "/roll=0.000000",
    SCOPE + "/input_projection=" + plan.input_projection,
    SCOPE + "/eye=" + plan.eye,
    // Only the fisheye projections read it; the shader's default is 180°.
    SCOPE + "/fisheye_fov=" + fixed(rad(plan.fisheye_fov || 180)),
    SCOPE + "/sampling=" + sampling,
  ].join(",");
}

module.exports = {
  SCOPE: SCOPE,
  rad: rad,
  build: build,
};
