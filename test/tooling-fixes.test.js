"use strict";

// The command line tool, the repo and dependency scripts, and the CI summary. Each one is run as it
// is, in a throwaway folder, with stand-ins on PATH for whatever would touch the machine: nothing is
// installed, launched, downloaded or published.
//
//   node test/tooling-fixes.test.js
//
// TOOLING_ROOT and TOOLING_DEPS point the checks at another copy of the app and dependency repos.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const root = process.env.TOOLING_ROOT || path.join(__dirname, "..");
const deps = process.env.TOOLING_DEPS || path.join(root, "..", "deps");
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tooling-fixes-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const mac = process.platform === "darwin";

function folder(...parts) {
  const dir = path.join(work, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function script(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

/** A PATH whose first folder answers the named commands with the given shell lines. */
function stubs(name, commands) {
  const bin = folder(name, "bin");
  for (const [command, body] of Object.entries(commands)) script(path.join(bin, command), "#!/bin/sh\n" + body + "\n");
  return bin + ":" + process.env.PATH;
}

const run = (command, args, options) => spawnSync(command, args, { encoding: "utf8", timeout: 60000, ...options });
const said = (r) => `status ${r.status}: ${((r.stdout || "") + (r.stderr || "")).slice(-600)}`;

// ---------------------------------------------------------------------------
// B14: the endurance row plays for the time it claims and counts across loops
// ---------------------------------------------------------------------------

// Answers the IPC of a player on a 4 second clip. FAKE_DROPS makes the drop counter read 3 for a
// while in the middle and 0 afterwards, as a counter that mpv zeroes on a loop does.
const PLAYER = `#!/usr/bin/env python3
import json, os, socket, sys, time
sock = next(a.split("=", 1)[1] for a in sys.argv if a.startswith("--mpv-input-ipc-server="))
clip = os.path.realpath(sys.argv[1])
started = time.time()
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock)
server.listen(1)
conn = server.accept()[0]
stream = conn.makefile("rw")
def send(message):
    stream.write(json.dumps(message) + "\\n")
    stream.flush()
blipped = []
for line in stream:
    command = json.loads(line)
    name, args = command["command"][0], command["command"][1:]
    elapsed = 0 if os.environ.get("FAKE_PAUSED") else time.time() - started
    values = {
        "mute": True, "volume": 0, "path": clip, "duration": 4.0, "time-pos": elapsed % 4.0,
        "video-target-params": {"gamma": "pq"}, "vo-passes": {"fresh": [{"desc": "tone mapping"}]},
        "vo-delayed-frame-count": 0,
        "frame-drop-count": 3 if os.environ.get("FAKE_DROPS") and 6 < elapsed < 8 else 0,
    }
    if os.environ.get("FAKE_BLIP") and name == "get_property" and elapsed > 2 and not blipped:
        # A count that rises and is zeroed by a loop before anything samples it
        blipped.append(True)
        for data in (2, 0):
            send({"event": "property-change", "name": "frame-drop-count", "data": data})
    send({"error": "success", "request_id": command["request_id"], "data": values.get(args[0]) if args else None})
    if name == "observe_property":
        send({"event": "property-change", "name": args[1], "data": values[args[1]]})
    if name == "quit":
        break
`;

function endurance(name, env) {
  const dir = folder(name);
  const checkout = path.join(dir, "checkout");
  script(path.join(checkout, "scripts", "hdr-check.sh"), read(path.join(root, "scripts", "hdr-check.sh")));
  script(path.join(dir, "fake.app", "Contents", "MacOS", "IINA Metal"), PLAYER);
  const media = folder(name, "scratch", "media");
  for (const clip of ["hdr10-patches.mp4", "hdr10-4k.mp4", "hlg-1080p.mp4", "sdr-1080p.mp4"]) {
    fs.writeFileSync(path.join(media, clip), "");
  }
  fs.writeFileSync(path.join(folder(name, "scratch", "locks"), "bench.lock"), "4242 hdr-check\n");
  const r = run("/bin/bash", [path.join(checkout, "scripts", "hdr-check.sh"), "--app", path.join(dir, "fake.app"),
    "--shaders", "unused.glsl", "--only", "endurance", "--endurance"], {
    env: {
      ...process.env, ...env, HOME: dir, IINA_METAL_ROOT: dir, IINA_LOCK_HELD: "4242", IINA_ACTIVATE: "",
      HDR_CHECK_ENDURANCE_SECONDS: env.SECONDS_WANTED || "6", TMPDIR: "/tmp",
      // The row ends by looking for a player left running; a real one on this machine is not ours.
      PATH: stubs(name, { ps: "exit 0" }),
    },
  });
  // A failing row keeps its session folder, and one of these fails on purpose.
  const kept = (r.stdout || "").match(/session kept in (\S*hdr-check\.\w+)/);
  if (kept) fs.rmSync(kept[1], { recursive: true, force: true });
  return r;
}

{
  const clean = endurance("endurance-clean", {});
  ok("endurance: under the bench lock it plays the whole time and passes on a clean run",
    clean.status === 0 && /PASS  hdr10-4k for 6 seconds: [56] s played, target pq, 0 dropped, 0 delayed/.test(clean.stdout),
    said(clean));
  const dropped = endurance("endurance-drops", { FAKE_DROPS: "1" });
  ok("endurance: frames dropped before a loop zeroed the counter are still reported",
    dropped.status === 1 && /FAIL  .*, 3 dropped, 0 delayed/.test(dropped.stdout), said(dropped));
  const blip = endurance("endurance-blip", { FAKE_BLIP: "1" });
  ok("endurance: a drop that a loop zeroes between two samples is still counted",
    blip.status === 1 && /FAIL  .*, 2 dropped, 0 delayed/.test(blip.stdout), said(blip));
  const paused = endurance("endurance-paused", { FAKE_PAUSED: "1", SECONDS_WANTED: "1" });
  ok("endurance: a player that played nothing does not pass a one second run",
    paused.status === 1 && /FAIL  .*: 0 s played/.test(paused.stdout), said(paused));
}

// ---------------------------------------------------------------------------
// B19 and the player's exit status: iina-cli
// ---------------------------------------------------------------------------

if (run("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) {
  skip("iina-cli arguments and exit status", "no swiftc");
} else {
  const dir = folder("cli");
  const cli = path.join(dir, "iina-cli");
  const built = run("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", cli,
    path.join(root, "iina-cli", "main.swift"), path.join(root, "iina", "Regex.swift")], { timeout: 180000 });
  ok("iina-cli compiles", built.status === 0, said(built));
  script(path.join(dir, "IINA Metal"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_OUT"\nexit 7\n');
  const media = fs.realpathSync(folder("cli", "media"));
  fs.writeFileSync(path.join(media, "part:1.mp4"), "");
  const argsOut = path.join(dir, "args");
  const launch = (...args) => {
    fs.rmSync(argsOut, { force: true });
    const r = run(cli, ["--no-stdin", "--keep-running", ...args], { cwd: media, env: { ...process.env, ARGS_OUT: argsOut } });
    return { ...r, args: fs.existsSync(argsOut) ? read(argsOut).trim().split("\n").filter((a) => a !== "--keep-running" && a !== "--no-stdin") : null };
  };

  const colon = launch("part:1.mp4");
  check("a relative file name with a colon is opened as a file", colon.args, [path.join(media, "part:1.mp4")]);
  check("iina-cli returns the player's exit status", colon.status, 7);
  const missing = launch("nope.mp4");
  ok("a missing file is named, and the player is not started for it",
    missing.status === 66 && missing.args === null && /no such file: nope\.mp4/.test(missing.stderr), said(missing));
  check("the files that exist are still opened", launch("nope.mp4", "part:1.mp4").args,
    [path.join(media, "part:1.mp4")]);
  check("a URL and the value of a single-dash option are passed on",
    launch("-AppleLanguages", "(pl)", "https://example.com/a.mp4").args,
    ["-AppleLanguages", "(pl)", "https://example.com/a.mp4"]);
}

// ---------------------------------------------------------------------------
// B26: the repo scripts
// ---------------------------------------------------------------------------

{
  const r = run("/bin/bash", [path.join(root, "scripts", "install-release.sh"), "--app"], { timeout: 5000 });
  check("install-release.sh: --app with no value prints the usage instead of looping", r.status, 2);
}

{
  const script_ = path.join(root, "scripts", "import-stock-settings.sh");
  const attempt = (name, running, ...args) => {
    const home = folder(name, "home");
    folder(name, "home", "Library", "Application Support", "test.stock");
    const r = run("/bin/bash", [script_, "--source", "test.stock", "--target", "test.fork", ...args], {
      env: {
        ...process.env, HOME: home,
        PATH: stubs(name, { lsappinfo: running ? "echo 'ASN:0x0-0x1:'" : "exit 0", defaults: "exit 0", ditto: "exit 0" }),
      },
    });
    return { ...r, wrote: fs.existsSync(path.join(home, "Library", "Application Support", "test.fork")) };
  };
  const open = attempt("import-open", true);
  ok("import-stock-settings.sh: refuses while the app is running, and writes nothing",
    open.status === 1 && !open.wrote && /is running/.test(open.stderr), said(open));
  check("import-stock-settings.sh: imports when it is closed", attempt("import-closed", false).status, 0);
  check("import-stock-settings.sh: a dry run does not ask", attempt("import-dry", true, "--dry-run").status, 0);
}

// ---------------------------------------------------------------------------
// B26, N6 and N2: the dependency scripts (the sibling repo, absent from an app-only checkout)
// ---------------------------------------------------------------------------

if (!fs.existsSync(path.join(deps, "package.sh")) || !mac) {
  skip("dependency scripts", mac ? "no dependency repo beside this one" : "macOS only");
} else {
  {
    const dir = folder("build-sh");
    script(path.join(dir, "build.sh"), read(path.join(deps, "build.sh")));
    script(path.join(dir, "buildscripts", "build-lz4.sh"), "echo built-lz4\n");
    const tools = {};
    for (const tool of ["meson", "ninja", "nasm", "cmake", "pkg-config", "perl", "aclocal"]) tools[tool] = "exit 0";
    const env = { ...process.env, PATH: stubs("build-sh", tools) };
    const typo = run("/bin/bash", [path.join(dir, "build.sh"), "arm64", "lz5"], { env });
    ok("build.sh: a mistyped package fails before anything is created",
      typo.status === 1 && /unknown package: lz5/.test(typo.stderr) && !fs.existsSync(path.join(dir, "sources")), said(typo));
    const real = run("/bin/bash", [path.join(dir, "build.sh"), "arm64", "lz4"], { env });
    ok("build.sh: a real package still builds", real.status === 0 && /built-lz4/.test(real.stdout), said(real));
  }

  // package.sh over a made-up install tree; `driverLink` is what the driver is said to link.
  const pack = (name, driverLink, moveTag) => {
    const dir = folder(name);
    script(path.join(dir, "package.sh"), read(path.join(deps, "package.sh")));
    script(path.join(dir, "fix-install-names.sh"),
      "#!/bin/sh\nmkdir -p output/arm64 && touch output/arm64/libvulkan.1.dylib output/arm64/libplacebo.dylib\n");
    script(path.join(dir, "copy-headers.sh"), "#!/bin/sh\n");
    folder(name, "install", "arm64", "lib");
    fs.writeFileSync(path.join(dir, "install", "arm64", "lib", "libvulkan_kosmickrisp.dylib"), "driver");
    const repo = folder(name, "repo");
    const git = (...args) => run("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "pinned");
    const commit = git("rev-parse", "HEAD").stdout.trim();
    if (moveTag) git("commit", "-q", "--allow-empty", "-m", "moved");
    folder(name, "sources");
    const env = [`LIBPLACEBO_COMMIT="${commit}"`];
    fs.symlinkSync(repo, path.join(dir, "sources", "libplacebo-" + commit));
    for (const dep of ["libdovi", "libjxl", "mesa", "shaderc", "spirv-headers", "spirv-tools", "vulkan-headers", "vulkan-loader"]) {
      const key = dep.toUpperCase().replace("-", "_");
      env.push(`${key}_VERSION="1"`, `${key}_COMMIT="${commit}"`);
      fs.symlinkSync(repo, path.join(dir, "sources", dep + "-1"));
    }
    fs.writeFileSync(path.join(dir, "versions.env"), env.join("\n") + "\n");
    return run("/bin/bash", [path.join(dir, "package.sh")], {
      env: {
        ...process.env,
        PATH: stubs(name, {
          otool: `[ "$1" = -L ] && { echo "$2:"; case "$2" in *kosmickrisp*) echo "  ${driverLink} (v)";; esac; }; exit 0`,
          nm: "exit 0", install_name_tool: "exit 0", codesign: "exit 0", lipo: "echo arm64",
          xcodebuild: "echo Xcode", sw_vers: "echo 0",
        }),
      },
    });
  };
  const clean = pack("pack-clean", "/usr/lib/libSystem.B.dylib", false);
  check("package.sh: a clean tree at the recorded commits packages", clean.status, 0);
  const outside = pack("pack-outside", "/opt/homebrew/lib/libx.dylib", false);
  ok("package.sh: a driver that links outside the drop is caught",
    outside.status === 1 && /links \/opt\/homebrew\/lib\/libx\.dylib/.test(outside.stderr), said(outside));
  const moved = pack("pack-moved", "/usr/lib/libSystem.B.dylib", true);
  ok("package.sh: a clone away from its recorded commit is refused",
    moved.status === 1 && /versions\.env records/.test(moved.stderr), said(moved));

  const versions = read(path.join(deps, "versions.env"));
  const cloned = [...versions.matchAll(/^([A-Z0-9_]+)_REPO=/gm)].map((m) => m[1]);
  check("every git-cloned dependency has a commit recorded",
    cloned.filter((name) => name !== "MPV" && !new RegExp(`^${name}_COMMIT="[0-9a-f]{40}"`, "m").test(versions)), []);

  {
    const dir = folder("archive", "drop", "lib");
    folder("archive", "drop", "vulkan");
    fs.writeFileSync(path.join(dir, "libmpv.2.dylib"), "mpv");
    const hash = crypto.createHash("sha256").update("mpv").digest("hex");
    const drop = path.join(work, "archive", "drop");
    fs.writeFileSync(path.join(drop, "MANIFEST.txt"),
      `built: 2026-01-02T03:04:05Z\n\n[files]\n# sha256\tbytes\tpath\n${hash}\t3\tlib/libmpv.2.dylib\n`);
    const out = path.join(work, "archive", "out");
    const packed = run("/bin/bash", [path.join(deps, "archive-drop.sh"), drop, out]);
    const archive = path.join(out, "iina-metal-drop-20260102-030405.tar.gz");
    const sha = fs.existsSync(archive) ? crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex") : "none";
    ok("archive-drop.sh: makes an archive with drop/ at its root and prints its hash",
      packed.status === 0 && packed.stdout.includes("sha256:  " + sha) &&
        /^drop\/lib\/libmpv\.2\.dylib$/m.test(run("tar", ["-tzf", archive]).stdout), said(packed));
    fs.writeFileSync(path.join(dir, "libmpv.2.dylib"), "changed");
    check("archive-drop.sh: refuses a drop that no longer matches its manifest",
      run("/bin/bash", [path.join(deps, "archive-drop.sh"), drop, out]).status, 1);
  }
}

// ---------------------------------------------------------------------------
// N1: skipped suites show in the job summary, and the suites run on a Mac
// ---------------------------------------------------------------------------

{
  const dir = folder("runner", "test");
  const runner = read(path.join(root, "test", "run.js"));
  for (const file of ["run.js", "sources.js"]) fs.writeFileSync(path.join(dir, file), read(path.join(root, "test", file)));
  for (const [, suite] of runner.matchAll(/"([\w-]+\.test\.js)"/g)) {
    fs.writeFileSync(path.join(dir, suite),
      `console.log("SKIP: a check — no compiler");console.log("SUMMARY passed=0 failed=0 skipped=1");`);
  }
  const summary = path.join(work, "summary.md");
  const r = run(process.execPath, [path.join(dir, "run.js")], { env: { ...process.env, IINA_SOURCE_REF: "", GITHUB_STEP_SUMMARY: summary } });
  ok("run.js lists each skipped check in the job summary",
    read(summary).includes("- video-zoom.test.js: a check — no compiler"), said(r));
  ok("CI runs the suites on a Mac",
    /runs-on: xcode-27\n[\s\S]{0,200}?run: node test\/run\.js/.test(read(path.join(root, ".github", "workflows", "ci.yml"))));
}

// ---------------------------------------------------------------------------
// B27 and the contributor list
// ---------------------------------------------------------------------------

{
  const left = [];
  if (fs.existsSync(path.join(root, "browser", "Firefox_Open_In_IINA"))) left.push("browser/Firefox_Open_In_IINA");
  const referring = [".gitignore", "iina/AppData.swift", "iina/SettingsLocalization.swift", "iina/SettingsPageUtilities.swift",
    ...fs.readdirSync(path.join(root, "iina")).filter((d) => d.endsWith(".lproj")).map((d) => `iina/${d}/Localizable.strings`)];
  for (const file of referring) if (/firefox/i.test(read(path.join(root, file)))) left.push(file);
  check("nothing refers to the removed Firefox extension", left, []);

}

// ---------------------------------------------------------------------------
// N8: a contributor list that fails to load says so (IINA_SOURCE_REF reads an older revision)
// ---------------------------------------------------------------------------

if (!mac) {
  skip("contributor list message", "AppKit is macOS only");
} else {
  const src = sources.at(process.env.IINA_SOURCE_REF);
  const about = src.read("iina/AboutWindowController.swift") || "";
  const cut = (from, to) => {
    const a = about.indexOf(from);
    const b = about.indexOf(to, a);
    return a >= 0 && b > a ? about.slice(a, b) : null;
  };
  const model = cut("fileprivate extension NSUserInterfaceItemIdentifier", "fileprivate let ui");
  const view = cut("  private func makeContributorsView()", "  @objc func openCommitLink");
  const list = cut("extension AboutWindowController: NSCollectionViewDataSource", "class AboutWindowButton");
  ok("the contributors view and its loader can be cut out", model !== null && view !== null && list !== null);
  if (model !== null && view !== null && list !== null) {
    const label = (about.match(/^.*let contributorsErrorLabel = .*$/m) || [""])[0];
    const swift = `
enum Preference {
  enum Key: String { case compactUI }
  static func bool(for key: Key) -> Bool { false }
}
struct UIHelper {
  func label(_ key: String, canCompress: Bool = true) -> NSTextField {
    let label = NSTextField(labelWithString: key)
    label.translatesAutoresizingMaskIntoConstraints = false
    return label
  }
}
let ui = UIHelper()
extension NSImage {
  static func sf(_ name: String, withConfiguration: NSImage.SymbolConfiguration) -> NSImage? { nil }
}
extension Array {
  subscript(at index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}
class AboutWindowContributorAvatarItem: NSCollectionViewItem { var avatarURL = "" }
${model}
class AboutWindowController: NSWindowController {
  private let contributorsCollectionView = NSCollectionView()
  private let contributorsFooterView = NSVisualEffectView()
${label}
  var contributors: [Contributor] = []
  @objc func contributorsBtnAction(_ sender: Any) {}
  @objc func translatorsBtnAction(_ sender: Any) {}
${view}
  /// Loads a list that cannot be read and says whether the message can be seen afterwards.
  @MainActor
  func attempt(_ name: String, listed: [Contributor]) async {
    contributors = listed
    let content = makeContributorsView()
    func message() -> String {
      let found = content.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "contributors_failed" }
      return found.map { $0.isHidden ? "hidden" : "shown" } ?? "absent"
    }
    let before = message()
    await loadContributors(from: URL(fileURLWithPath: "/nonexistent/contributors.json"))
    print(name, before, message())
  }
}
${list}
@main struct Run {
  @MainActor static func main() async {
    await AboutWindowController(window: nil).attempt("empty", listed: [])
    await AboutWindowController(window: nil).attempt("listed", listed: [Contributor(avatarURL: "a")])
  }
}
`;
    const dir = folder("about");
    const files = [["about.swift", swift], ...["ConstraintsSugar.swift", "LayoutValue.swift"]
      .map((name) => [name, src.read("iina/" + name)])].map(([name, text]) => {
      fs.writeFileSync(path.join(dir, name), "import Cocoa\n" + text);
      return path.join(dir, name);
    });
    const built = run("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-parse-as-library", "-o", path.join(dir, "run"),
      ...files], { timeout: 180000 });
    ok("contributor list: compiles", built.status === 0, said(built));
    if (built.status === 0) {
      const r = run(path.join(dir, "run"), []);
      const out = r.stdout.split("\n");
      ok("a contributor list that fails to load says so", out.includes("empty hidden shown"), said(r));
      ok("a failed later page leaves the list without a message over it", out.includes("listed hidden hidden"), said(r));
    }
  }
}

finish("TOOLING FIX CHECKS");
