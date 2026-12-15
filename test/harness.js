"use strict";

// Shared reporting for the repo-level suites. Every check prints PASS, a failure prints the name, the
// two values, the file it came from and any ownership note, and a check that could not run prints
// SKIP with its reason, so a suite that never inspected anything can never be read as a pass.
// `finish()` prints one machine-readable SUMMARY line and exits non-zero, which is what makes
// `node test/run.js` a build step.

var passed = 0;
var failures = [];
var skips = [];

/**
 * Compare two values as JSON. `note` is printed under a failure: where the fix lives, when the
 * failure is a defect on this tree rather than a broken check.
 */
function check(name, actual, expected, note) {
  var a = JSON.stringify(actual);
  var e = JSON.stringify(expected);
  if (a === e) return pass(name);
  failures.push(name + "\n    expected " + e + "\n    got      " + a + (note ? "\n    note     " + note : ""));
}

/** Assert a condition, quoting `detail` (the observed value or the offending source line) on failure. */
function ok(name, condition, detail, note) {
  if (condition) return pass(name);
  failures.push(name + (detail === undefined ? "" : "\n    got      " + detail) + (note ? "\n    note     " + note : ""));
}

/** Assert a truthy match of `regex` in `text`; used for source inspection. */
function match(name, text, regex, note) {
  var m = text.match(regex);
  if (m) return pass(name);
  failures.push(name + "\n    no match for " + regex + (note ? "\n    note     " + note : ""));
}

function pass(name) {
  passed += 1;
  console.log("PASS: " + name);
}

/** Record a check that could not run. A skip is not a pass and is printed with its reason. */
function skip(name, reason) {
  skips.push([name, reason]);
  console.log("SKIP: " + name + " — " + reason);
}

function finish(title) {
  if (failures.length) {
    console.error("\n" + failures.length + " FAILED, " + passed + " passed, " + skips.length + " skipped\n");
    failures.forEach(function (f, i) {
      console.error("  " + (i + 1) + ". " + f + "\n");
    });
  } else {
    console.log("\nALL " + passed + " " + title + " PASSED" + (skips.length ? " (" + skips.length + " skipped)" : ""));
  }
  // Read by test/run.js, which adds the suites up into one line and one exit code.
  console.log("SUMMARY passed=" + passed + " failed=" + failures.length + " skipped=" + skips.length);
  process.exit(failures.length === 0 ? 0 : 1);
}

module.exports = {
  check: check,
  ok: ok,
  match: match,
  skip: skip,
  finish: finish,
};
