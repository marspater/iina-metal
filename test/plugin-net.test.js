"use strict";

// Two ways plugin networking and plugin UI could take the app down with them:
//
//   - the Just package keeps one unlocked task table, shared by every caller of its global `Just`;
//   - a clickable overlay asks its page about each hit test while the main thread waits.
//
//   node test/plugin-net.test.js

const { ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const extension = src.read("iina/JustExtension.swift");
const overlay = src.read("iina/PluginOverlayView.swift");

if (!extension || !overlay) {
  skip("plugin networking and overlay", "the sources are not readable at " + src.label);
  finish("PLUGIN NET CHECKS");
}

ok("the app's `Just` shadows the package's shared instance", /^(?:nonisolated\(unsafe\) )?let Just = JustOf<IsolatedHTTP>\(\)/m.test(extension), "no override");
const request = src.functionBody(extension, "func request(") || "";
ok("each request gets its own session and task table", /URLSession\(configuration:/.test(request) && /HTTP\(session: session\)/.test(request), "shared");
ok("the session is invalidated, so it does not leak", /finishTasksAndInvalidate\(\)/.test(request), "never invalidated");

const hitTest = src.functionBody(overlay, "override func hitTest(") || "";
ok("waiting for the page's hit test has a deadline", !/distantFuture/.test(hitTest) && /while !finished && deadline/.test(hitTest), "unbounded wait");
ok("a page that did not answer is not waited on again", /guard isClickable, !pageIsStuck/.test(hitTest), "waits every time");

finish("PLUGIN NET CHECKS");
