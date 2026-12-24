"use strict";

// F3: the text of the Inspector's Diagnostics tab, compiled as it is with stand-in mpv values.
//
//   node test/diag-fixes.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const inspector = src.read("iina/InspectorWindowController.swift") || "";
const start = inspector.indexOf("// MARK: - Diagnostics text");
const end = inspector.indexOf("// MARK: - Diagnostics tab");

ok("the Inspector has a Diagnostics tab", inspector.includes("NSTabViewItem(viewController: DiagnosticsVC())"));
ok("the diagnostics can be copied", inspector.includes("setString(text.stringValue, forType: .string)"));
ok("the Inspector has the diagnostics text", start >= 0 && end > start);

if (start >= 0 && end > start) {
  if (spawnSync("/usr/bin/xcrun", ["-f", "swiftc"]).status !== 0) {
    skip("diagnostics text", "no swiftc");
  } else {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "diag-fixes-"));
    process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
    const files = ["MPVProperty.swift", "MPVOption.swift"].map((name) => {
      fs.writeFileSync(path.join(work, name), src.read("iina/" + name));
      return path.join(work, name);
    });
    fs.writeFileSync(path.join(work, "text.swift"), "import Foundation\n" + inspector.slice(start, end));
    fs.writeFileSync(path.join(work, "main.swift"), `
let values = ["current-vo": "gpu-next", "hwdec-current": "videotoolbox", "video-target-params/gamma": "pq",
              "frame-drop-count": "3", "current-ao": ""]
print(playbackDiagnosticsText(read: { values[$0] }, shaders: ["/Users/someone/shaders/a.glsl", "~~/b.glsl"],
                              layer: "PQ, EDR on", headroom: (current: 2, potential: 16)))
print("----")
print(playbackDiagnosticsText(read: { _ in nil }, shaders: [], layer: nil, headroom: nil))
`);
    const built = spawnSync("/usr/bin/xcrun", ["swiftc", "-suppress-warnings", "-o", path.join(work, "run"),
      path.join(work, "main.swift"), path.join(work, "text.swift"), ...files], { encoding: "utf8" });
    ok("diagnostics text: compiles", built.status === 0, (built.stderr || "").slice(0, 600));
    if (built.status === 0) {
      const [full, empty] = spawnSync(path.join(work, "run"), [], { encoding: "utf8" }).stdout.split("----\n");
      const lines = full.split("\n");
      for (const line of ["Video driver: gpu-next", "Audio driver: n/a", "Hardware decoder: videotoolbox",
        "HDR target: primaries n/a, gamma pq, sig-peak n/a", "Video layer: PQ, EDR on",
        "EDR headroom: 2.00 now, 16.00 potential", "Dropped frames (output): 3", "Shaders: a.glsl, b.glsl"]) {
        ok("diagnostics say " + line, lines.includes(line), full);
      }
      ok("diagnostics name no folder", !full.includes("/Users/"), full);
      check("missing values read n/a", ["EDR headroom: n/a", "Video layer: n/a", "Shaders: none"].every((l) => empty.includes(l)), true);
    }
  }
}

finish("DIAGNOSTICS CHECKS");
