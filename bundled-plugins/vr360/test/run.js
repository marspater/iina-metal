"use strict";

/**
 * Tests for the pure modules — detection, frustum maths, preset mapping, and
 * the shader parameter string. No `iina` API is involved, so this runs anywhere
 * node does:
 *
 *   node test/run.js
 */

var fs = require("fs");
var path = require("path");

var detect = require("../src/detect.js");
var geometry = require("../src/geometry.js");
var params = require("../src/params.js");
var presets = require("../src/presets.js");
var shader = require("../src/shader.js");

var passed = 0;
var failures = [];

function check(name, actual, expected) {
  var a = JSON.stringify(actual);
  var e = JSON.stringify(expected);
  if (a === e) passed++;
  else failures.push(name + "\n    expected " + e + "\n    got      " + a);
}

function checkNear(name, actual, expected, tolerance) {
  if (Math.abs(actual - expected) <= tolerance) passed++;
  else failures.push(name + "\n    expected " + expected + " ±" + tolerance + ", got " + actual);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function d(url, width, height, extra) {
  var info = { url: url, width: width, height: height };
  if (extra) Object.keys(extra).forEach(function (k) { info[k] = extra[k]; });
  var r = detect.detect(info);
  return {
    layout: r.layout,
    swap: r.swapEyes,
    projection: r.projection,
    hFov: r.inHFov,
    auto: r.auto,
  };
}

// The naming convention from the brief.
check(
  "180_180x180_3dh_LR",
  d("/v/Studio_Title_180_180x180_3dh_LR.mp4", 3840, 1920),
  { layout: "sbs", swap: false, projection: "he", hFov: 180, auto: true }
);

// Right eye stored first.
check(
  "3dh_RL swaps eyes",
  d("/v/Title_180x180_3dh_RL.mp4", 3840, 1920),
  { layout: "sbs", swap: true, projection: "he", hFov: 180, auto: true }
);

// Lens profiles imply fisheye plus, by convention, a side-by-side pair.
check(
  "MKX200 fisheye",
  d("/v/Title_MKX200_alpha.mp4", 4096, 2048),
  { layout: "sbs", swap: false, projection: "fisheye", hFov: 200, auto: true }
);
check(
  "MKX220 fisheye",
  d("/v/Title_MKX220.mp4", 4096, 2048),
  { layout: "sbs", swap: false, projection: "fisheye", hFov: 220, auto: true }
);
check(
  "RF52 dual fisheye",
  d("/v/Canon_RF52_clip.mp4", 3840, 1920),
  { layout: "sbs", swap: false, projection: "fisheye", hFov: 190, auto: true }
);

// 360° over-under: a 1:1 frame whose halves are each 2:1.
check(
  "360 3dv over-under",
  d("/v/Title_360_3dv_TB.mp4", 3840, 3840),
  { layout: "tb", swap: false, projection: "e", hFov: 360, auto: true }
);

// 360° side-by-side is a 4:1 frame.
check(
  "360 side-by-side",
  d("/v/Title_360_sbs.mp4", 7680, 1920),
  { layout: "sbs", swap: false, projection: "e", hFov: 360, auto: true }
);

/*
 * Equi-angular cubemap. Six cube faces packed 3x2 make a 3:2 eye, which is not
 * one of the two shapes the common-layout table knows about. That used to read
 * as "this frame cannot be VR" and left EAC files switched off however
 * explicitly they were named, so all three of these are regression tests.
 */
check(
  "EAC monoscopic",
  d("/v/Title_360_eac.mp4", 3072, 2048),
  { layout: "mono", swap: false, projection: "eac", hFov: 360, auto: true }
);
check(
  "EAC over-under",
  d("/v/Title_eac_3dv_TB.mp4", 3072, 4096),
  { layout: "tb", swap: false, projection: "eac", hFov: 360, auto: true }
);
check(
  "EAC side-by-side",
  d("/v/Title_equiangular_sbs.mp4", 6144, 2048),
  { layout: "sbs", swap: false, projection: "eac", hFov: 360, auto: true }
);

// ...but a 3:2 frame is a perfectly ordinary shape, so accepting it for EAC
// must not make every 3:2 video with a stereo-sounding word in its name a
// candidate.
check(
  "3:2 video named 3dh stays off",
  d("/v/Holiday_3dh.mp4", 3000, 2000),
  { layout: "sbs", swap: false, projection: "he", hFov: 180, auto: false }
);
check(
  "3:2 video named 2d stays off",
  d("/v/Something_2d.mp4", 3000, 2000),
  { layout: "mono", swap: false, projection: "e", hFov: 360, auto: false }
);

// A bare "180" on a square frame is monoscopic 180, not a stereo pair.
check(
  "180 mono is square",
  d("/v/Title_vr180_mono.mp4", 2880, 2880),
  { layout: "mono", swap: false, projection: "he", hFov: 180, auto: true }
);

// Container metadata alone is enough.
check(
  "container stereo flag",
  d("/v/no_hints_in_name.mp4", 4096, 2048, { stereoIn: "sbs2l" }),
  { layout: "sbs", swap: false, projection: "he", hFov: 180, auto: true }
);
check(
  "container stereo flag, right eye first",
  d("/v/no_hints_in_name.mp4", 4096, 2048, { stereoIn: "sbs2r" }),
  { layout: "sbs", swap: true, projection: "he", hFov: 180, auto: true }
);
check(
  "container says mono",
  d("/v/holiday.mp4", 1920, 1080, { stereoIn: "mono" }),
  { layout: "mono", swap: false, projection: "e", hFov: 360, auto: false }
);

// Ordinary videos must be left alone. The descriptor still gets filled in --
// it is what a manual "turn it on anyway" would use -- but `auto` stays false.
check(
  "ordinary 16:9 film",
  d("/v/Some.Film.2024.1080p.BluRay.x264-GRP.mkv", 1920, 1080),
  { layout: "mono", swap: false, projection: "e", hFov: 360, auto: false }
);
check(
  "ordinary 2:1 film without hints stays off",
  d("/v/Some.Documentary.2160p.mp4", 3840, 1920),
  { layout: "mono", swap: false, projection: "e", hFov: 360, auto: false }
);

// Weak hints need the aggressive setting before they count.
check(
  "weak hint alone stays off",
  d("/v/My_VR_clip_360.mp4", 3840, 1920),
  { layout: "mono", swap: false, projection: "e", hFov: 360, auto: false }
);
check(
  "weak hint with aggressive detection",
  d("/v/My_VR_clip_360.mp4", 3840, 1920, { aggressive: true }),
  { layout: "mono", swap: false, projection: "e", hFov: 360, auto: true }
);

// A strong name signal contradicted by the frame shape should not auto-engage.
check(
  "sbs tag on a 16:9 frame does not auto-engage",
  d("/v/weird_sbs_tag.mp4", 1920, 1080).auto,
  false
);

// URLs, escaping and extensions.
check(
  "percent-escaped URL",
  d("file:///Users/x/My%20Clip_180x180_3dh_LR.mp4", 3840, 1920).layout,
  "sbs"
);
check("tokenizer", detect.tokenize("/a/Clip_180_180x180_3dh_LR.mp4"), [
  "clip", "180", "180x180", "3dh", "lr",
]);
check("basename strips query", detect.basename("http://h/v/Clip_180x180.mp4?token=1"), "Clip_180x180");
check("basename keeps # in a decoded ftp file name", detect.basename("ftp://nas/v/Part #2_180x180.mp4"), "Part #2_180x180");
check("basename keeps # and ? of a file name", detect.basename("/v/Part #2?_180x180.mp4"), "Part #2?_180x180");
check("basename strips the query of a stream address", detect.basename("rtsp://h/Clip_180x180.mp4?token=a/b"), "Clip_180x180");

// ---------------------------------------------------------------------------
// Preset mapping
// ---------------------------------------------------------------------------

/*
 * Layout and projection are two menu choices but one shader parameter, so this
 * table is where the two meet. Every row names the mpv360 value it must become;
 * the combinations mpv360 has no value for must be refused rather than mapped
 * to the nearest thing.
 */
var WIDE = 16 / 9;

function p(layout, projection, options) {
  var opts = options || {};
  var source = {
    layout: layout,
    swapEyes: !!opts.swap,
    projection: projection,
    inHFov: opts.hFov || (projection === "e" || projection === "eac" ? 360 : 180),
    inVFov: projection === "e" || projection === "eac" ? 180 : 180,
  };
  var plan = presets.plan(source, opts.eye || "left");
  return plan.supported
    ? { supported: true, input: plan.input_projection, eye: plan.eye, fisheye: plan.fisheye_fov }
    : { supported: false };
}

check("mono 360° equirect", p("mono", "e"), { supported: true, input: 0, eye: 0, fisheye: null });
check("mono 180° equirect", p("mono", "he"), { supported: true, input: 3, eye: 0, fisheye: null });
check("mono EAC", p("mono", "eac"), { supported: true, input: 6, eye: 0, fisheye: null });

check("sbs 180°", p("sbs", "he"), { supported: true, input: 2, eye: 0, fisheye: null });
check("sbs EAC", p("sbs", "eac"), { supported: true, input: 7, eye: 0, fisheye: null });
check(
  "sbs fisheye carries its lens field of view",
  p("sbs", "fisheye", { hFov: 200 }),
  { supported: true, input: 1, eye: 0, fisheye: 200 }
);

check("over-under 360°", p("tb", "e"), { supported: true, input: 4, eye: 0, fisheye: null });

// The eye parameter doubles as the right-eye-first swap.
check("right eye selected", p("sbs", "he", { eye: "right" }), {
  supported: true, input: 2, eye: 1, fisheye: null,
});
check("right eye stored first flips the eye", p("sbs", "he", { swap: true }), {
  supported: true, input: 2, eye: 1, fisheye: null,
});
check("swap and a chosen right eye cancel out", p("sbs", "he", { swap: true, eye: "right" }), {
  supported: true, input: 2, eye: 0, fisheye: null,
});
check("bottom eye first flips the eye", p("tb", "e", { swap: true }), {
  supported: true, input: 4, eye: 1, fisheye: null,
});
check("a monoscopic source always samples the left eye", p("mono", "e", { eye: "right" }), {
  supported: true, input: 0, eye: 0, fisheye: null,
});

/*
 * Absent from mpv360: monoscopic fisheye, over-under 180°, and side-by-side
 * 360°. The last one is a real format the CPU filter used to handle, so it is
 * reported rather than guessed at.
 */
check("monoscopic fisheye is refused", p("mono", "fisheye").supported, false);
check("over-under 180° is refused", p("tb", "he").supported, false);
check("side-by-side 360° is refused", p("sbs", "e").supported, false);
check("over-under EAC is refused", p("tb", "eac").supported, false);
check(
  "the refusal reads as the menus do",
  presets.plan(
    { layout: "sbs", swapEyes: false, projection: "e", inHFov: 360, inVFov: 180 },
    "left"
  ).reason,
  "layout not supported: Side-by-Side with 360° Equirectangular"
);
check(
  "an unsupported plan says why",
  presets.plan(
    { layout: "tb", swapEyes: false, projection: "he", inHFov: 180, inVFov: 180 },
    "left"
  ).reason.indexOf("layout not supported") === 0,
  true
);

// The projection and layout menus must only offer ids the mapping understands.
check(
  "every projection id resolves",
  presets.PROJECTIONS.every(function (option) {
    return String(presets.byId(presets.PROJECTIONS, option.id).id) === String(option.id);
  }),
  true
);
check(
  "every layout id resolves",
  presets.LAYOUTS.every(function (option) {
    return String(presets.byId(presets.LAYOUTS, option.id).id) === String(option.id);
  }),
  true
);

// ---------------------------------------------------------------------------
// Frustum maths
// ---------------------------------------------------------------------------

/*
 * The drag and zoom messages come from the overlay page and are the only
 * untrusted input the plugin has. A message with no extent to it used to divide
 * the view into NaN, and because clamp() compares instead of checking, NaN then
 * survived every clamp and every frame after it.
 */
var VIEW = { yaw: 0, pitch: 0, fov: 105 };

check("a drag moves the view", geometry.applyDrag(VIEW, { dx: 100, dy: 0, width: 1000, height: 1000 }, 1, 16 / 9).yaw !== 0, true);
check("a drag with no extent leaves the view alone", geometry.applyDrag(VIEW, { dx: 100, dy: 100, width: 0, height: 0 }, 1, 16 / 9), VIEW);
check("a drag with no extent at all leaves the view alone", geometry.applyDrag(VIEW, {}, 1, 16 / 9), VIEW);
check("a drag with a non-numeric offset still moves nothing", geometry.applyDrag(VIEW, { dx: "x", dy: NaN, width: 100, height: 100 }, 1, 16 / 9), VIEW);
check("zoom notches are finite", geometry.applyZoom(VIEW, undefined), VIEW);
check("a zoom of no notches changes nothing", geometry.applyZoom(VIEW, 0), VIEW);
checkNear("a zoom in widens the angle by one notch", geometry.applyZoom(VIEW, -1).fov, 105 / 1.1, 0.01);
checkNear("a zoom out widens the field of view", geometry.applyZoom(VIEW, 1).fov, 105 * 1.1, 0.01);

// ---------------------------------------------------------------------------
// Shader parameters
// ---------------------------------------------------------------------------

var plan180 = presets.plan(
  { layout: "sbs", swapEyes: false, projection: "he", inHFov: 180, inVFov: 180 },
  "left"
);

check(
  "one string carries every parameter",
  params.build({ yaw: 0, pitch: 0, fov: 90 }, plan180, presets.SAMPLING.lanczos),
  "mpv360/fov=1.570796,mpv360/yaw=0.000000,mpv360/pitch=0.000000,mpv360/roll=0.000000," +
    "mpv360/input_projection=2,mpv360/eye=0,mpv360/fisheye_fov=3.141593,mpv360/sampling=2"
);

check(
  "yaw and pitch are converted, not copied",
  params
    .build({ yaw: 180, pitch: -45, fov: 105 }, plan180, presets.SAMPLING.linear)
    .indexOf("mpv360/yaw=3.141593,mpv360/pitch=-0.785398") > 0,
  true
);
check(
  "the fisheye field of view is converted too",
  params
    .build(
      { yaw: 0, pitch: 0, fov: 90 },
      presets.plan({ layout: "sbs", swapEyes: false, projection: "fisheye", inHFov: 200, inVFov: 200 }, "left"),
      presets.SAMPLING.mitchell
    )
    .indexOf("fisheye_fov=3.490659") > 0,
  true
);

// ---------------------------------------------------------------------------
// The vendored shader
// ---------------------------------------------------------------------------

var canonical = path.join(__dirname, "..", "..", "shaders", "mpv360.glsl");
check("the vendored shader is present", fs.existsSync(canonical), true);
if (fs.existsSync(canonical)) {
  check(
    "the carried copy is the vendored shader",
    shader.text === fs.readFileSync(canonical, "utf8"),
    true
  );
}

// ---------------------------------------------------------------------------
// Hygiene
// ---------------------------------------------------------------------------

/*
 * The three things this plugin must not do, checked by reading the source:
 * reproject on the CPU (so no libavfilter `v360`), touch hardware decoding
 * (the shader runs on the GPU, so there is nothing to work around), or fetch
 * anything at run time.
 */
var PLUGIN = path.join(__dirname, "..");

function sources(dir) {
  var out = [];
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
    var full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // The tests and the generator have their own vocabulary.
      if (entry.name === "tools" || entry.name === "test") return;
      out = out.concat(sources(full));
    } else if (/\.(js|html|json)$/.test(entry.name)) {
      // The vendored shader text is a copy of another project's file, not ours.
      if (entry.name === "shader.js") return;
      out.push(full);
    }
  });
  return out;
}

