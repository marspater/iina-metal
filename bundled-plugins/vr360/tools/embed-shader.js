"use strict";

/**
 * Regenerates `src/shader.js` from the vendored shader.
 *
 * mpv loads shaders from a path, and a plugin has no way to name a file inside
 * its own bundle, so the canonical `bundled-plugins/shaders/mpv360.glsl` is
 * carried into the plugin as a module of its lines. Running this keeps the two
 * identical; `node test/run.js` fails if they ever drift apart.
 *
 *   node tools/embed-shader.js
 */

var fs = require("fs");
var path = require("path");

var cannonical = path.join(__dirname, "..", "..", "shaders", "mpv360.glsl");
var target = path.join(__dirname, "..", "src", "shader.js");

var text = fs.readFileSync(cannonical, "utf8");
var lines = text.split("\n").map(function (line) {
  return "  " + JSON.stringify(line);
});

var out =
  '"use strict";\n\n' +
  "/**\n" +
  " * mpv360.glsl, verbatim, as a module.\n" +
  " *\n" +
  " * Generated from bundled-plugins/shaders/mpv360.glsl by\n" +
  " * tools/embed-shader.js -- edit that file, then run the tool. The test suite\n" +
  " * fails if this copy and the original differ.\n" +
  " */\n\n" +
  "module.exports = {\n" +
  "  text: [\n" +
  lines.join(",\n") +
  "\n  ].join(\"\\n\"),\n" +
  "};\n";

fs.writeFileSync(target, out);
console.log("wrote " + target + " (" + lines.length + " lines)");
