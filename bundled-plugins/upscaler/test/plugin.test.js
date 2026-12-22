"use strict";

// Drives main.js against a stand-in for IINA's plugin API so the commands the plugin sends to mpv
// are checked without launching the app: which shaders it appends, which properties it writes, that
// it never clears the whole shader list, and that it hands the player's own values back on unload.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const HOME = "/Users/example";
const SHADER_DIR = path.join(PLUGIN_ROOT, "shaders");

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

function createHost(options = {}) {
  const events = {};
  const commands = [];
  const sets = [];
  const osd = [];
  const sidebarMessages = [];
  // The tests below were written around two-shader chains, so they pin the earlier scalers; the default
  // is tested on its own.
  const store = Object.assign(
    { mode: "live-action", autoOnlyWhenNeeded: true, hdScaler: "ravu-zoom-ar-r3", lowResScaler: "nnedi3-nns64" },
    options.preferences || {},
  );
  const timers = [];
  const intervals = [];
  // mpv can refuse a command while it rebuilds its filters; `failRemoves` / `failAppends` make the
  // first N shader removals or appends fail so those paths are exercised.
  let failRemoves = options.failRemoves || 0;
  let failAppends = options.failAppends || 0;
  const blockedSets = new Set();
  // The app does not throw on a refused command; `silent` makes the stub behave like that.
  const refuse = (message) => {
    if (!options.silent) throw new Error(message);
  };

  const properties = Object.assign(
    {
      "glsl-shaders": options.shaders ? options.shaders.slice() : [],
      scale: "bilinear",
      cscale: "bilinear",
      "scale-antiring": 0.0,
      "cscale-antiring": 0.0,
      dscale: "mitchell",
      "dscale-antiring": 0.0,
      "correct-downscaling": "yes",
      "linear-downscaling": "yes",
      "sigmoid-upscaling": "no",
      dither: "ordered",
      "dither-depth": "auto",
      "temporal-dither": "no",
      sharpen: 0.5,
      deband: "no",
    },
    options.properties || {}
  );

  const video = Object.assign(
    {
      width: 1920,
      height: 1080,
      "video-out-params/w": 1920,
      "video-out-params/h": 1080,
      "video-params/w": 1920,
      "osd-width": 2560,
      "osd-height": 1440,
      "video-params/pixelformat": "yuv420p",
      "video-params/hw-pixelformat": "",
      "video-params/gamma": "bt.1886",
      "video-params/sig-peak": 1.0,
    },
    options.video || {}
  );

  const mpv = {
    getNumber(prop) {
      const value = video[prop];
      if (typeof value === "number") return value;
      throw new Error(`not a number: ${prop}`);
    },
    getString(prop) {
      if (prop in properties && typeof properties[prop] !== "object") return String(properties[prop]);
      const value = video[prop];
      return typeof value === "string" ? value : "";
    },
    getNative(prop) {
      if (prop === "glsl-shaders" && options.shadersUnavailable) throw new Error("not available: glsl-shaders");
      if (prop in properties) {
        const value = properties[prop];
        // An inherited scaler reads as the number 0, as in mpv.
        if (typeof value !== "object") return prop === "cscale" && value === "" ? 0 : value;
      }
      if (prop === "glsl-shaders") return properties["glsl-shaders"].slice();
      throw new Error(`not available: ${prop}`);
    },
    set(prop, value) {
      if (blockedSets.has(prop) || (prop === "cscale" && typeof value !== "string")) return true;
      if (prop === "glsl-shaders") throw new Error("the plugin must not set glsl-shaders directly");
      sets.push([prop, value]);
      properties[prop] = typeof properties[prop] === "number" ? Number(value) : value;
      return true;
    },
    command(name, args) {
      commands.push([name].concat(args));
      if (name === "change-list" && args[0] === "glsl-shaders") {
        const [, action, value] = args;
        if (action === "append") {
          if (failAppends > 0) {
            failAppends -= 1;
            refuse("change-list refused: mpv is busy");
            return true;
          }
          properties["glsl-shaders"].push(value);
        } else if (action === "remove") {
          if (failRemoves > 0) {
            failRemoves -= 1;
            refuse("change-list refused: mpv is busy");
            return true;
          }
          properties["glsl-shaders"] = properties["glsl-shaders"].filter((entry) => entry !== value);
        } else throw new Error(`unexpected glsl-shaders action: ${action}`);
      }
      return true;
    },
  };

  const iina = {
    core: {
      osd(message) {
        osd.push(message);
      },
      status: { videoWidth: video.width, videoHeight: video.height },
    },
    console: { log() {}, warn() {}, error() {} },
    mpv,
    file: { exists: () => true },
    utils: {
      resolvePath: (p) => {
        if (p.startsWith("@plugin/")) return path.join(PLUGIN_ROOT, p.slice("@plugin/".length));
        if (p.startsWith("~/")) return p.replace("~", HOME);
        return p;
      },
    },
    sidebar: {
      loadFile() {},
      onMessage(name, cb) {
        events[`sidebar:${name}`] = cb;
      },
      postMessage(name, msg) {
        sidebarMessages.push([name, msg]);
      },
      show() {},
    },
    menu: {
      addItem() {},
      item(label, action, extra) {
        return { label, action, extra };
      },
    },
    input: { getAllKeyBindings: () => ({}), normalizeKeyCode: (code) => code },
    preferences: {
      get: (key) => store[key],
      set: (key, value) => {
        store[key] = value;
      },
      sync() {},
    },
    event: {
      on(name, cb) {
        events[name] = cb;
      },
    },
  };

  const context = {
    iina,
    require: (file) => require(path.join(PLUGIN_ROOT, file)),
    setTimeout: (fn) => timers.push(fn),
    setInterval: (fn) => intervals.push(fn),
    clearTimeout: () => {},
    clearInterval: () => {},
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(PLUGIN_ROOT, "main.js"), "utf8"), context);

  return {
    events,
    commands,
    sets,
    osd,
    sidebarMessages,
    properties,
    video,
    store,
    blockSets(prop, blocked) {
      if (blocked) blockedSets.add(prop);
      else blockedSets.delete(prop);
    },
    failNextAppends(n) {
      failAppends = n;
    },
    start() {
      events["iina.window-loaded"]();
      events["sidebar:ready"]();
      this.flush();
    },
    flush() {
      while (timers.length > 0) timers.shift()();
    },
    tick() {
      intervals.forEach((fn) => fn());
      this.flush();
    },
    emit(name) {
      events[name]();
      this.flush();
    },
    // As mpv does between two files: no params at the start, then reconfig with the first frame.
    startFile(patch = {}) {
      const width = video["video-params/w"];
      video["video-params/w"] = undefined;
      this.emit("iina.file-started");
      Object.assign(video, { "video-params/w": width }, patch);
    },
    setVideo(patch) {
      Object.assign(video, patch);
    },
    appended() {
      return commands
        .filter((c) => c[0] === "change-list" && c[2] === "append")
        .map((c) => c[3]);
    },
    removed() {
      return commands
        .filter((c) => c[0] === "change-list" && c[2] === "remove")
        .map((c) => c[3]);
    },
  };
}

