# Repo tests

Contract tests for the app and the two bundled plugins. No build, no player, no lock: they read the
sources, the deps drop and the project file, and they inspect a built bundle only if one is already
on disk.

```
node test/run.js            # suites, then one summary line
node test/run.js --json     # one JSON line, for a script
```

Exit codes:

| Code | Meaning |
|---|---|
| 0 | every check passed |
| 1 | every suite ran and at least one check failed |
| 2 | a suite did not finish, so its checks did not run |

A failing check prints the file and line it came from and a `note` line saying where the fix lives.
`SKIP` is not a pass: a check that could not run says why.

## Suites

| File | What it holds |
|---|---|
| `vulkan-bundle.test.js` | The deps drop, `AppDelegate.bundledVulkanICDManifest` and the bundling phase agree on one manifest; the manifest's `library_path` resolves to `Frameworks/libvulkan_kosmickrisp.dylib`; a built bundle (`IINA_APP=/path/to/IINA.app`) contains the manifest and both dylibs as arm64 Mach-O |
| `driver-selection.test.js` | The three `selectVulkanDriver()` outcomes in order: `IINA_VK_DRIVER_FILES` wins, the bundled manifest is the fallback, and neither sets nothing; only one place sets the variable, and the manifest is checked for existence first |
| `app-contracts.test.js` | Only `ViewLayer` writes the layer's colour space or EDR flag; nothing writes the EDR metadata; the OpenGL-era options and preferences are gone; no source reaches for OpenGL, CGL, CVDisplayLink or a Core Display symbol |
| `observers.test.js` | Every block-based notification registration either stores the token it gets and removes it in the same file, or is on the allow-list with the invariant that keeps it safe; the `PlayerCore.observe` and `PlayerWindowController.addObserver` wrappers store and remove theirs, so their call sites can be read as safe |
| `window-lifecycle.test.js` | The guards around Picture in Picture, music mode, the full-screen animation hold and the background task count |
| `ui-state.test.js` | Sidebar, glass and appearance-change state, and the shared layout values |
| `video-zoom.test.js` | Pinch to zoom: the point under the fingers stays there, the video follows two fingers and its edges stop at the edges of the view; the zoom ends with the file and is not saved with its position |
| `native-logic.test.js` | Files of `iina/` compiled with a few lines that use them: input.conf is read the way mpv reads it, saved passwords are replaced in a keychain of the test's own, the plugins' web socket server is closed to other devices, no password stays in a shown address. It also reads the online subtitle and thumbnail sources for what each does with an answer or a frame it did not expect |
| `plugin-host.test.js` | The JavaScript host's rules: path containment, the file system permission for writes, and what each API does on failure and unload |
| `screenshot-format.test.js` | The format asked of `screenshot-raw` is in mpv's own command table (parsed from a source tree when one is on disk, else the pinned list); the bitmap built from the reply matches its bytes and keeps a named colour space |
| `hdr-targets.test.js` | The C2 target table per source description (SDR bt.709, PQ bt.2020, HLG bt.2020, Dolby Vision 5 / 8.1 / 8.4, PQ display-p3), derived from the source's own predicate and transfer map; `target-prim` always follows the swapchain; no Dolby Vision field in the decision |
| `shader-lists.test.js` | The app never writes `glsl-shaders`; both plugins only append and remove single entries; a shader path containing a comma survives the string form of the list; every shader a plan can append is vendored |
| `plugin-install.test.js` | A default plugin added in a later build installs for an existing user, a plugin the user removed stays removed, an installed identifier is never installed twice, and installing moves the package into the user's plugin directory and enables it |
| `l10n-parity.test.js` | Every key `Base.lproj/Localizable.strings` defines also exists in `en.lproj/Localizable.strings`, because a key that exists only in Base resolves to its own name: the app's development region is `en` and that is the table a missing translation falls back to. Other locales are reported by count, never failed — a partial translation is legitimate |
| `plugin-preferences.test.js` | Every preference a plugin reads is on its settings page and every control there is read; each plugin keeps its own identifier |
| `i18n-fallback.test.js` | `UIHelper` answers a missing translation with the development language's text, never the key: the members are lifted out of `iina/UIHelper.swift` verbatim into a snippet that is compiled and run as `pl` against a built bundle's own tables, and the four call sites that read a key directly use the same helper |

The plugins' own suites stay where they are: `node bundled-plugins/upscaler/test/run.js` and
`node bundled-plugins/vr360/test/run.js`.

## Environment

- `IINA_APP=/path/to/IINA.app` — inspect a built bundle; an absolute or a relative path both work,
  the second resolved against the directory the suite is run from. Without it those checks skip. A
  bundle-dependent check names what it could not find and skips, so a machine with no build in the
  tree is never red for the wrong reason; it is red only when a bundle is there and disagrees with
  the contract. `i18n-fallback.test.js` needs `swiftc` for the same reason and skips without it, and so do `video-zoom.test.js` and `native-logic.test.js`.
- `MPV_SOURCE=/path/to/mpv` — read the `screenshot-raw` format list from mpv's command table instead
  of the pinned one.
- `IINA_SOURCE_REF=<ref>` and `HDR_SOURCE_REF=<ref>` — read the app sources from a branch or a remote
  ref without checking it out, so a decision can be checked before it merges. Every suite that reads
  app code honours `IINA_SOURCE_REF` (`IINA_SOURCE_REF=metal node test/run.js`); `HDR_SOURCE_REF` wins
  over it for the HDR table alone.
- `deps/vulkan` is gitignored: a checkout without the deps drop skips the drop-level checks.

`scripts/verify.sh` runs these suites as one of its rows, with `IINA_APP` set when a Debug build is
in `.build`.
