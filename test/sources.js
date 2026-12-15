"use strict";

// Source walking for the repo-level suites. The app has no test target, so several contracts are
// checked by reading the sources: which options the app can name, which properties it writes, and
// when it writes them. Only files with a text extension are read, so the icons that happen to hold
// the bytes CGL are never mistaken for a call.

const fs = require("node:fs");
const path = require("node:path");

const REPO = path.resolve(__dirname, "..");

const TEXT_EXTENSIONS = new Set([
  ".swift",
  ".m",
  ".mm",
  ".h",
  ".c",
  ".js",
  ".html",
  ".json",
  ".plist",
  ".strings",
  ".stringsdict",
  ".xib",
  ".storyboard",
  ".css",
  ".entitlements",
  ".xcconfig",
  ".pbxproj",
  ".scheme",
  ".md",
]);

/** Directories that hold code and configuration; `deps` is a binary drop and `test` holds the tests. */
const ROOTS = ["iina", "OpenInIINA", "browser", "Configs", "iina-cli"];

function walk(directory, out) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "deps" || entry.name === "test" || entry.name === ".git") continue;
      walk(full, out);
    } else if (TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

/** Every text file of the app sources, with the project file, as absolute paths. */
function textFiles() {
  const files = [];
  for (const root of ROOTS) walk(path.join(REPO, root), files);
  files.push(path.join(REPO, "iina.xcodeproj", "project.pbxproj"));
  return files;
}

/** The Swift files of the app, as absolute paths. */
function swiftFiles() {
  return textFiles().filter((file) => file.endsWith(".swift"));
}

function read(relative) {
  return fs.readFileSync(path.join(REPO, relative), "utf8");
}

/** 1-based line number of a match offset, for failure messages. */
function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

/**
 * Every `match` of `regex` in every file, as `{ file, line, text }`. The regex is applied to a copy
 * with the global flag so partial matches cannot loop.
 */
function find(regex, files) {
  const hits = [];
  for (const file of files || textFiles()) {
    const text = fs.readFileSync(file, "utf8");
    const scan = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g");
    let m;
    while ((m = scan.exec(text)) !== null) {
      hits.push({
        file: path.relative(REPO, file),
        line: lineAt(text, m.index),
        text: m[0].trim(),
      });
      if (m[0].length === 0) scan.lastIndex += 1;
    }
  }
  return hits;
}

module.exports = {
  REPO: REPO,
  TEXT_EXTENSIONS: TEXT_EXTENSIONS,
  textFiles: textFiles,
  swiftFiles: swiftFiles,
  read: read,
  lineAt: lineAt,
  find: find,
};