function shaderNames(paths) {
  return paths.map((p) => p.slice(p.lastIndexOf("/") + 1));
}

test("with no scaler chosen, low-res takes FSRCNNX and HD takes RAVU-Zoom", () => {
  const host = createHost({ preferences: { hdScaler: undefined, lowResScaler: undefined } });
  host.start();
  assert.deepEqual(shaderNames(host.appended()), ["CfL_Prediction.glsl", "ravu-zoom-ar-r3.hook"]);
  host.setVideo({ width: 854, height: 480, "video-out-params/w": 854, "video-out-params/h": 480 });
  host.emit("iina.window-resized");
  host.flush();
  assert.deepEqual(shaderNames(host.properties["glsl-shaders"]), ["CfL_Prediction.glsl", "FSRCNNX_x2_16-0-4-1.glsl"]);
});

test("a video turned by a quarter is measured as it is shown", () => {
  // A portrait phone clip stored as landscape: 1080x1920 on screen already fills the window's height.
  const host = createHost({ video: { "video-out-params/rotate": 90, "osd-width": 2560, "osd-height": 1920 } });
  host.start();
  assert.deepEqual(host.appended(), []);
});

test("the next file with the same chain leaves the shaders where they are", () => {
  const host = createHost();
  host.start();
  const before = host.commands.length;
  host.startFile();
  host.emit("mpv.video-reconfig");
  assert.deepEqual(host.commands.slice(before), []);
  assert.equal(host.properties["glsl-shaders"].length, 2);
  host.emit("iina.window-will-close");
  assert.deepEqual(host.properties["glsl-shaders"], [], "they are still removed at the end");
});

