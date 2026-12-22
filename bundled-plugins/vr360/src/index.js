"use strict";

/**
 * VR360 — watch 3D VR video flat.
 *
 * Wiring layer: detects the source when a file loads, exposes the controls
 * (menu, keyboard, overlay drag surface), and hands everything to `session`,
 * which owns the state and the mpv shader properties.
 */

var detect = require("./detect.js");
var diag = require("./diag.js");
var geometry = require("./geometry.js");
var presets = require("./presets.js");
var session = require("./session.js");

var core = iina.core;
var console = iina.console;
var event = iina.event;
var input = iina.input;
var menu = iina.menu;
var mpv = iina.mpv;
var overlay = iina.overlay;
var preferences = iina.preferences;

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

var DEFAULTS = {
  autoEnable: true,
  aggressiveDetection: false,
  dragToPan: true,
  showHud: true,
  invertDrag: false,
  // Horizontal, because that is how people think about field of view. 105°
  // across shows a bit over half of what a 180° source holds, which is roughly
  // what a headset shows you.
  fieldOfView: 105,
  sampling: "lanczos",
  dragSensitivity: 1,
  keyStep: 35, // per cent of the visible field per second
  eye: "left",
  bottomSafeArea: 120,
  topSafeArea: 56,
};

function pref(key) {
  var value = preferences.get(key);
  return value === undefined || value === null || value === "" ? DEFAULTS[key] : value;
}

function prefNumber(key) {
  var n = Number(pref(key));
  return isFinite(n) ? n : Number(DEFAULTS[key]);
}

function prefBool(key) {
  var value = pref(key);
  return value === true || value === "true" || value === 1;
}

/**
 * Remember which eye to show. IINA only writes a plugin's preferences to disk
 * when its settings page closes, so anything set from code has to ask for that
 * explicitly or it is forgotten when the player quits.
 */
function rememberEye(eye) {
  preferences.set("eye", eye);
  preferences.sync();
}

// ---------------------------------------------------------------------------
// The render target's shape
// ---------------------------------------------------------------------------

/*
 * The shader stretches the projection over the whole video area, so a view's
 * vertical angle follows from that area's shape rather than from the file's.
 * Resizing the window therefore reshapes the shot, and the view has to be
 * re-clamped or a 180° source can end up showing its void at the edges.
 */
function applyAspect() {
  var aspect = 0;
  try {
    var osd = mpv.getNative("osd-dimensions");
    if (osd && osd.w > 0 && osd.h > 0) aspect = osd.w / osd.h;
  } catch (e) {
    // No window yet; the previous shape stands.
  }
  if (aspect > 0) session.setAspect(aspect);
}

var aspectTimer = null;

function scheduleAspect() {
  if (windowClosed || aspectTimer !== null) return;
  aspectTimer = setTimeout(function () {
    aspectTimer = null;
    if (windowClosed) return;
    applyAspect();
  }, 150);
}

/*
 * VR shows the whole window. A source packed as two eyes is twice as wide as
 * the picture it describes, so letting mpv fit the file's aspect ratio would
 * letterbox it into a strip. `keepaspect-window` would not do: it only stops
 * the window from following the video. The restored value puts ordinary playback back.
 */
var savedKeepaspect = null;

function releaseAspectRatio() {
  if (savedKeepaspect !== null) return;
  try {
    savedKeepaspect = mpv.getString("keepaspect");
    mpv.set("keepaspect", "no");
  } catch (e) {
    savedKeepaspect = null;
  }
}

function restoreAspectRatio() {
  if (savedKeepaspect === null) return;
  try {
    mpv.set("keepaspect", savedKeepaspect);
  } catch (e) {
    // The window is going away anyway.
  }
  savedKeepaspect = null;
}

