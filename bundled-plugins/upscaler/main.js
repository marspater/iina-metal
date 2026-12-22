"use strict";
(() => {
  const planner = require("./planner.js");

  const {
    core,
    console,
    mpv,
    file,
    utils,
    sidebar,
    menu,
    input,
    preferences,
    event: iinaEvent,
  } = iina;

  const PLUGIN_SHADERS_DIR = "@plugin/shaders";

  function readPref(key, fallback) {
    try {
      const v = preferences.get(key);
      return v === undefined || v === null || v === "" ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function readBoolPref(key, fallback) {
    const v = readPref(key, fallback);
    if (typeof v === "boolean") return v;
    return v === true || v === "true" || v === 1 || v === "1";
  }

  function savePref(key, value) {
    try {
      preferences.set(key, value);
      preferences.sync();
    } catch (e) {
      console.warn(`Upscaler: failed to save ${key}: ${e}`);
    }
  }

  function loadMode() {
    const raw = String(readPref("mode", "live-action"));
    return planner.VALID_MODES.includes(raw) ? raw : "live-action";
  }

  function loadHdScaler() {
    const raw = String(readPref("hdScaler", planner.MODE_SCALERS.liveActionHd));
    return planner.VALID_HD_SCALERS.includes(raw) ? raw : planner.MODE_SCALERS.liveActionHd;
  }

  function loadLowResScaler() {
    const raw = String(readPref("lowResScaler", planner.MODE_SCALERS.liveActionLowRes));
    return planner.VALID_LOWRES_SCALERS.includes(raw)
      ? raw
      : planner.MODE_SCALERS.liveActionLowRes;
  }

  function resolveBundledShaderPath(fileName) {
    const raw = `${PLUGIN_SHADERS_DIR}/${fileName}`;
    try {
      const resolved = utils && typeof utils.resolvePath === "function" ? utils.resolvePath(raw) : null;
      if (typeof resolved === "string" && resolved.length > 0) return resolved;
    } catch (e) {
      // Fall back to the tilde path.
    }
    return raw;
  }

  function safeSetMpv(prop, value) {
    try {
      mpv.set(prop, value);
      return true;
    } catch (e) {
      console.warn(`Upscaler: mpv.set(${prop}, ${value}) skipped: ${e}`);
      return false;
    }
  }

  function safeMpvCommand(name, args) {
    try {
      mpv.command(name, args);
      return true;
    } catch (e) {
      console.warn(`Upscaler: mpv.command(${name}) skipped: ${e}`);
      return false;
    }
  }

  function safeGetMpvNumber(prop) {
    try {
      const n = mpv.getNumber(prop);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch (e) {
      return 0;
    }
  }

  function safeGetMpvString(prop) {
    try {
      return mpv.getString(prop) || "";
    } catch (e) {
      return "";
    }
  }

  function safeGetExistingShaders() {
    try {
      const list = mpv.getNative("glsl-shaders");
      if (Array.isArray(list)) return list.map(String);
    } catch (e) {
      // Fall back to string representation.
    }
    const raw = safeGetMpvString("glsl-shaders");
    return raw ? raw.split(":").filter(Boolean) : [];
  }

  function safeOsd(msg) {
    try {
      core.osd(msg);
    } catch (e) {
      // Window not ready.
    }
  }

  const state = {
    mode: loadMode(),
    hdScaler: loadHdScaler(),
    lowResScaler: loadLowResScaler(),
    autoOnlyWhenNeeded: readBoolPref("autoOnlyWhenNeeded", true),
    bypassCompare: false,
    lastPlan: null,
    video: null,
    compareKey: "",
  };

  // Track ONLY the shader paths appended by this plugin so we never call `clr` or `set`
  // on glsl-shaders and never disturb other plugins' or user shaders (e.g. mpv360.glsl).
  let ownedShaderPaths = [];
  let updateTimer = null;
  let prefTimer = null;
  let windowClosed = false;
  // False from the start of a file until mpv has configured its video. Plans asked for in between would
  // describe the previous file, and the plan made on video-reconfig covers them.
  let videoReady = true;
  let lastPrefSig = "";
  let lastPlanSig = "";
  // A chain mpv keeps refusing is retried a few times, then left to the next real change: the
  // removals our own retry makes fire shader notifications, so an uncapped retry would re-run
  // itself every update.
  const MAX_CHAIN_RETRIES = 3;
  let failedPlanSig = "";
  let failedPlanCount = 0;

  function prefSignature() {
    return [
      loadMode(),
      loadHdScaler(),
      loadLowResScaler(),
      readBoolPref("autoOnlyWhenNeeded", true),
    ].join("|");
  }

  function hasVideoParams() {
    return safeGetMpvNumber("video-params/w") > 0;
  }

  function readVideoInfo() {
    // Prefer post-filter video-out-params so VR2D-flattened output is measured accurately.
    let width = safeGetMpvNumber("video-out-params/w") || safeGetMpvNumber("width");
    let height = safeGetMpvNumber("video-out-params/h") || safeGetMpvNumber("height");
    if (!(width > 0) || !(height > 0)) {
      width = Number(core.status.videoWidth) || 0;
      height = Number(core.status.videoHeight) || 0;
    }
    // These sizes are from before the renderer turns the picture.
    if (safeGetMpvNumber("video-out-params/rotate") % 180 === 90) [width, height] = [height, width];

    const viewportWidth = safeGetMpvNumber("osd-width");
    const viewportHeight = safeGetMpvNumber("osd-height");
    if (width <= 0 || height <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
      return null;
    }

    // The container's frame rate can be wrong. mpv measures the real one once some frames have played.
    const measuredFps = safeGetMpvNumber("estimated-vf-fps");

    return {
      width: Math.round(width),
      height: Math.round(height),
      viewportWidth: Math.round(viewportWidth),
      viewportHeight: Math.round(viewportHeight),
      pixelFormat: safeGetMpvString("video-params/pixelformat"),
      hwPixelFormat: safeGetMpvString("video-params/hw-pixelformat"),
      gamma: safeGetMpvString("video-params/gamma"),
      primaries: safeGetMpvString("video-params/primaries"),
      sigPeak: safeGetMpvNumber("video-params/sig-peak"),
      fps: measuredFps || safeGetMpvNumber("container-fps"),
      fpsMeasured: measuredFps > 0,
    };
  }

  // mpv.command does not throw when mpv refuses a command, so the list itself says what happened.
  function removeOwnedShaders() {
    const remaining = [];
    for (const shaderPath of ownedShaderPaths) {
      const sent = safeMpvCommand("change-list", ["glsl-shaders", "remove", shaderPath]);
      if (!sent || safeGetExistingShaders().includes(shaderPath)) {
        remaining.push(shaderPath);
      }
    }
    const removedAll = remaining.length === 0;
    ownedShaderPaths = remaining;
    return removedAll;
  }

  // The player's own values for every property the plugin touches, captured before the first write
  // so the plugin can put back exactly what it found when it stops handling the file.
  let originalMpv = null;

  function captureOriginalMpv(opts) {
    if (originalMpv === null) originalMpv = {};
    for (const key of Object.keys(opts)) {
      if (Object.prototype.hasOwnProperty.call(originalMpv, key)) continue;
      try {
        // As a string: mpv reports an inherited `cscale` as the number 0, which it then refuses to take back.
        const value = mpv.getString(key);
        if (typeof value === "string") originalMpv[key] = value;
      } catch (e) {
        // Property not readable; it stays out of the restore set.
      }
    }
  }

  function restoreOriginalMpv() {
    if (originalMpv === null) return;
    // mpv.set does not throw on a refusal, so the value read back says whether the write took. A key
    // that did not restore stays in the snapshot: capturing it again would record our value as the user's.
    const left = {};
    for (const key of Object.keys(originalMpv)) {
      let restored = safeSetMpv(key, originalMpv[key]);
      if (restored) {
        try {
          restored = mpv.getString(key) === originalMpv[key];
        } catch (e) {
          // Not readable back; the write is taken as done.
        }
      }
      if (!restored) left[key] = originalMpv[key];
    }
    // Later changes of the user's own are not ours to undo on the next forced update.
    originalMpv = Object.keys(left).length > 0 ? left : null;
  }

  function applyMpvOptions(opts) {
    if (!opts) {
      restoreOriginalMpv();
      return;
    }
    captureOriginalMpv(opts);
    for (const key of Object.keys(opts)) {
      safeSetMpv(key, opts[key]);
    }
  }

  function applyPlan(showOSD = false) {
    if (windowClosed) return;
    try {
      const video = readVideoInfo();
      state.video = video;

      // Inspect shaders excluding our own so we can detect external shaders like mpv360.glsl.
      const ownedSet = new Set(ownedShaderPaths);
      const externalShaders = safeGetExistingShaders().filter((p) => !ownedSet.has(p));

      const plan = planner.planUpscaling({
        mode: state.mode,
        bypassCompare: state.bypassCompare,
        autoOnlyWhenNeeded: state.autoOnlyWhenNeeded,
        hdScaler: state.hdScaler,
        lowResScaler: state.lowResScaler,
        existingShaders: externalShaders,
        video,
      });

      if (plan.tier !== "compare") state.bypassCompare = false;

      const chain = [];
      for (let i = 0; i < plan.shaderFiles.length; i++) {
        const shaderPath = resolveBundledShaderPath(plan.shaderFiles[i]);
        if (file && typeof file.exists === "function" && !file.exists(shaderPath)) {
          console.warn(`Upscaler: missing vendored shader ${shaderPath}`);
          continue;
        }
        chain.push({ path: shaderPath, name: plan.shortNames[i] });
      }

      const planSig = JSON.stringify({
        tier: plan.tier,
        paths: chain.map((entry) => entry.path),
        mpv: plan.mpv,
      });

      // A resize that keeps the chain returns early below, but the sidebar still shows the new scale.
      if (state.lastPlan) state.lastPlan.meta = plan.meta;

      // A shader the user or a script cleared from the list leaves the signature unchanged.
      const listed = safeGetExistingShaders();
      if (!showOSD && planSig === lastPlanSig && ownedShaderPaths.every((p) => listed.includes(p))) {
        updateSidebar();
        return;
      }

      if (!showOSD && planSig === failedPlanSig && failedPlanCount >= MAX_CHAIN_RETRIES) {
        updateSidebar();
        return;
      }

      // A rebuild that fails part-way must not leave the old signature standing as "in place".
      lastPlanSig = "";

      // The next file often needs the same chain. Taking it out and putting it back would show a frame without it.
      const ownedInList = listed.filter((p) => ownedSet.has(p));
      const inPlace = chain.length === ownedShaderPaths.length && chain.length === ownedInList.length &&
        chain.every((entry, i) => entry.path === ownedInList[i]);

      // List etiquette: remove ONLY our own previously appended shaders, then append ours.
      const removedAll = inPlace || removeOwnedShaders();
      applyMpvOptions(plan.mpv);

      // Only the shaders mpv accepted are ours to remove later and are named as active.
      const attachedPaths = [];
      const activeNames = inPlace ? chain.map((entry) => entry.name) : [];
      for (const entry of inPlace ? [] : chain) {
        if (
          safeMpvCommand("change-list", ["glsl-shaders", "append", entry.path]) &&
          safeGetExistingShaders().includes(entry.path)
        ) {
          attachedPaths.push(entry.path);
          activeNames.push(entry.name);
        }
      }
      // Anything the removal step could not take out is still in the list and still ours, so it has
      // to stay in the set we try to remove next time.
      ownedShaderPaths = ownedShaderPaths.concat(attachedPaths);
      // A refused append, or a shader left behind in the list, means the chain is not the plan, so
      // the signature stays uncommitted and the next update runs the plan again instead of settling
      // on a chain that is missing a shader.
      if (removedAll && activeNames.length === chain.length) {
        lastPlanSig = planSig;
        failedPlanSig = "";
        failedPlanCount = 0;
      } else if (failedPlanSig === planSig) {
        failedPlanCount += 1;
      } else {
        failedPlanSig = planSig;
        failedPlanCount = 1;
      }
      const partial = activeNames.length < plan.shaderFiles.length;
      state.lastPlan = Object.assign({}, plan, { activeNames, partial });

      if (showOSD) {
        if (plan.tier === "compare") {
          safeOsd("A/B Compare: ORIGINAL (Shaders Off)");
        } else if (plan.tier === "vr-bypass") {
          safeOsd("Upscaler: paused while VR360 is on");
        } else if (plan.shaderFiles.length > 0) {
          const debandTag = plan.mpv && plan.mpv.deband === "yes" ? " + Deband" : "";
          const names = activeNames.length > 0 ? planner.describeChain(activeNames, plan.meta) : "no shader attached";
          const partialTag = partial ? " (partial)" : "";
          safeOsd(`Upscaler: ${names}${debandTag}${partialTag}`);
        } else if (plan.tier === "standby") {
          safeOsd("Upscaler: Standby (window not larger than video)");
        } else {
          safeOsd("Upscaler: Off (mpv’s own scalers)");
        }
      }

      updateSidebar();
    } catch (error) {
      console.error("Upscaler: failed to apply plan:", error);
      if (showOSD) safeOsd("Upscaler: error applying shaders");
    }
  }

  function scheduleUpdate(force = false) {
    if (windowClosed || !videoReady) return;
    if (force) lastPlanSig = "";
    if (updateTimer !== null) clearTimeout(updateTimer);
    updateTimer = setTimeout(() => {
      updateTimer = null;
      if (windowClosed || !videoReady) return;
      applyPlan(false);
    }, 100);
  }

  function teardown() {
    if (updateTimer !== null) {
      clearTimeout(updateTimer);
      updateTimer = null;
    }
    if (prefTimer !== null) {
      clearInterval(prefTimer);
      prefTimer = null;
    }
    removeOwnedShaders();
    restoreOriginalMpv();
  }

  function toggleCompare() {
    state.bypassCompare = !state.bypassCompare;
    lastPlanSig = "";
    applyPlan(true);
  }

  function accentColor() {
    try {
      return core.getTheme().accentColor;
    } catch (e) {
      return null;
    }
  }

  function updateSidebar() {
    if (windowClosed) return;
    try {
      const plan = state.lastPlan;
      sidebar.postMessage("update", {
        mode: state.mode,
        hdScaler: state.hdScaler,
        lowResScaler: state.lowResScaler,
        autoOnlyWhenNeeded: state.autoOnlyWhenNeeded,
        bypassCompare: state.bypassCompare,
        video: state.video,
        tier: plan ? plan.tier : "standby",
        chain: plan ? planner.describeChain(plan.activeNames, plan.meta) : "",
        partial: !!plan && plan.partial,
        deband: plan && plan.mpv ? plan.mpv.deband : "no",
        meta: plan ? plan.meta : null,
        compareKey: state.compareKey,
        accent: accentColor(),
      });
    } catch (e) {
      // Sidebar not open yet.
    }
  }

  function pickFreeShortcut(candidates) {
    try {
      const taken = input.getAllKeyBindings() || {};
      for (const code of candidates) {
        if (!taken[input.normalizeKeyCode(code)]) return code;
      }
    } catch (e) {
      return null;
    }
    return null;
  }

  function syncPreferencesFromSettings() {
    if (windowClosed) return;
    const sig = prefSignature();
    if (sig === lastPrefSig) return;
    lastPrefSig = sig;
    state.bypassCompare = false;
    state.mode = loadMode();
    state.hdScaler = loadHdScaler();
    state.lowResScaler = loadLowResScaler();
    state.autoOnlyWhenNeeded = readBoolPref("autoOnlyWhenNeeded", true);
    lastPlanSig = "";
    applyPlan(false);
  }

  function everyTwoSeconds() {
    syncPreferencesFromSettings();
    // The plan for the first frame had to trust the container's frame rate.
    if (state.video && !state.video.fpsMeasured && safeGetMpvNumber("estimated-vf-fps") > 0) scheduleUpdate(false);
  }

  // The player is reused for the next file after its window closed; teardown ended the timers.
  function reopenWindow() {
    if (!windowClosed) return;
    windowClosed = false;
    if (prefTimer === null) prefTimer = setInterval(everyTwoSeconds, 2000);
  }

  function initializePlugin() {
    lastPrefSig = prefSignature();

    iinaEvent.on("iina.window-loaded", () => {
      sidebar.loadFile("sidebar.html");

      sidebar.onMessage("ready", () => {
        applyPlan(false);
      });

      sidebar.onMessage("setMode", (msg) => {
        if (!msg || !planner.VALID_MODES.includes(msg.mode)) return;
        state.bypassCompare = false;
        state.mode = msg.mode;
        savePref("mode", state.mode);
        lastPrefSig = prefSignature();
        lastPlanSig = "";
        applyPlan(true);
      });

      sidebar.onMessage("setHdScaler", (msg) => {
        if (!msg || !planner.VALID_HD_SCALERS.includes(msg.scaler)) return;
        state.bypassCompare = false;
        state.hdScaler = msg.scaler;
        savePref("hdScaler", state.hdScaler);
        lastPrefSig = prefSignature();
        lastPlanSig = "";
        applyPlan(true);
      });

      sidebar.onMessage("setLowResScaler", (msg) => {
        if (!msg || !planner.VALID_LOWRES_SCALERS.includes(msg.scaler)) return;
        state.bypassCompare = false;
        state.lowResScaler = msg.scaler;
        savePref("lowResScaler", state.lowResScaler);
        lastPrefSig = prefSignature();
        lastPlanSig = "";
        applyPlan(true);
      });

      sidebar.onMessage("toggleAutoOnly", () => {
        state.bypassCompare = false;
        state.autoOnlyWhenNeeded = !state.autoOnlyWhenNeeded;
        savePref("autoOnlyWhenNeeded", state.autoOnlyWhenNeeded);
        lastPrefSig = prefSignature();
        lastPlanSig = "";
        applyPlan(true);
      });

      sidebar.onMessage("toggleCompare", () => {
        toggleCompare();
      });

      iinaEvent.on("iina.file-started", () => {
        reopenWindow();
        state.bypassCompare = false;
        // A new file earns a fresh set of retries for the same plan.
        failedPlanSig = "";
        failedPlanCount = 0;
        // Reloading the plugins sends this for a file that already plays, and no video-reconfig follows.
        videoReady = hasVideoParams();
        if (!videoReady) {
          // The last file's size and chain are not this one's.
          state.video = null;
          state.lastPlan = null;
          updateSidebar();
        }
      });
      // Plan at once, so the chain is in place for the first frame. mpv sends this twice for a file, and
      // video-out-params can still hold the previous file's size the first time, so every one counts. It
      // also sends one as a file ends, when there are no params to plan from.
      iinaEvent.on("mpv.video-reconfig", () => {
        if (!hasVideoParams()) return;
        if (!videoReady) lastPlanSig = "";
        videoReady = true;
        if (updateTimer !== null) clearTimeout(updateTimer);
        updateTimer = null;
        applyPlan(false);
      });
      // Another plugin or the user adding or removing a shader changes the plan: VR switching on
      // mid-playback must drop the prescalers, and switching off must bring them back. Our own
      // append and remove fire this too, and the plan signature in applyPlan stops the rebuild when
      // the list already matches, so it settles after one pass.
      iinaEvent.on("mpv.glsl-shaders.changed", () => scheduleUpdate(false));
      iinaEvent.on("iina.window-resized", () => scheduleUpdate(false));
      iinaEvent.on("iina.window-size-adjusted", () => scheduleUpdate(false));
      iinaEvent.on("iina.window-fs.changed", () => scheduleUpdate(false));
      iinaEvent.on("iina.window-screen.changed", () => scheduleUpdate(false));
      iinaEvent.on("mpv.osd-width.changed", () => scheduleUpdate(false));
      iinaEvent.on("mpv.osd-height.changed", () => scheduleUpdate(false));

      scheduleUpdate(true);
      prefTimer = setInterval(everyTwoSeconds, 2000);
    });

    const stop = () => {
      windowClosed = true;
      teardown();
    };
    iinaEvent.on("iina.window-will-close", stop);
    // Disabled, reloaded or updated: the next copy would take shaders left behind for somebody else's.
    iinaEvent.on("iina.plugin-will-unload", stop);

    const sidebarKey = pickFreeShortcut(["Alt+Shift+u", "Meta+Alt+u"]);
    menu.addItem(
      menu.item(
        "Open Upscaler Sidebar",
        () => {
          sidebar.show();
        },
        sidebarKey ? { keyBinding: sidebarKey } : {}
      )
    );

    const compareKey = pickFreeShortcut(["Alt+Shift+b", "Meta+Alt+b"]);
    state.compareKey = { "Alt+Shift+b": "⌥⇧B", "Meta+Alt+b": "⌥⌘B" }[compareKey] || "";
    menu.addItem(
      menu.item(
        "A/B Compare Original vs Upscaled",
        () => {
          toggleCompare();
        },
        compareKey ? { keyBinding: compareKey } : {}
      )
    );
  }

  try {
    initializePlugin();
  } catch (error) {
    console.error("Upscaler: failed to initialize:", error);
  }
})();
