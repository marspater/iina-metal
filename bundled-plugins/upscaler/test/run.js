"use strict";

// Runs both suites in separate processes so a failure in one still reports the other.

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const suites = ["planner.test.js", "plugin.test.js"];
let failed = 0;

for (const suite of suites) {
  console.log(`\n== ${suite}`);
  const result = spawnSync(process.execPath, [path.join(__dirname, suite)], { stdio: "inherit" });
  if (result.status !== 0) failed += 1;
}

process.exit(failed === 0 ? 0 : 1);