test("live action on an 8-bit SDR clip appends the prescaler and CfL from the plugin folder", () => {
  const host = createHost();
  host.start();
  assert.deepEqual(shaderNames(host.appended()), ["CfL_Prediction.glsl", "ravu-zoom-ar-r3.hook"]);
  assert.equal(host.appended()[0].startsWith(SHADER_DIR), true, "shaders resolve inside the plugin");
  assert.equal(host.properties.sharpen, 0);
  assert.equal(host.properties.deband, "yes");
});

test("playlist moves to a 10-bit HDR clip and deband is switched back off", () => {
  const host = createHost();
  host.start();
  assert.equal(host.properties.deband, "yes");
  host.setVideo({ "video-params/hw-pixelformat": "p010", "video-params/gamma": "pq", "video-params/sig-peak": 10 });
  host.emit("mpv.video-reconfig");
  assert.equal(host.properties.deband, "no");
});

test("shaders are only ever appended and removed one by one", () => {
  const host = createHost();
  host.start();
  host.emit("iina.window-resized");
  for (const command of host.commands) {
    if (command[0] === "change-list") {
      assert.equal(command[1], "glsl-shaders");
      assert.ok(["append", "remove"].includes(command[2]), `unexpected action ${command[2]}`);
    }
  }
  assert.equal(host.sets.some(([prop]) => prop === "glsl-shaders"), false);
});

test("an mpv360 shader in the list suppresses every prescaler", () => {
  const host = createHost({ shaders: [`${HOME}/shaders/mpv360.glsl`] });
  host.start();
  assert.deepEqual(host.appended(), []);
  assert.equal(host.properties.deband, "no");
});

test("unload removes only the plugin's own shaders and restores the player's own values", () => {
  const host = createHost({ shaders: [] });
  host.start();
  const ours = host.appended();
  assert.equal(ours.length, 2);
  host.emit("iina.window-will-close");
  assert.deepEqual(host.removed(), ours);
  assert.deepEqual(host.properties["glsl-shaders"], []);
  assert.equal(host.properties.sharpen, 0.5);
  assert.equal(host.properties.deband, "no");
  assert.equal(host.properties.dscale, "mitchell");
});

test("a source that fills the window writes no mpv properties at all", () => {
  const host = createHost({
    video: { width: 3840, height: 2160, "video-out-params/w": 3840, "video-out-params/h": 2160 },
  });
  host.start();
  assert.deepEqual(host.appended(), []);
  assert.deepEqual(host.sets, []);
});

test("A/B bypass drops the plugin's shaders and restores the original scaler settings", () => {
  const host = createHost();
  host.start();
  const before = host.appended().length;
  host.events["sidebar:toggleCompare"]();
  host.flush();
  assert.equal(host.removed().length, before);
  assert.deepEqual(host.properties["glsl-shaders"], []);
  assert.equal(host.properties.dscale, "mitchell");
  assert.equal(host.properties.sharpen, 0.5);
});

test("VR switching on mid-playback removes the upscaler entries", () => {
  const host = createHost();
  host.start();
  const ours = host.appended();
  assert.deepEqual(shaderNames(ours), ["CfL_Prediction.glsl", "ravu-zoom-ar-r3.hook"]);

  const vrShader = `${HOME}/shaders/mpv360.glsl`;
  host.properties["glsl-shaders"].push(vrShader);
  host.emit("mpv.glsl-shaders.changed");

  assert.deepEqual(host.properties["glsl-shaders"], [vrShader]);
  assert.deepEqual(host.removed(), ours);
  assert.equal(host.properties.sharpen, 0.5, "the player's own values come back for VR");
});