function startingFov() {
  return prefNumber("fieldOfView");
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function videoSize() {
  var width = core.status.videoWidth;
  var height = core.status.videoHeight;
  if (!(width > 0) || !(height > 0)) {
    // `core.status` can lag a touch behind file-loaded; mpv always knows.
    try {
      width = mpv.getNumber("width");
      height = mpv.getNumber("height");
    } catch (e) {
      return null;
    }
  }
  return width > 0 && height > 0 ? { width: width, height: height } : null;
}

function analyzeCurrentFile() {
  var size = videoSize();
  if (!size) return null;

  var stereoIn = null;
  try {
    stereoIn = mpv.getString("video-params/stereo-in");
  } catch (e) {
    // Property missing on this mpv build or no video track; name-based
    // detection still works.
  }

  return detect.detect({
    url: core.status.url,
    width: size.width,
    height: size.height,
    stereoIn: stereoIn,
    aggressive: prefBool("aggressiveDetection"),
  });
}

// ---------------------------------------------------------------------------
// Enable / disable
// ---------------------------------------------------------------------------

function osd(message) {
  try {
    if (core.window.loaded) core.osd(message);
  } catch (e) {
    console.log(message);
  }
}

function enableVR(announce) {
  if (!session.state.detected) {
    osd("VR360: nothing to flatten — no video loaded");
    return;
  }
  applyAspect();
  releaseAspectRatio();
  if (!session.enable(startingFov())) {
    restoreAspectRatio();
    refreshOverlay();
    updateMenu();
    return;
  }

  refreshOverlay();
  updateMenu();
  if (announce) osd("VR360 on — " + session.describe());
}

function disableVR(announce) {
  if (!session.disable()) return;
  restoreAspectRatio();
  refreshOverlay();
  updateMenu();
  if (announce) osd("VR360 off");
}

function toggleVR() {
  if (session.state.enabled) disableVR(true);
  else enableVR(true);
}

// ---------------------------------------------------------------------------
// Overlay (heads-up display and drag surface)
// ---------------------------------------------------------------------------

var overlayLoaded = false;
var overlayPushTimer = null;

function loadOverlay() {
  if (overlayLoaded) return;
  overlay.loadFile("ui/overlay.html");
}

function refreshOverlay() {
  var on = session.state.enabled;
  overlay.setClickable(on && prefBool("dragToPan"));
  if (on) overlay.show();
  else overlay.hide();
  pushOverlayState();
}

function pushOverlayState() {
  if (!overlayLoaded) return;
  var src = session.source();
  overlay.postMessage("vr360:state", {
    enabled: session.state.enabled,
    yaw: session.state.view.yaw,
    pitch: session.state.view.pitch,
    fov: session.state.view.fov,
    // The overlay predicts the view locally so the read-out keeps up with the
    // cursor; it needs the source extent and the sensitivity to do the same
    // arithmetic we do.
    inHFov: src ? src.inHFov : 180,
    inVFov: src ? src.inVFov : 180,
    aspect: session.state.aspect,
    sensitivity: prefNumber("dragSensitivity") * (prefBool("invertDrag") ? -1 : 1),
    summary: session.describe(),
    showHud: prefBool("showHud"),
    dragToPan: prefBool("dragToPan"),
    topSafeArea: prefNumber("topSafeArea"),
    bottomSafeArea: prefNumber("bottomSafeArea"),
  });
}

/** Coalesce HUD updates; a drag produces far more changes than it needs pixels. */
function scheduleOverlayPush() {
  if (windowClosed || overlayPushTimer !== null) return;
  overlayPushTimer = setTimeout(function () {
    overlayPushTimer = null;
    if (windowClosed) return;
    pushOverlayState();
  }, 50);
}

/**
 * Subscribe to the overlay's messages.
 *
 * This has to run *after* the overlay reports itself loaded: handlers
 * registered while the entry script is still being evaluated are silently
 * dropped when the webview comes up, which would leave dragging and zooming
 * dead with no error anywhere.
 */
var overlayHandlersReady = false;

function registerOverlayHandlers() {
  if (overlayHandlersReady) return;
  overlayHandlersReady = true;

  overlay.onMessage("vr360:drag", function (data) {
    if (!session.state.enabled) return;
    var sensitivity = prefNumber("dragSensitivity") * (prefBool("invertDrag") ? -1 : 1);
    session.setView(
      geometry.applyDrag(session.state.view, data, sensitivity, session.state.aspect)
    );
  });

  overlay.onMessage("vr360:zoom", function (data) {
    if (!session.state.enabled) return;
    session.setView(geometry.applyZoom(session.state.view, data.notches));
  });

  overlay.onMessage("vr360:click", function () {
    // The drag surface swallows the click IINA would normally act on, so play /
    // pause has to be reproduced here.
    if (core.status.paused) core.resume();
    else core.pause();
  });

  overlay.onMessage("vr360:dblclick", function () {
    core.window.fullscreen = !core.window.fullscreen;
  });
}

// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------

/*
 * Pick a shortcut that is actually free.
 *
 * IINA drops a plugin's key binding silently when something already owns that
 * combination — the menu item just renders without a shortcut and nothing ever
 * fires. Low-priority `onKeyDown` listeners lose the same way, because the
 * existing binding handles the key first. Both had bitten this plugin: the
 * toggle asked for Cmd-Shift-V and the pan keys for Option-arrows, all of which
 * IINA already uses, so none of them worked.
 */
var takenKeys = null;

function keyIsTaken(code) {
  if (takenKeys === null) {
    try {
      takenKeys = input.getAllKeyBindings() || {};
    } catch (e) {
      takenKeys = {};
    }
  }
  try {
    return !!takenKeys[input.normalizeKeyCode(code)];
  } catch (e) {
    return false;
  }
}

function pickKey(name, candidates) {
  for (var i = 0; i < candidates.length; i++) {
    if (!keyIsTaken(candidates[i])) {
      if (i > 0) console.log("VR360: " + name + " falling back to " + candidates[i]);
      return candidates[i];
    }
  }
  console.warn("VR360: no free shortcut for " + name + " (tried " + candidates.join(", ") + ")");
  return null;
}

function keyOption(code) {
  return code ? { keyBinding: code } : {};
}

var KEYS = {
  toggle: pickKey("toggle", ["Alt+Shift+v", "Meta+Alt+v", "Alt+f"]),
  projection: pickKey("next projection", ["Alt+p", "Alt+Shift+p", "Alt+3"]),
  layout: pickKey("next layout", ["Alt+l", "Alt+Shift+l", "Alt+4"]),
  eye: pickKey("swap eye", ["Alt+e", "Alt+Shift+e", "Alt+5"]),
  reset: pickKey("reset view", ["Alt+0", "Alt+Shift+0", "Alt+r"]),
  panLeft: pickKey("pan left", ["Alt+Shift+LEFT", "Ctrl+Alt+LEFT", "Alt+a"]),
  panRight: pickKey("pan right", ["Alt+Shift+RIGHT", "Ctrl+Alt+RIGHT", "Alt+d"]),
  panUp: pickKey("pan up", ["Alt+Shift+UP", "Ctrl+Alt+UP", "Alt+w"]),
  panDown: pickKey("pan down", ["Alt+Shift+DOWN", "Ctrl+Alt+DOWN", "Alt+s"]),
  zoomIn: pickKey("zoom in", ["Alt+=", "Alt+Shift+=", "Ctrl+Alt+="]),
  zoomOut: pickKey("zoom out", ["Alt+-", "Alt+Shift+-"]),
};

// ---------------------------------------------------------------------------
// Switching presets
// ---------------------------------------------------------------------------

/*
 * Step through a preset list. Files whose name says nothing useful need this to
 * be quick -- hunting through nested submenus to try four projections is not
 * quick, so each of these is one keystroke and announces the result on the OSD.
 */
function cycleOverride(key, list, noun) {
  var ids = list.map(function (option) {
    return String(option.id);
  });
  var index = ids.indexOf(String(session.state.overrides[key]));
  // A choice the shader cannot show would turn VR360 off, and every later press would change nothing.
  for (var step = 1; step < ids.length; step++) {
    var next = ids[(index + step) % ids.length];
    if (session.canShow(key, next)) {
      chooseOverride(key, next, list, noun);
      return;
    }
  }
  osd("VR360 " + noun + ": no other one fits this video");
}

function chooseOverride(key, id, list, noun) {
  session.setOverride(key, id);
  updateMenu();

  var option = presets.byId(list, id);
  var title = option ? option.title : id;
  if (session.state.plan && !session.state.plan.supported) {
    osd("VR360 " + (noun ? noun + ": " : "") + title + " — " + session.state.plan.reason);
    return;
  }
  if (!session.state.enabled) {
    osd("VR360 " + (noun ? noun + ": " : "") + title + "  (VR360 is off)");
    return;
  }
  osd("VR360 " + (noun ? noun + ": " : "") + title + "  ·  " + session.describe());
}

function cycleProjection() {
  cycleOverride("projection", presets.PROJECTIONS, "projection");
}

function cycleLayout() {
  cycleOverride("layout", presets.LAYOUTS, "layout");
}

function swapEye() {
  var next = session.state.overrides.eye === "left" ? "right" : "left";
  rememberEye(next);
  session.setOverride("eye", next);
  updateMenu();
  osd("VR360 — " + session.describe());
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

// The entry script is evaluated from inside the dispatch_once that builds the
// first PlayerCore, and `menu.forceUpdate()` reaches back for that same token.
// Calling it during init deadlocks and traps the process, so menu refreshes are
// held until the run loop turns over.
var menuReady = false;
var windowClosed = false;

function itemOptions(code, extra) {
  var opts = {};
  if (extra) {
    if (extra.selected !== undefined) opts.selected = !!extra.selected;
    if (extra.enabled !== undefined) opts.enabled = !!extra.enabled;
  }
  if (code) opts.keyBinding = code;
  return opts;
}

function buildMenu() {
  var detected = session.state.detected;
  var hasVideo = !!detected;
  var autoProjectionTitle = hasVideo
    ? "Auto — " + detect.summarize("mono", detected.projection, detected.inHFov)
    : "Auto";
  var autoLayoutTitle = hasVideo
    ? "Auto — " +
      (detected.layout === "sbs"
        ? "side-by-side"
        : detected.layout === "tb"
          ? "over-under"
          : "monoscopic")
    : "Auto";

  menu.removeAllItems();

  /*
   * IINA shows only the first five top-level items a plugin adds and sweeps the
   * rest into a generic "More…" submenu -- and separators count toward the five.
   * So the top level is exactly five real items, with no separators wasted on
   * it, and everything else hangs one level down where it stays reachable.
   *
   * Items are recreated with their `selected`/`enabled` flags in the constructor
   * options rather than mutating cached JavascriptPluginMenuItem instances,
   * avoiding an IINA 1.5.x unowned-reference crash in `selected.setter`.
   */
  menu.addItem(
    menu.item(
      "Flatten VR Video",
      toggleVR,
      itemOptions(KEYS.toggle, { selected: session.state.enabled, enabled: hasVideo })
    )
  );

  var projectionMenu = menu.item("Projection");
  projectionMenu.addSubMenuItem(
    menu.item("Try the Next One", cycleProjection, itemOptions(KEYS.projection, { enabled: hasVideo }))
  );
  projectionMenu.addSubMenuItem(menu.separator());
  presets.PROJECTIONS.forEach(function (option) {
    var title = option.id === "auto" ? autoProjectionTitle : option.title;
    var item = menu.item(
      title,
      function () {
        chooseOverride("projection", option.id, presets.PROJECTIONS);
      },
      {
        selected: String(option.id) === String(session.state.overrides.projection),
        enabled: hasVideo,
      }
    );
    projectionMenu.addSubMenuItem(item);
  });
  menu.addItem(projectionMenu);

  var layoutMenu = menu.item("Stereo Layout");
  layoutMenu.addSubMenuItem(
    menu.item("Try the Next One", cycleLayout, itemOptions(KEYS.layout, { enabled: hasVideo }))
  );
  layoutMenu.addSubMenuItem(menu.separator());
  presets.LAYOUTS.forEach(function (option) {
    var title = option.id === "auto" ? autoLayoutTitle : option.title;
    var item = menu.item(
      title,
      function () {
        chooseOverride("layout", option.id, presets.LAYOUTS);
      },
      {
        selected: String(option.id) === String(session.state.overrides.layout),
        enabled: hasVideo,
      }
    );
    layoutMenu.addSubMenuItem(item);
  });
  menu.addItem(layoutMenu);

  var eyeMenu = menu.item("Eye");
  eyeMenu.addSubMenuItem(
    menu.item("Swap", swapEye, itemOptions(KEYS.eye, { enabled: hasVideo }))
  );
  eyeMenu.addSubMenuItem(menu.separator());
  ["left", "right"].forEach(function (id) {
    var item = menu.item(
      id === "left" ? "Left" : "Right",
      function () {
        rememberEye(id);
        session.setOverride("eye", id);
        updateMenu();
        osd("VR360 — " + session.describe());
      },
      {
        selected: String(id) === String(session.state.overrides.eye),
        enabled: hasVideo,
      }
    );
    eyeMenu.addSubMenuItem(item);
  });
  menu.addItem(eyeMenu);

  /*
   * Panning and zooming hang off a menu item each, rather than going through
   * `input.onKeyDown`. Plugin key listeners proved unreliable for these chords
   * — they fired at first and then latched, repeating one direction whatever
   * was pressed. A menu key equivalent is handled by AppKit itself, which is
   * the same path the projection shortcut already uses successfully.
   */
  var viewMenu = menu.item("Look Around");
  viewMenu.addSubMenuItem(menu.item("Left", panBy(-1, 0), keyOption(KEYS.panLeft)));
  viewMenu.addSubMenuItem(menu.item("Right", panBy(1, 0), keyOption(KEYS.panRight)));
  viewMenu.addSubMenuItem(menu.item("Up", panBy(0, 1), keyOption(KEYS.panUp)));
  viewMenu.addSubMenuItem(menu.item("Down", panBy(0, -1), keyOption(KEYS.panDown)));
  viewMenu.addSubMenuItem(menu.separator());
  viewMenu.addSubMenuItem(menu.item("Zoom In", zoomBy(-1), keyOption(KEYS.zoomIn)));
  viewMenu.addSubMenuItem(menu.item("Zoom Out", zoomBy(1), keyOption(KEYS.zoomOut)));
  viewMenu.addSubMenuItem(menu.separator());
  viewMenu.addSubMenuItem(
    menu.item(
      "Recentre",
      function () {
        session.resetView(startingFov());
        osd("VR360 — view recentred");
      },
      keyOption(KEYS.reset)
    )
  );
  menu.addItem(viewMenu);
}

/** Settings changed while a video plays apply to it, the way the menu does. */
var lastPrefs = "";

function syncPreferences() {
  if (windowClosed) return;
  var signature = ["eye", "sampling", "dragToPan", "showHud", "dragSensitivity", "invertDrag", "topSafeArea", "bottomSafeArea"]
    .map(function (key) { return String(pref(key)); })
    .join("|");
  if (signature === lastPrefs) return;
  lastPrefs = signature;
  if (!session.state.detected) return;
  session.setOverride("eye", pref("eye") === "right" ? "right" : "left");
  session.setSampling(String(pref("sampling")));
  refreshOverlay();
  updateMenu();
}

var prefTimer = setInterval(syncPreferences, 2000);

function updateMenu() {
  if (windowClosed) return;
  buildMenu();
  if (menuReady) menu.forceUpdate();
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

/*
 * Keyboard panning runs at a constant angular speed, not a fixed step per
 * event.
 *
 * A key equivalent repeats as fast as the OS wants to repeat it — around thirty
 * times a second on a held key, and not at all between separate taps. Applying
 * one fixed step per event therefore made a tap and a half-second hold differ
 * by a factor of fifteen, which is what made held keys shoot straight to the
 * edge of the pannable range and look like they only travelled one way.
 * Scaling each step by the time since the last one makes both behave.
 */
var lastPanTick = 0;
var lastZoomTick = 0;

function panBy(dirX, dirY) {
  return function () {
    if (!session.state.enabled) return;
    var now = Date.now();
    var seconds = geometry.clamp((now - lastPanTick) / 1000, 0.016, 0.12);
    lastPanTick = now;

    var view = session.state.view;
    var vFov = geometry.verticalFov(view.fov, session.state.aspect);
    var fraction = (prefNumber("keyStep") / 100) * seconds;
    session.setView(
      geometry.applyPanStep(view, dirX * view.fov * fraction, dirY * vFov * fraction)
    );
  };
}

function zoomBy(direction) {
  return function () {
    if (!session.state.enabled) return;
    var now = Date.now();
    var seconds = geometry.clamp((now - lastZoomTick) / 1000, 0.016, 0.12);
    lastZoomTick = now;
    // Same reasoning as panBy: notches per second, not notches per key event.
    session.setView(geometry.applyZoom(session.state.view, direction * 10 * seconds));
  };
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function onFileLoaded() {
  // The player is reused for the next file after its window closed.
  windowClosed = false;
  diag.start();
  diag.log("ev.file-loaded");
  session.teardown();
  restoreAspectRatio();

  var detected = analyzeCurrentFile();
  if (!detected) {
    updateMenu();
    refreshOverlay();
    return;
  }

  session.setDetected(detected);
  session.setOverride("eye", pref("eye") === "right" ? "right" : "left");
  session.setSampling(String(pref("sampling")));
  diag.log(
    "detected",
    detected.summary + " layout=" + detected.layout + " swap=" + detected.swapEyes +
      " proj=" + detected.projection + " hfov=" + detected.inHFov +
      " aspect=" + Math.round(detected.aspect * 1000) / 1000 + " auto=" + detected.auto +
      " strong=" + detected.strong.length + " weak=" + detected.weak.length
  );
  console.log(
    "detected " +
      detected.summary +
      " | strong: [" +
      detected.strong.join("; ") +
      "] weak: [" +
      detected.weak.join("; ") +
      "] auto: " +
      detected.auto
  );

  if (prefBool("autoEnable") && detected.auto) {
    enableVR(true);
  } else {
    refreshOverlay();
  }
  updateMenu();
}

// Only the overlay follows the view. Rebuilding the plugin's NSMenu is main-
// thread work, and this fires on every pan step -- doing it here was rebuilding
// the whole menu up to 30 times a second while dragging.
session.onChange(function () {
  scheduleOverlayPush();
});

session.onError(function (message) {
  osd(message);
  if (!session.state.enabled) restoreAspectRatio();
  refreshOverlay();
  updateMenu();
});

event.on("iina.window-loaded", function () {
  loadOverlay();
});

event.on("iina.plugin-overlay-loaded", function () {
  overlayLoaded = true;
  registerOverlayHandlers();
  pushOverlayState();
});

event.on("iina.file-loaded", onFileLoaded);

// A view change is a shader parameter, so nothing has to be re-applied after a
// rebuild; only the shape of the target can have moved.
event.on("mpv.video-reconfig", scheduleAspect);
event.on("mpv.seek", scheduleAspect);
event.on("mpv.playback-restart", scheduleAspect);

event.on("iina.window-resized", scheduleAspect);
event.on("iina.window-size-adjusted", scheduleAspect);
event.on("iina.window-fs.changed", scheduleAspect);
event.on("iina.window-screen.changed", scheduleAspect);
event.on("iina.pip.changed", scheduleAspect);
event.on("iina.music-mode.changed", scheduleAspect);

function stop() {
  windowClosed = true;
  if (aspectTimer !== null) {
    clearTimeout(aspectTimer);
    aspectTimer = null;
  }
  if (overlayPushTimer !== null) {
    clearTimeout(overlayPushTimer);
    overlayPushTimer = null;
  }
  restoreAspectRatio();
  session.teardown();
}
event.on("iina.window-will-close", stop);
// Disabled, reloaded or updated: without this mpv keeps projecting with nothing left to turn it off.
event.on("iina.plugin-will-unload", function () {
  clearInterval(prefTimer);
  stop();
});

buildMenu();

setTimeout(function () {
  if (windowClosed) return;
  menuReady = true;
  menu.forceUpdate();
}, 0);

console.log("VR360 ready");
