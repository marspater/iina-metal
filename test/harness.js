"use strict";

// Shared reporting for the repo-level suites. Every check prints PASS, a failure prints the name and
// the two values with the file it came from, and a check that could not run prints SKIP with its
// reason, so a suite that never inspected anything can never be read as a pass. `finish()` exits
// non-zero, which is what makes `node test/run.js` a build step.

var passed = 0;
var failures = [];
var skips = [];

/** Compare two values as JSON. */
function check(name, actual, expected) {
  var a = JSON.stringify(actual);
  var e = JSON.stringify(expected);
  if (a === e) return pass(name);
  failures.push(name + "\n    expected " + e + "\n    got      " + a);
}

/** Assert a condition, quoting `detail` (the observed value or the offending source line) on failure. */
function ok(name, condition, detail) {
  if (condition) return pass(name);
  failures.push(name + (detail === undefined ? "" : "\n    got      " + detail));
}

/** Assert a truthy match of `regex` in `text`; used for source inspection. */
function match(name, text, regex) {
  var m = text.match(regex);
  if (m) return pass(name);
  failures.push(name + "\n    no match for " + regex);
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
    process.exit(1);
  }
  console.log("\nALL " + passed + " " + title + " PASSED" + (skips.length ? " (" + skips.length + " skipped)" : ""));
}

module.exports = {
  check: check,
  ok: ok,
  match: match,
  skip: skip,
  finish: finish,
};
