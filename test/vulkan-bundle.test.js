"use strict";

// The app picks its Vulkan driver from an ICD manifest it looks for inside its own bundle
// (docs/CONTRACTS.md, C3). Three things have to agree for that to work: the deps drop writes the
// manifest, the build phase copies it into Resources, and the app's constant names the same file.
// When one of them slips, the app still launches and Vulkan silently falls back to whatever driver
// the machine has, which looks like a driver bug rather than a packaging one. These checks pin the
// three, and inspect a built bundle when one is on disk.
//
//   node test/vulkan-bundle.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { check, ok, match, skip, finish } = require("./harness");
const sources = require("./sources");

const REPO = path.resolve(__dirname, "..");
const ROOT = path.resolve(REPO, "..", "..", "..");
// `IINA_SOURCE_REF=wip/metal-layer` reads that branch instead of the working tree, so a suite can be
// checked against the fix before it merges. The deps drop and a built bundle are always the local ones.
const src = sources.at(process.env.IINA_SOURCE_REF);
const MANIFEST = "vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json";
const DRIVER = "libvulkan_kosmickrisp.dylib";
const LOADER = "libvulkan.1.dylib";

if (!src.root) {
  skip("the app sources", "IINA_SOURCE_REF=" + process.env.IINA_SOURCE_REF + " cannot be read");
  finish("BUNDLE CHECKS");
}

// ---------------------------------------------------------------------------
// The deps drop
// ---------------------------------------------------------------------------

const depsManifest = path.join(REPO, "deps", "vulkan", "icd.d", path.basename(MANIFEST));
const depsDriver = path.join(REPO, "deps", "lib", DRIVER);

if (!fs.existsSync(depsManifest)) {
  skip(
    "deps drop carries the ICD manifest",
    "deps/vulkan is not in this checkout (it comes from the deps drop and is gitignored)"
  );
  skip("manifest names a driver that the drop also carries", "no manifest to read");
  skip("manifest can be read as JSON with a relative library_path", "no manifest to read");
} else {
  const manifest = JSON.parse(fs.readFileSync(depsManifest, "utf8"));
  const libraryPath = String((manifest.ICD || {}).library_path || "");

  check("deps drop carries the ICD manifest", fs.existsSync(depsManifest), true);
  check("manifest can be read as JSON with a relative library_path", path.isAbsolute(libraryPath), false);

  // An absolute library_path works only on the machine that built the drop: the bundle would then
  // load a driver from outside itself, or find nothing. It has to be relative to the manifest.
  const bundledTarget = path.posix.normalize(path.posix.join("Resources/vulkan/icd.d", libraryPath));
  check(
    "library_path resolves inside the bundle to the driver the copy phase installs",
    bundledTarget,
    "Frameworks/" + DRIVER
  );
  check("manifest names a driver that the drop also carries", fs.existsSync(depsDriver), true);
  check("manifest matches the driver's Vulkan API version", /^\d+\.\d+\.\d+$/.test(manifest.ICD.api_version), true);

  // The loader is what dlopen()s the driver the manifest names; without it the manifest is inert.
  check("deps drop carries the Vulkan loader", fs.existsSync(path.join(REPO, "deps", "lib", LOADER)), true);
}

// ---------------------------------------------------------------------------
// The app's side of C3
// ---------------------------------------------------------------------------

const appDelegate = src.read("iina/AppDelegate.swift") || "";

/**
 * The manifest path the app appends to its resource directory. Read from the source rather than
 * repeated here, so a rename in the drop fails this test instead of producing a warning at launch.
 */
const declaredManifest = (appDelegate.match(/bundledVulkanICDManifest\s*=\s*"([^"]+)"/) || [])[1];
check("AppDelegate names the manifest this repo ships", declaredManifest, MANIFEST);

