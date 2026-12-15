"use strict";

/**
 * Viewing-frustum maths shared by the view controller and the overlay.
 *
 * The view is `{yaw, pitch, fov}` in degrees, where `fov` is how wide the shot
 * is *across* the window. That is what mpv360's shader takes, and it is also
 * how people read a lens, so nothing has to be converted before it is used.
 * The vertical angle follows from the window's shape.
 *
 * Like `detect.js`, this module touches no `iina` API and is unit tested with
 * plain node.
 */

var DEG = 180 / Math.PI;
var RAD = Math.PI / 180;

// Beyond this a rectilinear projection stretches the edges into mush; below it
// there is nothing to see.
var MAX_FOV = 150;
var MIN_FOV = 15;

function clamp(value, lo, hi) {
  return value < lo ? lo : value > hi ? hi : value;
}

/** Fold an angle into [-180, 180). */
function wrap180(deg) {
  var x = ((deg + 180) % 360 + 360) % 360;
  return x - 180;
}

/** The vertical angle covered by a horizontal one, for a window of `aspect`. */
function verticalFov(fov, aspect) {
  return 2 * Math.atan(Math.tan(clamp(fov, 1, 179) / 2 * RAD) / aspect) * DEG;
}

/** Inverse of {@link verticalFov}: the horizontal angle that covers `vFov`. */
function horizontalFov(vFov, aspect) {
  return 2 * Math.atan(Math.tan(clamp(vFov, 1, 179) / 2 * RAD) * aspect) * DEG;
}

/**
 * Widest view that still fits inside what the source actually covers, so
 * zooming out can never reveal the void outside a 180° hemisphere.
 */
function maxFov(source, aspect) {
  var limits = [
    MAX_FOV,
    Math.min(source.inHFov, 170),
    horizontalFov(Math.min(source.inVFov, 170), aspect),
  ];
  return clamp(Math.min.apply(null, limits), MIN_FOV, MAX_FOV);
}

/**
 * Constrain a view so it always looks at real pixels: yaw wraps freely on a
 * full sphere but is fenced in on a hemisphere, and pitch never tips past the
 * poles.
 */
function clampView(view, source, aspect) {
  var fov = clamp(view.fov, MIN_FOV, maxFov(source, aspect));
  var vFov = verticalFov(fov, aspect);

  var yaw;
  if (source.inHFov >= 359) {
    yaw = wrap180(view.yaw);
  } else {
    var yawLimit = Math.max(0, (source.inHFov - fov) / 2);
    yaw = clamp(view.yaw, -yawLimit, yawLimit);
  }

  var pitchLimit = Math.max(0, (source.inVFov - vFov) / 2);
  var pitch = clamp(view.pitch, -pitchLimit, pitchLimit);

  return { yaw: yaw, pitch: pitch, fov: fov };
}

/**
 * Translate a mouse drag into a view change, so the image tracks the cursor:
 * dragging right swings the view left, dragging down tips it up.
 *
 * @param {object} view current view
 * @param {object} drag `{dx, dy, width, height}` in surface pixels
 * @param {number} sensitivity multiplier, 1 means 1:1 with the cursor
 */
function applyDrag(view, drag, sensitivity, aspect) {
  var scale = sensitivity == null ? 1 : sensitivity;
  // The overlay is the only source of these, and one message with no extent in it would divide the
  // whole view into NaN, which every later frame inherits.
  var width = Number(drag && drag.width);
  var height = Number(drag && drag.height);
  if (!isFinite(width) || !isFinite(height) || width <= 0 || height <= 0) return view;
  var dx = Number(drag.dx);
  var dy = Number(drag.dy);
  if (!isFinite(dx)) dx = 0;
  if (!isFinite(dy)) dy = 0;
  var ratio = aspect || width / height;
  return {
    yaw: view.yaw - (dx / width) * view.fov * scale,
    pitch: view.pitch + (dy / height) * verticalFov(view.fov, ratio) * scale,
    fov: view.fov,
  };
}

/**
 * Zoom by a number of notches. Multiplicative so each notch feels the same
 * whether you are wide open or zoomed right in.
 */
function applyZoom(view, notches) {
  var n = Number(notches);
  if (!isFinite(n) || n === 0) return view;
  return {
    yaw: view.yaw,
    pitch: view.pitch,
    fov: clamp(view.fov * Math.pow(1.1, n), MIN_FOV, MAX_FOV),
  };
}

/**
 * Pan by a step expressed as a fraction of the visible field, so a keypress
 * moves the same *apparent* distance no matter the zoom level.
 */
function applyPanStep(view, dxDeg, dyDeg) {
  return { yaw: view.yaw + dxDeg, pitch: view.pitch + dyDeg, fov: view.fov };
}

module.exports = {
  clamp: clamp,
  wrap180: wrap180,
  verticalFov: verticalFov,
  horizontalFov: horizontalFov,
  maxFov: maxFov,
  clampView: clampView,
  applyDrag: applyDrag,
  applyZoom: applyZoom,
  applyPanStep: applyPanStep,
  MIN_FOV: MIN_FOV,
  MAX_FOV: MAX_FOV,
};
