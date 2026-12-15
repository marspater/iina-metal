"use strict";

// Repo-level suites for the app and the plugin contracts, in the same shape as the plugins' own
// `test/run.js`: each suite runs in its own process, so one failure still reports the others. No
// build and no player is involved; a check that needs a built bundle says so and skips.
//
//   node test/run.js

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const suites = [
  "vulkan-bundle.test.js",
  "app-contracts.test.js",
  "screenshot-format.test.js",
  "shader-lists.test.js",
  "plugin-preferences.test.js",
];

let failed = 0;

for (const suite of suites) {
  console.log(`\n== ${suite}`);
  const result = spawnSync(process.execPath, [path.join(__dirname, suite)], { stdio: "inherit" });
  if (result.status !== 0) failed += 1;
}

if (failed) console.error(`\n${failed} of ${suites.length} suites failed`);
process.exit(failed === 0 ? 0 : 1);
