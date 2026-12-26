"use strict";

// Source access for the repo-level suites. The app has no test target, so several contracts are
// checked by reading the sources: which options the app can name, which properties it writes, and
// when it writes them.
//
// Two ways to read them:
//   sources.at()        the working tree
//   sources.at("wip/hdr")  that branch, without checking it out (git archive into a temp directory)
//
// The second is what lets a suite validate a fix before it merges. Only files with a text extension
// are read, so an icon that happens to hold the bytes CGL is never mistaken for a call.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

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

/** What `git archive` extracts: the scanned roots plus what suites read by name: the command-line tool and the bundled plugins. */
const ARCHIVE_PATHS = [...ROOTS, "iina-plugin", "bundled-plugins"];

const materialized = {};
const temporary = [];

process.on("exit", () => {
  for (const dir of temporary) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      // A temp directory left behind is not worth failing a suite over.
    }
  }
});

/** The directory holding one revision's sources: the repository itself, or a temp checkout of a branch. */
function rootFor(ref) {
  if (!ref) return REPO;
  // test/run.js materialises the revision once and hands every suite the same directory.
  if (process.env.IINA_SOURCE_ROOT && fs.existsSync(process.env.IINA_SOURCE_ROOT)) {
    materialized[ref] = process.env.IINA_SOURCE_ROOT;
    return materialized[ref];
  }
  if (ref in materialized) return materialized[ref];

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iina-src-"));
  // An older revision may lack a folder, and git archive refuses a path it does not have.
  const present = new Set(spawnSync("git", ["-C", REPO, "ls-tree", "--name-only", ref], { encoding: "utf8" }).stdout.split("\n"));
  const paths = [...ARCHIVE_PATHS, "iina.xcodeproj"].filter((p) => present.has(p));
  const archive = spawnSync("git", ["-C", REPO, "archive", "--format=tar", ref, ...paths], {
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (archive.status !== 0) {
    materialized[ref] = null;
    return null;
  }
  const extract = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout, maxBuffer: 1024 * 1024 * 1024 });
  if (extract.status !== 0) {
    materialized[ref] = null;
    return null;
  }
  temporary.push(dir);
  materialized[ref] = dir;
  return dir;
}

function walk(root, directory, out) {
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
      walk(root, full, out);
    } else if (TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

/** 1-based line number of a match offset, for failure messages. */
function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

/**
 * The text of one function, from its signature to its closing brace. Used to say something about one
 * decision (the HDR target, the driver choice) instead of about a whole file.
 */
function functionBody(text, signature) {
  const start = text.indexOf(signature);
  if (start < 0) return null;
  const open = text.indexOf("{", start + signature.length - 1);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return null;
}

/**
 * Whether a shell guard reports a missing input by failing the build. `guard` is the condition text,
 * and the answer is whether that guard's own `else` arm exits non-zero — a stray `exit 1` elsewhere
 * in the script does not count.
 */
function failsOnMissing(script, guard) {
  const start = script.indexOf(guard);
  if (start < 0) return false;
  const end = script.indexOf("\nfi", start);
  const block = end < 0 ? script.slice(start) : script.slice(start, end);
  const elseAt = block.search(/\n\s*else[\s;]/);
  if (elseAt < 0) return false;
  return /\bexit 1\b/.test(block.slice(elseAt));
}

/** One readable copy of the sources: the working tree, or one branch of it. */
function at(ref) {
  const root = rootFor(ref);
  const label = ref || "the working tree";
  const prefix = ref ? ref + ":" : "";

  // One read per file for the whole suite: the contract checks run a dozen patterns over the same
  // 650 files, and re-reading them for each pattern is most of the suite's runtime.
  const texts = new Map();

  function cachedRead(absolute) {
    if (!texts.has(absolute)) {
      let text = null;
      try {
        text = fs.readFileSync(absolute, "utf8");
      } catch (e) {
        text = null;
      }
      texts.set(absolute, text);
    }
    return texts.get(absolute);
  }

  return {
    ref: ref || null,
    label: label,
    root: root,

    /** A file's text, or null when it is not there. */
    read(relative) {
      if (!root) return null;
      return cachedRead(path.join(root, relative));
    },

    /** Every text file of the app sources, with the project file, as absolute paths. */
    textFiles() {
      if (!root) return [];
      const files = [];
      for (const directory of ROOTS) walk(root, path.join(root, directory), files);
      const project = path.join(root, "iina.xcodeproj", "project.pbxproj");
      if (fs.existsSync(project)) files.push(project);
      return files;
    },

    swiftFiles() {
      return this.textFiles().filter((file) => file.endsWith(".swift"));
    },

    /**
     * Every match of `regex` in `files` (default: all text files), as `{ file, line, text }` where
     * `file` names the revision when one was read.
     */
    find(regex, files) {
      const hits = [];
      for (const file of files || this.textFiles()) {
        const text = cachedRead(file);
        if (text === null) continue;
        const scan = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g");
        let m;
        while ((m = scan.exec(text)) !== null) {
          hits.push({
            file: prefix + path.relative(root, file),
            line: lineAt(text, m.index),
            text: m[0].trim(),
          });
          if (m[0].length === 0) scan.lastIndex += 1;
        }
      }
      return hits;
    },

    functionBody: functionBody,
  };
}

// Swift that keeps the defaults of a test program in memory. The real ones are one file per program name, which two runs
// at the same time would share, and which stays behind in the Preferences folder.
const memoryDefaults = `final class UserDefaults: NSObject {
  static let standard = UserDefaults()
  private var values: [String: Any] = [:]
  func set(_ value: Any, forKey key: String) { willChangeValue(forKey: key); values[key] = value; didChangeValue(forKey: key) }
  func bool(forKey key: String) -> Bool { values[key] as? Bool ?? false }
  override func value(forUndefinedKey key: String) -> Any? { values[key] }
}`;

module.exports = { memoryDefaults,
  REPO: REPO,
  TEXT_EXTENSIONS: TEXT_EXTENSIONS,
  at: at,
  rootFor: rootFor,
  functionBody: functionBody,
  failsOnMissing: failsOnMissing,
  lineAt: lineAt,
};