match("AppDelegate points Vulkan at the bundle's manifest", appDelegate, /setenv\(\s*"VK_DRIVER_FILES"/);
match("AppDelegate clears the older selection variable", appDelegate, /unsetenv\(\s*"VK_ICD_FILENAMES"\s*\)/);
match("AppDelegate keeps the driver-comparison override", appDelegate, /IINA_VK_DRIVER_FILES/);

// The selection has to be in place before the first player exists, and it has one writer. A second
// place that sets the variable would make the driver depend on which one ran last.
const willFinish = (appDelegate.match(/func applicationWillFinishLaunching\([\s\S]*?(?=\n  func |\n  @)/) || [""])[0];
match("AppDelegate selects the driver when the app finishes launching", willFinish, /selectVulkanDriver\(\)/);

const driverWriters = [];
for (const file of src.swiftFiles()) {
  if (fs.readFileSync(file, "utf8").includes("VK_DRIVER_FILES")) driverWriters.push(path.relative(src.root, file));
}
check("only AppDelegate selects the Vulkan driver", driverWriters, ["iina/AppDelegate.swift"]);

// ---------------------------------------------------------------------------
// The copy phase
// ---------------------------------------------------------------------------

const project = src.read("iina.xcodeproj/project.pbxproj") || "";
const phases = [...project.matchAll(/shellScript = "((?:[^"\\]|\\.)*)"/g)].map((m) =>
  m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"')
);
const bundlePhase = phases.find((script) => script.includes("${deps}/vulkan")) || "";

ok("a build phase copies the ICD manifests into the bundle", bundlePhase.length > 0, "no phase references ${deps}/vulkan");
match("the copy phase writes them to the bundle's resources", bundlePhase, /ditto\s+"\$\{deps\}\/vulkan"\s+"\$\{resources\}\/vulkan"/);
match("the copy phase puts the driver dylibs in Frameworks", bundlePhase, /\$\{frameworks\}/);
match("the copy phase re-signs the dylibs it copies", bundlePhase, /codesign\s+--force\s+--sign -/);

// The phase itself, on folders made here: a library an earlier drop left in the bundle goes, the drop's own stays.
if (process.platform !== "darwin") {
  skip("the copy phase removes a library the drop no longer has", "the phase uses ditto and codesign, which only macOS has");
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-phase-"));
  const write = (file) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "x");
  };
  ["deps/vulkan/icd.d/driver.json", "deps/lib/libplacebo.420.dylib", "app/Frameworks/libplacebo.420.dylib", "app/Frameworks/libplacebo.418.dylib"].forEach(write);
  const ran = spawnSync("/bin/bash", ["-c", bundlePhase], { encoding: "utf8", env: { ...process.env, SRCROOT: root,
    TARGET_BUILD_DIR: path.join(root, "app"), FRAMEWORKS_FOLDER_PATH: "Frameworks", UNLOCALIZED_RESOURCES_FOLDER_PATH: "Resources", EXECUTABLE_FOLDER_PATH: "MacOS" } });
  check("the copy phase removes a library the drop no longer has", [ran.status, fs.readdirSync(path.join(root, "app/Frameworks"))], [0, ["libplacebo.420.dylib"]]);
  fs.rmSync(root, { recursive: true, force: true });
}

// The phase treats a missing deps/vulkan as nothing to do, so a checkout without the drop builds an
// app that launches and then asks the system for a Vulkan driver: the MoltenVK fallback that once
// read as a driver defect. The copy has to fail the build instead.
ok(
  "the copy fails the build when the ICD drop is missing",
  sources.failsOnMissing(bundlePhase, 'if [[ -d "${deps}/vulkan" ]]'),
  "deps/vulkan is guarded by [[ -d ... ]] and the build carries on; add an `echo ... >&2; exit 1` to that branch",
  "red on metal and on every branch: the project file is E2's, so the fix is a one-line change on its side"
);

// ---------------------------------------------------------------------------
// A built bundle, when there is one
// ---------------------------------------------------------------------------

