# Syncing with upstream IINA

How to take changes from [iina/iina](https://github.com/iina/iina) into this fork, and how to tell
afterwards that the resolution did not quietly delete one of the fork's own fixes.

## The shape of `metal`

`origin` is this fork. A fresh clone has no `upstream` remote; add it once:

```console
git remote add upstream https://github.com/iina/iina.git && git fetch upstream
```

At the time of writing the merge base with `upstream/develop` is `c218acb1`, and `metal` carries 61
commits on top of it (`git rev-list --count c218acb1..metal`; the number only grows).

Every lane landing is a **squash commit**, not a merge commit: the work of a branch arrives as one
new commit on `metal` with a new sha, and the branch's own history is not in the tree. That has two
consequences you have to plan around:

- There is no merge commit to re-resolve. A rebase replays a linear chain, so each commit meets
  upstream's version of the files it touches independently, and the same conflict can arrive twice.
- The original lane shas are gone. Looking up "which branch did this" by sha does not work; the
  integration log's table (branch → sha into `metal`) and `git log --oneline metal` are what you have.

## Doing the rebase

Never rebase `metal` itself: it is the integrator's branch and other work is cut from it. Do it on a
scratch branch and hand the result over.

```console
# 1. stop landings, then
git fetch --all --prune
git tag metal-pre-$(date +%Y%m%d) metal

# 2. work on a copy, never on metal
git checkout -b sync/upstream-$(date +%Y%m%d) metal

# 3. replay onto the upstream commit you chose
git rebase upstream/develop        # or upstream/master, or a specific sha
```

Resolve with one rule per file class, and write it down as you go:

| File class | Who wins |
|---|---|
| Fork-owned files: `iina/ViewLayer.swift`, `docs/`, `test/`, `scripts/`, `Configs/Fork.xcconfig`, `bundled-plugins/` | the fork, wholesale |
| Upstream legacy code the fork does not own: xibs, `*.strings`, OSC and sidebar layout, plugin API | upstream, untouched — see the rule below |
| Corner radii, sheet margins, sidebar spacing and switch sizes | the fork's shared values in `iina/LayoutValue.swift`; take upstream's line, then put the name back. `test/ui-state.test.js` lists what was missed |
| Shared files: `iina/VideoView.swift`, `iina/MPVController.swift`, `iina/AppDelegate.swift`, `iina/MainWindowController.swift` | the fork's behaviour, upstream's surrounding refactor |

After each conflicted commit, before continuing:

```console
rg -c 'maclayer|VK_DRIVER_FILES|layer-state:|target-colorspace-hint|headroomAllowsHDR|displayPeakLuminance' iina/
node test/run.js
```

Then review the whole replay at the end, not commit by commit:

```console
git diff --stat metal-pre-<date>..HEAD            # files the rebase touched at all
git range-diff metal-pre-<date>..metal HEAD        # what each commit became
```

## Leave upstream's legacy code alone

The fork does not restyle, rename or reformat code it is not changing the behaviour of. Every
cosmetic edit to a file upstream also edits is a conflict on the next sync, and the conflict will be
about whitespace rather than about anything either side wanted.

In practice: if a file is not on the fork's list above, its diff against upstream should be empty
except for the fork's own concern, and that concern should be one contiguous change rather than a
sweep of the file. This is why `ViewLayer.swift` was rewritten in place rather than the whole video
view being reorganised, and why the accessibility, localization and icon work stayed inside their
own commits.

## The two conflicts that will hurt

**`iina/VideoView.swift`, the HDR path.** This is the worst one. The fork replaced IINA's HDR decision
wholesale: a three-valued EDR decision, a live-headroom gate with a resume threshold and a grant delay,
an HLG transfer read from `video-out-params`, per-path tone-mapping choices, and the removal of the
layer writes and the private `CoreDisplay` read. Upstream keeps editing the same file for unrelated
reasons — localization, energy use, filters — and those edits land next to and inside the extension
the fork rewrote. Expect a conflict in and around every hunk of the HDR extension, plus the display
link and energy wrappers that surround it.

Resolve by taking the fork's HDR extension verbatim and upstream's changes outside it, then check that
the symbols the rest of the app calls are still there:
`refreshEdrMode`, `applyEdrDecision`, `requestEdrMode`, `headroomAllowsHDR`, `displayPeakLuminance`,
`setToneMappingForHDR`, `setToneMappingForSDR`, `setICCProfile`.

**`iina/MPVController.swift`, the layer wiring.** The fork sets `vo=gpu-next`, `gpu-api=vulkan` and
`gpu-context=maclayer` before `mpv_initialize` and re-asserts them just after, passes the layer as
`wid`, and adjusts `hwdec-codecs`. Upstream adds its own options to the same pre-initialization block
and to the same read-back path. The conflicts cluster around the *order* of those option writes,
which is load-bearing: an option set after `mpv_initialize` behaves differently from one set before.

The same class of danger sits one file over in `iina/AppDelegate.swift`: `selectVulkanDriver()` must run
before the first `mpv_create`, so a rebase that moves that call, or that moves `mpv_create` above it,
produces an app that builds, launches and then fails to draw with `VK_ERROR_INCOMPATIBLE_DRIVER`. No
compiler will tell you.

## Telling whether a resolution deleted a fork fix

A clean build proves the tree compiles, not that it still does what the fork does. Three checks, in
this order:

1. **Marker greps.** Every fork behaviour has a name that appears in the source. After a rebase, each
   of these should still return the same count it did before: `maclayer`, `gpu-context`, `"wid"` (the
   quoted option name; bare `wid` matches `width`), `VK_DRIVER_FILES`, `IINA_VK_DRIVER_FILES`,
   `layer-state:`, `target-colorspace-hint`, `headroomAllowsHDR`, `displayPeakLuminance`,
   `suspendedForHeadroom`. At `813a12eb` the counts are 2, 5, 2, 3, 2, 1, 6, 3, 2, 5.
   The stability fixes add `handleGate`, `hooksInProgress` and `isOnRemoteVolume`; record their counts
   before the rebase, because they grow with every caller.
2. **Removed lines.** `git diff <tag>..HEAD -- iina/` and read the `-` lines. The fork's fixes are
   additive, so a removed line that upstream did not also remove is a resolution decision someone
   made — and it should be a decision you can name.
3. **The interpolation sweep**, for the localization class of loss:

   ```console
   rg --pcre2 'NSLocalizedString\("[^"]*[^\\]\([a-zA-Z_][a-zA-Z0-9_.\[\]]*\)[^"]*"' iina/
   ```

   It must return nothing. A conflict resolved by hand in a localized string is how an interpolation
   loses its backslash.

### Case 1 — the flattened `NSLocalizedString`

`iina/SideBar.swift` had `NSLocalizedString("sidebar.(tab.name)", comment: tab.name)`. The key had lost
the backslash in front of `(tab.name)`, so it was a literal key that no table contains: the accessible
name of a sidebar tab became the string `sidebar.(tab.name)` in every language. It came in with an
accessibility landing rather than out of a conflicted hunk, and it was found by the sweep above and
fixed in `16c0a5cc`. The lesson is the one that matters for rebases: a resolution that touches a Swift
string literal by hand can destroy an escape and still compile, and the compiler has no opinion about
whether the resulting key exists.

### Case 2 — the deleted `stopDisplayLink`

When `wip/hdr` landed (`b34dbf6d`), the conflict in `VideoView.uninit()` was resolved by keeping the
four observer-removal lines and dropping the `stopDisplayLink()` call. That was correct *that time*:
the wrapper was already an empty function, and the display link it used to stop no longer existed, so
the call was dead. A later commit removed the wrapper and its two call sites and the tree has no
reference to it.

The point is not that the deletion was wrong — it is that you cannot tell from the merge that it was
right. A deletion is safe only when the symbol is dead on both sides. Check the call sites before you
accept it, and never accept one because the tree compiled: deleting a call to a no-op and deleting a
call that did something look identical in a conflict hunk.

## What the test suite proves

`node test/run.js` runs the suites in `test/run.js`, which read the sources rather than the binary: the Vulkan bundle
and its manifest, driver selection, the app contracts, the screenshot format, the HDR target table, the
shader lists, the plugin install and preference contracts, and the translation fallback. No build, no
player and no lock. Exit codes are `0` all passed, `1` a check failed, `2` a suite could not finish.

**Re-run it; never quote a count from this file.** A total is true for one tree on one day, and it
moves whenever a suite learns to find something real. The three invocations to know:

| Invocation | What it covers |
|---|---|
| `node test/run.js` | every suite; the bundle checks skip if there is no build in `.build` |
| `node test/run.js`, in a checkout with no `.build` | the same, with the bundle checks and one more check skipped |
| `IINA_APP=<built>.app node test/run.js` | the most it can cover; still read the skip count (below) |

Two things about those rows are worth understanding.

**A bundle in `.build` decides whether some checks exist.**
`test/vulkan-bundle.test.js` looks for a product in `.build/Build/Products/{Debug,Release}`
under either product name, so a checkout that has never been built silently skips the bundle's checks
and still prints a clean summary. The test also searches `build/` and Xcode's DerivedData, so a missing
`.build` does not guarantee a skip: it may check an older bundle. Set `IINA_APP` to the product you mean.

**One skip survives every case except the explicit one.** Even with a bundle in `.build`, the
translation-fallback suite's bundle block skips, because it wants `IINA_APP` and not a guess
(`test/i18n-fallback.test.js`). That is why the third row hides the least:
`scripts/verify.sh` sets `IINA_APP` to `.build/Build/Products/Debug/IINA Metal.app` when that directory
exists and prints a note when it does not (`scripts/verify.sh`). `IINA_APP` still does not prevent every skip: without `deps/vulkan` the drop checks skip, and the translation
check skips without its tables or `swiftc`. Look at the skip count before accepting a run. That is the run to do before a
merge, and the number it prints is the one to compare against the number you wrote down yourself.

### The two reds, and why they were red

Until `f0779d79` and its follow-up `9f044c03`, two checks failed on every branch:

- `vulkan-bundle.test.js` — *"the copy fails the build when the ICD drop is missing"*. The build phase
  guarded `deps/vulkan` with `[[ -d … ]]` and carried on, so an app could be built with no driver in it.
- `plugin-install.test.js` — *"the copy phase fails the build when the default plugins are missing"*.
  Same shape: the phase printed `Default plugins not found` and carried on.

They were red because the gate warned instead of failing, which is worth remembering for a different
reason than the fix: a check that names a real hazard, fails every run and is left red stops being read.
That is why the summary line names the failing suites rather than only counting them.

What the suite proves after a rebase is narrow: the source-level contracts still hold. It proves nothing
about the video path, the layer, HDR or pacing — none of that is in the sources as text. For those, the
checks are `scripts/hdr-check.sh` and a player run under the bench lock.

### The `IINA_SOURCE_REF` caveat

`IINA_SOURCE_REF=<ref>` (and `HDR_SOURCE_REF` for the HDR table) makes the suites read a *different*
revision than the working tree: `test/sources.js` materialises the ref with `git archive` into a
temporary directory and reads that. It does not check the ref out, and it does not verify what the ref
is.

So a green run is only green for the revision you named. Three ways to get burned: leaving it set from
a previous run while reviewing a different tree, naming a branch that has moved since you last looked
at it, and — the one this document was born from — measuring a stale worktree and writing the number
beside a fresher sha. Print the ref beside the summary, and run the suite once more without it on the
tree you are about to merge.

## Checklist

1. `git fetch --all --prune`; tag `metal`; cut a scratch branch.
2. `git rebase upstream/develop`.
3. Resolve by file class; write down every decision that was not mechanical.
4. Marker greps and the interpolation sweep after each conflicted commit.
5. `node test/run.js` with `IINA_SOURCE_REF` unset, and compare against the recorded baseline.
6. `git range-diff` and read the `-` lines of `git diff <tag>..HEAD -- iina/`.
7. Hand the branch over; the integrator runs the build and the player checks.