test("VR switching off mid-playback restores exactly the same shader list", () => {
  const host = createHost();
  host.start();
  const ours = host.appended();
  const vrShader = `${HOME}/shaders/mpv360.glsl`;

  host.properties["glsl-shaders"].push(vrShader);
  host.emit("mpv.glsl-shaders.changed");
  assert.deepEqual(host.properties["glsl-shaders"], [vrShader]);

  host.properties["glsl-shaders"] = host.properties["glsl-shaders"].filter((p) => p !== vrShader);
  host.emit("mpv.glsl-shaders.changed");

  assert.deepEqual(host.properties["glsl-shaders"], ours);
  assert.deepEqual(host.appended().slice(-2), ours);
});

test("a shader list read back as one string keeps a path that has a comma in it", () => {
  // mpv prints a path list as one string joined by ':' (m_option.c, OPTION_PATH_SEPARATOR), so a path
  // in it may contain a comma. Splitting that value on commas would cut this path in half, the VR
  // guard would miss the shader and the prescalers would be appended on top of mpv360's.
  const vrShader = `${HOME}/Shaders, v2/mpv360.glsl`;
  const host = createHost({
    shadersUnavailable: true,
    video: { "glsl-shaders": `${HOME}/shaders/CfL_Prediction.glsl:${vrShader}` },
  });
  host.start();
  assert.deepEqual(host.appended(), []);
  assert.deepEqual(host.properties["glsl-shaders"], []);
});

test("a shader notification that changes nothing issues no further commands", () => {
  const host = createHost();
  host.start();
  const settled = host.commands.length;
  host.emit("mpv.glsl-shaders.changed");
  host.emit("mpv.glsl-shaders.changed");
  assert.equal(host.commands.length, settled);
});

test("a removal mpv refuses is retried instead of the shader being forgotten", () => {
  // mpv can refuse a change-list command while it swaps filters. Dropping the path from the owned
  // set on that failure left our own shader looking like somebody else's, so it was never removed
  // again and the next plan appended a second copy on top of it.
  const host = createHost({ failRemoves: 2 });
  host.start();
  const ours = host.appended();
  assert.equal(ours.length, 2);

  host.events["sidebar:toggleCompare"]();
  host.flush();
  assert.deepEqual(host.properties["glsl-shaders"], ours, "the refused removals leave the list as it was");

  host.events["sidebar:toggleCompare"]();
  host.flush();
  assert.deepEqual(host.properties["glsl-shaders"].slice().sort(), ours.slice().sort());
  assert.equal(host.properties["glsl-shaders"].length, ours.length, "no duplicate entries");
});

test("an append mpv refuses is retried on the next update and never reported as active", () => {
  // mpv can refuse a change-list command while it swaps filters. Committing the plan signature on
  // that refusal told the next update the chain was already in place, so the missing shader was
  // never retried and the sidebar named a shader mpv had not taken.
  const host = createHost({ failAppends: 1 });
  host.start();

  const reports = host.sidebarMessages
    .filter(([name]) => name === "update")
    .map(([, message]) => message.chain + (message.partial ? " (partial)" : ""));
  assert.equal(reports[0], "RAVU-Zoom (partial)", "only the shader mpv took is reported active");
  assert.deepEqual(shaderNames(host.properties["glsl-shaders"]), [
    "CfL_Prediction.glsl",
    "ravu-zoom-ar-r3.hook",
  ]);
  assert.equal(reports[reports.length - 1], "CfL Chroma + RAVU-Zoom");
});

test("a chain mpv keeps refusing is retried a few times and then left alone", () => {
  // The retry removes the shaders that did land, which fires a shader notification of its own, so an
  // uncapped retry would re-run the same refused chain on every update.
  const host = createHost({ failAppends: 100 });
  host.start();
  assert.deepEqual(host.properties["glsl-shaders"], [], "nothing mpv refused is in the list");

  for (let i = 0; i < 6; i++) host.emit("iina.window-resized");
  const attempts = host.appended().length;
  assert.equal(attempts, 6, "three passes of a two-shader chain, then the retry stops");

  host.emit("iina.window-resized");
  host.emit("iina.window-resized");
  assert.equal(host.appended().length, attempts, "the refused chain stops re-running itself");
});