function candidateBundles() {
  const candidates = [];
  // `IINA_APP` is resolved at the point it is taken, not where it is compared: a relative one used to
  // leave the expected driver path relative while the manifest's `library_path` resolved to an
  // absolute one, and the comparison then failed on a perfectly good bundle.
  if (process.env.IINA_APP) candidates.push(path.resolve(process.env.IINA_APP));
  // The fork builds a product called IINA Metal into .build, so both names and both layouts are
  // candidates: the upstream one keeps a bundle read from an older tree working.
  const layouts = [
    ["build"],
    ["build", "Release"],
    ["build", "Debug"],
    [path.join("..", "build")],
    [".build", "Build", "Products", "Debug"],
    [".build", "Build", "Products", "Release"],
  ];
  for (const parts of layouts) {
    for (const name of ["IINA.app", "IINA Metal.app"]) {
      candidates.push(path.join(REPO, ...parts, name));
    }
  }
  const derivedData = path.join(process.env.HOME || "", "Library", "Developer", "Xcode", "DerivedData");
  try {
    for (const entry of fs.readdirSync(derivedData)) {
      if (!/^iina-/i.test(entry)) continue; // named after iina.xcodeproj
      for (const configuration of ["Release", "Debug"]) {
        for (const name of ["IINA.app", "IINA Metal.app"]) {
          candidates.push(path.join(derivedData, entry, "Build", "Products", configuration, name));
        }
      }
    }
  } catch (e) {
    // No DerivedData on this machine.
  }
  return candidates.map((candidate) => path.resolve(candidate)).filter((candidate) => fs.existsSync(candidate));
}

const bundle = candidateBundles().find((candidate) => fs.existsSync(candidate));

if (!bundle) {
  skip(
    "built bundle contains the ICD manifest and the driver",
    "no built IINA.app found; build one and set IINA_APP=/path/to/IINA.app. The copy phase and the app's constant are checked above"
  );
  skip(
    "the bundle checks pass with a relative IINA_APP",
    "no built IINA.app found to name relatively; this needs the same bundle the checks above read"
  );
} else {
  const resources = path.join(bundle, "Contents", "Resources");
  const frameworks = path.join(bundle, "Contents", "Frameworks");
  const bundledManifest = path.join(resources, MANIFEST);
  const bundledDriver = path.join(frameworks, DRIVER);

  check("built bundle contains the ICD manifest", fs.existsSync(bundledManifest), true);
  check("built bundle contains the KosmicKrisp driver", fs.existsSync(bundledDriver), true);
  check("built bundle contains the Vulkan loader", fs.existsSync(path.join(frameworks, LOADER)), true);

  if (fs.existsSync(bundledManifest)) {
    const manifest = JSON.parse(fs.readFileSync(bundledManifest, "utf8"));
    const resolved = path.resolve(path.dirname(bundledManifest), String(manifest.ICD.library_path));
    // The manifest is useless if what it points at is missing or outside the app: the loader would
    // either fail to open it or pick up a driver the user happens to have installed.
    check("the manifest's library_path exists inside the bundle", fs.existsSync(resolved), true);
    check("the manifest's library_path is the driver in Frameworks", resolved, bundledDriver);
  }

  // The same checks once more with `IINA_APP` named relatively, which is how a person in the build
  // directory types it. Guarded so the child does not spawn a third copy.
  if (process.env.IINA_BUNDLE_RELATIVE_SELF_TEST) {
    skip("the bundle checks pass with a relative IINA_APP", "this is the relative-path child run");
  } else {
    const child = spawnSync(process.execPath, [__filename], {
      cwd: path.dirname(bundle),
      env: { ...process.env, IINA_APP: path.basename(bundle), IINA_BUNDLE_RELATIVE_SELF_TEST: "1" },
      encoding: "utf8",
    });
    const output = (child.stdout || "") + (child.stderr || "");
    check(
      "the bundle checks pass with a relative IINA_APP",
      [child.status, /PASS: built bundle contains the ICD manifest/.test(output)],
      [0, true],
      output.split("\n").filter((line) => /FAILED|^  \d+\.|    got /.test(line)).slice(0, 4).join(" | ")
    );
  }

  // A copy that keeps x86_64 or an unsigned file is a Mac of a different shape than the one tested.
  for (const binary of [bundledDriver, path.join(frameworks, LOADER)]) {
    const name = "bundled " + path.basename(binary) + " is an arm64 Mach-O";
    if (!fs.existsSync(binary)) {
      skip(name, "binary missing");
      continue;
    }
    const header = Buffer.alloc(8);
    const fd = fs.openSync(binary, "r");
    fs.readSync(fd, header, 0, 8, 0);
    fs.closeSync(fd);
    check(name, [header.readUInt32LE(0), header.readUInt32LE(4)], [0xfeedfacf, 0x0100000c]);
  }
}

finish("BUNDLE CHECKS");
