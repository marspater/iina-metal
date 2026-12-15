"use strict";

// Block-based notification observers, and the two things that make one safe.
//
// A block registered with `addObserver(forName:object:queue:using:)` is retained by the notification
// center until somebody removes the token it returns. Register it and drop the token and the closure
// outlives the object it captured: with `[unowned self]` the next matching notification calls into a
// deallocated object, which is a crash, and with `[weak self]` the registration and its closure never
// go away. Three of those were fixed by hand — the window controllers, the key recorder and the
// sidebar — and the welcome window was found leaking a fourth while writing this suite, so the rule is
// a test rather than a habit.
//
// For every block registration in `iina/`, this suite requires one of:
//
//   - the token is stored, and the same file removes it: a `removeObserver` call whose surroundings
//     name the property the token went into, or the array it was appended to; or
//   - the site is on the allow-list below, with the reason it cannot be released and the invariant
//     that keeps it safe. An allow-list entry that matches nothing fails, so an exemption cannot
//     outlive the code it was written for and hide a new registration behind it.
//
// The wrappers are checked rather than exempted: `PlayerCore.observe(_:block:)` and
// `PlayerWindowController.addObserver(to:forName:object:using:)` register blocks, so their own bodies
// must store the token and remove it. That is what lets their call sites be read as safe.
//
// Not covered: `Preference.Observer` and the `prefObserver` helpers (a different mechanism, refreshed
// by key rather than by token), and KVO registrations.
//
//   node test/observers.test.js

const { check, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);

// Registration sites that are allowed to hold no token, each with the reason and the invariant.
// `site` is matched against the registration's own text, so it moves with the line.
const ALLOW_LIST = [
  {
    file: "iina/AppDelegate.swift",
    site: ".iinaGlobalKeyBindingsChanged",
    reason:
      "RemoteCommandController is a singleton (static let shared) with no deinit and is never " +
      "released, so it holds one registration for the app's lifetime and its [unowned self] cannot " +
      "dangle; capturing weakly would mean self?. on about ten implicit members across a forty-line " +
      "body that disables and re-enables the remote commands. Invariant: the type is a singleton — if " +
      "it ever becomes per-player it needs a token and a weak capture first",
  },
  {
    file: "iina/SettingsPageKeyBindings.swift",
    site: ".iinaKeyBindingChanged",
    reason:
      "registered with `using: saveToConfFile`, a method reference that retains the page, and the " +
      "settings window and its pages are cached for the app's lifetime, so the registration keeps a " +
      "page the app holds anyway. Invariant: settings pages are cached, not built per showing — if " +
      "they ever become per-use this needs a token",
  },
];

