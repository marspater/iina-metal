"use strict";

// The app ships `Base.lproj` and `en.lproj` with `en` as its development region, and `UIHelper` answers
// a missing translation from the development region's table. So a key that exists only in Base does
// not fall back to anything: it comes back as its own name, in English as much as in any other
// language. That is a defect in the English table, not a missing translation, which is why this suite
// fails on it and only reports the other locales.
//
//   node test/l10n-parity.test.js
//   IINA_SOURCE_REF=wip/a11y-backlog node test/l10n-parity.test.js

const { check, match, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const DEVELOPMENT_REGION = "en";

// `"key" = "value";` and the older unquoted `key = "value";` both appear in this project.
const ENTRY = /(?:"((?:[^"\\]|\\.)*)"|([A-Za-z_][\w.$]*))\s*=\s*"((?:[^"\\]|\\.)*)"\s*;/g;

/** The keys of one `.strings` file, in file order, with comments removed. */
function keysOf(text) {
  const body = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const keys = [];
  for (const entry of body.matchAll(ENTRY)) keys.push(entry[1] !== undefined ? entry[1] : entry[2]);
  return keys;
}

/** Every `.strings` file as `locale -> table -> keys`, read from the tree or from a revision. */
function tablesAt(source) {
  const tables = new Map();
  for (const file of source.textFiles()) {
    const relative = file.slice(source.root.length + 1);
    const match = relative.match(/(?:^|\/)([\w-]+)\.lproj\/([\w.]+\.strings)$/);
    if (!match) continue;
    const [, locale, table] = match;
    const text = source.read(relative);
    if (text === null) continue;
    if (!tables.has(locale)) tables.set(locale, new Map());
    tables.get(locale).set(table, keysOf(text));
  }
  return tables;
}

const tables = tablesAt(src);
const base = tables.get("Base");
const english = tables.get(DEVELOPMENT_REGION);

if (!base || !english) {
  skip(
    "translation parity",
    "no Base.lproj and " + DEVELOPMENT_REGION + ".lproj string tables under " + src.label
  );
  finish("LOCALISATION PARITY CHECKS");
}

// ---------------------------------------------------------------------------
// The mechanism, so the failure below is attributed to the right cause
// ---------------------------------------------------------------------------

const project = src.read("iina.xcodeproj/project.pbxproj") || "";
const developmentRegion = (project.match(/developmentRegion\s*=\s*([\w-]+);/) || [])[1];
check("the development region is one the app ships a table for", developmentRegion, DEVELOPMENT_REGION);

const helper = src.read("iina/UIHelper.swift") || "";
match(
  "a missing translation is answered from the development region",
  helper,
  new RegExp('language \\?\\? "' + DEVELOPMENT_REGION + '"')
);

// ---------------------------------------------------------------------------
// The English table must carry every key Base defines
// ---------------------------------------------------------------------------

const baseKeys = base.get("Localizable.strings") || [];
const englishKeys = english.get("Localizable.strings") || [];
const englishSet = new Set(englishKeys);
const missing = baseKeys.filter((key) => !englishSet.has(key));

// A file that failed to parse would make parity true for the wrong reason.
check(
  "the Localizable tables were read rather than silently skipped",
  [baseKeys.length >= 900, englishKeys.length >= 900],
  [true, true]
);
check(
  "Base.lproj/Localizable.strings only defines keys en.lproj/Localizable.strings also defines",
  missing,
  [],
  missing.length + " key(s) exist only in Base, so they resolve to their own name in every language: " +
    missing.slice(0, 8).join(", ")
);

// Every table Base defines has to exist in English too, or its whole table falls back to keys.
const tablesWithoutEnglish = [...base.keys()].filter((table) => !english.has(table));
check("every table in Base.lproj exists in " + DEVELOPMENT_REGION + ".lproj", tablesWithoutEnglish, []);

// ---------------------------------------------------------------------------
// Reported, never failed: other locales and other tables are partial by design
// ---------------------------------------------------------------------------

const otherLocales = [...tables.keys()].filter((locale) => locale !== "Base" && locale !== DEVELOPMENT_REGION).sort();
const counts = otherLocales.map((locale) => {
  const keys = tables.get(locale).get("Localizable.strings") || [];
  const present = new Set(keys);
  return [locale, baseKeys.filter((key) => !present.has(key)).length];
});
ok("other locales were found to report on", counts.length > 0, counts.length);
if (counts.length) {
  const complete = counts.filter(([, missingKeys]) => missingKeys === 0).length;
  console.log(
    "INFO: Localizable.strings: " + complete + " of " + counts.length + " other locales carry every Base key"
  );
  console.log(
    "INFO: missing keys per locale: " +
      counts
        .map(([locale, missingKeys]) => locale + " " + missingKeys)
        .join(", ")
  );
}

for (const table of [...base.keys()].sort()) {
  if (table === "Localizable.strings" || !english.has(table)) continue;
  const englishTable = new Set(english.get(table));
  const missingInTable = (base.get(table) || []).filter((key) => !englishTable.has(key)).length;
  console.log("INFO: " + table + ": " + missingInTable + " Base key(s) absent from " + DEVELOPMENT_REGION);
}

finish("LOCALISATION PARITY CHECKS");