test("a chain another script reordered is put back in order", () => {
  const host = createHost();
  host.start();
  const planned = host.properties["glsl-shaders"].slice();
  assert.equal(planned.length, 2);
  host.properties["glsl-shaders"].reverse();
  host.events["sidebar:toggleAutoOnly"]();
  host.flush();
  assert.deepEqual(host.properties["glsl-shaders"], planned);
});

test("the measured frame rate replaces a wrong or missing one from the container", () => {
  const onLargeScreen = { "osd-width": 5120, "osd-height": 2880 };
  const names = (host) => shaderNames(host.properties["glsl-shaders"]);
  const cases = [
    [1000, 24, ["CfL_Prediction.glsl"], ["CfL_Prediction.glsl", "ravu-zoom-ar-r3.hook"]],
    [undefined, 24, ["CfL_Prediction.glsl"], ["CfL_Prediction.glsl", "ravu-zoom-ar-r3.hook"]],
    [1, 60, ["CfL_Prediction.glsl", "ravu-zoom-ar-r3.hook"], ["CfL_Prediction.glsl"]],
  ];
  for (const [container, measured, first, then] of cases) {
    const host = createHost({ video: Object.assign({ "container-fps": container }, onLargeScreen) });
    host.start();
    assert.deepEqual(names(host), first, `container says ${container}`);
    host.tick();
    assert.deepEqual(names(host), first, "nothing measured yet");
    host.setVideo({ "estimated-vf-fps": measured });
    host.tick();
    assert.deepEqual(names(host), then, `measured ${measured}`);
  }
});

test("an inherited chroma scaler comes back when the plugin is switched off", () => {
  const host = createHost({ properties: { cscale: "" } });
  host.start();
  assert.notEqual(host.properties.cscale, "");
  host.events["sidebar:setMode"]({ mode: "off" });
  host.flush();
  assert.equal(host.properties.cscale, "");
});

test("a restore write mpv ignores leaves the user's value in the snapshot for the next restore", () => {
  const host = createHost();
  host.start();
  host.blockSets("sharpen", true);
  host.events["sidebar:setMode"]({ mode: "off" });
  host.flush();
  assert.equal(host.properties.sharpen, 0, "the refused restore left the plugin's value in place");
  host.blockSets("sharpen", false);
  host.events["sidebar:setMode"]({ mode: "live-action" });
  host.flush();
  host.emit("iina.window-will-close");
  assert.equal(host.properties.sharpen, 0.5);
});

test("a new file gets its own retries for a plan mpv refused for the previous one", () => {
  const host = createHost({ failAppends: 100 });
  host.start();
  for (let i = 0; i < 6; i++) host.emit("iina.window-resized");
  const attempts = host.appended().length;
  host.startFile();
  host.emit("mpv.video-reconfig");
  assert.ok(host.appended().length > attempts, "the new file retries the chain");
});

test("an option a later plan introduces is still handed back on unload", () => {
  // The first capture only knew the keys the first plan named. An HDR source asks for no deband, so
  // its plan never names the deband keys; the 8-bit clip after it does, and those values were then
  // never taken, so unload handed back everything except them.
  const deband = { "deband-iterations": 4, "deband-threshold": 48, "deband-range": 20, "deband-grain": 16 };
  const host = createHost({
    video: {
      width: 1920,
      height: 1080,
      "video-out-params/w": 1920,
      "video-out-params/h": 1080,
      "video-params/hw-pixelformat": "p010",
      "video-params/gamma": "pq",
      "video-params/sig-peak": 10,
    },
    properties: deband,
  });
  host.start();
  assert.equal(host.sets.some(([prop]) => prop === "deband-iterations"), false, "HDR asks for no deband");
  assert.equal(host.properties["deband-iterations"], 4);

  host.setVideo({
    "video-params/hw-pixelformat": "",
    "video-params/pixelformat": "yuv420p",
    "video-params/gamma": "bt.1886",
    "video-params/sig-peak": 1.0,
  });
  host.emit("mpv.video-reconfig");
  assert.equal(host.properties["deband-iterations"], 1, "the 8-bit plan asks for its own deband");

  host.emit("iina.window-will-close");
  assert.deepEqual(
    Object.fromEntries(Object.keys(deband).map((key) => [key, host.properties[key]])),
    deband
  );
});

