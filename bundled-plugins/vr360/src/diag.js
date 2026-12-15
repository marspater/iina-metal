"use strict";

/**
 * Tracing for view-state bugs. Off by default; flip `ENABLED` to switch it on.
 *
 * The plugin's own console is not readable from a shell, so everything here
 * goes through mpv's `print-text`, which lands next to mpv's own internals in
 * the log set by `log-file`.
 */

var mpv = iina.mpv;

var ENABLED = false;

var t0 = Date.now();
var started = false;

function start() {
  if (!ENABLED || started) return;
  started = true;
  try {
    mpv.set("log-file", iina.utils.resolvePath("@tmp/vr360-mpv.log"));
  } catch (e) {
    // Nothing else to try; the print-text lines will simply go nowhere.
  }
  log("diag-start", "");
}

function log(tag, detail) {
  if (!ENABLED) return;
  try {
    mpv.command("print-text", [
      "VR360-DIAG " + (Date.now() - t0) + " " + tag + (detail ? " " + detail : ""),
    ]);
  } catch (e) {
    // Ignore; tracing must never break playback.
  }
}

/** A view as one compact line. */
function v(view) {
  if (!view) return "null";
  return "y" + Math.round(view.yaw * 10) / 10 + "/p" + Math.round(view.pitch * 10) / 10 +
    "/f" + Math.round(view.fov * 10) / 10;
}

module.exports = {
  ENABLED: ENABLED,
  start: start,
  log: log,
  v: v,
};
