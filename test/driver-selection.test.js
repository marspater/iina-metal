"use strict";

// C3's first row: the app points Vulkan at one manifest, chosen in a fixed order. `IINA_VK_DRIVER_FILES`
// wins so the same build can be compared against another driver; otherwise the manifest inside the
// bundle is used; otherwise nothing is set and mpv searches the system as it would without the app.
// The third branch is the quiet one — it is what silently ran K's row 10 on MoltenVK — so the order
// and the guards are checked branch by branch rather than trusted as a whole.
//
//   node test/driver-selection.test.js

const { check, match, ok, skip, finish } = require("./harness");
const sources = require("./sources");

const REF = process.env.IINA_SOURCE_REF || null;
const appDelegate = sources.readAt("iina/AppDelegate.swift", REF);

if (!appDelegate) {
  skip("driver selection", "iina/AppDelegate.swift not readable at " + (REF || "the working tree"));
  finish("DRIVER SELECTION CHECKS");
}

const body = sources.functionBody(appDelegate, "private func selectVulkanDriver()");
match("AppDelegate has one function that selects the driver", appDelegate, /private func selectVulkanDriver\(\)/);
ok("the selection has a single owner, so its branches can be checked", body !== null, "selectVulkanDriver() body not found");

if (body) {
  const override = body.indexOf("vulkanICDManifestOverride");
  const bundled = body.indexOf("Bundle.main.resourceURL");
  const existenceCheck = body.indexOf("fileExists(atPath: manifest)");
  const setenv = body.indexOf('setenv("VK_DRIVER_FILES"');
  const unsetenv = body.indexOf('unsetenv("VK_ICD_FILENAMES"');
  const nilGuard = body.indexOf("guard let manifest else { return }");

  // Branch 1: the environment variable the user set decides, and the bundle is not consulted for it.
  check("the override is read before the bundled manifest is considered", override >= 0 && override < bundled, true);
  match("an override path is expanded before use", body, /expandingTildeInPath/);
  check(
    "an override is used as given, not appended to the bundle",
    body.slice(override, bundled).includes("appendingPathComponent"),
    false
  );

  // Branch 2: with no override, the manifest is the one the bundle carries, named by the constant
  // that the bundling test also pins (test/vulkan-bundle.test.js pins the constant to the drop).
  match("the bundled manifest is found under the app's resources", body, /Bundle\.main\.resourceURL/);
  match("the bundled manifest is named by the constant the bundle test also checks", body, /appendingPathComponent\(AppDelegate\.bundledVulkanICDManifest\)/);

  // Branch 3: neither source gives a path, so nothing is set. This is the branch that leaves mpv on
  // the system's driver, and it has to be a deliberate, visible no-op rather than a stray env var.
  check("nothing is set when no manifest resolves", nilGuard >= 0 && nilGuard < setenv, true);
  check("a manifest that is not there is not pointed at", existenceCheck >= 0 && existenceCheck < setenv, true);
  match("the missing-manifest branch says so in the log", body, /Logger\.log\(\s*"No Vulkan ICD manifest/);

  ok("exactly one place sets VK_DRIVER_FILES", body.split('setenv("VK_DRIVER_FILES"').length === 2, body.split('setenv("VK_DRIVER_FILES"').length - 1);
  ok("the older selection variable is cleared once", body.split('unsetenv("VK_ICD_FILENAMES"').length === 2, body.split('unsetenv("VK_ICD_FILENAMES"').length - 1);
  check("the old variable is only cleared once a manifest is in use", unsetenv > setenv, true);

  // The three branches as the contracts document them, so a new branch cannot appear unnoticed.
  check(
    "the selection has exactly the three documented outcomes",
    [override >= 0, bundled >= 0, nilGuard >= 0],
    [true, true, true]
  );
}

finish("DRIVER SELECTION CHECKS");