test("a silently refused append is retried and never reported as active", () => {
  const host = createHost({ failAppends: 1, silent: true });
  host.start();
  const reports = host.sidebarMessages.filter(([n]) => n === "update").map(([, m]) => m.chain);
  assert.equal(reports[0], "RAVU-Zoom");
  assert.equal(host.properties["glsl-shaders"].length, 2);
  assert.equal(reports[reports.length - 1], "CfL Chroma + RAVU-Zoom");
});

test("a silently refused removal keeps the shader owned", () => {
  const host = createHost({ failRemoves: 2, silent: true });
  host.start();
  const ours = host.appended();
  host.events["sidebar:toggleCompare"]();
  host.flush();
  host.events["sidebar:toggleCompare"]();
  host.flush();
  assert.equal(host.properties["glsl-shaders"].length, ours.length, "no duplicate entries");
});

test("a chain cleared from the list is put back on the next update", () => {
  const host = createHost();
  host.start();
  const ours = host.properties["glsl-shaders"].slice();
  host.properties["glsl-shaders"] = [];
  host.emit("iina.window-resized");
  assert.deepEqual(host.properties["glsl-shaders"], ours);
});

test("a rebuild whose appends are all refused is retried by the next ordinary update", () => {
  const host = createHost({ silent: true });
  host.start();
  const ours = host.properties["glsl-shaders"].slice();
  host.properties["glsl-shaders"] = [];
  host.failNextAppends(2);
  host.emit("iina.window-resized");
  assert.deepEqual(host.properties["glsl-shaders"], []);
  host.emit("iina.window-resized");
  assert.deepEqual(host.properties["glsl-shaders"], ours);
});

test("the shaders come back when the reused player starts another file after its window closed", () => {
  const host = createHost();
  host.start();
  host.emit("iina.window-will-close");
  assert.deepEqual(host.properties["glsl-shaders"], []);
  host.emit("iina.window-resized");
  assert.deepEqual(host.properties["glsl-shaders"], [], "late events stay blocked while closed");
  host.startFile();
  assert.deepEqual(host.properties["glsl-shaders"], [], "nothing is planned before the video is configured");
  host.emit("mpv.video-reconfig");
  assert.equal(host.properties["glsl-shaders"].length, 2);
});

test("nothing is planned between the start of a file and its first video-reconfig", () => {
  const host = createHost();
  host.start();
  const settled = host.commands.length;
  host.startFile({ "video-params/hw-pixelformat": "p010", "video-params/gamma": "pq", "video-params/sig-peak": 10 });
  for (const name of ["iina.window-resized", "mpv.osd-width.changed", "mpv.glsl-shaders.changed"]) host.emit(name);
  assert.equal(host.commands.length, settled);
  assert.equal(host.properties.deband, "yes");
  host.events["mpv.video-reconfig"]();
  assert.equal(host.properties.deband, "no", "the plan does not wait for the debounce");
});

test("a second video-reconfig corrects a size the first one still had from the previous file", () => {
  const host = createHost();
  host.start();
  host.startFile();
  host.events["mpv.video-reconfig"]();
  assert.equal(host.properties["glsl-shaders"].length, 2);
  host.setVideo({ width: 3840, height: 2160, "video-out-params/w": 3840, "video-out-params/h": 2160 });
  host.events["mpv.video-reconfig"]();
  assert.deepEqual(host.properties["glsl-shaders"], []);
});

test("the video-reconfig mpv sends as a file ends changes nothing", () => {
  const host = createHost();
  host.start();
  const settled = host.commands.length;
  host.setVideo({ "video-params/w": undefined, "video-params/gamma": "", "video-params/pixelformat": "" });
  host.emit("mpv.video-reconfig");
  assert.equal(host.commands.length, settled);
});