var FORBIDDEN = [
  ["a fixed shared-folder path", /\/private\/tmp/],
  ["the CPU reprojection filter", /\bv360\b/],
  ["hardware decoding options", /hwdec/],
  ["a filter chain", /lavfi|\bvf-command\b/],
  ["a network fetch", /https?:\/\//],
];

sources(PLUGIN).forEach(function (file) {
  var text = fs.readFileSync(file, "utf8");
  FORBIDDEN.forEach(function (rule) {
    check(
      path.relative(PLUGIN, file) + " has no " + rule[0],
      rule[1].test(text),
      false
    );
  });
});

// Every message the plugin listens for is one the overlay page sends.
var indexSource = fs.readFileSync(path.join(PLUGIN, "src/index.js"), "utf8");
var overlaySource = fs.readFileSync(path.join(PLUGIN, "ui/overlay.html"), "utf8");
var listened = (indexSource.match(/overlay\.onMessage\("(vr360:[a-z]+)"/g) || []).map(function (m) {
  return m.match(/"(.*)"/)[1];
});
listened.forEach(function (name) {
  check("overlay.html sends " + name, overlaySource.indexOf('postMessage("' + name + '"') >= 0, true);
});

// The reused player's next file must bring the plugin back after its window closed.
var vm = require("vm");
var handlers = {};
function stub() {
  var fn = function () { return proxy; };
  var proxy = new Proxy(fn, {
    get: function (t, k) { return k === Symbol.toPrimitive ? function () { return 0; } : proxy; },
    apply: function () { return proxy; },
  });
  return proxy;
}
var host = stub();
var iinaStub = new Proxy({}, {
  get: function (t, k) {
    if (k === "event") return { on: function (n, cb) { handlers[n] = cb; } };
    return host;
  },
});
var ctx = { iina: iinaStub, require: function (f) { return require(path.join(PLUGIN, "src", f)); }, setTimeout: function () {}, clearTimeout: function () {}, setInterval: function () {}, clearInterval: function () {} };
global.iina = iinaStub; // the plugin's modules read the global
vm.createContext(ctx);
vm.runInContext(indexSource, ctx);
handlers["iina.window-will-close"]();
check("window closed after will-close", ctx.windowClosed, true);
try { handlers["iina.file-loaded"](); } catch (e) { /* the stub host cannot play a file */ }
check("file-loaded reopens a closed window", ctx.windowClosed, false);

// Disabling the plugin while a VR file plays must leave mpv as it was found.
var prefState = {};
var mpvState = { "glsl-shaders": ["/user/own.glsl"], keepaspect: "yes" };
// The keys of the "mpv Default" set, which has more of its own on Option than the others. Only the part of the app's
// normalisation that these keys need: with Shift, a key becomes the character it types.
function normalizeKey(code) {
  var parts = code.replace("++", "+PLUS").split("+");
  var key = parts.pop();
  var shifted = { "=": "PLUS", "-": "_", "0": ")" }[key] || (/^[a-z]$/.test(key) ? key.toUpperCase() : null);
  if (parts.indexOf("Shift") >= 0 && shifted) {
    parts = parts.filter(function (part) { return part !== "Shift"; });
    key = shifted;
  }
  return ["Ctrl", "Alt", "Shift", "Meta"].filter(function (part) { return parts.indexOf(part) >= 0; }).concat(key).join("+");
}
var mpvKeys = {};
fs.readFileSync(path.join(__dirname, "../../../iina/config/input.conf"), "utf8").split("\n").forEach(function (line) {
  if (/^[^#\s]/.test(line)) mpvKeys[normalizeKey(line.split(/\s/)[0])] = {};
});
var fakes = {
  input: { getAllKeyBindings: function () { return mpvKeys; }, normalizeKeyCode: normalizeKey },
  mpv: {
    getNative: function (name) { return mpvState[name]; },
    getString: function (name) { return mpvState[name]; },
    getNumber: function () { return 0; },
    set: function (name, value) { mpvState[name] = value; },
    command: function (name, args) {
      if (args[0] !== "glsl-shaders") return;
      if (args[1] === "append") mpvState["glsl-shaders"].push(args[2]);
      else mpvState["glsl-shaders"] = mpvState["glsl-shaders"].filter(function (s) { return s !== args[2]; });
    },
  },
  event: { on: function (n, cb) { handlers[n] = cb; } },
  preferences: { get: function (key) { return key in prefState ? prefState[key] : null; } },
  core: { status: { videoWidth: 3840, videoHeight: 1920, url: "/v/Clip_180x180_3dh_LR.mp4" }, window: {} },
  utils: { resolvePath: function (p) { return p.replace("@data", "/data"); } },
};
handlers = {};
global.iina = new Proxy({}, { get: function (t, k) { return fakes[k] || host; } });
ctx = {
  iina: global.iina,
  require: function (f) { return require(path.join(PLUGIN, "src", f)); },
  setTimeout: function () { return 1; },
  clearTimeout: function () {},
  setInterval: function () {},
  clearInterval: function () {},
};
["session.js", "diag.js"].forEach(function (f) { delete require.cache[path.join(PLUGIN, "src", f)]; });
vm.createContext(ctx);
vm.runInContext(indexSource, ctx);
check("every key has a free shortcut with the mpv Default set",
  Object.keys(ctx.KEYS).filter(function (name) { return !ctx.KEYS[name]; }), []);
handlers["iina.file-loaded"]();
check("a VR file attaches the shader", mpvState, {
  "glsl-shaders": ["/user/own.glsl", "/data/mpv360.glsl"], keepaspect: "no",
});
// A side-by-side 360° picture has no shader value: stepping onto it turned VR360 off for good.
var session = require(path.join(PLUGIN, "src", "session.js"));
var steps = {};
for (var press = 0; press < 12; press++) {
  ctx.cycleProjection();
  steps[session.state.overrides.projection] = true;
}
check("stepping through projections never turns VR360 off", session.state.enabled, true);
check("and skips the one that cannot be shown", steps.e, undefined);
check("and reaches the ones that can", Object.keys(steps).length > 3, true);
prefState.sampling = "linear";
prefState.eye = "right";
ctx.syncPreferences();
check("settings changed during playback apply", [session.state.sampling, session.state.overrides.eye], ["linear", "right"]);
handlers["iina.plugin-will-unload"]();
check("unloading the plugin leaves mpv as it was", mpvState, {
  "glsl-shaders": ["/user/own.glsl"], keepaspect: "yes",
});

// ---------------------------------------------------------------------------

if (failures.length) {
  console.error("\n" + failures.length + " failed, " + passed + " passed\n");
  failures.forEach(function (f, i) {
    console.error("  " + (i + 1) + ". " + f + "\n");
  });
  process.exit(1);
}
console.log(passed + " checks passed");