const REGISTRATION = /\.addObserver\(\s*forName:/g;

/** The text from the start of a statement up to a registration, to see what the token goes into. */
function statementTail(text, index) {
  const before = text.slice(Math.max(0, index - 500), index);
  const cut = Math.max(before.lastIndexOf(";"), before.lastIndexOf("\n\n"));
  return before.slice(cut + 1);
}

/** The name the returned token is stored in, or null when the call is made and its result dropped. */
function storedIn(tail) {
  const appended = tail.match(/([A-Za-z_]\w*)\s*\.append\([^;]*$/);
  if (appended) return appended[1];
  // The right-hand side has to be the notification centre the call is made on: `x = NotificationCenter
  // .default` or `x = NSWorkspace.shared.notificationCenter`. Without that restriction an unrelated
  // assignment on the line above (`postsFrameChangedNotifications = true`) reads as a stored token.
  const assigned = tail.match(/([A-Za-z_]\w*)\s*=\s*((?:[A-Za-z0-9_]+\.)*[A-Za-z_]\w*)\s*$/);
  if (assigned && /(NotificationCenter|notificationCenter|^center$)/.test(assigned[2])) return assigned[1];
  return null;
}

/** Whether the file removes that name, by passing it to `removeObserver` or by looping over it. */
function removesIt(text, identifier) {
  const scan = /\bremoveObserver\b/g;
  const word = new RegExp("\\b" + identifier + "\\b");
  let m;
  while ((m = scan.exec(text)) !== null) {
    const around = text.slice(Math.max(0, m.index - 400), m.index + 200);
    if (word.test(around)) return true;
  }
  return false;
}

if (!src.root) {
  skip("notification observers", "the sources are not readable at " + src.label);
  finish("NOTIFICATION OBSERVER CHECKS");
}

const files = src.swiftFiles();
ok("the app sources were read", files.length > 100, files.length + " Swift files under " + src.label);

const sites = [];
for (const file of files) {
  const relative = file.slice(src.root.length + 1);
  if (!relative.startsWith("iina/")) continue;
  const text = src.read(relative);
  if (text === null) continue;
  const scan = new RegExp(REGISTRATION.source, "g");
  let m;
  while ((m = scan.exec(text)) !== null) {
    const tail = statementTail(text, m.index);
    const line = sources.lineAt(text, m.index);
    const statement = text.slice(m.index, Math.min(text.length, m.index + 160)).split("\n")[0].trim();
    sites.push({ file: relative, line, statement, tail, identifier: storedIn(tail) });
  }
}

// Every allow-list entry has to still describe real code, so a fixed registration cannot leave an
// exemption behind that a later one hides behind.
for (const entry of ALLOW_LIST) {
  const used = sites.some((s) => s.file === entry.file && s.statement.includes(entry.site) && !s.identifier);
  ok(
    "allow-list entry still matches a registration: " + entry.file + " " + entry.site,
    used,
    "nothing matches it any more",
    "drop the entry: " + entry.reason
  );
}

const unaccounted = [];
let stored = 0;
let exempt = 0;
for (const site of sites) {
  if (site.identifier) {
    const text = src.read(site.file) || "";
    if (removesIt(text, site.identifier)) {
      stored += 1;
    } else {
      unaccounted.push(
        site.file + ":" + site.line + " stores its token in `" + site.identifier + "` and never removes it"
      );
    }
    continue;
  }
  const entry = ALLOW_LIST.find((e) => e.file === site.file && site.statement.includes(e.site));
  if (entry) exempt += 1;
  else unaccounted.push(site.file + ":" + site.line + " registers a block and drops the token: " + site.statement);
}

ok(
  "every block registration either stores and removes its token or is allow-listed",
  unaccounted.length === 0,
  unaccounted.slice(0, 6).join("\n             "),
  "store the token and remove it in deinit, or add the site to ALLOW_LIST with the invariant that " +
    "keeps it safe. A block holds its capture, so an unowned one crash-later and a weak one leaks"
);

// A token that is stored and then never removed is the same defect as a dropped one, so the count of
// registrations that survive this far has to stay well clear of zero: if the scanner stops matching
// anything, the checks above turn green for the wrong reason.
ok(
  "the scanner actually found the registrations",
  sites.length >= 20,
  sites.length + " found (stored " + stored + ", allow-listed " + exempt + ")",
  "the registration pattern or the sources changed; this suite is not inspecting what it claims to"
);

// The two wrappers register blocks themselves, so their bodies carry the same rule.
const playerCore = src.read("iina/PlayerCore.swift") || "";
const coreObserve = src.functionBody(playerCore, "func observe(_ name: Notification.Name, block:");
ok("PlayerCore has the observe wrapper the panes register through", coreObserve !== null);
if (coreObserve) {
  ok(
    "PlayerCore.observe stores the token it gets",
    /\.append\(\s*NotificationCenter\.default\.addObserver\(/.test(coreObserve.replace(/\s+/g, " ")),
    coreObserve.slice(0, 120)
  );
  const coreDeinit = src.functionBody(playerCore, "deinit {");
  ok(
    "PlayerCore removes those tokens in its deinit",
    coreDeinit !== null && /removeObserver/.test(coreDeinit),
    coreDeinit === null ? "no deinit found" : "no removeObserver in deinit"
  );
}

const playerWindow = src.read("iina/PlayerWindowController.swift") || "";
const helper = src.functionBody(playerWindow, "internal func addObserver(to notificationCenter:");
ok("PlayerWindowController has the observer helper its subclasses register through", helper !== null);
if (helper) {
  ok(
    "the helper stores the token it gets",
    /\.append\(\(notificationCenter, token\)\)/.test(helper.replace(/\s+/g, " ")),
    helper.slice(0, 140)
  );
}

check("at least one block registration is stored and removed, so this suite is not vacuous", stored > 0, true);

finish("NOTIFICATION OBSERVER CHECKS");