test("after a plugin reload during playback the window events still update the plan", () => {
  // The app repeats these events for a file that already plays, and no video-reconfig follows.
  const host = createHost();
  host.events["iina.window-loaded"]();
  host.events["iina.file-started"]();
  host.flush();
  assert.equal(host.properties["glsl-shaders"].length, 2);
  host.setVideo({ "osd-width": 1280, "osd-height": 720 });
  host.emit("iina.window-resized");
  assert.deepEqual(host.properties["glsl-shaders"], []);
});

test("an unloaded plugin takes its shaders and settings with it", () => {
  const host = createHost();
  host.start();
  host.emit("iina.plugin-will-unload");
  assert.deepEqual(host.properties["glsl-shaders"], []);
  assert.equal(host.properties.sharpen, 0.5);
  const settled = host.commands.length;
  host.emit("mpv.glsl-shaders.changed");
  assert.equal(host.commands.length, settled);
});

test("a scaler the user changes after switching Off survives the next file", () => {
  const host = createHost();
  host.start();
  host.events["sidebar:setMode"]({ mode: "off" });
  host.flush();
  host.properties.dscale = "lanczos";
  host.events["sidebar:setMode"]({ mode: "off" });
  host.flush();
  assert.equal(host.properties.dscale, "lanczos");
});

test("switching to a manual mode applies that mode's chain", () => {
  const host = createHost();
  host.start();
  host.events["sidebar:setMode"]({ mode: "text" });
  host.flush();
  assert.deepEqual(shaderNames(host.appended()).slice(-2), ["CfL_Prediction.glsl", "CAS-scaled.glsl"]);
  host.events["sidebar:setMode"]({ mode: "animation" });
  host.flush();
  assert.deepEqual(shaderNames(host.appended()).slice(-3), [
    "CfL_Prediction.glsl",
    "ArtCNN_C4F16.glsl",
    "SSimDownscaler.glsl",
  ]);
  host.events["sidebar:setMode"]({ mode: "off" });
  host.flush();
  assert.deepEqual(host.properties["glsl-shaders"], []);
});

test("a resize that keeps the chain still updates the scale in the sidebar", () => {
  const host = createHost();
  host.setVideo({
    width: 720, height: 406, "video-out-params/w": 720, "video-out-params/h": 406, "osd-width": 1656, "osd-height": 934,
  });
  host.start();
  const chain = host.properties["glsl-shaders"].slice();
  host.setVideo({ "osd-width": 3420, "osd-height": 2148 });
  host.emit("iina.window-resized");
  assert.deepEqual(host.properties["glsl-shaders"], chain);
  const [, shown] = host.sidebarMessages[host.sidebarMessages.length - 1];
  assert.equal(shown.video.viewportWidth, 3420);
  assert.equal(shown.meta.scale, 4.75);
});

const shownIn = (host) => host.sidebarMessages[host.sidebarMessages.length - 1][1];

test("a shader its own size condition skips is named as idle", () => {
  const host = createHost();
  host.setVideo({
    width: 720, height: 406, "video-out-params/w": 720, "video-out-params/h": 406, "osd-width": 864, "osd-height": 488,
  });
  host.start();
  assert.match(shownIn(host).chain, /^CfL Chroma \+ NNEDI3-64 \(idle below 1\.42×\)/);
  host.setVideo({ "osd-width": 1656, "osd-height": 934 });
  host.emit("iina.window-resized");
  assert.equal(shownIn(host).chain, "CfL Chroma + NNEDI3-64");
});

test("comparing with no chain of ours leaves nothing switched on", () => {
  const host = createHost();
  host.start();
  host.events["sidebar:setMode"]({ mode: "off" });
  host.events["sidebar:toggleCompare"]();
  assert.equal(shownIn(host).tier, "off");
  host.events["sidebar:setMode"]({ mode: "live-action" });
  assert.equal(shownIn(host).tier, "live-hd");
});

test("a new file clears the last one's details until its video is known", () => {
  const host = createHost();
  host.start();
  assert.ok(shownIn(host).video);
  host.setVideo({ "video-params/w": 0 });
  host.emit("iina.file-started");
  assert.equal(shownIn(host).video, null);
  assert.equal(shownIn(host).chain, "");
});

console.log(`\nALL ${passed} PLUGIN TESTS PASSED!`);
