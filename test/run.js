"use strict";

// Repo-level suites for the app and the plugin contracts, in the same shape as the plugins' own
// `test/run.js`: each suite runs in its own process, so one failure still reports the others. No
// build, no player and no lock is involved; a check that needs a built bundle says so and skips.
//
//   node test/run.js            suites, then one summary line
//   node test/run.js --json     one JSON line, for a script
//
// Exit codes, so a script can tell a red tree from a broken run:
//   0  every check passed
//   1  every suite ran and at least one check failed
//   2  a suite did not finish (crash, missing file, node error), so its checks did not run

const { spawnSync } = require("node:child_process");
const path = require("node:path");
const sources = require("./sources");

const suites = [
  "vulkan-bundle.test.js",
  "driver-selection.test.js",
  "app-contracts.test.js",
  "observers.test.js",
  "window-lifecycle.test.js",
  "ui-state.test.js",
  "video-zoom.test.js",
  "native-logic.test.js",
  "plugin-host.test.js",
  "screenshot-format.test.js",
  "hdr-targets.test.js",
  "shader-lists.test.js",
  "plugin-install.test.js",
  "plugin-preferences.test.js",
  "plugin-net.test.js",
  "l10n-parity.test.js",
  "i18n-fallback.test.js",
  "history-fixes.test.js",
  "plugin-host-fixes.test.js",
  "plugin-api-fixes.test.js",
  "keybinding-fixes.test.js",
  "player-fixes.test.js",
  "media-fixes.test.js",
  "diag-fixes.test.js",
  "tooling-fixes.test.js",
  "fix-mpv.test.js",
  "fix-plugins.test.js",
  "fix-settings.test.js",
  "fix-windows.test.js",
];

const json = process.argv.includes("--json");

// When a branch is read instead of the working tree, unpack it once here rather than per suite.
const env = { ...process.env };
if (process.env.IINA_SOURCE_REF) {
  const root = sources.rootFor(process.env.IINA_SOURCE_REF);
  if (!root) {
    console.error(`test/run.js: cannot read ${process.env.IINA_SOURCE_REF}`);
    process.exit(2);
  }
  env.IINA_SOURCE_ROOT = root;
}
const totals = { suites: 0, passed: 0, failed: 0, skipped: 0, ran: 0, names: [] };
const skips = [];

for (const suite of suites) {
  const result = spawnSync(process.execPath, [path.join(__dirname, suite)], { encoding: "utf8", env: env });
  const output = (result.stdout || "") + (result.stderr || "");
  if (!json) console.log(`\n== ${suite}\n` + output.replace(/\n$/, ""));

  totals.suites += 1;
  const summary = output.match(/^SUMMARY passed=(\d+) failed=(\d+) skipped=(\d+)$/m);
  if (!summary) {
    // No summary line means the suite never reached its own report: that is a broken run, not a
    // failing check, and it must not be counted as a pass.
    totals.names.push(suite + " (did not finish)");
    continue;
  }
  totals.ran += 1;
  for (const line of output.match(/^SKIP: .*$/gm) || []) skips.push(`${suite}: ${line.slice(6)}`);
  totals.passed += Number(summary[1]);
  totals.failed += Number(summary[2]);
  totals.skipped += Number(summary[3]);
  if (Number(summary[2]) > 0) totals.names.push(suite);
}

const unfinished = totals.suites - totals.ran;
const exit = unfinished > 0 ? 2 : totals.failed > 0 ? 1 : 0;

// On a CI runner a skipped check is otherwise a line deep in a green job's log.
if (process.env.GITHUB_STEP_SUMMARY && skips.length) {
  require("node:fs").appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Skipped suite checks (${skips.length})\n\n${skips.map((skip) => "- " + skip).join("\n")}\n\n`
  );
}

if (json) {
  console.log(
    JSON.stringify({
      suites: totals.suites,
      finished: totals.ran,
      passed: totals.passed,
      failed: totals.failed,
      skipped: totals.skipped,
      failing_suites: totals.names,
      exit: exit,
    })
  );
} else if (exit === 0) {
  console.log(`\ntest/run.js: ${totals.suites} suites, ${totals.passed} passed, ${totals.skipped} skipped, all green`);
} else if (exit === 1) {
  console.log(
    `\ntest/run.js: ${totals.suites} suites, ${totals.passed} passed, ${totals.failed} failed, ` +
      `${totals.skipped} skipped — failing suites: ${totals.names.join(", ")}`
  );
} else {
  console.log(
    `\ntest/run.js: ${unfinished} of ${totals.suites} suites did not finish, ` +
      `${totals.passed} passed, ${totals.failed} failed — check the suite output above`
  );
}

process.exit(exit);
